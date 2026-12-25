// Port of upstream's crons/pulls.php: restarts and updates containers on their
// own schedules, and records in file/pull what the registry has for them.
const crypto = require('node:crypto');
const getDb = require('../utils/database');
const { truthy } = require('../middleware/params');
const { restartWithDependencies } = require('../utils/containerActions');
const { runStrict, runJson } = require('../utils/dockerCli');
const { readJsonFile, writeJsonFile } = require('../utils/fileStore');
const registry = require('../utils/registry');
const { updateHold } = require('../utils/safety');
const { isDue, minuteTracker } = require('../utils/schedule');
const { getContainerRow, getContainerRows } = require('../utils/settings');
const { SUFFIX, replaceContainer, recover, stopBlocker, updateBlocker, unfinished, reasonOf, ageOf } = require('./update');

// The `updates` setting. 3 only records what was found.
const UPDATE = 1;
const NOTIFY = 2;
const REPORTING = [UPDATE, NOTIFY];

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

// --- Schedules ---

let minutesToCheck = minuteTracker();
const reported = new Set();

/** Whether the expression matched one of the minutes. An invalid one never does, and is logged once. */
function wasDue(expression, minutes, what, log) {
    try {
        return minutes.some((minute) => isDue(expression, minute));
    } catch {
        const message = `${what} skipped: '${expression}' is not a valid cron expression`;
        if (!reported.has(message)) log(message);
        reported.add(message);
        return false;
    }
}

// --- Images ---

const digestOf = (repoDigest) => repoDigest.slice(repoDigest.indexOf('@') + 1);

async function inspectOne(type, ref) {
    return JSON.parse(await runJson([type, 'inspect', ref], { strict: true }))[0] ?? null;
}

/**
 * The registry digests of the image a container runs. Docker can drop them when
 * the tag moves on to a newer image, and then the ID stands in: it matches no
 * digest. Empty for an image that did not come from a registry.
 */
async function localDigests(inspect) {
    const image = await inspectOne('image', inspect.Image);
    const digests = (image?.RepoDigests ?? []).map(digestOf);
    if (digests.length) return digests;
    const tagged = await inspectOne('image', inspect.Config.Image);
    return tagged?.RepoDigests?.length && tagged.Id !== inspect.Image ? [inspect.Image] : [];
}

/** Others write the file too, so it is read again for each entry. */
function writePullEntry(name, regctlDigest, imageDigest) {
    const stored = readJsonFile('pull');
    const file = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    file[md5(name)] = { checked: Math.floor(Date.now() / 1000), name, regctlDigest, imageDigest };
    writeJsonFile('pull', file);
}

// --- Steps for one container ---

async function restart(name, log) {
    const blocker = await stopBlocker(name);
    if (blocker) return log(`${name}: not restarted, ${blocker}`);
    log(`${name}: scheduled restart`);
    for (const result of await restartWithDependencies(name, () => stopBlocker(name))) {
        if (result.skipped) log(`${result.name}: not restarted, ${result.error}`);
        else log(result.ok ? `restarted ${result.name}` : `restart of ${result.name} failed: ${reasonOf(result.error)}`);
    }
}

/** @param {object} job {settings, log, askRegistry, found: {available, updated}} */
async function check(name, { settings, log, askRegistry, found }) {
    const inspect = await inspectOne('container', name);
    if (inspect?.Name !== `/${name}`) return log(`${name}: gone`);
    const image = inspect.Config?.Image;
    if (!image || image.startsWith('sha256:')) return log(`${name}: skipped, its image has no name`);
    const digests = await localDigests(inspect);
    if (!digests.length) return log(`${name}: skipped, ${image} did not come from a registry`);

    let latest;
    try {
        latest = await askRegistry(image);
    } catch (error) {
        return log(`${name}: cannot check ${image}: ${error.message}`);
    }
    // As upstream: the match, or else the last
    const current = digests.includes(latest) ? latest : digests.at(-1);
    writePullEntry(name, latest, current);
    if (current === latest) return log(`${name}: ${image} is up to date`);
    log(`${name}: ${image} has an update`);

    const planned = Number(getContainerRow(name)?.updates);
    if (!REPORTING.includes(planned)) return;
    let age = await registry.ageDays(image, latest).catch((error) => {
        log(`${name}: age of ${image} unknown: ${error.message}`);
        return null;
    });
    const blocker = planned === UPDATE ? await updateBlocker(name) : 'it was not set to update';

    // Read only now: the steps above can take minutes, and the settings may have changed
    const row = getContainerRow(name);
    const mode = Number(row?.updates);
    if (!REPORTING.includes(mode)) return;
    const { minAge } = row;
    const notify = !truthy(row.disableNotifications);

    if (mode === UPDATE) {
        const hold = updateHold({ image, age, minAge, settings }) ?? blocker;
        if (hold) {
            log(`${name}: not updated, ${hold}`);
        } else {
            let installed = latest;
            // The tag can have moved on since, to an image that was not asked about
            const review = async (pulled) => {
                const own = (pulled.RepoDigests ?? []).map(digestOf);
                if (own.includes(latest)) return null;
                installed = own.at(-1) ?? latest;
                age = ageOf(pulled);
                return updateHold({ image, age, minAge, settings });
            };
            const result = await replaceContainer(name, { log, review });
            log(`${name}: ${result.status}${result.reason ? `, ${result.reason}` : ''}`);
            if (result.status === 'unchanged') return;
            if (result.status === 'updated') {
                writePullEntry(name, installed, installed);
                if (notify) found.updated.push({
                    container: name,
                    image: image.includes('/') ? image : `library/${image}`,
                    pre: { digest: current.replace('sha256:', ''), version: result.preVersion },
                    post: { digest: installed.replace('sha256:', ''), version: result.postVersion },
                });
                return;
            }
            // It failed or was held back, so the update is still to be had
        }
    }
    if (notify) found.available.push({ container: name, minAge, age: age ?? 0 });
}

// --- The job ---

/** The names of all containers. Rejects if Docker cannot be asked. */
async function listNames() {
    const names = (await runStrict(['ps', '--all', '--format', '{{.Names}}'])).split('\n')
        // Legacy links add `other/alias` names
        .map((line) => line.split(',').find((name) => !name.includes('/')));
    return names.filter((name) => name && !name.endsWith(SUFFIX));
}

function markSeen(rows, now) {
    const update = getDb().prepare('UPDATE container_settings SET lastUpdateCronTime = ? WHERE id = ?');
    getDb().transaction(() => {
        for (const row of rows) update.run(Math.floor(now.getTime() / 1000), row.id);
    })();
}

async function run({ now, settings, log }) {
    if (unfinished()) await recover(log);

    const nameByHash = new Map((await listNames()).map((name) => [md5(name), name]));
    const rows = getContainerRows().filter((row) => nameByHash.has(row.hash));
    markSeen(rows, now);

    // All schedules are read before anything slow is done
    const minutes = minutesToCheck(now);
    const due = rows.map((row) => {
        const name = nameByHash.get(row.hash);
        return {
            name,
            restart: truthy(row.autoRestart) && wasDue(row.autoRestartFrequency, minutes, `${name}: restart`, log),
            check: Boolean(Number(row.updates)) && wasDue(row.frequency, minutes, `${name}: update check`, log),
        };
    });

    const answers = new Map();
    const askRegistry = (image) => {
        if (!answers.has(image)) answers.set(image, registry.digest(image));
        return answers.get(image);
    };
    const found = { available: [], updated: [] };
    const attempt = async (name, step) => {
        try {
            await step();
        } catch (error) {
            log(`${name}: failed: ${reasonOf(error)}`);
        }
    };
    for (const container of due) {
        if (container.restart) await attempt(container.name, () => restart(container.name, log));
        if (container.check) await attempt(container.name, () => check(container.name, { settings, log, askRegistry, found }));
    }

    return {
        notifications: [
            { trigger: 'updated', payload: { event: 'updates', updated: found.updated } },
            { trigger: 'updates', payload: { event: 'updates', available: found.available } },
        ].filter(({ payload }) => (payload.updated ?? payload.available).length),
    };
}

// For testing: as after a start
const _reset = () => {
    minutesToCheck = minuteTracker();
    reported.clear();
};

module.exports = { run, _reset };
