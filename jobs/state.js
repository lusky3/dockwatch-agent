// Port of upstream's crons/state.php: stores the process list in file/state,
// gives new containers a settings row and reports what changed.
const crypto = require('node:crypto');
const getDb = require('../utils/database');
const { readJsonFile, writeJsonFile } = require('../utils/fileStore');
const { truthy } = require('../middleware/params');
const { getExpandedProcessList } = require('../utils/processList');
const { getContainerRow } = require('../utils/settings');
const update = require('./update');

// An update sets the old container aside under this name until it succeeds
const isVisible = (container) => !String(container.Names).endsWith(update.SUFFIX);

const percent = (value) => Number.parseFloat(value) || 0;

const reported = new Set();

/**
 * Adds rows for the names that have none. Those in `known` have been here
 * without one, as 2.0 let a primary store the list alone. (Upstream leaves them
 * without.) They get no row that would have them updated: they never were, so
 * someone has to choose that.
 */
function addRows(names, known, settings, log) {
    const insert = getDb().prepare('INSERT OR IGNORE INTO container_settings (hash, updates, frequency) VALUES (?, ?, ?)');
    for (const name of names) {
        if (known.has(name) && Number(settings.updates) === 1) {
            if (!getContainerRow(name) && !reported.has(name)) {
                reported.add(name);
                log(`${name} has no settings, so it is not checked for updates: choose them for it in Dockwatch`);
            }
            continue;
        }
        const hash = crypto.createHash('md5').update(name).digest('hex');
        const { changes } = insert.run(hash, settings.updates || 3, settings.updatesFrequency || '0 2 * * *');
        if (changes) log(`added settings for ${name}`);
    }
}

function stateChanges(previous, current, muted) {
    const before = new Map(previous.map((c) => [c.Names, c.State]));
    const listed = new Set(current.map((c) => c.Names));
    const named = (containers) => containers.filter((c) => !muted(c.Names)).map((c) => ({ container: c.Names }));
    return {
        added: named(current.filter((c) => !before.has(c.Names))),
        removed: named(previous.filter((c) => !listed.has(c.Names))),
        stateChange: current
            .filter((c) => before.has(c.Names) && before.get(c.Names) !== c.State && !muted(c.Names))
            .map((c) => ({ container: c.Names, previous: before.get(c.Names), current: c.State })),
    };
}

function highUsage(current, settings, muted) {
    const cpuThreshold = percent(settings.cpuThreshold);
    const memThreshold = percent(settings.memThreshold);
    const cpuAmount = Number.parseInt(settings.cpuAmount, 10) || 0;
    const cpu = [];
    const mem = [];
    for (const { Names: container, stats } of current) {
        if (muted(container)) continue;
        // Upstream sends the divided figure as text with two decimals
        const share = cpuAmount > 0 ? (percent(stats?.CPUPerc) / cpuAmount).toFixed(2) : percent(stats?.CPUPerc);
        if (cpuThreshold > 0 && Number(share) > cpuThreshold) cpu.push({ container, usage: share });
        const used = percent(stats?.MemPerc);
        if (memThreshold > 0 && used > memThreshold) mem.push({ container, usage: used });
    }
    return { cpu, mem };
}

function notificationsFor(previous, current, busy, settings) {
    const muted = (name) => busy.has(name) || truthy(getContainerRow(name)?.disableNotifications);
    const { added, removed, stateChange } = stateChanges(previous, current, muted);
    const { cpu, mem } = highUsage(current, settings, muted);
    return [
        ['added', added, { event: 'state', added }],
        ['removed', removed, { event: 'state', removed }],
        ['stateChange', stateChange, { event: 'state', changes: stateChange }],
        ['cpuHigh', cpu, { event: 'usage', cpu, cpuThreshold: settings.cpuThreshold }],
        ['memHigh', mem, { event: 'usage', mem, memThreshold: settings.memThreshold }],
    ].filter(([, found]) => found.length).map(([trigger, , payload]) => ({ trigger, payload }));
}

async function run({ settings, log }) {
    // Others write the file too, so any shape is possible
    const stored = readJsonFile('state');
    const previous = (Array.isArray(stored) ? stored : []).filter((c) => c?.Names && isVisible(c));

    // Fresh, and rejects rather than answer in part, so nothing below sees a partial host
    const { result, names: busy } = await update.watching(() => getExpandedProcessList({ strict: true }));
    const listed = result.filter(isVisible);
    // As upstream: an empty list neither replaces the file nor reports removals
    if (!listed.length) {
        log('no containers listed, state not updated');
        return { notifications: [] };
    }

    // A container being replaced comes and goes, so it keeps the entry it had
    const current = [...listed.filter((c) => !busy.has(c.Names)), ...previous.filter((c) => busy.has(c.Names))];

    const known = new Set(previous.map((c) => c.Names));
    addRows(current.map((c) => c.Names), known, settings, log);
    // Nothing to compare with on the first run
    const notifications = previous.length ? notificationsFor(previous, current, busy, settings) : [];

    // Last, so that a failure above is tried again on the next run
    writeJsonFile('state', current);
    log(`state written for ${current.length} containers`);
    for (const { trigger, payload } of notifications) log(`${trigger}: ${JSON.stringify(payload)}`);
    return { notifications };
}

module.exports = { run };
