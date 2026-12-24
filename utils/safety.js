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

// Reached over the network, Docker may be behind a proxy container, and that
// container has the socket. On the host its file can have any name.
const isDockerProxy = (inspect) => /^(tcp|https?):/.test(process.env.DOCKER_HOST ?? '')
    && (inspect.Mounts || []).some((mount) => [mount.Source, mount.Destination].some((file) => file?.endsWith('/docker.sock')));

/** Why a job must not stop this container, or null. No setting overrides this. */
function protectedReason(inspect) {
    if (isSelf(inspect)) return "it is this agent's own container";
    if (inspect.HostConfig?.AutoRemove) return 'Docker removes it when it stops';
    if (inspect.Config?.Labels?.['com.docker.swarm.service.id']) return 'it belongs to a swarm service';
    if (inspect.State?.Paused) return 'it is paused';
    if (isDockerProxy(inspect)) return 'the agent may reach Docker through it';
    return null;
}

/**
 * Why an image may only be reported and not applied, or null.
 * @param {number|null} age  in days, null if not known
 */
function updateHold({ image, age, minAge, settings }) {
    const minimum = Number(minAge) || 0;
    if (minimum > 0 && age === null) return 'the age of the image is not known';
    if (minimum > 0 && age < minimum) return `the image is ${age} days old, the minimum is ${minimum}`;
    // Whatever overrideBlacklist says: updating a Dockwatch takes its own update container
    if (image.includes('dockwatch')) return 'it is a Dockwatch';
    return skipReason(image, settings) ? 'its image is on the skip list' : null;
}

module.exports = { skipReason, isSelf, protectedReason, updateHold };
