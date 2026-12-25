// What the agent has to remember over its own restart: the restarts it has yet to hear the
// end of, which jobs/recovery.js finishes, and how long prunes are held off.
//
// restarts, by container name: {id, startedAt, since, stopped}
//   id, startedAt   which container it is, and since when it was running before the stop
//   since           when the stop was sent
//   stopped         Docker has answered the stop, so only the start is still to come
// holds, by image or container name: when the hold began
const fs = require('node:fs');
const path = require('node:path');
const { CONFIG_DIR, writeRecord } = require('./fileStore');

const FILE = path.join(CONFIG_DIR, 'pending-actions.json');
// The agent finishes a restart for this long after its stop was sent, and then never
const LIMIT_MS = 10 * 60_000;
const HOLD_MS = 30 * 60_000;

let state = null;

// A clock that was set back does not make it longer
const within = (since, ms) => Date.now() >= since && Date.now() - since < ms;
const inTime = ({ since }) => within(since, LIMIT_MS);

// Maps, as a container can be called `constructor`
const mapOf = (value, isValid) => new Map(Object.entries(value && typeof value === 'object' ? value : {}).filter(([, entry]) => isValid(entry)));
const isRestart = (entry) => /^[0-9a-f]{64}$/.test(entry?.id) && Number.isFinite(entry.since);

function save() {
    const { restarts, holds } = state;
    try {
        writeRecord(FILE, restarts.size || holds.size ? { restarts: Object.fromEntries(restarts), holds: Object.fromEntries(holds) } : null);
    } catch (error) {
        console.warn(`WARNING: ${FILE} cannot be written: ${error.message}`);
        // An old one could have a container started that was stopped since
        try {
            fs.rmSync(FILE, { force: true });
        } catch {
            // Warned already
        }
    }
}

/** Anything else in the file, as an earlier version left it, is deleted and not acted on. */
function load() {
    if (state) return state;
    let text = null;
    let stored = null;
    try {
        text = fs.readFileSync(FILE, 'utf8');
        stored = JSON.parse(text);
    } catch {
        // None, or not readable
    }
    state = { restarts: mapOf(stored?.restarts, isRestart), holds: mapOf(stored?.holds, Number.isFinite) };
    if (text !== null) save();
    return state;
}

// --- Restarts ---

const get = (name) => load().restarts.get(name);
const names = () => [...load().restarts.keys()];

/** Before the stop of a restart is sent. `row` is the container's inspect data. */
function restartSent(row) {
    load().restarts.set(row.Name.slice(1), { id: row.Id, startedAt: row.State.StartedAt, since: Date.now(), stopped: false });
    save();
}

/** The record for what a caller names, by name or by ID, as [name, record]. */
function find(ref) {
    const name = String(ref).replace(/^\//, '');
    const isId = /^[0-9a-f]+$/.test(name);
    return [...load().restarts].find(([key, { id }]) => key === name || (isId && id.startsWith(name)));
}

function stopAnswered(ref) {
    const [, record] = find(ref) ?? [];
    if (!record) return;
    record.stopped = true;
    save();
}

/** Nothing is done about it any more: it is finished, or someone wants the container down. */
function drop(ref) {
    let found = false;
    for (let entry = find(ref); entry; entry = find(ref)) found = state.restarts.delete(entry[0]);
    if (found) save();
}
const dropAll = () => names().forEach(drop);

/** Goes by Docker's answer to a start. */
function startAnswered(ref, { ok, noAnswer }) {
    const [, record] = find(ref) ?? [];
    // After a stop without an answer, a start that did nothing says the same as one that did
    if (record && !noAnswer && (record.stopped || !ok)) drop(ref);
}

// --- Prunes ---

/** Holds prunes off for a while: an image that was pulled, or whose container was removed, is used by none until the create. */
function hold(key) {
    load().holds.set(key, Date.now());
    save();
}

function release(...keys) {
    const { holds } = load();
    if (keys.filter((key) => holds.delete(key)).length) save();
}

const releaseOld = () => release(...[...load().holds].filter(([, since]) => !within(since, HOLD_MS)).map(([key]) => key));

/** Why nothing may be pruned now, or null. */
function pruneBlocker() {
    const { restarts, holds } = load();
    const waiting = [...restarts].filter(([, record]) => inTime(record)).map(([name]) => name);
    if (waiting.length) return `the restart of ${waiting.join(', ')} is unfinished`;
    const held = [...holds].filter(([, since]) => within(since, HOLD_MS)).map(([key]) => key);
    return held.length ? `${held.join(', ')} was pulled or removed a short while ago, and a container may be about to be created` : null;
}

// For testing: as after a restart of the agent
const _reload = () => { state = null; };

module.exports = { FILE, LIMIT_MS, within, inTime, load, get, names, restartSent, stopAnswered, startAnswered, drop, dropAll, hold, release, releaseOld, pruneBlocker, _reload };
