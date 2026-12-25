// Ports of upstream's notification templates, test payloads and message
// builders. The wording is upstream's; its broken escaping, empty Mattermost
// tables and missing Telegram security message are fixed rather than copied.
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
const container = (entry) => text(entry.container);

// Text stays as it is, sizes in bytes are converted
const imageSize = (value) => (/^\d*(\.\d+)?$/.test(text(value)) ? size(value) : text(value));
const image = (entry) => `${text(entry.cr)} (${imageSize(entry.size)})`;

const LEVELS = ['Critical', 'High', 'Medium', 'Low', 'Unknown'];

/** What a health alert says happened, `restarted` being the epoch of a restart or nothing. */
const healthOutcome = (restarted) => (Number(restarted) > 0 ? `Restarted at ${clock(new Date(restarted * 1000))}` : 'Unhealthy');

/*
 * The parts both builders share take `esc`, which makes a piece of plain text
 * safe for the platform: values and the words around them, never markup.
 */

/** The lines of a security, intrusion or backup message. */
function details(payload, esc) {
    let lines;
    if (payload.event === 'backup') {
        lines = [`Type: ${text(payload.type)}`, `Status: ${text(payload.status)}`];
        if (payload.runtime) lines.push(`Runtime: ${payload.runtime}`);
        if (payload.size) lines.push(`Size: ${payload.size}`);
    } else {
        lines = [`Type: ${text(payload.type)}`, `IP: ${text(payload.ip)}`, `Method: ${text(payload.method)}`, `URI: ${text(payload.uri)}`];
        for (const [key, label] of [['username', 'Username'], ['apikey', 'API key'], ['container', 'Container'], ['token', 'Token'], ['details', 'Details']]) {
            if (payload[key]) lines.push(`${label}: ${payload[key]}`);
        }
    }
    return `${lines.map((line) => esc(line)).join('\n')}\n\n`;
}

function vulnerabilities(payload, esc) {
    const counts = LEVELS.map((level) => `${esc(`- ${level}: ${text(payload[level.toLowerCase()])}`)}\n`).join('');
    return `${esc(`Containers: ${text(payload.containers)}`)}\n\n*Vulnerabilities*:\n${counts}\n`;
}

function usage(payload, esc) {
    let message = '';
    for (const [key, label] of [['mem', 'Memory'], ['cpu', 'CPU']]) {
        if (!payload[key]) continue;
        message += `*${label}* ${esc(`(>= ${text(payload[`${key}Threshold`])}%):`)}\n`;
        for (const entry of payload[key]) message += `${esc(`- ${text(entry.container)} → ${text(entry.usage)}%`)}\n`;
        message += '\n';
    }
    return message;
}

// Every character MarkdownV2 reserves
const escapeTelegram = (value) => text(value).replaceAll(/[_*[\]()~`>#+\-=|{}.!\\]/g, String.raw`\$&`);

// Telegram refuses a longer message
const TELEGRAM_LIMIT = 4095;
const BULLET = String.raw`\- `;

// Markup left open would be refused, so a line holding some is never cut
const hasMarkup = (line) => /[*_`]/.test(line.replaceAll(/\\./g, ''));

/** `line` cut to `length`, without half an escape or half a character. */
function cut(line, length) {
    const head = line.slice(0, Math.max(0, length)).replace(/[\uD800-\uDBFF]$/, '');
    const backslashes = head.length - head.replace(/\\+$/, '').length;
    return backslashes % 2 ? head.slice(0, -1) : head;
}

/** Drops lines from the end, saying how many list entries went with them. */
function truncate(message, tail) {
    if (message.length + tail.length <= TELEGRAM_LIMIT) return message + tail;
    const lines = message.split('\n');
    // Room for the longest note
    const room = TELEGRAM_LIMIT - tail.length - `\n… and ${lines.length} more`.length;
    const kept = [];
    let length = 0;
    for (const line of lines) {
        if (length + line.length + 1 > room) break;
        kept.push(line);
        length += line.length + 1;
    }
    let dropped = lines.slice(kept.length).filter((line) => line.startsWith(BULLET)).length;
    // With no entry to count, such as one huge detail, keep what fits of it
    const next = lines[kept.length];
    if (!dropped && !hasMarkup(next)) kept.push(cut(next, room - length));
    const note = dropped ? `… and ${dropped} more` : '…';
    return `${kept.join('\n').trimEnd()}\n${note}${tail}`;
}

// It goes in italics, which must close on the same line
const serverName = (payload) => text(payload.server?.name).replaceAll(/\s+/g, ' ').trim();

/** `title` with a line for each entry, or with upstream's count of them. */
function list(title, entries, line) {
    if (!entries) return '';
    if (!Array.isArray(entries)) return `${title} ${escapeTelegram(entries)}\n\n`;
    return `${title}\n${entries.map((entry) => `${escapeTelegram(`- ${line(entry)}`)}\n`).join('')}\n`;
}

function buildTelegramMessage(payload, test = false) {
    const esc = escapeTelegram;
    // An empty italic is refused, so no name means no line
    const server = serverName(payload) ? `Server: _${esc(serverName(payload))}_\n` : '';
    const heading = (title) => `${APP_NAME}: ${title}\n${server}`;
    const builders = {
        test: () => `${APP_NAME}: Test\n\n${esc(payload.message)}\n\n`,
        health: () => `${heading('Health')}\n*${esc(payload.container)}* → ${esc(healthOutcome(payload.restarted))}\n\n`,
        prune: () => `${heading('Pruned')}\n`
            + list('*Networks:*', payload.network, String)
            + list('*Volumes:*', payload.volume, (v) => truncateMiddle(String(v), 20))
            + list('*Images:*', payload.image, String)
            + list('*Image List:*', payload.imageList, image),
        state: () => `${heading('Container state change')}\n`
            + list('*Added*:', payload.added, container)
            + list('*Removed*:', payload.removed, container)
            + list('*Changed*:', payload.changes, change),
        updates: () => `${heading('Updates')}\n`
            + list('*Available*:', payload.available, container)
            + list('*Updated*:', payload.updated, update),
        usage: () => `${heading('High usage')}\n${usage(payload, esc)}`,
        security: () => heading('Security') + vulnerabilities(payload, esc),
        intrusion: () => heading('Intrusion') + details(payload, esc),
        backup: () => heading('Backup') + details(payload, esc),
    };
    const message = Object.hasOwn(builders, payload.event) ? builders[payload.event]() : '';
    // Inside a code span the brackets need no escape
    return truncate(message, test ? TEST_MARK : '');
}

const named = (entries) => (entries ?? []).filter((entry) => text(entry.container).trim());

// A pipe or a line break would break the table
const cell = (value) => text(value).replaceAll(/\r?\n/g, ' ').replaceAll('|', String.raw`\|`);

/** A row for a list of names or a count, or none when there is neither. */
function row(label, values) {
    if (!values) return [];
    const joined = Array.isArray(values) ? values.filter((v) => text(v).trim()).join(', ') : values;
    return joined ? [`| ${label} | ${cell(joined)} |`] : [];
}

/** A table with no rows is no message. */
const table = (header, column, rows) => (rows.length
    ? `${header}| Type | ${column} |\n| ----- | ----- |\n${rows.join('\n')}\n`
    : '');

// A count, or each entry through `line`
const each = (entries, line) => (Array.isArray(entries) ? entries.map(line) : entries);

function buildMattermostMessage(payload, test = false) {
    const plain = text;
    const server = `Server: _${serverName(payload)}_\n`;
    const heading = (title) => `##### ${APP_NAME}: ${title}\n${server}`;
    const warning = (title) => `##### :warning: ${APP_NAME}: ${title}\n${server}`;
    const builders = {
        test: () => `##### ${APP_NAME}: Test\n\n${text(payload.message)}\n\n`,
        health: () => `${heading('Health')}\n*${text(payload.container)}* → ${healthOutcome(payload.restarted)}\n\n`,
        prune: () => table(`${heading('Pruned')}\n`, 'Pruned', [
            ...row('Networks', payload.network),
            ...row('Volumes', each(payload.volume, (v) => truncateMiddle(String(v), 20))),
            ...row('Images', payload.image),
            ...row('Image List', each(payload.imageList, image)),
        ]),
        state: () => table(`${heading('Container state change')}\n`, 'Container', [
            ...row('Added', named(payload.added).map(container)),
            ...row('Removed', named(payload.removed).map(container)),
            ...row('Changed', named(payload.changes).map(change)),
        ]),
        updates: () => table(`${heading('Updates')}\n`, 'Container', [
            ...row('Available', named(payload.available).map(container)),
            ...row('Updated', named(payload.updated).map(update)),
        ]),
        usage: () => `${warning('High usage')}\n${usage(payload, plain)}`,
        security: () => heading('Security') + vulnerabilities(payload, plain),
        intrusion: () => warning('Intrusion') + details(payload, plain),
        backup: () => heading('Backup') + details(payload, plain),
    };
    const message = Object.hasOwn(builders, payload.event) ? builders[payload.event]() : '';
    return test ? message + TEST_MARK : message;
}

module.exports = { filterPayload, testPayloads, buildTelegramMessage, buildMattermostMessage };
