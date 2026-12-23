# Dockwatch Agent

[![CI](https://github.com/lusky3/dockwatch-agent/actions/workflows/build-test.yml/badge.svg)](https://github.com/lusky3/dockwatch-agent/actions/workflows/build-test.yml)
[![codecov](https://codecov.io/github/lusky3/dockwatch-agent/graph/badge.svg?token=rNhduPFUGr)](https://codecov.io/github/lusky3/dockwatch-agent)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=lusky3_dockwatch-agent&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=lusky3_dockwatch-agent)
[![Docker Build](https://github.com/lusky3/dockwatch-agent/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/lusky3/dockwatch-agent/actions/workflows/docker-publish.yml)
[![Docker Pulls](https://img.shields.io/docker/pulls/lusky3/dockwatch-agent)](https://hub.docker.com/r/lusky3/dockwatch-agent)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Dockwatch Agent is a lightweight, headless implementation of the Dockwatch API. It allows a primary [Dockwatch](https://github.com/Notifiarr/dockwatch) instance to manage remote Docker nodes without requiring the full Dockwatch UI and overhead on every host.

## Features

- **Lightweight**: Built with Node.js and Express for minimal footprint.
- **Headless**: No UI, designed to be controlled by a central Dockwatch instance.
- **Works with an upstream primary**: Accepts its `?request=` calls and returns the same result shapes. See [what is supported](#what-is-supported).
- **Secure**: Authentication via `X-Api-Key` or `apikey` query parameter.
- **Multi-arch**: Docker images published for `linux/amd64` and `linux/arm64`.

## What is supported

Added as a remote server in Dockwatch, the agent serves:

- Overview and container list, with health, resource usage and ports
- Start, stop, restart, kill, pull, remove and recreate (container updates)
- Compose and `docker run` generation
- Images, networks and volumes, including orphaned and unused ones
- Commands (`inspect`, `port`, `exec`, `ps`, `network`, `compose`)
- Container settings, groups, notification links, servers and settings storage
- Viewing and purging the agent's logs

### Out of scope

- Agent-side crons: scheduled updates, health restarts, pruning, sending notifications and usage history. A primary does not run these for its remote servers, so agent hosts do not get them.
- WebSocket shell and compose streaming, SSE, Trivy and Snyk scans, and user logins.

## Slow operations

The primary waits `remoteServerTimeout` seconds (20 by default) for each call, then reports a failure. Raise it on the primary if pulls or stops on an agent host take longer. The agent still finishes what it started, and holds a create until the pull of its image is done.

## Upgrading from 1.x

Version 2.0 is a breaking release. Stop the 1.x container and **back up `/config` first**: the database is migrated on start and 1.x cannot read it afterwards.

- Results now have upstream's shapes (mostly Docker CLI output), so scripts that parsed 1.x responses need changes.
- `dockerAPI/container/create` only previews. It no longer recreates the container.
- Database tables follow upstream. Containers, groups and servers are kept. Notification links are not converted; the old tables remain as `legacy_*`.
- The agent's own entry in the server list takes its API key from `DOCKWATCH_API_KEY`.

## Quick Start

### Docker (Recommended)

Images are published to both [Docker Hub](https://hub.docker.com/r/lusky3/dockwatch-agent) and [GitHub Container Registry](https://github.com/lusky3/dockwatch-agent/pkgs/container/dockwatch-agent).

```bash
# Docker Hub
docker run -d \
  --name dockwatch-agent \
  -p 9999:9999 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -e DOCKWATCH_API_KEY=your_secure_api_key \
  lusky3/dockwatch-agent:latest

# GitHub Container Registry
docker run -d \
  --name dockwatch-agent \
  -p 9999:9999 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -e DOCKWATCH_API_KEY=your_secure_api_key \
  ghcr.io/lusky3/dockwatch-agent:latest
```

### Docker Compose

```yaml
services:
  dockwatch-agent:
    image: lusky3/dockwatch-agent:latest
    container_name: dockwatch-agent
    restart: unless-stopped
    ports:
      - "9999:9999"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - dockwatch-config:/config
    environment:
      - DOCKWATCH_API_KEY=your_secure_api_key

volumes:
  dockwatch-config:
```

### Manual Installation

1. Clone the repository:

   ```bash
   git clone https://github.com/lusky3/dockwatch-agent.git
   cd dockwatch-agent
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Create a `.env` file:

   ```env
   PORT=9999
   DOCKWATCH_API_KEY=your_secure_api_key
   ```

4. Start the agent:

   ```bash
   npm start
   ```

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `9999` | Port the agent listens on |
| `DOCKWATCH_API_KEY` | `dockwatch` | API key for authentication |
| `DB_PATH` | `./config/dockwatch.db` | Path to the SQLite database |
| `CONFIG_PATH` | `./config` | Directory for JSON config files |
| `LOG_PATH` | `./config/logs` | Directory for log files |
| `DOCKER_HOST` | unset (local socket) | Docker daemon to manage, such as `tcp://socket-proxy:2375` |
| `DOCKER_CONFIG` | `/config/.docker` in the image | Where registry logins are kept |

Running outside the image needs the `docker` CLI with the Compose plugin on `PATH`.

The Docker image maps all persistent data to `/config` via a volume.

## API Documentation

The agent implements the standard Dockwatch API. Key categories include:

- `/api/server/*` — Health checks, time, logs, and task management.
- `/api/docker/*` — Container lifecycle (start, stop, restart, kill, pull, remove, create), images, networks, volumes, and orphan detection.
- `/api/dockerAPI/*` — Container recreation from inspect data.
- `/api/stats/*` — Per-container resource usage, aggregate metrics, and system overview.
- `/api/database/*` — Settings, container config, groups, notification platforms/triggers/links, and server management.
- `/api/file/*` — JSON config files (health, commands, dependency, metrics, pull, sse, state, stats).
- `/api/notification/*` — Answers that the agent sends no notifications.

Endpoints can also be called as `/api/?request=<endpoint>`, which is what a primary does.

For detailed API definitions, see the [API documentation](docs/api/dockwatch-api.md) or the upstream [Dockwatch API Docs](https://dockwatch.wiki/pages/misc/api/).

## Security

> **Warning**
> This agent requires access to the Docker socket (`/var/run/docker.sock`), which grants full control over the host's Docker daemon. This effectively provides root-level access to the host system. Only run this agent on trusted networks and ensure the API key is strong and kept secret. Do not expose the agent port to the public internet without additional safeguards such as a reverse proxy with TLS.
>
> For improved security, consider using a Docker socket proxy such as [Tecnativa/docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) to limit which API endpoints are accessible, rather than mounting the socket directly. Set `DOCKER_HOST` to the proxy.

The agent requires an API key for all `/api/*` requests. Set this via the `DOCKWATCH_API_KEY` environment variable.

Pass the key as:

- Header: `X-Api-Key: your_key`
- Query Param: `?apikey=your_key`

Rejected keys are rate-limited to 100 attempts per 15-minute window per client address. Authenticated requests do not count, but an address that is over the limit is refused even with a valid key. Behind a reverse proxy all clients share one address.

## Contributing

Please read [CONTRIBUTING.md](.github/CONTRIBUTING.md) for details on our code of conduct and the process for submitting pull requests.

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## AI Usage Disclaimer

Portions of this codebase were generated with the assistance of Large Language Models (LLMs). All AI-generated code has been reviewed and tested to ensure quality and correctness.
