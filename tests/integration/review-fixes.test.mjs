import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'node:fs';
import http from 'node:http';
import Database from 'better-sqlite3';
import { loadApp, lines } from '../helpers/app.mjs';

const t = loadApp();
const require = createRequire(import.meta.url);
const getDocker = require('../../utils/docker.js');
const cli = require('../../utils/dockerCli.js');
const { clearCache, getExpandedProcessList } = require('../../utils/processList.js');
const tick = () => new Promise((resolve) => setTimeout(resolve, 100));

/** A docker fake whose commands finish when release(command) is called. */
function manualDocker() {
    const started = [];
    const waiting = new Map();
    cli._setExec((file, args, opts, cb) => {
        if (args[1] === 'inspect') return setImmediate(cb, null, '', '');
        const command = args.join(' ');
        started.push(command);
        waiting.set(command, () => cb(null, 'ok\n', ''));
        return { stdin: { on: () => {}, end: () => {} } };
    });
    return { started, release: (command) => waiting.get(command)() };
}

describe('rate limit', () => {
    it('does not count an authenticated request the client gave up on', async () => {
        const original = manualDocker();
        const server = t.app.listen(0);
        const { port } = server.address();
        for (let i = 0; i < 5; i++) {
            const request = http.get({ port, path: `/api/docker/container/logs?name=c${i}`, headers: { 'x-api-key': 'dockwatch' } });
            request.on('error', () => {});
            await tick();
            request.destroy();
        }
        await tick();
        expect(original.started).toHaveLength(5);
        const res = await t.get('/api/server/ping');
        server.close();
        expect(res.headers['ratelimit-remaining']).toBe('99');
    });
});

describe('operations a primary overlaps after its own timeout', () => {
    it('creates only after the pull of the same image has finished', async () => {
        const docker = manualDocker();
        const created = [];
        getDocker._setInstance({ createContainer: async (o) => { created.push(o); return { id: 'f'.repeat(64) }; } });
        const pull = t.post('/api/docker/container/pull', { name: 'nginx:1' }).then((r) => r);
        await tick();
        const create = t.post('/api/docker/container/create',
            { inspect: JSON.stringify([{ Name: '/web', Config: { Image: 'nginx:1' }, HostConfig: {} }]) }).then((r) => r);
        await tick();
        expect(created).toHaveLength(0);
        docker.release('image pull nginx:1');
        await Promise.all([pull, create]);
        expect(created).toHaveLength(1);
    });

    it('removes a container only after its stop has finished', async () => {
        const docker = manualDocker();
        const stop = t.post('/api/docker/container/stop', { name: 'web' }).then((r) => r);
        await tick();
        const remove = t.post('/api/docker/container/remove', { name: 'web' }).then((r) => r);
        await tick();
        expect(docker.started).toEqual(['container stop web']);
        docker.release('container stop web');
        await tick();
        expect(docker.started).toEqual(['container stop web', 'container rm -f web']);
        docker.release('container rm -f web');
        await Promise.all([stop, remove]);
    });
});

describe('input handling', () => {
    beforeEach(() => {
        cli._setExec((file, args, opts, cb) => { t.calls.push({ args, opts }); setImmediate(() => cb(null, '', '')); return { stdin: { on: () => {}, end: () => {} } }; });
        t.calls.length = 0;
    });

    it('splits params the way a shell would for quotes', async () => {
        const params = '-a --filter "status=exited" --format \'table {{.Names}} x\' --x=a" b"';
        await t.get(`/api/docker/processList?params=${encodeURIComponent(params)}`);
        expect(t.args()).toEqual([['ps', '-a', '--filter', 'status=exited', '--format', 'table {{.Names}} x', '--x=a b']]);
    });

    it.each([[3000000, '3600'], [45.5, '45']])('bounds a shutdown delay of %s', async (seconds, expected) => {
        t.getDb().prepare('DELETE FROM container_settings').run();
        const hash = require('node:crypto').createHash('md5').update('web').digest('hex');
        t.getDb().prepare('INSERT INTO container_settings (hash, shutdownDelay, shutdownDelaySeconds) VALUES (?, 1, ?)').run(hash, seconds);
        await t.post('/api/docker/container/stop', { name: 'web' });
        expect(t.actions()).toEqual([['container', 'stop', '-t', expected, 'web']]);
        expect(t.calls.at(-1).opts.timeout).toBeLessThanOrEqual(3630 * 1000);
    });

    it('400 for an option-like name in create/compose', async () => {
        getDocker._setInstance({ getContainer: () => { throw new Error('should not be reached'); } });
        expect((await t.get('/api/docker/create/compose?name=--help')).status).toBe(400);
    });

    it('reports any create failure as result.message', async () => {
        const res = await t.post('/api/docker/container/create', { inspect: JSON.stringify([{ Name: '/web', Config: { Image: 'x' }, HostConfig: { Mounts: 5, DeviceRequests: 5 } }]) });
        expect(res.status).toBe(200);
        expect(res.body.response.result.message).toBeTruthy();
    });

    it('rejects an absolute-form request line for ?request=', async () => {
        const server = t.app.listen(0);
        const status = await new Promise((resolve) => http.get({ port: server.address().port,
            path: 'http://somehost/api/?request=server/ping', headers: { 'x-api-key': 'dockwatch' } }, (r) => resolve(r.statusCode)));
        server.close();
        expect(status).toBe(400);
    });

    it('matches inspect and stats by ID, as legacy links give a row several names', async () => {
        clearCache();
        t.calls.length = 0;
        const id = 'a'.repeat(64);
        cli._setExec((file, args, opts, cb) => {
            const out = { ps: lines({ ID: id, Names: 'db,web/db' }), inspect: lines({ Id: id, Name: '/db', Image: 'sha256:1' }), stats: lines({ ID: id, Name: 'db' }) }[args[0]] || '';
            setImmediate(() => cb(null, out, ''));
            return { stdin: { on: () => {}, end: () => {} } };
        });
        const [row] = await getExpandedProcessList();
        expect(row).toMatchObject({ inspect: [{ Name: '/db' }], stats: { Name: 'db' } });
        clearCache();
    });
});

describe('access log', () => {
    it('hides the API key and command parameters', () => {
        const redact = require('../../utils/redactUrl.js');
        expect(redact('/api/?apikey=s3cret&params=cat+%2Fx&request=docker/container/shell'))
            .toBe('/api/?apikey=***&params=***&request=docker/container/shell');
        expect(redact('/api/server/ping')).toBe('/api/server/ping');
    });
});

describe('a failed migration', () => {
    it('is retried instead of leaving an unmigrated database in use', () => {
        // Away from the database of the other tests, which would be a second one
        const dir = `${t.dir}/failed-migration`;
        fs.mkdirSync(dir);
        const file = `${dir}/broken.db`;
        const db = new Database(file);
        // Blocks 002, which renames notification_link to this
        db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE containers (id INTEGER PRIMARY KEY, hash TEXT, updates, frequency, restartUnhealthy, disableNotifications, shutdownDelay, shutdownDelaySeconds); CREATE TABLE legacy_notification_links (x)');
        db.close();
        const { DB_PATH, CONFIG_PATH } = process.env;
        Object.assign(process.env, { DB_PATH: file, CONFIG_PATH: dir });
        for (const name of ['database', 'databaseFile', 'fileStore']) delete require.cache[require.resolve(`../../utils/${name}.js`)];
        const getDb = require('../../utils/database.js');
        expect(() => getDb()).toThrow('legacy_notification_links');
        const fix = new Database(file);
        fix.exec('DROP TABLE legacy_notification_links');
        fix.close();
        expect(getDb().prepare('SELECT url FROM servers').all()).toHaveLength(1);
        getDb._close();
        Object.assign(process.env, { DB_PATH, CONFIG_PATH });
    });
});
