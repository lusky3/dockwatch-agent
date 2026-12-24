// Replaces a container with one made from its updated image. The old container
// is set aside as <name>-dwa-old and removed only once every replacement is up;
// anything that fails before then puts it all back.
//
// Containers using the network of the replaced one are part of the update. They
// can only join a new parent by being recreated, and an old one can only run
// with its old parent, so either all are replaced or none.
//
// What was running is kept on disk from before the first stop until the end, so
// that recover() can finish or undo an update the agent was killed in.
const fs = require('node:fs');
const path = require('node:path');
const {
    ACTION_TIMEOUT_MS, inOrder, stopCommand, startCommand, createFromInspect, refreshDependencies,
} = require('../utils/containerActions');
const { runJson, runStrict, assertRef } = require('../utils/dockerCli');
const { CONFIG_DIR } = require('../utils/fileStore');
const { clearCache } = require('../utils/processList');
const { protectedReason } = require('../utils/safety');

const SUFFIX = '-dwa-old';
const PULL_TIMEOUT_MS = 15 * 60_000;
const JOURNAL = path.join(CONFIG_DIR, 'update-journal.json');

// How long a container must stay up to count as started
let upDelayMs = 5_000;
let createTimeoutMs = ACTION_TIMEOUT_MS;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const aside = (name) => `${name}${SUFFIX}`;

/** Docker's error text, without the logins and tokens a URL in it can carry. */
function reasonOf(error) {
    return String(error?.json?.message || error?.message || error)
        .replaceAll(/\/\/[^\s/@]*@/g, '//')
        .replaceAll(/\?[^\s"']*/g, '?…');
}

// --- Docker, with every failure a rejection ---

const change = (args, timeoutMs = ACTION_TIMEOUT_MS) => runStrict(args, { timeoutMs });
const start = (name) => {
    const { args, timeoutMs } = startCommand(name);
    return change(args, timeoutMs);
};
const rename = (from, to) => change(['container', 'rename', from, to]);

const MAX_GRACE_SECONDS = 3600;

/** Waits out the container's own grace period: given up on, a stop still goes on in the daemon. */
function stop(name, row) {
    const { args, timeoutMs } = stopCommand(name);
    const own = row.Config?.StopTimeout ?? 0;
    // -1 is no limit
    const grace = own < 0 ? MAX_GRACE_SECONDS : Math.min(own, MAX_GRACE_SECONDS);
    return change(args, Math.max(timeoutMs, (grace + 30) * 1000));
}

/** Inspect data, or null if there is no such thing. Rejects if Docker cannot say. */
async function inspect(type, ref) {
    return JSON.parse(await runJson([type, 'inspect', ref], { strict: true }))[0] ?? null;
}
const findById = (id) => inspect('container', id);

/** Docker also takes a name nobody has as the start of an ID, so `db` can find another container. */
async function findByName(name) {
    const row = await inspect('container', name);
    return row?.Name === `/${name}` ? row : null;
}

async function needContainer(name) {
    const row = await findByName(name);
    if (!row) throw new Error(`there is no container ${name}`);
    return row;
}

const isUp = (row) => Boolean(row?.State?.Running) && !row.State.Restarting;

/** Whether the container is still up after a moment. */
async function staysUp(id) {
    await sleep(upDelayMs);
    return isUp(await findById(id));
}

/** createFromInspect(), given up on if Docker does not answer: it has no timeout of its own. */
async function create(inspectData, dependencies) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Docker did not answer the create request')), createTimeoutMs);
    });
    try {
        const { Id } = await Promise.race([createFromInspect(inspectData, dependencies), timeout]);
        if (!Id) throw new Error('Docker gave no ID for the new container');
        return Id;
    } finally {
        clearTimeout(timer);
    }
}

// --- Journal: {parent: {committed, containers: [{name, id, wasRunning}]}}, the parent first ---

const isEntry = (entry) => typeof entry?.name === 'string' && typeof entry.id === 'string';
const isGroup = (group) => Array.isArray(group?.containers) && group.containers.length > 0 && group.containers.every(isEntry);

function readJournal() {
    let stored = null;
    try {
        stored = JSON.parse(fs.readFileSync(JOURNAL, 'utf8'));
    } catch {
        // None, or not readable: recover() then goes by the names alone
    }
    return Object.fromEntries(Object.entries(stored ?? {}).filter(([, group]) => isGroup(group)));
}

/** Records a group, or drops it when it is null. The file is never half written. */
function writeJournal(name, group) {
    const journal = readJournal();
    if (group) journal[name] = group;
    else delete journal[name];
    if (!Object.keys(journal).length) return fs.rmSync(JOURNAL, { force: true });
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const file = fs.openSync(`${JOURNAL}.tmp`, 'w', 0o600);
    try {
        fs.writeFileSync(file, JSON.stringify(journal));
        fs.fsyncSync(file);
    } finally {
        fs.closeSync(file);
    }
    fs.renameSync(`${JOURNAL}.tmp`, JOURNAL);
}

/** Whether an update still has to be finished or undone by recover(). */
const unfinished = () => Object.keys(readJournal()).length > 0;

const active = new Set();
/** The names being replaced now, which come and go in Docker's list. */
const replacing = () => new Set(active);

/** Runs fn with the names marked as being replaced. */
async function whileReplacing(names, fn) {
    for (const name of names) active.add(name);
    try {
        return await fn();
    } finally {
        for (const name of names) active.delete(name);
        clearCache();
    }
}

/** Runs fn when it is the turn of every name. A parent comes before its dependents, so no two callers can wait on each other. */
const inOrderAll = (names, fn) => names.reduceRight((next, name) => () => inOrder(name, next), fn)();

/** Everything on the network of `name`, itself first. */
function groupOf(name, dependencies) {
    const names = new Set([name]);
    // A set also visits what is added on the way
    for (const member of names) {
        for (const dependent of dependencies[member]?.containers ?? []) names.add(dependent);
    }
    return [...names];
}

function blockerIn(rows) {
    for (const row of rows) {
        const reason = protectedReason(row);
        if (reason) return `${row.Name.slice(1)} must not be stopped: ${reason}`;
    }
    return null;
}

/** Why a job must not stop `name` and the containers on its network, or null. */
async function stopBlocker(name) {
    const names = groupOf(name, await refreshDependencies());
    return blockerIn(await Promise.all(names.map(needContainer)));
}

// --- Undo and finish. Both look at what is there first, so they can be run again after a kill. ---

async function startAgain(name, log) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            log(`starting ${name}`);
            await start(name);
            return null;
        } catch (error) {
            // Rejects if Docker is away, and so leaves this to recover()
            if ((await needContainer(name)).State?.Running) return null;
            if (attempt === 2) return `${name} is left stopped: ${reasonOf(error)}`;
            await sleep(upDelayMs);
        }
    }
}

/**
 * Puts an old container back under its name, running if it was. A running one
 * that is older than its parent's start has lost the network, and is restarted.
 * @returns {Promise<string|null>} what could not be put right, if anything
 */
async function restore({ name, id, wasRunning }, parentStarted, log) {
    const old = await findById(id);
    // Whatever has the name now is all there is, so it stays
    if (!old) return `${name} cannot be put back: its old container has gone`;
    // Until it is set aside, the name is the old container's own
    if (old.Name !== `/${name}`) {
        if (old.Name !== `/${aside(name)}`) return `${name} is not put back: its old container has been renamed to ${old.Name.slice(1)}`;
        const current = await findByName(name);
        if (current) {
            log(`removing the new ${name}`);
            await change(['container', 'rm', '-f', current.Id]);
        }
        log(`putting the old ${name} back`);
        await rename(aside(name), name);
    }
    if (!wasRunning) return null;
    if (old.State.Running) {
        if (!(Date.parse(old.State.StartedAt) < parentStarted)) return null;
        log(`stopping ${name}, to rejoin the network`);
        await stop(name, old);
    }
    return startAgain(name, log);
}

/**
 * Runs step for every container of a group, past failures, and then drops the
 * group from the journal. Rejects, keeping it there, if any step failed.
 */
async function settleGroup(parent, containers, step) {
    const errors = [];
    for (const entry of containers) {
        try {
            await step(entry);
        } catch (error) {
            errors.push(`${entry.name}: ${reasonOf(error)}`);
        }
    }
    if (errors.length) throw new Error(errors.join('; '));
    writeJournal(parent, null);
}

/** Puts a group back. Resolves what could not be put right, for good; rejects if it is worth another try. */
async function restoreGroup(parent, containers, log) {
    const problems = [];
    let parentStarted = Number.NaN;
    await settleGroup(parent, containers, async (entry) => {
        const problem = await restore(entry, parentStarted, log);
        if (problem) {
            log(problem);
            problems.push(problem);
        }
        if (entry !== containers[0]) return;
        const state = (await findByName(entry.name))?.State;
        // Nothing can join the network of a stopped one
        if (state?.Running) parentStarted = Date.parse(state.StartedAt);
    });
    return problems;
}

async function removeOld({ name, id }, log) {
    const old = await findById(id);
    if (!old) return;
    // Docker itself starts a restart: always container when the daemon restarts
    if (old.State.Running) await stop(aside(name), old);
    log(`removing the old ${name}`);
    await change(['container', 'rm', id]);
}

/** Removes the old containers of a complete update. */
const finishGroup = (parent, containers, log) => settleGroup(parent, containers, async (entry) => {
    const current = await findByName(entry.name);
    if (current && current.Id !== entry.id) return removeOld(entry, log);
    log((await restore(entry, Number.NaN, log)) ?? `the new ${entry.name} has gone, the old one is back`);
});

// --- Replace ---

async function swap({ name, wasRunning }, row, dependencies, log) {
    if (wasRunning) {
        log(`stopping ${name}`);
        await stop(name, row);
    }
    await rename(name, aside(name));
    log(`creating ${name}`);
    const id = await create(row, dependencies);
    // Where createFromInspect() looks up the parent of the next ones
    if (dependencies[name]) dependencies[name].id = id;
    if (!wasRunning) return;
    log(`starting ${name}`);
    await start(name);
    if (!await staysUp(id)) throw new Error(`the new ${name} did not stay up`);
}

/** The checks that need the group's turn, and its journal entry. Nothing has been changed until this resolves. */
async function prepare(names, expectedId) {
    const rows = await Promise.all(names.map(needContainer));
    if (rows[0].Id !== expectedId) throw new Error('the container was recreated during the pull');
    const blocker = blockerIn(rows);
    if (blocker) throw new Error(blocker);
    const journal = readJournal();
    for (const name of names) {
        const earlier = Object.values(journal).some((group) => group.containers.some((entry) => entry.name === name));
        if (earlier || await findByName(aside(name))) {
            throw new Error(`an earlier update of ${name} is unfinished, see ${aside(name)}`);
        }
    }
    const containers = rows.map((row, i) => ({ name: names[i], id: row.Id, wasRunning: Boolean(row.State?.Running) }));
    writeJournal(names[0], { committed: false, containers });
    return { rows, containers };
}

async function undo(parent, containers, error, log) {
    const reason = reasonOf(error);
    log(`update of ${parent} failed: ${reason}`);
    try {
        return [reason, ...await restoreGroup(parent, containers, log)].join('; ');
    } catch (restoreError) {
        const problem = `not restored yet: ${reasonOf(restoreError)}`;
        log(`${parent} is ${problem}`);
        return `${reason}; ${problem}`;
    }
}

/** Swaps every container of the group. Resolves why it failed, or null. */
async function replaceGroup(names, expectedId, dependencies, log) {
    const { rows, containers } = await prepare(names, expectedId);
    const [parent] = names;
    try {
        for (const [i, entry] of containers.entries()) await swap(entry, rows[i], dependencies, log);
        writeJournal(parent, { committed: true, containers });
    } catch (error) {
        return undo(parent, containers, error, log);
    }
    try {
        await finishGroup(parent, containers, log);
    } catch (error) {
        log(`an old container of ${parent} stays for now: ${reasonOf(error)}`);
    }
    return null;
}

/** Only logs a failure: another container can still be using it. */
async function removeImage(id, log) {
    try {
        const image = await inspect('image', id);
        if (!image) return;
        if (image.RepoTags?.length) return log(`keeping the old image ${id}: it has another tag`);
        await change(['image', 'rm', id]);
        log(`removed the old image ${id}`);
    } catch (error) {
        log(`the old image ${id} stays: ${reasonOf(error)}`);
    }
}

/** getContainerVersion(), without the link */
function versionOf(image) {
    const labels = image?.Config?.Labels ?? {};
    const label = Object.keys(labels).find((key) => key.includes('image.version'));
    const env = (image?.Config?.Env ?? []).find((value) => /^version=/i.test(value));
    const version = env ? env.split('=')[1] : labels[label] ?? '';
    const revision = (labels['org.opencontainers.image.revision'] ?? '').slice(0, 7);
    return revision && labels['org.opencontainers.image.source'] ? `${version} ${revision}` : version;
}

async function replace(name, log) {
    const before = await needContainer(name);
    const blocker = blockerIn([before]);
    if (blocker) throw new Error(blocker);
    const ref = assertRef(before.Config?.Image);
    if (!before.Image) throw new Error('cannot tell which image the container runs');
    const preVersion = versionOf(await inspect('image', before.Image));

    log(`pulling ${ref} for ${name}`);
    await change(['image', 'pull', ref], PULL_TIMEOUT_MS);
    const pulled = await inspect('image', ref);
    if (!pulled?.Id) throw new Error('cannot find the image after the pull');
    if (pulled.Id === before.Image) return { status: 'unchanged', reason: 'the pull gave no new image' };

    // Before the stop: the links are lost once the parent has gone
    const dependencies = await refreshDependencies();
    const names = groupOf(name, dependencies);
    const failure = await inOrderAll(names.slice(1), () => whileReplacing(names, () => replaceGroup(names, before.Id, dependencies, log)));
    // The links are the new ones now; the next caller derives them again anyway
    await refreshDependencies().catch(() => {});
    if (failure) return { status: 'failed', reason: failure };

    await removeImage(before.Image, log);
    return { status: 'updated', preVersion, postVersion: versionOf(pulled) };
}

/**
 * Updates a container to the newest image of its tag, along with those using
 * its network. Never rejects. Do not call it from inOrder().
 * @returns {Promise<{status: 'updated'|'unchanged'|'failed', reason?: string, preVersion?: string, postVersion?: string}>}
 */
async function replaceContainer(name, { log = console.log } = {}) {
    try {
        return await inOrder(assertRef(name), () => replace(name, log));
    } catch (error) {
        return { status: 'failed', reason: reasonOf(error) };
    }
}

// --- Recover ---

/** Whether every container has a replacement, up if it should be. */
async function isComplete(containers) {
    const rows = await Promise.all(containers.map((entry) => findByName(entry.name)));
    if (!containers.every((entry, i) => rows[i] && rows[i].Id !== entry.id)) return false;
    const running = rows.filter((_, i) => containers[i].wasRunning);
    if (!running.every(isUp)) return false;
    return (await Promise.all(running.map((row) => staysUp(row.Id)))).every(Boolean);
}

async function recoverGroup(parent, log) {
    // Read again now that it is its turn
    const group = readJournal()[parent];
    if (!group) return;
    const { containers } = group;
    if (group.committed || await isComplete(containers)) {
        log(`finishing the update of ${parent}`);
        writeJournal(parent, { committed: true, containers });
        await finishGroup(parent, containers, log);
    } else {
        log(`undoing the unfinished update of ${parent}`);
        await restoreGroup(parent, containers, log);
    }
}

/** A container set aside with no record of whether it ran: it is never started. */
async function recoverUnrecorded(name, log) {
    const old = await findByName(aside(name));
    if (!old || unfinishedNames().has(name)) return;
    const current = await findByName(name);
    const blocker = blockerIn([old, current].filter(Boolean));
    if (blocker) return log(`${aside(name)} stays: ${blocker}`);
    if (isUp(current) && await staysUp(current.Id)) return removeOld({ name, id: old.Id }, log);
    log(`no record of the update of ${name}: putting the old container back, not starting it`);
    await restore({ name, id: old.Id, wasRunning: false }, Number.NaN, log);
}

const unfinishedNames = () => new Set(Object.values(readJournal()).flatMap((group) => group.containers.map((entry) => entry.name)));

async function setAsideNames() {
    const names = (await runStrict(['ps', '--all', '--format', '{{.Names}}'])).split(/[\n,]/);
    return names.filter((name) => name.endsWith(SUFFIX) && !name.includes('/')).map((name) => name.slice(0, -SUFFIX.length)).filter(Boolean);
}

/** Finishes or undoes what a killed or cut off update left behind. Never rejects. */
async function recover(log = console.log) {
    const attempt = async (what, fn) => {
        try {
            await fn();
        } catch (error) {
            log(`cannot recover ${what} yet: ${reasonOf(error)}`);
        }
    };
    for (const [parent, { containers }] of Object.entries(readJournal())) {
        const names = [...new Set(containers.map((entry) => entry.name))];
        await attempt(parent, () => inOrderAll(names, () => whileReplacing(names, () => recoverGroup(parent, log))));
    }
    await attempt('containers set aside', async () => {
        for (const name of await setAsideNames()) {
            await attempt(name, () => inOrder(name, () => whileReplacing([name], () => recoverUnrecorded(name, log))));
        }
    });
}

// For testing
const _setDelay = (upMs, createMs = ACTION_TIMEOUT_MS) => {
    upDelayMs = upMs;
    createTimeoutMs = createMs;
};

module.exports = { SUFFIX, replaceContainer, recover, stopBlocker, unfinished, replacing, reasonOf, _setDelay };
