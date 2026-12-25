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
const { isDue, isDisabled, minuteTracker, SCHEDULES } = require('../utils/schedule');
const { getSettings, getContainerRow, getContainerRows } = require('../utils/settings');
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

/** Whether the job has been turned off since it started. */
const isOff = () => isDisabled(SCHEDULES.pulls, getSettings());

/** Why `name` must not be restarted now, or null. The settings last, as someone may just have changed them. */
async function restartHold(name) {
    const blocker = await stopBlocker(name);
    if (blocker) return blocker;
    if (isOff()) return 'the task has been turned off';
    return truthy(getContainerRow(name)?.autoRestart) ? null : 'its scheduled restart has been turned off';
}

async function restart(name, log) {
    const blocker = await restartHold(name);
    if (blocker) return log(`${name}: not restarted, ${blocker}`);
    log(`${name}: scheduled restart`);
    for (const result of await restartWithDependencies(name, () => restartHold(name))) {
        if (result.skipped) log(`${result.name}: not restarted, ${result.error}`);
        else log(result.ok ? `restarted ${result.name}` : `restart of ${result.name} failed: ${reasonOf(result.error)}`);
    }
}

/** Why the saved settings, as they are now, do not let `name` be updated to an image, or null. */
function settingsHold(name, image, age) {
    if (isOff()) return 'the task has been turned off';
    const row = getContainerRow(name);
    if (Number(row?.updates) !== UPDATE) return 'it is no longer set to update';
    return updateHold({ image, age, minAge: row.minAge, settings: getSettings() });
}

/** @param {object} job {log, askRegistry, found: {available, updated}} */
async function check(name, { log, askRegistry, found }) {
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
    if (Number(getContainerRow(name)?.updates) === UPDATE) {
        const hold = settingsHold(name, image, age) ?? blocker;
        if (hold) {
            log(`${name}: not updated, ${hold}`);
        } else {
            let installed = latest;
            const review = async (pulled) => {
                const own = (pulled.RepoDigests ?? []).map(digestOf);
                // The tag can have moved on since, to an image that was not asked about
                if (!own.includes(latest)) {
                    installed = own.at(-1) ?? latest;
                    age = ageOf(pulled);
                }
                return settingsHold(name, image, age);
            };
            const result = await replaceContainer(name, { log, review });
            log(`${name}: ${result.status}${result.reason ? `, ${result.reason}` : ''}`);
            if (result.status === 'unchanged') return;
            if (result.status === 'updated') {
                writePullEntry(name, installed, installed);
                if (!truthy(getContainerRow(name)?.disableNotifications)) found.updated.push({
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
    // Again, as an update takes time too
    const row = getContainerRow(name);
    if (!REPORTING.includes(Number(row?.updates)) || truthy(row.disableNotifications)) return;
    found.available.push({ container: name, minAge: row.minAge, age: age ?? 0 });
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

async function run({ now, log }) {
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
        // An update before this one can have taken minutes
        if (isOff()) {
            log('stopped: the task has been turned off');
            break;
        }
        if (container.restart) await attempt(container.name, () => restart(container.name, log));
        if (container.check) await attempt(container.name, () => check(container.name, { log, askRegistry, found }));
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
