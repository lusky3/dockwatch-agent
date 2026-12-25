import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadApp } from '../helpers/app.mjs';
import { world } from '../helpers/world.mjs';

const t = loadApp();
const require = createRequire(import.meta.url);
const { clearCache } = require('../../utils/processList.js');
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const result = async (url) => (await t.get(url)).body.response.result;
const task = async (name) => (await t.post('/api/server/task/run', { task: name })).body.response.result;
const unavailable = () => ({ code: 1, stderr: 'Cannot connect to the Docker daemon' });
const setting = (value) => t.getDb().prepare("UPDATE settings SET value = ? WHERE name = 'usageMetricsRetention'").run(value);

beforeEach(() => {
    t.reset();
    clearCache();
    t.docker(world());
    for (const name of ['state', 'stats', 'pull', 'metrics']) fs.rmSync(path.join(t.dir, `${name}.json`), { force: true });
    t.getDb().prepare('DELETE FROM container_settings').run();
    setting('0');
});

describe('file/state and file/stats', () => {
    it('are live, so the primary can build its overview without an agent cron', async () => {
        t.fileStore.writeJsonFile('state', [{ Names: 'stale' }]);
        const state = await result('/api/file/state');
        expect(state[0]).toMatchObject({ ID: expect.any(String), Names: 'web', State: 'running', inspect: [expect.any(Object)], size: '432MB' });
        expect((await result('/api/file/stats'))[0]).toMatchObject({ Name: 'web', CPUPerc: '2.50%' });
    });

    it('return the stored file when docker is unavailable', async () => {
        t.fileStore.writeJsonFile('state', [{ Names: 'stale' }]);
        t.fileStore.writeJsonFile('stats', [{ Name: 'old' }]);
        t.docker(unavailable);
        expect(await result('/api/file/state')).toEqual([{ Names: 'stale' }]);
        expect(await result('/api/file/stats')).toEqual([{ Name: 'old' }]);
    });
});

describe('stored files', () => {
    it('stores string contents as JSON, not double-encoded', async () => {
        expect((await t.post('/api/file/pull', { contents: '{"x":1}' })).status).toBe(200);
        expect(await result('/api/file/pull')).toEqual({ x: 1 });
        await t.post('/api/file/pull', { contents: { y: 2 } });
        expect(await result('/api/file/pull')).toEqual({ y: 2 });
    });

    it('accepts empty contents but requires the key', async () => {
        expect((await t.post('/api/file/sse', { contents: [] })).status).toBe(200);
        expect((await t.post('/api/file/sse', {})).status).toBe(400);
    });

    it.each(['health', 'commands', 'metrics', 'dependency', 'pull', 'sse'])('supports %s', async (name) => {
        await t.post(`/api/file/${name}`, { contents: { name } });
        expect(await result(`/api/file/${name}`)).toEqual({ name });
    });

    it('returns [] for a file that does not exist', async () => {
        expect(await result('/api/file/pull')).toEqual([]);
    });
});

describe('stats', () => {
    beforeEach(() => {
        t.getDb().prepare('INSERT INTO container_settings (hash, updates) VALUES (?, 1)').run(md5('web'));
        t.fileStore.writeJsonFile('pull', { [md5('web')]: { regctlDigest: 'x', imageDigest: 'y', checked: 1767225600 } });
    });

    it('containers has no result wrapper', async () => {
        const [web, db] = (await t.get('/api/stats/containers')).body.response;
        expect(web).toMatchObject({
            id: 'a'.repeat(64), name: 'web', image: 'nginx:1', imageSize: '432MB', status: 'running', health: 'healthy',
            uptime: '01h30m', networkMode: 'front', server: 'local', vulns: { scanned: false, critical: 0, high: 0, medium: 0, low: 0 },
            usage: { cpuPerc: '2.50%', memPerc: '1.00%', memSize: '10MiB / 1GiB', blockIO: '0B / 0B', netIO: '1.5kB / 2MB' },
            dockwatch: { pull: 'Outdated', lastPull: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/) },
        });
        expect(web.ports).toEqual([
            { ip: '0.0.0.0', publicPort: '8080', privatePort: '80', protocol: 'tcp' },
            { ip: [], publicPort: '8080', privatePort: '80', protocol: 'tcp' },
        ]);
        expect(db).toMatchObject({ health: null, networkMode: 'container:web', dockwatch: [], ports: [] });
    });

    it('reports ignored and up to date images', async () => {
        t.getDb().prepare('UPDATE container_settings SET updates = 0').run();
        expect((await t.get('/api/stats/containers')).body.response[0].dockwatch.pull).toBe('Ignored');
        t.getDb().prepare('UPDATE container_settings SET updates = 2').run();
        t.fileStore.writeJsonFile('pull', { [md5('web')]: { regctlDigest: 'x', imageDigest: 'x', checked: 1 } });
        expect((await t.get('/api/stats/containers')).body.response[0].dockwatch.pull).toBe('Up to date');
    });

    it('overview totals the containers', async () => {
        const overview = (await t.get('/api/stats/overview')).body.response;
        expect(Object.keys(overview)).toEqual(['status', 'health', 'updates', 'vulns', 'usage', 'network', 'ports']);
        expect(overview.status).toEqual({ running: 1, stopped: 1, total: 2 });
        expect(overview.health).toEqual({ healthy: 1, unhealthy: 0, unknown: 0 });
        expect(overview.updates).toEqual({ uptodate: 0, outdated: 1, unchecked: 1, ignored: 0 });
        expect(overview.usage).toEqual({ disk: 432_000_000, cpu: 2.5, memory: 1, netIO: 1500 });
        expect(overview.network).toEqual({ front: 1, 'container:web': 1 });
        expect(overview.ports).toEqual({ web: ['8080'] });
    });

    it('metrics is null without retention', async () => {
        expect((await t.get('/api/stats/metrics')).body).toEqual({ code: 200, response: null });
    });

    it('metrics describes the change over the retention period', async () => {
        setting('2');
        expect((await t.get('/api/stats/metrics')).body.response).toEqual({ disk: '+0 B over last week', netIO: '+0 B over last week' });
        t.fileStore.writeJsonFile('metrics', { history: {
            disk: [{ value: 1024 }, { value: 3072 }], netIO: [{ value: 5 }, { value: 5 }],
        } });
        expect((await t.get('/api/stats/metrics')).body.response).toEqual({ disk: '+2 KiB over last week', netIO: '-0 B over last week' });
    });
});

describe('server', () => {
    it('time has no result wrapper', async () => {
        const { response } = (await t.get('/api/server/time')).body;
        expect(response).toEqual({ timezone: expect.any(String), time: expect.any(String) });
    });

    it('returns the supported tasks as JSON strings', async () => {
        expect(JSON.parse(await task('processList'))[0].Names).toBe('web');
        expect(JSON.parse(await task('stateFile'))[0].Names).toBe('web');
        expect(JSON.parse(await task('pullFile'))).toEqual([]);
        expect(JSON.parse(await task('dependencyFile'))).toBeDefined();
        expect(JSON.parse(await task('containersList'))[0].name).toBe('web');
        expect(JSON.parse(await task('overviewStats')).status.total).toBe(2);
        expect(JSON.parse(await task('metrics'))).toBeNull();
    });

    it('says so for a task it cannot run', async () => {
        expect(await task('security')).toBe("Task 'security' is not supported by dockwatch-agent");
        expect((await t.post('/api/server/task/run', {})).status).toBe(400);
    });

    it('views, deletes and purges logs as JSON strings', async () => {
        const { appendLog } = require('../../utils/logger.js');
        appendLog('ui', '[ERROR] boom');
        const view = JSON.parse(await result('/api/server/log?name=ui'));
        expect(view.header).toBe('Lines: 1');
        expect(view.log).toMatch(/^1 \| .*<span class="text-danger">\[ERROR\]<\/span> boom\n$/);
        expect(view.error).toBe('');
        expect(JSON.parse(await result('/api/server/log?name=nope'))).toEqual({ header: '', log: '', error: 'Selected log file not found' });

        const deleted = JSON.parse((await t.post('/api/server/log/delete', { log: 'ui' })).body.response.result);
        expect(deleted.deleted).toMatch(/ui\.log$/);
        appendLog('ui', 'again');
        const purged = JSON.parse((await t.post('/api/server/log/purge', { group: 'ui' })).body.response.result);
        expect(purged.deleted).toEqual([expect.stringMatching(/ui\.log$/)]);
    });

    it('400 for missing or escaping log names', async () => {
        for (const url of ['/api/server/log', '/api/server/log?name=a/b/c', '/api/server/log?name=..%2F..%2Fetc%2Fpasswd']) {
            expect((await t.get(url)).status, url).toBe(400);
        }
        expect((await t.post('/api/server/log/delete', {})).status).toBe(400);
        expect((await t.post('/api/server/log/purge', { group: '..' })).status).toBe(400);
    });
});

describe('container actions', () => {
    it('make the next state read fresh', async () => {
        await result('/api/file/state');
        await t.post('/api/docker/container/stop', { name: 'web' });
        await result('/api/file/state');
        expect(t.args().filter((a) => a[0] === 'ps')).toHaveLength(2);
    });
});
