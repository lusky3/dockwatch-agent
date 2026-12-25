// What the columns of upstream's MySQL tables accept. Its importer drops a row
// that breaks one of these, so nothing here may be stored that does.
const crypto = require('node:crypto');
const { SETTINGS } = require('./migrations/002_upstream_schema');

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
/** Names of settings that something acts on. No other one may take their place. */
const KNOWN_SETTINGS = Object.keys(SETTINGS);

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

/** @param {Set<string>} names  of the settings there are */
function checkSetting(name, value, names) {
    check('settings', 'name', name);
    if (!names.has(name) && !KNOWN_SETTINGS.includes(name) && [...KNOWN_SETTINGS, ...names].some((other) => sameName(other, name))) {
        throw invalid(`The name '${name}' is already in use`);
    }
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

/**
 * Calls `rename(row, old, taken)` for each row whose `column` upstream takes for that of another. One of them
 * keeps its value: a `preferred` one, or else the first that did not have to be cut.
 * @param {object[]} originals  the rows as they are stored
 * @param {string[]} [reserved]  values that only a preferred row may have
 */
function fixUnique(rows, originals, column, rename, { preferred = () => false, reserved = [] } = {}) {
    const values = rows.map((row) => fold(row[column]));
    const reservedValues = reserved.map(fold);
    const isIn = (list, value) => list.some((other) => equal(other, value));
    const taken = (value) => isIn([...values, ...reservedValues], fold(value));
    const rank = (i) => {
        if (preferred(rows[i][column])) return 0;
        return String(rows[i][column]) === String(originals[i][column]) ? 1 : 2;
    };
    const ranks = rows.map((_, i) => rank(i));
    const kept = [...reservedValues];
    for (const i of rows.map((_, n) => n).sort((x, y) => ranks[x] - ranks[y] || x - y)) {
        if (ranks[i] && isIn(kept, values[i])) {
            rename(rows[i], originals[i], taken);
            values[i] = fold(rows[i][column]);
        }
        kept.push(values[i]);
    }
    return rows;
}

const fixNames = (table, rows, originals, warn, options) => fixUnique(rows, originals, 'name', (row, _, taken) => {
    const old = row.name;
    row.name = freeName(old, COLUMNS[table].name.length, taken);
    warn(`${table}: there is more than one '${old}', ${row.id ? `number ${row.id}` : 'one'} is now '${row.name}'`);
}, options);

const fixGroups = (rows, originals, warn) => fixUnique(rows, originals, 'hash', (row, _, taken) => {
    const old = row.name;
    if (taken(md5(old))) row.name = freeName(old, COLUMNS.container_groups.name.length, (name) => taken(md5(name)));
    row.hash = md5(row.name);
    warn(`container_groups: there is more than one group with the hash of '${old}', number ${row.id} is now '${row.name}'`);
});

// A container is found by the md5 of its name, so a row with any other hash is one nothing uses. It is kept all the same.
const isContainerHash = (hash) => /^[0-9a-f]{32}$/.test(hash);
const fixHashes = (rows, originals, warn) => fixUnique(rows, originals, 'hash', (row, original, taken) => {
    const old = row.hash;
    row.hash = md5(original.hash);
    while (taken(row.hash)) row.hash = md5(row.hash);
    warn(`container_settings: there is more than one row with the hash '${old}', number ${row.id} now has '${row.hash}'`);
}, { preferred: isContainerHash });

const isKnownSetting = (name) => KNOWN_SETTINGS.includes(name);
const fixSettings = (rows, warn) => fixNames('settings', rows.map((row) => fixSetting(row, warn)), rows, warn,
    { preferred: isKnownSetting, reserved: KNOWN_SETTINGS });

/**
 * `rows` with everything upstream would refuse changed to something it takes.
 * No row is left out. `warn` is told of each change that matters.
 */
function fixRows(table, rows, warn = () => {}) {
    if (table === 'settings') return fixSettings(rows, warn);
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
    if (table === 'container_settings') return fixHashes(fixed, rows, warn);
    return table === 'container_groups' ? fixGroups(fixed, rows, warn) : fixNames(table, fixed, rows, warn);
}

function fixSetting(row, warn) {
    const value = row.value ?? '';
    const name = fixColumn('settings', 'name', row.name);
    if (name !== row.name) warn(`setting '${row.name}': the name is longer than Dockwatch can store. It is now '${name}'`);
    const { length } = COLUMNS.container_settings.frequency;
    if (!CRON_SETTINGS.includes(name) || lengthOf(tidy(value)) <= length) return { ...row, name, value };
    warn(`setting ${row.name}: '${value}' is longer than the ${length} characters Dockwatch can store. It is now '${DEFAULT_CRON}'. Set a shorter one.`);
    return { ...row, value: DEFAULT_CRON };
}

module.exports = { check, checkSetting, fixRows, sameName, invalid };
