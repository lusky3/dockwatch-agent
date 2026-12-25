// What Docker does after the agent has given up on it must not leave a container
// stopped or gone. host.hangs() makes a command time out, and host.land() has Docker
// carry it out after all.
import { createRequire } from 'module';
import fs from 'node:fs';
import path from 'node:path';
import { loadApp } from '../helpers/app.mjs';
import { fakeHost, id, sha } from '../helpers/host.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { pending } = t;
const actions = require('../../utils/containerActions.js');
const update = require('../../jobs/update.js');
const prune = require('../../jobs/prune.js');
const recovery = require('../../jobs/recovery.js');
const { settleAll, _setRetry } = require('../../utils/settle.js');
const getDocker = require('../../utils/docker.js');

const JOURNAL = path.join(t.dir, 'update-journal.json');
const log = vi.fn();
const logged = () => log.mock.calls.flat().join('\n');
const DAY = 24 * 60 * 60_000;

let host;
beforeEach(() => {
    t.reset();
    log.mockClear();
    fs.rmSync(JOURNAL, { force: true });
    t.fileStore.writeJsonFile('dependency', {});
    update._setDelay(1);
    actions._setRetryDelay(1);
    _setRetry(0);
    host = fakeHost(t);
    host.image(sha('1'));
    host.image(sha('2'));
    host.tags['app:1'] = sha('1');
    host.remote['app:1'] = sha('2');
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    getDocker._setInstance(null);
});

const web = (fields) => host.add('web', { id: id('a'), ...fields });
const dep = () => host.add('dep', { id: id('b'), network: `container:${id('a')}` });
const hang = (...commands) => { host.hangs = (args) => args[0] === 'container' && commands.includes(args[1]); };
const answerAgain = () => { host.hangs = () => false; };
/** The daemon does what it was asked, and then answers again. */
const land = () => { answerAgain(); host.land(); };
const api = async (action, body = { name: 'web' }) => (await t.post(`/api/docker/container/${action}`, body)).body.response?.result;
const settle = () => settleAll(log);
const restartAgent = () => pending._reload();
const inspectOf = (name) => ({ inspect: JSON.stringify([host.find(name)]) });
const pruned = (command = async () => 'pruned') => prune.unlessUpdating(command, (reason) => `held: ${reason}`);

describe('a stop that comes after it was given up on', () => {
    it.each([false, true])('in an update: the container put back is started again, agent restarted: %s', async (restarted) => {
        web();
        hang('stop');
        const { status, reason } = await update.replaceContainer('web', { log });
        expect(status).toBe('failed');
        expect(reason).toContain('yet to finish a stop of web');
        expect(host.state()).toEqual({ web: true });
        await settle();
        expect(pending.isBusy('web')).toBe(true);
        if (restarted) restartAgent();
        land();
        expect(host.state()).toEqual({ web: false });
        await settle();
        expect(host.state()).toEqual({ web: true });
        expect(pending.names()).toEqual([]);
        expect(fs.existsSync(pending.FILE)).toBe(false);
    });

    it('in an update that the agent was killed in', async () => {
        web();
        hang('stop');
        let atStop;
        const { hangs } = host;
        host.hangs = (args) => {
            if (args[1] === 'stop') atStop = [JOURNAL, pending.FILE].map((file) => [file, fs.readFileSync(file, 'utf8')]);
            return hangs(args);
        };
        await update.replaceContainer('web', { log });
        for (const [file, text] of atStop) fs.writeFileSync(file, text);
        restartAgent();
        await update.recover(log);
        land();
        await settle();
        expect(host.state()).toEqual({ web: true });
        expect(pending.names()).toEqual([]);
    });

    it('in an update: it is not updated again, and nothing is pruned, until then', async () => {
        web();
        hang('stop');
        await update.replaceContainer('web', { log });
        answerAgain();
        expect(await update.replaceContainer('web', { log })).toMatchObject({ status: 'failed', reason: expect.stringContaining('yet to finish') });
        expect(await pruned()).toContain('held: ');
        land();
        host.find('web').State.Running = false;
        await settle();
        expect(await pruned()).toBe('pruned');
        expect((await update.replaceContainer('web', { log })).status).toBe('updated');
    });

    it('in an update: those on its network get that back', async () => {
        web();
        dep();
        hang('stop');
        await update.replaceContainer('web', { log });
        land();
        await settle();
        const { web: parent, dep: dependent } = Object.fromEntries(host.containers.map((c) => [c.Name.slice(1), Date.parse(c.State.StartedAt)]));
        expect(host.state()).toEqual({ web: true, dep: true });
        expect(dependent).toBeGreaterThan(parent);
        expect(pending.names()).toEqual([]);
    });

    it.each([false, true])('in a restart through the API, agent restarted: %s', async (restarted) => {
        web();
        hang('stop');
        await api('restart');
        // Its turn is over
        expect(await actions.inOrder('web', async () => 'next')).toBe('next');
        expect(host.state()).toEqual({ web: true });
        if (restarted) restartAgent();
        land();
        await settle();
        expect(host.state()).toEqual({ web: true });
        expect(pending.names()).toEqual([]);
    });

    it('in a restart by a job', async () => {
        web();
        dep();
        // Docker carries out the stop, and then not the start
        host.hangs = (args) => args[1] === 'restart';
        const results = await actions.restartWithDependencies('web');
        expect(results.map((result) => result.ok)).toEqual([false, false]);
        answerAgain();
        host.find('web').State.Running = false;
        await settle();
        expect(host.state()).toEqual({ web: true, dep: true });
        expect(Date.parse(host.find('dep').State.StartedAt)).toBeGreaterThan(Date.parse(host.find('web').State.StartedAt));
        expect(pending.names()).toEqual([]);
    });

    it('in a restart by a job that Docker completes itself', async () => {
        web();
        host.hangs = (args) => args[1] === 'restart';
        await actions.restartWithDependencies('web');
        land();
        t.calls.length = 0;
        await settle();
        expect(host.changes()).toEqual([]);
        expect(pending.names()).toEqual([]);
    });

    it('is not taken for done because the container has crashed and Docker started it', async () => {
        web();
        hang('stop');
        await api('restart');
        Object.assign(host.find('web'), { RestartCount: 1 });
        host.find('web').State.StartedAt = '2027-01-01T00:00:00Z';
        await settle();
        land();
        await settle();
        expect(host.state()).toEqual({ web: true });
    });

    it('starts it again as often as stops were given up on', async () => {
        web();
        hang('stop');
        await api('restart');
        await api('restart');
        answerAgain();
        for (let i = 0; i < 2; i += 1) {
            host.find('web').State.Running = false;
            await settle();
            expect(host.state()).toEqual({ web: true });
        }
        // From here on it is someone else
        host.find('web').State.Running = false;
        await settle();
        expect(host.state()).toEqual({ web: false });
    });

    it.each(['stop', 'kill'])('after a %s that was followed by a start', async (command) => {
        web();
        hang(command);
        await api(command);
        expect(pending.isBusy('web')).toBe(false);
        await api('start');
        land();
        await settle();
        expect(host.state()).toEqual({ web: true });
    });

    it('is left alone if a stop was all that was asked for', async () => {
        web();
        hang('stop');
        await api('restart');
        await api('stop');
        land();
        await settle();
        expect(host.state()).toEqual({ web: false });
    });

    it('is no longer waited for after a day of the container running', async () => {
        web();
        hang('stop');
        await api('restart');
        answerAgain();
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + DAY - 1000);
        await settle();
        expect(pending.names()).toEqual(['web']);
        Date.now.mockReturnValue(now + DAY + 1000);
        await settle();
        expect(pending.names()).toEqual([]);
        expect(logged()).toContain('no longer waited for');
    });

    it('is waited for however long Docker does not answer', async () => {
        web();
        hang('stop');
        await api('restart');
        hang('inspect', 'stop', 'start');
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + 3 * DAY);
        await settle();
        answerAgain();
        await settle();
        host.find('web').State.Running = false;
        await settle();
        expect(host.state()).toEqual({ web: true });
    });

    it('is forgotten with the container', async () => {
        web();
        hang('stop');
        await api('restart');
        host.hangs = () => false;
        await api('remove');
        await settle();
        expect(host.state()).toEqual({});
        expect(pending.isBusy('web')).toBe(false);
    });

    it('does not take a container for stopped that was made since', async () => {
        web();
        const spec = inspectOf('web');
        hang('stop');
        await api('stop');
        answerAgain();
        await api('remove');
        await api('create', spec);
        await api('start');
        expect(pending.isBusy('web')).toBe(true);
        // By name, it reaches the new one
        host.find('web').State.Running = false;
        await settle();
        expect(host.state()).toEqual({ web: true });
        expect(pending.names()).toEqual([]);
    });
});

describe('a start that Docker does not answer', () => {
    it('is sent again', async () => {
        web({ running: false });
        hang('start');
        await api('start');
        answerAgain();
        await settle();
        expect(host.state()).toEqual({ web: true });
        expect(pending.names()).toEqual([]);
    });

    it('is not after a refusal, which the caller has been told', async () => {
        web({ running: false });
        host.fail = (args) => args[1] === 'start' && 'Error response from daemon: port is already allocated';
        expect(await api('start')).toContain('port');
        expect(pending.names()).toEqual([]);
    });

    it('is, after a refusal, if a restart has taken it down', async () => {
        web();
        host.fail = (args) => args[1] === 'start' && 'Error response from daemon: device busy';
        await api('restart');
        expect(host.state()).toEqual({ web: false });
        host.fail = () => null;
        await settle();
        expect(host.state()).toEqual({ web: true });
    });

    it('is tried only once a minute', async () => {
        web();
        host.fail = (args) => args[1] === 'start' && 'device busy';
        await api('restart');
        _setRetry();
        await settle();
        host.fail = () => null;
        await settle();
        expect(host.state()).toEqual({ web: false });
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
        await settle();
        expect(host.state()).toEqual({ web: true });
    });
});

describe('a removal that was given up on', () => {
    /** As a primary does it: stop, remove, create, all with the inspect from before. */
    const replaceUntilCreate = async (...hanging) => {
        web();
        const spec = inspectOf('web');
        await api('stop');
        hang(...hanging);
        await api('remove');
        return api('create', spec);
    };

    it.each([false, true])('is finished by the create that follows, or by the agent, restarted: %s', async (restarted) => {
        const result = await replaceUntilCreate('rm');
        expect(result.Id).toBeUndefined();
        expect(result.message).toContain('The agent goes on trying');
        expect(host.find('web').Id).toBe(id('a'));
        if (restarted) restartAgent();
        land();
        expect(host.state()).toEqual({});
        await settle();
        expect(host.state()).toEqual({ web: true });
        expect(host.find('web').Id).not.toBe(id('a'));
        expect(pending.names()).toEqual([]);
    });

    it('is asked for again by the create', async () => {
        web();
        const spec = inspectOf('web');
        hang('rm');
        await api('remove');
        answerAgain();
        expect((await api('create', spec)).Id).toHaveLength(64);
        expect(host.containers.map((c) => c.Id)).not.toContain(id('a'));
        // The first one, which Docker now gets to, is not for the new container
        await api('start');
        host.land();
        expect(host.state()).toEqual({ web: true });
    });

    it('was not sent if Docker could not say what it is for, and is then', async () => {
        const result = await replaceUntilCreate('rm', 'inspect');
        expect(result.message).toContain('goes on trying');
        expect(host.changes().filter((args) => args[1] === 'rm')).toEqual([]);
        answerAgain();
        host.find('web').Created = '2026-01-01T00:00:00Z';
        await settle();
        expect(host.state()).toEqual({ web: true });
        expect(host.find('web').Id).not.toBe(id('a'));
    });

    it('does not start one that was stopped', async () => {
        web({ running: false });
        const spec = inspectOf('web');
        hang('rm');
        await api('remove');
        await api('create', spec);
        land();
        await settle();
        expect(host.state()).toEqual({ web: false });
        expect(pending.names()).toEqual([]);
    });

    it('takes back a create that was asked for before it, and not one after it', async () => {
        web();
        const spec = inspectOf('web');
        let release;
        const held = actions.inOrder('web', () => new Promise((resolve) => { release = resolve; }));
        const steps = [api('remove'), new Promise((resolve) => { setTimeout(resolve, 20); }).then(() => api('create', spec))];
        await vi.waitFor(() => expect(pending.get('web')?.create).toBeDefined());
        release();
        await held;
        expect((await Promise.all(steps))[1].Id).toHaveLength(64);

        getDocker._setInstance({ createContainer: async () => { throw new Error('connect ECONNREFUSED'); } });
        await api('remove');
        await api('create', spec);
        expect(pending.isBusy('web')).toBe(true);
        await api('remove');
        expect(pending.names()).toEqual([]);
    });
});

describe('a create that Docker does not answer', () => {
    const spec = () => {
        web();
        const body = inspectOf('web');
        host.containers.length = 0;
        return body;
    };

    it.each([
        ['is started once it is there', true],
        ['is sent again if it never came', false],
    ])('%s', async (_, comes) => {
        const body = spec();
        update._setDelay(1, 20);
        getDocker._setInstance({ createContainer: () => new Promise(() => {}) });
        expect((await api('create', body)).message).toContain('did not answer');
        restartAgent();
        getDocker._setInstance({ createContainer: host.createContainer });
        if (comes) await host.createContainer({ _query: { name: 'web' }, _body: { Image: 'app:1', HostConfig: {}, NetworkingConfig: {} } });
        await settle();
        expect(host.state()).toEqual({ web: true });
        expect(pending.names()).toEqual([]);
        update._setDelay(1);
    });

    it('is off the record once Docker has refused it', async () => {
        const body = spec();
        getDocker._setInstance({ createContainer: async () => { throw Object.assign(new Error('invalid mount'), { statusCode: 400 }); } });
        expect((await api('create', body)).message).toBe('invalid mount');
        expect(pending.names()).toEqual([]);
    });

    it('stays on record if what was in its way has just gone', async () => {
        web();
        const body = inspectOf('web');
        const { createContainer } = host;
        getDocker._setInstance({ createContainer: (request) => createContainer(request).finally(() => { host.containers.length = 0; }) });
        expect((await api('create', body)).message).toContain('goes on trying');
        getDocker._setInstance({ createContainer });
        await settle();
        expect(host.state()).toEqual({ web: true });
    });

    it('starts an original that is still there, down', async () => {
        web();
        const body = inspectOf('web');
        await api('stop');
        expect((await api('create', body)).message).toContain('already in use');
        await settle();
        expect(host.state()).toEqual({ web: true });
        expect(host.find('web').Id).toBe(id('a'));
    });

    it('keeps its record from others, as it can hold secrets', async () => {
        const body = spec();
        getDocker._setInstance({ createContainer: async () => { throw new Error('connect ECONNREFUSED'); } });
        await api('create', body);
        expect(fs.statSync(pending.FILE).mode & 0o777).toBe(0o600);
        expect(logged()).toBe('');
    });
});

it('starts a new container whose caller has not waited for it', async () => {
    web();
    const body = JSON.parse(inspectOf('web').inspect)[0];
    host.containers.length = 0;
    const { postContainerCreate } = require('../../controllers/docker.js');
    const socket = { destroyed: false };
    host.onCreate = () => { socket.destroyed = true; };
    await postContainerCreate({ params_: { inspect: body }, socket }, { json: () => {}, status: () => {} });
    expect(host.state()).toEqual({ web: true });
});

describe('a prune between the steps of a primary', () => {
    const pull = () => api('pull', { name: 'app:1' });
    const later = (ms) => {
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + ms);
    };

    it('is held off from the pull until the new container is started, also over a restart of the agent', async () => {
        web();
        const spec = inspectOf('web');
        await pull();
        expect(await pruned()).toContain('app:1 was pulled');
        restartAgent();
        expect(await pruned()).toContain('app:1 was pulled');
        await api('stop');
        await api('remove');
        expect(await pruned()).toContain('held');
        await api('create', spec);
        expect(await pruned()).toContain('held: web');
        await api('start');
        expect(await pruned()).toBe('pruned');
    });

    it('is held off after a removal without a pull', async () => {
        web();
        await api('remove');
        expect(await pruned()).toContain('held: web');
    });

    it('is held off for a quarter of an hour after the last step', async () => {
        web();
        await pull();
        later(14 * 60_000);
        await api('stop');
        vi.restoreAllMocks();
        later(28 * 60_000);
        expect(await pruned()).toContain('held');
        vi.restoreAllMocks();
        later(30 * 60_000);
        expect(await pruned()).toBe('pruned');
        await settle();
        expect(fs.existsSync(pending.FILE)).toBe(false);
    });

    it('is not held off for ever by one step after another', async () => {
        web();
        await pull();
        const now = Date.now();
        vi.spyOn(Date, 'now');
        for (let minutes = 10; minutes <= 190; minutes += 10) {
            Date.now.mockReturnValue(now + minutes * 60_000);
            await api('stop');
        }
        expect(await pruned()).toBe('pruned');
    });

    it.each(['pull', 'create', 'remove'])('that runs already holds up a %s', async (action) => {
        web();
        const body = { pull: { name: 'app:1' }, create: inspectOf('web'), remove: { name: 'web' } }[action];
        t.calls.length = 0;
        let release;
        const running = pruned(() => new Promise((resolve) => { release = resolve; }));
        const step = api(action, body);
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        expect(host.changes()).toEqual([]);
        release();
        await Promise.all([running, step]);
        expect(host.changes().length).toBeGreaterThan(0);
    });
});

describe('the recovery', () => {
    it('undoes an update and settles the rest whatever the pulls task is set to', async () => {
        t.getDb().prepare("INSERT INTO settings (name, value) VALUES ('taskPullsDisabled', '1') ON CONFLICT (name) DO UPDATE SET value = '1'").run();
        web({ running: false });
        host.add('other', { id: id('c'), running: false });
        fs.writeFileSync(JOURNAL, JSON.stringify({ web: { committed: false, containers: [{ name: 'web', id: id('a'), wasRunning: true }] } }));
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        const stop = recovery.start(log);
        pending.startSent('other');
        vi.advanceTimersByTime(60_000);
        await vi.waitFor(() => expect(host.state()).toEqual({ web: true, other: true }));
        await update.recover(log);
        expect(fs.existsSync(JOURNAL)).toBe(false);
        stop();
        t.getDb().prepare("DELETE FROM settings WHERE name = 'taskPullsDisabled'").run();
    });
});

describe('the record', () => {
    it.each(['nope', '[]', 'null', '{"containers":[1],"holds":{"a":null}}'])('can be %s', async (text) => {
        fs.writeFileSync(pending.FILE, text);
        restartAgent();
        await settle();
        expect(await pruned()).toBe('pruned');
    });

    it('that cannot be written does not keep a container from being restarted', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        web();
        fs.mkdirSync(`${pending.FILE}.tmp`);
        try {
            hang('stop');
            await api('restart');
            land();
            await settle();
            expect(host.state()).toEqual({ web: true });
            expect(console.warn).toHaveBeenCalled();
        } finally {
            fs.rmdirSync(`${pending.FILE}.tmp`);
        }
    });

    it('works for any name', async () => {
        host.add('constructor', { id: id('d') });
        hang('stop');
        await api('restart', { name: 'constructor' });
        restartAgent();
        land();
        await settle();
        expect(host.state()).toEqual({ constructor: true });
    });
});
