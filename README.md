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
- **Runs on its own**: Checks for updates, watches health, prunes and backs up on the node, [on the schedules saved there](#scheduled-jobs), also while the primary is offline.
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
- Notifications through Notifiarr, Telegram and Mattermost, including the test button

### Out of scope

- WebSocket shell and compose streaming, SSE, Trivy and Snyk scans, and user logins.

## Scheduled jobs

> **Warning**
> From version 2.1 the agent acts on the settings saved on it, starting with the first run after an upgrade. Version 2.0 stored them and did nothing. If a container was set to update, or pruning was switched on, that now happens. Check the settings of the node in Dockwatch before you upgrade. Scheduled commands saved for the node start to run as well. At each start the agent logs what is switched on (`docker logs dockwatch-agent`, lines with `cron-summary`).
>
> **Set `TZ` on the agent before you upgrade**, such as `TZ=Europe/Berlin`. Without it every schedule in the Docker image runs in UTC, so a restart meant for the night can come in the middle of the day.

You set all of this in Dockwatch, on the node's own pages.

| Job | Runs | Does |
| --- | --- | --- |
| `state` | every `stateCronTime` minutes (5) | Stores the container list. Reports containers that were added or removed or that changed state, and high CPU or memory use. Gives new containers the default update settings. |
| `stats` | every minute | Stores the resource usage of each container |
| `commands` | every minute | Runs the scheduled commands that are due, if they are for the node itself |
| `pulls` | every minute, for the containers whose own schedule is due | Checks the registry for a newer image and reports it, or updates the container. Also does the scheduled restarts, which start a stopped container too. |
| `health` | every 15 minutes | Reports unhealthy containers, and restarts those set to restart when unhealthy |
| `housekeeper` | every 10 minutes | Trims logs and usage history, removes old backups, and drops the settings of containers gone for 14 days |
| `prune` | daily at `autoPruneHour` (12) | Removes unused images, volumes and networks, each only if it is switched on |
| `backup` | daily at `backupTime` (03:00) | Copies the database and stored files to `/config/backups`, the tables also as the `.sql` files that Restore in a full Dockwatch takes. They contain credentials and are readable by the owner only. |

Schedules use the time zone in `TZ`. When it is unset, that is UTC in the Docker image and the host's time zone in a manual installation. A run missed while the agent was down is not made up for.

To turn a job off, disable its task in Dockwatch. `backup` has no such switch. For a single container, set its updates to ignore, and turn off its scheduled restart and its restart when unhealthy. To see what a job did, read its log in Dockwatch (`crons/<job>`) or the container's output.

A scheduled compose command that can stop containers and names no service, such as `down`, is refused if it is for the agent's own project or if its project cannot be determined.

### Updates

The old container is stopped and renamed to `<name>-dwa-old`. It is removed only once the new one has started and stayed up for 5 seconds. If that fails, the old one is put back and started. An update cut short by a restart of the agent is finished or undone at the next start, going by the record the agent keeps of it. A `<name>-dwa-old` without such a record is only reported, and `<name>` is not updated while it exists.

- **New image defaults apply.** Your own settings are kept: environment, command, labels, ports, networks and volumes, unnamed ones included. What was the same as the old image's default is left to the new image, so a changed command or variable in the new image takes effect. This also means that a setting of yours that equals the old default follows the new one. (Dockwatch itself keeps the old image's values.)
- **Containers that use another's network** (`network_mode: container:` or `service:`) are recreated with it. If one of them fails, all of them are put back.
- A stopped container is updated and stays stopped.

If new containers are set to update automatically, a container the agent already knew that has no settings of its own gets none and is not checked for updates until you choose them in Dockwatch.

An update is only reported, not applied, for:

- images on Dockwatch's skip list (`cloudflared`, `traefik`, `swag`, `nginx`, `nginx-proxy-manager`, `caddy`, `cloudflareddns`), unless it is overridden in the settings, and any Dockwatch, this agent included
- images younger than the container's minimum age, or of unknown age when there is a minimum
- containers that are paused, were started with `--rm`, or belong to a swarm service
- containers whose process or IPC namespace another container shares
- containers with a dependent on their network that would have to move to a newer image it is not set to take
- a container that mounts the Docker socket, when the agent itself uses a `tcp://` `DOCKER_HOST`: it may be the socket proxy

The paused, `--rm`, swarm, shared namespace and socket proxy rules, and the agent itself, also hold for scheduled and health restarts. The skip list applies to health by container name: those are neither restarted nor reported.

### Pruning

- Images: every image that no container uses, not only untagged ones.
- Volumes: **only unnamed ones** that no container uses. Named volumes are never pruned, unlike in Dockwatch itself. This needs Docker API 1.42 (Docker 23) or later. With an older one volumes are not pruned at all, because Docker would remove named ones too.
- Networks: those that no container uses.

Nothing is pruned while an update, a scheduled or health restart, or a scheduled restart or Compose command is running, or while an update or restart is unfinished. The same goes for the time from a pull or a removal through the API until a container is created from it, for half an hour at most. The log of `prune` then says why. It names the containers if an update or restart has yet to be finished.

### Scheduled commands

A command that could stop the agent itself is refused: a stop, a restart or a shell command aimed at its own container, and a Compose command that names it, its service or a service it depends on, directly or through others. `up`, `create` and `run` are also refused for a service that depends on the agent, since Compose may recreate the agent for it. So is a Compose command with `--remove-orphans`, unless `-p` names a project other than the agent's.

A Compose command that can remove volumes is refused: one with `-v`, `--volumes`, `-y` or `--yes`. The output of commands is not logged, only whether they were answered and how long the answer was, since it can contain secrets.

### Known limits

- An update that fails is tried again each time the schedule comes round, with a short outage each time. Set such a container to check only until the image is fixed.
- A failed update is announced only as "update available". The reason is in the log of `pulls`.
- If the old container cannot be started after a failed update, the agent tries again every minute, also when the `pulls` task is off. Until it runs, or you stop it through Dockwatch or remove it, that container and those updated with it are not updated, and nothing is pruned. One of those that runs again and that you then stop is left stopped.
- A container that starts to fail more than 5 seconds after its update is not put back.
- When the clocks go back, a job set for the repeated hour runs twice. When they go forward, one set for the skipped hour does not run that day.
- A container that is on several networks keeps the MAC addresses it had on all but the first, including those Docker generated.
- An update keeps the container's hostname. If you set none, that is the short ID of the first container.
- An image whose tag was given to a new local build cannot be updated: Docker may no longer have the details of the old image. Recreate the container once.
- A registry without TLS has to be allowed first. Set `REGCTL_CONFIG=/config/regctl.json` on the agent and run `docker exec dockwatch-agent regctl registry set --tls disabled <host:port>`.

## Slow operations

The primary waits `remoteServerTimeout` seconds (20 by default) for each call, then reports a failure. Raise it on the primary if pulls or stops on an agent host take longer. The agent still finishes what it started, and holds a create until the pull of its image is done.

The agent itself waits for Docker for a limited time, so that a daemon that hangs cannot block a container's queue or a job: 15 minutes for a pull, a prune and a compose command, 5 minutes for a create, and 2.5 minutes for other actions, or longer if the container has a longer stop timeout or shutdown delay (up to an hour).

If Docker still makes a container after its create was reported as failed, that is left in place, not started. The next create of that name replaces it, but only if Docker has since told the agent that the container came of that create, and it has never been started. Otherwise that create is refused because the name is taken, and you have to remove the container yourself. The agent forgets this when it is restarted.

Docker can also carry out a stop late, after the agent has gone on, or never carry out a start. **The agent does not start the container later on.** It checks for up to 10 minutes after it gave up on a restart, or on a stop or start of a container that is to run. If it finds the container down, or cannot find out, it writes `needs attention` to the log of `pulls` and sends a "state change" notification. Start the container yourself then. The agent forgets this too when it is restarted, and it does not report a container that you have stopped, killed or removed through Dockwatch.

The one exception is **an update that failed and is undone**, whatever the pulls task is set to. If the stop of the old container comes late, the agent starts that again, for 10 minutes from when the stop was sent, also if it is restarted meanwhile. After that it only reports it, in the same way. (An update that was cut off by a restart of the agent is still undone however long that took.) The old container is put back but not started if you stop, kill or remove the container through Dockwatch meanwhile. The same goes for every unfinished update after a Compose command through Dockwatch that can stop containers (`stop`, `down`, `kill`, `rm`, `up`, `create`, `run`, `scale` or `watch`), as the agent cannot tell which it is for.

A create or removal that fails or gets no answer is only written to that log. Look at the container, and run the update or the action again.

## Upgrading from 2.0

Read [the warning above](#scheduled-jobs) first: saved settings and scheduled commands start to act, in UTC unless `TZ` is set (a manual installation uses the host's time zone).

The database moves from `/config/dockwatch.db` to `/config/database/dockwatch.db` on the first start, into the tables a full Dockwatch can import. If 2.0 kept it elsewhere because of another `CONFIG_PATH`, it is found there too. The old file is kept as it was, for going back to 2.0. If the move cannot be completed the agent stops with the reason and changes nothing.

A database at a `DB_PATH` of your own is upgraded where it is, and a copy is kept next to it as `<name>.replaced-<time>`. The same goes for `/config/dockwatch.db` if that is mounted as a single file. With only the file mounted, not its directory, the copy is inside the container and is deleted with it. **Stop 2.0 and make your own copy on the host before you upgrade.**

To go back to 2.0, stop the agent and start the old version. It finds its own database, without what was changed since the upgrade.

That is not so if the database was upgraded where it is: with a `DB_PATH` of your own, or if `/config/dockwatch.db` is mounted as a single file. 2.0 cannot read it then, so put the copy back before you start it. For a file that is mounted by itself this is the copy you made before the upgrade, put in place of the file on the host. Otherwise it is the one next to the database:

```bash
cd /path/to/the/database
mv my.db my.db.from-2.1
cp -p my.db.replaced-<time> my.db
```

If you then upgrade once more, the upgrade starts over from a `DB_PATH` of your own. At the usual place the agent goes on with the database it made the first time, does not read what 2.0 changed meanwhile, and warns of this at each start. To use the changes of 2.0 instead, stop the agent, rename `/config/database/dockwatch.db`, copy `/config/dockwatch.db` there (with its `-wal` file, if there is one), and start it. To keep the newer settings, rename `/config/dockwatch.db`.

### Changing `DB_PATH` or `CONFIG_PATH`

After each start, `database-location.json` in the directory of `CONFIG_PATH` says where the database is. If you change `DB_PATH`, the agent copies the database to the new place and goes on with that. The one it came from stays, and is no longer used. If the recorded database is missing or damaged, or there is already another one in the new place, the agent does not start, and the log names the files and says what to do. This is also so if you delete the database to start over: delete `database-location.json` with it, and `dockwatch.db` in the same directory, or that one from 2.0 is used again.

If you change `CONFIG_PATH`, copy the contents of the old directory to the new one while the agent is stopped. The agent finds a database by itself only in `/config` and in the `config` directory of the program. **It cannot tell that there was one in another directory, or in a volume that is no longer mounted, and starts with a new one.** The other files, such as `commands.json`, are never copied.

Values that Dockwatch's own database cannot hold are changed on the way, and each change is in the agent's log as `[database]`:

- A schedule for updates longer than 25 characters, or for restarts longer than 100, becomes `0 2 * * *`. The container is then only checked for updates, or no longer restarted. Set a shorter schedule.
- Senders, servers or settings with the same name get a number, as in `name (2)`. Upper and lower case and accents make no difference, and all emoji count as the same one. A setting that the agent or Dockwatch uses always keeps its name.
- Groups may have the same name, but not the same hash. The hash is made from the first name of a group and stays when it is renamed. If two have the same one, the second gets a new hash, and a number if its name is what the hash of another was made from.
- Two rows of container settings whose hashes count as the same are both kept, one of them with a new hash.
- Names that are too long are cut, and numbers that are out of range become the nearest one that fits.

Saving such a value through the API is now refused with code 400.

## Upgrading from 1.x

Version 2.0 is a breaking release. Stop the 1.x container and **back up `/config` first**: the database is migrated on start and 1.x cannot read it afterwards.

- Results now have upstream's shapes (mostly Docker CLI output), so scripts that parsed 1.x responses need changes.
- `dockerAPI/container/create` only previews. It no longer recreates the container.
- Database tables follow upstream. Containers, groups and servers are kept. Notification links are not converted, so add them again in Dockwatch; the old tables remain as `legacy_*`.
- The agent's own entry in the server list takes its API key from `DOCKWATCH_API_KEY`.

## Replacing the agent with a full Dockwatch

A full Dockwatch can take the agent's place on the same `/config` volume. It imports the agent's database on its first start, with the container settings and schedules, groups, notification senders, servers and settings. Scheduled commands and the other stored files are used as they are. It keeps the agent's API key.

1. Finish updates first: `docker ps -a --filter name=dwa-old` must list nothing, and the log of `pulls` no unfinished update. A full Dockwatch does not know what to do with a container the agent has set aside.
2. Upgrade the agent to 2.1 or later and let it start once. The database of an earlier version is not imported.
3. Stop and remove the agent's container, but keep the volume. The two must not run at the same time.
4. Back up the volume. If you move to another volume or host, copy all of `/config`. Of the database, take every file whose name starts with `dockwatch.db`: one ending in `-journal` or `-wal` holds data too.
5. Start Dockwatch with the volume at `/config`. **It listens on port 80, not 9999**, so change the port mapping, such as `-p 9999:80`. Then a primary that has this node as a server needs no change. `PORT`, `DB_PATH` and `DOCKWATCH_API_KEY` have no effect on it. Set `TZ` as before.
6. Set up a login. The agent has no users, so none are imported.

**This goes one way, and happens once.** Dockwatch then keeps its data in `/config/database/mysql` and does not read the agent's database again. If you go back to the agent, it goes on with its own settings from before the swap, and warns of this at each start. If you then swap again, Dockwatch goes on with the data it had. To import the agent's database again, first delete `/config/database/mysql` and `/config/.created-db`, which deletes everything set in Dockwatch.

For a Dockwatch that is already in use, copy a backup of the agent (a directory such as `/config/backups/20260115/030007_automatic`) to the same place in its volume, restart it, and choose Restore in its settings. **That replaces everything in it**, users and the API key included, and restores only the database. Copy `commands.json` from the backup to `/config` yourself.

What is different afterwards:

- Dockwatch looks at container schedules every 5 minutes. One for a minute that is not a multiple of 5 never runs.
- It runs security scans if they are switched on, and does what else [the agent leaves out](#out-of-scope).
- Its import drops backslashes. A password or token with `\` or `"` in it has to be entered again. Restore keeps them.

If a volume was used by a full Dockwatch before the agent, the agent takes over its settings only from the old SQLite database (`/config/database/dockwatch.db`), and keeps a copy of that. It cannot read what is in `/config/database/mysql`.

## Quick Start

### Docker (Recommended)

Images are published to both [Docker Hub](https://hub.docker.com/r/lusky3/dockwatch-agent) and [GitHub Container Registry](https://github.com/lusky3/dockwatch-agent/pkgs/container/dockwatch-agent).

```bash
# Docker Hub
docker run -d \
  --name dockwatch-agent \
  -p 9999:9999 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v dockwatch-config:/config \
  -e DOCKWATCH_API_KEY=your_secure_api_key \
  lusky3/dockwatch-agent:latest

# GitHub Container Registry
docker run -d \
  --name dockwatch-agent \
  -p 9999:9999 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v dockwatch-config:/config \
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
      - TZ=Etc/UTC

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
| `DB_PATH` | `./config/database/dockwatch.db` | Path to the SQLite database, in the directory of `CONFIG_PATH` unless you set it. [A full Dockwatch](#replacing-the-agent-with-a-full-dockwatch) only finds it at the default. What earlier images set, `/config/dockwatch.db`, counts as not set, and so does `/config/database/dockwatch.db`. |
| `CONFIG_PATH` | `./config` | Directory for JSON config files |
| `LOG_PATH` | `./config/logs` | Directory for log files |
| `DOCKER_HOST` | unset (local socket) | Docker daemon to manage, such as `tcp://socket-proxy:2375` |
| `TZ` | `UTC` in the Docker image, the host's time zone otherwise | Time zone of the schedules, such as `Europe/Berlin` |
| `DOCKER_CONFIG` | `/config/.docker` in the image | Where registry logins are kept |

Running outside the image needs the `docker` CLI with the Compose plugin and [`regctl`](https://github.com/regclient/regclient) on `PATH`.

The Docker image maps all persistent data to `/config` via a volume.

## API Documentation

The agent implements the standard Dockwatch API. Key categories include:

- `/api/server/*` — Health checks, time, logs, and task management.
- `/api/docker/*` — Container lifecycle (start, stop, restart, kill, pull, remove, create), images, networks, volumes, and orphan detection.
- `/api/dockerAPI/*` — Container recreation from inspect data.
- `/api/stats/*` — Per-container resource usage, aggregate metrics, and system overview.
- `/api/database/*` — Settings, container config, groups, notification platforms/triggers/links, and server management.
- `/api/file/*` — JSON config files (health, commands, dependency, metrics, pull, sse, state, stats).
- `/api/notification/*` — Sends a test notification to one link.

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
