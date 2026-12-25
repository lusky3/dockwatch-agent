// The agent finishes a restart and the undoing of an update that Docker gave no answer
// to, for ten minutes. It starts nothing else later on. host.hangs() makes a command go
// without an answer, and host.land() has Docker carry it out after all.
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
const getDocker = require('../../utils/docker.js');
const { runStreams } = require('../../utils/dockerCli.js');

const JOURNAL = path.join(t.dir, 'update-journal.json');
const PULLS_LOG = path.join(t.dir, 'logs', 'crons', 'pulls.log');
const NOTIFY_LOG = path.join(t.dir, 'logs', 'notifications');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const log = vi.fn();
const logged = () => log.mock.calls.flat().join('\n');
const pullsLog = () => (fs.existsSync(PULLS_LOG) ? fs.readFileSync(PULLS_LOG, 'utf8') : '');

let host;
beforeEach(() => {
    t.reset();
    log.mockClear();
    for (const file of [JOURNAL, PULLS_LOG, NOTIFY_LOG]) fs.rmSync(file, { force: true, recursive: true });
    t.fileStore.writeJsonFile('dependency', {});
    update._setDelay(1);
    actions._setRetryDelay(1);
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
const hang = (...commands) => { host.hangs = (args) => args[0] === 'container' && commands.includes(args[1]); };
const answerAgain = () => { host.hangs = () => false; };
/** The daemon does what it was asked, and then answers again. */
const land = () => { answerAgain(); host.land(); };
const api = async (action, body = { name: 'web' }) => (await t.post(`/api/docker/container/${action}`, body)).body.response?.result;
const later = (ms) => {
    const now = Date.now();
    vi.restoreAllMocks();
    vi.spyOn(Date, 'now').mockReturnValue(now + ms);
};
const restartAgent = () => pending._reload();
/** Everything the agent does later on. */
const recover = async () => {
    await recovery.finishRestarts(log);
    await update.recover(log);
};
const inspectOf = (name) => ({ inspect: JSON.stringify([host.find(name)]) });
const pruned = (command = async () => 'pruned') => prune.unlessUpdating(command, (reason) => `held: ${reason}`);
const down = (name) => { host.find(name).State.Running = false; };

/** An unanswered restart, through the API or by a job, or an unanswered stop of an update. */
const WAYS = [
    ['a restart through the API', async () => { hang('stop'); await api('restart'); }],
    ['a restart by a job', async () => { hang('restart'); await actions.restartWithDependencies('web'); }],
    ['an update', async () => { hang('stop'); await update.replaceContainer('web', { log }); }],
];

describe.each(WAYS)('%s without an answer', (way, begin) => {
    beforeEach(async () => {
        web();
        await begin();
        answerAgain();
        expect(host.state()).toEqual({ web: true });
    });

    it.each([false, true])('is finished when the stop comes, agent restarted: %s', async (restarted) => {
        await recover();
        expect(host.changes().filter((args) => args[1] === 'start').length).toBeLessThan(2);
        if (restarted) restartAgent();
        down('web');
        await recover();
        expect(host.state()).toEqual({ web: true });
        expect(pending.names()).toEqual([]);
        expect(update.unfinished()).toBe(false);
        // Once
        down('web');
        await recover();
        expect(host.state()).toEqual({ web: false });
    });

    it.each([[false, 11 * MINUTE], [true, 11 * MINUTE], [true, 30 * DAY]])('is not after ten minutes, only reported, agent restarted: %s', async (restarted, ms) => {
        await recover();
        down('web');
        if (restarted) restartAgent();
        later(ms);
        await recover();
        expect(host.state()).toEqual({ web: false });
        expect(logged() + pullsLog()).toMatch(/needs attention: web: .* is down, and is not started/);
        later(MINUTE);
        await recover();
        expect(host.state()).toEqual({ web: false });
        expect(pending.names()).toEqual([]);
        expect(update.unfinished()).toBe(false);
    });

    it('is reported after ten minutes if the stop has not come', async () => {
        await recover();
        later(11 * MINUTE);
        await recover();
        expect(logged() + pullsLog()).toMatch(/needs attention: web: .* still runs/);
        expect(update.unfinished()).toBe(false);
        expect(await pruned()).toBe('pruned');
    });

    it.each(['stop', 'kill', 'remove'])('is over once someone uses %s through the agent', async (action) => {
        await recover();
        await api(action);
        await recover();
        restartAgent();
        await recover();
        expect(host.state().web ?? false).toBe(false);
        expect(host.changes().at(-1)[1]).toBe(action === 'remove' ? 'rm' : action);
    });

    it('is over once someone stops it by ID while Docker does not say which that is', async () => {
        await recover();
        host.hangs = (args) => args[1] === 'inspect';
        await api('stop', { name: id('a') });
        answerAgain();
        await recover();
        expect(host.state()).toEqual({ web: false });
    });

    it('is over once someone has started it, whatever becomes of it', async () => {
        await recover();
        Object.assign(host.find('web').State, { Running: false, StartedAt: '2027-01-01T00:00:00Z' });
        await recover();
        expect(host.state()).toEqual({ web: false });
    });

    it('never starts another container of that name, nor the old one under another', async () => {
        await recover();
        down('web');
        host.find('web').Name = '/web-1';
        host.add('web', { id: id('f'), running: false });
        await recover();
        expect(host.state()).toEqual({ 'web-1': false, web: false });
        host.containers.shift();
        await recover();
        expect(host.state()).toEqual({ web: false });
    });

    it('holds off prunes and updates of it meanwhile', async () => {
        await recover();
        expect(await pruned()).toContain('unfinished');
        expect(await update.replaceContainer('web', { log })).toMatchObject({ status: 'failed', reason: expect.stringContaining('unfinished') });
    });
});

describe('an update without an answer to its stop', () => {
    it('keeps its journal until then, and gives those on its network that back', async () => {
        web();
        host.tags['dep:1'] = sha('1');
        host.add('dep', { id: id('b'), image: 'dep:1', network: `container:${id('a')}` });
        hang('stop');
        expect((await update.replaceContainer('web', { log })).reason).toContain('waiting for a stop');
        expect(update.unfinished()).toBe(true);
        land();
        await recover();
        expect(host.state()).toEqual({ web: true, dep: true });
        expect(Date.parse(host.find('dep').State.StartedAt)).toBeGreaterThan(Date.parse(host.find('web').State.StartedAt));
        expect(update.unfinished()).toBe(false);
    });

    it('is undone however late if the agent was cut off in it', async () => {
        web();
        hang('stop');
        let atStop;
        const { hangs } = host;
        host.hangs = (args) => {
            if (args[1] === 'stop') atStop = fs.readFileSync(JOURNAL, 'utf8');
            return hangs(args);
        };
        await update.replaceContainer('web', { log });
        fs.writeFileSync(JOURNAL, atStop);
        land();
        later(DAY);
        await recover();
        expect(host.state()).toEqual({ web: true });
        expect(update.unfinished()).toBe(false);
    });
});

describe('a restart', () => {
    it('that Docker completes itself is not touched', async () => {
        web();
        hang('restart');
        await actions.restartWithDependencies('web');
        land();
        t.calls.length = 0;
        await recover();
        expect(host.changes()).toEqual([]);
        expect(pending.names()).toEqual([]);
    });

    it('whose start gets no answer is finished', async () => {
        web();
        hang('start');
        await api('restart');
        expect(host.state()).toEqual({ web: false });
        // Docker still gives none
        await recover();
        answerAgain();
        await recover();
        expect(host.state()).toEqual({ web: true });
    });

    it.each([
        'port is already allocated',
        'container did not start: timeout: context deadline exceeded',
        'dial tcp 10.0.0.1:443: connect: connection refused',
        'No such container: web',
    ])('is over with a refused start: %s', async (reason) => {
        web();
        host.fail = (args) => args[1] === 'start' && `Error response from daemon: ${reason}`;
        expect(await api('restart')).toContain(reason);
        expect(pending.names()).toEqual([]);
        host.fail = () => null;
        await recover();
        expect(host.state()).toEqual({ web: false });
        expect(await pruned()).toBe('pruned');
    });

    it('is over with a refused start by a job', async () => {
        web();
        host.fail = (args) => {
            if (args[1] === 'restart') down('web');
            return ['restart', 'start'].includes(args[1]) && 'Error response from daemon: port is already allocated';
        };
        await actions.restartWithDependencies('web');
        host.fail = () => null;
        await recover();
        expect(host.state()).toEqual({ web: false });
    });

    it('is over, and reported, when the start that finishes it is refused', async () => {
        web();
        hang('stop');
        await api('restart');
        land();
        host.fail = (args) => args[1] === 'start' && 'Error response from daemon: port is already allocated';
        await recover();
        expect(logged()).toMatch(/needs attention: web: .*port is already allocated/);
        host.fail = () => null;
        await recover();
        expect(host.state()).toEqual({ web: false });
    });

    it('sends a notification for what it only reports', async () => {
        const db = t.getDb();
        db.prepare("INSERT OR IGNORE INTO notification_trigger (name) VALUES ('stateChange')").run();
        const trigger = db.prepare("SELECT id FROM notification_trigger WHERE name = 'stateChange'").get().id;
        db.prepare("INSERT INTO notification_link (name, platform_id, platform_parameters, trigger_ids) VALUES ('x', 99, '{}', ?)").run(JSON.stringify([trigger]));
        web();
        hang('stop');
        await api('restart');
        answerAgain();
        later(11 * MINUTE);
        await recover();
        await vi.waitFor(() => expect(fs.readFileSync(path.join(NOTIFY_LOG, 'notify.log'), 'utf8')).toContain('stateChange'));
        db.prepare('DELETE FROM notification_link').run();
    });

    it('that was started late names those on its network, and does not touch them', async () => {
        web();
        host.add('dep', { id: id('b'), network: `container:${id('a')}` });
        hang('stop');
        await api('restart');
        land();
        t.calls.length = 0;
        await recover();
        expect(host.changes()).toEqual([['container', 'start', id('a')]]);
        expect(logged()).toMatch(/needs attention: web: .*dep/);
    });

    it('is over after a Compose command through the agent', async () => {
        web();
        hang('stop');
        await api('restart');
        await t.get('/api/docker/compose/command?name=web&params=stop').catch(() => {});
        land();
        await recover();
        expect(host.state()).toEqual({ web: false });
    });

    it('is over although the record cannot be written', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        web();
        host.add('other', { id: id('c') });
        hang('stop');
        await api('restart');
        await api('restart', { name: 'other' });
        answerAgain();
        fs.mkdirSync(`${pending.FILE}.tmp`);
        await api('stop');
        fs.rmdirSync(`${pending.FILE}.tmp`);
        restartAgent();
        await recover();
        expect(host.state().web).toBe(false);
    });
});

describe('a create or removal that fails', () => {
    it.each([
        ['is refused', Object.assign(new Error('No such image: app:1'), { statusCode: 404 })],
        ['gets no answer', new Error('socket hang up')],
    ])('is not done later when it %s, only reported', async (_, error) => {
        web();
        const body = inspectOf('web');
        host.containers.length = 0;
        host.onCreate = () => { throw error; };
        expect(await api('create', body)).toEqual({ message: error.message, debug: { dependencyFile: null } });
        expect(pullsLog()).toContain(`needs attention: web: its create failed: ${error.message}`);
        host.onCreate = () => {};
        restartAgent();
        await recover();
        expect(host.state()).toEqual({});
    });

    it('leaves a stopped container alone that has the name', async () => {
        web({ running: false });
        const spec = JSON.parse(inspectOf('web').inspect);
        spec[0].State.Running = true;
        expect((await api('create', { inspect: JSON.stringify(spec) })).message).toBe('Conflict. The container name "/web" is already in use');
        await recover();
        expect(host.state()).toEqual({ web: false });
    });

    it('is reported for a removal, and not repeated', async () => {
        web();
        hang('rm');
        expect(await api('remove')).toContain('timed out');
        expect(pullsLog()).toContain('needs attention: web: its removal failed');
        answerAgain();
        t.calls.length = 0;
        await recover();
        expect(host.changes()).toEqual([]);
    });
});

describe('a prune between the steps of a primary', () => {
    it('is held off from the pull until the create, also over a restart of the agent', async () => {
        web();
        const spec = inspectOf('web');
        await api('pull', { name: 'app:1' });
        restartAgent();
        expect(await pruned()).toContain('app:1 was pulled');
        await api('stop');
        await api('remove');
        expect(await pruned()).toContain('held');
        expect(fs.readFileSync(pending.FILE, 'utf8')).not.toContain('Config');
        await api('create', spec);
        expect(await pruned()).toBe('pruned');
    });

    it.each(['pull', 'remove'])('is held off for half an hour at most after a %s', async (action) => {
        web();
        await api(action, { name: action === 'pull' ? 'app:1' : 'web' });
        later(29 * MINUTE);
        expect(await pruned()).toContain('held');
        later(2 * MINUTE);
        expect(await pruned()).toBe('pruned');
        await recover();
        expect(fs.existsSync(pending.FILE)).toBe(false);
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

describe('someone who takes a container down while the undoing of its update is blocked', () => {
    const BLOCKS = [
        ['the new one cannot be removed', () => { host.fail = (args) => args[1] === 'rm' && 'Error response from daemon: device busy'; }, () => { host.fail = () => null; }],
        ['Docker is away', () => { host.after = (args) => { if (args[1] === 'start') host.down = true; }; }, () => { host.after = () => {}; host.down = false; }],
    ];
    /** The new container is broken, and the old one still set aside. */
    const blocked = async (block) => {
        web();
        host.crashing.add('web');
        block();
        expect((await update.replaceContainer('web', { log })).reason).toContain('not restored yet');
        expect(host.containers.map((c) => c.Name)).toEqual(['/web-dwa-old', '/web']);
    };
    const expectBackAndDown = () => {
        expect(host.state()).toEqual({ web: false });
        expect(host.find('web').Id).toBe(id('a'));
        expect(update.unfinished()).toBe(false);
    };

    describe.each(BLOCKS)('as %s', (_, block, unblock) => {
        it.each(['stop', 'kill', 'remove'])('gets the old one back, down, after a %s', async (action) => {
            await blocked(block);
            await api(action);
            await recover();
            unblock();
            await recover();
            expectBackAndDown();
        });
    });

    it('is understood by the ID of the new one', async () => {
        await blocked(BLOCKS[0][1]);
        await api('stop', { name: host.find('web').Id });
        BLOCKS[0][2]();
        await recover();
        expectBackAndDown();
    });

    it('is understood by the start of an ID while Docker does not say which that is', async () => {
        await blocked(BLOCKS[0][1]);
        host.hangs = (args) => args[1] === 'inspect';
        await api('stop', { name: id('a').slice(0, 12) });
        host.hangs = () => false;
        BLOCKS[0][2]();
        await recover();
        expectBackAndDown();
    });

    it.each(['stop', 'kill', 'remove'])('has the %s carried out although the journal cannot be written', async (action) => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await blocked(BLOCKS[0][1]);
        fs.mkdirSync(`${JOURNAL}.tmp`);
        t.calls.length = 0;
        try {
            expect((await t.post(`/api/docker/container/${action}`, { name: 'web' })).status).toBe(200);
        } finally {
            fs.rmdirSync(`${JOURNAL}.tmp`);
        }
        expect(host.changes()).toHaveLength(1);
        expect(console.warn).toHaveBeenCalled();
        BLOCKS[0][2]();
        await recover();
        expectBackAndDown();
    });

    it.each(['stop', 'down', '-p shop kill', 'up -d --remove-orphans'])('can use Compose for that: %s', async (command) => {
        await blocked(BLOCKS[0][1]);
        await t.get(`/api/docker/compose/command?name=web&params=${encodeURIComponent(command)}`);
        BLOCKS[0][2]();
        await recover();
        expectBackAndDown();
    });

    it('does not do so with a Compose command that only looks', async () => {
        await blocked(BLOCKS[0][1]);
        await t.get('/api/docker/compose/command?name=web&params=ps');
        BLOCKS[0][2]();
        await recover();
        expect(host.state()).toEqual({ web: true });
        expect(host.find('web').Id).toBe(id('a'));
    });

    it('is kept on record when an update that runs writes its own entries', async () => {
        await blocked(BLOCKS[0][1]);
        const { fail } = host;
        // Compose does not wait for the turn: it comes as the undoing is about to fail and write
        let asked;
        host.fail = (args) => {
            if (args[1] === 'rm') asked ??= t.get('/api/docker/compose/command?name=web&params=stop');
            return fail(args);
        };
        await recover();
        await asked;
        await recover();
        expect(JSON.parse(fs.readFileSync(JOURNAL, 'utf8')).web.containers[0].leaveDown).toBe(true);
        BLOCKS[0][2]();
        await recover();
        expectBackAndDown();
    });

    it('is not remembered for a later update', async () => {
        await blocked(BLOCKS[0][1]);
        await api('stop');
        BLOCKS[0][2]();
        await recover();
        await api('start');
        expect((await update.replaceContainer('web', { log })).status).toBe('failed');
        expect(host.state()).toEqual({ web: true });
    });
});

it('undoes an update whatever the pulls task is set to', async () => {
    t.getDb().prepare("INSERT INTO settings (name, value) VALUES ('taskPullsDisabled', '1') ON CONFLICT (name) DO UPDATE SET value = '1'").run();
    web({ running: false });
    fs.writeFileSync(JOURNAL, JSON.stringify({ web: { committed: false, containers: [{ name: 'web', id: id('a'), wasRunning: true }] } }));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const stop = recovery.start(log);
    vi.advanceTimersByTime(MINUTE);
    await vi.waitFor(() => expect(update.unfinished()).toBe(false));
    expect(host.state()).toEqual({ web: true });
    stop();
    t.getDb().prepare("DELETE FROM settings WHERE name = 'taskPullsDisabled'").run();
});

describe('the record', () => {
    it.each([
        'nope', '[]', 'null',
        '{"restarts":{"web":{}},"holds":{"a":{}}}',
        JSON.stringify({ restarts: { web: { id: 'web', since: Date.now() } } }),
        JSON.stringify({ containers: { web: { stops: 0, wanted: true, id: id('a'), since: Date.now(), create: { inspect: { Config: { Env: ['A=secret'] } }, start: true }, removal: { id: id('a') } } } }),
    ])('is deleted if it has nothing that is known, without acting on it: %s', async (text) => {
        web({ running: false });
        fs.writeFileSync(pending.FILE, text);
        restartAgent();
        await recover();
        expect(host.state()).toEqual({ web: false });
        expect(host.changes()).toEqual([]);
        expect(fs.existsSync(pending.FILE)).toBe(false);
        expect(await pruned()).toBe('pruned');
    });

    it('works for any name', async () => {
        host.add('constructor', { id: id('d') });
        hang('stop');
        await api('restart', { name: 'constructor' });
        restartAgent();
        land();
        await recover();
        expect(host.state()).toEqual({ constructor: true });
    });
});

it.each([
    [{ timedOut: true }, true],
    [{ code: 1, stderr: 'error during connect: Post "http://...": EOF' }, true],
    [{ code: 1, stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.' }, true],
    [{ code: 1, stderr: 'Error response from daemon: timed out: Cannot connect to the Docker daemon' }, false],
    [{ code: 1, stderr: 'permission denied' }, false],
    [{}, false],
])('takes %j for no answer: %s', async (result, expected) => {
    t.docker(() => result);
    expect((await runStreams(['ps'])).noAnswer).toBe(expected);
});
