import { createRequire } from 'module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadApp } from '../helpers/app.mjs';
import { fakeHost, id, sha } from '../helpers/host.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const update = require('../../jobs/update.js');
const pulls = require('../../jobs/pulls.js');
const registry = require('../../utils/registry.js');
const { JOBS, SCHEDULES } = require('../../utils/schedule.js');
const { getContainerRow } = require('../../utils/settings.js');

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const OLD = sha('1');
const NEW = sha('2');
const LOCAL = sha('a');
const REMOTE = sha('b');
const JOURNAL = path.join(t.dir, 'update-journal.json');

const log = vi.fn();
const logged = () => log.mock.calls.flat().join('\n');
const at = (hour, minute) => new Date(2026, 0, 5, hour, minute);
const NOW = at(2, 0);
const run = (now = NOW, settings = {}) => pulls.run({ now, settings, log });

let host;
/** What the registry answers per image: {digest, created} or {error}. */
let answers;
let asked;

const addRow = (name, fields = {}) => {
    const row = { hash: md5(name), updates: 1, frequency: '0 2 * * *', minAge: 0, autoRestart: 0, autoRestartFrequency: '0 2 * * *', disableNotifications: 0, ...fields };
    t.getDb().prepare(`INSERT INTO container_settings (${Object.keys(row)}) VALUES (${Object.keys(row).map((k) => `@${k}`)})`).run(row);
};
/** A container with an update waiting at the registry. */
function outdated(name, { image = `${name}:1`, char = 'a', imageId = OLD, ...fields } = {}, row = {}) {
    host.tags[image] ??= imageId;
    host.remote[image] = NEW;
    answers[image] ??= { digest: REMOTE, days: 30 };
    addRow(name, row);
    return host.add(name, { id: id(char), image, imageId, ...fields });
}
const pullFile = () => t.fileStore.readJsonFile('pull');
const replaced = (name) => Boolean(host.find(name).isNew);
const available = (...entries) => ({ trigger: 'updates', payload: { event: 'updates', available: entries } });

beforeEach(() => {
    t.reset();
    log.mockClear();
    fs.rmSync(JOURNAL, { force: true });
    t.fileStore.writeJsonFile('dependency', {});
    t.fileStore.writeJsonFile('pull', {});
    t.getDb().prepare('DELETE FROM container_settings').run();
    update._setDelay(1);
    pulls._reset();
    require('../../utils/containerActions.js')._setRetryDelay(1);
    host = fakeHost(t);
    answers = {};
    asked = [];
    host.image(OLD, { RepoDigests: [`app@${LOCAL}`], Config: { Labels: { 'org.opencontainers.image.version': '1.0' } } });
    host.image(NEW, { RepoDigests: [`app@${REMOTE}`], Config: { Labels: { 'org.opencontainers.image.version': '2.0' } } });
    registry._setExec((file, args, opts, callback) => {
        const ref = args.at(-1);
        asked.push(args);
        const answer = answers[ref] ?? answers[Object.keys(answers).find((image) => ref.startsWith(`${image.split(':')[0]}@`))];
        if (!answer || answer.error) return callback(Object.assign(new Error('failed'), { code: 1 }), 'x', answer?.error ?? 'not found');
        if (args[1] === 'digest') return callback(null, answer.digest, '');
        if (answer.days === undefined) return callback(null, 'no config', '');
        return callback(null, JSON.stringify({ created: new Date(Date.now() - answer.days * 86_400_000 - 1000) }), '');
    });
});
afterAll(() => registry._setExec());

it('is registered with the scheduler', () => {
    expect(JOBS.find((job) => job.name === 'pulls')).toMatchObject({ ...SCHEDULES.pulls, run: pulls.run });
});

describe('checking for updates', () => {
    it('updates an outdated container and reports it under its own trigger', async () => {
        outdated('web');
        expect(await run()).toEqual({ notifications: [{ trigger: 'updated', payload: { event: 'updates', updated: [{
            container: 'web', image: 'library/web:1',
            pre: { digest: 'a'.repeat(64), version: '1.0' }, post: { digest: 'b'.repeat(64), version: '2.0' },
        }] } }] });
        expect(replaced('web')).toBe(true);
        expect(pullFile()).toEqual({ [md5('web')]: { checked: expect.any(Number), name: 'web', regctlDigest: REMOTE, imageDigest: REMOTE } });
        expect(pullFile()[md5('web')].checked).toBeLessThan(1e11);
    });

    it('leaves an up to date container alone', async () => {
        outdated('web');
        answers['web:1'].digest = LOCAL;
        host.images[OLD].RepoDigests = [`app@${sha('c')}`, `mirror/app@${LOCAL}`, `other/app@${sha('d')}`];
        expect(await run()).toEqual({ notifications: [] });
        expect(host.changes()).toEqual([]);
        expect(pullFile()[md5('web')]).toMatchObject({ regctlDigest: LOCAL, imageDigest: LOCAL });
    });

    it('only notifies with updates: 2', async () => {
        outdated('web', {}, { updates: 2 });
        expect(await run()).toEqual({ notifications: [available({ container: 'web', minAge: 0, age: 30 })] });
        expect(host.changes()).toEqual([]);
        expect(pullFile()[md5('web')]).toMatchObject({ regctlDigest: REMOTE, imageDigest: LOCAL });
    });

    it('only writes the pull file with updates: 3', async () => {
        outdated('web', {}, { updates: 3 });
        expect(await run()).toEqual({ notifications: [] });
        expect(host.changes()).toEqual([]);
        expect(pullFile()[md5('web')]).toBeDefined();
    });

    it('does nothing with updates: 0', async () => {
        outdated('web', {}, { updates: 0 });
        expect(await run()).toEqual({ notifications: [] });
        expect(asked).toEqual([]);
    });

    it('reports updated and available containers separately, and none that are muted', async () => {
        outdated('web');
        outdated('db', { char: 'b' }, { updates: 2 });
        outdated('quiet', { char: 'c' }, { updates: 2, disableNotifications: 1 });
        outdated('silent', { char: 'd' }, { disableNotifications: 1 });
        const { notifications } = await run();
        expect(notifications.map((n) => [n.trigger, Object.keys(n.payload), Object.values(n.payload)[1].map((c) => c.container)]))
            .toEqual([['updated', ['event', 'updated'], ['web']], ['updates', ['event', 'available'], ['db']]]);
        expect(replaced('silent')).toBe(true);
    });

    it.each(['0', 'false'])('reads %j as off', async (off) => {
        outdated('web', {}, { updates: 2, disableNotifications: off, autoRestart: off });
        expect((await run()).notifications).toHaveLength(1);
        expect(host.changes()).toEqual([]);
    });

    it('updates every container of an updated image, asking the registry once', async () => {
        outdated('one', { image: 'app:1' });
        outdated('two', { image: 'app:1', char: 'b' });
        await run();
        expect([replaced('one'), replaced('two')]).toEqual([true, true]);
        expect(asked.filter((args) => args[1] === 'digest')).toHaveLength(1);
        expect(host.images[OLD]).toBeUndefined();
    });

    // The containerd image store drops the digest of an image that lost its tag
    it('updates a container whose image lost its digest to a newer pull', async () => {
        outdated('web');
        host.images[OLD].RepoDigests = [];
        host.tags['web:1'] = NEW;
        await run();
        expect(replaced('web')).toBe(true);
    });

    it.each([
        ['built locally', () => { host.images[OLD].RepoDigests = []; }],
        ['given by its ID', () => { host.find('web').Config.Image = OLD; }],
    ])('skips an image %s', async (_, change) => {
        outdated('web');
        change();
        expect(await run()).toEqual({ notifications: [] });
        expect(asked).toEqual([]);
        expect(host.changes()).toEqual([]);
        expect(pullFile()).toEqual({});
    });

    it('changes nothing when the registry rejects, and logs the image without the login', async () => {
        const before = { [md5('web')]: { checked: 1, name: 'web', regctlDigest: LOCAL, imageDigest: LOCAL } };
        t.fileStore.writeJsonFile('pull', before);
        outdated('web');
        answers['web:1'] = { error: 'unauthorized https://me:hunter2@host/' };
        expect(await run()).toEqual({ notifications: [] });
        expect(pullFile()).toEqual(before);
        expect(host.changes()).toEqual([]);
        expect(logged()).toContain('web:1');
        expect(logged()).not.toContain('hunter2');
    });

    it('keeps what others wrote to the pull file', async () => {
        t.fileStore.writeJsonFile('pull', { other: { name: 'other' } });
        outdated('web');
        await run();
        expect(Object.keys(pullFile())).toEqual(['other', md5('web')]);
    });

    it.each(['[]', '"x"', 'null'])('replaces a pull file of %s', async (contents) => {
        t.fileStore.writeJsonFile('pull', contents);
        outdated('web', {}, { updates: 3 });
        await run();
        expect(Object.keys(pullFile())).toEqual([md5('web')]);
    });
});

describe('an automatic update that is only reported', () => {
    const expectOnlyReported = async (settings, age = 30, minAge = 0) => {
        expect(await run(NOW, settings)).toEqual({ notifications: [available({ container: 'web', minAge, age })] });
        expect(host.changes()).toEqual([]);
        expect(pullFile()[md5('web')]).toMatchObject({ regctlDigest: REMOTE, imageDigest: LOCAL });
    };

    it('below the minimum age', async () => {
        outdated('web', {}, { minAge: 7 });
        answers['web:1'].days = 2;
        await expectOnlyReported({}, 2, 7);
    });

    it('is applied at the minimum age', async () => {
        outdated('web', {}, { minAge: 7 });
        answers['web:1'].days = 7;
        await run();
        expect(replaced('web')).toBe(true);
    });

    describe('when the tag moved on between the check and the pull', () => {
        const LATER = sha('3');
        const moved = (days) => {
            outdated('web', {}, { minAge: 7 });
            host.image(LATER, { RepoDigests: [`app@${sha('c')}`], ...(days !== undefined && { Created: new Date(Date.now() - days * 86_400_000 - 1000).toISOString() }) });
            host.remote['web:1'] = LATER;
        };

        it.each([['too young', 2, 2], ['of unknown age', undefined, 0]])('to an image %s', async (_, days, age) => {
            moved(days);
            expect(await run()).toEqual({ notifications: [available({ container: 'web', minAge: 7, age })] });
            expect(replaced('web')).toBe(false);
            expect(host.changes()).toEqual([['image', 'pull', 'web:1']]);
        });

        it('is applied if that one is old enough, and its own digest recorded', async () => {
            moved(8);
            const { notifications } = await run();
            expect(notifications[0].payload.updated[0].post.digest).toBe('c'.repeat(64));
            expect(pullFile()[md5('web')]).toMatchObject({ regctlDigest: sha('c'), imageDigest: sha('c') });
        });
    });

    it('when a minimum age is set and the age is not known', async () => {
        outdated('web', {}, { minAge: 7 });
        delete answers['web:1'].days;
        await expectOnlyReported({}, 0, 7);
    });

    it('for the skip list, unless overridden', async () => {
        outdated('web', { image: 'nginx:1' });
        await expectOnlyReported({});
        pulls._reset();
        const override = (value) => t.getDb().prepare("UPDATE settings SET value = ? WHERE name = 'overrideBlacklist'").run(value);
        override('1');
        try {
            await run(NOW, { overrideBlacklist: '1' });
        } finally {
            override('');
        }
        expect(replaced('web')).toBe(true);
    });

    it('for a dockwatch image, even with the skip list overridden', async () => {
        outdated('web', { image: 'ghcr.io/notifiarr/dockwatch:main' });
        await expectOnlyReported({ overrideBlacklist: '1' });
    });

    it('for the agent itself, even with the skip list overridden', async () => {
        outdated('web', { labels: { 'org.opencontainers.image.title': 'Dockwatch Agent' } }, { autoRestart: 1 });
        await expectOnlyReported({ overrideBlacklist: '1' });
    });

    it('for an AutoRemove container', async () => {
        outdated('web', { AutoRemove: true });
        await expectOnlyReported({});
    });

    it('when a dependent is an AutoRemove container', async () => {
        outdated('web');
        host.add('dep', { id: id('d'), network: `container:${id('a')}`, AutoRemove: true });
        await expectOnlyReported({});
    });

    it('for a paused container', async () => {
        outdated('web').State.Paused = true;
        await expectOnlyReported({});
    });

    it.each([
        ['updates is 2', { updates: 2 }, true],
        ['updates is 0', { updates: 0 }, false],
        ['the minimum age is above it', { minAge: 90 }, true],
    ])('when the row changed during the check so that %s', async (_, change, reports) => {
        outdated('web');
        host.after = (args) => {
            if (args[0] !== 'ps' || !asked.length) return;
            for (const [key, value] of Object.entries(change)) t.getDb().prepare(`UPDATE container_settings SET ${key} = ?`).run(value);
        };
        expect((await run()).notifications).toHaveLength(reports ? 1 : 0);
        expect(host.changes()).toEqual([]);
    });

    describe('when it is changed after the check,', () => {
        const setRow = (fields) => {
            for (const [key, value] of Object.entries(fields)) t.getDb().prepare(`UPDATE container_settings SET ${key} = ?`).run(value);
        };
        const setSetting = (name, value) => t.getDb().prepare('UPDATE settings SET value = ? WHERE name = ?').run(value, name);
        afterEach(() => {
            setSetting('taskPullsDisabled', '0');
            setSetting('overrideBlacklist', '');
        });

        const PULLED = (args) => args[0] === 'image' && args[1] === 'pull';
        // The last look at a container before the first is stopped
        const LAST = (args) => args[0] === 'container' && args[1] === 'inspect' && args[2] === 'web-dwa-old';
        const change = (when, fn) => {
            let done = false;
            host.after = (args) => {
                if (done || !when(args)) return;
                done = true;
                fn();
            };
            const { fail } = host;
            // An inspect of something that is not there does not succeed
            host.fail = (args) => {
                host.after(args);
                return fail(args);
            };
        };
        const expectHeld = async (settings) => {
            const { notifications } = await run(NOW, settings);
            expect(host.changes()).toEqual([['image', 'pull', host.find('web').Config.Image]]);
            expect(host.state()).toEqual({ web: true });
            expect(fs.existsSync(JOURNAL)).toBe(false);
            expect(pullFile()[md5('web')]).toMatchObject({ regctlDigest: REMOTE, imageDigest: LOCAL });
            return notifications;
        };

        describe.each([['during the pull', PULLED], ['while the replacement is prepared', LAST]])('%s,', (_, when) => {
            it.each([
                ['to notify only', { updates: 2 }, [{ minAge: 0, age: 30 }]],
                ['to record only', { updates: 3 }, []],
                ['to off', { updates: 0 }, []],
                ['to a higher minimum age', { minAge: 90 }, [{ minAge: 90, age: 30 }]],
                ['to notify only, muted', { updates: 2, disableNotifications: 1 }, []],
            ])('%s', async (__, fields, reported) => {
                outdated('web');
                change(when, () => setRow(fields));
                expect(await expectHeld()).toEqual(reported.length ? [available({ container: 'web', ...reported[0] })] : []);
                expect(logged()).toContain('web: held');
            });

            it('by removing its settings', async () => {
                outdated('web');
                change(when, () => t.getDb().prepare('DELETE FROM container_settings').run());
                expect(await expectHeld()).toEqual([]);
            });

            it('by turning the whole task off', async () => {
                outdated('web');
                change(when, () => setSetting('taskPullsDisabled', '1'));
                expect(await expectHeld()).toHaveLength(1);
            });

            it('by turning the skip list back on', async () => {
                outdated('web', { image: 'nginx:1' });
                setSetting('overrideBlacklist', '1');
                change(when, () => setSetting('overrideBlacklist', ''));
                expect(await expectHeld({ overrideBlacklist: '1' })).toHaveLength(1);
            });
        });

        it('for a container whose turn has not come yet', async () => {
            outdated('one');
            outdated('two', { char: 'b' });
            change(PULLED, () => setSetting('taskPullsDisabled', '1'));
            await run();
            expect([replaced('one'), replaced('two')]).toEqual([false, false]);
            expect(host.changes()).toEqual([['image', 'pull', 'one:1']]);
        });

        it('while it waits for the turn of a dependent', async () => {
            const { inOrder } = require('../../utils/containerActions.js');
            outdated('web');
            host.tags['app:1'] = OLD;
            host.add('dep', { id: id('d'), network: `container:${id('a')}` });
            let release;
            const held = inOrder('dep', () => new Promise((resolve) => { release = resolve; }));
            const done = run();
            await vi.waitFor(() => expect(host.changes()).toHaveLength(1));
            await new Promise((resolve) => { setTimeout(resolve, 50); });
            setRow({ updates: 0 });
            release();
            await Promise.all([held, done]);
            expect(host.changes()).toHaveLength(1);
        });
    });

    it('when a dependent would move to another image', async () => {
        outdated('web');
        host.tags['dep:1'] = NEW;
        host.add('dep', { id: id('d'), image: 'dep:1', network: `container:${id('a')}` });
        await expectOnlyReported({});
        expect(logged()).toContain('dep:1');
    });

    it('when the update fails, with the old container running again', async () => {
        outdated('web');
        host.crashing.add('web');
        expect(await run()).toEqual({ notifications: [available({ container: 'web', minAge: 0, age: 30 })] });
        expect(host.find('web')).toMatchObject({ Id: id('a'), State: { Running: true } });
        expect(pullFile()[md5('web')]).toMatchObject({ regctlDigest: REMOTE, imageDigest: LOCAL });
        expect(logged()).toContain('did not stay up');
    });
});

describe('schedules', () => {
    it('does nothing for a container that is not due, but marks it as seen, in seconds', async () => {
        outdated('web', {}, { frequency: '0 3 * * *' });
        addRow('gone');
        await run();
        expect(asked).toEqual([]);
        expect(getContainerRow('web').lastUpdateCronTime).toBe(NOW.getTime() / 1000);
        expect(getContainerRow('gone').lastUpdateCronTime).toBe(0);
    });

    it('skips a row with an unreadable frequency, logged once, while another updates', async () => {
        outdated('web', {}, { frequency: 'nope' });
        outdated('db', { char: 'b' });
        await run();
        expect([replaced('web'), replaced('db')]).toEqual([false, true]);
        await run(at(2, 1));
        expect(log.mock.calls.flat().filter((line) => line.includes('nope'))).toEqual([expect.stringContaining('web')]);
    });

    it('catches up on minutes missed since the last run, once', async () => {
        outdated('web', {}, { updates: 2, frequency: '5 2 * * *' });
        await run(at(2, 4));
        expect(asked).toEqual([]);
        expect((await run(at(2, 30))).notifications).toHaveLength(1);
        expect((await run(at(2, 31))).notifications).toHaveLength(0);
    });

    it('looks only at the current minute on the first run', async () => {
        outdated('web', {}, { frequency: '59 1 * * *' });
        await run();
        expect(asked).toEqual([]);
    });

    it('looks back an hour at most', async () => {
        outdated('web', {}, { updates: 2, frequency: '5 2 * * *' });
        await run(at(2, 4));
        await run(at(3, 5));
        expect(asked).toEqual([]);
    });

    it('looks at the current minute after the clock was set back', async () => {
        outdated('web', {}, { updates: 2 });
        await run(at(5, 0));
        expect((await run(NOW)).notifications).toHaveLength(1);
    });

    it('rejects, changes nothing and keeps the schedule when Docker is away', async () => {
        outdated('web', {}, { updates: 2, frequency: '1 2 * * *' });
        await run();
        host.down = true;
        await expect(run(at(2, 1))).rejects.toThrow('Cannot connect');
        expect(getContainerRow('web').lastUpdateCronTime).toBe(NOW.getTime() / 1000);
        host.down = false;
        expect((await run(at(2, 2))).notifications).toHaveLength(1);
    });

    it('carries on when one container fails to be read', async () => {
        outdated('web');
        outdated('db', { char: 'b' });
        host.fail = (args) => args[1] === 'inspect' && args[2] === 'web' && 'daemon error';
        await run();
        expect(replaced('db')).toBe(true);
        expect(logged()).toContain('daemon error');
    });

    it('first finishes an update that was cut off', async () => {
        host.add('web-dwa-old', { id: id('a'), running: false });
        fs.writeFileSync(JOURNAL, JSON.stringify({ web: { committed: false, containers: [{ name: 'web', id: id('a'), wasRunning: true }] } }));
        await run();
        expect(host.state()).toEqual({ web: true });
    });
});

/** Runs the job up to where it waits for a prune, changes something, and lets it go on. */
async function meanwhile(start, change) {
    const { whilePruning } = require('../../utils/pruneLock.js');
    let release;
    const pruned = whilePruning(() => new Promise((resolve) => { release = resolve; }));
    const done = start();
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    change();
    release();
    await pruned;
    return done;
}

describe('scheduled restarts', () => {
    const restart = { autoRestart: 1, updates: 0 };

    it('restarts a container and its dependents at its cron only', async () => {
        outdated('web', {}, { ...restart, autoRestartFrequency: '30 4 * * *' });
        host.add('dep', { id: id('d'), network: `container:${id('a')}` });
        await run();
        expect(host.changes()).toEqual([]);
        await run(at(4, 30));
        pulls._reset();
        await run(at(4, 30));
        expect(host.changes().slice(0, 2)).toEqual([['container', 'restart', 'web'], ['container', 'restart', 'dep']]);
    });

    it('does not start a container that was stopped while it waited for a prune', async () => {
        outdated('web', {}, restart);
        await meanwhile(run, () => { host.find('web').State.Running = false; });
        expect(host.changes()).toEqual([]);
        expect(logged()).toContain('web was stopped meanwhile');
    });

    it('checks again whether the container may be stopped', async () => {
        outdated('web', {}, restart);
        await meanwhile(run, () => { host.find('web').State.Paused = true; });
        expect(host.changes()).toEqual([]);
        expect(logged()).toContain('web: not restarted, web must not be stopped: it is paused');
    });

    it.each([
        ['its restart', () => t.getDb().prepare('UPDATE container_settings SET autoRestart = 0 WHERE hash = ?').run(md5('web')), 'its scheduled restart has been turned off'],
        ['the task', () => t.getDb().prepare("UPDATE settings SET value = '1' WHERE name = 'taskPullsDisabled'").run(), 'the task has been turned off'],
    ])('does not restart when %s was turned off while it waited', async (_, turnOff, reason) => {
        outdated('web', {}, restart);
        try {
            await meanwhile(run, turnOff);
            expect(host.changes()).toEqual([]);
            expect(logged()).toContain(`web: not restarted, ${reason}`);
        } finally {
            t.getDb().prepare("UPDATE settings SET value = '0' WHERE name = 'taskPullsDisabled'").run();
        }
    });

    it('does not restart when that was turned off during the update of an earlier container', async () => {
        outdated('app');
        outdated('web', { char: 'b' }, restart);
        host.after = (args) => {
            if (args[1] === 'pull') t.getDb().prepare('UPDATE container_settings SET autoRestart = 0 WHERE hash = ?').run(md5('web'));
        };
        await run();
        expect(replaced('app')).toBe(true);
        expect(host.changes()).not.toContainEqual(['container', 'restart', 'web']);
        expect(logged()).toContain('web: not restarted, its scheduled restart has been turned off');
    });

    it('starts a container that was stopped before', async () => {
        outdated('web', { running: false }, restart);
        await run();
        expect(host.changes()).toEqual([['container', 'restart', 'web']]);
    });

    it('does not restart without autoRestart', async () => {
        outdated('web', {}, { updates: 0 });
        await run();
        expect(host.changes()).toEqual([]);
    });

    it('logs a restart that fails', async () => {
        outdated('web', {}, restart);
        host.fail = (args) => {
            if (!['restart', 'start'].includes(args[1])) return null;
            host.find('web').State.Running = false;
            return 'port in use';
        };
        await run();
        expect(logged()).toContain('port in use');
    });

    it.each([['the agent', { labels: { 'org.opencontainers.image.title': 'Dockwatch Agent' } }], ['an AutoRemove container', { AutoRemove: true }]])(
        'never restarts %s, nor its network parent', async (_, fields) => {
            outdated('web', fields, restart);
            outdated('vpn', { char: 'c' }, restart);
            host.find('web').HostConfig.NetworkMode = `container:${id('c')}`;
            await run(NOW, { overrideBlacklist: '1' });
            expect(host.changes()).toEqual([]);
            expect(logged()).toContain('must not be stopped');
        });

    it('still checks for updates when the restart schedule is unreadable', async () => {
        outdated('web', {}, { autoRestart: 1, autoRestartFrequency: 'nope' });
        await run();
        expect(replaced('web')).toBe(true);
    });
});
