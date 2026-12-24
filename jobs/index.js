// Puts the jobs in the scheduler's table. index.js requires this once.
const { JOBS, SCHEDULES } = require('../utils/schedule');

for (const name of ['state', 'stats', 'housekeeper', 'backup', 'pulls', 'health', 'prune', 'commands']) {
    JOBS.push({ name, ...SCHEDULES[name], run: require(`./${name}`).run });
}
