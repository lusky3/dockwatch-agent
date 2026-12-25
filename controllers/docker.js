const getDocker = require('../utils/docker');
const { run, runStreams, runStrict, runJson, dockerStats, toJsonArray, assertRef } = require('../utils/dockerCli');
const { readJsonFile } = require('../utils/fileStore');
const pending = require('../utils/pending');
const { clearCache } = require('../utils/processList');
const { whileUpdating } = require('../utils/pruneLock');
const { createForCaller } = require('../utils/settle');
const autoRun = require('../utils/autoRun');
const buildCreatePayload = require('../utils/createPayload');
const {
    inOrder, inOrderOf, stopContainer, startContainer, killContainer, removeContainer, shortId, usedImages, orphanImages, orphanNetworks, orphanVolumes,
} = require('../utils/containerActions');
const { truthy } = require('../middleware/params');

// Endpoints whose upstream result is Docker CLI output run the CLI, so their
// shapes match by construction. A docker command that fails is still HTTP 200
// with docker's error text as the result, like upstream.

const ACTION_TIMEOUT_MS = 150_000;
const LONG_TIMEOUT_MS = 15 * 60_000;
const HOLD_AFTER_PULL_MS = 15 * 60_000;
const INSPECT_TIMEOUT_MS = 15_000;

const send = (res, result) => res.json({ code: 200, response: { result } });

/** Wraps a handler that returns the result; thrown errors keep their status. */
const handle = (fn) => async (req, res) => {
    try {
        send(res, await fn(req.params_, req));
    } catch (error) {
        const status = error.status || 500;
        res.status(status).json({ code: status, error: error.message });
    }
};

/** A handler that changes containers or images, so the cached state is stale. */
const mutate = (fn) => handle(async (params, req) => {
    try {
        return await fn(params, req);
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
const pulls = new Map();

const parse = (json) => JSON.parse(json);

// --- Read ---

const getProcessList = handle((params) => {
    const custom = split(params.params);
    if (!truthy(params.format) && custom.length) return run(['ps', ...custom]);
    return runJson(['ps', '--all', '--no-trunc', '--size=false']);
});

const getStats = handle(() => dockerStats());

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

// Upstream means dangling images here, not containers
const getOrphansContainers = handle(async () => JSON.stringify(await orphanImages()));

// Upstream means images no container uses
const getUnusedContainers = handle(async () => {
    const used = await usedImages();
    const images = parse(await runJson(['images']));
    return JSON.stringify(images
        .filter((image) => !used.has(shortId(image.ID)))
        .map(({ ID, Repository, Tag }) => ({ ID, Repository, Tag })));
});

const getOrphansNetworks = handle(async () => JSON.stringify(await orphanNetworks()));

const getOrphansVolumes = handle(() => orphanVolumes());

// --- Container actions ---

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
    // In one turn: an update between a stop and a start would take the container for a stopped one
    const apply = (target) => inOrderOf(target, async () => {
        for (const [action, fn] of steps) {
            output = await fn(target);
            log.push(logLine(action, output));
        }
    });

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
const postContainerRestart = containerAction([['stop', (name) => stopContainer(name, { restarting: true })], ['start', startContainer]], 'restarting dependencies...');

const postContainerKill = mutate((params) => {
    const name = ref(params, 'name');
    return inOrderOf(name, () => killContainer(name));
});

const postContainerRemove = mutate((params) => {
    const name = ref(params, 'name');
    const earlier = pending.creates();
    // A running prune would take its image, which the next step may need
    return inOrderOf(name, () => whileUpdating(() => removeContainer(name, earlier)));
});

// `name` is an image reference here
const postContainerPull = mutate(async (params) => {
    const image = ref(params, 'name');
    const pull = whileUpdating(async () => {
        // Until the create, which is some requests away. Also if it is given up on: Docker can go on.
        pending.hold(image, LONG_TIMEOUT_MS + HOLD_AFTER_PULL_MS);
        try {
            return await run(['image', 'pull', image], { timeoutMs: LONG_TIMEOUT_MS });
        } finally {
            pending.hold(image, HOLD_AFTER_PULL_MS);
        }
    });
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
// original by now, so a refusal must reach it with Docker's own message, and what
// Docker has not answered is seen to by the agent.
const postContainerCreate = mutate(async (params, req) => {
    const inspect = parseInspect(need(params, 'inspect'));
    let debug;
    let name;
    try {
        const built = buildCreatePayload(inspect, readJsonFile('dependency'));
        debug = built.debug;
        name = assertRef(built.container);
        const source = Array.isArray(inspect) ? inspect[0] : inspect;
        // From here on, as the steps before it can take minutes
        pending.createAsked(name, source, Boolean(source.State?.Running));
        // Queued behind the stop and remove of this name, and ahead of its start
        const Id = await inOrder(name, async () => {
            await pulls.get(built.payload.Image)?.catch(() => {});
            // A caller that has gone sends no start
            return whileUpdating(() => createForCaller(name, built.payload, () => Boolean(req.socket?.destroyed)));
        });
        return { Id, Warnings: [], debug };
    } catch (error) {
        const reason = error.json?.message || error.message;
        return { message: pending.get(name)?.create ? `${reason}. The agent goes on trying.` : reason, debug };
    }
});

// Upstream no longer has create/compose; unchanged
const getCreateCompose = async (req, res) => {
    const { name } = req.params_;
    if (!name) return res.status(400).json({ code: 400, error: 'Missing required param(s)' });
    // dockerode has no limit of its own
    const abortSignal = AbortSignal.timeout(INSPECT_TIMEOUT_MS);
    try {
        const container = getDocker().getContainer(assertRef(name));
        const data = await container.inspect({ abortSignal });
        const compose = buildComposeFromInspect(data);
        res.json({ code: 200, response: { result: compose } });
    } catch (error) {
        const status = error.status || 500;
        const message = abortSignal.aborted ? 'Docker did not answer the inspect request' : error.message;
        res.status(status).json({ code: status, error: message });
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
    postLogin, getContainerShell, getComposeCommand, split
};
