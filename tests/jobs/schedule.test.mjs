import { createRequire } from 'module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadApp } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { isDue, tick, runJob, start, JOBS, SCHEDULES } = require('../../utils/schedule.js');
const { getSettings, getContainerRows, getContainerRow } = require('../../utils/settings.js');

const at = (hour, minute, second = 0) => new Date(2026, 0, 5, hour, minute, second);
const setSetting = (key, value) => t.getDb().prepare('INSERT OR REPLACE INTO settings (name, value) VALUES (?, ?)').run(key, value);
const job = (name, extra = {}) => ({ name, due: () => true, disabledKey: null, run: vi.fn(async () => {}), ...extra });
const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
};
const flush = () => new Promise((r) => setImmediate(r));
const logOf = (name) => fs.readFileSync(path.join(t.dir, 'logs', 'crons', `${name}.log`), 'utf8');

let quiet;
beforeEach(() => { quiet = vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => {
    JOBS.length = 0;
    quiet.mockRestore();
    vi.useRealTimers();
});

describe('isDue', () => {
    it('matches the minute of a 5-field expression, whatever the second', () => {
        expect(isDue('3 2 * * *', at(2, 3))).toBe(true);
        expect(isDue('3 2 * * *', at(2, 3, 41))).toBe(true);
        expect(isDue('3 2 * * *', at(2, 5))).toBe(false);
    });

    it('does not change the date it is given', () => {
        const now = at(2, 3, 41);
        isDue('3 2 * * *', now);
        expect(now.getSeconds()).toBe(41);
    });

    // 1 January 2023 was a Sunday, so every nickname matches its midnight
    it.each(['@yearly', '@annually', '@monthly', '@weekly', '@daily', '@midnight', '@hourly', ' @DAILY '])('accepts %j', (expression) => {
        expect(isDue(expression, new Date(2023, 0, 1, 0, 0, 30))).toBe(true);
        expect(isDue(expression, new Date(2023, 0, 1, 0, 1))).toBe(false);
    });

    it.each(['nope', '', '99 * * * *', '* * * * * *', '2026-01-05T02:03:00', '@reboot', '@daily *', '@often'])('throws on %j', (expression) => {
        expect(() => isDue(expression, at(2, 3))).toThrow(Error);
    });
});

describe('SCHEDULES', () => {
    const due = (name, now, settings = {}) => SCHEDULES[name].due(now, settings);

    it('names the eight jobs and their disabled settings', () => {
        expect(Object.fromEntries(Object.entries(SCHEDULES).map(([name, s]) => [name, s.disabledKey]))).toEqual({
            state: 'taskStateDisabled',
            stats: 'taskStatsDisabled',
            commands: 'taskCommandsDisabled',
            pulls: 'taskPullsDisabled',
            health: 'taskHealthDisabled',
            housekeeper: 'taskHousekeepingDisabled',
            prune: 'taskPruneDisabled',
            backup: null,
        });
    });

    it.each(['stats', 'commands', 'pulls'])('%s is due every minute', (name) => {
        expect(due(name, at(2, 7))).toBe(true);
    });

    it('state is due every stateCronTime minutes, 5 when unusable', () => {
        expect(due('state', at(2, 4), { stateCronTime: '2' })).toBe(true);
        expect(due('state', at(2, 5), { stateCronTime: '2' })).toBe(false);
        for (const stateCronTime of [undefined, '', '0', '-1', '1.5', 'x']) {
            expect(due('state', at(2, 10), { stateCronTime })).toBe(true);
            expect(due('state', at(2, 11), { stateCronTime })).toBe(false);
        }
    });

    it('health is due every 15 minutes and housekeeper every 10', () => {
        expect(due('health', at(2, 45))).toBe(true);
        expect(due('health', at(2, 40))).toBe(false);
        expect(due('housekeeper', at(2, 40))).toBe(true);
        expect(due('housekeeper', at(2, 45))).toBe(false);
    });

    it('prune is due on the hour of autoPruneHour, 12 when blank', () => {
        expect(due('prune', at(4, 0), { autoPruneHour: '4' })).toBe(true);
        expect(due('prune', at(4, 1), { autoPruneHour: '4' })).toBe(false);
        expect(due('prune', at(5, 0), { autoPruneHour: '4' })).toBe(false);
        expect(due('prune', at(0, 0), { autoPruneHour: '0' })).toBe(true);
        expect(due('prune', at(12, 0), { autoPruneHour: '' })).toBe(true);
        expect(due('prune', at(0, 0), { autoPruneHour: '' })).toBe(false);
    });

    it('backup is due at backupTime, 03:00 when blank', () => {
        expect(due('backup', at(4, 10), { backupTime: '04:10' })).toBe(true);
        expect(due('backup', at(4, 11), { backupTime: '04:10' })).toBe(false);
        expect(due('backup', at(3, 0), { backupTime: '' })).toBe(true);
    });

    // As upstream's normalizeBackupTime()
    it.each([
        ['3:00', 3, 0],
        ['04:05', 4, 10],
        ['04:04:59', 4, 0],
        ['4:55', 5, 0],
        ['23:55', 0, 0],
        ['99:99', 0, 0],
        ['nope', 3, 0],
    ])('backup at a stored %j is due at %i:%i', (backupTime, hour, minute) => {
        expect(due('backup', at(hour, minute), { backupTime })).toBe(true);
    });
});

describe('tick', () => {
    it('starts only due jobs, with the time, settings and a log', async () => {
        setSetting('serverName', 'box');
        const due = job('a');
        const idle = job('b', { due: () => false });
        const now = at(2, 3);
        expect(await tick(now, [due, idle])).toEqual(['a']);
        expect(idle.run).not.toHaveBeenCalled();
        const [ctx] = due.run.mock.calls[0];
        expect(ctx.now).toBe(now);
        expect(ctx.settings.serverName).toBe('box');
        ctx.log('did a thing');
        expect(logOf('a')).toContain('did a thing');
        expect(quiet).toHaveBeenCalledWith(expect.stringContaining('did a thing'));
    });

    it('passes the settings to due', async () => {
        setSetting('stateCronTime', '3');
        const state = job('state', { ...SCHEDULES.state });
        expect(await tick(at(2, 9), [state])).toEqual(['state']);
        expect(await tick(at(2, 10), [state])).toEqual([]);
    });

    it('uses JOBS by default', async () => {
        JOBS.push(job('a'));
        expect(await tick(at(2, 3))).toEqual(['a']);
    });

    it('does not replay a skipped minute', async () => {
        const due = job('a', { due: (now) => isDue('3 2 * * *', now) });
        expect(await tick(at(2, 2), [due])).toEqual([]);
        expect(await tick(at(2, 4), [due])).toEqual([]);
        expect(due.run).not.toHaveBeenCalled();
    });

    it('logs a due job it skips because the last run is still active', async () => {
        const gate = deferred();
        JOBS.push(job('busy', { run: () => gate.promise, due: (now) => now.getMinutes() < 5 }));
        await tick(at(2, 3));
        await tick(at(2, 7));
        expect(quiet).not.toHaveBeenCalledWith(expect.stringContaining('still active'));
        await tick(at(2, 4));
        expect(logOf('busy')).toContain('skipped: the previous run is still active');
        gate.resolve();
        await flush();
    });

    it('neither waits for a job nor starts it again while it runs', async () => {
        const gate = deferred();
        const slow = job('slow', { run: vi.fn(() => gate.promise) });
        JOBS.push(slow);
        expect(await tick(at(2, 3))).toEqual(['slow']);
        expect(await tick(at(2, 4))).toEqual([]);
        expect(await runJob('slow')).toBe('running');
        expect(slow.run).toHaveBeenCalledTimes(1);
        gate.resolve();
        await flush();
        expect(await runJob('slow')).toBe('ran');
    });

    it('leaves disabled jobs out', async () => {
        setSetting('taskPruneDisabled', '1');
        const prune = job('prune', { disabledKey: 'taskPruneDisabled' });
        expect(await tick(at(2, 3), [prune])).toEqual([]);
        expect(prune.run).not.toHaveBeenCalled();
        setSetting('taskPruneDisabled', '0');
    });

    it('carries on past a job or a due check that throws', async () => {
        const badDue = job('badDue', { due: () => { throw new Error('bad schedule'); } });
        const badRun = job('badRun', { run: () => { throw new Error('boom'); } });
        const good = job('good');
        expect(await tick(at(2, 3), [badDue, badRun, good])).toEqual(['badRun', 'good']);
        await flush();
        expect(good.run).toHaveBeenCalled();
        expect(logOf('badDue')).toContain('bad schedule');
        expect(logOf('badRun')).toContain('boom');
    });
});

describe('runJob', () => {
    it.each([undefined, { notifications: [] }])('accepts a job resolving %j', async (result) => {
        JOBS.push(job('a', { run: async () => result }));
        expect(await runJob('a')).toBe('ran');
    });

    it('ignores the schedule but not the disabled setting', async () => {
        const prune = job('prune', { due: () => false, disabledKey: 'taskPruneDisabled' });
        JOBS.push(prune);
        setSetting('taskPruneDisabled', '1');
        expect(await runJob('prune')).toBe('disabled');
        expect(prune.run).not.toHaveBeenCalled();
        for (const value of ['', '0', 'false']) {
            setSetting('taskPruneDisabled', value);
            expect(await runJob('prune')).toBe('ran');
        }
    });

    it('returns failed, logs it and can run the job again', async () => {
        const run = vi.fn().mockRejectedValueOnce(new Error('kaput')).mockResolvedValue();
        JOBS.push(job('a', { run }));
        expect(await runJob('a')).toBe('failed');
        expect(logOf('a')).toContain('kaput');
        expect(await runJob('a')).toBe('ran');
    });

    it.each([undefined, null, 'plain text'])('returns failed when a job rejects with %j', async (reason) => {
        JOBS.push(job('a', { run: () => Promise.reject(reason) }));
        expect(await runJob('a')).toBe('failed');
        expect(logOf('a')).toContain(`failed: ${reason}`);
    });

    it('carries on when a due check throws something that is not an Error', async () => {
        const bad = job('bad', { due: () => { throw null; } });
        expect(await tick(at(2, 3), [bad, job('good')])).toEqual(['good']);
        expect(logOf('bad')).toContain('not scheduled: null');
    });

    it('uses the context it is given', async () => {
        const a = job('a');
        JOBS.push(a);
        const ctx = { now: at(1, 1), settings: { x: '1' }, log: () => {} };
        await runJob('a', ctx);
        expect(a.run).toHaveBeenCalledWith(ctx);
    });

    it('rejects an unknown job', async () => {
        await expect(runJob('nope')).rejects.toThrow('nope');
    });
});

describe('start', () => {
    const run = () => {
        const seen = [];
        JOBS.push(job('a', { run: async ({ now }) => { seen.push([now.getMinutes(), now.getSeconds()]); } }));
        return seen;
    };

    it('ticks on each minute boundary until stopped', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        vi.setSystemTime(at(2, 3, 20));
        const seen = run();
        const stop = start();
        await vi.advanceTimersByTimeAsync(39_999);
        expect(seen).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(seen).toEqual([[4, 0], [5, 0]]);
        stop();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(seen).toHaveLength(2);
    });

    it('runs a minute once when its timer fires a shade early', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        vi.setSystemTime(at(2, 3, 20));
        const seen = run();
        const stop = start();
        vi.setSystemTime(new Date(at(2, 3, 20).getTime() - 500));
        await vi.advanceTimersByTimeAsync(40_000);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(seen).toEqual([[4, 0]]);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(seen).toEqual([[4, 0], [5, 0]]);
        stop();
    });

    it('runs one tick, not the missed ones, after a stall', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        vi.setSystemTime(at(2, 3, 20));
        const seen = run();
        const stop = start();
        vi.setSystemTime(at(2, 10, 5));
        await vi.advanceTimersByTimeAsync(40_000);
        expect(seen).toEqual([[10, 45]]);
        stop();
    });

    it('waits again when the clock is set back', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        vi.setSystemTime(at(2, 3, 20));
        const seen = run();
        const stop = start();
        vi.setSystemTime(at(1, 0, 20));
        await vi.advanceTimersByTimeAsync(40_000);
        expect(seen).toEqual([]);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(seen).toEqual([[2, 0]]);
        stop();
    });
});

describe('index.js', () => {
    const index = fileURLToPath(new URL('../../index.js', import.meta.url));

    it('exits with an error when its port is taken', async () => {
        const holder = net.createServer();
        await new Promise((resolve) => holder.listen(0, resolve));
        const env = { ...process.env, PORT: String(holder.address().port) };
        const { error, stderr } = await new Promise((resolve) => {
            execFile(process.execPath, [index], { env, timeout: 4000 }, (error, stdout, stderr) => resolve({ error, stderr }));
        });
        holder.close();
        // Not killed by the timeout: the process ended by itself
        expect(error).toMatchObject({ code: 1, killed: false });
        expect(stderr).toContain('EADDRINUSE');
    });
});

describe('settings', () => {
    const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

    it('reads the settings as strings by key', () => {
        setSetting('serverName', 'box');
        setSetting('empty', '');
        expect(getSettings()).toMatchObject({ serverName: 'box', stateCronTime: expect.any(String), empty: '' });
    });

    it('reads container rows, one by name', () => {
        t.getDb().prepare('INSERT INTO container_settings (hash, updates) VALUES (?, ?)').run(md5('web'), 2);
        expect(getContainerRows()).toHaveLength(1);
        expect(getContainerRow('web')).toMatchObject({ hash: md5('web'), updates: 2 });
        expect(getContainerRow('other')).toBeUndefined();
    });
});
