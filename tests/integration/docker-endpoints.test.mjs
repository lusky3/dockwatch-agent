import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import crypto from 'node:crypto';
import { loadApp, lines } from '../helpers/app.mjs';

const t = loadApp();
const { inOrder } = createRequire(import.meta.url)('../../utils/containerActions.js');
const JSON_FORMAT = ['--format', '{{json .}}'];
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const result = (res) => res.body.response.result;
const ok = (stdout) => () => ({ stdout });

beforeEach(() => {
    t.reset();
    t.getDb().prepare('DELETE FROM container_settings').run();
    t.fileStore.writeJsonFile('dependency', {});
});

describe('read endpoints', () => {
    it('processList returns docker ps as a JSON string', async () => {
        t.docker(ok(lines({ ID: 'a', Names: 'web' })));
        const res = await t.get('/api/docker/processList?format=1&useCache=0');
        expect(res.body.code).toBe(200);
        expect(result(res)).toBe('[{"ID":"a","Names":"web"}]');
        expect(t.args()).toEqual([['ps', '--all', '--no-trunc', '--size=false', ...JSON_FORMAT]]);
    });

    it('processList runs ps with params when format is not asked for', async () => {
        t.docker(ok('CONTAINER ID\n'));
        const res = await t.get('/api/docker/processList?params=-a');
        expect(result(res)).toBe('CONTAINER ID\n');
        expect(t.args()).toEqual([['ps', '-a']]);
    });

    it.each(['/api/docker/stats', '/api/docker/container/stats'])('%s returns docker stats as a JSON string', async (url) => {
        t.docker(ok(lines({ Name: 'web', CPUPerc: '1%' })));
        expect(result(await t.get(url))).toBe('[{"Name":"web","CPUPerc":"1%"}]');
        expect(t.args()).toEqual([['stats', '--all', '--no-trunc', '--no-stream', ...JSON_FORMAT]]);
    });

    it('inspects several names in one call', async () => {
        t.docker(ok(lines({ Id: '1' }, { Id: '2' })));
        const res = await t.get('/api/docker/container/inspect?name=a+b&format=1');
        expect(JSON.parse(result(res))).toEqual([{ Id: '1' }, { Id: '2' }]);
        expect(t.args()).toEqual([['inspect', 'a', 'b', ...JSON_FORMAT]]);
    });

    it('inspects with custom params', async () => {
        t.docker(ok('running\n'));
        const res = await t.get('/api/docker/container/inspect?name=web&params=--format%3D%7B%7B.State.Status%7D%7D');
        expect(result(res)).toBe('running\n');
        expect(t.args()).toEqual([['inspect', 'web', '--format={{.State.Status}}']]);
    });

    it('rejects a name starting with a dash without running docker', async () => {
        for (const url of ['/api/docker/container/inspect?name=--help', '/api/docker/container/inspect?name=a+-f',
            '/api/docker/container/logs?name=--help', '/api/docker/container/ports?name=--help',
            '/api/docker/container/shell?name=--help&params=ls', '/api/docker/compose/command?name=--help&params=ps']) {
            expect((await t.get(url)).status, url).toBe(400);
        }
        expect(t.calls).toHaveLength(0);
    });

    it('rejects a repeated name parameter', async () => {
        expect((await t.get('/api/docker/container/logs?name=a&name=b')).status).toBe(400);
        expect(t.calls).toHaveLength(0);
    });

    it('logs converts newlines and strips colour codes', async () => {
        t.docker(ok('[36mone\n[31mtwo[0m\n'));
        expect(result(await t.get('/api/docker/container/logs?name=web'))).toBe('one<br>two<br>');
        expect(t.args()).toEqual([['logs', '--timestamps', 'web']]);
    });

    it('ports runs docker port', async () => {
        t.docker(ok('80/tcp -> 0.0.0.0:8080\n'));
        expect(result(await t.get('/api/docker/container/ports?name=web&params=80'))).toBe('80/tcp -> 0.0.0.0:8080\n');
        expect(t.args()).toEqual([['port', 'web', '80']]);
    });

    it('returns docker error text with HTTP 200', async () => {
        t.docker(() => ({ code: 1, stderr: 'Error: No such container: x\n' }));
        const res = await t.get('/api/docker/container/logs?name=x');
        expect(res.status).toBe(200);
        expect(result(res)).toBe('Error: No such container: x<br>');
    });

    it('images/sizes returns ID and Size as a JSON string', async () => {
        t.docker(ok(lines({ ID: '0123456789ab', Size: '7MB', Tag: 'x' })));
        expect(result(await t.get('/api/docker/images/sizes'))).toBe('[{"ID":"0123456789ab","Size":"7MB"}]');
        expect(t.args()).toEqual([['images', ...JSON_FORMAT]]);
    });

    it('networks passes params to docker network', async () => {
        t.docker(ok('NETWORK ID\n'));
        expect(result(await t.get('/api/docker/networks?params=inspect+web'))).toBe('NETWORK ID\n');
        expect(t.args()).toEqual([['network', 'inspect', 'web']]);
    });

    it('permissions is the string true when containers are listed', async () => {
        t.docker(ok(lines({ ID: 'a' })));
        expect(result(await t.get('/api/docker/permissions'))).toBe('true');
        t.docker(() => ({ code: 1, stderr: 'Cannot connect to the Docker daemon' }));
        expect(result(await t.get('/api/docker/permissions'))).toBe('false');
    });
});

describe('orphans and unused', () => {
    const IMAGE_A = 'sha256:aaaaaaaaaaaa1111';
    const world = (args) => {
        const cmd = args.join(' ');
        if (cmd.startsWith('images -f dangling=true')) return { stdout: lines({ ID: 'aaaaaaaaaaaa' }, { ID: 'bbbbbbbbbbbb' }) };
        if (cmd.startsWith('images')) return { stdout: lines({ ID: 'aaaaaaaaaaaa', Repository: 'used', Tag: '1' }, { ID: 'cccccccccccc', Repository: 'idle', Tag: '2' }) };
        if (cmd.startsWith('ps')) return { stdout: 'c1\n' };
        if (cmd.startsWith('inspect')) return { stdout: lines({ Image: IMAGE_A }) };
        if (cmd.startsWith('network ls')) return { stdout: lines({ ID: 'n1', Name: 'lonely' }, { ID: 'n2', Name: 'busy' }, { ID: 'n3', Name: 'bridge' }, { ID: 'n4', Name: 'my_host_net' }) };
        if (cmd.startsWith('network inspect n1')) return { stdout: lines({ Containers: {} }) };
        if (cmd.startsWith('network inspect n2')) return { stdout: lines({ Containers: { x: {} } }) };
        if (cmd.startsWith('volume ls')) return { stdout: lines({ Name: 'v1' }) };
        return {};
    };

    it('orphans/containers lists dangling images that no container uses', async () => {
        t.docker(world);
        expect(result(await t.get('/api/docker/orphans/containers'))).toBe('[{"ID":"bbbbbbbbbbbb"}]');
        expect(t.args()).toContainEqual(['images', '-f', 'dangling=true', ...JSON_FORMAT]);
        expect(t.args()).toContainEqual(['ps', '--all', '--quiet', '--no-trunc']);
        expect(t.args()).toContainEqual(['inspect', 'c1', ...JSON_FORMAT]);
    });

    it('unused/containers lists images that no container uses', async () => {
        t.docker(world);
        expect(JSON.parse(result(await t.get('/api/docker/unused/containers'))))
            .toEqual([{ ID: 'cccccccccccc', Repository: 'idle', Tag: '2' }]);
    });

    it('reports nothing unused when containers cannot be listed', async () => {
        t.docker((args) => (args[0] === 'ps' ? { code: 1, stderr: 'boom' } : world(args)));
        expect((await t.get('/api/docker/unused/containers')).status).toBe(500);
        expect((await t.get('/api/docker/orphans/containers')).status).toBe(500);
    });

    it('orphans/networks lists networks without containers', async () => {
        t.docker(world);
        expect(result(await t.get('/api/docker/orphans/networks'))).toBe('[{"ID":"n1","Name":"lonely"}]');
        expect(t.args()).toContainEqual(['network', 'ls', ...JSON_FORMAT]);
    });

    it('orphans/volumes lists dangling volumes', async () => {
        t.docker(world);
        expect(result(await t.get('/api/docker/orphans/volumes'))).toBe('[{"Name":"v1"}]');
        expect(t.args()).toEqual([['volume', 'ls', '-f', 'dangling=true', ...JSON_FORMAT]]);
    });
});

describe('container actions', () => {
    it.each([
        ['kill', ['container', 'kill', 'web']],
        ['remove', ['container', 'rm', '-f', 'web']],
        ['start', ['container', 'start', 'web']],
        ['stop', ['container', 'stop', 'web']],
        ['pull', ['image', 'pull', 'web']],
    ])('%s returns the CLI output', async (action, args) => {
        t.docker(ok('web\n'));
        const res = await t.post(`/api/docker/container/${action}`, { name: 'web' });
        expect(result(res)).toBe('web\n');
        expect(t.actions()).toEqual([args]);
    });

    it('pull accepts an image reference and waits up to 15 minutes', async () => {
        await t.post('/api/docker/container/pull', { name: 'ghcr.io/o/i:latest' });
        expect(t.args()).toEqual([['image', 'pull', 'ghcr.io/o/i:latest']]);
        expect(t.calls[0].opts.timeout).toBe(15 * 60 * 1000);
    });

    it('rejects option-like names and missing names', async () => {
        for (const action of ['kill', 'remove', 'start', 'stop', 'restart', 'pull']) {
            expect((await t.post(`/api/docker/container/${action}`, { name: '--all' })).status, action).toBe(400);
            expect((await t.post(`/api/docker/container/${action}`, {})).status, action).toBe(400);
        }
        expect(t.calls).toHaveLength(0);
    });

    it.each([[30, '30'], [2, '120']])('stop waits when shutdownDelay is on (%i s)', async (seconds, expected) => {
        t.getDb().prepare('INSERT INTO container_settings (hash, shutdownDelay, shutdownDelaySeconds) VALUES (?, 1, ?)').run(md5('web'), seconds);
        await t.post('/api/docker/container/stop', { name: 'web' });
        expect(t.actions()).toEqual([['container', 'stop', '-t', expected, 'web']]);
        expect(t.calls.at(-1).opts.timeout).toBeGreaterThanOrEqual(150 * 1000);
    });

    it('restart stops, starts and returns the start output', async () => {
        t.docker((args) => ({ stdout: `${args[1]}ed\n` }));
        expect(result(await t.post('/api/docker/container/restart', { name: 'web' }))).toBe('started\n');
        expect(t.actions()).toEqual([['container', 'stop', 'web'], ['container', 'start', 'web']]);
    });

    it.each([
        ['start', ['docker/container/start: "web\\n"', 'starting dependenices...', 'docker/container/start: "dep\\n"']],
        ['stop', ['docker/container/stop: "web\\n"', 'stopping dependenices...', 'docker/container/stop: "dep\\n"']],
        ['restart', ['docker/container/stop: "web\\n"', 'docker/container/start: "web\\n"', 'restarting dependencies...',
            'docker/container/stop: "dep\\n"', 'docker/container/start: "dep\\n"']],
    ])('%s with dependencies returns the upstream log lines', async (action, expected) => {
        t.fileStore.writeJsonFile('dependency', { web: { id: 'x', containers: ['dep', '--all'] } });
        t.docker((args) => ({ stdout: `${args.at(-1)}\n` }));
        const res = await t.post(`/api/docker/container/${action}`, { name: 'web', dependencies: 1 });
        expect(result(res)).toEqual(expected);
        expect(t.args().flat()).not.toContain('--all');
    });

    it('treats dependencies=0 as off', async () => {
        t.docker(ok('web\n'));
        expect(result(await t.post('/api/docker/container/start', { name: 'web', dependencies: '0' }))).toBe('web\n');
    });

    it('image/remove does not force', async () => {
        await t.post('/api/docker/image/remove', { image: 'abc123' });
        expect(t.args()).toEqual([['image', 'rm', 'abc123']]);
        expect((await t.post('/api/docker/image/remove', { image: '-f' })).status).toBe(400);
    });

    it.each(['id', 'name'])('removes a network when %s is sent', async (key) => {
        await t.post('/api/docker/network/remove', { [key]: 'n1' });
        expect(t.args()).toEqual([['network', 'rm', 'n1']]);
    });

    it.each(['id', 'name'])('removes a volume when only %s is sent', async (key) => {
        await t.post('/api/docker/volume/remove', { [key]: 'v1' });
        expect(t.args()).toEqual([['volume', 'rm', 'v1']]);
    });

    it('never puts the password in the arguments', async () => {
        t.docker(ok('Login Succeeded\n'));
        const res = await t.post('/api/docker/login', { registry: 'ghcr.io', username: 'u', password: 's3cret' });
        expect(result(res)).toBe('Login Succeeded\n');
        expect(t.args()).toEqual([['login', 'ghcr.io', '-u', 'u', '--password-stdin']]);
        expect(t.calls[0].input).toBe('s3cret');
    });

    it('login rejects an option-like registry and missing fields', async () => {
        expect((await t.post('/api/docker/login', { registry: '--help', username: 'u', password: 'p' })).status).toBe(400);
        expect((await t.post('/api/docker/login', { registry: 'r', username: 'u' })).status).toBe(400);
        expect(t.calls).toHaveLength(0);
    });
});

describe('shell, compose and run command', () => {
    it('shell returns a JSON-encoded string with ANSI codes removed', async () => {
        t.docker(ok('\x1b[32mhi\x1b[0m\n'));
        const res = await t.get('/api/docker/container/shell?name=web&params=echo+hi');
        expect(result(res)).toBe('"hi"');
        expect(t.args()).toEqual([['exec', 'web', 'sh', '-c', 'echo hi']]);
    });

    it('compose/command splits params into arguments', async () => {
        t.docker(ok('NAME\n'));
        expect(result(await t.get('/api/docker/compose/command?name=web&params=-p+stack+ps'))).toBe('NAME\n');
        expect(t.args()).toEqual([['compose', '-p', 'stack', 'ps', 'web']]);
    });

    it('create/run builds a docker run command from inspect', async () => {
        const container = {
            Name: '/web',
            Config: { Image: 'nginx:1', Hostname: 'web', User: 'app', Env: ['A=say "x"'], Labels: { l: 'v`' }, Cmd: ['nginx'], ExposedPorts: { '80/tcp': {} },
                Healthcheck: { Test: ['CMD', 'true'], Interval: 300000000000, Retries: 3 } },
            HostConfig: { Binds: ['/a:/b'], RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 2 }, NetworkMode: 'front', LogConfig: { Type: 'json-file', Config: { 'max-size': '1m' } } },
            NetworkSettings: { Networks: { front: { Aliases: ['web'], IPAMConfig: { IPv4Address: '10.0.0.2' } } }, Ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }] } },
        };
        t.docker((args) => ({ stdout: lines(args[1] === 'web' ? container : { Config: { User: '' } }) }));
        const command = result(await t.get('/api/docker/create/run?name=web'));
        expect(command).toBe([
            'docker run \\',
            '  --detach \\',
            '  --name "/web" \\',
            '  --volume "/a:/b" \\',
            '  --log-driver "json-file" \\',
            '  --log-opt max-size="1m" \\',
            '  --restart "on-failure:2" \\',
            '  --hostname "web" \\',
            '  --network "front" \\',
            '  --network-alias "web" \\',
            '  --publish "0.0.0.0:8080:80/tcp" \\',
            '  --ip "10.0.0.2" \\',
            '  --user "app" \\',
            '  --expose "80/tcp" \\',
            '  --env "A=say \\"x\\"" \\',
            '  --health-cmd "true" \\',
            '  --health-interval "5m" \\',
            '  --health-retries "3" \\',
            '  --label "l"="v\\`" \\',
            '  "nginx:1" \\',
            '  "nginx" ',
        ].join('\n'));
        expect(t.args()).toEqual([['inspect', 'web', ...JSON_FORMAT], ['inspect', 'nginx:1', ...JSON_FORMAT]]);
    });

    it("create/run returns docker's error when the container is missing", async () => {
        t.docker(() => ({ code: 1, stdout: '[]\n', stderr: 'Error: No such object: nope\n' }));
        const res = await t.get('/api/docker/create/run?name=nope');
        expect(res.status).toBe(200);
        expect(result(res)).toContain('No such object');
    });
});

describe('create/compose (kept from 1.x)', () => {
    it('still builds a service definition from the Engine API inspect', async () => {
        const getDocker = (await import('module')).createRequire(import.meta.url)('../../utils/docker.js');
        getDocker._setInstance({ getContainer: () => ({ inspect: async () => ({
            Name: '/web', Config: { Image: 'nginx', Env: ['A=1'] },
            HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '8080' }] }, Binds: ['/a:/b'], RestartPolicy: { Name: 'always' } },
        }) }) });
        const res = await t.get('/api/docker/create/compose?name=web');
        expect(result(res)).toEqual({ services: { web: { image: 'nginx', environment: ['A=1'], ports: ['8080:80'], volumes: ['/a:/b'], restart: 'always' } } });
        expect((await t.get('/api/docker/create/compose')).status).toBe(400);
    });
});

describe('a container named by its ID', () => {
    const ID = 'ab12'.repeat(16);
    const tick = () => new Promise((resolve) => { setTimeout(resolve, 50); });
    /** Whether each kind of command may finish, and what an inspect says. */
    const withContainer = (row) => t.docker((args) => {
        if (args[1] !== 'inspect') return { stdout: `${args[1]}\n` };
        return row && [row.Id, row.Name.slice(1)].some((ref) => ref.startsWith(args[2].replace('/', ''))) ? { stdout: lines(row) } : { code: 1, stderr: `Error: No such container: ${args[2]}` };
    });
    const changes = () => t.args().filter((args) => args[1] !== 'inspect');
    const holdQueue = (name) => {
        let release;
        const done = inOrder(name, () => new Promise((resolve) => { release = resolve; }));
        return () => { release(); return done; };
    };
    const send = (action, name) => t.post(`/api/docker/container/${action}`, { name }).then((r) => r);

    describe.each(['start', 'stop', 'restart', 'kill', 'remove'])('%s', (action) => {
        it.each([
            ['its full ID', ID, '/web'],
            ['a short ID', ID.slice(0, 12), '/web'],
            ['its ID while an update has set it aside', ID, '/web-dwa-old'],
            ['the name an update has set it aside under', 'web-dwa-old', '/web-dwa-old'],
            ['its name with a slash', '/web', '/web'],
        ])('waits for the turn of its name, given %s', async (_, ref, Name) => {
            withContainer({ Id: ID, Name });
            const release = holdQueue('web');
            await tick();
            const answer = send(action, ref);
            await tick();
            expect(changes()).toEqual([]);
            await release();
            expect((await answer).status).toBe(200);
            // Never something else that has the name by now
            expect(changes()[0].at(-1)).toBe(action === 'remove' ? ID : ref);
        });
    });

    it('keeps the order of calls that name it differently', async () => {
        withContainer({ Id: ID, Name: '/web' });
        const release = holdQueue('web');
        const answers = [];
        for (const [action, ref] of [['stop', ID], ['kill', 'web'], ['remove', ID.slice(0, 12)]]) {
            answers.push(send(action, ref));
            await tick();
        }
        await release();
        await Promise.all(answers);
        expect(changes().map((args) => args[1])).toEqual(['stop', 'kill', 'rm']);
    });

    it('takes a name that could be an ID for the name', async () => {
        withContainer({ Id: ID, Name: '/cafe' });
        const release = holdQueue('cafe');
        const answer = send('stop', 'cafe');
        await tick();
        // Mid-update nothing has the name, and it could be the start of another ID
        expect(t.args()).toEqual([]);
        await release();
        await answer;
        expect(changes()).toEqual([['container', 'stop', 'cafe']]);
    });

    it('goes on by what it was given when Docker does not know it', async () => {
        withContainer(null);
        expect((await send('stop', 'feed')).body.response.result).toBe('stop\n');
    });

    it('does not let two that name each other wait for each other', async () => {
        // Each reference leads to the other's queue
        t.docker((args) => (args[1] === 'inspect' ? { stdout: lines({ Id: ID, Name: args[2] === 'aa' ? '/bb' : '/aa' }) } : { stdout: 'ok' }));
        const answers = await Promise.all(['aa', 'bb', 'aa', 'bb'].map((ref) => send('stop', ref)));
        expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
    });

    it('does nothing between the stop and the start of a restart', async () => {
        withContainer({ Id: ID, Name: '/web' });
        const release = holdQueue('web');
        const answers = [send('restart', 'web')];
        await tick();
        answers.push(send('kill', 'web'));
        await tick();
        await release();
        await Promise.all(answers);
        expect(changes().map((args) => args[1])).toEqual(['stop', 'start', 'kill']);
    });
});
