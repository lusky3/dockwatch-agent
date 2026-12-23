const crypto = require('node:crypto');
const getDocker = require('../utils/docker');
const getDb = require('../utils/database');
const { run, runStreams, runStrict, runJson, toJsonArray, assertRef } = require('../utils/dockerCli');
const { readJsonFile } = require('../utils/fileStore');
const { clearCache } = require('../utils/processList');
const autoRun = require('../utils/autoRun');
const buildCreatePayload = require('../utils/createPayload');
const { truthy } = require('../middleware/params');

// Endpoints whose upstream result is Docker CLI output run the CLI, so their
// shapes match by construction. A docker command that fails is still HTTP 200
// with docker's error text as the result, like upstream.

const ACTION_TIMEOUT_MS = 150_000;
const LONG_TIMEOUT_MS = 15 * 60_000;
const STATS_TIMEOUT_MS = 60_000;

const send = (res, result) => res.json({ code: 200, response: { result } });

/** Wraps a handler that returns the result; thrown errors keep their status. */
const handle = (fn) => async (req, res) => {
    try {
        send(res, await fn(req.params_));
    } catch (error) {
        const status = error.status || 500;
        res.status(status).json({ code: status, error: error.message });
    }
};

/** A handler that changes containers or images, so the cached state is stale. */
const mutate = (fn) => handle(async (params) => {
    try {
        return await fn(params);
    } finally {
        clearCache();
    }
});

const need = (params, key) => {
    if (!params[key]) throw Object.assign(new Error(`Missing ${key} parameter`), { status: 400 });
    return params[key];
};
const ref = (params, key) => assertRef(need(params, key));
const words = (value) => (typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : []);
/** `params` split into arguments, honouring quotes as upstream's shell does. No shell runs. */
const split = (value) => (typeof value === 'string' ? value.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+|\S+/g) || [] : [])
    .map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'));
/** A space-separated list of names, each of which must not look like an option. */
const refs = (value) => {
    const names = words(value);
    names.forEach(assertRef);
    return names.length ? names : [assertRef('')];
};
// A primary stops waiting after its remoteServerTimeout and sends the next step
// of an update anyway, so the agent keeps the steps in order.
const queues = new Map();
function inOrder(name, fn) {
    const next = (queues.get(name) || Promise.resolve()).catch(() => {}).then(() => fn());
    queues.set(name, next);
    const clear = () => { if (queues.get(name) === next) queues.delete(name); };
    next.then(clear, clear);
    return next;
}
const pulls = new Map();

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const parse = (json) => JSON.parse(json);
const shortId = (id) => String(id || '').replace('sha256:', '').slice(0, 12);

// --- Read ---

const getProcessList = handle((params) => {
    const custom = split(params.params);
    if (!truthy(params.format) && custom.length) return run(['ps', ...custom]);
    return runJson(['ps', '--all', '--no-trunc', '--size=false']);
});

const getStats = handle(() => runJson(['stats', '--all', '--no-trunc', '--no-stream'], { timeoutMs: STATS_TIMEOUT_MS }));

const getContainerInspect = handle((params) => {
    const names = refs(need(params, 'name'));
    const custom = split(params.params);
    if (!truthy(params.format) && custom.length) return run(['inspect', ...names, ...custom]);
    return runJson(['inspect', ...names]);
});

// Timestamps put the two streams back in the order they were written
const getContainerLogs = handle(async (params) => {
    const { stdout, stderr } = await runStreams(['logs', '--timestamps', ref(params, 'name')], { timeoutMs: ACTION_TIMEOUT_MS });
    const lines = [stdout, stderr].flatMap((stream) => {
        let time = '';
        return stream.split(/(?<=\n)/).filter(Boolean).map((line) => {
            const stamped = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) /.exec(line);
            if (stamped) time = stamped[1];
            return { time, text: stamped ? line.slice(stamped[0].length) : line };
        });
    });
    const output = lines.sort((x, y) => (x.time > y.time) - (x.time < y.time)).map((line) => line.text).join('');
    // The primary puts this into its page as HTML, and a container can write anything.
    // (Upstream does not escape it.)
    return output.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
        .replaceAll('\n', '<br>').replaceAll('[36m', '').replaceAll('[31m', '').replaceAll('[0m', '');
});

const getContainerPorts = handle((params) => run(['port', ref(params, 'name'), ...split(params.params)]));

const getImagesSizes = handle(async () => {
    const images = parse(await runJson(['images']));
    return JSON.stringify(images.map(({ ID, Size }) => ({ ID, Size })));
});

const getNetworks = handle((params) => {
    const args = split(params.params);
    return run(['network', ...(args.length ? args : ['ls'])]);
});

// A daemon without containers is still reachable
const getPermissions = handle(() => runStrict(['ps', '--quiet']).then(() => 'true', (error) => {
    if (error.code) throw error; // the CLI itself could not be run
    return 'false';
}));

// --- Orphans and unused ---

/** Short IDs of the images behind any container. Throws if they cannot be listed. */
async function usedImages() {
    const ids = words(await runStrict(['ps', '--all', '--quiet', '--no-trunc']));
    if (!ids.length) return new Set();
    return new Set(parse(await runJson(['inspect', ...ids])).map((c) => shortId(c.Image)));
}

// Upstream means dangling images here, not containers
const getOrphansContainers = handle(async () => {
    const used = await usedImages();
    const dangling = parse(await runJson(['images', '-f', 'dangling=true']));
    return JSON.stringify(dangling.filter((image) => !used.has(shortId(image.ID))));
});

// Upstream means images no container uses
const getUnusedContainers = handle(async () => {
    const used = await usedImages();
    const images = parse(await runJson(['images']));
    return JSON.stringify(images
        .filter((image) => !used.has(shortId(image.ID)))
        .map(({ ID, Repository, Tag }) => ({ ID, Repository, Tag })));
});

const getOrphansNetworks = handle(async () => {
    const orphans = [];
    for (const network of parse(await runJson(['network', 'ls']))) {
        if (['bridge', 'host', 'none'].includes(network.Name)) continue;
        const [inspect] = parse(await runJson(['network', 'inspect', network.ID]));
        if (inspect && Object.keys(inspect.Containers || {}).length === 0) orphans.push(network);
    }
    return JSON.stringify(orphans);
});

const getOrphansVolumes = handle(() => runJson(['volume', 'ls', '-f', 'dangling=true']));

// --- Container actions ---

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

const logLine = (action, output) => `docker/container/${action}: ${JSON.stringify(output)}`;

function dependenciesOf(name) {
    const list = readJsonFile('dependency')?.[name]?.containers;
    return Array.isArray(list) ? list.filter((d) => typeof d === 'string' && d && !d.startsWith('-')) : [];
}

/**
 * Run the steps for a container and, when asked, for the containers that depend
 * on it. With `dependencies` the result is upstream's list of log lines.
 */
const containerAction = (steps, heading) => mutate(async (params) => {
    const name = ref(params, 'name');
    const log = [];
    let output;
    const apply = async (target) => {
        for (const [action, fn] of steps) {
            output = await inOrder(target, () => fn(target));
            log.push(logLine(action, output));
        }
    };

    await apply(name);
    if (!truthy(params.dependencies)) return output;

    const dependencies = dependenciesOf(name);
    if (dependencies.length) {
        log.push(heading);
        for (const dependency of dependencies) await apply(dependency);
    }
    return log;
});

// The headings, typos included, are upstream's
const postContainerStart = containerAction([['start', startContainer]], 'starting dependenices...');
const postContainerStop = containerAction([['stop', stopContainer]], 'stopping dependenices...');
const postContainerRestart = containerAction([['stop', stopContainer], ['start', startContainer]], 'restarting dependencies...');

const containerCommand = (...command) => mutate((params) => {
    const name = ref(params, 'name');
    return inOrder(name, () => run(['container', ...command, name], { timeoutMs: ACTION_TIMEOUT_MS }));
});

const postContainerKill = containerCommand('kill');

const postContainerRemove = containerCommand('rm', '-f');

// `name` is an image reference here
const postContainerPull = mutate(async (params) => {
    const image = ref(params, 'name');
    const pull = run(['image', 'pull', image], { timeoutMs: LONG_TIMEOUT_MS });
    pulls.set(image, pull);
    try {
        return await pull;
    } finally {
        if (pulls.get(image) === pull) pulls.delete(image);
    }
});

const postImageRemove = mutate((params) => run(['image', 'rm', ref(params, 'image')], { timeoutMs: ACTION_TIMEOUT_MS }));

// The primary sends `id` for networks and `name` for volumes
const postNetworkRemove = mutate((params) => run(['network', 'rm', assertRef(params.id || params.name)]));

const postVolumeRemove = mutate((params) => run(['volume', 'rm', assertRef(params.name || params.id)]));

// --- Create ---

function parseInspect(value) {
    try {
        const inspect = typeof value === 'string' ? JSON.parse(value) : value;
        if ((Array.isArray(inspect) ? inspect[0] : inspect)?.Config) return inspect;
    } catch { /* reported below */ }
    throw Object.assign(new Error('Invalid inspect parameter'), { status: 400 });
}

// Creates but does not start: the primary starts it. It has already removed the
// original by now, so a refusal must reach it with Docker's own message.
const postContainerCreate = mutate(async (params) => {
    const inspect = parseInspect(need(params, 'inspect'));
    let debug;
    try {
        const built = buildCreatePayload(inspect, readJsonFile('dependency'));
        debug = built.debug;
        const name = assertRef(built.container);
        // _query and _body keep the payload, environment values included, out of the URL
        // Queued behind the stop and remove of this name, and ahead of its start
        const created = await inOrder(name, async () => {
            await pulls.get(built.payload.Image)?.catch(() => {});
            return getDocker().createContainer({ _query: { name }, _body: built.payload });
        });
        return { Id: created.id, Warnings: [], debug };
    } catch (error) {
        return { message: error.json?.message || error.message, debug };
    }
});

// Upstream no longer has create/compose; unchanged
const getCreateCompose = async (req, res) => {
    const { name } = req.params_;
    if (!name) return res.status(400).json({ code: 400, error: 'Missing required param(s)' });
    try {
        const container = getDocker().getContainer(assertRef(name));
        const data = await container.inspect();
        const compose = buildComposeFromInspect(data);
        res.json({ code: 200, response: { result: compose } });
    } catch (error) {
        const status = error.status || 500;
        res.status(status).json({ code: status, error: error.message });
    }
};

const getCreateRun = handle(async (params) => {
    const name = ref(params, 'name');
    try {
        const [container] = parse(toJsonArray(await runStrict(['inspect', name, '--format', '{{json .}}'])));
        const [image] = parse(await runJson(['inspect', assertRef(container?.Config?.Image)]));
        return autoRun(container, image || {});
    } catch (error) {
        if (error.status) throw error;
        return error.message;
    }
});

function extractPorts(portBindings) {
    const ports = [];
    if (!portBindings) return ports;
    for (const [containerPort, bindings] of Object.entries(portBindings)) {
        for (const b of bindings ?? []) {
            ports.push(`${b.HostPort}:${containerPort.replace('/tcp', '')}`);
        }
    }
    return ports;
}

function buildComposeFromInspect(data) {
    const svc = { image: data.Config.Image };
    const cName = data.Name.replace(/^\//, '');

    if (data.Config.Env?.length) {
        svc.environment = data.Config.Env;
    }
    const ports = extractPorts(data.HostConfig.PortBindings);
    if (ports.length) svc.ports = ports;
    if (data.HostConfig.Binds?.length) {
        svc.volumes = data.HostConfig.Binds;
    }
    if (data.HostConfig.RestartPolicy?.Name) {
        svc.restart = data.HostConfig.RestartPolicy.Name;
    }

    return { services: { [cName]: svc } };
}

const postLogin = handle((params) => {
    const registry = ref(params, 'registry');
    const username = String(need(params, 'username'));
    const password = String(need(params, 'password'));
    // The password goes on stdin so it never shows in the process list
    return run(['login', registry, '-u', username, '--password-stdin'], { input: password, timeoutMs: ACTION_TIMEOUT_MS });
});

const getContainerShell = handle(async (params) => {
    const name = ref(params, 'name');
    const command = String(need(params, 'params'));
    const output = await run(['exec', name, 'sh', '-c', command], { timeoutMs: ACTION_TIMEOUT_MS });
    // ANSI escape sequences
    // eslint-disable-next-line no-control-regex
    return JSON.stringify(output.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '').trim());
});

const getComposeCommand = mutate((params) => {
    const name = ref(params, 'name');
    return run(['compose', ...split(need(params, 'params')), name], { timeoutMs: LONG_TIMEOUT_MS });
});

module.exports = {
    getProcessList, getContainerInspect, getContainerLogs,
    postContainerStart, postContainerStop, postContainerRestart,
    postContainerKill, postContainerPull, postContainerRemove, postContainerCreate,
    getContainerPorts, getCreateCompose, getCreateRun,
    postImageRemove, getImagesSizes,
    getNetworks, postNetworkRemove,
    getOrphansContainers, getOrphansNetworks, getOrphansVolumes,
    getPermissions, getStats, getUnusedContainers, postVolumeRemove,
    postLogin, getContainerShell, getComposeCommand
};
