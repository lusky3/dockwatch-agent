// Port of upstream's crons/housekeeper.php: drops the settings of long gone
// containers, records usage metrics, trims logs and old backups.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const getDb = require('../utils/database');
const { SUFFIX } = require('../utils/containerActions');
const { getOverviewStats } = require('../utils/containerStats');
const { runStrict } = require('../utils/dockerCli');
const { readJsonFile, writeJsonFile, CONFIG_DIR } = require('../utils/fileStore');
const { trimLogs } = require('../utils/logger');
const { whole } = require('../utils/schedule');
const { getContainerRows } = require('../utils/settings');

const DAY_SECONDS = 86_400;
const UNSEEN_DAYS = 14;
// usageMetricsRetention: daily, weekly, monthly
const RETENTION_DAYS = { 1: 1, 2: 7, 3: 30 };
const LOG_GROUPS = {
    crons: 'cronLogLength',
    notifications: 'notificationLogLength',
    ui: 'uiLogLength',
    api: 'apiLogLength',
};
const DEFAULT_BACKUP_KEEP = 7;

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

/** The stored process list. Others write the file too, so any shape is possible. */
function storedContainers() {
    const state = readJsonFile('state');
    return (Array.isArray(state) ? state : []).filter((c) => c?.Names);
}

/** The names of the containers here now. Rejects if Docker cannot be asked. */
async function liveNames() {
    const names = (await runStrict(['ps', '--all', '--format', '{{.Names}}'])).split(/[\n,]/).filter(Boolean);
    // One set aside by an update is still there under its real name. Another may be called that by its owner.
    return names.flatMap((name) => (name.endsWith(SUFFIX) ? [name, name.slice(0, -SUFFIX.length)] : [name]));
}

/** Just after midnight, drops the rows of containers gone for two weeks. */
async function removeGoneContainers({ now, log }) {
    if (now.getHours() !== 0 || now.getMinutes() > 5) return;
    const present = new Set(storedContainers().map((c) => md5(c.Names)));
    // An empty list says nothing about what is gone
    if (!present.size) return;

    const cutoff = now.getTime() / 1000 - UNSEEN_DAYS * DAY_SECONDS;
    const unseen = getContainerRows().filter(({ hash, lastUpdateCronTime: seen }) => !present.has(hash) && seen > 0 && seen < cutoff);
    if (!unseen.length) return;
    // The stored list can be from before one came back
    const live = new Set((await liveNames()).map(md5));
    if (!live.size) return;

    // Group links go with the row
    const remove = getDb().prepare('DELETE FROM container_settings WHERE id = ?');
    for (const { id, hash } of unseen) {
        if (live.has(hash)) continue;
        remove.run(id);
        log(`removed settings of container ${hash}`);
    }
}

async function recordUsage({ now, settings, log }) {
    const retention = Number(settings.usageMetricsRetention || 0);
    // Hourly, as upstream: the job runs every ten minutes
    if (!retention || now.getMinutes() >= 10) return;

    const containers = storedContainers();
    const { usage } = await getOverviewStats(containers);
    // Not measured, such as before the first state run. A counter of zero is a measurement.
    if (!usage.disk || !containers.some(({ stats }) => stats?.NetIO)) return;

    const timestamp = Math.floor(now.getTime() / 1000);
    const oldest = retention in RETENTION_DAYS ? timestamp - RETENTION_DAYS[retention] * DAY_SECONDS : -Infinity;
    const stored = readJsonFile('metrics')?.history;
    const history = {};
    for (const key of ['disk', 'netIO']) {
        let entries = Array.isArray(stored?.[key]) ? stored[key] : [];
        // The network counters start over when containers do
        if (key === 'netIO' && usage.netIO < entries.at(-1)?.value) entries = [];
        history[key] = [...entries, { timestamp, value: usage[key] }].filter((e) => e?.timestamp >= oldest);
    }
    writeJsonFile('metrics', { history });
    log('usage metrics recorded');
}

function trimOldLogs({ settings, log }) {
    for (const [group, setting] of Object.entries(LOG_GROUPS)) {
        const removed = trimLogs(group, whole(settings[setting], 1, 1));
        if (removed) log(`trimmed ${removed} lines from the ${group} logs`);
    }
}

const directories = (dir, pattern) => (fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && pattern.test(e.name)).map((e) => e.name)
    : []);

// The names sort by age, with -10 after -9 for those from the same second
const byAge = new Intl.Collator('en', { numeric: true }).compare;

/** Keeps the newest runs of backups/YYYYMMDD/HHmmss_<type>, some with a number after that. */
function removeOldBackups({ settings, log }) {
    const root = path.join(CONFIG_DIR, 'backups');
    const dates = directories(root, /^\d{8}$/);
    const runs = dates.flatMap((date) => directories(path.join(root, date), /^\d{6}_/).map((name) => `${date}/${name}`));
    for (const run of runs.sort(byAge).reverse().slice(whole(settings.backupKeep, 1, DEFAULT_BACKUP_KEEP))) {
        fs.rmSync(path.join(root, run), { recursive: true, force: true });
        log(`removed backup ${run}`);
    }
    for (const date of dates) {
        const dir = path.join(root, date);
        if (fs.readdirSync(dir).length) continue;
        fs.rmdirSync(dir);
        log(`removed empty backup directory ${date}`);
    }
}

const STEPS = [
    ['container cleanup', removeGoneContainers],
    ['usage metrics', recordUsage],
    ['log trimming', trimOldLogs],
    ['backup retention', removeOldBackups],
];

/** A step that fails is logged and does not stop the others. */
async function run(ctx) {
    for (const [name, step] of STEPS) {
        try {
            await step(ctx);
        } catch (error) {
            ctx.log(`${name} failed: ${error.message}`);
        }
    }
}

module.exports = { run };
