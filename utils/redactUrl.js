// Query values can be the API key, a registry password, a shell command or a
// whole inspect with its environment, so only these are logged
const SAFE = new Set(['request', 'name', 'id', 'format']);

const mask = (pair) => {
    // A key may follow a stray `?`, so it starts after the last one before the `=`
    const equals = pair.indexOf('=');
    if (equals === -1 || equals === pair.length - 1) return pair;
    const key = pair.slice(pair.lastIndexOf('?', equals) + 1, equals);
    return SAFE.has(key) ? pair : `${pair.slice(0, equals)}=***`;
};

// Split rather than matched: this runs on every request, before the key is checked
const redactUrl = (url) => {
    const start = url.indexOf('?');
    if (start === -1) return url;
    return url.slice(0, start + 1) + url.slice(start + 1).split('&').map(mask).join('&');
};

module.exports = redactUrl;
