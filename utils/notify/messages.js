// Ports of upstream's notification templates, test payloads and message
// builders. The text is upstream's to the byte, quirks included.
const { byteConversion } = require('../containerStats');

const APP_NAME = 'Dockwatch';
const APP_IMAGE = 'ghcr.io/notifiarr/dockwatch:main';

const UPDATE_FIELDS = ['available', 'updated'];
const STATE_FIELDS = ['changes', 'added', 'removed'];
const USAGE_FIELDS = ['container', 'usage', 'cpu', 'cpuThreshold', 'mem', 'memThreshold'];

/** The payload fields each trigger may send, besides `event`. */
const TEMPLATES = {
    health: ['container', 'restarted'],
    prune: ['network', 'volume', 'image', 'imageList'],
    added: STATE_FIELDS,
    removed: STATE_FIELDS,
    stateChange: STATE_FIELDS,
    test: ['title', 'message'],
    updated: UPDATE_FIELDS,
    updates: UPDATE_FIELDS,
    cpuHigh: USAGE_FIELDS,
    memHigh: USAGE_FIELDS,
    security: ['changed', 'containers', 'total', 'running', 'critical', 'high', 'medium', 'low', 'unknown', 'details'],
    intrusion: ['type', 'time', 'ip', 'method', 'uri', 'referrer', 'userAgent', 'username', 'apikey', 'container', 'token', 'details'],
    backup: ['type', 'status', 'runtime', 'size'],
};

// What PHP reads as false
const isEmpty = (value) => !value || value === '0' || (Array.isArray(value) && !value.length);

/** A copy with only the trigger's fields, and none of them empty. */
function filterPayload(trigger, payload) {
    const fields = ['event', ...(Object.hasOwn(TEMPLATES, trigger) ? TEMPLATES[trigger] : [])];
    return Object.fromEntries(Object.entries(payload ?? {}).filter(([key, value]) => fields.includes(key) && !isEmpty(value)));
}

const DIGEST = '1ede6888ea9ca58217f6100218548b9b5d0720390452d5be6d3f83ac2449956c';
const app = [{ container: APP_NAME }];

/** getTestPayloads(), by trigger name. */
const testPayloads = () => ({
    updated: {
        event: 'updates',
        updated: [{ container: APP_NAME, image: APP_IMAGE, pre: { version: '0.0.0', digest: DIGEST }, post: { version: '0.0.1', digest: DIGEST } }],
    },
    updates: { event: 'updates', available: app },
    stateChange: { event: 'state', changes: [{ container: APP_NAME, previous: 'Exited', current: 'Running' }] },
    added: { event: 'state', added: app },
    removed: { event: 'state', removed: app },
    prune: {
        event: 'prune',
        network: [`${APP_NAME.toLowerCase()}_default`],
        volume: [DIGEST],
        image: ['9ae98bd7cfec', '4f12ad575d3d'],
        imageList: [{ cr: APP_IMAGE, created: Math.floor(Date.now() / 1000), size: '400000' }],
    },
    cpuHigh: { event: 'usage', cpu: [{ container: APP_NAME, usage: '12.34' }], cpuThreshold: '10' },
    memHigh: { event: 'usage', mem: [{ container: APP_NAME, usage: '12.34' }], memThreshold: '10' },
    health: { event: 'health', container: APP_NAME, restarted: Math.floor(Date.now() / 1000) },
    test: { event: 'test', title: `${APP_NAME} test`, message: `This is a test message sent from ${APP_NAME}` },
    security: {
        event: 'security', changed: true, containers: 1, total: 1, running: 1, critical: 1, high: 1, medium: 1, low: 1, unknown: 1,
        details: {
            [APP_IMAGE]: [{
                id: 'CVE-2026-22184', pkg: 'zlib', installed: '1.3.1-r2', fixed: '1.3.2-r0', status: 'fixed', severity: 'HIGH',
                title: 'zlib: zlib: Arbitrary code execution via buffer overflow in untgz utility',
                published: '2026-01-07T21:16:01.563Z', changeType: 'updated',
            }],
        },
    },
    intrusion: {
        event: 'intrusion', type: 'invalid_login', time: new Date().toISOString(), ip: '192.0.2.50', method: 'POST', uri: '/ajax/login.php',
        referrer: 'https://dockwatch.example/login.php', userAgent: 'Mozilla/5.0', username: 'admin', details: '{"failureCount":3}',
    },
    backup: { event: 'backup', type: 'manual', status: 'success', runtime: '4s', size: '1.2 MiB' },
});

const TEST_MARK = '`[TEST NOTIFICATION]`';

// What PHP prints for a missing value
const text = (value) => String(value ?? '');

// date('g:i A')
function clock(date = new Date()) {
    const hours = date.getHours();
    return `${hours % 12 || 12}:${String(date.getMinutes()).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
}

const truncateMiddle = (value, max) => {
    if (value.length <= max) return value;
    const half = Math.floor((max - 5) / 2);
    return `${value.slice(0, half)}.....${value.slice(-half)}`;
};

const size = (bytes) => byteConversion(Number(bytes) || 0);

const update = (u) => `${text(u.container)} [${text(u.pre?.version)} → ${text(u.post?.version)}]`;
const change = (c) => `${text(c.container)} [${text(c.previous)} → ${text(c.current)}]`;

/** The lines the two builders share: intrusion and backup. */
function details(payload) {
    if (payload.event === 'backup') {
        return `Type: ${text(payload.type)}\nStatus: ${text(payload.status)}\n`
            + (payload.runtime ? `Runtime: ${payload.runtime}\n` : '')
            + (payload.size ? `Size: ${payload.size}\n` : '')
            + '\n';
    }
    let message = `Type: ${text(payload.type)}\nIP: ${text(payload.ip)}\nMethod: ${text(payload.method)}\nURI: ${text(payload.uri)}\n`;
    for (const [key, label] of [['username', 'Username'], ['apikey', 'API key'], ['container', 'Container'], ['token', 'Token'], ['details', 'Details']]) {
        if (payload[key]) message += `${label}: ${payload[key]}\n`;
    }
    return `${message}\n`;
}

function usage(payload) {
    let message = '';
    for (const [key, label] of [['mem', 'Memory'], ['cpu', 'CPU']]) {
        if (!payload[key]) continue;
        message += `*${label}* (>= ${text(payload[`${key}Threshold`])}%):\n`;
        for (const entry of payload[key]) message += `- ${text(entry.container)} → ${text(entry.usage)}%\n`;
        message += '\n';
    }
    return message;
}

const list = (title, entries, line) => (entries ? `${title}\n${entries.map((entry) => `- ${line(entry)}\n`).join('')}\n` : '');
const container = (entry) => text(entry.container);

/** MarkdownV2 escaping of the characters upstream escapes. */
const escapeTelegram = (message) => message.replaceAll(/[-.()<>=[\]_]/g, String.raw`\$&`);

function buildTelegramMessage(payload, test = false) {
    const server = `Server: _${text(payload.server?.name)}_\n`;
    const heading = (title) => `${APP_NAME}: ${title}\n${server}`;
    const builders = {
        test: () => `${APP_NAME}: Test\n\n${text(payload.message)}\n\n`,
        health: () => `${heading('Health')}\n*${text(payload.container)}* → Restarted at ${clock()}\n\n`,
        prune: () => `${heading('Pruned')}\n`
            + list('*Networks:*', payload.network, (n) => n.replaceAll('_', String.raw`\_`))
            + list('*Volumes:*', payload.volume, (v) => truncateMiddle(v, 20))
            + list('*Images:*', payload.image, String)
            + list('*Image List:*', payload.imageList, (i) => `${text(i.cr)} (${size(i.size)})`),
        state: () => `${heading('Container state change')}\n`
            + list('*Added*:', payload.added, container)
            + list('*Removed*:', payload.removed, container)
            + list('*Changed*:', payload.changes, change),
        updates: () => `${heading('Updates')}\n`
            + list('*Available*:', payload.available, container)
            + list('*Updated*:', payload.updated, update),
        usage: () => `${heading('High usage')}\n${usage(payload)}`,
        intrusion: () => heading('Intrusion') + details(payload),
        backup: () => heading('Backup') + details(payload),
    };
    const message = Object.hasOwn(builders, payload.event) ? builders[payload.event]() : '';
    return escapeTelegram(test ? message + TEST_MARK : message);
}

const named = (entries, key = 'container') => (entries ?? []).filter((entry) => String(entry[key] ?? '').trim());

/** A table with no rows is no message. */
const table = (header, column, rows) => (rows.length
    ? `${header}| Type | ${column} |\n| ----- | ----- |\n${rows.join('\n')}\n`
    : '');

const row = (label, values, separator = ', ') => (values.length ? [`| ${label} | ${values.join(separator)} |`] : []);

function mattermostPrune(header, payload) {
    // Upstream only appends a volume, image or list entry to a list that
    // already has one, so those rows are empty and an image list drops it all
    if (payload.imageList) return '';
    const rows = [
        ...row('Networks', (payload.network ?? []).filter((n) => n.trim())),
        ...(payload.volume ? ['| Volumes |  |'] : []),
        ...(payload.image ? ['| Images |  |'] : []),
    ];
    return table(header, 'Pruned', rows);
}

function mattermostState(header, payload) {
    const rows = [
        ...row('Added', named(payload.added).map(container)),
        ...row('Removed', named(payload.removed).map(container)),
        // Upstream's condition is inverted: the row appears only with no names
        ...(payload.changes && !named(payload.changes).length ? ['| Changed |  |'] : []),
    ];
    return table(header, 'Container', rows);
}

function buildMattermostMessage(payload, test = false) {
    const server = `Server: _${text(payload.server?.name)}_\n`;
    const heading = (title) => `##### ${APP_NAME}: ${title}\n${server}`;
    const warning = (title) => `##### :warning: ${APP_NAME}: ${title}\n${server}`;
    const builders = {
        test: () => `##### ${APP_NAME}: Test\n\n${text(payload.message)}\n\n`,
        health: () => `${heading('Health')}\n*${text(payload.container)}* → Restarted at ${clock()}\n\n`,
        prune: () => mattermostPrune(`${heading('Pruned')}\n`, payload),
        state: () => mattermostState(`${heading('Container state change')}\n`, payload),
        updates: () => table(`${heading('Updates')}\n`, 'Container', [
            ...row('Available', named(payload.available).map(container)),
            ...row('Updated', named(payload.updated).map(update), '\n'),
        ]),
        usage: () => `${warning('High usage')}\n${usage(payload)}`,
        security: () => `${heading('Security')}Containers: ${text(payload.containers)}\n\n*Vulnerabilities*:\n`
            + ['Critical', 'High', 'Medium', 'Low', 'Unknown'].map((level) => `- ${level}: ${text(payload[level.toLowerCase()])}\n`).join('')
            + '\n',
        intrusion: () => warning('Intrusion') + details(payload),
        backup: () => heading('Backup') + details(payload),
    };
    const message = Object.hasOwn(builders, payload.event) ? builders[payload.event]() : '';
    return test ? message + TEST_MARK : message;
}

module.exports = { filterPayload, testPayloads, buildTelegramMessage, buildMattermostMessage };
