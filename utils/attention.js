// Reports what the agent will not see to itself, in the log of the pulls job.
const { truthy } = require('../middleware/params');
const { notify } = require('./notify');
const { logger } = require('./schedule');
const { getContainerRow } = require('./settings');

const report = (name, reason, log = logger('pulls')) => log(`needs attention: ${name}: ${reason}`);

/** Also sends it, as a change of the container's state. */
function alert(name, reason, log) {
    report(name, reason, log);
    if (truthy(getContainerRow(name)?.disableNotifications)) return;
    // Never rejects
    notify('stateChange', { event: 'state', changes: [{ container: name, previous: 'Running', current: `Needs attention: ${reason}` }] });
}

module.exports = { report, alert };
