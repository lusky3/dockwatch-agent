// Port of upstream's crons/prune.php: removes unused images, volumes and
// networks, each only with its switch on. Unlike upstream, only unnamed volumes
// are ever removed, and nothing is pruned while an update is in the way.
const { truthy } = require('../middleware/params');
const { orphanImages, orphanVolumes, orphanNetworks } = require('../utils/containerActions');
const { runStrict } = require('../utils/dockerCli');
const { clearCache } = require('../utils/processList');
const pending = require('../utils/pending');
const { whilePruning } = require('../utils/pruneLock');
const update = require('./update');

const PRUNE_TIMEOUT_MS = 15 * 60_000;

/**
 * Why nothing may be pruned now, or null. What an update, of the agent or by a
 * primary, has pulled or set aside is used by no running container, and would go.
 */
function blocker() {
    const names = [...update.replacing()];
    if (names.length) return `${names.join(', ')} is being updated`;
    if (update.updating()) return 'an update or restart is in progress';
    if (!update.unfinished()) return pending.pruneBlocker();
    return `an earlier update is unfinished (${[...update.unfinishedNames()].join(', ')}), the log of the pulls job says why`;
}

/**
 * Runs a command that removes, with updates held back meanwhile, or calls
 * `refuse` with why it must not run now.
 */
const unlessUpdating = (command, refuse) => whilePruning(() => {
    const reason = blocker();
    return reason ? refuse(reason) : command();
});

/** From API 1.42 `volume prune` leaves named volumes; before it, they go too. */
async function keepsNamedVolumes(log) {
    const version = (await runStrict(['version', '--format', '{{.Client.APIVersion}}'])).trim();
    const [major, minor] = version.split('.').map(Number);
    if (major > 1 || (major === 1 && minor >= 42)) return true;
    log(`volumes not pruned: Docker API '${version}' would remove named volumes too`);
    return false;
}

const TYPES = [
    { type: 'image', key: 'autoPruneImages', list: orphanImages, flags: '-af', idOf: (image) => image.ID },
    { type: 'volume', key: 'autoPruneVolumes', list: async () => JSON.parse(await orphanVolumes({ unnamedOnly: true })), flags: '-f', idOf: (volume) => volume.Name, allowed: keepsNamedVolumes },
    { type: 'network', key: 'autoPruneNetworks', list: orphanNetworks, flags: '-f', idOf: (network) => network.Name },
];

/** Prunes one type. Resolves whether it did. Never rejects, so that the others go on. */
async function prune({ type, flags, idOf, allowed }, items, log) {
    const ids = items.map(idOf).join(' ');
    const what = type === 'image'
        ? `every image no container uses is removed, not only the ${items.length} dangling: ${ids}`
        : `${items.length} unused: ${ids}`;
    try {
        if (allowed && !await allowed(log)) return false;
        // Asked again for each: an update can start between two
        return await unlessUpdating(async () => {
            log(`pruning ${type}s, ${what}`);
            const output = await runStrict([type, 'prune', flags], { timeoutMs: PRUNE_TIMEOUT_MS });
            log(`${type} prune: ${output.trim()}`);
            return true;
        }, (reason) => {
            log(`${type}s not pruned: ${reason}`);
            return false;
        });
    } catch (error) {
        log(`${type} prune failed: ${update.reasonOf(error)}`);
        return false;
    } finally {
        clearCache();
    }
}

async function run({ settings, log }) {
    const reason = blocker();
    if (reason) {
        log(`nothing pruned: ${reason}`);
        return { notifications: [] };
    }

    // All listed before anything is removed, so that an unreadable Docker removes nothing
    const lists = [];
    for (const kind of TYPES) {
        if (truthy(settings[kind.key])) lists.push([kind, await kind.list()]);
        else log(`Auto prune ${kind.type}s disabled`);
    }

    const counts = { network: 0, volume: 0, image: 0 };
    let imageList = [];
    for (const [kind, items] of lists) {
        if (!items.length || !await prune(kind, items, log)) continue;
        counts[kind.type] = items.length;
        if (kind.type === 'image') imageList = items.map((image) => ({ cr: image.Repository, created: image.CreatedSince, size: image.Size }));
    }

    if (!Object.values(counts).some(Boolean)) return { notifications: [] };
    return { notifications: [{ trigger: 'prune', payload: { event: 'prune', ...counts, imageList } }] };
}

module.exports = { run, unlessUpdating };
