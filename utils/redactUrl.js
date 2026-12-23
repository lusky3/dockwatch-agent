// Query values can be the API key, a registry password, a shell command or a
// whole inspect with its environment, so only these are logged
const SAFE = new Set(['request', 'name', 'id', 'format']);

const redactUrl = (url) => url.replace(/([?&])([^=&]*)=([^&]*)/g,
    (match, separator, key, value) => (SAFE.has(key) || !value ? match : `${separator}${key}=***`));

module.exports = redactUrl;
