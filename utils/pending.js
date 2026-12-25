// What Docker was asked to do and may still do after the agent has stopped waiting,
// and what then has to follow. Kept on disk, so that a restart of the agent does not
// leave a container stopped or gone. utils/settle.js acts on it.
//
// containers, by name:
//   id, startedAt   the container a stop was sent to, and since when it was running then
//   since           when the last stop was sent
//   stops           stops sent whose end is not known
//   down            one of them is known to have ended, and the container has not been started since
//   wanted          it is to run
//   rejoin          it was started late, so those on its network have to be restarted
//   removal         {id, since}: it is to be removed, which is not known to have been done
//   create          {inspect, start, since}: it is to be created
// holds, by image or container name: {first, since, ms}, no prune until then
const fs = require('node:fs');
const path = require('node:path');
const { CONFIG_DIR, writeRecord } = require('./fileStore');

const FILE = path.join(CONFIG_DIR, 'pending-actions.json');
// How long a stop that never shows is waited for
const KEEP_MS = 24 * 60 * 60_000;
const HOLD_MS = 15 * 60_000;
const MAX_HOLD_MS = 3 * 60 * 60_000;

let state = null;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// Maps, as a container can be called `constructor`
const mapOf = (value) => new Map(Object.entries(isObject(value) ? value : {}).filter(([, entry]) => isObject(entry)));

function load() {
    if (state) return state;
    let stored = null;
    try {
        stored = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn(`WARNING: ${FILE} cannot be read: ${error.message}`);
    }
    state = { containers: mapOf(stored?.containers), holds: mapOf(stored?.holds) };
    return state;
}

/** Goes on in memory if the file cannot be written: that is no reason to refuse to stop a container. */
function save() {
    const { containers, holds } = state;
    const empty = !containers.size && !holds.size;
    try {
        writeRecord(FILE, empty ? null : { containers: Object.fromEntries(containers), holds: Object.fromEntries(holds) });
    } catch (error) {
        console.warn(`WARNING: ${FILE} cannot be written: ${error.message}. A restart of the agent now could leave a container stopped.`);
    }
}

const get = (name) => load().containers.get(name);
const names = () => [...load().containers.keys()];

/** Changes the record of a container, which is dropped when there is nothing left to do or wait for. */
function edit(name, change) {
    const { containers } = load();
    const old = containers.get(name);
    const record = old ?? { stops: 0 };
    const before = JSON.stringify(old);
    change(record);
    if (record.stops > 0 || record.wanted || record.rejoin || record.removal || record.create) containers.set(name, record);
    else containers.delete(name);
    if (JSON.stringify(containers.get(name)) !== before) save();
}

// --- Stops and starts ---

/** Goes by what is there now. */
function observe(record, row) {
    const { Running, StartedAt } = row.State ?? {};
    if (record.id !== row.Id) {
        // Another one has the name. A stop by name can still reach it.
        Object.assign(record, { id: row.Id, startedAt: StartedAt, down: !Running });
        return;
    }
    if (!Running) {
        if (!record.down) record.stops = Math.max(0, record.stops - 1);
        record.down = true;
        return;
    }
    // Docker counts the starts of its own after a crash, which say nothing of a stop
    const restarted = record.startedAt && StartedAt !== record.startedAt && !row.RestartCount;
    if (restarted && !record.down) record.stops = Math.max(0, record.stops - 1);
    record.startedAt = StartedAt;
    record.down = false;
}

const stopSent = (name, row, wanted) => edit(name, (record) => {
    if (row) observe(record, row);
    Object.assign(record, { since: Date.now(), stops: record.stops + 1, wanted, down: false });
});

/** Docker has answered a stop. `stopped` if that has ended with the container down. */
const stopAnswered = (name, stopped) => edit(name, (record) => {
    record.stops = Math.max(0, record.stops - 1);
    if (stopped) record.down = true;
});

const seen = (name, row) => edit(name, (record) => observe(record, row));

const startSent = (name) => edit(name, (record) => {
    record.wanted = true;
    record.since ??= Date.now();
    // Started again, it is no longer in the way of a create to come
    if (!record.create) delete record.removal;
});

/** Started, or seen to run: only a stop that is still to come matters now. */
const settled = (name, { restarted = false } = {}) => edit(name, (record) => {
    if (restarted) Object.assign(record, { startedAt: null, down: false });
    if (!record.stops) record.wanted = false;
});

const unwanted = (name) => edit(name, (record) => { record.wanted = false; });

const rejoin = (name, value) => edit(name, (record) => { record.rejoin = value; });

/** The container has gone, by its ID. Another of that name may be made, and a stop by name reach that. */
const gone = (name) => edit(name, (record) => Object.assign(record, { id: null, startedAt: null, down: false, wanted: false, rejoin: false }));

/** Docker does not answer: the day a stop is waited for begins once it does. */
const postpone = (name) => edit(name, (record) => {
    if (Math.abs(Date.now() - record.since) > KEEP_MS / 24) record.since = Date.now();
});

const expired = (since) => Math.abs(Date.now() - since) > KEEP_MS;

/**
 * Drops what is only waited for and has not shown for a day. Returns whether a stop was among it.
 * One that is to run is not given up on unless it is known to be `running`.
 */
function expire(name, running = false) {
    const record = get(name);
    if (!record || record.create) return false;
    const stop = record.stops > 0 && (running || !record.wanted) && expired(record.since);
    edit(name, (entry) => {
        if (stop) Object.assign(entry, { stops: 0, wanted: false, rejoin: false });
        if (entry.removal && expired(entry.removal.since)) delete entry.removal;
        if (entry.rejoin && expired(entry.since)) entry.rejoin = false;
    });
    return stop;
}

// --- Removals and creates ---

/** The creates there are now. A removal asked for later takes them back, but not one that came after it. */
const creates = () => new Set([...load().containers.values()].map((record) => record.create).filter(Boolean));

const removalSent = (name, id, earlier) => edit(name, (record) => {
    record.wanted = false;
    if (earlier.has(record.create)) delete record.create;
    record.removal = { id, since: Date.now() };
});

const removed = (name) => {
    gone(name);
    edit(name, (record) => { delete record.removal; });
};

const createAsked = (name, inspect, start) => edit(name, (record) => {
    record.create = { inspect, start, since: Date.now() };
});

/** The create is done, or refused for good. With `start` the agent has to see to the start. */
const createEnded = (name, start = false) => edit(name, (record) => {
    delete record.create;
    if (start) Object.assign(record, { id: null, startedAt: null, down: true, wanted: true, since: Date.now() });
});

// --- Prunes ---

const holds = (hold, now) => Math.abs(now - hold.since) < hold.ms && Math.abs(now - hold.first) < MAX_HOLD_MS;

/** Changes the holds and forgets the ones that are over. */
function editHolds(change) {
    const entries = load().holds;
    const size = entries.size;
    const now = Date.now();
    for (const [key, hold] of entries) if (!holds(hold, now)) entries.delete(key);
    if (change(entries, now) || entries.size !== size) save();
}

/**
 * Holds prunes off for `ms`: an image that was pulled or whose container was removed is used by
 * none until the next steps of the caller, and so is the network.
 */
const hold = (key, ms = HOLD_MS) => editHolds((entries, now) => entries.set(key, { first: now, since: now, ms }));
const release = (key) => editHolds((entries) => entries.delete(key));
/** For a further step, which takes up to `extra` ms: the ones after it need the time again. */
const renewHolds = (extra = 0) => editHolds((entries, now) => {
    for (const entry of entries.values()) Object.assign(entry, { since: now, ms: HOLD_MS + extra });
    return entries.size > 0;
});

const forgetHolds = () => editHolds(() => false);

/** Whether the agent still has to see to this container. */
const isBusy = (name) => Boolean(get(name)?.wanted || get(name)?.create);

/** Why nothing may be pruned now, or null. */
function pruneBlocker() {
    const busy = names().filter(isBusy);
    if (busy.length) return `Docker has yet to finish a stop, start or create of ${busy.join(', ')}`;
    const now = Date.now();
    const held = [...load().holds].filter(([, entry]) => holds(entry, now)).map(([key]) => key);
    return held.length ? `${held.join(', ')} was pulled, removed or created a short while ago, and may be about to be used` : null;
}

// For testing: as after a restart of the agent
const _reload = () => { state = null; };

module.exports = {
    FILE, KEEP_MS, get, names, isBusy, stopSent, stopAnswered, seen, startSent, settled, unwanted, rejoin, gone, postpone, expire,
    creates, removalSent, removed, createAsked, createEnded, hold, release, renewHolds, forgetHolds, pruneBlocker, _reload,
};
