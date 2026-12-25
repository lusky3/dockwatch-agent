// What the columns of upstream's MySQL tables accept. Its importer drops a row
// that breaks one of these, so nothing here may be stored that does.
const crypto = require('node:crypto');

const DEFAULT_CRON = '0 2 * * *';
const CHECK_ONLY = 2;
const AUTO_UPDATE = 1;

const SMALLINT = { min: -32768, max: 32767 };
const INT = { min: -2147483648, max: 2147483647 };

const COLUMNS = {
    settings: { name: { length: 150 } },
    container_settings: {
        hash: { length: 100 }, frequency: { length: 25 }, autoRestartFrequency: { length: 100 },
        updates: SMALLINT, restartUnhealthy: SMALLINT, disableNotifications: SMALLINT, shutdownDelay: SMALLINT,
        shutdownDelaySeconds: SMALLINT, minAge: SMALLINT, autoRestart: SMALLINT, lastUpdateCronTime: INT,
    },
    container_groups: { hash: { length: 100 }, name: { length: 150 } },
    notification_link: { name: { length: 150 }, platform_id: SMALLINT },
    servers: { name: { length: 150 }, apikey: { length: 255 } },
};

/** Columns that hold a cron expression, by table. A shortened one would mean something else. */
const CRONS = ['frequency', 'autoRestartFrequency'];
const CRON_SETTINGS = ['updatesFrequency'];

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const lengthOf = (text) => [...String(text)].length;
const cut = (text, length) => [...String(text)].slice(0, length).join('');
const tidy = (cron) => String(cron).trim().replaceAll(/\s+/g, ' ');

// Unique keys of upstream's tables use utf8mb4_unicode_ci, which ignores case,
// accents and trailing spaces. So does this collator, but for the characters below.
const collator = new Intl.Collator('und', { sensitivity: 'base' });
const equal = (a, b) => collator.compare(a, b) === 0;
const isPadding = (char) => equal(char, ' ') || equal(char, '');

// Alike here, but not there. Each gets a character of its own that nobody types.
const APART = ['Øø\u01fe\u01ff', 'Đđ', 'Ðð', 'Łł', 'Ħħ\u210f', 'Її', 'Ўў', 'Ќќ', 'Ѓѓ', '\u2018', '\u2019', '\u201c', '\u201d'];
const FOLD = new Map(APART.flatMap((chars, i) => [...chars].map((char) => [char, String.fromCodePoint(0xe000 + i)])));
// Alike there, but not here
const ALIKE = { '\u06de': '', '\u0675': '\u0627\u0621', '\u0676': '\u0648\u0621', '\u0677': '\u06c7\u0621', '\u0678': '\u064a\u0621', '\ufbdd': '\u06c7\u0621' };
for (const [char, as] of Object.entries(ALIKE)) FOLD.set(char, as);
for (let n = 1; n <= 4; n += 1) FOLD.set(String.fromCodePoint(0x9f3 + n), String(n));
for (let code = 0x10d0; code <= 0x10f5; code += 1) FOLD.set(String.fromCodePoint(code), String.fromCodePoint(code - 0x30));

function fold(name) {
    // To it, all emoji and other characters above U+FFFF are one and the same
    const chars = [...String(name)].map((char) => (char.length > 1 ? '\uffff' : FOLD.get(char) ?? char));
    while (chars.length && isPadding(chars.at(-1))) chars.pop();
    return chars.join('');
}

/** Whether upstream's database takes the two for one. */
const sameName = (a, b) => equal(fold(a), fold(b));

const invalid = (message) => Object.assign(new Error(message), { status: 400 });

/** `value` as the column stores it. Throws a 400 if upstream could not store it. */
function check(table, column, value) {
    const limit = COLUMNS[table]?.[column];
    if (!limit || value === null) return value;
    if (limit.length) {
        const text = CRONS.includes(column) ? tidy(value) : String(value);
        if (lengthOf(text) > limit.length) throw invalid(`${column} is longer than ${limit.length} characters`);
        return text;
    }
    // PHP's false arrives as an empty string
    const number = Number(value);
    if (!Number.isInteger(number) || number < limit.min || number > limit.max) throw invalid(`${column} is not a whole number that can be stored`);
    return number;
}

function checkSetting(name, value) {
    check('settings', 'name', name);
    if (!CRON_SETTINGS.includes(name)) return value;
    const { length } = COLUMNS.container_settings.frequency;
    if (lengthOf(tidy(value)) > length) throw invalid(`${name} is longer than ${length} characters`);
    return tidy(value);
}

function fixColumn(table, column, value) {
    const limit = COLUMNS[table][column];
    if (limit.length) return cut(CRONS.includes(column) ? tidy(value ?? '') : value ?? '', limit.length);
    return Math.min(limit.max, Math.max(limit.min, Math.trunc(Number(value)) || 0));
}

/** Without a schedule that fits, a container is neither updated nor restarted at a time nobody chose. */
function fixCrons(row, warn) {
    const fixed = { ...row };
    for (const column of CRONS) {
        const { length } = COLUMNS.container_settings[column];
        if (row[column] === undefined || lengthOf(tidy(row[column] ?? '')) <= length) continue;
        fixed[column] = DEFAULT_CRON;
        const auto = column === 'frequency' ? Number(row.updates) === AUTO_UPDATE : Number(row.autoRestart) !== 0;
        if (column === 'frequency' && auto) fixed.updates = CHECK_ONLY;
        if (column === 'autoRestartFrequency') fixed.autoRestart = 0;
        const consequence = column === 'frequency' ? 'only checked for updates' : 'no longer restarted on a schedule';
        warn(`container ${row.hash}: ${column} '${row[column]}' is longer than the ${length} characters Dockwatch can store. `
            + `It is now '${DEFAULT_CRON}'${auto ? ` and the container is ${consequence}` : ''}. Set a shorter one.`);
    }
    return fixed;
}

/** `base`, numbered so that `taken` does not have it. */
function freeName(base, length, taken) {
    for (let n = 2; ; n += 1) {
        const end = ` (${n})`;
        const name = cut(base, length - end.length) + end;
        if (!taken(name)) return name;
    }
}

function fixNames(table, rows, warn) {
    const { length } = COLUMNS[table].name;
    return rows.map((row, i) => {
        const taken = (name) => rows.some((other) => other !== row && sameName(other.name, name));
        // The first one keeps the name
        if (!rows.slice(0, i).some((other) => sameName(other.name, row.name))) return row;
        const old = row.name;
        row.name = freeName(old, length, taken);
        warn(`${table}: there is more than one '${old}', number ${row.id} is now '${row.name}'`);
        return row;
    });
}

function fixGroups(rows, warn) {
    const taken = (hash) => rows.some((other) => sameName(other.hash, hash));
    return rows.map((row, i) => {
        if (!rows.slice(0, i).some((other) => sameName(other.hash, row.hash))) return row;
        const old = row.name;
        if (taken(md5(old))) row.name = freeName(old, COLUMNS.container_groups.name.length, (name) => taken(md5(name)));
        row.hash = md5(row.name);
        warn(`container_groups: there is more than one group with the hash of '${old}', number ${row.id} is now '${row.name}'`);
        return row;
    });
}

/**
 * `rows` with everything upstream would refuse changed to something it takes.
 * No row is left out. `warn` is told of each change that matters.
 */
function fixRows(table, rows, warn = () => {}) {
    if (table === 'settings') return rows.map((row) => fixSetting(row, warn));
    if (!COLUMNS[table]) return rows;
    const fixed = rows.map((row) => {
        const next = table === 'container_settings' ? fixCrons(row, warn) : { ...row };
        for (const column of Object.keys(COLUMNS[table])) {
            if (next[column] === undefined) continue;
            const value = fixColumn(table, column, next[column]);
            // The value itself can be a key
            if (next[column] !== null && String(value) !== String(next[column]) && !CRONS.includes(column)) {
                warn(`${table}: ${column} of number ${row.id} was changed to what Dockwatch can store`);
            }
            next[column] = value;
        }
        return next;
    });
    if (table === 'container_groups') return fixGroups(fixed, warn);
    return table === 'notification_link' || table === 'servers' ? fixNames(table, fixed, warn) : fixed;
}

function fixSetting(row, warn) {
    const value = row.value ?? '';
    const { length } = COLUMNS.container_settings.frequency;
    if (!CRON_SETTINGS.includes(row.name) || lengthOf(tidy(value)) <= length) return { ...row, value };
    warn(`setting ${row.name}: '${value}' is longer than the ${length} characters Dockwatch can store. It is now '${DEFAULT_CRON}'. Set a shorter one.`);
    return { ...row, value: DEFAULT_CRON };
}

module.exports = { check, checkSetting, fixRows, sameName, invalid };
