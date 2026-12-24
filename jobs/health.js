// Port of upstream's crons/health.php: restarts unhealthy containers, reports
// them and records them in file/health.
const crypto = require('node:crypto');
const { truthy } = require('../middleware/params');
const { restartWithDependencies } = require('../utils/containerActions');
const { readJsonFile, writeJsonFile } = require('../utils/fileStore');
const { getExpandedProcessList } = require('../utils/processList');
const { skipReason, isSelf } = require('../utils/safety');
const { getContainerRow } = require('../utils/settings');
const update = require('./update');

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const epoch = () => Math.floor(Date.now() / 1000);
// Legacy links add `other/alias` names
const nameOf = (listed) => String(listed.Names).split(',').find((name) => !name.includes('/'));

const isUnhealthy = (listed) => listed.State === 'running' && listed.inspect[0]?.State?.Health?.Status === 'unhealthy';

/** Restarts a container and those on its network. Returns when, or 0 if it was not restarted. */
async function restart(name, log) {
    try {
        const blocker = await update.stopBlocker(name);
        if (blocker) {
            log(`${name}: not restarted, ${blocker}`);
            return 0;
        }
        log(`${name}: restarting, it is unhealthy`);
        const results = await restartWithDependencies(name);
        for (const result of results) {
            log(result.ok ? `restarted ${result.name}` : `restart of ${result.name} failed: ${update.reasonOf(result.error)}`);
        }
        // The first is the container itself
        return results[0].ok ? epoch() : 0;
    } catch (error) {
        log(`${name}: not restarted, ${update.reasonOf(error)}`);
        return 0;
    }
}

/** Acts on one unhealthy container. Returns its file/health entry and, if it is to be sent, the alert. */
async function handle(name, listed, { settings, log }) {
    const entry = { name, image: listed.Image, id: listed.ID, notify: 0, restart: 0 };
    log(`${name}: unhealthy`);
    if (isSelf(listed.inspect[0])) {
        log(`${name}: left alone, it is this agent's own container`);
        return { entry };
    }
    if (skipReason(name, settings)) {
        log(`${name}: left alone, it is on the skip list`);
        return { entry };
    }

    if (truthy(getContainerRow(name)?.restartUnhealthy)) entry.restart = await restart(name, log);
    else log(`${name}: not restarted, restarting it when unhealthy is off`);

    // Read only now: a restart can take minutes
    if (truthy(getContainerRow(name)?.disableNotifications)) return { entry };
    entry.notify = epoch();
    return { entry, notification: { trigger: 'health', payload: { event: 'health', container: name, restarted: entry.restart } } };
}

async function run({ settings, log }) {
    // An update can start or end while the list is read, so its names are asked for on both sides
    const before = update.replacing();
    // Rejects rather than answer in part, so that no entry is dropped for a container that was not seen
    const listed = await getExpandedProcessList({ strict: true });
    const busy = new Set([...before, ...update.replacing()]);
    // As upstream: an empty list leaves the file as it is
    if (!listed.length) {
        log('no containers listed, health not checked');
        return { notifications: [] };
    }

    // Others write the file too, so any shape is possible
    const previous = readJsonFile('health');
    const health = {};
    const notifications = [];
    /** A container being updated is left to the update, with the entry it had. */
    const keep = (name) => {
        const entry = previous?.[md5(name)];
        if (entry) health[md5(name)] = entry;
    };
    busy.forEach(keep);

    for (const container of listed) {
        const name = nameOf(container);
        // An update sets the old container aside under this suffix
        if (busy.has(name) || name.endsWith(update.SUFFIX) || !isUnhealthy(container)) continue;
        // An update may have started while others were restarted
        if (update.replacing().has(name)) {
            keep(name);
            continue;
        }
        const { entry, notification } = await handle(name, container, { settings, log });
        health[md5(name)] = entry;
        if (notification) notifications.push(notification);
    }

    writeJsonFile('health', health);
    return { notifications };
}

module.exports = { run };
