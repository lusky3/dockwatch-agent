import { createRequire } from 'module';
import fs from 'node:fs';
import path from 'node:path';
import { loadApp, lines } from '../helpers/app.mjs';
import { fakeHost, id, sha } from '../helpers/host.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const update = require('../../jobs/update.js');
const { run } = require('../../jobs/prune.js');
const lock = require('../../utils/pruneLock.js');
const { JOBS, SCHEDULES } = require('../../utils/schedule.js');

const log = vi.fn();
const logged = () => log.mock.calls.flat().join('\n');
const ON = { autoPruneImages: '1', autoPruneVolumes: '1', autoPruneNetworks: '1' };
const job = (settings = ON) => run({ now: new Date(), settings, log });
const prunes = () => t.args().filter((a) => a.includes('prune'));

const IMAGE = { ID: 'aaaaaaaaaaaa', Repository: '<none>', CreatedSince: '2 weeks ago', Size: '12MB' };
let host;

/** A host with one dangling image, one unnamed volume and one unused network. */
function docker(overrides = {}) {
    const state = { images: [IMAGE], volumes: [{ Name: id('c') }], networks: [{ ID: 'n1', Name: 'lonely' }], api: '1.45', fail: () => null, ...overrides };
    t.docker((args) => {
        const stderr = state.fail(args);
        if (stderr) return { code: 1, stderr };
        const [command, sub] = args;
        if (command === 'ps') return { stdout: '' };
        if (command === 'version') return { stdout: `${state.api}\n` };
        if (sub === 'prune') return { stdout: 'Total reclaimed space: 1MB\n' };
        if (command === 'images') return { stdout: lines(...state.images) };
        if (command === 'volume') {
            // Only the unnamed ones may be asked for
            const unnamed = args.includes('label=com.docker.volume.anonymous');
            return { stdout: lines(...(unnamed ? state.volumes : [...state.volumes, { Name: 'data' }])) };
        }
        if (command === 'network' && sub === 'ls') return { stdout: lines({ ID: 'b', Name: 'bridge' }, ...state.networks) };
        if (command === 'network' && sub === 'inspect') return { stdout: lines({ Containers: {} }) };
        throw new Error(`unexpected docker ${args.join(' ')}`);
    });
    return state;
}

beforeEach(() => {
    t.reset();
    log.mockClear();
    vi.restoreAllMocks();
});

it('is registered with the scheduler', () => {
    expect(JOBS.find((j) => j.name === 'prune')).toMatchObject({ ...SCHEDULES.prune, run });
});

it('prunes nothing with every switch off', async () => {
    docker();
    expect(await job({ autoPruneImages: '', autoPruneVolumes: '0', autoPruneNetworks: '' })).toEqual({ notifications: [] });
    expect(prunes()).toEqual([]);
    expect(logged()).toContain('Auto prune volumes disabled');
});

it('prunes unnamed volumes only', async () => {
    docker();
    await job({ autoPruneVolumes: '1' });
    expect(prunes()).toEqual([['volume', 'prune', '-f']]);
});

it('leaves volumes alone when only named ones are unused', async () => {
    docker({ volumes: [] });
    await job({ autoPruneVolumes: '1' });
    expect(prunes()).toEqual([]);
    expect(t.args().every((a) => !a.includes('rm'))).toBe(true);
});

it.each(['1.41', '', 'nonsense'])('does not prune volumes over API %j, which would take named ones too', async (api) => {
    docker({ api });
    await job({ autoPruneVolumes: '1' });
    expect(prunes()).toEqual([]);
    expect(logged()).toContain('volumes not pruned');
});

it('runs the three prunes and reports the counts', async () => {
    docker();
    expect(await job()).toEqual({
        notifications: [{
            trigger: 'prune',
            payload: { event: 'prune', network: 1, volume: 1, image: 1, imageList: [{ cr: '<none>', created: '2 weeks ago', size: '12MB' }] },
        }],
    });
    expect(prunes()).toEqual([['image', 'prune', '-af'], ['volume', 'prune', '-f'], ['network', 'prune', '-f']]);
    expect(logged()).toContain('Total reclaimed space');
});

it('prunes nothing when there is nothing unused', async () => {
    docker({ images: [], volumes: [], networks: [] });
    expect(await job()).toEqual({ notifications: [] });
    expect(prunes()).toEqual([]);
});

it('does not count a prune that failed', async () => {
    docker({ fail: (a) => (a[0] === 'image' && a[1] === 'prune' ? 'a prune operation is already running' : null) });
    const { notifications } = await job();
    expect(notifications[0].payload).toEqual({ event: 'prune', network: 1, volume: 1, image: 0, imageList: [] });
    expect(logged()).toContain('image prune failed: a prune operation is already running');
});

it('rejects without pruning when Docker cannot be read', async () => {
    docker({ fail: () => 'Cannot connect to the Docker daemon' });
    await expect(job()).rejects.toThrow('Cannot connect');
    expect(prunes()).toEqual([]);
});

it('keeps the image notification and prunes networks when docker version fails', async () => {
    docker({ fail: (a) => (a[0] === 'version' ? 'no answer' : null) });
    const { notifications } = await job();
    expect(notifications[0].payload).toMatchObject({ image: 1, volume: 0, network: 1 });
    expect(prunes()).toEqual([['image', 'prune', '-af'], ['network', 'prune', '-f']]);
    expect(logged()).toContain('volume prune failed: no answer');
});

it('says that the image prune removes more than it counts', async () => {
    docker();
    await job({ autoPruneImages: '1' });
    expect(logged()).toContain('every image no container uses is removed, not only the 1 dangling');
});

describe('mutual exclusion with updates', () => {
    /** A fake host with a container that has an update, which can also be pruned. */
    function updatable() {
        const original = t.docker;
        let inner;
        t.docker = (fn) => { inner = fn; };
        host = fakeHost(t);
        t.docker = original;
        host.add('web', { id: id('1'), image: 'web:1', imageId: sha('1') });
        host.image(sha('1'));
        host.image(sha('2'));
        host.tags['web:1'] = sha('1');
        host.remote['web:1'] = sha('2');
        update._setDelay(1);
        const state = { onPrune: () => {} };
        t.docker((args) => {
            if (args[1] === 'prune') { state.onPrune(args[0]); return {}; }
            if (args[0] === 'version') return { stdout: '1.45' };
            if (args[0] === 'images') return { stdout: lines(IMAGE) };
            if (args[0] === 'volume') return { stdout: lines({ Name: id('c') }) };
            if (args[0] === 'network') return { stdout: args[1] === 'ls' ? lines({ ID: 'n1', Name: 'lonely' }) : lines({ Containers: {} }) };
            return inner(args);
        });
        return state;
    }
    const changes = () => host.changes().filter((a) => a[1] !== 'prune').length;

    it('holds back an update that begins while a prune runs, and then skips the rest', async () => {
        const state = updatable();
        let updating;
        state.onPrune = () => { updating = update.replaceContainer('web', { log: () => {} }); };
        const seen = [];
        // Only an update looks at a single container
        const looked = () => t.args().filter((a) => a[0] === 'container' && a[1] === 'inspect').length;
        log.mockImplementation((message) => { if (message.startsWith('image prune:')) seen.push(looked()); });
        await job();
        log.mockReset();
        // The update had not begun when the prune was done
        expect(seen).toEqual([0]);
        expect(await updating).toMatchObject({ status: 'updated' });
        expect(prunes()).toEqual([['image', 'prune', '-af']]);
    });

    it.each(['pull', 'rename'])('prunes nothing when begun mid-update, at the %s', async (step) => {
        updatable();
        let pruned;
        host.after = (a) => { if (!pruned && a[1] === step) pruned = job(); };
        expect(await update.replaceContainer('web', { log: () => {} })).toMatchObject({ status: 'updated' });
        expect(await pruned).toEqual({ notifications: [] });
        expect(prunes()).toEqual([]);
    });

    const hold = () => {
        let release;
        const held = lock.whilePruning(() => new Promise((resolve) => { release = resolve; }));
        return async () => { release(); await held; };
    };
    const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

    it('holds back recovery until the prune is done', async () => {
        updatable();
        host.add('db-dwa-old', { id: id('3'), running: false });
        fs.writeFileSync(path.join(t.dir, 'update-journal.json'), JSON.stringify({ db: { committed: false, containers: [{ name: 'db', id: id('3'), wasRunning: false }] } }));
        const release = hold();
        const recovering = update.recover(() => {});
        await settle();
        expect(changes()).toBe(0);
        await release();
        await recovering;
        expect(host.state()).toHaveProperty('db', false);
    });

    it('is not held by a recovery with nothing to recover', async () => {
        updatable();
        const seen = [];
        host.after = () => seen.push(update.updating());
        await update.recover(() => {});
        expect(seen).toEqual([false]);
    });
});

describe('during an update', () => {
    it.each([
        ['a container is being replaced', () => vi.spyOn(update, 'replacing').mockReturnValue(new Set(['web'])), 'web is being updated'],
        ['an update is pulling', () => vi.spyOn(update, 'updating').mockReturnValue(true), 'an update or restart is in progress'],
        ['an update is unfinished', () => vi.spyOn(update, 'unfinished').mockReturnValue(true), 'an earlier update is unfinished'],
    ])('does nothing while %s', async (_, arrange, why) => {
        docker();
        arrange();
        expect(await job()).toEqual({ notifications: [] });
        expect(prunes()).toEqual([]);
        expect(logged()).toContain(why);
    });

    it('names the containers of an unfinished update', async () => {
        docker();
        const journal = require('node:path').join(t.dir, 'update-journal.json');
        require('node:fs').writeFileSync(journal, JSON.stringify({ web: { committed: false, containers: [{ name: 'web', id: id('a'), wasRunning: true }] } }));
        try {
            await job();
        } finally {
            require('node:fs').rmSync(journal);
        }
        expect(prunes()).toEqual([]);
        expect(logged()).toContain('nothing pruned: an earlier update is unfinished (web)');
    });

    it('checks again before each prune command', async () => {
        const spy = vi.spyOn(update, 'unfinished').mockReturnValue(false);
        docker({ fail: (a) => { if (a[0] === 'image' && a[1] === 'prune') spy.mockReturnValue(true); return null; } });
        const { notifications } = await job();
        expect(prunes()).toEqual([['image', 'prune', '-af']]);
        expect(notifications[0].payload).toMatchObject({ image: 1, volume: 0, network: 0 });
    });

    it('is known to be updating from the start of replaceContainer', async () => {
        host = fakeHost(t);
        host.add('web', { id: id('1'), image: 'web:1', imageId: sha('1') });
        host.image(sha('1'));
        host.tags['web:1'] = sha('1');
        const seen = [];
        host.after = (a) => { if (a[1] === 'pull') seen.push(update.updating()); };
        await update.replaceContainer('web', { log });
        expect(seen).toEqual([true]);
        expect(update.updating()).toBe(false);
    });
});
