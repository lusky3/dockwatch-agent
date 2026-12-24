import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { updating, whileUpdating, whilePruning } = require('../../utils/pruneLock.js');

const settle = () => new Promise((resolve) => { setImmediate(resolve); });

let running;
let overlaps;

/** A job under the lock that runs until it is released. */
function enter(kind, lock) {
    let release;
    const done = lock(() => new Promise((resolve) => {
        if (kind === 'prune' ? running.length : running.includes('prune')) overlaps.push(`${kind} with ${running}`);
        running.push(kind);
        release = () => { running.splice(running.indexOf(kind), 1); resolve(); };
    }));
    return { done, started: () => Boolean(release), release: () => release() };
}
const prune = () => enter('prune', whilePruning);
// As the prune job does: it looks for updates once inside
const guardedPrune = () => {
    let skipped = false;
    let release = () => {};
    let started = false;
    const done = whilePruning(() => {
        if (updating()) { skipped = true; return null; }
        return new Promise((resolve) => {
            if (running.length) overlaps.push(`prune with ${running}`);
            running.push('prune');
            started = true;
            release = () => { running.splice(running.indexOf('prune'), 1); resolve(); };
        });
    });
    return { done, started: () => started, skipped: () => skipped, release: () => release() };
};
const update = () => enter('update', whileUpdating);

/** Releases whatever has started, until all are done. */
async function drain(jobs) {
    const left = new Set(jobs);
    while (left.size) {
        await settle();
        const next = [...left].find((job) => job.started() || job.skipped?.());
        expect(next).toBeDefined();
        next.release();
        await next.done;
        left.delete(next);
    }
}

beforeEach(() => {
    running = [];
    overlaps = [];
});

it('keeps an update out when it queued behind a prune that queued first', async () => {
    const jobs = [prune(), prune(), update()];
    await drain(jobs);
    expect(overlaps).toEqual([]);
});

it.each([
    ['prune first', () => [guardedPrune(), update()]],
    ['update first', () => [update(), guardedPrune()]],
])('keeps a prune and an update called in the same tick apart, %s', async (_, start) => {
    const jobs = start();
    await drain(jobs);
    expect(overlaps).toEqual([]);
});

it('runs waiting prunes one at a time, holding updates until the last is done', async () => {
    const first = prune();
    const second = prune();
    const third = prune();
    await settle();
    first.release();
    await settle();
    expect([second.started(), third.started()]).toEqual([true, false]);
    const late = update();
    await settle();
    expect(late.started()).toBe(false);
    await drain([second, third, late]);
    expect(overlaps).toEqual([]);
});

it('lets updates run alongside each other', async () => {
    const jobs = [update(), update()];
    await settle();
    expect(running).toEqual(['update', 'update']);
    await drain(jobs);
});
