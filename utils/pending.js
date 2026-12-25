// How long prunes are held off, which the agent has to remember over its own restart.
//
// holds, by image or container name: when the hold began
const fs = require('node:fs');
const path = require('node:path');
const { CONFIG_DIR, writeRecord } = require('./fileStore');

const FILE = path.join(CONFIG_DIR, 'pending-actions.json');
const HOLD_MS = 30 * 60_000;

let holds = null;

// A clock that was set back does not make it longer
const within = (since, ms) => Date.now() >= since && Date.now() - since < ms;

function save() {
    try {
        writeRecord(FILE, holds.size ? { holds: Object.fromEntries(holds) } : null);
    } catch (error) {
        console.warn(`WARNING: ${FILE} cannot be written: ${error.message}`);
    }
}

/** Anything else in the file, as an earlier version left it, is deleted and not acted on. */
function load() {
    if (holds) return holds;
    let text = null;
    let stored = null;
    try {
        text = fs.readFileSync(FILE, 'utf8');
        stored = JSON.parse(text)?.holds;
    } catch {
        // None, or not readable
    }
    // A map, as a container can be called `constructor`
    holds = new Map(Object.entries(stored && typeof stored === 'object' ? stored : {}).filter(([, since]) => Number.isFinite(since)));
    if (text !== null) save();
    return holds;
}

/** Holds prunes off for a while: an image that was pulled, or whose container was removed, is used by none until the create. */
function hold(key) {
    load().set(key, Date.now());
    save();
}

function release(...keys) {
    load();
    if (keys.filter((key) => holds.delete(key)).length) save();
}

/** Why nothing may be pruned now, or null. */
function pruneBlocker() {
    release(...[...load()].filter(([, since]) => !within(since, HOLD_MS)).map(([key]) => key));
    return holds.size ? `${[...holds.keys()].join(', ')} was pulled or removed a short while ago, and a container may be about to be created` : null;
}

// For testing: as after a restart of the agent
const _reload = () => { holds = null; };

module.exports = { FILE, within, load, hold, release, pruneBlocker, _reload };
