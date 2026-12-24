// Containers that jobs must leave alone.
const os = require('node:os');
const { truthy } = require('../middleware/params');

// Upstream's skip list: losing one of these can cut off access to the node
const SKIPPED = ['dockwatch', 'cloudflared', 'traefik', 'swag', 'nginx', 'nginx-proxy-manager', 'caddy', 'cloudflareddns'];

/** 'listed' if the image is on the skip list and the settings do not override it. */
function skipReason(image, settings) {
    if (truthy(settings.overrideBlacklist)) return null;
    return SKIPPED.some((part) => String(image).includes(part)) ? 'listed' : null;
}

/** Whether `inspect` is this agent's own container. No setting overrides this. */
function isSelf(inspect) {
    if (inspect.Config?.Labels?.['org.opencontainers.image.title'] === 'Dockwatch Agent') return true;
    // Docker gives a container the start of its ID as its hostname
    const hostname = os.hostname();
    return Boolean(hostname) && Boolean(inspect.Id?.startsWith(hostname));
}

module.exports = { skipReason, isSelf };
