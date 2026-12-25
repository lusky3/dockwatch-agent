// Port of upstream's functions/stats.php, for this host only.
const crypto = require('node:crypto');
const getDb = require('./database');
const { readJsonFile } = require('./fileStore');
const { getExpandedProcessList } = require('./processList');

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const pad = (n) => String(n).padStart(2, '0');

/** Live state, or the stored state file when docker is unavailable. */
async function getState() {
    try {
        return await getExpandedProcessList();
    } catch {
        return readJsonFile('state');
    }
}

function uptime(startedAt) {
    const ms = Math.abs(Date.now() - Date.parse(startedAt));
    // Docker gives year 1 to a container that never started
    if (Number.isNaN(ms) || startedAt.startsWith('0001-')) return '00h00m';
    const minutes = Math.floor(ms / 60_000);
    return `${pad(Math.floor(minutes / 60))}h${pad(minutes % 60)}m`;
}

// Unmatched parts are [] as they are upstream
function parsePorts(value) {
    const ports = [];
    for (const port of String(value || '').split(',')) {
        const match = (pattern) => {
            const found = port.trim().match(pattern);
            return found ? found.slice(1).find(Boolean) : undefined;
        };
        const publicPort = match(/:(\d+)->|->(\d+)\//);
        const privatePort = match(/->(\d+)\//);
        if (!publicPort && !privatePort) continue;
        ports.push({
            ip: match(/^(\d+\.\d+\.\d+\.\d+|\[?::\]?):/)?.replace(/[[\]]/g, '').replace('::', '') || [],
            publicPort: publicPort || match(/:(\d+)\/|^(\d+)\//) || [],
            privatePort: privatePort || [],
            protocol: match(/\/(\w+)/) || [],
        });
    }
    return ports;
}

const dateTime = (seconds) => {
    const d = new Date(seconds * 1000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

function updateStatus(name, pulls) {
    const hash = md5(name);
    const pull = pulls?.[hash];
    if (!pull) return [];
    const settings = getDb().prepare('SELECT updates FROM container_settings WHERE hash = ?').get(hash);
    let status = pull.regctlDigest === pull.imageDigest ? 'Up to date' : 'Outdated';
    if (settings && Number(settings.updates) === 0) status = 'Ignored';
    return { pull: status, lastPull: dateTime(pull.checked) };
}

function toContainer(process, pulls) {
    const inspect = process.inspect?.[0];
    const dependsOn = inspect?.Config?.Labels?.['com.docker.compose.depends_on'] || '';
    const stats = process.stats || {};
    return {
        id: process.ID,
        name: process.Names,
        image: process.Image,
        imageSize: process.size ?? null,
        status: process.State,
        health: inspect?.State?.Health?.Status ?? null,
        createdAt: process.CreatedAt,
        uptime: uptime(inspect?.State?.StartedAt),
        networkMode: process.Networks || `container:${dependsOn.split(':')[0]}`,
        ports: parsePorts(process.Ports),
        dockwatch: updateStatus(process.Names, pulls),
        usage: {
            cpuPerc: stats.CPUPerc ?? null,
            memPerc: stats.MemPerc ?? null,
            memSize: stats.MemUsage ?? null,
            blockIO: stats.BlockIO ?? null,
            netIO: stats.NetIO ?? null,
        },
        vulns: { scanned: false, critical: 0, high: 0, medium: 0, low: 0 }, // the agent runs no scanner
        server: 'local',
    };
}

/** `processes` defaults to the live list. */
async function getContainerStats(processes) {
    const state = processes ?? await getState();
    const pulls = readJsonFile('pull');
    return (Array.isArray(state) ? state : []).map((process) => toContainer(process, pulls));
}

const UNITS = { b: 0, kb: 1, mb: 2, gb: 3, tb: 4 };

/** Docker's decimal sizes, such as "1.5kB" */
function bytesFromString(value) {
    const found = /^\s*([\d.]+)\s*([a-z]+)/i.exec(value || '');
    const exponent = found && UNITS[found[2].toLowerCase()];
    return exponent === undefined || exponent === null ? 0 : Math.round(Number(found[1]) * 1000 ** exponent);
}

async function getOverviewStats(processes) {
    const stats = {
        status: { running: 0, stopped: 0, total: 0 },
        health: { healthy: 0, unhealthy: 0, unknown: 0 },
        updates: { uptodate: 0, outdated: 0, unchecked: 0, ignored: 0 },
        vulns: { scanned: 0, critical: 0, high: 0, medium: 0, low: 0 },
        usage: { disk: 0, cpu: 0, memory: 0, netIO: 0 },
        network: {},
        ports: {},
    };
    const PULLS = { 'Up to date': 'uptodate', Outdated: 'outdated', Ignored: 'ignored' };

    for (const container of await getContainerStats(processes)) {
        if (container.status === 'running') stats.status.running++;
        if (container.status === 'exited') stats.status.stopped++;
        stats.status.total = stats.status.running + stats.status.stopped;

        if (container.status === 'running') {
            if (container.health === null) stats.health.unknown++;
            else if (Object.hasOwn(stats.health, container.health)) stats.health[container.health]++;
        }

        stats.updates[PULLS[container.dockwatch.pull] || 'unchecked']++;

        const { usage, networkMode } = container;
        stats.usage.disk += bytesFromString(container.imageSize);
        stats.usage.cpu += Number.parseFloat(usage.cpuPerc) || 0;
        stats.usage.memory += Number.parseFloat(usage.memPerc) || 0;
        if (!networkMode.startsWith('container:')) stats.usage.netIO += bytesFromString(usage.netIO);

        stats.network[networkMode] = (Object.hasOwn(stats.network, networkMode) ? stats.network[networkMode] : 0) + 1;

        if (!networkMode.startsWith('container:') && !networkMode.startsWith('host')) {
            const published = container.ports.map((p) => p.publicPort).filter((p) => p.length);
            stats.ports[container.name] = [...new Set(published)];
        }
    }
    return stats;
}

/** byteConversion(): 1024-based, 0 for nothing */
function byteConversion(bytes) {
    if (bytes <= 0) return '0';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${Math.round((bytes / 1024 ** power) * 100) / 100} ${units[power]}`;
}

const PERIODS = { 1: 'day', 2: 'week' };

/** null unless the primary has switched usage metrics on for this agent. */
function getUsageMetrics() {
    const retention = Number(getDb().prepare("SELECT value FROM settings WHERE name = 'usageMetricsRetention'").get()?.value || 0);
    if (!retention) return null;

    const history = readJsonFile('metrics')?.history || {};
    const period = PERIODS[retention] || 'month';
    return Object.fromEntries(['disk', 'netIO'].map((key) => {
        const entries = history[key] || [];
        if (entries.length <= 1) return [key, `+0 B over last ${period}`];
        const change = entries.at(-1).value - entries[0].value;
        const text = byteConversion(Math.abs(change)) + (change === 0 ? ' B' : '');
        return [key, `${change > 0 ? '+' : '-'}${text} over last ${period}`];
    }));
}

module.exports = { getState, getContainerStats, getOverviewStats, getUsageMetrics, byteConversion };
