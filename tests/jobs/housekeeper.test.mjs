import { createRequire } from 'module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadApp } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { run } = require('../../jobs/housekeeper.js');
const { JOBS, SCHEDULES } = require('../../utils/schedule.js');
const { trimLogs, appendLog } = require('../../utils/logger.js');
const { getContainerRow, getContainerRows } = require('../../utils/settings.js');
const { getUsageMetrics } = require('../../utils/containerStats.js');

const DAY = 86_400_000;
const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const midnight = new Date(2026, 0, 15, 0, 0);
const noon = new Date(2026, 0, 15, 12, 0);

const log = vi.fn();
const job = ({ now = noon, ...settings } = {}) => run({ now, settings, log });
const logged = () => log.mock.calls.map(([message]) => message).join('\n');

const remove = (name) => fs.rmSync(path.join(t.dir, name), { recursive: true, force: true });

beforeEach(() => {
    t.reset();
    log.mockClear();
    t.getDb().exec('DELETE FROM container_settings; DELETE FROM container_groups; DELETE FROM settings WHERE name = \'usageMetricsRetention\'');
    for (const name of ['state.json', 'metrics.json', 'logs', 'backups']) remove(name);
});

it('is registered with the scheduler by index.js', () => {
    expect(JOBS.find((j) => j.name === 'housekeeper')).toMatchObject({ ...SCHEDULES.housekeeper, run });
});

describe('container row cleanup', () => {
    const addRow = (name, daysAgo, now = midnight) => t.getDb()
        .prepare('INSERT INTO container_settings (hash, lastUpdateCronTime) VALUES (?, ?)')
        .run(md5(name), daysAgo === null ? 0 : Math.floor((now.getTime() - daysAgo * DAY) / 1000)).lastInsertRowid;
    const present = (...names) => t.fileStore.writeJsonFile('state', names.map((Names) => ({ Names })));
    const running = (...names) => t.docker((args) => (args[0] === 'ps' ? { stdout: names.map((name) => `${name}\n`).join('') } : {}));
    beforeEach(() => running('web'));
    const links = () => t.getDb().prepare('SELECT container_id FROM container_group_link').all().map((l) => l.container_id);
    const link = (containerId) => {
        const group = t.getDb().prepare("INSERT INTO container_groups (hash, name) VALUES (hex(randomblob(16)), 'g')").run().lastInsertRowid;
        t.getDb().prepare('INSERT INTO container_group_link (group_id, container_id) VALUES (?, ?)').run(group, containerId);
    };

    it('removes a row unseen for 15 days and its group links at midnight', async () => {
        present('web');
        link(addRow('gone', 15));
        const kept = addRow('web', 15);
        link(kept);
        await job({ now: midnight });
        expect(getContainerRow('gone')).toBeUndefined();
        expect(getContainerRow('web')).toBeDefined();
        expect(links()).toEqual([kept]);
        expect(logged()).toContain(md5('gone'));
    });

    // The stored list can be from before it came back
    it.each(['gone', 'gone,other/alias', 'gone-dwa-old'])('keeps the row of a container that Docker lists as %s', async (listed) => {
        present('web');
        running('web', listed);
        addRow('gone', 15);
        await job({ now: midnight });
        expect(getContainerRow('gone')).toBeDefined();
    });

    // The state leaves out what has this suffix, so its row is never marked as seen
    it('keeps the row of a container whose own name ends like that of one set aside', async () => {
        present('web');
        running('web', 'gone-dwa-old');
        addRow('gone-dwa-old', 15);
        await job({ now: midnight });
        expect(getContainerRow('gone-dwa-old')).toBeDefined();
    });

    it.each([['cannot say', { code: 1, stdout: 'web\n', stderr: 'Cannot connect' }], ['lists none', { stdout: '' }]])('removes nothing when Docker %s', async (_, answer) => {
        present('web');
        t.docker(() => answer);
        addRow('gone', 15);
        await job({ now: midnight });
        expect(getContainerRow('gone')).toBeDefined();
    });

    it('removes up to 00:05', async () => {
        present('web');
        addRow('gone', 15);
        await job({ now: new Date(2026, 0, 15, 0, 5) });
        expect(getContainerRows()).toEqual([]);
    });

    it.each([
        ['at 00:10', new Date(2026, 0, 15, 0, 10), 15],
        ['at noon', noon, 15],
        ['unseen for 13 days', midnight, 13],
        ['never checked for updates', midnight, null],
    ])('keeps a row %s', async (_, now, daysAgo) => {
        present('web');
        addRow('gone', daysAgo, now);
        await job({ now });
        expect(getContainerRow('gone')).toBeDefined();
    });

    it.each([
        ['missing', undefined],
        ['empty', []],
        ['not a list', { Names: 'web' }],
        ['without names', [{}]],
    ])('removes nothing when the state file is %s', async (_, state) => {
        if (state) t.fileStore.writeJsonFile('state', state);
        addRow('gone', 15);
        await job({ now: midnight });
        expect(getContainerRow('gone')).toBeDefined();
    });
});

describe('usage metrics', () => {
    const seconds = Math.floor(noon.getTime() / 1000);
    const host = (netIO = '1.5kB / 9kB', size = '2MB') => t.fileStore.writeJsonFile('state', [
        { Names: 'web', State: 'running', Networks: 'bridge', size, stats: { NetIO: netIO } },
        { Names: 'side', State: 'running', Networks: '', size: '1MB', stats: { NetIO: '7MB / 0B' } },
    ]);
    const history = () => t.fileStore.readJsonFile('metrics').history;
    const stored = (disk, netIO) => t.fileStore.writeJsonFile('metrics', { history: { disk, netIO } });
    const entry = (secondsAgo, value) => ({ timestamp: seconds - secondsAgo, value });

    it('appends the totals of the state file in the shape getUsageMetrics reads', async () => {
        host();
        stored([entry(600, 1_000_000)], [entry(600, 500)]);
        await job({ usageMetricsRetention: '1' });
        expect(t.fileStore.readJsonFile('metrics')).toEqual({ history: {
            disk: [entry(600, 1_000_000), entry(0, 3_000_000)],
            // A container on another's network is not counted twice
            netIO: [entry(600, 500), entry(0, 1500)],
        } });
        expect(t.args()).toEqual([]);
        t.getDb().prepare("INSERT INTO settings (name, value) VALUES ('usageMetricsRetention', '1')").run();
        expect(getUsageMetrics().netIO).toBe('+1000 B over last day');
    });

    it('records a network counter of zero, and still drops old entries', async () => {
        host('0B / 0B');
        stored([entry(86_401, 1), entry(600, 2)], [entry(600, 500)]);
        await job({ usageMetricsRetention: '1' });
        expect(history()).toEqual({ disk: [entry(600, 2), entry(0, 3_000_000)], netIO: [entry(0, 0)] });
    });

    it('records once an hour, on the first run of the hour', async () => {
        host();
        await job({ usageMetricsRetention: '1', now: new Date(2026, 0, 15, 12, 10) });
        expect(fs.existsSync(path.join(t.dir, 'metrics.json'))).toBe(false);
        await job({ usageMetricsRetention: '1', now: new Date(2026, 0, 15, 12, 9) });
        expect(history().disk).toHaveLength(1);
    });

    it('starts a history when there is none', async () => {
        host();
        await job({ usageMetricsRetention: '1' });
        expect(history()).toEqual({ disk: [entry(0, 3_000_000)], netIO: [entry(0, 1500)] });
    });

    it.each([['1', 1], ['2', 7], ['3', 30]])('with retention %s drops entries older than %i days', async (retention, days) => {
        host();
        const old = [entry(days * 86_400 + 1, 1), entry(days * 86_400, 2)];
        stored(old, old);
        await job({ usageMetricsRetention: retention });
        expect(history().disk.map((e) => e.value)).toEqual([2, 3_000_000]);
        expect(history().netIO.map((e) => e.value)).toEqual([2, 1500]);
    });

    it('starts the netIO history again when the counter has gone down', async () => {
        host();
        stored([entry(600, 9e9)], [entry(600, 2000)]);
        await job({ usageMetricsRetention: '1' });
        expect(history().netIO).toEqual([entry(0, 1500)]);
        expect(history().disk).toHaveLength(2);
    });

    it.each(['0', '', undefined])('writes nothing with retention %j', async (retention) => {
        host();
        await job({ usageMetricsRetention: retention });
        expect(fs.existsSync(path.join(t.dir, 'metrics.json'))).toBe(false);
    });

    it.each([['sizes', { stats: { NetIO: '1kB / 1kB' } }], ['stats', { size: '2MB' }]])('writes nothing when the state has no %s', async (_, fields) => {
        t.fileStore.writeJsonFile('state', [{ Names: 'web', State: 'running', Networks: 'bridge', ...fields }]);
        await job({ usageMetricsRetention: '1' });
        expect(fs.existsSync(path.join(t.dir, 'metrics.json'))).toBe(false);
    });
});

const logFile = (name) => path.join(t.dir, 'logs', `${name}.log`);
const stamp = (daysAgo, text) => `[${new Date(Date.now() - daysAgo * DAY).toISOString()}] ${text}\n`;
const writeLog = (name, ...entries) => {
    fs.mkdirSync(path.dirname(logFile(name)), { recursive: true });
    fs.writeFileSync(logFile(name), entries.join(''));
};
const readLogFile = (name) => fs.readFileSync(logFile(name), 'utf8');

describe('trimLogs', () => {
    it('removes old lines with their continuation lines and keeps the rest', () => {
        const fresh = stamp(0.5, 'fresh') + '  its trace\n';
        writeLog('crons/state', 'headless line\n', stamp(3, 'old'), '  old trace\n', 'more\n', fresh);
        expect(trimLogs('crons', 2)).toBe(3);
        expect(readLogFile('crons/state')).toBe(`headless line\n${fresh}`);
        appendLog('crons/state', 'next');
        expect(readLogFile('crons/state')).toContain('] next\n');
    });

    it('covers top-level logs prefixed with the group and nothing else', () => {
        writeLog('ui', stamp(3, 'old'), stamp(0, 'new'));
        writeLog('ui-errors', stamp(3, 'old'), stamp(0, 'new'));
        writeLog('api/request', stamp(3, 'old'), stamp(0, 'new'));
        expect(trimLogs('ui', 1)).toBe(2);
        expect(readLogFile('api/request')).toContain('old');
    });

    it('removes a file with no lines left', () => {
        writeLog('crons/state', stamp(3, 'old'));
        expect(trimLogs('crons', 1)).toBe(1);
        expect(fs.existsSync(logFile('crons/state'))).toBe(false);
    });

    it.each([0, -5, Number.NaN])('keeps at least a day when asked for %s', (age) => {
        writeLog('crons/state', stamp(0.9, 'today'));
        expect(trimLogs('crons', age)).toBe(0);
    });

    it('carries on past a file it cannot read', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        fs.mkdirSync(logFile('crons/a'), { recursive: true });
        writeLog('crons/b', stamp(3, 'old'), stamp(0, 'new'));
        expect(trimLogs('crons', 1)).toBe(1);
        expect(readLogFile('crons/b')).not.toContain('old');
        expect(error).toHaveBeenCalledWith(expect.stringContaining('a.log'));
        error.mockRestore();
    });

    it('does nothing without logs', () => {
        expect(trimLogs('crons', 1)).toBe(0);
    });
});

describe('log trimming by the job', () => {
    it.each([
        ['crons', 'cronLogLength'],
        ['notifications', 'notificationLogLength'],
        ['ui', 'uiLogLength'],
        ['api', 'apiLogLength'],
    ])('trims %s by %s, at any time of day', async (group, setting) => {
        writeLog(`${group}/a`, stamp(6, 'older'), stamp(4, 'newer'));
        await job({ [setting]: '5' });
        expect(readLogFile(`${group}/a`)).toContain('newer');
        expect(readLogFile(`${group}/a`)).not.toContain('older');
        expect(logged()).toContain(`trimmed 1 lines from the ${group} logs`);
    });

    it('keeps one day when the setting is absent', async () => {
        writeLog('crons/a', stamp(2, 'older'), stamp(0.5, 'newer'));
        await job();
        expect(readLogFile('crons/a')).not.toContain('older');
        expect(readLogFile('crons/a')).toContain('newer');
    });
});

describe('backup retention', () => {
    const backups = (...names) => {
        for (const name of names) {
            fs.mkdirSync(path.join(t.dir, 'backups', name), { recursive: true });
            fs.writeFileSync(path.join(t.dir, 'backups', name, 'dockwatch.db'), 'x');
        }
    };
    const left = () => fs.readdirSync(path.join(t.dir, 'backups'), { recursive: true })
        .filter((name) => name.split(path.sep).length === 2).sort();
    const nine = [
        '20260101/030000_auto', '20260102/030000_auto', '20260103/030000_auto', '20260103/120000_manual',
        '20260104/030000_auto', '20260105/030000_auto', '20260106/030000_auto', '20260107/030000_auto',
        '20260108/030000_auto',
    ];

    it('keeps the newest backupKeep runs and removes empty date directories', async () => {
        backups(...nine);
        await job({ backupKeep: '7' });
        expect(left()).toEqual(nine.slice(2));
        expect(fs.readdirSync(path.join(t.dir, 'backups')).sort()[0]).toBe('20260103');
        expect(logged()).toContain('20260101/030000_auto');
    });

    it.each(['', '0', 'all', undefined])('keeps 7 when backupKeep is %j', async (backupKeep) => {
        backups(...nine);
        await job({ backupKeep });
        expect(left()).toEqual(nine.slice(2));
    });

    it('knows the order of more than nine from the same second', async () => {
        const same = ['20260101/030000_manual', ...Array.from({ length: 11 }, (_, i) => `20260101/030000_manual-${i + 2}`)];
        backups(...same, '20251231/235959_manual-99');
        await job({ backupKeep: '3' });
        expect(left()).toEqual(same.slice(-3).sort());
    });

    it('leaves what is not a backup run alone', async () => {
        backups('20260101/030000_auto', '20260102/030000_auto', 'mine/030000_auto', '20260101/notes');
        await job({ backupKeep: '1' });
        expect(left()).toEqual(['20260101/notes', '20260102/030000_auto', 'mine/030000_auto']);
    });
});

it('carries on with the other steps when one fails', async () => {
    fs.writeFileSync(path.join(t.dir, 'backups'), 'not a directory');
    writeLog('crons/a', stamp(2, 'older'));
    t.fileStore.writeJsonFile('state', [null]);
    await job({ usageMetricsRetention: '1', now: midnight });
    expect(fs.existsSync(logFile('crons/a'))).toBe(false);
    expect(logged()).toMatch(/backup retention failed: /);
});
