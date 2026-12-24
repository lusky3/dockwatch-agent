// Upstream's getExpandedProcessList(): `docker ps` rows with inspect, stats and
// image size attached. The primary builds its overview from this.
const { runStrict, runJson, dockerStats, toJsonArray } = require('./dockerCli');

const CACHE_MS = 10_000;

let cache = null;

async function expand(strict) {
    // Strict, so that an unavailable daemon is an error and not an empty host
    const processes = JSON.parse(toJsonArray(await runStrict(['ps', '--all', '--no-trunc', '--size=false', '--format', '{{json .}}'])));
    if (!processes.length) return processes;

    const [inspects, stats, images] = (await Promise.all([
        runJson(['inspect', ...processes.map((p) => p.ID)], { strict }),
        dockerStats({ strict }),
        runJson(['images'], { strict }),
    ])).map((json) => JSON.parse(json));

    // By ID: a container can disappear between ps and inspect, and legacy links
    // give a row several names
    const inspectById = new Map(inspects.map((i) => [i.Id, i]));
    const statsByName = new Map(stats.map((s) => [s.Name, s]));
    const sizeById = new Map(images.map((i) => [i.ID, i.Size]));

    return processes.map((process) => {
        const inspect = inspectById.get(process.ID);
        const stat = stats.find((s) => s.ID === process.ID) || statsByName.get(process.Names);
        const size = sizeById.get(String(inspect?.Image || '').replace('sha256:', '').slice(0, 12));
        return {
            ...process,
            inspect: [inspect ?? null],
            ...(stat && { stats: stat }),
            ...(size && { size }),
        };
    });
}

/**
 * Cached for 10 s, with concurrent callers sharing the call in flight. A
 * `strict` call rejects a partial answer, and so neither uses nor fills the cache.
 */
function getExpandedProcessList({ strict = false } = {}) {
    if (strict) return expand(true);
    if (cache && Date.now() < cache.expires) return cache.promise;
    const entry = { expires: Infinity, promise: expand(false) };
    entry.promise.then(
        () => { entry.expires = Date.now() + CACHE_MS; },
        () => { if (cache === entry) cache = null; },
    );
    cache = entry;
    return entry.promise;
}

function clearCache() {
    cache = null;
}

module.exports = { getExpandedProcessList, clearCache };
