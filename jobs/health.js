// Port of upstream's crons/health.php: restarts unhealthy containers, reports
// them and records them in file/health.
const crypto = require('node:crypto');
const { truthy } = require('../middleware/params');
const { restartWithDependencies, isUp } = require('../utils/containerActions');
const { runJson } = require('../utils/dockerCli');
const { readJsonFile, writeJsonFile } = require('../utils/fileStore');
const { getExpandedProcessList } = require('../utils/processList');
const { skipReason, isSelf } = require('../utils/safety');
const { isDisabled, SCHEDULES } = require('../utils/schedule');
const { getSettings, getContainerRow } = require('../utils/settings');
const update = require('./update');

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const epoch = () => Math.floor(Date.now() / 1000);
// Legacy links add `other/alias` names
const nameOf = (listed) => String(listed.Names).split(',').find((name) => !name.includes('/'));

const isUnhealthy = (inspect) => isUp(inspect) && inspect.State.Health?.Status === 'unhealthy';

/** Inspect data, or null if there is no such container. Rejects if Docker cannot say. */
async function inspectNow(name) {
    const [row] = JSON.parse(await runJson(['container', 'inspect', name], { strict: true }));
    return row?.Name === `/${name}` ? row : null;
}

/** Whether a network mode leads to the container, also through others. */
async function usesNetworkOf(mode, name, id, seen = new Set()) {
    const ref = /^container:(.+)/.exec(mode ?? '')?.[1];
    if (!ref) return false;
    if (ref === id || ref === name) return true;
    // Going by names, two can be attached to each other
    if (seen.has(ref)) return false;
    seen.add(ref);
    const [parent] = JSON.parse(await runJson(['container', 'inspect', ref], { strict: true }));
    return usesNetworkOf(parent?.HostConfig?.NetworkMode, name, id, seen);
}

/** A container being updated that uses the network of `name`, if there is one. */
async function updatingDependent(name, id) {
    for (const other of update.replacing()) {
        // Mid-update it is under its own name, the one it was set aside under, or both
        for (const candidate of [other, `${other}${update.SUFFIX}`]) {
            const mode = (await inspectNow(candidate))?.HostConfig?.NetworkMode;
            if (await usesNetworkOf(mode, name, id)) return other;
        }
    }
    return null;
}

/** Why a container must not be restarted now, with what restart() returns then, or null. */
async function holdOf(name, id) {
    const blocker = await update.stopBlocker(name);
    if (blocker) return { reason: `not restarted, ${blocker}`, result: 0 };
    const updating = await updatingDependent(name, id);
    if (updating) return { reason: `not restarted, ${updating}, which uses its network, is being updated`, result: 0 };
    // The list can be minutes old by now, and an earlier restart may have covered this one
    if (!isUnhealthy(await inspectNow(name))) return { reason: 'no longer running and unhealthy, left alone', result: null };
    // The settings last, as someone may just have changed them
    if (isDisabled(SCHEDULES.health, getSettings())) return { reason: 'not restarted, the task has been turned off', result: 0 };
    if (!truthy(getContainerRow(name)?.restartUnhealthy)) return { reason: 'not restarted, restarting it when unhealthy has been turned off', result: 0 };
    return null;
}

/**
 * Restarts a container and those on its network. Returns when, 0 if it was not
 * restarted, or null if it turns out not to need it.
 */
async function restart(name, id, log) {
    try {
        let hold = await holdOf(name, id);
        let results = [];
        if (!hold) {
            log(`${name}: restarting, it is unhealthy`);
            // Asked again, as it may have to wait for a prune first
            results = await restartWithDependencies(name, async () => {
                hold = await holdOf(name, id);
                return hold?.reason;
            });
        }
        if (hold) {
            log(`${name}: ${hold.reason}`);
            return hold.result;
        }
        for (const result of results) {
            if (result.skipped) log(`${result.name}: not restarted, ${result.error}`);
            else log(result.ok ? `restarted ${result.name}` : `restart of ${result.name} failed: ${update.reasonOf(result.error)}`);
        }
        // The first is the container itself
        return results[0].ok ? epoch() : 0;
    } catch (error) {
        log(`${name}: not restarted, ${update.reasonOf(error)}`);
        return 0;
    }
}

/**
 * Acts on one unhealthy container. Returns its file/health entry and, if it is
 * to be sent, the alert; neither if it has stopped being unhealthy.
 */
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

    if (truthy(getContainerRow(name)?.restartUnhealthy)) entry.restart = await restart(name, listed.ID, log);
    else log(`${name}: not restarted, restarting it when unhealthy is off`);
    if (entry.restart === null) return {};

    // Read only now: a restart can take minutes
    if (truthy(getContainerRow(name)?.disableNotifications)) {
        log(`${name}: no notification, they are off for it`);
        return { entry };
    }
    entry.notify = epoch();
    return { entry, notification: { trigger: 'health', payload: { event: 'health', container: name, restarted: entry.restart } } };
}

async function run({ settings, log }) {
    // Rejects rather than answer in part, so that no entry is dropped for a container that was not seen
    const { result: listed, names: busy } = await update.watching(() => getExpandedProcessList({ strict: true }));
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
        log(`${name}: skipped, it is being updated`);
        const entry = previous?.[md5(name)];
        if (entry) health[md5(name)] = entry;
    };
    busy.forEach(keep);

    for (const container of listed) {
        const name = nameOf(container);
        // An update sets the old container aside under this suffix
        if (busy.has(name) || name.endsWith(update.SUFFIX) || container.State !== 'running' || !isUnhealthy(container.inspect[0])) continue;
        // An update may have started while others were restarted
        if (update.replacing().has(name)) {
            keep(name);
            continue;
        }
        const { entry, notification } = await handle(name, container, { settings, log });
        if (entry) health[md5(name)] = entry;
        if (notification) notifications.push(notification);
    }

    writeJsonFile('health', health);
    return { notifications };
}

module.exports = { run };
