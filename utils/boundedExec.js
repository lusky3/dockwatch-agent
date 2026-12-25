const KILL_AFTER_MS = 10_000;
let killAfterMs = KILL_AFTER_MS;

/**
 * execFile(), but the callback comes for certain. Its own timeout only sends
 * SIGTERM and then waits for the process to end, which it may never do. `killAfterMs`
 * after that it gets SIGKILL, and is not waited for any longer.
 * @param {Function} execFile
 * @param {{timeout: number}} options
 */
function boundedExec(execFile, file, args, options, callback) {
    let child;
    let settled = false;
    const settle = (...result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        callback(...result);
    };
    const timer = setTimeout(() => {
        child?.kill('SIGKILL');
        settle(Object.assign(new Error('timed out'), { killed: true }), '', '');
    }, options.timeout + killAfterMs);
    try {
        child = execFile(file, args, options, settle);
    } catch (error) {
        clearTimeout(timer);
        throw error;
    }
    return child;
}

// For testing
const _setKillAfter = (ms = KILL_AFTER_MS) => { killAfterMs = ms; };

module.exports = { boundedExec, _setKillAfter };
