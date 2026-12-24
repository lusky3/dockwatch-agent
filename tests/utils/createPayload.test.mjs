import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const buildCreatePayload = require('../../utils/createPayload.js');

const inspect = (over = {}) => ({
    Name: '/web',
    Config: { Image: 'nginx', Hostname: 'abc', Env: ['A=1'], Labels: {}, Volumes: { '/data': {} }, ExposedPorts: { '80/tcp': {} }, ...over.Config },
    HostConfig: { PortBindings: {}, LogConfig: { Type: 'json-file', Config: {} }, NetworkMode: 'bridge', ...over.HostConfig },
    NetworkSettings: { Networks: { bridge: { IPAMConfig: null, DriverOpts: null } }, ...over.NetworkSettings },
});

describe('buildCreatePayload', () => {
    it('builds the create request and leaves its input alone', () => {
        const source = [inspect()];
        const copy = structuredClone(source);
        const built = buildCreatePayload(source, {});
        expect(built.container).toBe('web');
        expect(built.endpoint).toBe('/containers/create?name=web');
        expect(built.payload).toMatchObject({ Image: 'nginx', Hostname: 'abc', Env: ['A=1'], Volumes: { '/data': null }, ExposedPorts: { '80/tcp': null } });
        expect(built.payload.HostConfig.PortBindings).toBeNull();
        expect(built.payload.HostConfig.LogConfig.Config).toBeNull();
        expect(built.payload.HostConfig.Mounts).toBeNull();
        expect(built.payload.NetworkingConfig.EndpointsConfig.bridge).toEqual({ IPAMConfig: {}, DriverOpts: {} });
        expect(built.debug).toEqual({ dependencyFile: null });
        expect(source).toEqual(copy);
    });

    it('accepts a bare object and falls back to HOST_CONTAINERNAME', () => {
        const source = inspect({ Config: { Hostname: '', Env: ['HOST_CONTAINERNAME=named'] } });
        delete source.Name;
        const built = buildCreatePayload(source, {});
        expect(built.container).toBe('named');
        expect(built.payload.Hostname).toBe('named');
    });

    it('nulls empty mount options, which Docker rejects when sent as arrays', () => {
        const Mounts = [
            { Type: 'bind', BindOptions: {}, VolumeOptions: [] },
            { Type: 'volume', VolumeOptions: { NoCopy: true, Labels: [], DriverConfig: {} } },
        ];
        const { payload } = buildCreatePayload(inspect({ HostConfig: { Mounts } }), {});
        expect(payload.HostConfig.Mounts[0]).toMatchObject({ BindOptions: null, VolumeOptions: null, ImageOptions: null });
        expect(payload.HostConfig.Mounts[1].VolumeOptions).toEqual({ NoCopy: true, Labels: null, DriverConfig: null });
    });

    it('keeps an open stdin', () => {
        const { payload } = buildCreatePayload(inspect({ Config: { OpenStdin: true, StdinOnce: true } }), {});
        expect(payload).toMatchObject({ OpenStdin: true, StdinOnce: true });
    });

    it('does not mount a volume twice when its target is written with a trailing slash', () => {
        const source = {
            ...inspect({ HostConfig: { Binds: ['/host:/data/:ro'], Mounts: [{ Type: 'volume', Target: '/anon/' }] } }),
            Mounts: [
                { Type: 'volume', Name: 'one', Destination: '/data' },
                { Type: 'volume', Name: 'two', Destination: '/anon' },
            ],
        };
        const { HostConfig } = buildCreatePayload(source, {}).payload;
        expect(HostConfig.Binds).toEqual(['/host:/data/:ro']);
        expect(HostConfig.Mounts[0].Source).toBe('two');
    });

    it('keeps device request options as an object', () => {
        const { payload } = buildCreatePayload(inspect({ HostConfig: { DeviceRequests: [{ Count: -1, Options: [] }] } }), {});
        expect(payload.HostConfig.DeviceRequests[0].Options).toEqual({});
    });

    it("points a container-network member at its parent's current ID", () => {
        const source = inspect({ HostConfig: { NetworkMode: 'container:old' } });
        const file = { vpn: { id: 'newparent', containers: ['web'] } };
        const built = buildCreatePayload(source, file);
        expect(built.payload.Hostname).toBeNull();
        expect(built.payload.ExposedPorts).toBeNull();
        expect(built.payload.HostConfig.NetworkMode).toBe('container:newparent');
        expect(built.debug).toEqual({ dependencyFile: file });
    });
});
