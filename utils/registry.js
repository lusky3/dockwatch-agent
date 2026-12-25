const childProcess = require('node:child_process');
const { boundedExec } = require('./boundedExec');
const { assertRef } = require('./dockerCli');

const TIMEOUT_MS = 60_000;
const RETRY_MS = 3_000;
const DAY_MS = 86_400_000;
const DIGEST = /^sha(256:[0-9a-f]{64}|512:[0-9a-f]{128})$/;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// regctl's own text can quote headers and URLs that carry logins, so an error
// only ever says which of these it looked like
const REASONS = [
    [/unauthorized|forbidden|denied|http 40[13]/i, 'login rejected or access denied'],
    [/too ?many ?requests|rate limit|http 429/i, 'rate limited'],
    [/not found|http 404/i, 'image not found'],
    [/no such host|dial |connection (refused|reset)|i\/o timeout|tls:/i, 'registry unreachable'],
];

let _exec = childProcess.execFile;

function failureReason(error, stderr) {
    if (error.code === 'ENOENT' || error.code === 'EACCES') return 'regctl could not be run';
    if (error.killed) return 'timed out';
    return REASONS.find(([pattern]) => pattern.test(stderr))?.[1] ?? `exit ${error.code}`;
}

/** `regctl <args>`, without a shell. Logins come from DOCKER_CONFIG. */
function exec(args) {
    return new Promise((resolve) => {
        boundedExec(_exec, 'regctl', args, { timeout: TIMEOUT_MS, encoding: 'utf8' }, (error, stdout, stderr) => {
            resolve({ error, stdout: String(stdout).trim(), stderr: String(stderr) });
        });
    });
}

/** The answer of a command, asked a second time if it was empty. */
async function regctl(args) {
    let result = await exec(args);
    // A missing binary will still be missing
    if (!result.stdout && result.error?.code !== 'ENOENT') {
        await sleep(RETRY_MS);
        result = await exec(args);
    }
    const { error, stdout, stderr } = result;
    if (!error && stdout) return stdout;
    const reason = error ? failureReason(error, stderr) : 'empty answer';
    throw new Error(`regctl ${args[1]} failed: ${reason}`);
}

/** The digest of the image's manifest list, or of its manifest if it has none. */
async function digest(image) {
    const answer = await regctl(['image', 'digest', '--list', assertRef(image)]);
    // Anything else would differ from the local digest and look like an update
    if (!DIGEST.test(answer)) throw new Error('regctl digest failed: not a digest');
    return answer;
}

/** The image ref without its tag or digest. A colon before a `/` is a registry port. */
function repository(image) {
    const [name] = image.split('@');
    const colon = name.lastIndexOf(':');
    return colon > name.lastIndexOf('/') ? name.slice(0, colon) : name;
}

/** Whole days since the image was created, going by the config for this host's platform. */
async function ageDays(image, imageDigest) {
    const ref = `${repository(assertRef(image))}@${assertRef(imageDigest)}`;
    const config = await regctl(['image', 'config', ref]);
    let created = NaN;
    try {
        created = Date.parse(JSON.parse(config)?.created);
    } catch {
        // reported below; the parser's message would quote the answer
    }
    if (Number.isNaN(created)) throw new Error('regctl config failed: no creation date');
    return Math.floor(Math.max(0, Date.now() - created) / DAY_MS);
}

// For testing: inject a fake execFile; no argument restores the real one
const _setExec = (fn) => { _exec = fn || childProcess.execFile; };

module.exports = { digest, ageDays, _setExec };
