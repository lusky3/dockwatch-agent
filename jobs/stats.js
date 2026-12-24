// Port of upstream's crons/stats.php: stores `docker stats` in file/stats.
const { dockerStats } = require('../utils/dockerCli');
const { writeJsonFile } = require('../utils/fileStore');

async function run({ log }) {
    // Strict, so that a failed command leaves the file as it was
    const stats = JSON.parse(await dockerStats({ strict: true }));
    writeJsonFile('stats', stats);
    log(`stats written for ${stats.length} containers`);
}

module.exports = { run };
