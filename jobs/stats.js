// Port of upstream's crons/stats.php: stores `docker stats` in file/stats.
const { runStrict, toJsonArray } = require('../utils/dockerCli');
const { writeJsonFile } = require('../utils/fileStore');

const STATS_TIMEOUT_MS = 60_000;

async function run({ log }) {
    // Strict, so that a failed command leaves the file as it was
    const stats = JSON.parse(toJsonArray(await runStrict(
        ['stats', '--all', '--no-trunc', '--no-stream', '--format', '{{json .}}'], { timeoutMs: STATS_TIMEOUT_MS })));
    writeJsonFile('stats', stats);
    log(`stats written for ${stats.length} containers`);
}

module.exports = { run };
