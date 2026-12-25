import { createRequire } from 'module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadApp, lines } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { run } = require('../../jobs/state.js');
const { JOBS, SCHEDULES } = require('../../utils/schedule.js');
const { getSettings, getContainerRow, getContainerRows } = require('../../utils/settings.js');

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const container = (name, State = 'running', stats = {}) => ({ name, State, stats });

/** A host with the given containers. */
const host = (...containers) => (args) => {
    const rows = containers.map((c, i) => ({ ...c, id: String(i).repeat(64) }));
    if (args[0] === 'ps') return { stdout: lines(...rows.map((c) => ({ ID: c.id, Names: c.name, State: c.State }))) };
    if (args[0] === 'inspect') return { stdout: lines(...rows.map((c) => ({ Id: c.id, Name: `/${c.name}` }))) };
    if (args[0] === 'stats') return { stdout: lines(...rows.map((c) => ({ ID: c.id, Name: c.name, CPUPerc: '0.00%', MemPerc: '0.00%', ...c.stats }))) };
    return {};
};

const log = vi.fn();
const job = (settings = {}) => run({ now: new Date(), settings: { ...getSettings(), ...settings }, log });
const stateFile = () => path.join(t.dir, 'state.json');
const previous = (...containers) => t.fileStore.writeJsonFile('state', containers.map((c) => ({ Names: c.name, State: c.State })));
const addRow = (name, fields = {}) => t.getDb().prepare('INSERT INTO container_settings (hash, updates, disableNotifications) VALUES (?, ?, ?)')
    .run(md5(name), fields.updates ?? 1, fields.disableNotifications ?? 0);

beforeEach(() => {
    t.reset();
    log.mockClear();
    t.getDb().prepare('DELETE FROM container_settings').run();
    fs.rmSync(stateFile(), { force: true });
});

it('is registered with the scheduler by index.js', () => {
    expect(JOBS.find((j) => j.name === 'state')).toMatchObject({ ...SCHEDULES.state, run });
});

describe('state file', () => {
    it('writes the process list with inspect and stats', async () => {
        t.docker(host(container('web')));
        await job();
        expect(t.fileStore.readJsonFile('state')).toEqual([expect.objectContaining({
            Names: 'web', State: 'running', inspect: [expect.objectContaining({ Name: '/web' })], stats: expect.objectContaining({ Name: 'web' }),
        })]);
    });

    it('does not use the cached process list', async () => {
        t.docker(host(container('web')));
        await job();
        t.docker(host(container('web', 'exited')));
        await job();
        expect(t.fileStore.readJsonFile('state')[0].State).toBe('exited');
    });

    it.each(['ps', 'inspect', 'stats'])('rejects and changes nothing when docker %s fails', async (failing) => {
        previous(container('web'), container('gone'));
        const before = fs.readFileSync(stateFile());
        t.docker((args) => (args[0] === failing ? { code: 1, stderr: 'Cannot connect to the Docker daemon' } : host(container('new'))(args)));
        await expect(job()).rejects.toThrow('Cannot connect');
        expect(fs.readFileSync(stateFile())).toEqual(before);
        expect(getContainerRows()).toEqual([]);
    });

    const DAEMON_ERROR = 'error during connect: Get "http://docker": EOF';
    const SOCKET_GONE = 'dial unix /var/run/docker.sock: connect: no such file or directory';
    /** The host, but `command` prints its first row and then fails. */
    const partial = (command, stderr, ...containers) => (args) => {
        const answer = host(...containers)(args);
        return args[0] === command ? { code: 1, stdout: `${answer.stdout.split('\n')[0]}\n`, stderr } : answer;
    };

    it.each([
        ['inspect', DAEMON_ERROR],
        ['stats', DAEMON_ERROR],
        ['inspect', SOCKET_GONE],
        ['stats', `Error response from daemon: No such container: x\n${DAEMON_ERROR}`],
        ['inspect', ''],
    ])('rejects and keeps the file when docker %s fails part way with %j', async (command, stderr) => {
        previous(container('web'), container('db'));
        const before = fs.readFileSync(stateFile());
        t.docker(partial(command, stderr, container('web'), container('db')));
        await expect(job()).rejects.toThrow();
        expect(fs.readFileSync(stateFile())).toEqual(before);
    });

    it.each([
        ['inspect', 'Error: No such object: 111'],
        ['stats', 'Error response from daemon: No such container: 111'],
    ])('tolerates a container that vanished before docker %s', async (command, stderr) => {
        t.docker(partial(command, stderr, container('web'), container('gone')));
        await job();
        expect(t.fileStore.readJsonFile('state').map((c) => c.Names)).toEqual(['web', 'gone']);
    });

    it('keeps the file and reports nothing when the list is empty, as upstream', async () => {
        previous(container('web'));
        const before = fs.readFileSync(stateFile());
        t.docker(host());
        expect(await job()).toEqual({ notifications: [] });
        expect(fs.readFileSync(stateFile())).toEqual(before);
    });
});

describe('container rows', () => {
    it('adds a row for a new name from the settings', async () => {
        previous(container('web'));
        t.docker(host(container('web'), container('new')));
        await job();
        expect(getContainerRow('new')).toMatchObject({ updates: 2, frequency: '0 2 * * *' });
        expect(log).toHaveBeenCalledWith(expect.stringContaining('new'));
    });

    it.each(['2', '3', ''])('adds a row for a known name that has none, with the default %j', async (updates) => {
        previous(container('web'));
        t.docker(host(container('web')));
        expect(await job({ updates })).toEqual({ notifications: [] });
        expect(getContainerRow('web')).toMatchObject({ updates: Number(updates) || 3, frequency: '0 2 * * *', autoRestart: 0, restartUnhealthy: 0 });
    });

    // It has been here without being updated, and that must not start by itself
    it('gives a known name no row that would have it updated, and says so once', async () => {
        previous(container('web'));
        t.docker(host(container('web'), container('new')));
        await job({ updates: '1' });
        await job({ updates: '1' });
        expect(getContainerRow('web')).toBeUndefined();
        expect(getContainerRow('new')).toMatchObject({ updates: 1 });
        expect(log.mock.calls.flat().filter((line) => line.includes('web has no settings'))).toHaveLength(1);
    });

    it('falls back to check-only daily when the settings are blank', async () => {
        t.docker(host(container('new')));
        await job({ updates: '', updatesFrequency: '' });
        expect(getContainerRow('new')).toMatchObject({ updates: 3, frequency: '0 2 * * *' });
    });

    it('leaves an existing row alone', async () => {
        addRow('web', { updates: 1 });
        t.docker(host(container('web')));
        await job();
        expect(getContainerRow('web')).toMatchObject({ updates: 1 });
    });
});

describe('state notifications', () => {
    it('reports nothing on the first run', async () => {
        t.docker(host(container('web', 'running', { CPUPerc: '99.00%' })));
        expect(await job({ cpuThreshold: '10' })).toEqual({ notifications: [] });
    });

    it('reports added, removed and changed containers, each under its own trigger', async () => {
        previous(container('web'), container('gone'));
        t.docker(host(container('web', 'exited'), container('new')));
        expect(await job()).toEqual({ notifications: [
            { trigger: 'added', payload: { event: 'state', added: [{ container: 'new' }] } },
            { trigger: 'removed', payload: { event: 'state', removed: [{ container: 'gone' }] } },
            { trigger: 'stateChange', payload: { event: 'state', changes: [{ container: 'web', previous: 'running', current: 'exited' }] } },
        ] });
    });

    it('leaves out containers with notifications disabled', async () => {
        for (const name of ['web', 'gone', 'back']) addRow(name, { disableNotifications: 1 });
        previous(container('web'), container('gone'));
        t.docker(host(container('web', 'exited', { CPUPerc: '99.00%', MemPerc: '99.00%' }), container('back')));
        expect(await job({ cpuThreshold: '10', memThreshold: '10' })).toEqual({ notifications: [] });
    });
});

it.each(['0', 'false'])('reads disableNotifications %j as off', async (disableNotifications) => {
    addRow('web', { disableNotifications });
    previous(container('web'));
    t.docker(host(container('web', 'exited')));
    expect((await job()).notifications).toHaveLength(1);
});

describe('usage notifications', () => {
    const busy = () => {
        previous(container('web'), container('idle'));
        t.docker(host(container('web', 'running', { CPUPerc: '180.00%', MemPerc: '75.50%' }), container('idle')));
    };

    it('reports containers above the thresholds', async () => {
        busy();
        expect(await job({ cpuThreshold: '50', memThreshold: '70', cpuAmount: '' })).toEqual({ notifications: [
            { trigger: 'cpuHigh', payload: { event: 'usage', cpu: [{ container: 'web', usage: 180 }], cpuThreshold: '50' } },
            { trigger: 'memHigh', payload: { event: 'usage', mem: [{ container: 'web', usage: 75.5 }], memThreshold: '70' } },
        ] });
    });

    it('divides CPU by cpuAmount, to two decimals as upstream', async () => {
        busy();
        expect(await job({ cpuThreshold: '20', cpuAmount: '8' })).toEqual({ notifications: [
            { trigger: 'cpuHigh', payload: { event: 'usage', cpu: [{ container: 'web', usage: '22.50' }], cpuThreshold: '20' } },
        ] });
        busy();
        expect(await job({ cpuThreshold: '50', cpuAmount: '8' })).toEqual({ notifications: [] });
    });

    it.each(['', '0'])('reports nothing with a threshold of %j', async (threshold) => {
        busy();
        expect(await job({ cpuThreshold: threshold, memThreshold: threshold })).toEqual({ notifications: [] });
    });
});

describe('a container set aside by an update', () => {
    it('is not reported, given a row or written', async () => {
        previous(container('web'), container('old-dwa-old'));
        t.docker(host(container('web'), container('web-dwa-old', 'exited', { CPUPerc: '99.00%' })));
        expect(await job({ cpuThreshold: '10' })).toEqual({ notifications: [] });
        expect(getContainerRow('web-dwa-old')).toBeUndefined();
        expect(getContainerRow('old-dwa-old')).toBeUndefined();
        expect(t.fileStore.readJsonFile('state').map((c) => c.Names)).toEqual(['web']);
    });
});

describe('a container being replaced', () => {
    const inspectsWhile = (name, responder) => async () => {
        const update = require('../../jobs/update.js');
        const spy = vi.spyOn(update, 'watching').mockImplementation(async (fn) => ({ result: await fn(), names: new Set([name]) }));
        t.docker(responder);
        try {
            return await job({ cpuThreshold: '10' });
        } finally {
            spy.mockRestore();
        }
    };

    it('is not reported while it is missing, and keeps its entry', async () => {
        previous(container('web'), container('db'));
        expect(await inspectsWhile('web', host(container('db')))()).toEqual({ notifications: [] });
        const state = t.fileStore.readJsonFile('state');
        expect(state.find((c) => c.Names === 'web')).toEqual({ Names: 'web', State: 'running' });
        t.docker(host(container('web'), container('db')));
        expect(await job()).toEqual({ notifications: [] });
    });

    it('is not reported while it is stopped or busy', async () => {
        previous(container('web'), container('db'));
        expect(await inspectsWhile('web', host(container('web', 'created', { CPUPerc: '99.00%' }), container('db')))()).toEqual({ notifications: [] });
        expect(t.fileStore.readJsonFile('state').map((c) => c.State)).toEqual(['running', 'running']);
    });

    it('is left out until the next run if it was not known', async () => {
        previous(container('db'));
        expect(await inspectsWhile('web', host(container('web', 'created'), container('db')))()).toEqual({ notifications: [] });
        expect(t.fileStore.readJsonFile('state').map((c) => c.Names)).toEqual(['db']);
    });
});
