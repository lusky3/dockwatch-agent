// Port of upstream's crons/commands.php: runs the entries of file/commands that
// are due and are for this server, each through the API handler of its command.
// No other command can be run.
const docker = require('../controllers/docker');
const { readJsonFile, writeJsonFile } = require('../utils/fileStore');
const { isDue, minuteTracker } = require('../utils/schedule');
const { unlessUpdating } = require('./prune');

// The id of this agent in the servers table, as upstream's APP_SERVER_ID
const LOCAL_SERVER = '1';

const HANDLERS = {
    'docker/container/inspect': docker.getContainerInspect,
    'docker/container/ports': docker.getContainerPorts,
    'docker/container/start': docker.postContainerStart,
    'docker/container/stop': docker.postContainerStop,
    'docker/container/restart': docker.postContainerRestart,
    'docker/container/shell': docker.getContainerShell,
    'docker/networks': docker.getNetworks,
    'docker/processList': docker.getProcessList,
    'docker/compose/command': docker.getComposeCommand,
};

// Names used by older versions of upstream
const RENAMED = {
    'docker-inspect': 'docker/container/inspect',
    'docker-networks': 'docker/networks',
    'docker-port': 'docker/container/ports',
    'docker-startContainer': 'docker/container/start',
    'docker-stopContainer': 'docker/container/stop',
    'docker-restartContainer': 'docker/container/restart',
    'docker-exec': 'docker/container/shell',
    'docker-processList': 'docker/processList',
};

// As the handler splits them, or finer: no shell runs, so quotes are all that can hide a word
const wordsOf = (parameters) => String(parameters ?? '').replace(/["']/g, '').split(/\s+/);

// `down -v` removes named volumes, and `up -y` agrees to recreate one, losing its data
const removesVolumes = ({ command, parameters }) => command === 'docker/compose/command'
    && wordsOf(parameters).some((word) => /^(--(volumes|yes|y)(=|$)|-[A-Za-z]*[vy])/.test(word));

// What it removes could be what an update needs
const removesNetworks = ({ command, parameters }) => command === 'docker/networks'
    && wordsOf(parameters).some((word) => ['prune', 'rm', 'remove'].includes(word));

const reported = new Set();
let minutesToCheck = minuteTracker();
/** The last minute each entry was run for, by its id in the file. */
const ran = new Map();

/** Calls an API handler as a request would, and resolves what it answers. */
const call = (handler, params) => new Promise((resolve, reject) => {
    const res = { status: () => res, json: resolve };
    handler({ params_: params }, res).catch(reject);
});

/** The file's entries by id, with old command names replaced there and in the file. */
function readCommands(log) {
    const file = readJsonFile('commands');
    const entries = Object.entries(file && typeof file === 'object' ? file : {}).filter(([, entry]) => entry && typeof entry === 'object');
    const old = entries.filter(([, entry]) => Object.hasOwn(RENAMED, entry.command));
    for (const [, entry] of old) entry.command = RENAMED[entry.command];
    // Written straight away, so that nothing the primary saves meanwhile is undone
    if (old.length) {
        try {
            writeJsonFile('commands', file);
        } catch (error) {
            log(`new command names not saved: ${error.message}`);
        }
    }
    return entries;
}

/** Whether the entry matched one of the minutes it has not been run for. */
function due(id, { command, cron }, minutes, log) {
    if (!cron || !String(cron).length) return false;
    const current = minutes.at(-1);
    // A later one is from before the clock was set back
    const done = ran.get(id) <= current ? ran.get(id) : null;
    try {
        if (!minutes.some((minute) => (done === null || minute > done) && isDue(cron, minute))) return false;
    } catch {
        const message = `${command} skipped: '${cron}' is not a valid cron expression`;
        if (!reported.has(message)) log(message);
        reported.add(message);
        return false;
    }
    ran.set(id, current);
    return true;
}

// Results and parameters can hold secrets, so neither is logged
async function execute(entry, log) {
    const { command, container, parameters } = entry;
    const what = container ? `${command} ${container}` : command;
    if (!Object.hasOwn(HANDLERS, command)) return log(`unknown command: ${command}`);
    if (removesVolumes(entry)) return log(`not run, it can remove volumes: ${what}`);

    const send = async () => {
        log(`running ${what}`);
        const answer = await call(HANDLERS[command], { name: container, params: parameters });
        if (answer.code !== 200) return log(`${what}: ${answer.code}: ${answer.error}`);
        const { result } = answer.response;
        const size = (typeof result === 'string' ? result : JSON.stringify(result))?.length ?? 0;
        // Docker's own failures come back this way too, as error text
        log(`${what}: answered, ${size} characters (output withheld)`);
    };
    return removesNetworks(entry) ? unlessUpdating(send, (reason) => log(`${what} not run: ${reason}`)) : send();
}

async function run({ now, log }) {
    const minutes = minutesToCheck(now);
    for (const [id, entry] of readCommands(log)) {
        if (!due(id, entry, minutes, log)) continue;
        if (String(entry.servers) !== LOCAL_SERVER) {
            log(`${entry.command} skipped: it is for another server`);
            continue;
        }
        try {
            await execute(entry, log);
        } catch (error) {
            log(`${entry.command} failed: ${error?.message ?? error}`);
        }
    }
    return { notifications: [] };
}

// For testing: forgets what has been checked and run
const _reset = () => {
    minutesToCheck = minuteTracker();
    ran.clear();
    reported.clear();
};

module.exports = { run, _reset };
