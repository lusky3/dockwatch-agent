import { createRequire } from 'module';
import fs from 'node:fs';
import path from 'node:path';
import { loadApp } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const Database = require('better-sqlite3');
const { run } = require('../../jobs/backup.js');
const { JOBS, SCHEDULES, runJob } = require('../../utils/schedule.js');

const now = new Date(2026, 0, 15, 3, 0, 7);
const log = vi.fn();
const backup = (type, at = now) => run({ now: at, settings: {}, log }, type);

const root = path.join(t.dir, 'backups');
const day = path.join(root, '20260115');
const runDir = path.join(day, '030007_automatic');
const all = () => (fs.existsSync(root) ? fs.readdirSync(root, { recursive: true }).sort() : []);
const mode = (file) => fs.statSync(file).mode & 0o777;
const payload = (result) => result.notifications[0].payload;

beforeEach(() => {
    log.mockClear();
    vi.restoreAllMocks();
    for (const name of ['backups', 'state.json', 'pull.json', 'health.json']) {
        fs.rmSync(path.join(t.dir, name), { recursive: true, force: true });
    }
});

it('is registered with the scheduler by index.js', () => {
    expect(JOBS.find((j) => j.name === 'backup')).toMatchObject({ ...SCHEDULES.backup, run });
});

it('runs as an automatic backup when the scheduler starts it', async () => {
    expect(await runJob('backup', { now, log })).toBe('ran');
    expect(fs.readdirSync(day)).toEqual(['030007_automatic']);
});

it('writes a database that opens and holds the settings, and the stored files', async () => {
    t.getDb().prepare("INSERT OR REPLACE INTO settings (name, value) VALUES ('serverName', 'box')").run();
    t.fileStore.writeJsonFile('state', [{ Names: 'web' }]);
    t.fileStore.writeJsonFile('pull', { a: 1 });
    await backup();
    t.fileStore.writeJsonFile('dependency', { vpn: {} });
    await backup('manual');
    expect(fs.readdirSync(path.join(day, '030007_manual')).filter((name) => !name.endsWith('.sql')).sort())
        .toEqual(['dependencies.json', 'dockwatch.db', 'pull.json', 'state.json']);
    const copy = new Database(path.join(runDir, 'dockwatch.db'), { readonly: true });
    expect(copy.prepare("SELECT value FROM settings WHERE name = 'serverName'").get().value).toBe('box');
    copy.close();
    expect(JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8'))).toEqual([{ Names: 'web' }]);
});

it('writes the tables as .sql files for the Restore of a full Dockwatch', async () => {
    t.getDb().prepare("UPDATE settings SET value = 'box2' WHERE name = 'serverName'").run();
    // Upstream's column would not take this. It must not cost the backup.
    t.getDb().prepare("INSERT INTO container_settings (hash, updates, frequency) VALUES ('h', 1, '1,2,3,4,5,6,7,8,9,10,11 4 * * *')").run();
    await backup();
    t.getDb().prepare('DELETE FROM container_settings').run();
    const sql = fs.readdirSync(runDir).filter((name) => name.endsWith('.sql'));
    expect(sql).toHaveLength(12);
    expect(fs.readFileSync(path.join(runDir, 'settings.sql'), 'utf8')).toContain("'serverName','box2'");
    expect(fs.readFileSync(path.join(runDir, 'container_settings.sql'), 'utf8')).toContain("'h','2','0 2 * * *'");
    expect(log).toHaveBeenCalledWith(expect.stringContaining('container h'));
});

it('keeps the backup readable by the owner only', async () => {
    fs.mkdirSync(root, { mode: 0o755 });
    t.fileStore.writeJsonFile('state', []);
    fs.chmodSync(path.join(t.dir, 'state.json'), 0o644);
    await backup();
    for (const dir of [root, day, runDir]) expect(mode(dir)).toBe(0o700);
    for (const file of fs.readdirSync(runDir)) expect(mode(path.join(runDir, file))).toBe(0o600);
});

it('reports a success with its type, runtime and size', async () => {
    const result = await backup();
    expect(result.notifications).toEqual([{
        trigger: 'backup',
        payload: {
            event: 'backup',
            type: 'automatic',
            status: 'success',
            runtime: '0s',
            size: expect.stringMatching(/^\d+(\.\d+)? (B|KiB|MiB)$/),
        },
    }]);
    expect(log.mock.calls.join('\n')).toContain('backups/20260115/030007_automatic');
});

it.each([[45_000, '45s'], [125_000, '2m 5s'], [3_725_000, '1h 2m']])('formats %i ms as %s', async (elapsed, runtime) => {
    vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValue(1000 + elapsed);
    expect(payload(await backup()).runtime).toBe(runtime);
});

it('makes one automatic backup a day', async () => {
    await backup();
    expect(await backup('automatic', new Date(2026, 0, 15, 3, 0, 40))).toEqual({ notifications: [] });
    expect(fs.readdirSync(day)).toEqual(['030007_automatic']);
    await backup('automatic', new Date(2026, 0, 16, 3, 0, 7));
    expect(fs.readdirSync(root).sort()).toEqual(['20260115', '20260116']);
});

it('makes a manual backup when the run is asked for', async () => {
    expect(await runJob('backup', { now: new Date(2026, 1, 2, 4, 5, 6), manual: true, log })).toBe('ran');
    expect(fs.readdirSync(path.join(t.dir, 'backups', '20260202'))).toEqual(['040506_manual']);
});

it('makes a manual backup whatever exists, and one does not count as automatic', async () => {
    expect(payload(await backup('manual')).type).toBe('manual');
    await backup('automatic', new Date(2026, 0, 15, 3, 0, 8));
    await backup('manual', new Date(2026, 0, 15, 3, 0, 9));
    expect(fs.readdirSync(day).sort()).toEqual(['030007_manual', '030008_automatic', '030009_manual']);
});

it('keeps both of two manual backups in the same second', async () => {
    expect(payload(await backup('manual')).status).toBe('success');
    expect(payload(await backup('manual')).status).toBe('success');
    expect(fs.readdirSync(day)).toEqual(['030007_manual', '030007_manual-2']);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('030007_manual-2'));
});

it('reports failed when the directory cannot be written', async () => {
    fs.writeFileSync(root, 'not a directory');
    const result = await backup();
    expect(payload(result)).toMatchObject({ event: 'backup', type: 'automatic', status: 'failed', size: '' });
    expect(log.mock.calls.join('\n')).toContain('result=failed');
});

it('leaves no run behind when it fails part way, and tries again', async () => {
    // The database is written before this copy fails
    fs.mkdirSync(path.join(t.dir, 'state.json'));
    expect(payload(await backup()).status).toBe('failed');
    expect(all()).toEqual(['20260115']);

    fs.rmdirSync(path.join(t.dir, 'state.json'));
    expect(payload(await backup()).status).toBe('success');
});

it('builds under a name that the retention and the daily check ignore', async () => {
    const real = t.getDb().backup.bind(t.getDb());
    let during;
    vi.spyOn(t.getDb(), 'backup').mockImplementation((file) => {
        during = path.basename(path.dirname(file));
        return real(file);
    });
    await backup();
    expect(during).not.toMatch(/^\d{6}_/);
    expect(all()).not.toContain(path.join('20260115', during));
});

it('is not given up on because the clock is set forward', async () => {
    const copy = t.getDb().backup.bind(t.getDb());
    vi.spyOn(t.getDb(), 'backup').mockImplementation((file, { progress }) => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
        return copy(file, { progress: () => { progress(); return 100; } });
    });
    expect(payload(await backup())).toMatchObject({ status: 'success' });
});

it('gives up on a database that stays locked, and leaves nothing behind', async () => {
    let time = performance.now();
    vi.spyOn(performance, 'now').mockImplementation(() => time += 60_000);
    vi.spyOn(t.getDb(), 'backup').mockImplementation(async (_, { progress }) => {
        for (let i = 0; i < 100; i += 1) progress({ totalPages: 5, remainingPages: 5 });
    });
    expect(payload(await backup())).toMatchObject({ status: 'failed' });
    expect(log.mock.calls.join('\n')).toContain('took too long');
    expect(fs.readdirSync(day)).toEqual([]);
});
