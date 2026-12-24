import { createRequire } from 'module';
import { loadApp, lines } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { run } = require('../../jobs/commands.js');
const { JOBS, SCHEDULES, runJob } = require('../../utils/schedule.js');

const NOW = new Date(2026, 0, 15, 3, 0, 0);
const log = vi.fn();
const logged = () => log.mock.calls.flat().join('\n');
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
});

it('is registered with the scheduler', () => {
    expect(JOBS.find((j) => j.name === 'commands')).toMatchObject({ ...SCHEDULES.commands, run });
});

it('runs a due local command once', async () => {
    await job({ a: command() });
    expect(t.args()).toEqual([['container', 'stop', 'web']]);
    expect(logged()).toContain('docker/container/stop');
});

it('does not run a command for another server, one not due, or one without a schedule', async () => {
    await job({ a: command({ servers: 2 }), b: command({ cron: '0 4 * * *' }), c: command({ cron: [] }), d: command({ cron: '' }), e: null });
    expect(t.args()).toEqual([]);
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
    expect(t.args()).toEqual([['container', 'stop', 'web']]);
    const stored = t.fileStore.readJsonFile('commands');
    expect([stored.a.command, stored.b.command]).toEqual(['docker/container/stop', 'docker/container/ports']);
});

it('logs an unknown command and runs the others', async () => {
    await job({ a: command({ command: 'docker/container/remove' }), b: command({ command: 'constructor' }), c: command() });
    expect(t.args()).toEqual([['container', 'stop', 'web']]);
    expect(logged()).toContain('unknown command: docker/container/remove');
    expect(logged()).toContain('unknown command: constructor');
});

it('logs an invalid schedule once and runs the others', async () => {
    await job({ a: command({ cron: 'soon' }), b: command() });
    await job({ a: command({ cron: 'soon' }) });
    expect(t.args()).toEqual([['container', 'stop', 'web']]);
    expect(logged().match(/'soon' is not a valid cron expression/g)).toHaveLength(1);
});

it('keeps the checks of the handler', async () => {
    await job({ a: command({ container: '--all' }), b: command({ container: '' }), c: command({ command: 'docker/container/shell' }) });
    expect(t.args()).toEqual([]);
    expect(logged()).toContain('400: Invalid name, image or id');
    expect(logged()).toContain('400: Missing name parameter');
    expect(logged()).toContain('400: Missing params parameter');
});

it.each(['down -v', 'down --volumes', 'down "--volumes"', 'rm -fsv', 'down --volumes=true'])(
    'refuses a compose command that can remove volumes: %s',
    async (parameters) => {
        await job({ a: command({ command: 'docker/compose/command', parameters }) });
        expect(t.args()).toEqual([]);
        expect(logged()).toContain('can remove volumes');
    },
);

it('keeps the API key out of the log', async () => {
    process.env.DOCKWATCH_API_KEY = 'very-secret-key';
    try {
        t.docker(() => ({ stdout: lines({ Env: ['DOCKWATCH_API_KEY=very-secret-key'] }) }));
        await job({ a: command({ command: 'docker/container/inspect' }) });
        expect(logged()).toContain('DOCKWATCH_API_KEY=***');
        expect(logged()).not.toContain('very-secret-key');
    } finally {
        delete process.env.DOCKWATCH_API_KEY;
    }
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
        expect(t.args()).toEqual([]);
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
