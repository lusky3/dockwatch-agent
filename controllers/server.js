const pkg = require('../package.json');
const { readLog, logExists, deleteLog, purgeGroup } = require('../utils/logger');
const { readJsonFile } = require('../utils/fileStore');
const { getState, getContainerStats, getOverviewStats, getUsageMetrics } = require('../utils/containerStats');

const fail = (res, error) => {
    const status = error.status || 500;
    res.status(status).json({ code: status, error: error.message });
};

/** Requires `key`, then wraps what fn returns as the result. */
const handle = (key, fn) => async (req, res) => {
    const value = req.params_?.[key];
    if (key && !value) return res.status(400).json({ code: 400, error: `Missing ${key} parameter` });
    try {
        res.json({ code: 200, response: { result: await fn(value) } });
    } catch (error) {
        fail(res, error);
    }
};

const getServerPing = handle(null, () => `v${pkg.version} - v${pkg.version}`);

// No `result` wrapper, as upstream
const getServerTime = (req, res) => {
    res.json({
        code: 200,
        response: {
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            time: new Date().toISOString()
        }
    });
};

// --- Logs: JSON strings, shaped like upstream's functions/logger.php ---

function viewLog(name) {
    if (!logExists(name)) return JSON.stringify({ header: '', log: '', error: 'Selected log file not found' });
    const lines = readLog(name).split(/(?<=\n)/).filter(Boolean);
    const width = String(lines.length).length;
    const log = lines.map((line, i) => `${String(i + 1).padEnd(width)} | ${line}`).join('');
    return JSON.stringify({
        header: `Lines: ${lines.length}`,
        log: log.replaceAll('[ERROR]', '<span class="text-danger">[ERROR]</span>'),
        error: ''
    });
}

const getServerLog = handle('name', viewLog);
const postLogDelete = handle('log', (log) => JSON.stringify({ deleted: deleteLog(log) }));
const postLogPurge = handle('group', (group) => JSON.stringify({ deleted: purgeGroup(group) }));

// --- Tasks: only the ones that read something. The agent has no crons. ---

const TASKS = {
    processList: getState,
    stateFile: getState,
    pullFile: () => readJsonFile('pull'),
    dependencyFile: () => readJsonFile('dependency'),
    containersList: getContainerStats,
    overviewStats: getOverviewStats,
    metrics: getUsageMetrics,
};

const postTaskRun = handle('task', async (task) => (Object.hasOwn(TASKS, task)
    ? JSON.stringify(await TASKS[task]())
    : `Task '${task}' is not supported by dockwatch-agent`));

module.exports = {
    getServerPing, getServerTime,
    getServerLog, postLogDelete, postLogPurge, postTaskRun
};
