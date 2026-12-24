const crypto = require('node:crypto');
const getDb = require('../utils/database');
const { truthy } = require('../middleware/params');
const { appendLog } = require('../utils/logger');

// Result shapes follow upstream's api/database/endpoints.php: lists are objects
// keyed by id, except groups and links.

const CONTAINER_COLUMNS = [
    'updates', 'frequency', 'restartUnhealthy', 'disableNotifications', 'shutdownDelay', 'shutdownDelaySeconds',
    'minAge', 'autoRestart', 'autoRestartFrequency', 'lastUpdateCronTime', 'containerGui',
];
const NULLABLE_COLUMNS = ['containerGui'];

const httpError = (status, message) => Object.assign(new Error(message), { status });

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
    if (value === undefined || value === null || value === '') throw httpError(400, `Missing ${key} parameter`);
    return value;
};

const all = (sql, ...args) => getDb().prepare(sql).all(...args);
const one = (sql, ...args) => getDb().prepare(sql).get(...args);
const exec = (sql, ...args) => getDb().prepare(sql).run(...args);
const byId = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));
const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

// --- Container settings ---

const containers = () => byId(all('SELECT * FROM containers'));
const containerByHash = (hash) => one('SELECT * FROM containers WHERE hash = ?', hash);
const settings = () => Object.fromEntries(all('SELECT * FROM settings').map((r) => [r.key, r.value]));

/** The known columns present in params, as SQLite values. Names never come from the request. */
function containerFields(params) {
    return CONTAINER_COLUMNS
        .map((column) => [column, typeof params[column] === 'boolean' ? Number(params[column]) : params[column]])
        .filter(([column, value]) => (value === null ? NULLABLE_COLUMNS.includes(column) : ['string', 'number'].includes(typeof value)));
}

function addContainer(params) {
    const current = settings();
    const fields = {
        updates: current.updates || 3,
        frequency: current.updatesFrequency || '0 0 * * *',
        ...Object.fromEntries(containerFields(params)),
        hash: String(need(params, 'hash')),
    };
    const columns = Object.keys(fields);
    exec(`INSERT OR IGNORE INTO containers (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...Object.values(fields));
}

const postContainerAdd = handle((params) => { addContainer(params); });

const postContainerUpdate = handle((params) => {
    const hash = String(need(params, 'hash'));
    const fields = containerFields(params);
    if (fields.length) {
        exec(`UPDATE containers SET ${fields.map(([column]) => `${column} = ?`).join(', ')} WHERE hash = ?`,
            ...fields.map(([, value]) => value), hash);
    }
    return ''; // upstream returns the SQL error string
});

const postContainerDelete = handle((params) => { exec('DELETE FROM containers WHERE hash = ?', String(need(params, 'hash'))); });

const getContainerByHash = handle((params) => {
    const hash = String(need(params, 'hash'));
    if (!containerByHash(hash)) addContainer({ hash });
    return containerByHash(hash);
});

const getContainers = handle(containers);

// --- Groups ---

const groupByHash = (hash) => one('SELECT id, hash, name FROM groups_ WHERE hash = ?', hash) || [];

const postGroupAdd = handle((params) => {
    const name = String(need(params, 'name'));
    return Number(exec('INSERT INTO groups_ (hash, name) VALUES (?, ?)', md5(name), name).lastInsertRowid);
});

// Links go with the group through the foreign key
const postGroupDelete = handle((params) => { exec('DELETE FROM groups_ WHERE id = ?', need(params, 'id')); });

const postGroupContainerUpdate = handle((params) => {
    exec('UPDATE groups_ SET name = ? WHERE id = ?', String(need(params, 'name')), need(params, 'id'));
});

const getGroupByHash = handle((params) => groupByHash(String(need(params, 'hash'))));

const getGroups = handle(() => all('SELECT id, hash, name FROM groups_'));

// --- Group/Container links ---

const postGroupContainerLinkAdd = handle((params) => {
    exec('INSERT OR IGNORE INTO group_container_links (group_id, container_id) VALUES (?, ?)',
        need(params, 'groupId'), need(params, 'containerId'));
});

const postGroupContainerLinkRemove = handle((params) => {
    exec('DELETE FROM group_container_links WHERE group_id = ? AND container_id = ?',
        need(params, 'groupId'), need(params, 'containerId'));
});

const getGroupContainerLinks = handle((params) => all(
    'SELECT c.* FROM containers c JOIN group_container_links l ON c.id = l.container_id WHERE l.group_id = ?',
    need(params, 'group')));

const getGroupLinks = handle(() => all('SELECT * FROM group_container_links'));

// --- Notifications ---

const links = () => byId(all('SELECT id, name, platform, platform_parameters, trigger_ids FROM notification_links'));

const triggerId = (name) => one('SELECT id FROM notification_triggers WHERE name = ? COLLATE NOCASE', name)?.id;

function usesTrigger(link, id) {
    try {
        return [].concat(JSON.parse(link.trigger_ids)).some((t) => Number(t) === id);
    } catch {
        return false;
    }
}

const getNotificationPlatforms = handle(() => byId(all('SELECT * FROM notification_platforms')));

const getNotificationTriggers = handle(() => byId(all('SELECT * FROM notification_triggers')));

const getNotificationTriggerEnabled = handle((params) => {
    const id = triggerId(String(need(params, 'trigger')));
    return Object.values(links()).some((link) => usesTrigger(link, id));
});

const json = (value, fallback) => (value === undefined ? fallback : JSON.stringify(value));

const postNotificationLinkAdd = handle((params) => {
    exec('INSERT INTO notification_links (name, platform, platform_parameters, trigger_ids) VALUES (?, ?, ?, ?)',
        String(params.senderName ?? ''), Number(need(params, 'platformId')),
        json(params.platformParameters, '{}'), json(params.triggerIds, '[]'));
    return links();
});

const postNotificationLinkDelete = handle((params) => {
    exec('DELETE FROM notification_links WHERE id = ?', need(params, 'linkId'));
    return links();
});

const postNotificationLinkUpdate = handle((params) => {
    exec(`UPDATE notification_links SET platform = COALESCE(?, platform), name = COALESCE(?, name), platform_parameters = COALESCE(?, platform_parameters),
        trigger_ids = COALESCE(?, trigger_ids) WHERE id = ?`,
    params.platformId ? Number(params.platformId) : null,
    params.senderName === undefined ? null : String(params.senderName),
    json(params.platformParameters, null), json(params.triggerIds, null), need(params, 'linkId'));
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
    const text = (key) => (typeof server[key] === 'string' ? server[key] : null);
    if (truthy(server.remove)) {
        // Server 1 is this agent
        if (id !== 1) exec('DELETE FROM servers WHERE id = ?', id);
    } else if (id === 0) {
        exec('INSERT INTO servers (name, url, apikey) VALUES (?, ?, ?)', text('name') ?? '', text('url') ?? '', text('apikey') ?? '');
    } else {
        // The key of server 1 comes from DOCKWATCH_API_KEY
        exec('UPDATE servers SET name = COALESCE(?, name), url = COALESCE(?, url), apikey = COALESCE(?, apikey) WHERE id = ?',
            text('name'), text('url'), id === 1 ? null : text('apikey'), id);
    }
}

const getServers = handle(servers);

// serverList is keyed by id, with 0 for a new server. Others are left alone.
const postServers = handle((params) => {
    const list = need(params, 'serverList');
    if (typeof list !== 'object') throw httpError(400, 'Invalid serverList parameter');
    getDb().transaction(() => {
        for (const [key, server] of Object.entries(list)) {
            if (/^\d+$/.test(key) && server && typeof server === 'object') saveServer(Number(key), server);
        }
    })();
    return servers();
});

// --- Users ---

const getUsers = handle(() => []);

const postUsers = handle(() => { throw httpError(400, 'Users are not supported by dockwatch-agent'); });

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
    const upsert = getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    getDb().transaction(() => {
        for (const [key, value] of entries) upsert.run(key, settingValue(value));
    })();
    reportUnsupported(entries);
    return settings();
}

const getSettings = handle(settings);

const postSettings = handle((params) => {
    const newSettings = need(params, 'newSettings');
    if (typeof newSettings !== 'object') throw httpError(400, 'Invalid newSettings parameter');
    return saveSettings(Object.entries(newSettings));
});

const postSetting = handle((params) => {
    const setting = String(need(params, 'setting'));
    if (params.value === undefined) throw httpError(400, 'Missing value parameter');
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
