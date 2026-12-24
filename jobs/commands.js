// Port of upstream's crons/commands.php: runs the entries of file/commands that
// are due and are for this server, each through the API handler of its command.
// No other command can be run.
const docker = require('../controllers/docker');
const { runJson, runStrict } = require('../utils/dockerCli');
const { readJsonFile, writeJsonFile } = require('../utils/fileStore');
const { whileUpdating } = require('../utils/pruneLock');
const { isSelf } = require('../utils/safety');
const { isDue, minuteTracker } = require('../utils/schedule');
const { unlessUpdating } = require('./prune');
const { listAll, reasonOf } = require('./update');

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

// What a shell command does cannot be told, so none is run in the agent
const STOPPING = ['docker/container/stop', 'docker/container/restart', 'docker/container/shell'];

const RESTART = 'docker/container/restart';
const isRef = (container) => typeof container === 'string' && container !== '' && !container.startsWith('-');

const composeLabel = (inspect, key) => String(inspect.Config?.Labels?.[`com.docker.compose.${key}`] ?? '');

/** `service` and everything `next(name)` leads to from it. */
function reachable(service, next) {
    const names = new Set([service]);
    // A set also visits what is added on the way
    for (const name of names) next(name).forEach((other) => names.add(other));
    return names;
}

/** Whether a compose command could stop this container, one of `all`. Its project is not known, only the names given. */
function composeReaches(inspect, all, { container, parameters }) {
    const service = composeLabel(inspect, 'service');
    const project = composeLabel(inspect, 'project');
    const links = all.filter((other) => service && composeLabel(other, 'project') === project).flatMap((other) => composeLabel(other, 'depends_on')
        .split(',').filter(Boolean).map((parent) => ({ from: composeLabel(other, 'service'), to: parent.split(':')[0] })));
    const words = wordsOf(parameters).flatMap((word) => word.split('='));

    // `down` takes along what depends on a service, and these what a service depends on
    const reaching = new Set([inspect.Name.slice(1), ...reachable(service, (name) => links.filter(({ from }) => from === name).map(({ to }) => to))]);
    if (words.some((word) => ['up', 'create', 'run'].includes(word))) {
        for (const name of reachable(service, (other) => links.filter(({ to }) => to === other).map(({ from }) => from))) reaching.add(name);
    }
    reaching.delete('');
    if ([container, ...words].some((word) => reaching.has(word))) return true;
    if (!service || !words.includes('--remove-orphans')) return false;
    // A file of the same project may not have the agent in it, which makes it an orphan
    const flag = words.findIndex((word) => ['-p', '--project-name'].includes(word));
    return flag < 0 || words[flag + 1] === project;
}

// Compose's own options, which come before its command
const GLOBAL_VALUES = ['-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory', '--ansi', '--parallel', '--progress'];
const GLOBAL_SWITCHES = ['--all-resources', '--compatibility', '--dry-run', '--verbose'];
// These stop no container, whatever they are given
const HARMLESS = ['attach', 'build', 'config', 'cp', 'events', 'exec', 'images', 'logs', 'ls', 'port', 'ps', 'pull', 'push', 'start', 'stats', 'top', 'unpause', 'version', 'volumes'];
// The word after any other option may be its value, and not a service
const SWITCHES = ['--', '--detach', '--build', '--no-build', '--force-recreate', '--no-recreate', '--always-recreate-deps', '--no-deps',
    '--no-start', '--quiet-pull', '--quiet-build', '--quiet', '--remove-orphans', '--wait', '--force', '--stop', '--renew-anon-volumes',
    '--no-color', '--no-log-prefix', '--timestamps', '--menu', '--watch', '--no-up', '--prune', '--dry-run', '--attach-dependencies',
    '--abort-on-container-exit', '--abort-on-container-failure', '--rm', '--no-tty', '--interactive', '--service-ports', '--use-aliases'];
const isSwitch = (command, word) => SWITCHES.includes(word) || word.includes('=') || /^-[dVwTiPq]+$/.test(word) || (command === 'rm' && /^-[fs]+$/.test(word));

/** The parts of a compose command line, or null if it has an option not known here. */
function parseCompose(args) {
    const globals = [];
    let project;
    let i = 0;
    for (; args[i]?.startsWith('-'); i += 1) {
        const [, flag, inline] = /^(--[^=]+|-.)=?(.*)$/s.exec(args[i]) ?? [];
        if (GLOBAL_SWITCHES.includes(flag)) {
            globals.push(args[i]);
            continue;
        }
        if (!GLOBAL_VALUES.includes(flag)) return null;
        const value = inline || args[i += 1];
        globals.push(flag, value);
        if (flag === '-p' || flag === '--project-name') project = value;
    }
    const [command, ...rest] = args.slice(i);
    const services = rest.filter((word, n) => !word.startsWith('-') && (n === 0 || !rest[n - 1].startsWith('-') || isSwitch(command, rest[n - 1])));
    return { globals, project, command, services };
}

/** The project a compose command is for, as Compose sees it, or undefined if that cannot be told. */
async function projectOf({ globals, project }) {
    if (project) return project;
    try {
        return JSON.parse(await runStrict(['compose', ...globals, 'config', '--format', 'json'])).name;
    } catch {
        return undefined;
    }
}

/** Whether a compose command that names no service, and so is for all of a project, could stop this container. */
async function composeReachesProject(inspect, { container, parameters }) {
    const own = composeLabel(inspect, 'project');
    if (!own) return false;
    const parsed = parseCompose([...docker.split(parameters), container]);
    if (!parsed) return true;
    // `run` always names its service, and composeReaches() has looked at that
    if (parsed.command === 'run' || HARMLESS.includes(parsed.command) || parsed.services.length) return false;
    const project = await projectOf(parsed);
    return !project || project === own;
}

/** Inspect data, or undefined if there is no such container. */
const inspectTarget = async (container) => JSON.parse(await runJson(['container', 'inspect', container], { strict: true }))[0];

/** Why the command must not be run, or null. Rejects if Docker cannot say what it is aimed at. */
async function selfBlocker(entry) {
    const { command, container } = entry;
    // The handler refuses these
    if (!isRef(container)) return null;
    if (STOPPING.includes(command)) {
        const target = await inspectTarget(container);
        return target && isSelf(target) ? "it is this agent's own container" : null;
    }
    if (command !== 'docker/compose/command') return null;
    const all = await listAll();
    for (const inspect of all.filter(isSelf)) {
        if (composeReaches(inspect, all, entry) || await composeReachesProject(inspect, entry)) return "it can stop this agent's own container";
    }
    return null;
}

const reported = new Set();
let minutesToCheck = minuteTracker();
/** The last minute each entry was run for, by its id in the file. */
const ran = new Map();

/** Calls an API handler as a request would, and resolves what it answers. */
const call = (handler, params) => new Promise((resolve, reject) => {
    const res = { status: () => res, json: resolve };
    handler({ params_: params }, res).catch(reject);
});

// Others write the file too, so any shape is possible
const entriesOf = (file) => Object.entries(file && typeof file === 'object' ? file : {}).filter(([, entry]) => entry && typeof entry === 'object');
const isLocal = ({ servers }) => String(servers) === LOCAL_SERVER;
const isScheduled = ({ cron }) => Boolean(cron && String(cron).length);

/** What is set to run on this node. Without the parameters, which can hold secrets. */
const scheduledCommands = () => entriesOf(readJsonFile('commands')).map(([, entry]) => entry)
    .filter((entry) => isLocal(entry) && isScheduled(entry))
    .map(({ command, container, cron }) => ({ command: Object.hasOwn(RENAMED, command) ? RENAMED[command] : command, container, cron }));

/** The file's entries by id, with old command names replaced there and in the file. */
function readCommands(log) {
    const file = readJsonFile('commands');
    const entries = entriesOf(file);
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
    if (!isScheduled({ cron })) return false;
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

    const blocker = await selfBlocker(entry);
    if (blocker) return log(`${what} not run: ${blocker}`);

    const send = async () => {
        log(`running ${what}`);
        const answer = await call(HANDLERS[command], { name: container, params: parameters });
        if (answer.code !== 200) return log(`${what}: ${answer.code}: ${answer.error}`);
        const { result } = answer.response;
        const size = (typeof result === 'string' ? result : JSON.stringify(result))?.length ?? 0;
        // Docker's own failures come back this way too, as error text
        log(`${what}: answered, ${size} characters (output withheld)`);
    };
    if (command === RESTART && isRef(container)) {
        const wasRunning = (await inspectTarget(container))?.State?.Running;
        return whileUpdating(async () => {
            // The wait for a prune can take minutes
            const target = wasRunning && await inspectTarget(container);
            return target && !target.State?.Running ? log(`${what} not run: it was stopped meanwhile`) : send();
        });
    }
    // It can pull an image before a container uses it, or stop one for a moment
    if (command === 'docker/compose/command') return whileUpdating(send);
    return removesNetworks(entry) ? unlessUpdating(send, (reason) => log(`${what} not run: ${reason}`)) : send();
}

async function run({ now, log }) {
    const minutes = minutesToCheck(now);
    for (const [id, entry] of readCommands(log)) {
        if (!due(id, entry, minutes, log)) continue;
        if (!isLocal(entry)) {
            log(`${entry.command} skipped: it is for another server`);
            continue;
        }
        try {
            await execute(entry, log);
        } catch (error) {
            log(`${entry.command} failed: ${reasonOf(error)}`);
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

module.exports = { run, scheduledCommands, _reset };
