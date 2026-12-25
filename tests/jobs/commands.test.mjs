import { createRequire } from 'module';
import { loadApp, lines } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { run, _reset } = require('../../jobs/commands.js');
const update = require('../../jobs/update.js');
const { JOBS, SCHEDULES, runJob } = require('../../utils/schedule.js');

const NOW = new Date(2026, 0, 15, 3, 0, 0);
const log = vi.fn();
const logged = () => log.mock.calls.flat().join('\n');
/** Every docker call but the look at what a command is aimed at. */
const ran = () => t.args().filter((a) => !(a[1] === 'inspect' || (a[0] === 'ps' && a.includes('--no-trunc'))));
const command = (fields) => ({ command: 'docker/container/stop', container: 'web', parameters: '', servers: 1, cron: '0 3 * * *', ...fields });
const job = async (commands) => {
    t.fileStore.writeJsonFile('commands', commands);
    return run({ now: NOW, settings: {}, log });
};
const task = async (name) => (await t.post('/api/server/task/run', { task: name })).body.response.result;
const setting = (key, value) => t.post('/api/database/setting', { setting: key, value });

beforeEach(() => {
    t.reset();
    log.mockClear();
    _reset();
    vi.restoreAllMocks();
});

const at = (hour, minute) => new Date(2026, 0, 15, hour, minute, 0);
const runAt = (now) => run({ now, settings: {}, log });

it('is registered with the scheduler', () => {
    expect(JOBS.find((j) => j.name === 'commands')).toMatchObject({ ...SCHEDULES.commands, run });
});

it('runs a due local command once', async () => {
    await job({ a: command() });
    expect(ran()).toEqual([['container', 'stop', 'web']]);
    expect(logged()).toContain('docker/container/stop');
});

it('does not run a command for another server, one not due, or one without a schedule', async () => {
    await job({ a: command({ servers: 2 }), b: command({ cron: '0 4 * * *' }), c: command({ cron: [] }), d: command({ cron: '' }), e: null });
    expect(ran()).toEqual([]);
    expect(logged()).toContain('another server');
});

it.each([
    ['docker/container/inspect', '', ['inspect', 'web', '--format', '{{json .}}']],
    ['docker/container/ports', '', ['port', 'web']],
    ['docker/container/start', '', ['container', 'start', 'web']],
    ['docker/container/restart', '', ['container', 'start', 'web']],
    ['docker/container/shell', 'ls -l', ['exec', 'web', 'sh', '-c', 'ls -l']],
    ['docker/networks', 'ls -q', ['network', 'ls', '-q']],
    ['docker/processList', '-a', ['ps', '-a']],
    ['docker/compose/command', '-f /c.yml up -d', ['compose', '-f', '/c.yml', 'up', '-d', 'web']],
])('runs %s through its API handler', async (name, parameters, args) => {
    await job({ a: command({ command: name, parameters }) });
    expect(t.args().at(-1)).toEqual(args);
});

it('maps the old names and keeps the new ones in the file', async () => {
    await job({ a: command({ command: 'docker-stopContainer' }), b: command({ command: 'docker-port', cron: '0 4 * * *' }) });
    expect(ran()).toEqual([['container', 'stop', 'web']]);
    const stored = t.fileStore.readJsonFile('commands');
    expect([stored.a.command, stored.b.command]).toEqual(['docker/container/stop', 'docker/container/ports']);
});

it('logs an unknown command and runs the others', async () => {
    await job({ a: command({ command: 'docker/container/remove' }), b: command({ command: 'constructor' }), c: command() });
    expect(ran()).toEqual([['container', 'stop', 'web']]);
    expect(logged()).toContain('unknown command: docker/container/remove');
    expect(logged()).toContain('unknown command: constructor');
});

it('logs an invalid schedule once and runs the others', async () => {
    await job({ a: command({ cron: 'soon' }), b: command() });
    await job({ a: command({ cron: 'soon' }) });
    expect(ran()).toEqual([['container', 'stop', 'web']]);
    expect(logged().match(/'soon' is not a valid cron expression/g)).toHaveLength(1);
});

it('keeps the checks of the handler', async () => {
    await job({ a: command({ container: '--all' }), b: command({ container: '' }), c: command({ command: 'docker/container/shell' }) });
    expect(ran()).toEqual([]);
    expect(logged()).toContain('400: Invalid name, image or id');
    expect(logged()).toContain('400: Missing name parameter');
    expect(logged()).toContain('400: Missing params parameter');
});

it.each([
    'down -v', 'down --volumes', 'down "--volumes"', 'down --volumes=true', 'rm -fsv',
    'up -y', 'create -y', 'up --yes', 'up --y', 'up --yes=true', 'up --y=1', 'up -dy', 'up -y=true', 'up "-y"', "up --ye''s",
])('refuses a compose command that can remove volumes: %s', async (parameters) => {
    await job({ a: command({ command: 'docker/compose/command', parameters }) });
    expect(ran()).toEqual([]);
    expect(logged()).toContain('can remove volumes');
});

it.each(['up -d', 'down', 'pull', 'up -d --force-recreate'])('runs a compose command that cannot: %s', async (parameters) => {
    await job({ a: command({ command: 'docker/compose/command', parameters }) });
    expect(ran()).toHaveLength(1);
});

describe("the agent's own container", () => {
    const SELF = {
        Id: 'a'.repeat(64), Name: '/agent',
        Config: { Labels: {
            'org.opencontainers.image.title': 'Dockwatch Agent', 'com.docker.compose.project': 'tools',
            'com.docker.compose.service': 'watcher', 'com.docker.compose.depends_on': 'proxy:service_started:false',
        } },
    };
    const WEB = { Id: 'b'.repeat(64), Name: '/web', Config: { Labels: {} } };
    const find = (ref) => [SELF, WEB].filter((c) => c.Name === `/${ref}` || c.Id.startsWith(ref));
    beforeEach(() => t.docker((args) => {
        if (args[0] === 'ps') return { stdout: `${SELF.Id}\n${WEB.Id}\n` };
        if (args[1] === 'inspect') return { stdout: lines(...args.slice(2, args.indexOf('--format')).flatMap(find)) };
        return {};
    }));

    it.each(['stop', 'restart', 'shell'].flatMap((name) => ['agent', 'aaaaaaaaaaaa'].map((ref) => [name, ref])))('is not the target of %s, by %s', async (name, container) => {
        await job({ a: command({ command: `docker/container/${name}`, container, parameters: 'kill 1' }) });
        expect(ran()).toEqual([]);
        expect(logged()).toContain(`docker/container/${name} ${container} not run: it is this agent's own container`);
    });

    it('is not the target under an old name of the command', async () => {
        await job({ a: command({ command: 'docker-stopContainer', container: 'agent' }) });
        expect(ran()).toEqual([]);
    });

    it.each([
        ['watcher', 'restart'], ['agent', 'up -d'], ['proxy', 'down'], ['web', '-f /c.yml stop "watcher"'], ['web', "kill watch''er"],
        ['web', 'up -d --scale watcher=0'], ['web', 'up -d --remove-orphans'], ['web', '-p tools up -d --remove-orphans=true'],
    ])('is not touched by a compose command for %s: %s', async (container, parameters) => {
        await job({ a: command({ command: 'docker/compose/command', container, parameters }) });
        expect(ran()).toEqual([]);
        expect(logged()).toContain("not run: it can stop this agent's own container");
    });

    describe('and a compose command without a service', () => {
        /** The host, whose compose files are of the given project. */
        const project = (name) => t.docker((args) => {
            if (args[0] === 'compose' && args.includes('config')) return name ? { stdout: JSON.stringify({ name }) } : { code: 1, stderr: 'no such file' };
            if (args[0] === 'ps') return { stdout: `${SELF.Id}\n` };
            return args[1] === 'inspect' ? { stdout: lines(SELF) } : {};
        });
        const compose = async (container, parameters) => {
            await job({ a: command({ command: 'docker/compose/command', container, parameters }) });
            return ran().filter((a) => !a.includes('config')).length;
        };

        it.each([
            ['down', '-f /c.yml -p tools'], ['stop', '--project-name=tools'], ['restart', '-ptools'], ['kill', '-p "tools"'], ['up', '-p tools'],
            ['--remove-orphans', '-p tools down'], ['10', '-p tools stop -t'], ['--force', '-p tools rm -s'], ['down', '--some-new-flag x -p shop'],
            ['watcher', '-p tools run --rm'], ['true', '-p tools run --rm -T watcher'], ['--no-color', '-p tools up -d'], ['10', '-p tools up -d --wait-timeout'],
        ])('is not touched by %s after %s', async (container, parameters) => {
            project('tools');
            expect(await compose(container, parameters)).toBe(0);
        });

        it.each([['tools', 0], [null, 0], ['shop', 1]])('goes by the project of the file, here %s', async (name, count) => {
            project(name);
            expect(await compose('down', '-f /c.yml --profile all')).toBe(count);
            expect(t.args()).toContainEqual(['compose', '-f', '/c.yml', '--profile', 'all', 'config', '--format', 'json']);
        });

        it.each([['down', '-p shop'], ['ps', '-p tools'], ['pull', '-p tools'], ['web', '-p tools up -d'], ['web', '-p tools stop -t 10'], ['web', '-p tools rm -fs'],
            ['backup', '-p tools run --rm'], ['backup', '-p tools run --rm -T'], ['db', '-p tools up -d --no-color'], ['db', '-p tools up -dV --quiet-build --no-log-prefix'],
        ])('does not hold back %s after %s', async (container, parameters) => {
            project('tools');
            expect(await compose(container, parameters)).toBe(1);
        });
    });

    describe('in a project with others', () => {
        // agent -> proxy -> db, and ui -> api -> agent
        const service = (name, char, needs, project = 'tools') => ({ Id: char.repeat(64), Name: `/${project}-${name}-1`, Config: { Labels: {
            'com.docker.compose.project': project, 'com.docker.compose.service': name,
            'com.docker.compose.depends_on': needs.map((need) => `${need}:service_started:false`).join(','),
        } } });
        const ALL = [SELF, service('proxy', 'c', ['db']), service('db', 'd', ['db']), service('api', 'e', ['watcher']), service('ui', 'f', ['api', 'cache']),
            service('proxy', '1', ['elsewhere'], 'shop')];
        beforeEach(() => t.docker((args) => {
            if (args[0] === 'ps') return { stdout: ALL.map((c) => `${c.Id}\n`).join('') };
            return args[1] === 'inspect' ? { stdout: lines(...ALL) } : {};
        }));
        const compose = async (container, parameters) => {
            await job({ a: command({ command: 'docker/compose/command', container, parameters }) });
            return ran().length;
        };

        it.each([['db', 'down'], ['cache', '-f /c.yml rm -fs db'], ['api', 'up -d'], ['ui', 'up -d'], ['ui', 'create'], ['ui', 'run'], ['cache', 'up -d ui']])('is not touched through %s: %s', async (container, parameters) => {
            expect(await compose(container, parameters)).toBe(0);
            expect(logged()).toContain("it can stop this agent's own container");
        });

        it.each([['ui', 'down'], ['api', 'restart'], ['cache', 'up -d'], ['elsewhere', 'down']])('does not hold back %s: %s', async (container, parameters) => {
            expect(await compose(container, parameters)).toBe(1);
        });
    });

    it.each(['up -d', '-p shop up -d --remove-orphans', '--project-name=shop down --remove-orphans'])('does not hold back other compose commands: %s', async (parameters) => {
        await job({ a: command({ command: 'docker/compose/command', parameters }) });
        expect(ran()).toHaveLength(1);
    });

    it.each(['inspect', 'ports', 'start'])('can be the target of %s', async (name) => {
        await job({ a: command({ command: `docker/container/${name}`, container: 'agent' }) });
        expect(logged()).toContain('answered');
    });

    it('is assumed when Docker cannot say', async () => {
        t.docker((args) => (args[1] === 'inspect' ? { code: 1, stderr: 'Cannot connect' } : {}));
        await job({ a: command() });
        expect(ran()).toEqual([]);
        expect(logged()).toContain('docker/container/stop failed: Cannot connect');
    });

    it('is not assumed for a container that does not exist', async () => {
        t.docker((args) => (args[1] === 'inspect' ? { code: 1, stderr: 'Error response from daemon: No such container: web' } : {}));
        await job({ a: command() });
        expect(ran()).toEqual([['container', 'stop', 'web']]);
    });
});

it.each([['docker/container/restart', ''], ['docker/compose/command', 'restart']])('holds prunes off during %s', async (name, parameters) => {
    const seen = [];
    t.docker((args) => { if (args[1] !== 'inspect' && args[0] !== 'ps') seen.push(update.updating()); return {}; });
    await job({ a: command({ command: name, parameters }) });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(false);
    expect(update.updating()).toBe(false);
});

describe('a restart command that waited for a prune', () => {
    it.each([['was stopped meanwhile', true, 0], ['was stopped before', false, 2]])('for a container that %s', async (_, before, count) => {
        const { whilePruning } = require('../../utils/pruneLock.js');
        let Running = before;
        t.docker((args) => (args[1] === 'inspect' ? { stdout: lines({ Id: 'b'.repeat(64), Name: '/web', State: { Running } }) } : {}));
        let release;
        const pruned = whilePruning(() => new Promise((resolve) => { release = resolve; }));
        const done = job({ a: command({ command: 'docker/container/restart' }) });
        await new Promise((resolve) => { setTimeout(resolve, 20); });
        Running = false;
        release();
        await Promise.all([pruned, done]);
        expect(ran()).toHaveLength(count);
        if (!count) expect(logged()).toContain('web not run: it was stopped meanwhile');
    });
});

describe('the log', () => {
    const SECRET = 'PASSWORD=hunter2';

    it('holds the size of an answer, not the answer', async () => {
        t.docker(() => ({ stdout: lines({ Env: [SECRET] }) }));
        await job({ a: command({ command: 'docker/container/inspect' }) });
        expect(logged()).toMatch(/docker\/container\/inspect web: answered, \d+ characters \(output withheld\)/);
        expect(logged()).not.toContain('hunter2');
    });

    it('does not hold the parameters', async () => {
        await job({ a: command({ command: 'docker/container/shell', parameters: `echo ${SECRET}` }) });
        await job({ b: command({ command: 'docker/compose/command', parameters: `down -v ${SECRET}` }) });
        expect(logged()).toContain('docker/container/shell web');
        expect(logged()).not.toContain('hunter2');
    });

    it('holds the error of a handler that refused', async () => {
        await job({ a: command({ container: '--all' }) });
        expect(logged()).toContain('docker/container/stop --all: 400: Invalid name, image or id');
    });
});

describe('a network command that removes', () => {
    const network = (parameters) => job({ a: command({ command: 'docker/networks', parameters }) });

    it.each(['prune -f', 'rm lonely', 'remove lonely', '"prune" -f', "r''m lonely"])('is not run during an update: %s', async (parameters) => {
        vi.spyOn(update, 'replacing').mockReturnValue(new Set(['web']));
        await network(parameters);
        expect(ran()).toEqual([]);
        expect(logged()).toContain('not run: web is being updated');
    });

    it.each([['is pulling', 'updating'], ['was left unfinished', 'unfinished']])('is not run while an update %s', async (_, state) => {
        vi.spyOn(update, state).mockReturnValue(true);
        await network('prune -f');
        expect(ran()).toEqual([]);
    });

    it('is run otherwise, holding updates back meanwhile', async () => {
        let started;
        t.docker((args) => {
            if (args[0] === 'network') started = update.replaceContainer('web', { log: () => {} });
            return {};
        });
        const seen = [];
        log.mockImplementation((message) => { if (message.includes('answered,')) seen.push(t.args().length); });
        await network('prune -f');
        await started;
        log.mockReset();
        // Only the prune had run when it was done
        expect(seen).toEqual([1]);
        expect(t.args().length).toBeGreaterThan(1);
    });

    it('leaves listing alone', async () => {
        vi.spyOn(update, 'updating').mockReturnValue(true);
        await network('ls');
        expect(ran()).toEqual([['network', 'ls']]);
    });
});

describe('schedules', () => {
    const stops = () => t.args().filter((a) => a[1] === 'stop').length;
    beforeEach(() => t.fileStore.writeJsonFile('commands', { a: command({ cron: '1 3 * * *' }) }));

    it('runs what fell due while the last run was busy, once', async () => {
        await runAt(at(3, 0));
        await runAt(at(3, 5));
        await runAt(at(3, 6));
        expect(stops()).toBe(1);
    });

    it('does not repeat a command already run this minute', async () => {
        await runAt(at(3, 1));
        await runAt(at(3, 1));
        expect(stops()).toBe(1);
    });

    it('runs it again the next time it is due, also after the clock is set back', async () => {
        await runAt(at(3, 1));
        await runAt(new Date(2026, 0, 16, 3, 1));
        await runAt(at(3, 1));
        expect(stops()).toBe(3);
    });
});

it('runs the commands when the migrated names cannot be saved', async () => {
    t.fileStore.writeJsonFile('commands', { a: command({ command: 'docker-stopContainer' }) });
    const fs = require('node:fs');
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('disk is full'); });
    await runAt(NOW);
    expect(ran()).toEqual([['container', 'stop', 'web']]);
    expect(logged()).toContain('new command names not saved: disk is full');
});

describe('server/task/run', () => {
    it.each(['state', 'health', 'housekeeper', 'pulls', 'prune', 'stats', 'commands', 'backup'])('starts %s without waiting for it', async (name) => {
        const registered = JOBS.find((j) => j.name === name);
        const original = registered.run;
        const ran = vi.fn(() => new Promise(() => {}));
        let release;
        ran.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
        registered.run = ran;
        try {
            expect(await task(name)).toBe(`${name} -><br>Sending task to background process...<br>${name} <-`);
            expect(ran).toHaveBeenCalledWith(expect.objectContaining({ manual: true }));
            expect(await task(name)).toBe(`${name} -><br>Task is already running<br>${name} <-`);
        } finally {
            release?.({});
            registered.run = original;
            await new Promise((resolve) => { setImmediate(resolve); });
        }
    });

    it('reports a disabled task and does not run it', async () => {
        await setting('taskPruneDisabled', '1');
        t.reset();
        expect(await task('prune')).toBe('prune -><br>Task is disabled in the settings<br>prune <-');
        expect(await runJob('prune')).toBe('disabled');
        expect(ran()).toEqual([]);
    });

    it.each(['sse', 'security', 'telemetry', 'aliasFile', 'server', 'session', 'icons', 'constructor'])('does not support %s', async (name) => {
        expect(await task(name)).toBe(`Task '${name}' is not supported by dockwatch-agent`);
    });
});

describe('securityEnabled', () => {
    it.each([
        ['one setting', () => setting('securityEnabled', '1')],
        ['all settings', () => t.post('/api/database/settings', { newSettings: { securityEnabled: true } })],
    ])('is accepted and logged when saved as on, %s', async (_, save) => {
        const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
        const response = await save();
        const said = spy.mock.calls.flat().join('\n');
        spy.mockRestore();
        expect(response.body.response.result.securityEnabled).toBe('1');
        expect(said).toContain('securityEnabled');
    });

    it('is not logged when saved as off', async () => {
        const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
        await setting('securityEnabled', '0');
        const said = spy.mock.calls.flat().join('\n');
        spy.mockRestore();
        expect(said).not.toContain('securityEnabled');
    });
});
