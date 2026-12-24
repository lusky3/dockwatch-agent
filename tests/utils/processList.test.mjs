import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import { loadApp, lines } from '../helpers/app.mjs';
import { world } from '../helpers/world.mjs';

const t = loadApp();
const { getExpandedProcessList, clearCache } = createRequire(import.meta.url)('../../utils/processList.js');

beforeEach(() => { t.reset(); clearCache(); t.docker(world()); });

describe('getExpandedProcessList', () => {
    it('adds inspect, stats and size to each ps row', async () => {
        const [web, db] = await getExpandedProcessList();
        expect(web).toMatchObject({ Names: 'web', inspect: [{ Name: '/web' }], stats: { CPUPerc: '2.50%' }, size: '432MB' });
        expect(db).toMatchObject({ Names: 'db', inspect: [{ Name: '/db' }] });
        expect(db).not.toHaveProperty('stats');
    });

    it('shares one call and keeps the result for 10 seconds', async () => {
        await Promise.all([getExpandedProcessList(), getExpandedProcessList()]);
        await getExpandedProcessList();
        expect(t.args().filter((a) => a[0] === 'ps')).toHaveLength(1);
        clearCache();
        await getExpandedProcessList();
        expect(t.args().filter((a) => a[0] === 'ps')).toHaveLength(2);
    });

    it('rejects when docker is unavailable and does not cache that', async () => {
        t.docker(() => ({ code: 1, stderr: 'Cannot connect to the Docker daemon' }));
        await expect(getExpandedProcessList()).rejects.toThrow('Cannot connect');
        t.docker(world());
        await expect(getExpandedProcessList()).resolves.toHaveLength(2);
    });

    /** The fake host, but `command` prints its rows and then fails. */
    const partial = (command) => (args) => (args[0] === command
        ? { ...world()(args), code: 1, stderr: 'error during connect: EOF' }
        : world()(args));

    it.each(['inspect', 'stats', 'images'])('accepts a partly failed %s unless strict', async (command) => {
        t.docker(partial(command));
        await expect(getExpandedProcessList({ strict: true })).rejects.toThrow('error during connect');
        await expect(getExpandedProcessList()).resolves.toHaveLength(2);
    });

    it('does not answer a strict call from the cache', async () => {
        t.docker(partial('stats'));
        await getExpandedProcessList();
        await expect(getExpandedProcessList({ strict: true })).rejects.toThrow('error during connect');
        // The lenient result is still cached
        await getExpandedProcessList();
        expect(t.args().filter((a) => a[0] === 'ps')).toHaveLength(2);
    });

    it('runs no inspect when there are no containers', async () => {
        t.docker(() => ({ stdout: lines() }));
        await expect(getExpandedProcessList()).resolves.toEqual([]);
        expect(t.args().map((a) => a[0])).not.toContain('inspect');
    });
});
