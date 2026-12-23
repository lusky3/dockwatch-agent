// Port of dockerAutoRun() in upstream's functions/docker.php: a `docker run`
// command for the user to copy, rebuilt from inspect data.

// 300000000000 -> 300s -> 5m
function duration(nanoseconds) {
    const seconds = nanoseconds / 1e9;
    return seconds > 60 ? `${seconds / 60}m` : `${seconds}s`;
}

const isFilled = (v) => Boolean(v) && (typeof v !== 'object' || Object.keys(v).length > 0);

function autoRun(container, image) {
    const config = container.Config || {};
    const host = container.HostConfig || {};
    const network = container.NetworkSettings || {};
    const lines = ['docker run \\', '  --detach \\'];
    const add = (text) => lines.push(`  ${text} \\`);
    const addEach = (flag, values) => { for (const v of values || []) add(`${flag} "${v}"`); };

    add(`--name "${String(container.Name || '').trim()}"`);
    if (host.Privileged) add('--privileged');
    if (host.AutoRemove) add('--rm');
    if (host.Runtime) add(`--runtime "${host.Runtime}"`);
    if (host.UTSMode) add(`--uts "${host.UTSMode}"`);
    addEach('--volume', host.Binds);
    addEach('--volumes-from', host.VolumesFrom);
    addEach('--link', host.Links);

    if (isFilled(host.LogConfig)) {
        add(`--log-driver "${host.LogConfig.Type}"`);
        for (const [key, value] of Object.entries(host.LogConfig.Config || {})) add(`--log-opt ${key}="${value}"`);
    }

    const policy = host.RestartPolicy || {};
    add(`--restart "${policy.Name || ''}${policy.Name === 'on-failure' ? `:${policy.MaximumRetryCount}` : ''}"`);
    addEach('--add-host', host.ExtraHosts);
    addEach('--cap-add', host.CapAdd);
    addEach('--cap-drop', host.CapDrop);
    addEach('--device', (host.Devices || []).map((d) => `${d.PathOnHost}:${d.PathInContainer}:${d.CgroupPermissions}`));
    addEach('--security-opt', host.SecurityOpt);

    const sharedNetwork = String(host.NetworkMode || '').includes(':');
    if (sharedNetwork) {
        add(`--network "${host.NetworkMode}"`);
    } else {
        if (config.Hostname) add(`--hostname "${config.Hostname}"`);
        for (const [name, settings] of Object.entries(network.Networks || {})) {
            add(`--network "${name}"`);
            addEach('--network-alias', settings.Aliases);
        }
        for (const [port, bindings] of Object.entries(network.Ports || {})) {
            // Only the first binding, like upstream
            if (bindings?.length) add(`--publish "${bindings[0].HostIp}:${bindings[0].HostPort}:${port}"`);
        }
        if (host.PublishAllPorts) add('--publish-all');
    }

    const ipam = Object.values(network.Networks || {})[0]?.IPAMConfig;
    if (ipam?.IPv4Address) add(`--ip "${ipam.IPv4Address}"`);
    if (ipam?.IPv6Address) add(`--ip6 "${ipam.IPv6Address}"`);

    if (config.Tty) add('--tty');
    if (config.Domainname) add(`--domainname "${config.Domainname}"`);
    // Omitted when it matches the image default
    if (config.User !== image.Config?.User && config.User) add(`--user "${config.User.trim()}"`);
    if (!sharedNetwork) addEach('--expose', Object.keys(config.ExposedPorts || {}));
    if (host.IpcMode) add(`--ipc "${host.IpcMode.trim()}"`);
    if (config.WorkingDir) add(`--workdir "${config.WorkingDir.trim()}"`);
    for (const env of config.Env || []) add(`--env "${env.replaceAll('"', '\\"').trim()}"`);

    const health = config.Healthcheck;
    if (health?.Test?.length && health.Test[0] !== 'NONE') {
        add(`--health-cmd "${health.Test.slice(1).join(' ')}"`);
        if (health.Interval) add(`--health-interval "${duration(health.Interval)}"`);
        if (health.Timeout) add(`--health-timeout "${duration(health.Timeout)}"`);
        if (health.Retries) add(`--health-retries "${health.Retries}"`);
        if (health.StartPeriod) add(`--health-start-period "${duration(health.StartPeriod)}"`);
    }

    for (const [label, value] of Object.entries(config.Labels || {})) {
        add(`--label "${label.trim()}"="${String(value).replaceAll('"', '\\"').replaceAll('`', '\\`').trim()}"`);
    }
    if (config.OpenStdin) add('--interactive');

    const entrypoint = config.Entrypoint || [];
    if (entrypoint.length) {
        const parts = config.Cmd?.length ? entrypoint : [entrypoint[0]];
        add(`--entrypoint "${parts.join('" "')}"`);
    }
    add(`"${config.Image}"`);

    const command = config.Cmd?.length ? config.Cmd : entrypoint.slice(1);
    if (command.length) add(`"${command.join('" "')}"`);

    return lines.join('\n').replace(/\\+$/, '');
}

module.exports = autoRun;
