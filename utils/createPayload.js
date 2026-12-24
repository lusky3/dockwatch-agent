// Port of apiCreateContainer() in upstream's classes/traits/Docker/API.php
// (develop, 76221fb): an Engine API create request built from inspect data.

const path = require('node:path');
const { isDerivedMac } = require('./macAddress');

// PHP empty(): null, false, 0, '', [] and {}
const isEmpty = (v) => !v || (typeof v === 'object' && Object.keys(v).length === 0);

const orNull = (object, key) => { if (isEmpty(object[key])) object[key] = null; };

const nullValues = (object) => (isEmpty(object) ? null : Object.fromEntries(Object.keys(object).map((k) => [k, null])));

function containerName(inspect) {
    if (inspect.Name) return inspect.Name.replaceAll('/', '');
    const env = (inspect.Config.Env || []).find((e) => e.includes('HOST_CONTAINERNAME'));
    return env ? env.split('=')[1] : '';
}

function fixEndpoints(endpoints) {
    if (isEmpty(endpoints)) return null;
    for (const data of Object.values(endpoints)) {
        if (isEmpty(data.IPAMConfig)) data.IPAMConfig = {};
        // Docker errors on, or ignores, what inspect reports here
        data.DriverOpts = {};
        if (isDerivedMac(data)) data.MacAddress = '';
    }
    return endpoints;
}

function fixMounts(mounts) {
    if (isEmpty(mounts)) return null;
    for (const mount of mounts) {
        // Compose secrets and configs report empty option objects
        for (const option of ['BindOptions', 'VolumeOptions', 'ImageOptions']) orNull(mount, option);
        if (mount.VolumeOptions) {
            for (const option of ['Labels', 'DriverConfig']) orNull(mount.VolumeOptions, option);
        }
    }
    return mounts;
}

// Docker cleans the paths it reports, but not those in Binds and Mounts
const cleanPath = (target) => path.posix.join('/', target ?? '', '.');

// Volumes Docker made for the image's VOLUME lines appear only in the top-level
// Mounts. Without naming them the new container would get empty ones. (Upstream
// does not do this.)
function keepVolumes(host, mounts) {
    const volumes = (mounts || []).filter((m) => m.Type === 'volume' && m.Name);
    // An anonymous --mount has no source, which would also give an empty volume
    for (const mount of host.Mounts || []) {
        if (mount.Type !== 'volume' || mount.Source) continue;
        const current = volumes.find((m) => cleanPath(m.Destination) === cleanPath(mount.Target));
        if (current) mount.Source = current.Name;
    }
    const taken = new Set([
        ...(host.Binds || []).map((bind) => cleanPath(bind.split(':')[1])),
        ...(host.Mounts || []).map((mount) => cleanPath(mount.Target)),
    ]);
    const kept = volumes
        .filter((m) => !taken.has(cleanPath(m.Destination)))
        .map((m) => `${m.Name}:${m.Destination}${m.RW === false ? ':ro' : ''}`);
    if (kept.length) host.Binds = [...(host.Binds || []), ...kept];
}

/**
 * @param {object|object[]} source  `docker inspect` of the container
 * @param {object} dependencyFile   {parent: {id, containers: [name]}}
 */
function buildCreatePayload(source, dependencyFile) {
    const inspect = structuredClone(Array.isArray(source) ? source[0] : source);
    const config = inspect.Config;
    const name = containerName(inspect);

    const payload = {
        Hostname: config.Hostname || name,
        Domainname: config.Domainname,
        User: config.User,
        Tty: config.Tty,
        OpenStdin: config.OpenStdin,
        StdinOnce: config.StdinOnce,
        Entrypoint: config.Entrypoint,
        Image: config.Image,
        StopTimeout: config.StopTimeout,
        StopSignal: config.StopSignal,
        WorkingDir: config.WorkingDir,
        Env: config.Env,
        Cmd: config.Cmd,
        Healthcheck: config.Healthcheck,
        Labels: config.Labels,
        Volumes: nullValues(config.Volumes),
        ExposedPorts: nullValues(config.ExposedPorts),
        HostConfig: inspect.HostConfig || {},
        NetworkingConfig: { EndpointsConfig: fixEndpoints(inspect.NetworkSettings?.Networks) },
    };

    const host = payload.HostConfig;
    orNull(host, 'PortBindings');
    for (const request of host.DeviceRequests || []) {
        if (isEmpty(request.Options)) request.Options = {};
    }
    if (host.LogConfig) orNull(host.LogConfig, 'Config');
    host.Mounts = fixMounts(host.Mounts);
    keepVolumes(host, inspect.Mounts);

    let usedDependencies = null;
    if (String(host.NetworkMode || '').includes('container:')) {
        payload.Hostname = null;
        payload.ExposedPorts = null;
        // The parent may have been recreated since, so use its current ID
        usedDependencies = dependencyFile || {};
        const parent = Object.values(usedDependencies).find((p) => p?.containers?.includes(name));
        if (parent) host.NetworkMode = `container:${parent.id}`;
    }

    return {
        container: name,
        endpoint: `/containers/create?name=${name}`,
        payload,
        debug: { dependencyFile: usedDependencies },
    };
}

module.exports = buildCreatePayload;
