// Updates and prunes must not overlap: what an update has pulled or stopped is
// used by no running container, and a prune takes it. Updates may run alongside
// each other. Nothing holding the prune side may wait for a container's queue,
// which an update can hold while it waits here.
let updates = 0;
let pruning = null;

/** Whether an update is running. */
const updating = () => updates > 0;

async function noPrune() {
    while (pruning) await pruning;
}

/** Runs fn once no prune is running, and holds prunes off until it is done. */
async function whileUpdating(fn) {
    await noPrune();
    updates += 1;
    try {
        return await fn();
    } finally {
        updates -= 1;
    }
}

/**
 * Runs fn with updates held back. It does not wait for running ones: fn has to
 * ask updating() first.
 */
async function whilePruning(fn) {
    await noPrune();
    let release;
    pruning = new Promise((resolve) => { release = resolve; });
    try {
        return await fn();
    } finally {
        pruning = null;
        release();
    }
}

module.exports = { updating, whileUpdating, whilePruning };
