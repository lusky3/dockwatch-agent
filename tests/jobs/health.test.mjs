import { createRequire } from 'module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadApp } from '../helpers/app.mjs';
import { fakeHost, id } from '../helpers/host.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const update = require('../../jobs/update.js');
const { run } = require('../../jobs/health.js');
const actions = require('../../utils/containerActions.js');
const { JOBS, SCHEDULES } = require('../../utils/schedule.js');
const { getSettings } = require('../../utils/settings.js');

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const healthFile = () => path.join(t.dir, 'health.json');
const stored = () => t.fileStore.readJsonFile('health');
const log = vi.fn();
const logged = () => log.mock.calls.flat().join('\n');
const job = (settings = {}) => run({ now: new Date(), settings: { ...getSettings(), ...settings }, log });

let host;
let chars;

const addRow = (name, fields = {}) => {
    const row = { hash: md5(name), restartUnhealthy: 1, disableNotifications: 0, ...fields };
    t.getDb().prepare(`INSERT INTO container_settings (${Object.keys(row)}) VALUES (${Object.keys(row).map((k) => `@${k}`)})`).run(row);
};
const setHealth = (name, Status) => { host.find(name).State.Health = Status && { Status }; };
/** A container with a row, unhealthy unless `status` says otherwise. */
function add(name, { status = 'unhealthy', row = {}, ...fields } = {}) {
    const container = host.add(name, { id: id(chars.shift()), image: `${name}:1`, ...fields });
    addRow(name, row);
    setHealth(name, status);
    return container;
}
const restarts = () => t.args().filter((a) => a[0] === 'container' && a[1] === 'restart').map((a) => a.at(-1));
const alert = (container, restarted) => ({ trigger: 'health', payload: { event: 'health', container, restarted } });
const restartedAt = expect.any(Number);

beforeEach(() => {
    t.reset();
    log.mockClear();
    chars = [...'123456789'];
    t.fileStore.writeJsonFile('dependency', {});
    fs.rmSync(healthFile(), { force: true });
    t.getDb().prepare('DELETE FROM container_settings').run();
    actions._setRetryDelay(1);
    host = fakeHost(t);
});

/** Runs the job up to where it waits for a prune, changes something, and lets it go on. */
async function meanwhile(start, change) {
    const { whilePruning } = require('../../utils/pruneLock.js');
    let release;
    const pruned = whilePruning(() => new Promise((resolve) => { release = resolve; }));
    const done = start();
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    change();
    release();
    await pruned;
    return done;
}

it('is registered with the scheduler', () => {
    expect(JOBS.find((j) => j.name === 'health')).toMatchObject({ ...SCHEDULES.health, run });
});

describe('an unhealthy container', () => {
    it('is restarted and reported on every run', async () => {
        const web = add('web');
        for (let i = 0; i < 2; i += 1) {
            expect(await job()).toEqual({ notifications: [alert('web', restartedAt)] });
        }
        expect(restarts()).toEqual(['web', 'web']);
        expect(stored()).toEqual({ [md5('web')]: { name: 'web', image: 'web:1', id: web.Id, notify: restartedAt, restart: restartedAt } });
        const { notify, restart } = stored()[md5('web')];
        expect(restart).toBeLessThan(1e11);
        expect(notify).toBeLessThan(1e11);
        expect(logged()).toContain('restarted web');
    });

    it('is only reported with restartUnhealthy off', async () => {
        add('web', { row: { restartUnhealthy: 0 } });
        expect(await job()).toEqual({ notifications: [alert('web', 0)] });
        expect(restarts()).toEqual([]);
        expect(stored()[md5('web')]).toMatchObject({ notify: restartedAt, restart: 0 });
    });

    it('is only reported without a settings row', async () => {
        add('web');
        t.getDb().prepare('DELETE FROM container_settings').run();
        expect(await job()).toEqual({ notifications: [alert('web', 0)] });
        expect(restarts()).toEqual([]);
    });

    it('is restarted but not reported with notifications disabled', async () => {
        add('web', { row: { disableNotifications: 1 } });
        expect(await job()).toEqual({ notifications: [] });
        expect(restarts()).toEqual(['web']);
        expect(stored()[md5('web')]).toMatchObject({ notify: 0, restart: restartedAt });
    });

    it('takes those on its network with it, and only those', async () => {
        const vpn = add('vpn');
        add('app', { status: null, network: `container:${vpn.Id}` });
        add('other', { status: 'healthy' });
        expect(await job()).toEqual({ notifications: [alert('vpn', restartedAt)] });
        expect(restarts()).toEqual(['vpn', 'app']);
    });
});

describe('containers left alone', () => {
    it('neither restarts nor reports a skip-listed name', async () => {
        add('traefik');
        expect(await job()).toEqual({ notifications: [] });
        expect(restarts()).toEqual([]);
        expect(stored()[md5('traefik')]).toMatchObject({ notify: 0, restart: 0 });
        expect(logged()).toContain('skip list');
    });

    it('acts on a skip-listed name when the settings override the list', async () => {
        add('traefik');
        await job({ overrideBlacklist: '1' });
        expect(restarts()).toEqual(['traefik']);
    });

    it('neither restarts nor reports itself, whatever the settings say', async () => {
        add('agent', { labels: { 'org.opencontainers.image.title': 'Dockwatch Agent' } });
        const own = add('renamed');
        const hostname = vi.spyOn(os, 'hostname').mockReturnValue(own.Id.slice(0, 12));
        try {
            expect(await job({ overrideBlacklist: '1' })).toEqual({ notifications: [] });
        } finally {
            hostname.mockRestore();
        }
        expect(restarts()).toEqual([]);
    });

    it('reports but does not restart what must not be stopped', async () => {
        add('web', { AutoRemove: true });
        expect(await job()).toEqual({ notifications: [alert('web', 0)] });
        expect(restarts()).toEqual([]);
        expect(logged()).toContain('web: not restarted, web must not be stopped');
    });

    it('does not restart a parent whose dependent must not be stopped', async () => {
        const vpn = add('vpn');
        add('app', { status: null, network: `container:${vpn.Id}`, AutoRemove: true });
        expect(await job()).toEqual({ notifications: [alert('vpn', 0)] });
        expect(restarts()).toEqual([]);
    });

    const duringUpdate = async (...answers) => {
        const [during, ...later] = answers;
        const watch = vi.spyOn(update, 'watching').mockImplementation(async (fn) => ({ result: await fn(), names: new Set(during) }));
        const spy = vi.spyOn(update, 'replacing').mockReturnValue(new Set());
        for (const names of later) spy.mockReturnValueOnce(new Set(names));
        try {
            return await job();
        } finally {
            watch.mockRestore();
            spy.mockRestore();
        }
    };
    const earlier = { name: 'web', image: 'web:0', id: 'old', notify: 1, restart: 1 };

    it.each([
        ['as the list is read', [['web']]],
        ['by the time its turn comes', [[], ['web']]],
    ])('skips one being updated %s, keeping its entry', async (_, answers) => {
        add('web');
        t.fileStore.writeJsonFile('health', { [md5('web')]: earlier });
        expect(await duringUpdate(...answers)).toEqual({ notifications: [] });
        expect(restarts()).toEqual([]);
        expect(stored()).toEqual({ [md5('web')]: earlier });
        expect(logged()).toContain('web: skipped, it is being updated');
    });

    it('keeps the entry of one an update has taken off the list', async () => {
        add('db', { status: 'healthy' });
        t.fileStore.writeJsonFile('health', { [md5('web')]: earlier });
        await duringUpdate(['web']);
        expect(stored()).toEqual({ [md5('web')]: earlier });
    });

    it('ignores a container set aside by an update', async () => {
        add('web-dwa-old');
        expect(await job()).toEqual({ notifications: [] });
        expect(restarts()).toEqual([]);
        expect(stored()).toEqual({});
    });
});

describe('a parent with dependents', () => {
    const parent = () => add('vpn');
    const dependent = (name, vpn, fields = {}) => add(name, { status: null, network: `container:${vpn.Id}`, ...fields });
    const updating = async (...names) => {
        const watch = vi.spyOn(update, 'watching').mockImplementation(async (fn) => ({ result: await fn(), names: new Set(names) }));
        const spy = vi.spyOn(update, 'replacing').mockReturnValue(new Set(names));
        try {
            return await job();
        } finally {
            watch.mockRestore();
            spy.mockRestore();
        }
    };

    it('does not start a dependent set aside by an earlier update', async () => {
        const vpn = parent();
        dependent('app', vpn);
        dependent('app-dwa-old', vpn, { running: false });
        await job();
        expect(restarts()).toEqual(['vpn', 'app']);
        expect(host.state()['app-dwa-old']).toBe(false);
    });

    it.each([
        ['under its own name', ['app']],
        ['set aside, the new one not yet created', ['app-dwa-old']],
        ['set aside, the new one created', ['app-dwa-old', 'app']],
    ])('is not restarted while a dependent is being updated, %s', async (_, names) => {
        const vpn = parent();
        for (const name of names) dependent(name, vpn, { running: false });
        expect(await updating('app')).toEqual({ notifications: [alert('vpn', 0)] });
        expect(restarts()).toEqual([]);
        expect(stored()[md5('vpn')]).toMatchObject({ restart: 0 });
        expect(logged()).toContain('vpn: not restarted, app, which uses its network, is being updated');
        expect(logged()).toContain('app: skipped, it is being updated');
    });

    it('is not restarted while a container further down its network is being updated', async () => {
        const vpn = parent();
        const app = dependent('app', vpn);
        dependent('side', app);
        await updating('side');
        expect(restarts()).toEqual([]);
        expect(logged()).toContain('vpn: not restarted, side, which uses its network, is being updated');
    });

    it('is restarted when the one being updated is in a circle of networks without it', async () => {
        parent();
        add('app', { status: null, network: 'container:side' });
        add('side', { status: null, network: 'container:app' });
        await updating('app');
        expect(restarts()).toEqual(['vpn']);
    });

    it('is restarted while an unrelated container is being updated', async () => {
        parent();
        add('app', { status: null });
        await updating('app');
        expect(restarts()).toEqual(['vpn']);
    });
});

describe('just before a restart', () => {
    it.each([
        ['has recovered', () => setHealth('web', 'healthy')],
        ['is starting', () => setHealth('web', 'starting')],
        ['has stopped', () => { host.find('web').State.Running = false; }],
        ['has gone', () => { host.containers.length = 0; }],
    ])('leaves alone a container that %s', async (_, change) => {
        add('web');
        const spy = vi.spyOn(update, 'stopBlocker').mockImplementationOnce(async () => { change(); return null; });
        try {
            expect(await job()).toEqual({ notifications: [] });
        } finally {
            spy.mockRestore();
        }
        expect(restarts()).toEqual([]);
        expect(stored()).toEqual({});
        expect(logged()).toContain('web: no longer running and unhealthy');
    });
});

describe('after waiting for a prune', () => {
    it.each([
        ['one that was stopped', () => { host.find('web').State.Running = false; }],
        ['one that recovered', () => setHealth('web', 'healthy')],
    ])('leaves alone, and does not report, %s', async (_, change) => {
        add('web');
        expect(await meanwhile(job, change)).toEqual({ notifications: [] });
        expect(restarts()).toEqual([]);
        expect(stored()).toEqual({});
        expect(logged()).toContain('no longer running and unhealthy');
    });

    it('does not restart one that must not be stopped now', async () => {
        add('web');
        expect(await meanwhile(job, () => { host.find('web').State.Paused = true; })).toEqual({ notifications: [alert('web', 0)] });
        expect(restarts()).toEqual([]);
    });

    it.each([
        ['its restart', () => t.getDb().prepare('UPDATE container_settings SET restartUnhealthy = 0 WHERE hash = ?').run(md5('web')), 'restarting it when unhealthy has been turned off'],
        ['the task', () => t.getDb().prepare("UPDATE settings SET value = '1' WHERE name = 'taskHealthDisabled'").run(), 'the task has been turned off'],
    ])('reports but does not restart one when %s was turned off', async (_, turnOff, reason) => {
        add('web');
        try {
            expect(await meanwhile(job, turnOff)).toEqual({ notifications: [alert('web', 0)] });
            expect(restarts()).toEqual([]);
            expect(logged()).toContain(`web: not restarted, ${reason}`);
        } finally {
            t.getDb().prepare("UPDATE settings SET value = '0' WHERE name = 'taskHealthDisabled'").run();
        }
    });

    it('does not start a dependent that was stopped', async () => {
        const web = add('web');
        add('dep', { status: 'healthy', network: `container:${web.Id}` });
        await meanwhile(job, () => { host.find('dep').State.Running = false; });
        expect(restarts()).toEqual(['web']);
        expect(logged()).toContain('dep was stopped meanwhile');
    });
});

it('logs an alert that is not sent', async () => {
    add('web', { row: { disableNotifications: 1 } });
    await job();
    expect(logged()).toContain('web: no notification, they are off for it');
});

describe('entries', () => {
    it.each([
        ['healthy', () => setHealth('web', 'healthy')],
        ['starting', () => setHealth('web', 'starting')],
        ['without a healthcheck', () => setHealth('web', null)],
        ['not running', () => { host.find('web').State.Running = false; }],
        ['gone', () => { host.containers.shift(); }],
    ])('are dropped once the container is %s', async (_, change) => {
        add('web');
        add('db', { status: 'healthy' });
        await job();
        expect(Object.keys(stored())).toEqual([md5('web')]);
        change();
        t.calls.length = 0;
        expect(await job()).toEqual({ notifications: [] });
        expect(restarts()).toEqual([]);
        expect(stored()).toEqual({});
    });
});

describe('failures', () => {
    const before = () => {
        add('web');
        add('db');
        t.fileStore.writeJsonFile('health', { [md5('web')]: { name: 'web' } });
        return fs.readFileSync(healthFile());
    };

    it.each(['ps', 'inspect', 'stats'])('leaves the file untouched when docker %s fails', async (command) => {
        const contents = before();
        host.fail = (args) => (args[0] === command ? 'Cannot connect to the Docker daemon' : null);
        await expect(job()).rejects.toThrow('Cannot connect');
        expect(fs.readFileSync(healthFile())).toEqual(contents);
        expect(restarts()).toEqual([]);
    });

    it('leaves the file untouched when no container is listed, as upstream', async () => {
        const contents = before();
        host.containers.length = 0;
        expect(await job()).toEqual({ notifications: [] });
        expect(fs.readFileSync(healthFile())).toEqual(contents);
    });

    it('reports a failed restart as not restarted, and carries on', async () => {
        add('web');
        add('db');
        host.fail = (args) => (args.at(-1) === 'web' && ['restart', 'start'].includes(args[1]) ? 'no such network' : null);
        const { notifications } = await job();
        expect(notifications).toEqual([alert('web', 0), alert('db', restartedAt)]);
        expect(stored()[md5('web')].restart).toBe(0);
        expect(logged()).toContain('restart of web failed: no such network');
    });

    it('logs a dependent that failed, the parent still counting as restarted', async () => {
        const vpn = add('vpn');
        add('app', { status: null, network: `container:${vpn.Id}` });
        host.fail = (args) => (args.at(-1) === 'app' && ['restart', 'start'].includes(args[1]) ? 'port is taken' : null);
        expect(await job()).toEqual({ notifications: [alert('vpn', restartedAt)] });
        expect(logged()).toContain('restart of app failed: port is taken');
    });

    it('still reports, and carries on, when the check before a restart fails', async () => {
        add('web');
        const spy = vi.spyOn(update, 'stopBlocker').mockRejectedValueOnce(new Error('daemon went away'));
        try {
            expect(await job()).toEqual({ notifications: [alert('web', 0)] });
        } finally {
            spy.mockRestore();
        }
        expect(restarts()).toEqual([]);
        expect(logged()).toContain('web: not restarted, daemon went away');
    });
});
