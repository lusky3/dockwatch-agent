// tests/contract/known.txt says what this agent has of upstream. Check that it is true.
import { createRequire } from 'module';
import fs from 'node:fs';
import { loadApp } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { JOBS } = require('../../utils/schedule.js');

const supported = fs.readFileSync(new URL('../contract/known.txt', import.meta.url), 'utf8')
    .split('\n').filter((line) => line.startsWith('supported ')).map((line) => line.slice('supported '.length));

describe('known.txt', () => {
    it.each(supported.filter((name) => !name.startsWith('crons/')))('%s is a route here', async (name) => {
        const [method, route] = name.split(' ');
        const answers = [];
        if (method !== 'POST') answers.push(await t.get(`/api/${route}`));
        if (method !== 'GET') answers.push(await t.post(`/api/${route}`, {}));
        // 405 is what an unknown route gets
        expect(answers.map((answer) => answer.status).some((status) => status !== 405)).toBe(true);
    });

    it('lists the jobs that run here', () => {
        const names = supported.filter((name) => name.startsWith('crons/')).map((name) => name.slice('crons/'.length));
        // The scheduler itself is upstream's dispatcher
        expect(names.sort()).toEqual([...JOBS.map((job) => job.name), 'dispatcher'].sort());
    });
});
