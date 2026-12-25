// Sees to what Docker was late with, see utils/pending.js: starts a container that a
// stop given up on has taken down after all, and finishes a create that could not be done.
// jobs/recovery.js calls this over and over.
const { readJsonFile } = require('./fileStore');
const pending = require('./pending');
const { clearCache } = require('./processList');
const { whileUpdating } = require('./pruneLock');
const buildCreatePayload = require('./createPayload');
const {
    inOrder, findContainer, named, look, isUp, pause, sendStart, orThrow, restart, attachedTo, refreshDependencies, removeById, removeLateCreate, createContainer,
} = require('./containerActions');

const REMOVAL_LOOKS = 3;
// From a create until its start, which the caller sends
const HOLD_AFTER_CREATE_MS = 5 * 60_000;

/** What a record without an ID is about: its name, or an ID that Docker could not resolve then. */
async function findByRef(ref) {
    const row = await findContainer(ref);
    return row && (row.Name === `/${ref}` || (/^[0-9a-f]{12,}$/.test(ref) && row.Id.startsWith(ref))) ? row : null;
}
const findByName = async (name) => named(await findContainer(name), name);

/** The container that has the name and is to be removed, or null. */
async function leftover(name) {
    const { removal } = pending.get(name) ?? {};
    const row = removal ? await findByName(name) : null;
    if (!row) return null;
    // Without an ID it is the one there was when the removal was asked for
    return (removal.id ? row.Id === removal.id : Date.parse(row.Created) <= removal.since) ? row : null;
}

/** Waits a little for a removal that was not finished, asking for it again. Rejects if it still is not. */
async function finishRemoval(name) {
    let row = await leftover(name);
    if (row) {
        const { ok, stderr } = await removeById(row.Id);
        for (let looks = 0; looks < REMOVAL_LOOKS && row; looks += 1) {
            row = await leftover(name);
            if (row) await pause();
        }
        if (row) throw new Error(`The old ${name} is not removed yet${ok ? '' : `: ${stderr.trim()}`}`);
    }
    if (pending.get(name)?.removal) pending.removed(name);
}

async function create(name, payload) {
    const id = await createContainer(name, payload);
    pending.release(payload.Image);
    pending.hold(name, HOLD_AFTER_CREATE_MS);
    return id;
}

/** Whether nothing more is to be done after a failed create than to tell the caller. */
async function isRefusal(error, name, start) {
    // Otherwise it is about the state Docker itself is in
    if (!error.json && !(error.statusCode < 500)) return false;
    if (error.statusCode !== 409) return true;
    // What had the name can have gone since, or be a create that came late, or the original, still there but stopped
    const row = await look(name);
    return Boolean(row) && (!start || Boolean(row.State?.Running));
}

/**
 * The create a caller asks for, which it starts itself. If it `hasGone()` by then, or Docker does
 * not answer in time, the agent does that. Call it from inOrder().
 */
async function createForCaller(name, payload, hasGone) {
    const { create: asked } = pending.get(name) ?? {};
    await finishRemoval(name);
    await removeLateCreate(name);
    let id;
    try {
        id = await create(name, payload);
    } catch (error) {
        if (await isRefusal(error, name, asked?.start)) pending.createEnded(name);
        throw error;
    }
    pending.createEnded(name, hasGone() && Boolean(asked?.start));
    if (pending.isBusy(name)) await sendStart(name);
    return id;
}

async function finishCreate(name, log) {
    await finishRemoval(name);
    const { inspect, start } = pending.get(name).create;
    // A create that was given up on, or whatever else has been put there meanwhile
    if (!await findByName(name)) {
        log(`creating ${name}, which could not be done when it was asked for`);
        await create(name, buildCreatePayload(inspect, readJsonFile('dependency')).payload);
    }
    pending.createEnded(name, start);
}

/** Starts the container if it is down and should not be. Resolves once nothing more is to be done now. */
async function settle(name, log) {
    if (pending.get(name)?.create) await finishCreate(name, log);
    const record = pending.get(name);
    if (!record?.wanted) return;
    let row;
    try {
        row = record.id ? await findContainer(record.id) : await findByRef(name);
    } catch (error) {
        pending.postpone(name);
        throw error;
    }
    if (!row) {
        log(`${name} has been removed, and is not started again`);
        return pending.gone(name);
    }
    const { stops } = record;
    pending.seen(name, row);
    if (row.State?.Running) {
        if (pending.get(name).stops < stops) pending.rejoin(name, true);
        pending.settled(name);
        if (pending.expire(name, true)) log(`${name} still runs a day after a stop that Docker did not finish, which is no longer waited for`);
        return;
    }
    log(`starting ${name}, which is down after Docker was late with a stop, start or create`);
    // Before the start, or a kill of the agent in between would leave those on its network without one
    if (stops) pending.rejoin(name, true);
    orThrow(await sendStart(row.Name.slice(1)));
}

/** Restarts a container if it was started before its parent, and so has lost the network. */
async function rejoin(name, parentName, log) {
    const row = await findByName(name);
    const parent = await findByName(parentName);
    if (!row?.State?.Running || !isUp(parent) || !(Date.parse(row.State.StartedAt) < Date.parse(parent.State.StartedAt))) return;
    if (pending.isBusy(name)) throw new Error('Docker is not done with an earlier restart');
    log(`restarting ${name}, to rejoin the network of ${parentName}`);
    const error = await restart(name, row);
    if (error) throw new Error(error);
}

/** Restarts those that were on the network of the container before it was started, past failures. Call it without a turn. */
async function rejoinDependents(name, log) {
    await pause();
    // Stopped, they could not join a parent in a crash loop
    if (!isUp(await look(name))) return;
    const errors = [];
    for (const [target, parentName] of attachedTo(await refreshDependencies(), name)) {
        await inOrder(target, () => rejoin(target, parentName, log)).catch((error) => errors.push(`${target}: ${error.message}`));
    }
    if (errors.length) throw new Error(errors.join('; '));
    pending.rejoin(name, false);
}

const settling = new Set();
/** When a container could last not be settled. */
const failedAt = new Map();
const RETRY_MS = 60_000;
let retryMs = RETRY_MS;

async function settleOne(name, log) {
    if (settling.has(name) || Math.abs(Date.now() - (failedAt.get(name) ?? -Infinity)) < retryMs) return;
    settling.add(name);
    try {
        pending.expire(name);
        if (pending.isBusy(name)) await whileUpdating(() => inOrder(name, () => settle(name, log)));
        if (pending.get(name)?.rejoin) await whileUpdating(() => rejoinDependents(name, log));
        failedAt.delete(name);
    } catch (error) {
        failedAt.set(name, Date.now());
        log(`${name} is not settled yet: ${error.json?.message || error.message}`);
    } finally {
        settling.delete(name);
        clearCache();
    }
}

/** Looks after every container on record once, each on its own so that none waits for another. Never rejects. */
function settleAll(log = console.log) {
    pending.forgetHolds();
    return Promise.all(pending.names().map((name) => settleOne(name, log)));
}

// For testing
const _setRetry = (ms = RETRY_MS) => {
    retryMs = ms;
    failedAt.clear();
};

module.exports = { createForCaller, settleAll, _setRetry };
