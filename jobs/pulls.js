// Port of upstream's crons/pulls.php: restarts and updates containers on their
// own schedules, and records in file/pull what the registry has for them.
const crypto = require('node:crypto');
const getDb = require('../utils/database');
const { restartWithDependencies } = require('../utils/containerActions');
const { runStrict, runJson } = require('../utils/dockerCli');
const { readJsonFile, writeJsonFile } = require('../utils/fileStore');
const registry = require('../utils/registry');
const { skipReason } = require('../utils/safety');
const { isDue } = require('../utils/schedule');
const { getContainerRows } = require('../utils/settings');
const { SUFFIX, replaceContainer, recover, stopBlocker, unfinished, reasonOf } = require('./update');

const MINUTE_MS = 60_000;
const MAX_MISSED_MINUTES = 60;
// The `updates` setting. 3 only records what was found.
const UPDATE = 1;
const NOTIFY = 2;

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

// --- Schedules ---

let lastRun = null;
const reported = new Set();

/** The minutes since the last run, this one included, so that a long update does not swallow a schedule. */
function minutesToCheck(now) {
    const current = Math.floor(now.getTime() / MINUTE_MS);
    // The first run, or the clock was set back
    const from = lastRun === null || lastRun >= current ? current : Math.max(lastRun + 1, current - MAX_MISSED_MINUTES + 1);
    lastRun = current;
    return Array.from({ length: current - from + 1 }, (_, i) => new Date((from + i) * MINUTE_MS));
}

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

/** Why an update may only be reported, or null. */
async function holdReason({ name, image, age, minAge, settings }) {
    if (minAge > 0 && age === null) return 'the age of the image is not known';
    if (minAge > 0 && age < minAge) return `the image is ${age} days old, the minimum is ${minAge}`;
    // Whatever overrideBlacklist says: updating a Dockwatch takes its own update container
    if (image.includes('dockwatch')) return 'it is a Dockwatch';
    if (skipReason(image, settings)) return 'its image is on the skip list';
    return stopBlocker(name);
}

// --- Steps for one container ---

async function restart(name, log) {
    const blocker = await stopBlocker(name);
    if (blocker) return log(`${name}: not restarted, ${blocker}`);
    log(`${name}: scheduled restart`);
    for (const result of await restartWithDependencies(name)) {
        log(result.ok ? `restarted ${result.name}` : `restart of ${result.name} failed: ${reasonOf(result.error)}`);
    }
}

/** @param {object} job {settings, log, askRegistry, found: {available, updated}} */
async function check({ name, row }, { settings, log, askRegistry, found }) {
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

    const mode = Number(row.updates);
    if (mode !== UPDATE && mode !== NOTIFY) return;
    const minAge = Number(row.minAge) || 0;
    const age = await registry.ageDays(image, latest).catch((error) => {
        log(`${name}: age of ${image} unknown: ${error.message}`);
        return null;
    });
    const notify = !row.disableNotifications;

    if (mode === UPDATE) {
        const hold = await holdReason({ name, image, age, minAge, settings });
        if (hold) {
            log(`${name}: not updated, ${hold}`);
        } else {
            const result = await replaceContainer(name, { log });
            log(`${name}: ${result.status}${result.reason ? `, ${result.reason}` : ''}`);
            if (result.status === 'unchanged') return;
            if (result.status === 'updated') {
                writePullEntry(name, latest, latest);
                if (notify) found.updated.push({
                    container: name,
                    image: image.includes('/') ? image : `library/${image}`,
                    pre: { digest: current.replace('sha256:', ''), version: result.preVersion },
                    post: { digest: latest.replace('sha256:', ''), version: result.postVersion },
                });
                return;
            }
            // It failed, so the update is still to be had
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
    const update = getDb().prepare('UPDATE containers SET lastUpdateCronTime = ? WHERE id = ?');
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
            row,
            restart: Boolean(row.autoRestart) && wasDue(row.autoRestartFrequency, minutes, `${name}: restart`, log),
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
        if (container.check) await attempt(container.name, () => check(container, { settings, log, askRegistry, found }));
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
    lastRun = null;
    reported.clear();
};

module.exports = { run, _reset };
