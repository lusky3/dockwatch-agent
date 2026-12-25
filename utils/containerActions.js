// Container actions shared by the API and the scheduled jobs, so that both go
// through the same per-container queue.
const crypto = require('node:crypto');
const getDocker = require('./docker');
const getDb = require('./database');
const { runStreams, runStrict, runJson, assertRef } = require('./dockerCli');
const { readJsonFile, writeJsonFile } = require('./fileStore');
const { clearCache } = require('./processList');
const pending = require('./pending');
const { whileUpdating } = require('./pruneLock');
const buildCreatePayload = require('./createPayload');
const { truthy } = require('../middleware/params');

const ACTION_TIMEOUT_MS = 150_000;
// Docker can copy an image's files into a new volume first, or the whole image
// with some storage drivers
const CREATE_TIMEOUT_MS = 5 * 60_000;
let createTimeoutMs = CREATE_TIMEOUT_MS;

// An update sets the old container aside under this name until it succeeds. It
// shares volumes with its replacement, so it is no dependent to restart.
const SUFFIX = '-dwa-old';
const isAside = (name) => String(name).endsWith(SUFFIX);
const realName = (name) => (isAside(name) ? name.slice(0, -SUFFIX.length) : name);

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

// A primary stops waiting after its remoteServerTimeout and sends the next step
// of an update anyway, so the agent keeps the steps in order.
const queues = new Map();
/**
 * Runs fn after the steps already queued for `name`. Calling it again for that name from fn deadlocks.
 * Nothing fn waits for may be without a time limit, or the name is blocked until the agent restarts.
 */
function inOrder(name, fn) {
    const next = (queues.get(name) || Promise.resolve()).catch(() => {}).then(() => fn());
    queues.set(name, next);
    const clear = () => { if (queues.get(name) === next) queues.delete(name); };
    next.then(clear, clear);
    return next;
}

/** The container's own name, or `name` if there is no such container or Docker cannot say. */
async function currentName(ref, name) {
    try {
        const [row] = JSON.parse(await runJson(['container', 'inspect', ref], { strict: true }));
        return row?.Name ? realName(row.Name.slice(1)) : name;
    } catch {
        return name;
    }
}

/**
 * inOrder() for what a caller names a container by, which can be its ID or the
 * name an update has set it aside under. Those wait for the turn of its real name.
 */
async function inOrderOf(ref, fn) {
    const name = realName(ref.replace(/^\//, ''));
    // Only this can be an ID or the start of one
    if (!/^[0-9a-f]{1,64}$/.test(name)) return inOrder(name, fn);
    // Asked in the turn of what it was given. That keeps calls in order, and an update may
    // just now have nothing under this name. It ends before the wait for another turn
    // starts, or two that lead to each other could wait for ever.
    const { result } = await inOrder(name, async () => {
        const current = await currentName(ref, name);
        return { result: current === name ? await fn() : inOrder(current, fn) };
    });
    return result;
}

const MAX_GRACE_SECONDS = 3600;

/**
 * The `docker` arguments and timeout that stop `name`, honouring its shutdown delay.
 * @param {object} [inspect]  its inspect data, to also wait out its own grace period:
 *   given up on, a stop still goes on in the daemon
 */
function stopCommand(name, inspect) {
    const row = getDb().prepare('SELECT shutdownDelay, shutdownDelaySeconds FROM container_settings WHERE hash = ?').get(md5(name));
    const args = ['container', 'stop'];
    let timeoutMs = ACTION_TIMEOUT_MS;
    if (truthy(row?.shutdownDelay)) {
        const seconds = Number(row.shutdownDelaySeconds) >= 5 ? Math.min(Math.floor(row.shutdownDelaySeconds), 3600) : 120;
        args.push('-t', String(seconds));
        timeoutMs = Math.max(timeoutMs, (seconds + 30) * 1000);
    }
    if (inspect) {
        const own = inspect.Config?.StopTimeout ?? 0;
        // -1 is no limit
        const grace = own < 0 ? MAX_GRACE_SECONDS : Math.min(own, MAX_GRACE_SECONDS);
        timeoutMs = Math.max(timeoutMs, (grace + 30) * 1000);
    }
    return { args: [...args, name], timeoutMs };
}

// --- Stops and starts, on record in utils/pending.js from before they are sent ---

/** Inspect data of a container by name or ID, or null if there is none. Rejects if Docker cannot say. */
const findContainer = async (ref) => JSON.parse(await runJson(['container', 'inspect', ref], { strict: true }))[0] ?? null;

/** The same, or null if Docker cannot say. */
const inspectRef = (ref) => findContainer(ref).catch(() => null);

/** By name only: Docker also takes one nobody has as the start of an ID. */
const named = (row, name) => (row?.Name === `/${name}` ? row : null);
const look = async (name) => named(await inspectRef(name), name);

const output = ({ stdout, stderr }) => stdout + stderr;
const reasonIn = ({ ok, stderr }) => (ok ? null : stderr.trim() || 'docker command failed');
function orThrow(result) {
    const reason = reasonIn(result);
    if (reason) throw new Error(reason);
}

const NO_CONTAINER = /no such container/i;
// Docker was not asked, or has nothing to stop. After any other failure the
// container can still go down, even when Docker has answered with an error.
const NOT_STOPPING = /no such container|cannot connect to the docker daemon|is not running|permission denied/i;
// Docker has not said no
const NO_ANSWER = /timed out|timeout|cannot connect|error during connect|connection (reset|refused)|\bEOF\b|deadline exceeded|context canceled/i;

/** What the record of a container goes by. */
const keyOf = (ref, row) => (row?.Name ?? ref).replace(/^\//, '');

/**
 * Sends a command that stops a container and may start it again.
 * @param {object|null} row  its inspect data, if there is any to be had
 * @param {boolean} options.wanted  whether it is to run afterwards. It then stays on record until pending.settled().
 */
async function sendStop(ref, row, { wanted, command = stopCommand(ref, row) }) {
    const key = keyOf(ref, row);
    pending.stopSent(key, row, wanted);
    let result = { ok: false };
    let sent = false;
    try {
        result = await runStreams(command.args, { timeoutMs: command.timeoutMs });
        sent = result.ok || !NOT_STOPPING.test(result.stderr);
        return result;
    } finally {
        if (result.ok || !sent) pending.stopAnswered(key, result.ok);
    }
}

/**
 * Starts a container. If Docker does not answer, that stays on record and is seen to later. If it
 * refuses, that is so only for one that the agent, or a stop it gave up on, has taken down.
 * @param {boolean} [options.recorded]  it is on record elsewhere that it is to run
 */
async function sendStart(ref, { recorded = false } = {}) {
    // Only a name leads to the record
    const row = /^\/?[0-9a-f]+$/.test(ref) ? await inspectRef(ref) : null;
    const key = keyOf(ref, row);
    const { stops, wanted } = pending.get(key) ?? {};
    if (stops) {
        const now = row ?? await inspectRef(ref);
        if (now) pending.seen(key, now);
    }
    const known = Boolean(stops || wanted);
    if (known || !recorded) pending.startSent(key);
    let refused = !known;
    try {
        const result = await runStreams(['container', 'start', ref], { timeoutMs: ACTION_TIMEOUT_MS });
        if (result.ok) {
            // It does nothing if the container still runs, and says the same
            pending.settled(key, { restarted: pending.get(key)?.down });
            pending.release(key);
        }
        refused = !result.ok && (NO_CONTAINER.test(result.stderr) || (!known && !NO_ANSWER.test(result.stderr)));
        return result;
    } finally {
        if (refused) pending.unwanted(key);
    }
}

/** Runs a step a primary has asked for, the next of which may need an image or network that nothing uses now. */
async function asStep(timeoutMs, step) {
    pending.renewHolds(timeoutMs);
    try {
        return await step();
    } finally {
        pending.renewHolds();
    }
}

// What a caller names. A stop waits out the container's own grace period, or it would be given up on too early.

async function stopContainer(ref, { restarting = false } = {}) {
    const row = await inspectRef(ref);
    const command = stopCommand(ref, row);
    return asStep(command.timeoutMs, async () => output(await sendStop(ref, row, { wanted: restarting, command })));
}
const startContainer = async (ref) => output(await sendStart(ref));

async function killContainer(ref) {
    const command = { args: ['container', 'kill', ref], timeoutMs: ACTION_TIMEOUT_MS };
    return asStep(command.timeoutMs, async () => output(await sendStop(ref, await inspectRef(ref), { wanted: false, command })));
}

const removeById = (id) => runStreams(['container', 'rm', '-f', id], { timeoutMs: ACTION_TIMEOUT_MS });

/**
 * Removes what a caller names. Unless Docker says that it has gone it stays on record, so that
 * a create of that name can finish it first. By ID: a removal that comes late must not take a
 * new container of that name.
 * @param {Set<object>} earlier  the creates that this takes back, see pending.creates()
 */
async function removeContainer(ref, earlier) {
    let row;
    try {
        row = await findContainer(ref);
    } catch (error) {
        pending.removalSent(keyOf(ref), null, earlier);
        return `Error: not removed, as Docker cannot say which container that is: ${error.message}\n`;
    }
    const key = keyOf(ref, row);
    pending.removalSent(key, row?.Id ?? null, earlier);
    pending.hold(key);
    try {
        const result = await removeById(row?.Id ?? ref);
        if (result.ok || NO_CONTAINER.test(result.stderr)) pending.removed(key);
        return row ? output(result).replaceAll(row.Id, ref) : output(result);
    } finally {
        pending.renewHolds();
    }
}

// --- Create ---

/**
 * Creates that were given up on, by container name: {since, open, ids}. Docker may still
 * carry them out. `open` of them have had no answer yet, the oldest from `since`, and
 * `ids` are the containers it made of others.
 */
const givenUp = new Map();

/** Keeps track of a create that was sent at `since` and is no longer waited for. */
function giveUp(name, since, request) {
    const entry = givenUp.get(name) ?? { since, open: 0, ids: [] };
    if (!entry.open) entry.since = since;
    entry.open += 1;
    givenUp.set(name, entry);
    request.then(({ id }) => {
        entry.open -= 1;
        entry.ids.push(id);
        clearCache();
    }, (error) => {
        // Without a status the connection broke, which says nothing of the container
        if (error.statusCode) entry.open -= 1;
    });
}

/**
 * Removes the container that a create given up on has made after all, so that the name is
 * free for a new one. Only if it has never been started. Until then it is kept: the caller
 * has removed the original, so it can be all there is. Call it from inOrder().
 */
async function removeLateCreate(name) {
    const entry = givenUp.get(name);
    if (!entry) return;
    const row = await look(name);
    if (row?.State?.Status !== 'created') return;
    if (!entry.ids.includes(row.Id) && !(entry.open && Date.parse(row.Created) >= entry.since)) return;
    // If it stays, Docker refuses the new one and says why
    await runStreams(['container', 'rm', row.Id], { timeoutMs: ACTION_TIMEOUT_MS });
}

/**
 * Sends a create request. Rejects if Docker does not answer it in time: dockerode has no limit
 * of its own. The container can then still appear later, see removeLateCreate(). Not queued.
 * @returns {Promise<string>} its ID
 */
async function createContainer(name, payload) {
    const since = Date.now();
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, createTimeoutMs, null); });
    try {
        // _query and _body keep the payload, environment values included, out of the URL
        const request = getDocker().createContainer({ _query: { name }, _body: payload });
        const created = await Promise.race([request, timeout]);
        if (!created) {
            giveUp(name, since, request);
            throw new Error('Docker did not answer the create request');
        }
        givenUp.delete(name);
        return created.id;
    } finally {
        clearTimeout(timer);
        clearCache();
    }
}

/**
 * Creates a container from inspect data without starting it. Not queued.
 * @param {object} dependencyFile  from refreshDependencies(), with a recreated parent's new id
 */
async function createFromInspect(inspect, dependencyFile) {
    const { container, payload, debug } = buildCreatePayload(inspect, dependencyFile);
    return { Id: await createContainer(assertRef(container), payload), debug };
}

/** The parents in the dependency file. Others write it too, so any shape is possible. */
function previousParents() {
    const file = readJsonFile('dependency');
    return Object.entries(file && typeof file === 'object' ? file : {})
        .filter(([, parent]) => Array.isArray(parent?.containers));
}

/** The container a `container:<ref>` network mode means, by ID, name or unique short ID. */
function findParent(ref, listed) {
    const exact = listed.find((c) => c.id === ref) || listed.find((c) => c.name === ref);
    if (exact || !/^[0-9a-f]{12,}$/.test(ref)) return exact;
    const matches = listed.filter((c) => c.id.startsWith(ref));
    return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Rebuilds the dependency file: which containers use another's network. A
 * dependent whose parent cannot be found (removed, or recreated under a new ID)
 * stays under the parent the file had for it. Rejects, keeping the file, if
 * Docker cannot be asked.
 */
async function refreshDependencies() {
    const listed = (await runStrict(['ps', '--all', '--no-trunc', '--format', '{{.ID}} {{.Names}}']))
        .split('\n').filter(Boolean)
        .map((line) => {
            const [id, names = ''] = line.split(' ');
            // Legacy links add `other/alias` names
            return { id, name: names.split(',').find((n) => !n.includes('/')) };
        });
    const rows = listed.length ? JSON.parse(await runJson(['inspect', ...listed.map((c) => c.id)], { strict: true })) : [];
    const rowById = new Map(rows.map((row) => [row.Id, row]));
    const previous = previousParents();

    const parents = new Map();
    const link = (parent, id, dependent) => {
        if (!parents.has(parent)) parents.set(parent, { id, containers: [] });
        parents.get(parent).containers.push(dependent);
    };
    const keep = (dependent) => {
        const [name, old] = previous.find(([, parent]) => parent.containers.includes(dependent)) || [];
        const id = listed.find((c) => c.name === name)?.id ?? old?.id;
        if (id) link(name, id, dependent);
    };

    for (const { id, name } of listed) {
        if (isAside(name)) continue;
        const row = rowById.get(id);
        // Nothing is known of it, so nothing is changed
        if (!row) {
            keep(name);
            continue;
        }
        const mode = String(row.HostConfig?.NetworkMode || '');
        if (!mode.startsWith('container:')) continue;
        const parent = findParent(mode.slice('container:'.length), listed);
        if (!parent) {
            keep(name);
            continue;
        }
        // A parent set aside is still the one its dependents belong to, by its real name
        const real = realName(parent.name);
        link(real, listed.find((c) => c.name === real)?.id ?? parent.id, name);
    }

    const dependencies = Object.fromEntries(parents);
    writeJsonFile('dependency', dependencies);
    return dependencies;
}

/** Why a command failed, or null. */
async function failureOf(sent) {
    try {
        return reasonIn(await sent);
    } catch (error) {
        return error.message;
    }
}

// One command, so that the daemon finishes it even if the agent is killed
function restartCommand(name, inspect) {
    const { args, timeoutMs } = stopCommand(name, inspect);
    return { args: ['container', 'restart', ...args.slice(2)], timeoutMs };
}

const START_RETRIES = 2;
let retryDelayMs = 5_000;

const pause = () => new Promise((resolve) => { setTimeout(resolve, retryDelayMs); });

/** Running, and not between two starts of a crash loop. Docker lets nothing join its network then. */
const isUp = (inspect) => Boolean(inspect?.State?.Running) && !inspect.State.Restarting;

/**
 * Restarts one container; returns why it failed, or null. A failed start is tried again.
 * @param {object|null} inspect  its inspect data, if there is any to be had
 */
async function restart(name, inspect) {
    let error = await failureOf(sendStop(name, inspect, { wanted: true, command: restartCommand(name, inspect) }));
    // Still running: it was not stopped, so there is nothing to start. A stop that is still
    // to come stays on record, and so does the start after it.
    if (!error || (await look(name))?.State?.Running) {
        pending.settled(name, { restarted: !error });
        return error;
    }
    for (let retry = 0; error && retry < START_RETRIES; retry += 1) {
        await pause();
        error = await failureOf(sendStart(name));
    }
    return error;
}

/**
 * Restarts a container, then those using its network, carrying on past failures.
 * Each stays as it is if the one it is attached to fails or does not stay up:
 * stopped, it could not join that again.
 * Queues each, so do not call it from inOrder(). Holds prunes off, which would
 * take the network of a container that is stopped for a moment. The wait for one can
 * take minutes: what is stopped in that time stays so.
 * @param {() => Promise<string|null>} [recheck]  asked right before the restart, why
 *   the container must be left alone after all. It must not call inOrder().
 * @returns {Promise<{name: string, ok: boolean, error: string|null, skipped?: true}[]>}
 *   `skipped` if it was left alone. If that is the container itself, it is the only result.
 */
async function restartWithDependencies(name, recheck = async () => null) {
    const names = [assertRef(name), ...attachedTo(await refreshDependencies(), name).keys()];
    const wasRunning = new Set();
    for (const target of names) if ((await look(target))?.State?.Running) wasRunning.add(target);
    return whileUpdating(() => restartAll(name, wasRunning, recheck));
}

const dependentsIn = (dependencies, name) => (dependencies[name]?.containers || []).filter((dependent) => !isAside(dependent));

/** Everything on the network of `name`, also through another: what each is attached to, by its name. Parents come first. */
function attachedTo(dependencies, name) {
    const parentOf = new Map();
    const names = new Set([name]);
    // A set also visits what is added on the way
    for (const parent of names) {
        for (const dependent of dependentsIn(dependencies, parent)) {
            if (names.has(dependent)) continue;
            names.add(dependent);
            parentOf.set(dependent, parent);
        }
    }
    return parentOf;
}

async function restartAll(name, wasRunning, recheck) {
    const attempt = (target, check) => inOrder(target, async () => {
        const now = await look(target);
        // Last, so that nothing slow comes between it and the restart
        let reason = await check?.();
        if (!reason && wasRunning.has(target) && now && !now.State?.Running) reason = `${target} was stopped meanwhile`;
        if (reason) return { name: target, ok: false, error: reason, skipped: true };
        const error = await restart(target, now);
        return { name: target, ok: !error, error };
    });
    const dependencies = await refreshDependencies();
    const results = [];
    try {
        const first = await attempt(name, recheck);
        results.push(first);
        if (first.skipped) return results;

        const parentOf = attachedTo(dependencies, name);
        const parents = new Set(parentOf.values());
        /** Why those attached to a container must be left alone, by its name. */
        const reasons = new Map();
        const settle = async (result) => {
            if (!parents.has(result.name)) return;
            if (!result.ok) return reasons.set(result.name, `not restarted, because ${result.name} was not`);
            // A crash loop looks up right after a start
            await pause();
            if (!isUp(await look(result.name))) reasons.set(result.name, `not restarted, because ${result.name} is not up`);
        };
        await settle(first);
        for (const [target, parent] of parentOf) {
            const reason = reasons.get(parent);
            const result = reason ? { name: target, ok: false, error: reason } : await attempt(target);
            results.push(result);
            await settle(result);
        }
    } finally {
        clearCache();
    }
    return results;
}

// --- Orphans, for the API and the prune job ---

const shortId = (id) => String(id || '').replace('sha256:', '').slice(0, 12);

/** Short IDs of the images behind any container. Throws if they cannot be listed. */
async function usedImages() {
    const ids = (await runStrict(['ps', '--all', '--quiet', '--no-trunc'])).split(/\s+/).filter(Boolean);
    if (!ids.length) return new Set();
    return new Set(JSON.parse(await runJson(['inspect', ...ids])).map((c) => shortId(c.Image)));
}

/** Dangling images that no container uses. */
async function orphanImages() {
    const used = await usedImages();
    const dangling = JSON.parse(await runJson(['images', '-f', 'dangling=true']));
    return dangling.filter((image) => !used.has(shortId(image.ID)));
}

/** Networks of the user's own without containers. */
async function orphanNetworks() {
    const orphans = [];
    for (const network of JSON.parse(await runJson(['network', 'ls']))) {
        if (['bridge', 'host', 'none'].includes(network.Name)) continue;
        const [inspect] = JSON.parse(await runJson(['network', 'inspect', network.ID]));
        if (inspect && Object.keys(inspect.Containers || {}).length === 0) orphans.push(network);
    }
    return orphans;
}

/** `docker volume ls` of the unused volumes, as a JSON array string. */
function orphanVolumes({ unnamedOnly = false } = {}) {
    // Docker labels the volumes it named itself
    const filter = unnamedOnly ? ['-f', 'label=com.docker.volume.anonymous'] : [];
    return runJson(['volume', 'ls', '-f', 'dangling=true', ...filter]);
}

// For testing
const _setRetryDelay = (ms) => { retryDelayMs = ms; };
const _setCreateTimeout = (ms = CREATE_TIMEOUT_MS) => { createTimeoutMs = ms; };

module.exports = {
    SUFFIX, findParent, isUp, _setRetryDelay, _setCreateTimeout, shortId, usedImages, orphanImages, orphanNetworks, orphanVolumes,
    inOrder, inOrderOf, stopCommand, findContainer, named, look, pause, sendStop, sendStart, orThrow, restart, attachedTo,
    ACTION_TIMEOUT_MS, stopContainer, startContainer, killContainer, removeContainer, removeById, createContainer, removeLateCreate, createFromInspect, refreshDependencies, restartWithDependencies,
};
