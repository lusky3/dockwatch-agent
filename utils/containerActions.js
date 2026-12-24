// Container actions shared by the API and the scheduled jobs, so that both go
// through the same per-container queue.
const crypto = require('node:crypto');
const getDocker = require('./docker');
const getDb = require('./database');
const { run, runStrict, runJson, assertRef } = require('./dockerCli');
const { writeJsonFile } = require('./fileStore');
const { clearCache } = require('./processList');
const buildCreatePayload = require('./createPayload');
const { truthy } = require('../middleware/params');

const ACTION_TIMEOUT_MS = 150_000;

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

// A primary stops waiting after its remoteServerTimeout and sends the next step
// of an update anyway, so the agent keeps the steps in order.
const queues = new Map();
/** Runs fn after the steps already queued for `name`. Calling it again for that name from fn deadlocks. */
function inOrder(name, fn) {
    const next = (queues.get(name) || Promise.resolve()).catch(() => {}).then(() => fn());
    queues.set(name, next);
    const clear = () => { if (queues.get(name) === next) queues.delete(name); };
    next.then(clear, clear);
    return next;
}

function stopContainer(name) {
    const row = getDb().prepare('SELECT shutdownDelay, shutdownDelaySeconds FROM containers WHERE hash = ?').get(md5(name));
    const args = ['container', 'stop'];
    let timeoutMs = ACTION_TIMEOUT_MS;
    if (truthy(row?.shutdownDelay)) {
        const seconds = Number(row.shutdownDelaySeconds) >= 5 ? Math.min(Math.floor(row.shutdownDelaySeconds), 3600) : 120;
        args.push('-t', String(seconds));
        timeoutMs = Math.max(timeoutMs, (seconds + 30) * 1000);
    }
    return run([...args, name], { timeoutMs });
}

const startContainer = (name) => run(['container', 'start', name], { timeoutMs: ACTION_TIMEOUT_MS });

/**
 * Creates a container from inspect data without starting it. Not queued.
 * @param {object} dependencyFile  from refreshDependencies(), with a recreated parent's new id
 */
async function createFromInspect(inspect, dependencyFile) {
    const { container, payload, debug } = buildCreatePayload(inspect, dependencyFile);
    const name = assertRef(container);
    try {
        const created = await getDocker().createContainer({ _query: { name }, _body: payload });
        return { Id: created.id, debug };
    } finally {
        clearCache();
    }
}

/**
 * Rebuilds the dependency file: which containers use another's network. A
 * dependent whose parent is gone is left out. Rejects, keeping the file, if
 * Docker cannot be asked.
 */
async function refreshDependencies() {
    const ids = (await runStrict(['ps', '--all', '--quiet', '--no-trunc'])).split(/\s+/).filter(Boolean);
    const containers = ids.length ? JSON.parse(await runJson(['inspect', ...ids])) : [];
    const nameOf = (c) => c.Name.replace(/^\//, '');
    // NetworkMode names the parent by id or by name
    const byRef = new Map(containers.flatMap((c) => [[c.Id, c], [nameOf(c), c]]));

    const dependencies = {};
    for (const container of containers) {
        const mode = String(container.HostConfig?.NetworkMode || '');
        const parent = mode.startsWith('container:') && byRef.get(mode.slice('container:'.length));
        if (!parent) continue;
        dependencies[nameOf(parent)] ??= { id: parent.Id, containers: [] };
        dependencies[nameOf(parent)].containers.push(nameOf(container));
    }
    writeJsonFile('dependency', dependencies);
    return dependencies;
}

/** Restarts a container, then those using its network. Queues each, so do not call it from inOrder(). */
async function restartWithDependencies(name) {
    assertRef(name);
    const dependencies = await refreshDependencies();
    try {
        for (const target of [name, ...(dependencies[name]?.containers || [])]) {
            await inOrder(target, async () => {
                await stopContainer(target);
                await startContainer(target);
            });
        }
    } finally {
        clearCache();
    }
}

module.exports = {
    inOrder, stopContainer, startContainer, createFromInspect, refreshDependencies, restartWithDependencies,
};
