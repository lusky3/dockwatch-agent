// Port of upstream's crons/commands.php: runs the entries of file/commands that
// are due and are for this server, each through the API handler of its command.
// No other command can be run.
const docker = require('../controllers/docker');
const { readJsonFile, writeJsonFile } = require('../utils/fileStore');
const { isDue } = require('../utils/schedule');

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

// `compose down -v` and the like remove named volumes, which nothing scheduled may do
const removesVolumes = ({ command, parameters }) => command === 'docker/compose/command'
    && String(parameters).replace(/["']/g, '').split(/\s+/).some((word) => /^(--volumes|-[A-Za-z]*v)/.test(word));

const reported = new Set();

/** Calls an API handler as a request would, and resolves what it answers. */
const call = (handler, params) => new Promise((resolve, reject) => {
    const res = { status: () => res, json: resolve };
    handler({ params_: params }, res).catch(reject);
});

/** The file's entries, with old command names replaced there and in the file. */
function readCommands() {
    const file = readJsonFile('commands');
    const entries = Object.values(file && typeof file === 'object' ? file : {}).filter((entry) => entry && typeof entry === 'object');
    const old = entries.filter((entry) => Object.hasOwn(RENAMED, entry.command));
    for (const entry of old) entry.command = RENAMED[entry.command];
    // Written straight away, so that nothing the primary saves meanwhile is undone
    if (old.length) writeJsonFile('commands', file);
    return entries;
}

function due({ command, cron }, now, log) {
    if (!cron || !String(cron).length) return false;
    try {
        return isDue(cron, now);
    } catch {
        const message = `${command} skipped: '${cron}' is not a valid cron expression`;
        if (!reported.has(message)) log(message);
        reported.add(message);
        return false;
    }
}

async function execute(entry, log) {
    const { command, container, parameters } = entry;
    const what = `${command} ${JSON.stringify({ container, parameters })}`;
    if (!Object.hasOwn(HANDLERS, command)) return log(`unknown command: ${command}`);
    if (removesVolumes(entry)) return log(`not run, it can remove volumes: ${what}`);
    log(`running ${what}`);
    const answer = await call(HANDLERS[command], { name: container, params: parameters });
    const text = answer.code === 200 ? JSON.stringify(answer.response.result) : `${answer.code}: ${answer.error}`;
    const key = process.env.DOCKWATCH_API_KEY;
    log(`response: ${key ? String(text).replaceAll(key, '***') : text}`);
}

async function run({ now, log }) {
    for (const entry of readCommands()) {
        if (!due(entry, now, log)) continue;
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

module.exports = { run };
