// Runs the node's scheduled jobs: one tick a minute, in the process's TZ.
const { Cron } = require('croner');
const { getSettings } = require('./settings');
const { appendLog } = require('./logger');
const { notify } = require('./notify');
const { truthy } = require('../middleware/params');

const MINUTE_MS = 60_000;

// @reboot is left out: a tick has no start-up to match
const NICKNAME = /^@(yearly|annually|monthly|weekly|daily|midnight|hourly)$/i;

/** Whether a 5-field cron expression or nickname matches the minute of `now`. Throws if invalid. */
function isDue(expression, now) {
    const pattern = String(expression).trim();
    // croner would also take a date or a seconds field
    if (!NICKNAME.test(pattern) && pattern.split(/\s+/).length !== 5) {
        throw new Error(`Invalid cron expression: ${expression}`);
    }
    // Five fields only match at second 0
    const minute = new Date(now);
    minute.setSeconds(0, 0);
    return new Cron(pattern, { mode: '5-part' }).match(minute);
}

const MAX_MISSED_MINUTES = 60;

/**
 * For a job whose entries have their own schedules. Each call gives the minutes
 * since the last one, `now` included, so that a long run does not swallow a
 * schedule.
 */
function minuteTracker() {
    let last = null;
    return (now) => {
        const current = Math.floor(now.getTime() / MINUTE_MS);
        // The first run, or the clock was set back
        const from = last === null || last >= current ? current : Math.max(last + 1, current - MAX_MISSED_MINUTES + 1);
        last = current;
        return Array.from({ length: current - from + 1 }, (_, i) => new Date((from + i) * MINUTE_MS));
    };
}

/** A whole number setting of at least `min`, else the default. */
function whole(value, min, fallback) {
    const number = value === '' ? Number.NaN : Number(value);
    return Number.isInteger(number) && number >= min ? number : fallback;
}

const always = () => true;
const everyMinutes = (n) => (now) => now.getMinutes() % n === 0;
const hhmm = (...parts) => parts.map((part) => String(part).padStart(2, '0')).join(':');

// Upstream's normalizeBackupTime(): HH:MM on a ten-minute mark, 03:00 if unreadable
function normalizeBackupTime(value) {
    const match = /^(\d{1,2}):(\d{2})/.exec(value ?? '');
    if (!match) return '03:00';
    const hours = Math.min(23, Number(match[1]));
    const total = hours * 60 + Math.round(Math.min(59, Number(match[2])) / 10) * 10;
    return hhmm(Math.floor(total / 60) % 24, total % 60);
}

/** When each job runs, and the setting that turns it off. */
const SCHEDULES = {
    state: {
        due: (now, settings) => now.getMinutes() % whole(settings.stateCronTime, 1, 5) === 0,
        disabledKey: 'taskStateDisabled',
    },
    stats: { due: always, disabledKey: 'taskStatsDisabled' },
    commands: { due: always, disabledKey: 'taskCommandsDisabled' },
    // Each container's own expression decides
    pulls: { due: always, disabledKey: 'taskPullsDisabled' },
    health: { due: everyMinutes(15), disabledKey: 'taskHealthDisabled' },
    housekeeper: { due: everyMinutes(10), disabledKey: 'taskHousekeepingDisabled' },
    prune: {
        due: (now, settings) => now.getMinutes() === 0 && now.getHours() === whole(settings.autoPruneHour, 0, 12),
        disabledKey: 'taskPruneDisabled',
    },
    backup: { due: (now, settings) => hhmm(now.getHours(), now.getMinutes()) === normalizeBackupTime(settings.backupTime), disabledKey: null },
};

/** {name, due, disabledKey, run}. A job's run(ctx) may resolve {notifications}. */
const JOBS = [];
const running = new Set();

/** Writes a job's log lines to its file and the console. */
function logger(name) {
    return (message) => {
        console.log(`[cron-${name}] ${message}`);
        try {
            appendLog(`crons/${name}`, message);
        } catch (error) {
            console.error(`Cannot write the cron-${name} log: ${error.message}`);
        }
    };
}

/** `manual` is only there for a run asked for, not scheduled. */
const context = (name, { now = new Date(), settings = getSettings(), log = logger(name), manual } = {}) => ({
    now, settings, log, ...(manual && { manual }),
});

const isDisabled = (job, settings) => Boolean(job.disabledKey) && truthy(settings[job.disabledKey]);

/** Why the job cannot start now, if it cannot. */
function blocked(job, settings) {
    if (isDisabled(job, settings)) return 'disabled';
    return running.has(job.name) ? 'running' : null;
}

/** Sends what a job returned. Never rejects. */
async function send(result, log) {
    try {
        for (const { trigger, payload } of result?.notifications ?? []) await notify(trigger, payload);
    } catch (error) {
        log(`notifications not sent: ${error?.message ?? error}`);
    }
}

/** Never rejects. Delivery is not waited for, so a slow endpoint cannot hold the job. */
async function execute(job, ctx) {
    running.add(job.name);
    try {
        send(await job.run(ctx), ctx.log);
        return 'ran';
    } catch (error) {
        ctx.log(`failed: ${error?.message ?? error}`);
        return 'failed';
    } finally {
        running.delete(job.name);
    }
}

/** Runs a job now, whatever its schedule says. */
async function runJob(name, ctx) {
    const job = JOBS.find((candidate) => candidate.name === name);
    if (!job) throw new Error(`Unknown job: ${name}`);
    const full = context(name, ctx);
    return blocked(job, full.settings) || execute(job, full);
}

/** Starts the jobs due at `now` without waiting for them, and returns their names. */
async function tick(now, jobs = JOBS) {
    const settings = getSettings();
    const started = [];
    for (const job of jobs) {
        const ctx = context(job.name, { now, settings });
        try {
            if (!job.due(now, settings)) continue;
            const reason = blocked(job, settings);
            if (reason === 'running') ctx.log('skipped: the previous run is still active');
            if (reason) continue;
        } catch (error) {
            ctx.log(`not scheduled: ${error?.message ?? error}`);
            continue;
        }
        started.push(job.name);
        execute(job, ctx);
    }
    return started;
}

/** Ticks on every minute boundary. Missed minutes are not replayed. Returns stop. */
function start() {
    let timer;
    // The first minute boundary after `from`
    const arm = (from) => {
        const target = (Math.floor(from / MINUTE_MS) + 1) * MINUTE_MS;
        timer = setTimeout(() => {
            const early = target - Date.now();
            // The clock was set back: wait for the new next minute
            if (early > 1000) return arm(Date.now());
            // A timer a shade early still counts as its own minute
            const now = new Date(Math.max(target, Date.now()));
            tick(now).catch((error) => console.error(`Scheduler tick failed: ${error.message}`));
            arm(now.getTime());
        }, target - Date.now());
    };
    arm(Date.now());
    return () => clearTimeout(timer);
}

module.exports = { isDue, minuteTracker, whole, tick, runJob, start, logger, isDisabled, JOBS, SCHEDULES };
