import { createRequire } from 'module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadApp } from '../helpers/app.mjs';
import { fakeHost, id, sha } from '../helpers/host.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const update = require('../../jobs/update.js');
const { inOrder } = require('../../utils/containerActions.js');

const { replaceContainer, recover } = update;
const OLD = sha('1');
const NEW = sha('2');
const JOURNAL = path.join(t.dir, 'update-journal.json');
const journal = () => (fs.existsSync(JOURNAL) ? JSON.parse(fs.readFileSync(JOURNAL, 'utf8')) : null);
const writeJournal = (contents) => fs.writeFileSync(JOURNAL, JSON.stringify(contents));

const log = vi.fn();
const logged = () => log.mock.calls.flat().join('\n');
const replace = (name) => replaceContainer(name, { log });

let host;
beforeEach(() => {
    t.reset();
    log.mockClear();
    fs.rmSync(JOURNAL, { force: true });
    t.fileStore.writeJsonFile('dependency', {});
    update._setDelay(1);
    host = fakeHost(t);
    host.image(sha('3'));
    host.tags['dep:1'] = sha('3');
    host.image(OLD, { Config: { Labels: { 'org.opencontainers.image.version': '1.0' } } });
    host.image(NEW, { Config: { Labels: {}, Env: ['PATH=/', 'VERSION=2.0'] } });
    host.tags['app:1'] = OLD;
    host.remote['app:1'] = NEW;
});
afterEach(() => { delete process.env.DOCKER_HOST; });

const web = (fields) => host.add('web', { id: id('a'), ...fields });
const withDependents = () => {
    web();
    host.add('dep', { id: id('b'), image: 'dep:1', imageId: sha('3'), network: `container:${id('a')}` });
    host.add('idle', { id: id('c'), image: 'dep:1', imageId: sha('3'), network: `container:${id('a')}`, running: false });
};

const PULL = ['image', 'pull', 'app:1'];
const STOP = ['container', 'stop', 'web'];
const ASIDE = ['container', 'rename', 'web', 'web-dwa-old'];
const CREATE = ['API create', 'web'];
const START = ['container', 'start', 'web'];
// By ID: Docker also reads a name as the start of an ID
const REMOVE = ['container', 'rm', '-f', expect.stringMatching(/^(e+1|d+)$/)];
const BACK = ['container', 'rename', 'web-dwa-old', 'web'];
const DROP = ['container', 'rm', id('a')];

describe('replaceContainer', () => {
    it('pulls, sets the old container aside, creates, starts, then removes the old one and its image', async () => {
        web();
        expect(await replace('web')).toEqual({ status: 'updated', preVersion: '1.0', postVersion: '2.0' });
        expect(host.changes()).toEqual([PULL, STOP, ASIDE, CREATE, START, DROP, ['image', 'rm', OLD]]);
        expect(host.state()).toEqual({ web: true });
        expect(host.find('web').Image).toBe(NEW);
        expect(journal()).toBeNull();
        expect(logged()).toContain('renaming web to web-dwa-old');
    });

    it('honours the shutdown delay', async () => {
        web();
        const hash = crypto.createHash('md5').update('web').digest('hex');
        t.getDb().prepare('INSERT INTO container_settings (hash, shutdownDelay, shutdownDelaySeconds) VALUES (?, 1, 200)').run(hash);
        await replace('web');
        expect(host.changes()[1]).toEqual(['container', 'stop', '-t', '200', 'web']);
        t.getDb().prepare('DELETE FROM container_settings').run();
    });

    it('leaves a stopped container stopped', async () => {
        web({ running: false });
        expect((await replace('web')).status).toBe('updated');
        expect(host.changes()).toEqual([PULL, ASIDE, CREATE, DROP, ['image', 'rm', OLD]]);
        expect(host.state()).toEqual({ web: false });
    });

    it('touches nothing when the pull gives the same image', async () => {
        web();
        host.remote['app:1'] = OLD;
        expect((await replace('web')).status).toBe('unchanged');
        expect(host.changes()).toEqual([PULL]);
    });

    it.each([
        ['the pull fails', (args) => args[1] === 'pull' && 'unauthorized'],
        ['the pulled image cannot be inspected', (args) => args[1] === 'inspect' && args[2] === 'app:1' && 'No such image: app:1'],
        ['the dependents cannot be listed', (args) => args[0] === 'ps' && 'Cannot connect'],
    ])('touches nothing when %s', async (_, fail) => {
        web();
        host.fail = fail;
        expect((await replace('web')).status).toBe('failed');
        expect(host.changes()).toEqual([PULL]);
        expect(host.state()).toEqual({ web: true });
        expect(journal()).toBeNull();
    });

    it('touches nothing when the journal cannot be written', async () => {
        web();
        fs.mkdirSync(`${JOURNAL}.tmp`);
        try {
            expect((await replace('web')).status).toBe('failed');
        } finally {
            fs.rmdirSync(`${JOURNAL}.tmp`);
        }
        expect(host.changes()).toEqual([PULL]);
    });

    describe('the journal', () => {
        afterEach(() => vi.restoreAllMocks());
        const isDir = (fd) => fs.fstatSync(fd).isDirectory();

        it('is flushed to disk, its name included, before the first stop', async () => {
            web();
            const steps = [];
            const { fsyncSync, renameSync } = fs;
            vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => { steps.push(isDir(fd) ? 'directory' : 'file'); return fsyncSync(fd); });
            vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (to === JOURNAL) steps.push('rename'); return renameSync(from, to); });
            host.after = (args) => { if (args[1] === 'stop') steps.push('stop'); };
            await replace('web');
            // The results of the pull are flushed before it
            const start = steps.indexOf('rename') - 1;
            const write = ['file', 'rename', 'directory'];
            // The group, and then that the stop is sent
            expect(steps.slice(start, start + 7)).toEqual([...write, ...write, 'stop']);
        });

        it('does without the flush of its directory where that is not supported', async () => {
            web();
            const { fsyncSync } = fs;
            vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
                if (isDir(fd)) throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
                return fsyncSync(fd);
            });
            expect((await replace('web')).status).toBe('updated');
        });
    });

    it('touches nothing when a container was set aside earlier', async () => {
        web();
        host.add('web-dwa-old', { id: id('d'), running: false });
        expect(await replace('web')).toMatchObject({ status: 'failed', reason: expect.stringContaining('web-dwa-old') });
        expect(host.changes()).toEqual([PULL]);
    });

    it('touches nothing when the container was recreated during the pull', async () => {
        const row = web();
        host.after = (args) => { if (args[1] === 'pull') row.Id = id('9'); };
        expect((await replace('web')).status).toBe('failed');
        expect(host.changes()).toEqual([PULL]);
    });

    it('reports an unknown container', async () => {
        expect((await replace('web')).status).toBe('failed');
        expect((await replace('--all')).status).toBe('failed');
        expect(host.changes()).toEqual([]);
    });

    it('goes by what is running after the pull', async () => {
        const row = web();
        host.after = (args) => { if (args[1] === 'pull') row.State.Running = false; };
        expect((await replace('web')).status).toBe('updated');
        expect(host.state()).toEqual({ web: false });
    });

    it('keeps an old image that has another tag', async () => {
        web();
        host.images[OLD].RepoTags = ['app:keep'];
        expect((await replace('web')).status).toBe('updated');
        expect(host.images[OLD]).toBeDefined();
    });

    it('is still an update when the old image cannot be removed', async () => {
        web();
        host.fail = (args) => args[0] === 'image' && args[1] === 'rm' && 'conflict';
        expect((await replace('web')).status).toBe('updated');
        expect(logged()).toContain('conflict');
    });

    it('touches nothing when a volume cannot be named, as the new container would get an empty one', async () => {
        web({ Binds: ['/data'] }).Mounts = [{ Type: 'volume', Source: '/mnt/plugin/x', Destination: '/data' }];
        expect(await update.updateBlocker('web')).toContain('/data');
        expect(await replace('web')).toMatchObject({ status: 'failed', reason: expect.stringContaining('/data') });
        expect(host.changes()).toEqual([PULL]);
    });

    it('touches nothing when the pulled image is refused', async () => {
        web();
        const review = vi.fn(async () => 'too young');
        expect(await replaceContainer('web', { log, review })).toEqual({ status: 'held', reason: 'too young' });
        expect(review).toHaveBeenCalledWith(expect.objectContaining({ Id: NEW }));
        expect(host.changes()).toEqual([PULL]);
    });

    it('asks once more right before the first stop', async () => {
        withDependents();
        const answers = [null, 'switched off'];
        const review = vi.fn(async () => answers.shift());
        expect(await replaceContainer('web', { log, review })).toEqual({ status: 'held', reason: 'switched off' });
        expect(host.changes()).toEqual([PULL]);
        expect(host.state()).toEqual({ web: true, dep: true, idle: false });
        expect(journal()).toBeNull();
    });

    it('touches nothing when the tag has moved on since the pull', async () => {
        web();
        host.image(sha('9'));
        const review = async () => { host.tags['app:1'] = sha('9'); return null; };
        expect(await replaceContainer('web', { log, review })).toMatchObject({ status: 'failed', reason: expect.stringContaining('app:1') });
        expect(host.changes()).toEqual([PULL]);
    });

    it('waits for the steps already queued for the container', async () => {
        web();
        let release;
        const held = inOrder('web', () => new Promise((resolve) => { release = resolve; }));
        const done = replace('web');
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(host.changes()).toEqual([]);
        release();
        await Promise.all([held, done]);
        expect(host.state()).toEqual({ web: true });
    });
});

describe('the MAC address', () => {
    const MAC = '9e:11:22:33:44:55';
    const LEGACY = ['container', 'inspect', id('a'), '--format', '{{json (index .Config "MacAddress")}}'];
    const macOf = (name, network) => host.find(name).NetworkSettings.Networks[network].MacAddress;
    const withNetworks = (networks, fields) => {
        const row = web(fields);
        row.NetworkSettings.Networks = networks;
        return row;
    };

    it('is not carried over when Docker generated it', async () => {
        withNetworks({ bridge: { MacAddress: MAC } });
        await replace('web');
        expect(macOf('web', 'bridge')).toBeFalsy();
        const call = t.calls.find((c) => c.args.join() === LEGACY.join());
        expect(call.opts.env).toMatchObject({ DOCKER_API_VERSION: '1.44', PATH: process.env.PATH });
    });

    it.each([
        ['running', { running: true }, MAC],
        // Docker then reports none for the network
        ['stopped', { running: false }, ''],
    ])('is kept when it was set on a %s container', async (_, fields, shown) => {
        withNetworks({ front: { MacAddress: shown } }, { network: 'front', ...fields }).ownMac = MAC;
        await replace('web');
        expect(macOf('web', 'front')).toBe(MAC);
    });

    it('is kept when it was set, although it looks derived from the IP address', async () => {
        const derived = '02:42:ac:11:00:02';
        withNetworks({ bridge: { MacAddress: derived, IPAddress: '172.17.0.2' } }).ownMac = derived;
        await replace('web');
        expect(macOf('web', 'bridge')).toBe(derived);
    });

    it('finds the default network under its real name', async () => {
        withNetworks({ bridge: { MacAddress: MAC } }, { network: 'default' });
        await replace('web');
        expect(macOf('web', 'bridge')).toBeFalsy();
    });

    it('is kept when Docker cannot tell who set it', async () => {
        withNetworks({ bridge: { MacAddress: MAC } });
        host.fail = (args) => args.join() === LEGACY.join() && 'client version 1.44 is too new';
        expect((await replace('web')).status).toBe('updated');
        expect(macOf('web', 'bridge')).toBe(MAC);
    });

    it('is kept when the network was given by ID, where Docker does not tell', async () => {
        withNetworks({ front: { MacAddress: MAC, NetworkID: id('5') } }, { network: id('5') });
        await replace('web');
        expect(macOf('web', 'front')).toBe(MAC);
    });

    it('of a further network is kept, unless it comes from the IP address', async () => {
        withNetworks({
            bridge: { MacAddress: MAC },
            set: { MacAddress: MAC, IPAddress: '172.18.0.5' },
            derived: { MacAddress: '02:42:ac:12:00:05', IPAddress: '172.18.0.5' },
        });
        await replace('web');
        expect(macOf('web', 'set')).toBe(MAC);
        expect(macOf('web', 'derived')).toBeFalsy();
    });
});

describe('a failed replacement', () => {
    const expectRestored = () => {
        expect(host.state()).toEqual({ web: true });
        expect(host.find('web').Id).toBe(id('a'));
        expect(host.images[OLD]).toBeDefined();
        expect(journal()).toBeNull();
    };

    it('puts the old container back when the create is rejected', async () => {
        web();
        host.onCreate = () => { throw new Error('invalid mount'); };
        expect(await replace('web')).toEqual({ status: 'failed', reason: 'invalid mount' });
        expect(host.changes()).toEqual([PULL, STOP, ASIDE, CREATE, BACK, START]);
        expectRestored();
    });

    it('puts the old container back when the start fails', async () => {
        web();
        host.fail = (args) => args[1] === 'start' && host.find('web').isNew && 'port is already allocated';
        expect(await replace('web')).toEqual({ status: 'failed', reason: 'port is already allocated' });
        expect(host.changes()).toEqual([PULL, STOP, ASIDE, CREATE, START, REMOVE, BACK, START]);
        expectRestored();
    });

    it('puts the old container back when the new one does not stay up', async () => {
        web();
        host.crashing.add('web');
        expect(await replace('web')).toMatchObject({ status: 'failed', reason: expect.stringContaining('did not stay up') });
        expect(host.changes()).toEqual([PULL, STOP, ASIDE, CREATE, START, REMOVE, BACK, START]);
        expectRestored();
    });

    it('does not start the old container when it was stopped', async () => {
        web({ running: false });
        host.onCreate = () => { throw new Error('invalid mount'); };
        await replace('web');
        expect(host.changes()).toEqual([PULL, ASIDE, CREATE, BACK]);
        expect(host.state()).toEqual({ web: false });
    });

    // The name still belongs to the old container here
    it('never removes the old container when it could not be renamed', async () => {
        web();
        host.fail = (args) => args[1] === 'rename' && 'rename refused';
        expect((await replace('web')).status).toBe('failed');
        expect(host.changes()).toEqual([PULL, STOP, ASIDE, START]);
        expectRestored();
    });

    // With no container of that name, `docker inspect db` finds one whose ID starts with db
    it('never touches a container whose ID starts with the name', async () => {
        host.add('db', { id: id('a') });
        host.add('other', { id: `db${'0'.repeat(62)}`, image: 'other:1', imageId: sha('3') });
        host.onCreate = () => { throw new Error('invalid mount'); };
        expect((await replace('db')).status).toBe('failed');
        expect(host.state()).toEqual({ db: true, other: true });
        expect((await replace('d')).status).toBe('failed');
        expect(host.changes().filter((a) => a[1] === 'pull')).toHaveLength(1);
    });

    it('waits for the stop grace period of the container', async () => {
        web().Config.StopTimeout = 600;
        await replace('web');
        expect(t.calls.find((c) => c.args[1] === 'stop').opts.timeout).toBe(630_000);
    });

    it('starts a container that a failed stop has stopped', async () => {
        const row = web();
        host.fail = (args) => {
            if (args[1] !== 'stop') return null;
            row.State.Running = false;
            return 'timed out';
        };
        expect((await replace('web')).status).toBe('failed');
        expectRestored();
    });

    it('tries a failed start of the old container again', async () => {
        web();
        host.onCreate = () => { throw new Error('invalid mount'); };
        let failures = 1;
        host.fail = (args) => (args[1] === 'start' && failures-- > 0 ? 'device busy' : null);
        await replace('web');
        expectRestored();
    });

    it('says so when the old container cannot be started', async () => {
        web();
        host.onCreate = () => { throw new Error('invalid mount'); };
        host.fail = (args) => args[1] === 'start' && 'device busy';
        expect(await replace('web')).toMatchObject({ status: 'failed', reason: expect.stringContaining('web: left stopped') });
        expect(host.state()).toEqual({ web: false });
        expect(logged()).toContain('start or remove it');
    });

    describe('that leaves the old container stopped', () => {
        beforeEach(async () => {
            web();
            host.crashing.add('web');
            host.fail = (args) => args[1] === 'start' && !host.find('web').isNew && 'device busy';
            await replace('web');
            host.crashing.clear();
            t.calls.length = 0;
        });

        // It would be recreated stopped, and the old one removed, as if nobody had wanted it to run
        it('is not updated again until it runs', async () => {
            expect(await replace('web')).toEqual({ status: 'failed', reason: 'an earlier update of web is unfinished' });
            expect(host.changes()).toEqual([]);
            await recover(log);
            expect(host.changes()).toEqual([START, START]);
            expect((await replace('web')).status).toBe('failed');
            expect(host.find('web').Id).toBe(id('a'));
            expect(host.images[OLD]).toBeDefined();
            expect(update.unfinished()).toBe(true);

            host.fail = () => null;
            await recover(log);
            expectRestored();
            expect((await replace('web')).status).toBe('updated');
            expect(host.state()).toEqual({ web: true });
        });

        it('is left alone once someone has started it', async () => {
            host.find('web').State.Running = true;
            await recover(log);
            expect(host.changes()).toEqual([]);
            expect(journal()).toBeNull();
        });

        it('is forgotten once someone has removed it', async () => {
            host.containers.length = 0;
            await recover(log);
            expect(host.changes()).toEqual([]);
            expect(journal()).toBeNull();
        });
    });

    it('keeps trying to start an old container that came back for a finished replacement', async () => {
        host.add('web-dwa-old', { id: id('a'), running: false });
        writeJournal({ web: { committed: true, containers: [{ name: 'web', id: id('a'), wasRunning: true }] } });
        host.fail = (args) => args[1] === 'start' && 'device busy';
        await recover(log);
        expect(host.state()).toEqual({ web: false });
        host.fail = () => null;
        await recover(log);
        expectRestored();
    });

    describe('of which one member cannot be started', () => {
        const unwell = (name) => { host.fail = (args) => args[1] === 'start' && args[2] === name && !host.find(name).isNew && 'device busy'; };

        it('leaves another alone that has run again and was then stopped or renamed', async () => {
            withDependents();
            host.add('leaf', { id: id('9'), image: 'dep:1', imageId: sha('3'), network: `container:${id('a')}` });
            host.crashing.add('leaf');
            unwell('dep');
            await replace('web');
            expect(host.state()).toEqual({ web: true, dep: false, idle: false, leaf: true });
            host.find('leaf').State.Running = false;
            host.find('web').State.Running = false;
            t.calls.length = 0;
            await recover(log);
            expect(host.state()).toEqual({ web: false, dep: false, idle: false, leaf: false });
            expect(host.changes().every((a) => a.at(-1) === 'dep')).toBe(true);

            host.find('web').State.Running = true;
            host.fail = () => null;
            await recover(log);
            expect(host.state()).toEqual({ web: true, dep: true, idle: false, leaf: false });
            expect(journal()).toBeNull();
        });

        it('still brings a running dependent back to the network of a parent that starts later', async () => {
            withDependents();
            host.onCreate = () => { throw new Error('invalid mount'); };
            unwell('web');
            await replace('web');
            expect(host.state()).toEqual({ web: false, dep: true, idle: false });
            // Stopped to rejoin, it is to run again, however often that takes
            let refusals = 2;
            host.fail = (args) => args[1] === 'start' && args[2] === 'dep' && refusals-- > 0 && 'device busy';
            await recover(log);
            expect(host.state()).toEqual({ web: true, dep: false, idle: false });
            await recover(log);
            expect(host.state()).toEqual({ web: true, dep: true, idle: false });
            expect(journal()).toBeNull();
        });
    });

    it('starts a dependent once its parent can be started', async () => {
        withDependents();
        host.crashing.add('dep');
        host.fail = (args) => args[1] === 'start' && !host.find(args[2]).isNew && 'device busy';
        await replace('web');
        expect(host.state()).toEqual({ web: false, dep: false, idle: false });
        host.fail = () => null;
        await recover(log);
        expect(host.state()).toEqual({ web: true, dep: true, idle: false });
        expect(journal()).toBeNull();
    });

    it('keeps the journal while Docker is away, and recover() then restores', async () => {
        web();
        host.onCreate = () => { host.down = true; throw new Error('connection reset'); };
        expect(await replace('web')).toMatchObject({ status: 'failed', reason: expect.stringContaining('not restored yet') });
        expect(journal().web.containers).toEqual([{ name: 'web', id: id('a'), wasRunning: true }]);
        expect(update.unfinished()).toBe(true);

        host.down = false;
        host.onCreate = () => {};
        expect((await replace('web')).status).toBe('failed');
        expect(host.state()).toEqual({ 'web-dwa-old': false });

        await recover(log);
        expectRestored();
        expect(update.unfinished()).toBe(false);
    });

    it('gives up on a create that does not answer', async () => {
        web();
        update._setDelay(1, 20);
        host.onCreate = () => new Promise(() => {});
        expect(await replace('web')).toMatchObject({ status: 'failed', reason: expect.stringContaining('did not answer') });
        expectRestored();
    });

    it('keeps the old container when it cannot be removed, for recover() to finish', async () => {
        web();
        host.fail = (args) => args[1] === 'rm' && args[0] === 'container' && 'device busy';
        expect((await replace('web')).status).toBe('updated');
        expect(host.state()).toEqual({ web: true, 'web-dwa-old': false });
        expect(host.images[OLD]).toBeDefined();
        host.fail = () => null;
        await recover(log);
        expect(host.state()).toEqual({ web: true });
        expect(journal()).toBeNull();
    });

    it('keeps logins in URLs out of the reason', async () => {
        web();
        host.fail = (args) => args[1] === 'pull' && 'Get "https://me:hunter2@host/v2/blob?token=abc": EOF';
        const { reason } = await replace('web');
        expect(reason).toContain('host/v2/blob');
        expect(`${reason}${logged()}`).not.toMatch(/hunter2|abc/);
    });
});

describe('containers using the network of the replaced one', () => {
    it('recreates them on the new container, then removes the old ones', async () => {
        withDependents();
        expect((await replace('web')).status).toBe('updated');
        expect(host.changes()).toEqual([
            PULL, STOP, ASIDE, CREATE, START,
            ['container', 'stop', 'dep'], ['container', 'rename', 'dep', 'dep-dwa-old'], ['API create', 'dep'], ['container', 'start', 'dep'],
            ['container', 'rename', 'idle', 'idle-dwa-old'], ['API create', 'idle'],
            DROP, ['container', 'rm', id('b')], ['container', 'rm', id('c')],
            ['image', 'rm', OLD],
        ]);
        expect(host.state()).toEqual({ web: true, dep: true, idle: false });
        const parent = host.find('web').Id;
        for (const name of ['dep', 'idle']) expect(host.find(name).HostConfig.NetworkMode).toBe(`container:${parent}`);
        expect(t.fileStore.readJsonFile('dependency')).toEqual({ web: { id: parent, containers: ['dep', 'idle'] } });
    });

    it('follows a chain of them', async () => {
        web();
        host.add('dep', { id: id('b'), image: 'dep:1', imageId: sha('3'), network: `container:${id('a')}` });
        host.add('leaf', { id: id('c'), image: 'dep:1', imageId: sha('3'), network: `container:${id('b')}` });
        expect((await replace('web')).status).toBe('updated');
        expect(host.find('leaf').HostConfig.NetworkMode).toBe(`container:${host.find('dep').Id}`);
        expect(host.state()).toEqual({ web: true, dep: true, leaf: true });
    });

    // The old one can only run on the network of the old parent
    it.each([
        ['is refused', () => { host.onCreate = (name) => { if (name === 'dep') throw new Error('invalid mount'); }; }],
        ['does not stay up', () => host.crashing.add('dep')],
    ])('puts everything back when a dependent %s', async (_, sabotage) => {
        withDependents();
        sabotage();
        expect(await replace('web')).toMatchObject({ status: 'failed' });
        expect(host.state()).toEqual({ web: true, dep: true, idle: false });
        expect(['web', 'dep', 'idle'].map((name) => host.find(name).Id)).toEqual([id('a'), id('b'), id('c')]);
        expect(host.changes()).toContainEqual(['container', 'rename', 'dep-dwa-old', 'dep']);
        expect(journal()).toBeNull();
    });

    it('puts the others back when one cannot be yet, and recover() does the rest', async () => {
        withDependents();
        host.crashing.add('idle');
        host.onCreate = (name) => { if (name === 'idle') throw new Error('invalid mount'); };
        host.fail = (args) => args[1] === 'rename' && args[2] === 'dep-dwa-old' && 'daemon busy';
        expect(await replace('web')).toMatchObject({ status: 'failed', reason: expect.stringContaining('daemon busy') });
        expect(host.state()).toEqual({ web: true, 'dep-dwa-old': false, idle: false });
        host.fail = () => null;
        await recover(log);
        expect(host.state()).toEqual({ web: true, dep: true, idle: false });
        expect(journal()).toBeNull();
    });

    it('removes the other old containers when one stays', async () => {
        withDependents();
        host.fail = (args) => args[0] === 'container' && args[1] === 'rm' && args[2] === id('a') && 'device busy';
        expect((await replace('web')).status).toBe('updated');
        expect(host.state()).toEqual({ web: true, 'web-dwa-old': false, dep: true, idle: false });
        expect(journal().web.committed).toBe(true);
    });

    it('restarts running dependents after putting the parent back, to rejoin its network', async () => {
        withDependents();
        host.onCreate = () => { throw new Error('invalid mount'); };
        await replace('web');
        expect(host.changes()).toEqual([PULL, STOP, ASIDE, CREATE, BACK, START,
            ['container', 'stop', 'dep'], ['container', 'start', 'dep']]);
        expect(host.state()).toEqual({ web: true, dep: true, idle: false });
    });
});

describe('a running container that could not be started again', () => {
    const dep = (fields) => host.add('dep', { id: id('b'), image: 'dep:1', imageId: sha('3'), network: `container:${id('a')}`, ...fields });
    const expectRefused = async (name) => {
        const before = host.state();
        expect(await update.stopBlocker(name)).toContain('dep');
        expect((await replace(name)).status).toBe('failed');
        expect(host.changes().every((a) => a[1] === 'pull')).toBe(true);
        expect(host.state()).toEqual(before);
    };
    beforeEach(() => { host.remote['dep:1'] = NEW; });

    it('holds the update of its stopped parent', async () => {
        dep();
        web({ running: false });
        await expectRefused('web');
    });

    it('is not updated while its parent is stopped', async () => {
        dep();
        web({ running: false });
        await expectRefused('dep');
    });

    it('is not updated when its parent was recreated', async () => {
        dep({ network: `container:${id('9')}` });
        web();
        t.fileStore.writeJsonFile('dependency', { web: { id: id('9'), containers: ['dep'] } });
        await expectRefused('dep');
    });

    it('holds the update of a parent it is linked to by the file alone', async () => {
        dep({ network: `container:${id('9')}` });
        web();
        t.fileStore.writeJsonFile('dependency', { web: { id: id('9'), containers: ['dep'] } });
        await expectRefused('web');
    });

    it('is not stopped while an update is undone', async () => {
        dep({ network: `container:${id('9')}` });
        web({ running: false });
        const containers = [['web', 'a'], ['dep', 'b']].map(([name, char]) => ({ name, id: id(char), wasRunning: true }));
        writeJournal({ web: { committed: false, containers } });
        await recover(log);
        expect(host.state()).toEqual({ web: true, dep: true });
        expect(host.changes()).toEqual([START]);
    });

    const loop = (row) => { Object.assign(row, { looping: true }).State.Restarting = true; };

    it('is not updated while its parent is in a crash loop', async () => {
        dep();
        loop(web());
        await expectRefused('dep');
    });

    it('does not hold the update of a parent in a crash loop, which may end it', async () => {
        loop(web());
        dep();
        expect((await replace('web')).status).toBe('updated');
        expect(host.state()).toEqual({ web: true, dep: true });
    });

    it('is not stopped when the parent put back is in a crash loop', async () => {
        loop(web());
        dep();
        host.onCreate = () => { throw new Error('invalid mount'); };
        await replace('web');
        expect(host.state()).toEqual({ web: true, dep: true });
        expect(host.changes()).not.toContainEqual(['container', 'stop', 'dep']);
    });

    // Right after its start, a crash loop looks up
    it('is not stopped when the parent put back does not stay up', async () => {
        const row = web();
        dep();
        update._setDelay(40);
        host.onCreate = () => { throw new Error('invalid mount'); };
        host.after = (args) => { if (args[1] === 'start') setTimeout(() => { row.State.Restarting = true; }, 15); };
        await replace('web');
        expect(host.changes()).not.toContainEqual(['container', 'stop', 'dep']);
        expect(host.state()).toEqual({ web: true, dep: true });
    });

    it('rejoins a parent it names by a short ID', async () => {
        web();
        dep({ network: `container:${'a'.repeat(12)}` });
        host.onCreate = () => { throw new Error('invalid mount'); };
        await replace('web');
        expect(host.changes().slice(-2)).toEqual([['container', 'stop', 'dep'], ['container', 'start', 'dep']]);
        expect(host.state()).toEqual({ web: true, dep: true });
    });

    it('is not stopped while an update of a stopped parent is undone', async () => {
        dep();
        web({ running: false }).State.StartedAt = '2030-01-01T00:00:00Z';
        writeJournal({ web: { committed: false, containers: [{ name: 'web', id: id('a'), wasRunning: false }, { name: 'dep', id: id('b'), wasRunning: true }] } });
        await recover(log);
        expect(host.changes()).toEqual([]);
    });

    it('does not hold back a stopped one, which is linked again', async () => {
        dep({ network: `container:${id('9')}`, running: false });
        web();
        t.fileStore.writeJsonFile('dependency', { web: { id: id('9'), containers: ['dep'] } });
        expect((await replace('web')).status).toBe('updated');
        expect(host.find('dep').HostConfig.NetworkMode).toBe(`container:${host.find('web').Id}`);
    });
});

describe('a container sharing the process or IPC namespace', () => {
    it.each([['PidMode', 'web'], ['IpcMode', 'web'], ['PidMode', 'dep'], ['PidMode', id('a')]])('of a member, by %s container:%s, holds the update', async (mode, ref) => {
        withDependents();
        host.add('tool', { id: id('d'), running: false, [mode]: `container:${ref}` });
        expect(await update.stopBlocker('web')).toContain('tool');
        expect((await replace('web')).status).toBe('failed');
        expect(host.changes()).toEqual([PULL]);
    });

    it('of another container does not', async () => {
        web();
        host.add('other', { id: id('c') });
        host.add('tool', { id: id('d'), PidMode: 'container:other', IpcMode: 'private' });
        expect((await replace('web')).status).toBe('updated');
    });
});

describe('a dependent whose tag now means another image', () => {
    const settings = (fields) => {
        const row = { hash: crypto.createHash('md5').update('dep').digest('hex'), updates: 1, minAge: 0, ...fields };
        t.getDb().prepare('INSERT INTO container_settings (hash, updates, minAge) VALUES (@hash, @updates, @minAge)').run(row);
    };
    beforeEach(() => {
        withDependents();
        host.containers.pop();
        host.image(sha('4'), { Created: new Date(Date.now() - 5 * 86_400_000).toISOString() });
        host.tags['dep:1'] = sha('4');
    });
    afterEach(() => t.getDb().prepare('DELETE FROM container_settings').run());

    const expectHeld = async () => {
        expect(await update.updateBlocker('web')).toContain('dep:1');
        expect((await replace('web')).status).toBe('failed');
        expect(host.changes()).toEqual([PULL]);
    };

    it('holds the update without settings', expectHeld);
    it.each([[{ updates: 2 }], [{ updates: 0 }], [{ minAge: 7 }]])('holds the update with %j', async (fields) => {
        settings(fields);
        await expectHeld();
    });
    // The pull itself moves the tag they share
    it('holds the update of a parent with the same image', async () => {
        Object.assign(host.find('dep'), { Image: OLD }).Config.Image = 'app:1';
        await replace('web');
        expect(host.changes()).toEqual([PULL]);
    });
    it('holds the update when its image is on the skip list', async () => {
        settings();
        host.find('dep').Config.Image = 'nginx:1';
        host.tags['nginx:1'] = sha('4');
        expect(await update.updateBlocker('web')).toContain('nginx:1');
    });
    it('holds the update when the tag is gone, whatever its settings', async () => {
        settings();
        delete host.tags['dep:1'];
        await expectHeld();
    });
    it('moves along when it may be updated itself', async () => {
        settings({ minAge: 5 });
        expect(await update.updateBlocker('web')).toBeNull();
        expect((await replace('web')).status).toBe('updated');
        expect(host.find('dep').Image).toBe(sha('4'));
    });
});

describe('image defaults', () => {
    const oldConfig = {
        Entrypoint: ['/old'], Cmd: ['serve'], Env: ['PATH=/old', 'MODE=a'], WorkingDir: '/old', User: 'old', StopSignal: 'SIGTERM',
        Healthcheck: { Test: ['CMD', 'old'] }, Labels: { version: '1', keep: 'image' }, ExposedPorts: { '80/tcp': {} }, Volumes: { '/old': {} },
    };
    const newConfig = {
        Entrypoint: ['/new'], Cmd: ['run'], Env: ['PATH=/new', 'MODE=b'], WorkingDir: '/new', User: 'new', StopSignal: 'SIGINT',
        Healthcheck: { Test: ['CMD', 'new'] }, Labels: { version: '2' }, ExposedPorts: { '81/tcp': {} }, Volumes: { '/new': {} },
    };
    const run = async (own = {}, hostConfig = {}) => {
        host.images[OLD].Config = oldConfig;
        host.images[NEW].Config = newConfig;
        const row = web(hostConfig);
        row.Config = { Image: 'app:1', ...structuredClone(oldConfig), ...own };
        expect((await replace('web')).status).toBe('updated');
        return host.find('web').Config;
    };

    it('come from the new image', async () => {
        expect(await run()).toMatchObject({ ...newConfig, Labels: { version: '2' } });
        const { Labels, Env, ExposedPorts, Volumes } = host.find('web').Config;
        expect([Labels, Env, ExposedPorts, Volumes]).toEqual([newConfig.Labels, newConfig.Env, newConfig.ExposedPorts, newConfig.Volumes]);
    });

    it('do not replace what the user set', async () => {
        const own = {
            Cmd: ['mine'], Env: ['PATH=/old', 'MODE=mine', 'TOKEN=x'], WorkingDir: '/mine', User: '1000', StopSignal: 'SIGQUIT', Healthcheck: { Test: ['NONE'] },
            Labels: { ...oldConfig.Labels, 'com.docker.compose.project': 'p' }, ExposedPorts: { '80/tcp': {}, '90/tcp': {} }, Volumes: { '/old': {}, '/mine': {} },
            OpenStdin: true,
        };
        const config = await run(own);
        expect(config).toMatchObject({ Entrypoint: ['/new'], Cmd: ['mine'], WorkingDir: '/mine', User: '1000', StopSignal: 'SIGQUIT', Healthcheck: { Test: ['NONE'] }, OpenStdin: true });
        expect(config.Env.sort()).toEqual(['MODE=mine', 'PATH=/new', 'TOKEN=x']);
        expect(config.Labels).toEqual({ version: '2', 'com.docker.compose.project': 'p' });
        expect(Object.keys(config.ExposedPorts).sort()).toEqual(['81/tcp', '90/tcp']);
        expect(Object.keys(config.Volumes).sort()).toEqual(['/mine', '/new']);
    });

    it('do not add a command to an entrypoint the user set', async () => {
        expect(await run({ Entrypoint: ['/mine'] })).toMatchObject({ Entrypoint: ['/mine'], Cmd: ['serve'] });
    });

    it('leave out the command under an overridden entrypoint that had none', async () => {
        const config = await run({ Entrypoint: ['/mine'], Cmd: null });
        expect(config.Entrypoint).toEqual(['/mine']);
        expect(config.Cmd ?? null).toBeNull();
    });

    // Given the image's entrypoint alone, Docker leaves out the image's command
    it('do not add a command to an entrypoint the user set to the same', async () => {
        const config = await run({ Cmd: null });
        expect(config.Entrypoint).toEqual(['/old']);
        expect(config.Cmd ?? null).toBeNull();
    });

    it('do not take compose labels that the old image also has', async () => {
        const compose = { 'com.docker.compose.project': 'p' };
        oldConfig.Labels = { ...oldConfig.Labels, ...compose };
        try {
            expect((await run()).Labels).toEqual({ version: '2', ...compose });
        } finally {
            delete oldConfig.Labels['com.docker.compose.project'];
        }
    });

    it('do not bring back an entrypoint the user cleared', async () => {
        const config = await run({ Entrypoint: null, Cmd: ['mine'] });
        expect(config.Entrypoint).toBeNull();
        expect(config.Cmd).toEqual(['mine']);
    });

    // Docker publishes only ports that are exposed
    it('do not unexpose a published port', async () => {
        const config = await run({}, { PortBindings: { '80/tcp': [{ HostPort: '8080' }] } });
        expect(Object.keys(config.ExposedPorts).sort()).toEqual(['80/tcp', '81/tcp']);
    });

    it.each([['the container', OLD, []], ['a dependent', sha('3'), [PULL]]])('hold the update when the old image of %s cannot be inspected', async (_, image, changes) => {
        withDependents();
        host.fail = (args) => args[0] === 'image' && args[2] === image && 'No such image: x';
        expect((await replace('web')).status).toBe('failed');
        expect(host.changes()).toEqual(changes);
    });
});

describe('containers that must not be stopped', () => {
    const SELF = { 'org.opencontainers.image.title': 'Dockwatch Agent' };
    const swarm = { 'com.docker.swarm.service.id': 'x' };

    it.each([['its own', { labels: SELF }], ['an AutoRemove', { AutoRemove: true }], ['a swarm', { labels: swarm }], ['a paused', {}, true]])(
        'refuses %s container, as itself and as a dependent', async (_, fields, paused = false) => {
            web(fields).State.Paused = paused;
            expect((await replace('web')).status).toBe('failed');
            expect(await update.stopBlocker('web')).toEqual(expect.any(String));
            host.containers.length = 0;
            web();
            host.add('dep', { id: id('b'), network: `container:${id('a')}`, ...fields }).State.Paused = paused;
            expect((await replace('web')).status).toBe('failed');
            expect(await update.stopBlocker('web')).toContain('dep');
            expect(host.changes()).toEqual([PULL]);
            expect(host.state()).toEqual({ web: true, dep: true });
        });

    it.each(['/var/run/docker.sock', '/run/other.sock'])('refuses a container with the Docker socket, from %s, when Docker is reached over the network', async (Source) => {
        web().Mounts = [{ Type: 'bind', Source, Destination: '/var/run/docker.sock' }];
        expect(await update.stopBlocker('web')).toBeNull();
        process.env.DOCKER_HOST = 'tcp://proxy:2375';
        expect(await update.stopBlocker('web')).toContain('Docker');
        expect((await replace('web')).status).toBe('failed');
        expect(host.changes()).toEqual([]);
    });
});

describe('replacing()', () => {
    it('names the group from before the stop until it is finished', async () => {
        withDependents();
        const seen = {};
        host.after = (args) => { seen[args.slice(0, 2).join(' ')] = [...update.replacing()]; };
        await replace('web');
        expect(seen['image pull']).toEqual([]);
        expect(seen['container stop']).toEqual(['web', 'dep', 'idle']);
        expect(seen['container rm']).toEqual(['web', 'dep', 'idle']);
        expect([...update.replacing()]).toEqual([]);
    });

    it('is known to a watch that saw an update start and finish', async () => {
        web();
        host.add('db', { id: id('b') });
        const { result, names } = await update.watching(async () => { await replace('web'); return 7; });
        expect(result).toBe(7);
        expect([...names]).toEqual(['web']);
        expect([...(await update.watching(async () => {})).names]).toEqual([]);
    });

    it('is empty again after a failure', async () => {
        web();
        host.crashing.add('web');
        await replace('web');
        expect([...update.replacing()]).toEqual([]);
    });
});

describe('recover without a journal', () => {
    // The journal is written before anything is renamed, so this is not the agent's doing
    it.each([
        ['runs', { running: true }], ['is stopped', { running: false }], ['is missing', null], ['is in a crash loop', { looping: true }],
    ])('reports a container with the suffix and touches nothing when the other %s', async (_, other) => {
        host.add('web-dwa-old', { id: id('a'), running: false });
        if (other) host.add('web', { id: id('d'), running: other.running ?? true }).State.Restarting = Boolean(other.looping);
        const before = structuredClone(host.containers);
        await recover(log);
        expect(host.changes()).toEqual([]);
        expect(host.containers).toEqual(before);
        expect(logged()).toContain('web-dwa-old');
    });

    it('does nothing on a clean host', async () => {
        web();
        await recover(log);
        expect(host.changes()).toEqual([]);
        expect(log).not.toHaveBeenCalled();
    });
});

describe('recover with a journal', () => {
    const entry = (name, char, wasRunning = true) => ({ name, id: id(char), wasRunning });
    /** The host as a kill after the nth successful change leaves it, with its journal. */
    async function killAfter(count) {
        let changes = 0;
        let snapshot;
        const take = () => { snapshot ??= { containers: structuredClone(host.containers), journal: journal() }; };
        host.after = (args) => { if (['stop', 'start', 'rename', 'rm', 'create'].includes(args[1]) && ++changes === count) take(); };
        await replace('web');
        host.after = () => {};
        if (!snapshot) return false;
        host.containers.splice(0, Infinity, ...snapshot.containers);
        if (snapshot.journal) writeJournal(snapshot.journal);
        t.calls.length = 0;
        return true;
    }

    it('starts the old container again when the kill came before the start', async () => {
        web();
        await killAfter(2);
        expect(host.state()).toEqual({ 'web-dwa-old': false });
        await recover(log);
        expect(host.changes()).toEqual([BACK, START]);
        expect(host.state()).toEqual({ web: true });
        expect(journal()).toBeNull();
    });

    it('starts the old container again when the kill came before the rename', async () => {
        web();
        await killAfter(1);
        await recover(log);
        expect(host.changes()).toEqual([START]);
        expect(host.find('web').Id).toBe(id('a'));
    });

    it('keeps a replacement that runs', async () => {
        web();
        await killAfter(4);
        await recover(log);
        expect(host.changes()).toEqual([DROP]);
        expect(host.state()).toEqual({ web: true });
        expect(host.find('web').isNew).toBe(true);
    });

    it('keeps the replacement of a stopped container, stopped', async () => {
        host.add('web-dwa-old', { id: id('a'), running: false });
        host.add('web', { id: id('d'), running: false });
        writeJournal({ web: { committed: false, containers: [entry('web', 'a', false)] } });
        await recover(log);
        expect(host.changes()).toEqual([DROP]);
        expect(host.state()).toEqual({ web: false });
    });

    // Whatever the moment, every container is back under its name, in its state, on one parent
    it.each([false, true].flatMap((failing) => Array.from({ length: 13 }, (_, i) => [i + 1, failing])))('leaves a working group after a kill at change %i, dependent failing: %s', async (count, failing) => {
        withDependents();
        if (failing) host.crashing.add('dep');
        expect(await killAfter(count)).toBe(true);
        await recover(log);
        expect(host.state()).toEqual({ web: true, dep: true, idle: false });
        for (const name of ['dep', 'idle']) {
            expect(host.find(name).HostConfig.NetworkMode).toBe(`container:${host.find('web').Id}`);
        }
        const [parent, dependent] = ['web', 'dep'].map((name) => Date.parse(host.find(name).State.StartedAt));
        expect(dependent).toBeGreaterThan(parent);
        expect(journal()).toBeNull();
    });

    it('only finishes the removals once the update was complete', async () => {
        host.add('web', { id: id('d'), running: false });
        host.add('web-dwa-old', { id: id('a'), running: false });
        writeJournal({ web: { committed: true, containers: [entry('web', 'a')] } });
        await recover(log);
        expect(host.changes()).toEqual([DROP]);
        expect(host.find('web').Id).toBe(id('d'));
    });

    it('puts the old container back if the finished replacement has gone', async () => {
        host.add('web-dwa-old', { id: id('a'), running: false });
        writeJournal({ web: { committed: true, containers: [entry('web', 'a')] } });
        await recover(log);
        expect(host.state()).toEqual({ web: true });
    });

    it('never removes a container whose old one has gone', async () => {
        host.add('web', { id: id('d'), running: false });
        writeJournal({ web: { committed: false, containers: [entry('web', 'a')] } });
        await recover(log);
        expect(host.changes()).toEqual([]);
        expect(journal()).toBeNull();
    });

    it('removes nothing when the old container has been renamed by hand', async () => {
        host.add('web', { id: id('d'), running: false });
        host.add('web-kept', { id: id('a'), running: false });
        writeJournal({ web: { committed: false, containers: [entry('web', 'a')] } });
        await recover(log);
        expect(host.changes()).toEqual([]);
        expect(journal()).toBeNull();
    });

    it('never rejects, and keeps the journal, when Docker is away', async () => {
        writeJournal({ web: { committed: false, containers: [entry('web', 'a')] } });
        host.down = true;
        await expect(recover(log)).resolves.toBeUndefined();
        expect(journal()).not.toBeNull();
        expect(logged()).toContain('Cannot connect');
    });

    it.each(['nope', '[]', 'null', '{"web":1}', '{"web":{"containers":[null]}}'])('survives a journal of %s', async (text) => {
        fs.writeFileSync(JOURNAL, text);
        web();
        await expect(recover(log)).resolves.toBeUndefined();
        expect(host.changes()).toEqual([]);
        expect(update.unfinished()).toBe(false);
    });
});

describe('at start', () => {
    // A docker that only records its arguments, so nothing reaches the host's
    it('index.js recovers and keeps running without Docker', async () => {
        const bin = path.join(t.dir, 'bin');
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$@" >> "${bin}/calls"\necho "Cannot connect to the Docker daemon" >&2\nexit 1\n`, { mode: 0o755 });
        const index = fileURLToPath(new URL('../../index.js', import.meta.url));
        const child = spawn(process.execPath, [index], { env: { ...process.env, PORT: '0', PATH: `${bin}:${process.env.PATH}` } });
        let output = '';
        for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output += data; });
        try {
            await vi.waitFor(() => expect(output).toContain('cannot recover'), { timeout: 4000 });
            expect(fs.readFileSync(path.join(bin, 'calls'), 'utf8')).toContain('ps --all --format {{.Names}}');
            expect(child.exitCode).toBeNull();
        } finally {
            child.kill();
        }
    });
});
