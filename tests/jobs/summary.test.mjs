import { createRequire } from 'module';
import crypto from 'node:crypto';
import { loadApp } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { activitySummary, logSummary } = require('../../utils/summary.js');

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const row = (name, fields) => {
    const columns = Object.keys(fields);
    t.getDb().prepare(`INSERT INTO container_settings (hash, ${columns.join(', ')}) VALUES (?, ${columns.map(() => '?').join(', ')})`)
        .run(md5(name), ...Object.values(fields));
};
const setting = (key, value) => t.getDb().prepare('INSERT OR REPLACE INTO settings (name, value) VALUES (?, ?)').run(key, value);

beforeEach(() => {
    t.reset();
    t.getDb().prepare('DELETE FROM container_settings').run();
    for (const key of ['autoPruneImages', 'autoPruneVolumes', 'autoPruneNetworks']) setting(key, '');
    for (const key of ['taskPullsDisabled', 'taskPruneDisabled']) setting(key, '0');
    setting('updates', '2');
    t.fileStore.writeJsonFile('state', []);
    t.fileStore.writeJsonFile('commands', {});
});

describe('activitySummary', () => {
    it('names the containers that will be updated or restarted', () => {
        t.fileStore.writeJsonFile('state', [{ Names: 'web' }, { Names: 'db' }, { Names: 'idle' }]);
        row('web', { updates: 1, autoRestart: 1 });
        row('db', { updates: 2, restartUnhealthy: 1 });
        row('idle', { updates: 3 });
        expect(activitySummary()).toEqual(expect.arrayContaining([
            'Set to update automatically: web',
            'Set to restart on a schedule: web',
            'Set to restart when unhealthy: db',
        ]));
    });

    it('says what is pruned and which tasks are off', () => {
        setting('autoPruneImages', '1');
        setting('autoPruneVolumes', 'true');
        setting('taskPullsDisabled', '1');
        expect(activitySummary()).toEqual(expect.arrayContaining(['Pruned: images, unnamed volumes', 'Tasks turned off: pulls']));
    });

    it.each(['0', 'false'])('reads %j as off', (off) => {
        t.fileStore.writeJsonFile('state', [{ Names: 'web' }]);
        row('web', { autoRestart: off });
        setting('taskPullsDisabled', off);
        expect(activitySummary()).toEqual(expect.arrayContaining(['Set to restart on a schedule: none', 'Tasks turned off: none']));
    });

    it('says so when nothing will act', () => {
        expect(activitySummary()).toEqual([
            'Set to update automatically: none', 'Set to restart on a schedule: none', 'Set to restart when unhealthy: none',
            'Scheduled commands: none', 'Pruned: none', 'Tasks turned off: none', `Schedules use the time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
        ]);
    });

    it('lists the scheduled commands of this node, without their parameters', () => {
        t.fileStore.writeJsonFile('commands', {
            a: { command: 'docker/container/stop', container: 'web', parameters: '', servers: 1, cron: '0 3 * * *' },
            b: { command: 'docker-exec', container: 'db', parameters: 'echo hunter2', servers: '1', cron: '5 4 * * *' },
            c: { command: 'docker/networks', container: '', parameters: 'prune -f', servers: 1, cron: '0 5 * * 0' },
            d: { command: 'docker/container/stop', container: 'elsewhere', servers: 2, cron: '0 3 * * *' },
            e: { command: 'docker/container/stop', container: 'unscheduled', servers: 1, cron: '' },
            f: null,
        });
        expect(activitySummary()).toContain('Scheduled commands: docker/container/stop web (0 3 * * *), docker/container/shell db (5 4 * * *), docker/networks (0 5 * * 0)');
        expect(t.fileStore.readJsonFile('commands').b.command).toBe('docker-exec');
    });

    it.each(['text', [], null])('survives a commands file of %j', (contents) => {
        t.fileStore.writeJsonFile('commands', contents);
        expect(activitySummary()).toContain('Scheduled commands: none');
    });

    it('counts rows of containers it has no name for', () => {
        row('web', { updates: 1 });
        row('gone', { updates: 1 });
        expect(activitySummary(['web'])).toContain('Set to update automatically: web, and 1 not here now');
        expect(activitySummary([])).toContain('Set to update automatically: 2 not here now');
    });

    it('warns when new containers will be updated too', () => {
        setting('updates', '1');
        expect(activitySummary()).toContain('New containers will be updated automatically');
    });
});

describe('logSummary', () => {
    const lines = async () => {
        const log = vi.fn();
        await logSummary(log);
        return log.mock.calls.flat();
    };

    it('takes the names from Docker, as the state file may not be there yet', async () => {
        row('web', { updates: 1 });
        t.docker(() => ({ stdout: 'other/alias,web\n' }));
        expect(await lines()).toContain('Set to update automatically: web');
    });

    it('falls back to the state file when Docker is away', async () => {
        row('web', { updates: 1 });
        t.fileStore.writeJsonFile('state', [{ Names: 'web' }]);
        t.docker(() => ({ code: 1, stderr: 'Cannot connect' }));
        expect(await lines()).toContain('Set to update automatically: web');
    });

    it('never rejects', async () => {
        t.fileStore.writeJsonFile('state', { not: 'a list' });
        t.docker(() => ({ code: 1 }));
        await expect(lines()).resolves.toContain('Set to update automatically: none');
        const log = vi.fn(() => { throw new Error('full'); });
        await expect(logSummary(log)).resolves.toBeUndefined();
    });
});
