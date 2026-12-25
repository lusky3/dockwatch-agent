// Finishes what Docker was late with or a restart of the agent has cut off. It is no
// job of the scheduler: no setting turns it off, as a container can be down until then.
const { settleAll } = require('../utils/settle');
const { recover, unfinished } = require('./update');

const SETTLE_MS = 15_000;
const RECOVER_MS = 60_000;

/** Returns stop. */
function start(log) {
    settleAll(log);
    const timers = [
        setInterval(() => settleAll(log), SETTLE_MS),
        setInterval(() => { if (unfinished()) recover(log); }, RECOVER_MS),
    ];
    return () => timers.forEach(clearInterval);
}

module.exports = { start };
