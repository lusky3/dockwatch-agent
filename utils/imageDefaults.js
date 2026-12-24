// Inspect data shows what the user set and what the image filled in as one.
// Taking out what equals the old image lets the new image fill in its own.
const { isDeepStrictEqual } = require('node:util');

const isEmpty = (value) => !value || (typeof value === 'object' && Object.keys(value).length === 0);
// Docker leaves out, or writes in several ways, what is not set
const same = (a, b) => (isEmpty(a) && isEmpty(b)) || isDeepStrictEqual(a, b);

/** The entries of `own` that `defaults` does not have with the same value. */
const ownEntries = (own, defaults, keep = () => false) => Object.fromEntries(Object.entries(own ?? {})
    .filter(([key, value]) => keep(key) || !Object.hasOwn(defaults ?? {}, key) || !same(value, defaults[key])));

/** A copy of a container's inspect data without the settings that equal its image's. */
function withoutImageDefaults(inspect, image) {
    const copy = structuredClone(inspect);
    const { Config: config } = copy;
    const defaults = image.Config ?? {};

    // Without an entrypoint in the request, Docker adds the image's command to an empty one
    const commandLeftOut = isEmpty(config.Cmd) && !isEmpty(defaults.Cmd);
    if (same(config.Entrypoint, defaults.Entrypoint) && !commandLeftOut) {
        delete config.Entrypoint;
        if (same(config.Cmd, defaults.Cmd)) delete config.Cmd;
    } else if (isEmpty(config.Entrypoint)) {
        // Cleared by the user, which Docker wants to be told like this
        config.Entrypoint = [''];
    }
    for (const key of ['Healthcheck', 'WorkingDir', 'User', 'StopSignal']) {
        if (same(config[key], defaults[key])) delete config[key];
    }
    config.Env = (config.Env ?? []).filter((entry) => !defaults.Env?.includes(entry));
    // Compose finds its containers by these
    config.Labels = ownEntries(config.Labels, defaults.Labels, (key) => key.startsWith('com.docker.compose.'));
    config.Volumes = ownEntries(config.Volumes, defaults.Volumes);
    // Docker publishes only exposed ports, and the new image may not expose this one
    config.ExposedPorts = ownEntries(config.ExposedPorts, defaults.ExposedPorts, (port) => Boolean(copy.HostConfig?.PortBindings?.[port]));
    return copy;
}

module.exports = withoutImageDefaults;
