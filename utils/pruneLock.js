// Updates and prunes must not overlap: what an update has pulled or stopped is
// used by no running container, and a prune takes it. Updates may run alongside
// each other. Nothing holding the prune side may wait for a container's queue,
// which an update can hold while it waits here.
let updates = 0;
let pruning = null;

/** Whether an update is running. */
const updating = () => updates > 0;

// Each waits in its own body: behind an await of a helper, a second waiter
// would get past the check before the first had claimed

/** Runs fn once no prune is running, and holds prunes off until it is done. */
async function whileUpdating(fn) {
    while (pruning) await pruning;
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
    while (pruning) await pruning;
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
