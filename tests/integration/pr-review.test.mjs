import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import { loadApp, lines } from '../helpers/app.mjs';

const t = loadApp();
const require = createRequire(import.meta.url);
const getDocker = require('../../utils/docker.js');
const cli = require('../../utils/dockerCli.js');
const autoRun = require('../../utils/autoRun.js');
const buildCreatePayload = require('../../utils/createPayload.js');
const result = async (url) => (await t.get(url)).body.response.result;
const tick = () => new Promise((resolve) => setTimeout(resolve, 100));

const fake = (fn) => cli._setExec((file, args, opts, cb) => {
    t.calls.push({ args, opts });
    const { code = 0, stdout = '', stderr = '' } = fn(args);
    setImmediate(() => cb(code ? Object.assign(new Error('failed'), { code }) : null, stdout, stderr));
    return { stdin: { on: () => {}, end: () => {} } };
});

beforeEach(() => { t.calls.length = 0; fake(() => ({})); });

describe('overlapping update steps', () => {
    it('creates after a slow stop and remove, and starts after the create', async () => {
        const order = [];
        const waiting = new Map();
        cli._setExec((file, args, opts, cb) => {
            const command = args.slice(0, 2).join(' ');
            if (command === 'container inspect') return setImmediate(cb, null, '', '');
            order.push(command);
            waiting.set(command, () => cb(null, '', ''));
            return { stdin: { on: () => {}, end: () => {} } };
        });
        let finishCreate;
        getDocker._setInstance({ createContainer: () => { order.push('create'); return new Promise((r) => { finishCreate = () => r({ id: 'f'.repeat(64) }); }); } });
        const send = (url, body) => t.post(url, body).then((r) => r);
        const all = [send('/api/docker/container/stop', { name: 'web' })];
        await tick();
        all.push(send('/api/docker/container/remove', { name: 'web' }));
        await tick();
        all.push(send('/api/docker/container/create', { inspect: JSON.stringify([{ Name: '/web', Config: { Image: 'x' }, HostConfig: {} }]) }));
        await tick();
        all.push(send('/api/docker/container/start', { name: 'web' }));
        await tick();
        expect(order).toEqual(['container stop']);
        waiting.get('container stop')();
        await tick();
        waiting.get('container rm')();
        await tick();
        expect(order).toEqual(['container stop', 'container rm', 'create']);
        finishCreate();
        await tick();
        expect(order.at(-1)).toBe('container start');
        waiting.get('container start')();
        await Promise.all(all);
    });
});

describe('docker results', () => {
    it('permissions is true on a reachable daemon without containers', async () => {
        fake(() => ({}));
        expect(await result('/api/docker/permissions')).toBe('true');
    });

    it('networks lists them when no params are given', async () => {
        await t.get('/api/docker/networks');
        expect(t.calls.map((c) => c.args)).toEqual([['network', 'ls']]);
    });

    it('logs keeps stdout and stderr in the order they were written', async () => {
        fake(() => ({
            stdout: '2026-01-01T00:00:02.000000000Z recovered\n2026-01-01T00:00:03.000000000Z done\n',
            stderr: '2026-01-01T00:00:01.000000000Z failed\n',
        }));
        expect(await result('/api/docker/container/logs?name=web')).toBe('failed<br>recovered<br>done<br>');
        expect(t.calls[0].args).toEqual(['logs', '--timestamps', 'web']);
    });
});

describe('notification link update', () => {
    it('changes the platform when platformId is given', async () => {
        const link = await t.post('/api/database/notification/link/add?platformId=1', { senderName: 'n', triggerIds: [1], platformParameters: {} });
        const [{ id }] = Object.values(link.body.response.result);
        const res = await t.post('/api/database/notification/link/update', { linkId: id, platformId: 2 });
        expect(res.body.response.result[id]).toMatchObject({ platform: 2, name: 'n' });
    });
});

describe('recreating a container', () => {
    const inspect = (over) => ({ Name: '/db', Config: { Image: 'pg', Volumes: { '/data': {} } }, HostConfig: { Binds: ['/host:/conf'], Mounts: [{ Type: 'volume', Source: 'cfg', Target: '/cfg' }] },
        Mounts: [
            { Type: 'volume', Name: 'abc123', Destination: '/data', RW: true },
            { Type: 'volume', Name: 'def456', Destination: '/ro', RW: false },
            { Type: 'volume', Name: 'cfg', Destination: '/cfg', RW: true },
            { Type: 'bind', Source: '/host', Destination: '/conf', RW: true },
        ], ...over });

    it('reattaches anonymous volumes so their data is kept', () => {
        const { payload } = buildCreatePayload(inspect(), {});
        expect(payload.HostConfig.Binds).toEqual(['/host:/conf', 'abc123:/data', 'def456:/ro:ro']);
    });

    // Naming the volume the container has now is the same data, inherited or not
    it('keeps its own volumes when it also takes volumes from another container', () => {
        const { payload } = buildCreatePayload(inspect({ HostConfig: { VolumesFrom: ['other'] } }), {});
        expect(payload.HostConfig.Binds).toContain('abc123:/data');
    });

    it('gives an anonymous --mount volume its current name as the source', () => {
        const { payload } = buildCreatePayload(inspect({ HostConfig: { Mounts: [{ Type: 'volume', Target: '/data' }] } }), {});
        expect(payload.HostConfig.Mounts).toMatchObject([{ Type: 'volume', Target: '/data', Source: 'abc123' }]);
        expect(payload.HostConfig.Binds.join()).not.toContain('/data');
    });
});

describe('docker run command', () => {
    const command = (Config) => autoRun({ Name: '/a', Config: { Image: 'img', ...Config }, HostConfig: {} }, { Config: {} });

    it('puts extra entrypoint arguments after the image', () => {
        const text = command({ Entrypoint: ['/app', '--verbose'], Cmd: ['serve'] });
        expect(text).toContain('--entrypoint "/app" \\\n  "img" \\\n  "--verbose" "serve"');
        expect(command({ Entrypoint: ['/app', '--verbose'] })).toContain('"img" \\\n  "--verbose"');
    });

    it('keeps values from being expanded or trimmed by the shell', () => {
        const text = command({ Env: ['P=a$(id) `b` \\c  '], Cmd: ['echo', '$HOME'] });
        expect(text).toContain('--env "P=a\\$(id) \\`b\\` \\\\c  "');
        expect(text).toContain('"echo" "\\$HOME"');
    });
});

describe('stats', () => {
    it('gives no uptime to a container that never started', async () => {
        fake((args) => ({ stdout: {
            ps: lines({ ID: 'a', Names: 'web', State: 'created', Networks: 'n' }),
            inspect: lines({ Id: 'a', State: { StartedAt: '0001-01-01T00:00:00Z' } }),
        }[args[0]] || '' }));
        require('../../utils/processList.js').clearCache();
        expect((await t.get('/api/stats/containers')).body.response[0].uptime).toBe('00h00m');
    });
});

describe('second review', () => {
    const parsePayload = (value) => JSON.parse(value);

    it('fails a JSON read when docker fails and prints nothing', async () => {
        fake(() => ({ code: 1, stderr: 'Cannot connect to the Docker daemon' }));
        const res = await t.get('/api/docker/images/sizes');
        expect(res.status).toBe(500);
    });

    it('keeps partial output when one of several items has gone', async () => {
        fake(() => ({ code: 1, stdout: lines({ ID: 'i', Size: '1MB' }), stderr: 'No such object: x' }));
        expect(parsePayload(await result('/api/docker/images/sizes'))).toEqual([{ ID: 'i', Size: '1MB' }]);
    });

    it('matches the default network names exactly', async () => {
        fake((args) => ({ stdout: {
            'network ls': lines({ ID: 'n1', Name: 'my-bridge' }, { ID: 'n2', Name: 'bridge' }),
            'network inspect': lines({ Containers: {} }),
        }[args.slice(0, 2).join(' ')] || '' }));
        expect(parsePayload(await result('/api/docker/orphans/networks')).map((n) => n.Name)).toEqual(['my-bridge']);
    });

    it('counts a network named like an object property', async () => {
        fake((args) => ({ stdout: {
            ps: lines({ ID: 'a', Names: 'web', State: 'running', Networks: 'constructor' }),
            inspect: lines({ Id: 'a', HostConfig: { NetworkMode: 'constructor' }, State: {} }),
        }[args[0]] || '' }));
        require('../../utils/processList.js').clearCache();
        expect((await t.get('/api/stats/overview')).body.response.network.constructor).toBe(1);
    });

    it('keeps the arguments of an exec-form health check apart', () => {
        const command = (Test) => autoRun({ Name: '/a', Config: { Image: 'img', Healthcheck: { Test } }, HostConfig: {} }, { Config: {} });
        expect(command(['CMD', 'test', '-f', '/app/a b'])).toContain('--health-cmd "test -f \'/app/a b\'"');
        expect(command(['CMD', 'echo', "it's $X"])).toContain('--health-cmd "echo \'it\'\\\\\'\'s \\$X\'"');
        expect(command(['CMD-SHELL', 'curl -f x || exit 1'])).toContain('--health-cmd "curl -f x || exit 1"');
    });

    it('logs no query values but the few that are safe', () => {
        const redact = require('../../utils/redactUrl.js');
        expect(redact('/api/?request=docker/login&registry=r&username=u&password=s3cret&inspect=%7B%7D&name=web'))
            .toBe('/api/?request=docker/login&registry=***&username=***&password=***&inspect=***&name=web');
    });
});
