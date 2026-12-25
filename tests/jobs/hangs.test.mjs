// Nothing that holds a container's turn, the prune lock or a job's overlap
// guard may wait for ever, also when Docker takes a request and never answers.
import { createRequire } from 'module';
import childProcess from 'node:child_process';
import http from 'node:http';
import { loadApp, lines } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const actions = require('../../utils/containerActions.js');
const cli = require('../../utils/dockerCli.js');
const getDocker = require('../../utils/docker.js');
const registry = require('../../utils/registry.js');
const { _setKillAfter } = require('../../utils/boundedExec.js');
const { whilePruning, whileUpdating } = require('../../utils/pruneLock.js');
const { runJob } = require('../../utils/schedule.js');

const id = (char) => char.repeat(64);
const inspect = JSON.stringify([{ Name: '/web', Config: { Image: 'nginx' }, HostConfig: {} }]);
const create = async () => (await t.post('/api/docker/container/create', { inspect })).body.response.result;
const tick = () => new Promise((resolve) => { setTimeout(resolve, 20); });
const NO_ANSWER = 'Docker did not answer the create request';

/** A docker CLI that answers nothing, not even to being killed. */
function hungCli() {
    const kills = [];
    const child = { kill: (signal) => kills.push(signal), stdin: { on: () => {}, end: () => {} } };
    return { kills, exec: () => child };
}

describe('a create that Docker does not answer', () => {
    /** The container of that name in Docker, if any. */
    let web;
    let requests;

    beforeEach(() => {
        t.reset();
        web = null;
        requests = [];
        actions._setCreateTimeout(20);
        getDocker._setInstance({ createContainer: () => new Promise((resolve, reject) => { requests.push({ resolve, reject }); }) });
        t.docker((args) => {
            if (args[1] === 'inspect') return web ? { stdout: lines(web) } : { code: 1, stderr: 'Error: No such container: web' };
            if (args[1] === 'rm') web = null;
            return { stdout: 'web\n' };
        });
    });
    afterEach(async () => {
        // An answered create ends what is remembered of the others
        answering();
        await create();
        actions._setCreateTimeout();
        getDocker._setInstance(null);
    });

    const made = (fields = {}) => ({ Id: id('f'), Name: '/web', Created: new Date().toISOString(), State: { Status: 'created', Running: false }, ...fields });
    const removals = () => t.args().filter((args) => args[1] === 'rm');
    /** Has Docker answer the next create at once. */
    const answering = (answer = async () => ({ id: id('9') })) => getDocker._setInstance({ createContainer: answer });

    it('is answered as a refused one, and the next step gets its turn', async () => {
        const created = create();
        await tick();
        const started = t.post('/api/docker/container/start', { name: 'web' }).then((res) => res.body.response.result);
        expect(await created).toMatchObject({ message: NO_ANSWER, debug: {} });
        expect(await started).toBe('web\n');
    });

    it('leaves what Docker makes of it later in place, until the next create replaces it', async () => {
        await create();
        web = made();
        requests[0].resolve({ id: web.Id });
        await tick();
        expect(removals()).toEqual([]);
        answering();
        expect((await create()).Id).toBe(id('9'));
        expect(removals()).toEqual([['container', 'rm', id('f')]]);
    });

    it.each([
        ['the answer never came', () => {}],
        ['the connection broke', () => requests[0].reject(new Error('socket hang up'))],
    ])('leaves one alone that it cannot tell from someone else\'s, as %s', async (_, end) => {
        await create();
        end();
        web = made();
        await tick();
        answering(async () => { throw Object.assign(new Error('Conflict'), { statusCode: 409 }); });
        expect((await create()).message).toBe('Conflict');
        expect(removals()).toEqual([]);
    });

    it.each([
        ['has been started since', { State: { Status: 'exited', Running: false } }, id('f')],
        ['is another one', { Id: id('b') }, id('f')],
    ])('does not replace the container if it %s', async (_, fields, late) => {
        await create();
        web = made(fields);
        requests[0].resolve({ id: late });
        await tick();
        answering(async () => { throw Object.assign(new Error('Conflict'), { statusCode: 409 }); });
        expect((await create()).message).toBe('Conflict');
        expect(removals()).toEqual([]);
    });

    it('does not replace one made after Docker refused the late create', async () => {
        await create();
        requests[0].reject(Object.assign(new Error('no such image'), { statusCode: 404 }));
        await tick();
        web = made();
        answering(async () => { throw new Error('Conflict'); });
        await create();
        expect(removals()).toEqual([]);
    });

    it('remembers the first of two', async () => {
        await create();
        await create();
        web = made();
        requests[0].resolve({ id: web.Id });
        requests[1].reject(Object.assign(new Error('Conflict'), { statusCode: 409 }));
        await tick();
        answering();
        await create();
        expect(removals()).toEqual([['container', 'rm', id('f')]]);
    });

    it('forgets it once a create succeeds', async () => {
        await create();
        answering();
        await create();
        web = made();
        await create();
        expect(removals()).toEqual([]);
    });
});

it('waits out the grace period of a container it stops for the API', async () => {
    t.reset();
    t.docker((args) => (args[1] === 'inspect' ? { stdout: lines({ Id: id('a'), Name: '/web', Config: { StopTimeout: 600 } }) } : {}));
    await t.post('/api/docker/container/restart', { name: id('a').slice(0, 12) });
    const timeouts = t.calls.filter(({ args }) => args[1] !== 'inspect').map(({ args, opts }) => [args[1], opts.timeout]);
    expect(timeouts).toEqual([['stop', 630_000], ['start', 150_000]]);
});

it('ends an inspect for create/compose that a real server never answers', async () => {
    const Docker = require('dockerode');
    const server = http.createServer(() => {});
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(50));
    getDocker._setInstance(new Docker({ protocol: 'http', host: '127.0.0.1', port: server.address().port }));
    try {
        const res = await t.get('/api/docker/create/compose?name=web');
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ code: 500, error: 'Docker did not answer the inspect request' });
        expect(spy).toHaveBeenCalledWith(15_000);
    } finally {
        spy.mockRestore();
        getDocker._setInstance(null);
        server.closeAllConnections();
        server.close();
    }
});

describe('a command that does not end, even when killed', () => {
    let hung;
    beforeEach(() => {
        vi.useFakeTimers();
        hung = hungCli();
        cli._setExec(hung.exec);
        registry._setExec(hung.exec);
    });
    afterEach(() => {
        vi.useRealTimers();
        registry._setExec();
    });

    it('gives the turn of a container to the next step', async () => {
        const first = actions.inOrder('web', () => cli.run(['container', 'rm', '-f', 'web'], { timeoutMs: 1000 }));
        const second = actions.inOrder('web', async () => 'next');
        await vi.advanceTimersByTimeAsync(10_999);
        expect(hung.kills).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(await first).toContain('timed out');
        expect(await second).toBe('next');
        expect(hung.kills).toEqual(['SIGKILL']);
    });

    it('releases the prune lock, both ways', async () => {
        const prune = whilePruning(() => cli.runStrict(['image', 'prune'], { timeoutMs: 1000 })).catch((error) => error.message);
        const next = whileUpdating(() => cli.run(['compose', 'up'], { timeoutMs: 1000 }));
        await vi.advanceTimersByTimeAsync(11_000);
        expect(await prune).toContain('timed out');
        await vi.advanceTimersByTimeAsync(11_000);
        expect(await next).toContain('timed out');
    });

    it.each(['state', 'stats', 'health', 'pulls'])('lets the %s job run again', async (name) => {
        const ctx = { log: () => {}, settings: {} };
        const first = runJob(name, ctx);
        expect(await runJob(name, ctx)).toBe('running');
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        expect(await first).toBe('failed');
    });

    it('ends a question to the registry', async () => {
        const answer = registry.digest('nginx').catch((error) => error.message);
        await vi.advanceTimersByTimeAsync(2 * 70_000 + 3000);
        expect(await answer).toContain('timed out');
    });
});

it('kills a real process that ignores the first signal', async () => {
    _setKillAfter(300);
    let child;
    cli._setExec((file, args, opts, callback) => {
        child = childProcess.execFile('sh', ['-c', 'trap "" TERM; while :; do sleep 0.05; done'], opts, callback);
        return child;
    });
    try {
        expect(await cli.run(['ps'], { timeoutMs: 100 })).toContain('timed out');
        await vi.waitFor(() => expect(child.signalCode).toBe('SIGKILL'));
    } finally {
        _setKillAfter();
    }
});
