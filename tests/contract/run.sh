#!/usr/bin/env bash
# Runs upstream Dockwatch's client against this agent. Needs Docker and curl.
# IMAGE: agent image to test; built from the checkout when unset.
#
# The agent gets the Docker socket, so the test only ever changes a container it
# creates here, and removes only its own containers, by name.
set -euo pipefail

UPSTREAM_SHA=6c1a826
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUN="dwa-contract-$$-${RANDOM}"
AGENT="${RUN}-agent"
TARGET="${RUN}-target"
KEY="contract-test-key"
WORK=$(mktemp -d)

cleanup() {
    status=$?
    if [[ $status -ne 0 ]]; then
        echo "--- agent log ---"
        docker logs --tail 50 "$AGENT" 2>&1 || true
    fi
    # -v drops the agent's anonymous /config volume
    docker rm -f -v "$AGENT" "$TARGET" >/dev/null 2>&1 || true
    # The recreated target holds its volume by name, so -v leaves it behind
    [[ -z "${VOLUME:-}" ]] || docker volume rm "$VOLUME" >/dev/null 2>&1 || true
    rm -f "$WORK/curl.php" "$WORK/api.php" "$WORK/primary.php"
    rmdir "$WORK"
}
trap cleanup EXIT

if [[ -z "${IMAGE:-}" ]]; then
    IMAGE=dockwatch-agent:test
    docker build -t "$IMAGE" "$HERE/../.."
fi

for file in curl api; do
    curl -fsSL "https://raw.githubusercontent.com/Notifiarr/dockwatch/${UPSTREAM_SHA}/root/app/www/public/functions/${file}.php" \
        -o "$WORK/${file}.php"
done
cp "$HERE/primary.php" "$WORK/primary.php"
chmod 755 "$WORK"
chmod 644 "$WORK"/*.php

docker run -d --name "$TARGET" --init -v /data alpine:3 sleep 600 >/dev/null
VOLUME=$(docker inspect --format '{{(index .Mounts 0).Name}}' "$TARGET")
docker run -d --name "$AGENT" \
    -e "DOCKWATCH_API_KEY=$KEY" \
    -v /var/run/docker.sock:/var/run/docker.sock \
    "$IMAGE" >/dev/null

# Sharing the agent's network means no port is published
docker run --rm --network "container:$AGENT" \
    -e AGENT_URL=http://127.0.0.1:9999 -e "API_KEY=$KEY" -e "TARGET=$TARGET" \
    -v "$WORK:/upstream:ro" \
    php:8.4-cli php /upstream/primary.php
