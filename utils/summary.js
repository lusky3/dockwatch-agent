// Says at each start what the saved settings will do, since they act on their own.
const crypto = require('node:crypto');
const { scheduledCommands } = require('../jobs/commands');
const { truthy } = require('../middleware/params');
const { runStrict } = require('./dockerCli');
const { readJsonFile } = require('./fileStore');
const { SCHEDULES, isDisabled } = require('./schedule');
const { getSettings, getContainerRows } = require('./settings');

const PRUNES = { autoPruneImages: 'images', autoPruneVolumes: 'unnamed volumes', autoPruneNetworks: 'networks' };

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const orNone = (items) => items.join(', ') || 'none';

/** The names in the stored process list. Others write the file too, so any shape is possible. */
function storedNames() {
    const state = readJsonFile('state');
    return (Array.isArray(state) ? state : []).map((container) => container?.Names).filter(Boolean);
}

/** @param {string[]} names  of the containers here: the rows only have hashes of them */
function activitySummary(names = storedNames()) {
    const settings = getSettings();
    const nameByHash = new Map(names.map((name) => [md5(name), name]));
    const rows = getContainerRows();
    const those = (matches) => {
        const hashes = rows.filter(matches).map((row) => row.hash);
        const known = hashes.map((hash) => nameByHash.get(hash)).filter(Boolean);
        const missing = hashes.length - known.length;
        if (!missing) return orNone(known);
        return known.length ? `${known.join(', ')}, and ${missing} not here now` : `${missing} not here now`;
    };

    return [
        `Set to update automatically: ${those((row) => Number(row.updates) === 1)}`,
        ...(Number(settings.updates) === 1 ? ['New containers will be updated automatically'] : []),
        `Set to restart on a schedule: ${those((row) => Boolean(row.autoRestart))}`,
        `Set to restart when unhealthy: ${those((row) => truthy(row.restartUnhealthy))}`,
        `Scheduled commands: ${orNone(scheduledCommands().map(({ command, container, cron }) => `${command}${container ? ` ${container}` : ''} (${cron})`))}`,
        `Pruned: ${orNone(Object.keys(PRUNES).filter((key) => truthy(settings[key])).map((key) => PRUNES[key]))}`,
        `Tasks turned off: ${orNone(Object.keys(SCHEDULES).filter((name) => isDisabled(SCHEDULES[name], settings)))}`,
        `Schedules use the time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    ];
}

/** Logs the summary. Never rejects: it must not keep the jobs from starting. */
async function logSummary(log) {
    try {
        // Legacy links add `other/alias` names, which match no row
        const names = await runStrict(['ps', '--all', '--format', '{{.Names}}'])
            .then((list) => list.split(/[\n,]/).filter(Boolean), () => undefined);
        activitySummary(names).forEach((line) => log(line));
    } catch (error) {
        console.error(`Cannot tell what the settings will do: ${error.message}`);
    }
}

module.exports = { activitySummary, logSummary };
