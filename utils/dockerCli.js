const childProcess = require('node:child_process');
const { boundedExec } = require('./boundedExec');

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BUFFER = 64 * 1024 * 1024;

let _exec = childProcess.execFile;

/**
 * Whether Docker has said nothing of what became of a command. Whatever its error text
 * speaks of, a reply of the daemon is an answer.
 */
const isNoAnswer = (error, stderr) => Boolean(error) && !/error response from daemon/i.test(stderr)
    && (Boolean(error.killed) || /^(error during connect|cannot connect to the docker daemon)/im.test(stderr));

/**
 * Run `docker <args>` without a shell. Resolves on any exit status; rejects only
 * when the binary itself cannot be run. Ends soon after `timeoutMs`, whatever
 * becomes of the command. `env` is added to the process's own.
 */
function exec(args, { input, env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        const child = boundedExec(_exec, 'docker', args, { timeout: timeoutMs, maxBuffer: MAX_BUFFER, encoding: 'utf8', ...(env && { env: { ...process.env, ...env } }) },
            (error, stdout, stderr) => {
                if (error && (error.code === 'ENOENT' || error.code === 'EACCES')) return reject(error);
                let failure = '';
                if (error?.killed) failure = 'Error: docker command timed out\n';
                if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') failure = 'Error: docker output was too large and has been cut off\n';
                resolve({ ok: !error, noAnswer: isNoAnswer(error, String(stderr)), stdout: String(stdout), stderr: String(stderr) + failure });
            });
        // The command may exit before reading its input
        child?.stdin?.on('error', () => {});
        child?.stdin?.end(input);
    });
}

/** {ok, noAnswer, stdout, stderr}, for callers that care which is which. */
const runStreams = exec;

/** stdout followed by stderr, like upstream's `2>&1`. */
async function run(args, opts) {
    const { stdout, stderr } = await exec(args, opts);
    return stdout + stderr;
}

/** Like run(), but a failed command rejects with docker's error text. */
async function runStrict(args, opts) {
    const { ok, noAnswer, stdout, stderr } = await exec(args, opts);
    if (!ok) throw Object.assign(new Error(stderr.trim() || 'docker command failed'), { noAnswer });
    return stdout;
}

function toJsonArray(stdout) {
    const lines = stdout.split('\n').filter((line) => line.startsWith('{'));
    return `[${lines.join(',')}]`;
}

// What docker says of an item that has gone. Not a bare "no such": a missing
// socket is "no such file or directory".
const GONE = /no such (object|container|image)/i;

const onlyGone = (stderr) => {
    const errors = stderr.split('\n').filter((line) => line.trim());
    return errors.length > 0 && errors.every((line) => GONE.test(line));
};

/**
 * Run with `--format '{{json .}}'` and return the lines as a JSON array string.
 * A command that fails with no rows rejects, so that it is not read as "none";
 * an item that has gone does not fail the others. With `strict`, rows do not
 * excuse a failure: every error must be about an item that has gone.
 */
async function runJson(args, { strict = false, ...opts } = {}) {
    const { ok, stdout, stderr } = await exec([...args, '--format', '{{json .}}'], opts);
    const json = toJsonArray(stdout);
    // "No such ..." is an answer: the item is not there
    const failed = strict ? !onlyGone(stderr) : json === '[]' && !/no such/i.test(stderr);
    if (!ok && failed) throw new Error(stderr.trim() || 'docker command failed');
    return json;
}

const STATS_ARGS = ['stats', '--all', '--no-trunc', '--no-stream'];
const STATS_TIMEOUT_MS = 60_000;

/** One `docker stats` sample of every container, as runJson() returns it. */
const dockerStats = (opts) => runJson(STATS_ARGS, { timeoutMs: STATS_TIMEOUT_MS, ...opts });

/** Refuse anything the CLI would read as an option. */
function assertRef(value) {
    if (typeof value !== 'string' || value === '' || value.startsWith('-')) {
        throw Object.assign(new Error('Invalid name, image or id'), { status: 400 });
    }
    return value;
}

// For testing: inject a fake execFile; no argument restores the real one
const _setExec = (fn) => { _exec = fn || childProcess.execFile; };

module.exports = { run, runStreams, runStrict, runJson, dockerStats, toJsonArray, assertRef, _setExec };
