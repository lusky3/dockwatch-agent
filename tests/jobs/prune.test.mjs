import { createRequire } from 'module';
import { loadApp, lines } from '../helpers/app.mjs';
import { fakeHost, id, sha } from '../helpers/host.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const update = require('../../jobs/update.js');
const { run } = require('../../jobs/prune.js');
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

describe('during an update', () => {
    it.each([
        ['a container is being replaced', () => vi.spyOn(update, 'replacing').mockReturnValue(new Set(['web'])), 'web is being updated'],
        ['an update is pulling', () => vi.spyOn(update, 'updating').mockReturnValue(true), 'an update is in progress'],
        ['an update is unfinished', () => vi.spyOn(update, 'unfinished').mockReturnValue(true), 'an earlier update is unfinished'],
    ])('does nothing while %s', async (_, arrange, why) => {
        docker();
        arrange();
        expect(await job()).toEqual({ notifications: [] });
        expect(prunes()).toEqual([]);
        expect(logged()).toContain(why);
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
