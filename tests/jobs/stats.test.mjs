import { createRequire } from 'module';
import fs from 'node:fs';
import path from 'node:path';
import { loadApp, lines } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { run } = require('../../jobs/stats.js');
const { JOBS, SCHEDULES } = require('../../utils/schedule.js');

const log = vi.fn();
const job = () => run({ now: new Date(), settings: {}, log });
const file = () => path.join(t.dir, 'stats.json');
const rows = [{ Name: 'web', CPUPerc: '2.50%' }, { Name: 'db', CPUPerc: '0.00%' }];

beforeEach(() => t.reset());

it('is registered with the scheduler by index.js', () => {
    expect(JOBS.find((j) => j.name === 'stats')).toMatchObject({ ...SCHEDULES.stats, run });
});

it('writes docker stats as an array, as upstream', async () => {
    t.docker(() => ({ stdout: lines(...rows) }));
    expect(await job()).toBeUndefined();
    expect(t.fileStore.readJsonFile('stats')).toEqual(rows);
    expect(t.args()).toEqual([['stats', '--all', '--no-trunc', '--no-stream', '--format', '{{json .}}']]);
    expect(log).toHaveBeenCalled();
});

it('rejects and keeps the file when docker fails, even with some rows', async () => {
    t.fileStore.writeJsonFile('stats', rows);
    const before = fs.readFileSync(file());
    t.docker(() => ({ code: 1, stdout: lines(rows[0]), stderr: 'Cannot connect to the Docker daemon' }));
    await expect(job()).rejects.toThrow('Cannot connect');
    expect(fs.readFileSync(file())).toEqual(before);
});
