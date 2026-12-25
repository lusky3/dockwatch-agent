// What becomes of a stop or start that Docker gave no answer to. The agent finishes the
// undoing of its own update, for ten minutes. It starts nothing else later on, and reports what
// is left down. host.hangs() makes a command go without an answer, and host.land() has Docker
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
const getDocker = require('../../utils/docker.js');
const { runStreams } = require('../../utils/dockerCli.js');
const { writeRecord } = require('../../utils/fileStore.js');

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
    actions.unanswered.clear();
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
    const running = performance.now();
    vi.restoreAllMocks();
    vi.spyOn(Date, 'now').mockReturnValue(now + ms);
    vi.spyOn(performance, 'now').mockReturnValue(running + ms);
};
const restartAgent = () => {
    pending._reload();
    actions.unanswered.clear();
};
/** Everything the agent does later on. */
const recover = async () => {
    await recovery.checkAll(log);
    await update.recover(log);
};
const starts = () => host.changes().filter((args) => args[1] === 'start').length;
const attention = () => (logged() + pullsLog()).match(/needs attention: .*/g) ?? [];
const inspectOf = (name) => ({ inspect: JSON.stringify([host.find(name)]) });
const pruned = (command = async () => 'pruned') => prune.unlessUpdating(command, (reason) => `held: ${reason}`);
const down = (name) => { host.find(name).State.Running = false; };

describe('an update whose stop gets no answer', () => {
    beforeEach(async () => {
        web();
        hang('stop');
        await update.replaceContainer('web', { log });
        answerAgain();
        expect(host.state()).toEqual({ web: true });
    });

    it.each([false, true])('is undone when the stop comes, agent restarted: %s', async (restarted) => {
        await recover();
        if (restarted) restartAgent();
        down('web');
        await recover();
        expect(host.state()).toEqual({ web: true });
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
        await recover();
        expect(host.state()).toEqual({ web: false });
        expect(attention()).toEqual([expect.stringMatching(/web: .* is down, and is not started/)]);
        expect(update.unfinished()).toBe(false);
    });

    it('is not started either if the notification fails', async () => {
        await recover();
        down('web');
        later(11 * MINUTE);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        t.getDb().exec('ALTER TABLE container_settings RENAME TO away');
        try {
            await recover();
            await recover();
        } finally {
            t.getDb().exec('ALTER TABLE away RENAME TO container_settings');
        }
        expect(host.state()).toEqual({ web: false });
        expect(attention()).toHaveLength(1);
        expect(update.unfinished()).toBe(false);
    });

    it('is reported after ten minutes if the stop has not come', async () => {
        await recover();
        later(11 * MINUTE);
        await recover();
        expect(attention()).toEqual([expect.stringMatching(/web: .* still runs/)]);
        expect(update.unfinished()).toBe(false);
        expect(await pruned()).toBe('pruned');
    });

    it.each(['stop', 'kill', 'remove'])('is over once someone uses %s through the agent', async (action) => {
        await recover();
        await api(action);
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

    it('holds off prunes and updates of it meanwhile', async () => {
        await recover();
        expect(await pruned()).toContain('unfinished');
        expect(await update.replaceContainer('web', { log })).toMatchObject({ status: 'failed', reason: expect.stringContaining('unfinished') });
    });
});

describe('the journal of an update whose stop gets no answer', () => {
    it('is kept until it comes, and those on its network get that back', async () => {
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

/** What can leave a container down that is to run, after Docker gave no answer. */
const STOPS = [
    ['a restart through the API', async () => { hang('stop'); await api('restart'); }],
    ['a restart by a job', async () => { hang('restart'); await actions.restartWithDependencies('web'); }],
    ['a stop and a start through the API', async () => { hang('stop'); await api('stop'); await api('start'); }],
    ['a restart of which Docker says nothing at all', async () => {
        host.hangs = (args) => args[1] !== 'start';
        await api('restart');
    }],
];

describe.each(STOPS)('%s without an answer to the stop', (way, begin) => {
    beforeEach(async () => {
        web();
        await begin();
        answerAgain();
        await recover();
        expect(host.state()).toEqual({ web: true });
        expect(attention()).toEqual([]);
        t.calls.length = 0;
    });

    it('is reported once when the stop comes, and never started', async () => {
        down('web');
        await recover();
        await recover();
        later(11 * MINUTE);
        await recover();
        expect(attention()).toEqual([expect.stringMatching(/web: it is down after/)]);
        expect(host.changes()).toEqual([]);
        expect(host.state()).toEqual({ web: false });
    });

    it('is reported when Docker says nothing for ten minutes', async () => {
        host.down = true;
        await recover();
        expect(attention()).toEqual([]);
        later(11 * MINUTE);
        await recover();
        await recover();
        expect(attention()).toEqual([expect.stringMatching(/web: .*may be down/)]);
        expect(host.changes()).toEqual([]);
    });

    it('is reported when the stop has not come after ten minutes', async () => {
        later(11 * MINUTE);
        await recover();
        await recover();
        expect(attention()).toEqual([expect.stringMatching(/web: .*the stop can still come/)]);
    });

    it.each(['stop', 'kill', 'remove'])('is of no interest after a %s through the agent', async (action) => {
        await api(action);
        await recover();
        later(11 * MINUTE);
        await recover();
        expect(attention()).toEqual([]);
    });

    it('holds off neither prunes nor updates', async () => {
        expect(await pruned()).toBe('pruned');
        expect((await update.replaceContainer('web', { log })).status).toBe('updated');
        await recover();
        expect(attention()).toEqual([]);
    });
});

describe('a restart whose stop comes right before an update of the container', () => {
    const replaced = async () => {
        down('web');
        expect((await update.replaceContainer('web', { log })).status).toBe('updated');
        expect(host.state()).toEqual({ web: false });
        expect(host.find('web').Id).not.toBe(id('a'));
        t.calls.length = 0;
    };

    it.each(STOPS)('is reported once for the new container, which is not started: %s', async (way, begin) => {
        web();
        await begin();
        answerAgain();
        await replaced();
        await recover();
        await recover();
        expect(attention()).toEqual([expect.stringMatching(/web: it is down after/)]);
        expect(host.changes()).toEqual([]);
        expect(host.state()).toEqual({ web: false });
    });

    it('is reported once Docker answers again', async () => {
        web();
        await STOPS[0][1]();
        answerAgain();
        await replaced();
        host.hangs = (args) => args.includes('web');
        await recover();
        expect(attention()).toEqual([]);
        answerAgain();
        await recover();
        expect(attention()).toHaveLength(1);
    });

    it('is not reported if someone has started the new one', async () => {
        web();
        await STOPS[0][1]();
        answerAgain();
        await replaced();
        await api('start');
        await recover();
        down('web');
        await recover();
        expect(attention()).toEqual([]);
    });

    it('is not reported if the container was to be down', async () => {
        web();
        hang('stop');
        await api('stop');
        answerAgain();
        await replaced();
        await recover();
        expect(attention()).toEqual([]);
    });

    it('is not reported for one that a primary removes and creates again, which starts it itself', async () => {
        web();
        await STOPS[0][1]();
        answerAgain();
        down('web');
        const spec = inspectOf('web');
        await api('remove');
        await api('create', spec);
        await recover();
        expect(attention()).toEqual([]);
    });
});

describe('a restart', () => {
    it('that Docker completes itself is not reported', async () => {
        web();
        hang('restart');
        await actions.restartWithDependencies('web');
        land();
        await recover();
        later(11 * MINUTE);
        await recover();
        expect(attention()).toEqual([]);
    });

    it.each(['restart', 'start'])('whose start gets no answer is reported if the container stays down: %s', async (action) => {
        web({ running: action === 'restart' });
        hang('start');
        await api(action);
        answerAgain();
        t.calls.length = 0;
        await recover();
        expect(attention()).toEqual([expect.stringMatching(/web: it is down after/)]);
        expect(host.changes()).toEqual([]);
    });

    it('whose start comes late is not reported', async () => {
        web();
        hang('start');
        await api('restart');
        land();
        await recover();
        down('web');
        await recover();
        expect(attention()).toEqual([]);
    });

    it('whose start is refused is answered with that, and not repeated', async () => {
        web();
        host.fail = (args) => args[1] === 'start' && 'Error response from daemon: port is already allocated';
        expect(await api('restart')).toContain('port is already allocated');
        host.fail = () => null;
        await recover();
        expect(host.state()).toEqual({ web: false });
        expect(starts()).toBe(1);
    });

    it('sends a notification for what it reports', async () => {
        const db = t.getDb();
        db.prepare("INSERT OR IGNORE INTO notification_trigger (name) VALUES ('stateChange')").run();
        const trigger = db.prepare("SELECT id FROM notification_trigger WHERE name = 'stateChange'").get().id;
        db.prepare("INSERT INTO notification_link (name, platform_id, platform_parameters, trigger_ids) VALUES ('x', 99, '{}', ?)").run(JSON.stringify([trigger]));
        web();
        hang('stop');
        await api('restart');
        land();
        await recover();
        await vi.waitFor(() => expect(fs.readFileSync(path.join(NOTIFY_LOG, 'notify.log'), 'utf8')).toContain('stateChange'));
        db.prepare('DELETE FROM notification_link').run();
    });

    it('is looked after by a timer', async () => {
        web();
        hang('stop');
        await api('restart');
        land();
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        const stop = recovery.start(log);
        vi.advanceTimersByTime(15_000);
        await vi.waitFor(() => expect(attention()).toHaveLength(1));
        stop();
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

    it('is understood by the start of the ID of the new one while Docker does not say which that is', async () => {
        await blocked(BLOCKS[0][1]);
        const isNew = host.find('web').Id.slice(0, 63);
        host.hangs = (args) => args[1] === 'inspect';
        await api('stop', { name: isNew });
        host.hangs = () => false;
        BLOCKS[0][2]();
        await recover();
        expectBackAndDown();
    });

    it.each([false, true])('is not taken for someone who stops another, whose name is the start of its ID, Docker silent: %s', async (silent) => {
        await blocked(BLOCKS[0][1]);
        host.add('aaaa', { id: id('b') });
        if (silent) {
            // On record too, so the name says enough
            const journal = JSON.parse(fs.readFileSync(JOURNAL, 'utf8'));
            fs.writeFileSync(JOURNAL, JSON.stringify({ ...journal, aaaa: { committed: false, containers: [{ name: 'aaaa', id: id('b'), wasRunning: true }] } }));
            host.hangs = (args) => args[1] === 'inspect';
        }
        await api('stop', { name: 'aaaa' });
        host.hangs = () => false;
        BLOCKS[0][2]();
        await recover();
        expect(host.state()).toEqual({ web: true, aaaa: false });
    });

    it('is heeded between two attempts to start the old one', async () => {
        web();
        host.crashing.add('web');
        let attempts = 0;
        host.fail = (args) => {
            if (args[1] !== 'start' || host.find('web')?.Id !== id('a')) return null;
            attempts += 1;
            update.leaveAllDown();
            return 'Error response from daemon: port is already allocated';
        };
        await update.replaceContainer('web', { log });
        expect(attempts).toBe(1);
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
        JSON.stringify({ restarts: { web: { id: id('a'), startedAt: '2026-01-01T00:00:00Z', since: Date.now(), stopped: true } }, holds: {} }),
        JSON.stringify({ containers: { web: { stops: 0, wanted: true, id: id('a'), since: Date.now(), create: { inspect: { Config: { Env: ['A=secret'] } }, start: true }, removal: { id: id('a') } } } }),
    ])('is deleted if it has nothing that is known, without acting on it: %s', async (text) => {
        web({ running: false });
        fs.writeFileSync(pending.FILE, text);
        restartAgent();
        pending.load();
        await recover();
        expect(host.state()).toEqual({ web: false });
        expect(host.changes()).toEqual([]);
        expect(fs.existsSync(pending.FILE)).toBe(false);
        expect(await pruned()).toBe('pruned');
    });

    it('loses only the restarts of an earlier version', () => {
        fs.writeFileSync(pending.FILE, JSON.stringify({ restarts: { web: { id: id('a'), since: 1 } }, holds: { 'app:1': 5, constructor: 6 } }));
        restartAgent();
        pending.load();
        expect(JSON.parse(fs.readFileSync(pending.FILE, 'utf8'))).toEqual({ holds: { 'app:1': 5, constructor: 6 } });
    });

    it('has its removal flushed to the disk', () => {
        const file = path.join(t.dir, 'x.json');
        writeRecord(file, { a: 1 });
        const flush = vi.spyOn(fs, 'fsyncSync');
        writeRecord(file, null);
        expect(fs.existsSync(file)).toBe(false);
        expect(flush).toHaveBeenCalledTimes(1);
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
