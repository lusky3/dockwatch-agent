// A fake host with a running `web` and a stopped `db` container.
import { lines } from './app.mjs';

const PS = [
    { ID: 'a'.repeat(64), Names: 'web', Image: 'nginx:1', State: 'running', CreatedAt: '2026-01-01 00:00:00 +0000 UTC',
        Networks: 'front', Ports: '0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 443/tcp' },
    { ID: 'b'.repeat(64), Names: 'db', Image: 'pg:1', State: 'exited', CreatedAt: '2026-01-01 00:00:00 +0000 UTC', Networks: '', Ports: '' },
];

export const world = () => (args) => {
    switch (args[0]) {
        case 'ps': return { stdout: lines(...PS) };
        case 'inspect': return { stdout: lines(
            { Id: 'b'.repeat(64), Name: '/db', Image: 'sha256:' + '2'.repeat(64), State: { StartedAt: '0001-01-01T00:00:00Z' }, Config: { Labels: { 'com.docker.compose.depends_on': 'web:service_started:false' } } },
            { Id: 'a'.repeat(64), Name: '/web', Image: 'sha256:' + '1'.repeat(64), State: { StartedAt: new Date(Date.now() - 90 * 60_000).toISOString(), Health: { Status: 'healthy' } }, Config: { Labels: {} } },
        ) };
        case 'stats': return { stdout: lines({ Name: 'web', CPUPerc: '2.50%', MemPerc: '1.00%', MemUsage: '10MiB / 1GiB', BlockIO: '0B / 0B', NetIO: '1.5kB / 2MB' }) };
        case 'images': return { stdout: lines({ ID: '1'.repeat(12), Size: '432MB' }) };
        default: return { stdout: `${args.join(' ')}\n` };
    }
};
