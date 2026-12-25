// Looks for containers that a stop or start without an answer has left down, which is only
// reported, and retries the undoing of an update. It is no job of the scheduler: no setting
// turns it off, as a container can be down until then.
const { alert } = require('../utils/attention');
const { inOrder, findContainer, unanswered, LATE_STOP_MS } = require('../utils/containerActions');
const { clearCache } = require('../utils/processList');
const { recover, unfinished } = require('./update');

const CHECK_MS = 15_000;
const RECOVER_MS = 60_000;

/** Reports the container if it is down, and forgets it once that is settled or has taken too long. */
async function checkUnanswered(name, log) {
    const entry = unanswered.get(name);
    if (!entry) return;
    let row;
    let isReplaced = false;
    let answered = true;
    try {
        row = await findContainer(entry.id ?? name);
        // An update does not start the new container if that stop came before it
        isReplaced = Boolean(entry.id) && row?.Name !== `/${name}`;
        if (isReplaced) row = await findContainer(name);
    } catch {
        answered = false;
    }
    if (answered) {
        const { Running, StartedAt } = row?.State ?? {};
        const isGone = !row || (isReplaced && row.Name !== `/${name}`);
        // Whatever stop there was has come before that start
        const isStarted = Running && (isReplaced || !entry.stop || (entry.startedAt && entry.startedAt !== StartedAt));
        if (isGone || isStarted) return unanswered.delete(name);
        if (!Running) {
            unanswered.delete(name);
            clearCache();
            if (entry.up) alert(name, 'it is down after a stop or start that Docker did not answer in time. The agent does not start it', log);
            return;
        }
    }
    if (performance.now() - entry.since < LATE_STOP_MS) return;
    unanswered.delete(name);
    if (entry.up) alert(name, `Docker did not answer a stop or start of it in time. ${answered ? 'It runs, but the stop can still come' : 'It may be down'}, and the agent does not start it`, log);
}

const busy = new Set();

/** Checks every such container once, none waiting for another. Never rejects. */
function checkAll(log = console.log) {
    return Promise.all([...unanswered.keys()].filter((name) => !busy.has(name)).map(async (name) => {
        busy.add(name);
        try {
            // Not in the middle of another action
            await inOrder(name, () => checkUnanswered(name, log));
        } catch (error) {
            log(`${name}: ${error.message}`);
        } finally {
            busy.delete(name);
        }
    }));
}

/** Returns stop. */
function start(log) {
    const timers = [
        setInterval(() => checkAll(log), CHECK_MS),
        setInterval(() => { if (unfinished()) recover(log); }, RECOVER_MS),
    ];
    return () => timers.forEach(clearInterval);
}

module.exports = { start, checkAll };
