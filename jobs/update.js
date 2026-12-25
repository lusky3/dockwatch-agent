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
    SUFFIX, ACTION_TIMEOUT_MS, LATE_STOP_MS, inOrder, stopCommand, startCommand, createFromInspect, refreshDependencies, findParent, isUp, _setCreateTimeout,
} = require('../utils/containerActions');
const { alert } = require('../utils/attention');
const { unknownVolume } = require('../utils/createPayload');
const { runJson, runStrict, assertRef } = require('../utils/dockerCli');
const { CONFIG_DIR, writeRecord } = require('../utils/fileStore');
const { within } = require('../utils/pending');
const { clearCache } = require('../utils/processList');
const withoutImageDefaults = require('../utils/imageDefaults');
const { withOwnMac } = require('../utils/macAddress');
const { updating, whileUpdating } = require('../utils/pruneLock');
const { protectedReason, updateHold } = require('../utils/safety');
const { getSettings, getContainerRow } = require('../utils/settings');

const DAY_MS = 86_400_000;
const PULL_TIMEOUT_MS = 15 * 60_000;
const JOURNAL = path.join(CONFIG_DIR, 'update-journal.json');

// How long a container must stay up to count as started
let upDelayMs = 5_000;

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

function stop(name, row) {
    const { args, timeoutMs } = stopCommand(name, row);
    return change(args, timeoutMs);
}

function forgetStop(entry) {
    delete entry.stopSent;
    delete entry.startedAt;
    delete entry.waiting;
}

/** Stops the container of a journal entry. If Docker gives no answer, or the agent is killed, the entry keeps when it was sent. */
async function stopEntry(entry, row, save) {
    Object.assign(entry, { stopSent: Date.now(), startedAt: row.State.StartedAt });
    save();
    try {
        await stop(entry.name, row);
        forgetStop(entry);
    } catch (error) {
        if (!error.noAnswer) forgetStop(entry);
        throw error;
    }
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

/** The image a container runs. Without it, its settings cannot be told from the image's. */
async function needImage(id, name) {
    const image = id && await inspect('image', id);
    if (!image) throw new Error(`the image ${name} runs cannot be inspected`);
    return image;
}

/** Whether the container is still up after a moment. */
async function staysUp(id) {
    await sleep(upDelayMs);
    return isUp(await findById(id));
}

/**
 * The new container's ID. One that Docker makes only after this has given up is removed when the
 * old one is put back, or refused then, as the name is taken again.
 */
async function create(inspectData, dependencies) {
    const { Id } = await createFromInspect(inspectData, dependencies);
    if (!Id) throw new Error('Docker gave no ID for the new container');
    return Id;
}

// --- Journal: {parent: {committed, containers: [{name, id, wasRunning, settled}]}}, the parent first ---
// `stopSent`: when a stop was sent that Docker has not answered, to the container that
// had run since `startedAt`. `waiting`: it was put back, and that stop can still come.
// `leaveDown`: someone has taken it down since, so it is put back, but not started.
// `newId`: the container that was made to replace it.
// `settled`: it is as it was before the update, but another of the group is not
// yet. If it is stopped from then on, someone wanted that.

const isEntry = (entry) => typeof entry?.name === 'string' && typeof entry.id === 'string';
const isGroup = (group) => Array.isArray(group?.containers) && group.containers.length > 0 && group.containers.every(isEntry);

/** The IDs of those with `leaveDown`, for when the journal cannot be written and for an update that runs. */
const takenDown = new Set();

function readJournal() {
    let stored = null;
    try {
        stored = JSON.parse(fs.readFileSync(JOURNAL, 'utf8'));
    } catch {
        // None, or not readable: recover() then only reports what has been set aside
    }
    return Object.fromEntries(Object.entries(stored ?? {}).filter(([, group]) => isGroup(group)));
}

/** Records a group, or drops it when it is null. The file is never half written. */
function writeJournal(name, group) {
    const journal = readJournal();
    const dropped = journal[name]?.containers ?? [];
    // An update that runs has read its entries before someone took one down
    for (const entry of group?.containers ?? []) if (takenDown.has(entry.id)) entry.leaveDown = true;
    if (group) journal[name] = group;
    else delete journal[name];
    writeRecord(JOURNAL, Object.keys(journal).length ? journal : null);
    if (!group) for (const { id } of dropped) takenDown.delete(id);
}

/** Whether an update still has to be finished or undone by recover(). */
const unfinished = () => Object.keys(readJournal()).length > 0;
/** The containers of those updates. */
const unfinishedNames = () => new Set(Object.values(readJournal()).flatMap((group) => group.containers.map((entry) => entry.name)));

const active = new Set();
/** The names being replaced now, which come and go in Docker's list. */
const replacing = () => new Set(active);

const watches = new Set();
/** Runs fn. Resolves its result and the names replaced at any time meanwhile, also if that started and ended. */
async function watching(fn) {
    const names = replacing();
    watches.add(names);
    try {
        return { result: await fn(), names };
    } finally {
        watches.delete(names);
    }
}

/** Runs fn with the names marked as being replaced. */
async function whileReplacing(names, fn) {
    for (const name of names) {
        active.add(name);
        for (const watch of watches) watch.add(name);
    }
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

/** Every container's inspect data. One that goes meanwhile is left out. */
async function listAll() {
    const ids = (await runStrict(['ps', '--all', '--no-trunc', '--format', '{{.ID}}'])).split('\n').filter(Boolean);
    return ids.length ? JSON.parse(await runJson(['container', 'inspect', ...ids], { strict: true })) : [];
}

/** The container in `all` whose namespace `mode` shares, null if there is none, or undefined if it shares none. */
function sharedWith(mode, all) {
    if (!String(mode ?? '').startsWith('container:')) return undefined;
    const listed = all.map((row) => ({ id: row.Id, name: row.Name.slice(1), row }));
    return findParent(mode.slice('container:'.length), listed)?.row ?? null;
}

const SHARED_MODES = ['NetworkMode', 'PidMode', 'IpcMode'];

/** Why stopping or replacing these containers would leave one that cannot start again, or null. */
function sharingBlocker(rows, all) {
    const ids = new Set(rows.map((row) => row.Id));
    // A crash loop in the group may be what the update ends
    const canJoin = (other) => (ids.has(other?.Id) ? other.State?.Running : isUp(other));
    for (const row of rows.filter((member) => member.State?.Running)) {
        const stuck = SHARED_MODES.some((key) => {
            const other = sharedWith(row.HostConfig?.[key], all);
            return other !== undefined && !canJoin(other);
        });
        if (stuck) return `${row.Name.slice(1)} could not be started again: the container it is attached to is not up`;
    }
    // They hold on to the ID, and nothing here recreates them
    const sharer = all.find((row) => [row.HostConfig?.PidMode, row.HostConfig?.IpcMode].some((mode) => ids.has(sharedWith(mode, all)?.Id)));
    return sharer ? `${sharer.Name.slice(1)} shares its process or IPC namespace` : null;
}

/** The containers as they are now, and why a job must not stop them, or null. */
async function inspectGroup(names) {
    const all = await listAll();
    const rows = names.map((name) => {
        const row = all.find((candidate) => candidate.Name === `/${name}`);
        if (!row) throw new Error(`there is no container ${name}`);
        return row;
    });
    return { rows, blocker: blockerIn(rows) ?? sharingBlocker(rows, all) };
}

const inspectGroupOf = async (name) => inspectGroup(groupOf(name, await refreshDependencies()));

/** Why a job must not stop `name` and the containers on its network, or null. */
const stopBlocker = async (name) => (await inspectGroupOf(name)).blocker;

/** Whole days since an image was made, or null if it does not say. */
function ageOf(image) {
    const created = Date.parse(image.Created);
    return Number.isNaN(created) ? null : Math.floor((Date.now() - created) / DAY_MS);
}

/** A volume a new container would not get, or null. */
function volumeHold(rows) {
    for (const row of rows) {
        const target = unknownVolume(row);
        if (target) return `the volume ${row.Name.slice(1)} has at ${target} cannot be named, and the new container would get an empty one`;
    }
    return null;
}

/**
 * Why a dependent must not be recreated, or null. That takes the image its tag
 * means now, which may be one its own settings would not have let it have.
 */
async function dependentHold(row) {
    const name = row.Name.slice(1);
    const image = row.Config.Image;
    const tagged = await inspect('image', image);
    if (!tagged) return `the image ${image} of ${name} is not here`;
    if (tagged.Id === row.Image) return null;
    const settings = getContainerRow(name);
    const hold = Number(settings?.updates) === 1
        ? updateHold({ image, age: ageOf(tagged), minAge: settings.minAge, settings: getSettings() })
        : 'it is not set to update';
    return hold && `${name} would move to a newer ${image}: ${hold}`;
}

async function firstHold(dependents) {
    for (const row of dependents) {
        const hold = await dependentHold(row);
        if (hold) return hold;
    }
    return null;
}

/** Why `name` must not be updated, or null: what stopBlocker() finds, a volume that would be lost, or a dependent that must keep its image. */
async function updateBlocker(name) {
    const { rows, blocker } = await inspectGroupOf(name);
    return blocker ?? volumeHold(rows) ?? firstHold(rows.slice(1));
}

// --- Undo and finish. Both look at what is there first, so they can be run again after a kill. ---

/**
 * Rejects if the container is left stopped, so that the journal keeps that it
 * should run: recover() tries again until it runs or someone has removed it.
 * @param {() => boolean} isLeftDown  asked before every start, as a Compose command does not wait for this
 */
async function startAgain(name, log, isLeftDown) {
    for (let attempt = 1; ; attempt += 1) {
        if (isLeftDown()) return;
        try {
            log(`starting ${name}`);
            await start(name);
            return;
        } catch (error) {
            // Rejects if Docker is away, and so leaves this to recover()
            if ((await needContainer(name)).State?.Running) return;
            if (attempt === 2) throw new Error(`left stopped, start or remove it: ${reasonOf(error)}`);
            await sleep(upDelayMs);
        }
    }
}

/** Whether a running container's network parent is up, but was started after it: the network is lost until a restart. */
async function hasLostNetwork(row) {
    const mode = row.HostConfig?.NetworkMode;
    if (!String(mode).startsWith('container:')) return false;
    const parent = sharedWith(mode, await listAll());
    if (!isUp(parent) || !(Date.parse(row.State.StartedAt) < Date.parse(parent.State.StartedAt))) return false;
    // Stopped, it could not join a parent in a crash loop, which looks up right after a start
    return staysUp(parent.Id);
}

/**
 * Looks after a stop without an answer, which can take the container down after it was put
 * back. Rejects while that is to be waited for. Resolves 'over' if nothing is to be done about
 * the container any more: that has taken too long, and what has happened since can be someone's wish.
 */
function lateStop(entry, old) {
    if (!entry.stopSent) return null;
    const { Running, StartedAt } = old.State;
    // It was started since, so the stop has come
    if (StartedAt !== entry.startedAt) {
        const { waiting } = entry;
        forgetStop(entry);
        return waiting ? 'over' : null;
    }
    if (within(entry.stopSent, LATE_STOP_MS)) {
        if (Running) {
            entry.waiting = true;
            throw new Error('waiting for a stop that Docker has not answered');
        }
        forgetStop(entry);
        return null;
    }
    const down = !Running && !entry.waiting;
    forgetStop(entry);
    // The update has taken it down, and nobody else
    if (down) return null;
    alert(entry.name, `Docker gave no answer to the stop of an update that was undone. It ${Running ? 'still runs, but the stop can still come' : 'is down'}, and is not started by the agent`);
    return 'over';
}

/**
 * Puts an old container back under its name, running if it was. A running one
 * that has lost the network of its parent is restarted. Rejects if it is worth
 * another try.
 * @param {() => void} save  writes the entry to the journal
 * @returns {Promise<string|null>} what could not be put right for good, if anything
 */
async function restore(entry, log, save) {
    const { name, id, wasRunning } = entry;
    const old = await findById(id);
    if (entry.settled && (!old?.State.Running || old.Name !== `/${name}`)) return null;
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
    const isLeftDown = () => {
        if (!entry.leaveDown && !takenDown.has(id)) return false;
        log(`${name} is not started: it was taken down through the agent meanwhile`);
        return true;
    };
    if (!wasRunning || isLeftDown()) return null;
    const late = lateStop(entry, old);
    if (late === 'over') return `${name} was put back, and is now left as it is`;
    if (old.State.Running) {
        if (!await hasLostNetwork(old)) return null;
        // From here on it is this that has stopped it
        entry.settled = false;
        log(`stopping ${name}, to rejoin the network`);
        await stopEntry(entry, old, save);
    }
    await startAgain(name, log, isLeftDown);
    return null;
}

/**
 * Runs step for every container of a group, past failures, and then drops the
 * group from the journal. If any step failed it rejects and keeps the group there,
 * with the others marked as settled.
 */
async function settleGroup(parent, containers, step) {
    const errors = [];
    const done = [];
    const save = () => writeJournal(parent, { ...readJournal()[parent], containers });
    for (const entry of containers) {
        try {
            await step(entry, save);
            done.push(entry);
        } catch (error) {
            errors.push(`${entry.name}: ${reasonOf(error)}`);
        }
    }
    if (errors.length) {
        for (const entry of done) entry.settled = true;
        save();
        throw new Error(errors.join('; '));
    }
    writeJournal(parent, null);
}

/** Puts a group back. Resolves what could not be put right, for good; rejects if it is worth another try. */
async function restoreGroup(parent, containers, log) {
    const problems = [];
    await settleGroup(parent, containers, async (entry, save) => {
        const problem = await restore(entry, log, save);
        if (!problem) return;
        log(problem);
        problems.push(problem);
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
const finishGroup = (parent, containers, log) => settleGroup(parent, containers, async (entry, save) => {
    const current = await findByName(entry.name);
    if (current && current.Id !== entry.id) return removeOld(entry, log);
    const { settled } = entry;
    const problem = await restore(entry, log, save);
    if (!settled) log(problem ?? `the new ${entry.name} has gone, the old one is back`);
});

// --- Replace ---

async function swap(entry, row, dependencies, log, save) {
    const { name, wasRunning } = entry;
    if (wasRunning) {
        log(`stopping ${name}`);
        await stopEntry(entry, row, save);
    }
    log(`renaming ${name} to ${aside(name)}`);
    await rename(name, aside(name));
    log(`creating ${name}`);
    const id = await create(row, dependencies);
    // Where createFromInspect() looks up the parent of the next ones
    if (dependencies[name]) dependencies[name].id = id;
    entry.newId = id;
    save();
    if (!wasRunning) return;
    log(`starting ${name}`);
    await start(name);
    if (!await staysUp(id)) throw new Error(`the new ${name} did not stay up`);
}

function refuseUnfinished(name) {
    if (unfinishedNames().has(name)) throw new Error(`an earlier update of ${name} is unfinished`);
}

/** Rejects, as 'held', if the pulled image must not be used. */
async function reviewed(review, pulled) {
    const reason = await review(pulled);
    if (reason) throw Object.assign(new Error(reason), { held: true });
}

/** The checks that need the group's turn, and its journal entry. Nothing has been changed until this resolves. */
async function prepare(names, before, beforeImage, pulled, review) {
    const { rows, blocker } = await inspectGroup(names);
    if (rows[0].Id !== before.Id) throw new Error('the container was recreated during the pull');
    // The create goes by the tag
    const ref = before.Config.Image;
    if ((await inspect('image', ref))?.Id !== pulled.Id) throw new Error(`${ref} has changed since the pull`);
    const lasting = blocker ?? volumeHold(rows);
    if (lasting) throw new Error(lasting);
    const images = [beforeImage, ...await Promise.all(rows.slice(1).map((row) => needImage(row.Image, row.Name.slice(1))))];
    const sources = await Promise.all(rows.map((row, i) => withOwnMac(withoutImageDefaults(row, images[i]))));
    for (const name of names) {
        refuseUnfinished(name);
        if (await findByName(aside(name))) throw new Error(`an earlier update of ${name} is unfinished, see ${aside(name)}`);
    }
    // Last, as they go by settings, and someone may have changed those during the pull or the wait
    const hold = await firstHold(rows.slice(1));
    if (hold) throw new Error(hold);
    await reviewed(review, pulled);
    const containers = rows.map((row, i) => ({ name: names[i], id: row.Id, wasRunning: Boolean(row.State?.Running) }));
    writeJournal(names[0], { committed: false, containers });
    return { sources, containers };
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
async function replaceGroup(names, { before, beforeImage, pulled, dependencies, review }, log) {
    const { sources, containers } = await prepare(names, before, beforeImage, pulled, review);
    const [parent] = names;
    const save = () => writeJournal(parent, { committed: false, containers });
    try {
        for (const [i, entry] of containers.entries()) await swap(entry, sources[i], dependencies, log, save);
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

async function replace(name, log, review) {
    refuseUnfinished(name);
    const before = await needContainer(name);
    const blocker = blockerIn([before]);
    if (blocker) throw new Error(blocker);
    const ref = assertRef(before.Config?.Image);
    // Before the pull, which can take the tag and so the image away
    const beforeImage = await needImage(before.Image, name);

    log(`pulling ${ref} for ${name}`);
    await change(['image', 'pull', ref], PULL_TIMEOUT_MS);
    const pulled = await inspect('image', ref);
    if (!pulled?.Id) throw new Error('cannot find the image after the pull');
    if (pulled.Id === before.Image) return { status: 'unchanged', reason: 'the pull gave no new image' };
    await reviewed(review, pulled);

    // Before the stop: the links are lost once the parent has gone
    const dependencies = await refreshDependencies();
    const names = groupOf(name, dependencies);
    const failure = await inOrderAll(names.slice(1), () => whileReplacing(names, () => replaceGroup(names, { before, beforeImage, pulled, dependencies, review }, log)));
    // The links are the new ones now; the next caller derives them again anyway
    await refreshDependencies().catch(() => {});
    if (failure) return { status: 'failed', reason: failure };

    await removeImage(before.Image, log);
    return { status: 'updated', preVersion: versionOf(beforeImage), postVersion: versionOf(pulled) };
}

/**
 * Updates a container to the newest image of its tag, along with those using
 * its network. Never rejects. Do not call it from inOrder().
 * @param {(image: object) => Promise<string|null>} [options.review]  given the image that
 *   was pulled, says why it must not be used after all. Asked after the pull, and again
 *   right before the first stop.
 * @returns {Promise<{status: 'updated'|'unchanged'|'held'|'failed', reason?: string, preVersion?: string, postVersion?: string}>}
 */
async function replaceContainer(name, { log = console.log, review = async () => null } = {}) {
    try {
        // From before the pull, which is before any name is in replacing()
        return await whileUpdating(() => inOrder(assertRef(name), () => replace(name, log, review)));
    } catch (error) {
        return { status: error.held ? 'held' : 'failed', reason: reasonOf(error) };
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

async function setAsideNames() {
    const names = (await runStrict(['ps', '--all', '--format', '{{.Names}}'])).split(/[\n,]/);
    return names.filter((name) => name.endsWith(SUFFIX) && !name.includes('/')).map((name) => name.slice(0, -SUFFIX.length)).filter(Boolean);
}

/**
 * Has an update that is not finished put containers back without starting them, as someone
 * takes them down. That says nothing of whether the update was complete. Never throws.
 */
function markDown(isMeant) {
    for (const [parent, group] of Object.entries(readJournal())) {
        const entries = group.containers.filter(isMeant);
        if (!entries.length) continue;
        for (const entry of entries) {
            takenDown.add(entry.id);
            entry.leaveDown = true;
        }
        try {
            writeJournal(parent, group);
        } catch (error) {
            console.warn(`WARNING: ${JOURNAL} cannot be written: ${error.message}. After a restart of the agent, ${entries.map(({ name }) => name).join(', ')} could be started again.`);
        }
    }
}

/**
 * The same for the container that a caller names.
 * @param {boolean} isKnown  whether that is its name. If not, it can also be the start of an ID,
 *   of the old container or the new one, unless there is one of exactly that name.
 */
function leaveDown(ref, isKnown) {
    const isNamed = (entry) => entry.name === ref;
    const isId = (entry) => [entry.id, entry.newId].some((id) => id?.startsWith(ref));
    const entries = Object.values(readJournal()).flatMap((group) => group.containers);
    markDown(isKnown || entries.some(isNamed) ? isNamed : isId);
}
/** The same for all of them. */
const leaveAllDown = () => markDown(() => true);

let recovering = null;

/** Finishes or undoes what a killed or cut off update left behind. Never rejects. A call during another shares that. */
function recover(log = console.log) {
    recovering ??= recoverAll(log).finally(() => { recovering = null; });
    return recovering;
}

async function recoverAll(log) {
    const attempt = async (what, fn) => {
        try {
            await fn();
        } catch (error) {
            log(`cannot recover ${what} yet: ${reasonOf(error)}`);
        }
    };
    for (const [parent, { containers }] of Object.entries(readJournal())) {
        const names = [...new Set(containers.map((entry) => entry.name))];
        await attempt(parent, () => whileUpdating(() => inOrderAll(names, () => whileReplacing(names, () => recoverGroup(parent, log)))));
    }
    // An update is on record before it renames anything, so without that the container is someone else's
    await attempt('containers set aside', async () => {
        const recorded = unfinishedNames();
        for (const name of await setAsideNames()) {
            if (!recorded.has(name)) log(`${aside(name)} is left alone: there is no record of an update of ${name}. ${name} is not updated while it exists.`);
        }
    });
}

// For testing
const _setDelay = (upMs, createMs) => {
    upDelayMs = upMs;
    _setCreateTimeout(createMs);
};

module.exports = { SUFFIX, leaveDown, leaveAllDown, ageOf, watching, replaceContainer, recover, stopBlocker, listAll, unfinished, unfinishedNames, replacing, updating, updateBlocker, reasonOf, _setDelay };
