// Finishes a restart of the agent's own that Docker gave no answer to, and the undoing of
// an update. It is no job of the scheduler: no setting turns it off, as a container can be
// down until then. Nothing else is ever started here.
const { alert } = require('../utils/attention');
const { inOrder, findContainer, attachedTo, refreshDependencies, ACTION_TIMEOUT_MS } = require('../utils/containerActions');
const { runStreams } = require('../utils/dockerCli');
const pending = require('../utils/pending');
const { clearCache } = require('../utils/processList');
const { recover, unfinished } = require('./update');

const FINISH_MS = 15_000;
const RECOVER_MS = 60_000;

/** Those on the network of a container lose it when that is started again. They are only reported. */
async function reportDependents(name, log) {
    const names = [...attachedTo(await refreshDependencies(), name).keys()];
    if (names.length) alert(name, `it was started late, and ${names.join(', ')} may have to be restarted to use its network again`, log);
}

/** Starts the container if the stop of its restart has come, and it is still the one that was running then. */
async function finishRestart(name, log) {
    const record = pending.get(name);
    if (!record) return;
    let row;
    let answered = true;
    try {
        row = await findContainer(record.id);
    } catch {
        answered = false;
    }
    // Someone may have stopped it through the agent just now
    if (pending.get(name) !== record) return;
    const running = Boolean(row?.State?.Running);

    if (answered && row?.Name !== `/${name}`) {
        pending.drop(name);
        return log(`${name}: its restart is not finished, the container has gone`);
    }
    if (answered && row.State.StartedAt !== record.startedAt) {
        pending.drop(name);
        log(`${name}: has been started since its restart was sent`);
        return running ? reportDependents(name, log) : undefined;
    }
    if (!pending.inTime(record)) {
        pending.drop(name);
        const state = running ? 'still runs, but the stop can still come' : 'is down';
        return alert(name, `Docker gave no answer to its restart in time. It ${answered ? state : 'may be down'}, and is not started by the agent`, log);
    }
    if (!answered || running) return;

    log(`${name}: starting it, to finish its restart`);
    const result = await runStreams(['container', 'start', record.id], { timeoutMs: ACTION_TIMEOUT_MS });
    clearCache();
    if (result.noAnswer) return;
    pending.drop(name);
    if (!result.ok) return alert(name, `it is down after a restart, and Docker refused to start it: ${result.stderr.trim()}`, log);
    await reportDependents(name, log);
}

const busy = new Set();

/** Looks after every unfinished restart once, none waiting for another. Never rejects. */
function finishRestarts(log = console.log) {
    pending.releaseOld();
    return Promise.all(pending.names().filter((name) => !busy.has(name)).map(async (name) => {
        busy.add(name);
        try {
            await inOrder(name, () => finishRestart(name, log));
        } catch (error) {
            log(`${name}: ${error.message}`);
        } finally {
            busy.delete(name);
        }
    }));
}

/** Returns stop. */
function start(log) {
    finishRestarts(log);
    const timers = [
        setInterval(() => finishRestarts(log), FINISH_MS),
        setInterval(() => { if (unfinished()) recover(log); }, RECOVER_MS),
    ];
    return () => timers.forEach(clearInterval);
}

module.exports = { start, finishRestarts };
