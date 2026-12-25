const crypto = require('node:crypto');
const getDb = require('./database');

/** Every setting, as the strings upstream stores. */
function getSettings() {
    const rows = getDb().prepare('SELECT name, value FROM settings').all();
    return Object.fromEntries(rows.map((row) => [row.name, row.value]));
}

const getContainerRows = () => getDb().prepare('SELECT * FROM container_settings').all();

/** Rows are keyed by the md5 of the container name. */
const getContainerRow = (name) => getDb().prepare('SELECT * FROM container_settings WHERE hash = ?')
    .get(crypto.createHash('md5').update(name).digest('hex'));

module.exports = { getSettings, getContainerRows, getContainerRow };
