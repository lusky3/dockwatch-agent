const crypto = require('node:crypto');
const getDb = require('../utils/database');
const { truthy } = require('../middleware/params');
const { appendLog } = require('../utils/logger');
const { MIGRATION } = require('../utils/upstreamDump');
const { check, checkSetting, sameName, invalid } = require('../utils/limits');

// Values upstream could not store are refused (utils/limits.js), so that a full
// Dockwatch can take the database over.
// Result shapes follow upstream's api/database/endpoints.php: lists are objects
// keyed by id, except groups and links.

const CONTAINER_COLUMNS = [
    'updates', 'frequency', 'restartUnhealthy', 'disableNotifications', 'shutdownDelay', 'shutdownDelaySeconds',
    'minAge', 'autoRestart', 'autoRestartFrequency', 'lastUpdateCronTime', 'containerGui',
];
const NULLABLE_COLUMNS = ['containerGui'];

/** Wraps a handler that returns the result; thrown errors keep their status. */
const handle = (fn) => (req, res) => {
    try {
        const result = fn(req.params_);
        res.json({ code: 200, response: { result: result === undefined ? null : result } });
    } catch (error) {
        const status = error.status || 500;
        res.status(status).json({ code: status, error: error.message });
    }
};

const need = (params, key) => {
    const value = params[key];
    if (value === undefined || value === null || value === '') throw invalid(`Missing ${key} parameter`);
    return value;
};

const all = (sql, ...args) => getDb().prepare(sql).all(...args);
const one = (sql, ...args) => getDb().prepare(sql).get(...args);
const exec = (sql, ...args) => getDb().prepare(sql).run(...args);
const byId = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));
const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

// --- Container settings ---

const containers = () => byId(all('SELECT * FROM container_settings'));
const containerByHash = (hash) => one('SELECT * FROM container_settings WHERE hash = ?', hash);
// What the database holds is 022, where upstream's import goes on from. A primary
// compares with its own newest one.
const settings = () => ({ ...Object.fromEntries(all('SELECT * FROM settings').map((r) => [r.name, r.value])), migration: MIGRATION });

/** The known columns present in params, as SQLite values. Names never come from the request. */
function containerFields(params) {
    return CONTAINER_COLUMNS
        .map((column) => [column, typeof params[column] === 'boolean' ? Number(params[column]) : params[column]])
        .filter(([column, value]) => (value === null ? NULLABLE_COLUMNS.includes(column) : ['string', 'number'].includes(typeof value)))
        .map(([column, value]) => [column, check('container_settings', column, value)]);
}

function addContainer(params) {
    const current = settings();
    const fields = {
        updates: current.updates || 3,
        frequency: current.updatesFrequency || '0 0 * * *',
        ...Object.fromEntries(containerFields(params)),
        hash: check('container_settings', 'hash', need(params, 'hash')),
    };
    if (!containerByHash(fields.hash) && all('SELECT hash FROM container_settings').some(({ hash }) => sameName(hash, fields.hash))) {
        throw invalid(`The hash '${fields.hash}' is already in use`);
    }
    const columns = Object.keys(fields);
    exec(`INSERT OR IGNORE INTO container_settings (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...Object.values(fields));
}

const postContainerAdd = handle((params) => { addContainer(params); });

const postContainerUpdate = handle((params) => {
    const hash = String(need(params, 'hash'));
    const fields = containerFields(params);
    if (fields.length) {
        exec(`UPDATE container_settings SET ${fields.map(([column]) => `${column} = ?`).join(', ')} WHERE hash = ?`,
            ...fields.map(([, value]) => value), hash);
    }
    return ''; // upstream returns the SQL error string
});

const postContainerDelete = handle((params) => { exec('DELETE FROM container_settings WHERE hash = ?', String(need(params, 'hash'))); });

const getContainerByHash = handle((params) => {
    const hash = String(need(params, 'hash'));
    if (!containerByHash(hash)) addContainer({ hash });
    return containerByHash(hash);
});

const getContainers = handle(containers);

// --- Groups ---

const groupByHash = (hash) => one('SELECT id, hash, name FROM container_groups WHERE hash = ?', hash) || [];

const postGroupAdd = handle((params) => {
    const name = check('container_groups', 'name', need(params, 'name'));
    const hash = md5(name);
    // Also one that had this name before it was renamed: the hash stays
    if (one('SELECT 1 FROM container_groups WHERE hash = ?', hash)) throw invalid('A group was already added with this name');
    return Number(exec('INSERT INTO container_groups (hash, name) VALUES (?, ?)', hash, name).lastInsertRowid);
});

// Links go with the group through the foreign key
const postGroupDelete = handle((params) => { exec('DELETE FROM container_groups WHERE id = ?', need(params, 'id')); });

const postGroupContainerUpdate = handle((params) => {
    exec('UPDATE container_groups SET name = ? WHERE id = ?', check('container_groups', 'name', need(params, 'name')), need(params, 'id'));
});

const getGroupByHash = handle((params) => groupByHash(String(need(params, 'hash'))));

const getGroups = handle(() => all('SELECT id, hash, name FROM container_groups'));

// --- Group/Container links ---

const postGroupContainerLinkAdd = handle((params) => {
    exec('INSERT OR IGNORE INTO container_group_link (group_id, container_id) VALUES (?, ?)',
        need(params, 'groupId'), need(params, 'containerId'));
});

const postGroupContainerLinkRemove = handle((params) => {
    exec('DELETE FROM container_group_link WHERE group_id = ? AND container_id = ?',
        need(params, 'groupId'), need(params, 'containerId'));
});

const getGroupContainerLinks = handle((params) => all(
    'SELECT c.* FROM container_settings c JOIN container_group_link l ON c.id = l.container_id WHERE l.group_id = ?',
    need(params, 'group')));

const getGroupLinks = handle(() => all('SELECT * FROM container_group_link'));

// --- Notifications ---

const links = () => byId(all('SELECT id, name, platform_id AS platform, platform_parameters, trigger_ids FROM notification_link'));

const triggerId = (name) => one('SELECT id FROM notification_trigger WHERE name = ? COLLATE NOCASE', name)?.id;

function usesTrigger(link, id) {
    try {
        return [].concat(JSON.parse(link.trigger_ids)).some((t) => Number(t) === id);
    } catch {
        return false;
    }
}

const getNotificationPlatforms = handle(() => byId(all('SELECT * FROM notification_platform')));

const getNotificationTriggers = handle(() => byId(all('SELECT * FROM notification_trigger')));

const getNotificationTriggerEnabled = handle((params) => {
    const id = triggerId(String(need(params, 'trigger')));
    return Object.values(links()).some((link) => usesTrigger(link, id));
});

/** `name` for the row `id` of a table where names are unique, or for a new one. */
function uniqueName(table, name, id) {
    const text = check(table, 'name', name);
    if (all(`SELECT id, name FROM ${table}`).some((row) => row.id !== id && sameName(row.name, text))) throw invalid(`The name '${text}' is already in use`);
    return text;
}

const json = (value, fallback) => (value === undefined ? fallback : JSON.stringify(value));

const postNotificationLinkAdd = handle((params) => {
    exec('INSERT INTO notification_link (name, platform_id, platform_parameters, trigger_ids) VALUES (?, ?, ?, ?)',
        uniqueName('notification_link', params.senderName ?? ''), check('notification_link', 'platform_id', need(params, 'platformId')),
        json(params.platformParameters, '{}'), json(params.triggerIds, '[]'));
    return links();
});

const postNotificationLinkDelete = handle((params) => {
    exec('DELETE FROM notification_link WHERE id = ?', need(params, 'linkId'));
    return links();
});

const postNotificationLinkUpdate = handle((params) => {
    const id = Number(need(params, 'linkId'));
    exec(`UPDATE notification_link SET platform_id = COALESCE(?, platform_id), name = COALESCE(?, name), platform_parameters = COALESCE(?, platform_parameters),
        trigger_ids = COALESCE(?, trigger_ids) WHERE id = ?`,
    params.platformId ? check('notification_link', 'platform_id', params.platformId) : null,
    params.senderName === undefined ? null : uniqueName('notification_link', params.senderName, id),
    json(params.platformParameters, null), json(params.triggerIds, null), id);
    return links();
});

// As upstream: the name has to be both the link's and one of its triggers'
const getNotificationLinkByName = handle((params) => {
    const name = String(need(params, 'name'));
    const id = triggerId(name);
    return Object.values(links()).find((link) => link.name === name && usesTrigger(link, id))?.platform ?? null;
});

const getLinks = handle(links);

// --- Migrations ---

const getMigrations = handle(() => all('SELECT * FROM migrations'));

// --- Servers ---

const servers = () => byId(all('SELECT id, name, url, apikey FROM servers'));

function saveServer(id, server) {
    const text = (key) => (typeof server[key] === 'string' ? check('servers', key, server[key]) : null);
    if (truthy(server.remove)) {
        // Server 1 is this agent
        if (id !== 1) exec('DELETE FROM servers WHERE id = ?', id);
    } else if (id === 0) {
        exec('INSERT INTO servers (name, url, apikey) VALUES (?, ?, ?)', uniqueName('servers', text('name') ?? ''), text('url') ?? '', text('apikey') ?? '');
    } else if (one('SELECT 1 FROM servers WHERE id = ?', id)) {
        const name = text('name');
        // The key of server 1 comes from DOCKWATCH_API_KEY
        exec('UPDATE servers SET name = COALESCE(?, name), url = COALESCE(?, url), apikey = COALESCE(?, apikey) WHERE id = ?',
            name === null ? null : uniqueName('servers', name, id), text('url'), id === 1 ? null : text('apikey'), id);
    }
}

const getServers = handle(servers);

// serverList is keyed by id, with 0 for a new server. Others are left alone.
const postServers = handle((params) => {
    const list = need(params, 'serverList');
    if (typeof list !== 'object') throw invalid('Invalid serverList parameter');
    getDb().transaction(() => {
        const entries = Object.entries(list).filter(([key, server]) => /^\d+$/.test(key) && server && typeof server === 'object');
        // Removed ones first, as another may take over the name
        const removed = ([, server]) => truthy(server.remove);
        for (const [key, server] of [...entries.filter(removed), ...entries.filter((entry) => !removed(entry))]) saveServer(Number(key), server);
    })();
    return servers();
});

// --- Users ---

const getUsers = handle(() => []);

const postUsers = handle(() => { throw invalid('Users are not supported by dockwatch-agent'); });

// --- Settings ---

// PHP's string forms, which the primary expects back
const settingValue = (v) => {
    if (typeof v === 'boolean') return v ? '1' : '';
    if (v === null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
};

// Accepted, so that saving still works, but nothing acts on it
function reportUnsupported(entries) {
    if (!entries.some(([key, value]) => key === 'securityEnabled' && truthy(settingValue(value)))) return;
    const message = 'securityEnabled is saved as on, but dockwatch-agent does not run security scans';
    console.log(message);
    try {
        appendLog('api/settings', message);
    } catch (error) {
        console.error(`Cannot write the settings log: ${error.message}`);
    }
}

function saveSettings(entries) {
    const upsert = getDb().prepare('INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value');
    getDb().transaction(() => {
        const names = new Set(all('SELECT name FROM settings').map(({ name }) => name));
        for (const [key, value] of entries) {
            // Which one the database is on is not for a primary to say
            if (key === 'migration') continue;
            upsert.run(key, checkSetting(key, settingValue(value), names));
            names.add(key);
        }
    })();
    reportUnsupported(entries);
    return settings();
}

const getSettings = handle(settings);

const postSettings = handle((params) => {
    const newSettings = need(params, 'newSettings');
    if (typeof newSettings !== 'object') throw invalid('Invalid newSettings parameter');
    return saveSettings(Object.entries(newSettings));
});

const postSetting = handle((params) => {
    const setting = String(need(params, 'setting'));
    if (params.value === undefined) throw invalid('Missing value parameter');
    return saveSettings([[setting, params.value]]);
});

module.exports = {
    postContainerAdd, postContainerUpdate, postContainerDelete, getContainerByHash, getContainers,
    postGroupAdd, postGroupDelete, postGroupContainerUpdate, getGroupByHash, getGroups,
    postGroupContainerLinkAdd, postGroupContainerLinkRemove, getGroupContainerLinks, getGroupLinks,
    getNotificationPlatforms, getNotificationTriggers, getNotificationTriggerEnabled,
    postNotificationLinkAdd, postNotificationLinkDelete, postNotificationLinkUpdate,
    getNotificationLinkByName, getLinks,
    getMigrations, getServers, postServers, getUsers, postUsers,
    getSettings, postSettings, postSetting
};
