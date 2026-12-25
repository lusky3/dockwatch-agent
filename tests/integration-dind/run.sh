#!/usr/bin/env bash
# Runs the update, health and prune jobs against a real Docker daemon.
# IMAGE: agent image to test; built from the checkout when unset.
# DIND_IMAGE: the Docker version to test with. Arguments go to its dockerd.
#
# The daemon is a docker:dind container started here, with nothing of the host
# mounted and no ports published. The jobs only ever see that daemon. On the
# host this removes only that one container.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DIND="dwa-dind-$$-${RANDOM}"
KEY="dind-test-key"
REPO="localhost:5000"
CASES=7
PASSED=0
ERRORS=0

cleanup() {
    status=$?
    if [[ $status -ne 0 ]]; then
        echo "--- agent log ---"
        d logs --tail 80 agent 2>&1 | grep -v ' /api/' || docker logs --tail 20 "$DIND" 2>&1 || true
    fi
    # -v drops the anonymous volume with the inner daemon's data
    docker rm -f -v "$DIND" >/dev/null 2>&1 || true
}

# In the inner daemon's container, and its docker
inner() { docker exec "$DIND" "$@"; }
d() { inner docker "$@"; }

# api <endpoint> <json>
api() {
    inner wget -qO- --header "X-Api-Key: $KEY" --header "Content-Type: application/json" \
        --post-data "$2" "http://127.0.0.1:9999/api/$1"
    echo
}

setting() { api database/setting "{\"setting\":\"$1\",\"value\":\"$2\"}" >/dev/null; }

# policy <container> <settings as json members>. Asking for a row by its hash adds it.
policy() {
    local hash
    hash=$(printf %s "$1" | md5sum | cut -d' ' -f1)
    inner wget -qO- --header "X-Api-Key: $KEY" "http://127.0.0.1:9999/api/database/container/hash?hash=$hash" >/dev/null
    api database/container/update "{\"hash\":\"$hash\",$2}" >/dev/null
}

# Starts a job through the API, as a primary does
task() { api server/task/run "{\"task\":\"$1\"}" >/dev/null; }

# wait_for <what> <seconds> <command...>
wait_for() {
    local what=$1 end=$((SECONDS + $2))
    shift 2
    until "$@" >/dev/null 2>&1; do
        if [[ $SECONDS -ge $end ]]; then
            echo "  timed out waiting for $what"
            return 1
        fi
        sleep 1
    done
}

logged() { d logs agent 2>&1 | grep -F -- "$1" >/dev/null; }

field() { d container inspect --format "$2" "$1"; }

is() {
    local what=$1 actual=$2 expected=$3
    if [[ "$actual" == "$expected" ]]; then
        echo "  ok    $what"
    else
        echo "  FAIL  $what: expected '$expected', got '$actual'"
        ERRORS=$((ERRORS + 1))
    fi
}

is_not() {
    if [[ "$2" != "$3" ]]; then echo "  ok    $1"; else is "$1" "$2" "anything else"; fi
}

exists() { d "$1" inspect "$2" >/dev/null 2>&1 && echo yes || echo no; }

# Runs one case and counts it if none of its checks failed
case_of() {
    echo "$1"
    ERRORS=0
    "$2" || ERRORS=$((ERRORS + 1))
    [[ $ERRORS -ne 0 ]] || PASSED=$((PASSED + 1))
}

# release <repo> <version> <dockerfile lines...>: publishes an image and moves the
# tag the containers use to it, at the registry only
release() {
    local repo=$1 version=$2 tag="$REPO/$1:$2"
    shift 2
    printf '%s\n' 'FROM alpine:3' 'STOPSIGNAL SIGKILL' "RUN echo $version >/version" "$@" \
        | docker exec -i "$DIND" docker build -q -t "$tag" - >/dev/null
    d push -q "$tag" >/dev/null
    d image rm "$tag" >/dev/null
    d exec agent regctl image copy "$tag" "$REPO/$repo:latest" >/dev/null 2>&1
}

# What the container serves on port 80, asked from inside another
served() { d exec "$1" sh -c 'nc -w 2 127.0.0.1 80 </dev/null'; }

# The MAC address set by the user, which only older API versions tell
configured_mac() { inner env DOCKER_API_VERSION=1.44 docker container inspect "$1" --format '{{json (index .Config "MacAddress")}}'; }

update_app() {
    release app one 'ENV LEVEL=one ONLY=image' 'EXPOSE 80' 'VOLUME /anonymous' 'CMD ["nc","-lk","-p","80","-e","cat","/version"]'
    docker exec -i "$DIND" docker compose -p shop -f - up -d --quiet-pull 2>/dev/null <<YAML
services:
  web:
    image: $REPO/app:latest
    container_name: web
    environment: [OWN=mine]
    stdin_open: true
    ports: ["127.0.0.1:8080:80"]
    volumes: ["named:/named"]
  sidecar:
    image: alpine:3
    container_name: sidecar
    command: sleep 9999
    init: true
    network_mode: "service:web"
volumes:
  named:
YAML
    d run -d --name custom -e LEVEL=mine --mac-address 02:42:ac:11:00:99 "$REPO/app:latest" sleep 9999 >/dev/null
    d run -d --name stopped --mac-address 02:42:ac:11:00:98 "$REPO/app:latest" >/dev/null
    d stop stopped >/dev/null
    d exec web sh -c 'echo kept >/named/file; echo kept >/anonymous/file'
    local id sidecar volume
    id=$(field web '{{.Id}}')
    sidecar=$(field sidecar '{{.Id}}')
    volume=$(field web '{{range .Mounts}}{{if eq .Destination "/anonymous"}}{{.Name}}{{end}}{{end}}')

    release app two 'ENV LEVEL=two ONLY=image2' 'EXPOSE 80' 'VOLUME /anonymous' 'CMD ["nc","-lk","-p","80","-e","cat","/version","/version"]'
    for name in web custom stopped; do policy "$name" '"updates":1,"frequency":"* * * * *"'; done
    task pulls
    for name in web custom stopped; do wait_for "the update of $name" 120 logged "$name: updated"; done

    is_not 'web is a new container' "$(field web '{{.Id}}')" "$id"
    is 'it runs' "$(field web '{{.State.Status}}')" running
    is 'it serves the new version with the new command' "$(served web | tr '\n' ' ')" 'two two '
    is 'its published port answers' "$(inner sh -c 'nc -w 2 127.0.0.1 8080 </dev/null' | head -1)" two
    # shellcheck disable=SC2016 # expanded in the container
    is 'it takes the new environment and keeps its own' "$(d exec web sh -c 'echo $LEVEL $ONLY $OWN')" 'two image2 mine'
    is 'stdin stays open' "$(field web '{{.Config.OpenStdin}}')" true
    is 'data in the named volume is kept' "$(d exec web cat /named/file)" kept
    is 'data in the unnamed volume is kept' "$(d exec web cat /anonymous/file)" kept
    is 'it has the same unnamed volume' "$(field web '{{range .Mounts}}{{if eq .Destination "/anonymous"}}{{.Name}}{{end}}{{end}}')" "$volume"
    is 'Compose still knows it' "$(d compose -p shop ps --services web)" web
    is 'its MAC address is still left to Docker' "$(configured_mac web)" null
    is_not 'the container on its network is new too' "$(field sidecar '{{.Id}}')" "$sidecar"
    is 'that one is on the new network' "$(served sidecar | head -1)" two
    # shellcheck disable=SC2016 # expanded in the container
    is 'an own command and variable win over the image' "$(field custom '{{json .Config.Cmd}}') $(d exec custom sh -c 'echo $LEVEL $ONLY')" '["sleep","9999"] mine image2'
    is 'an own MAC address is kept' "$(field custom '{{range .NetworkSettings.Networks}}{{.MacAddress}}{{end}}')" 02:42:ac:11:00:99
    is 'a stopped container stays stopped' "$(field stopped '{{.State.Status}}')" created
    d start stopped >/dev/null
    is 'its own MAC address is kept' "$(field stopped '{{range .NetworkSettings.Networks}}{{.MacAddress}}{{end}}')" 02:42:ac:11:00:98
    is 'nothing is left set aside' "$(d ps -aq --filter name=dwa-old)" ''
}

# The Docker API, for what the command line does not send
create() {
    d exec agent node -e '
        const [path, body] = process.argv.slice(1);
        require("node:http").request({ socketPath: "/var/run/docker.sock", path, method: "POST", headers: { "Content-Type": "application/json" } },
            (res) => { res.resume(); process.exitCode = res.statusCode === 201 ? 0 : 1; }).end(body);
    ' "/containers/create?name=$1" "$2"
}

unnamed_volumes() {
    release vols one 'CMD ["sleep","9999"]'
    d run -d -q --name by-cli -v /data "$REPO/vols:latest" >/dev/null
    create by-bind "{\"Image\":\"$REPO/vols:latest\",\"Volumes\":{\"/data\":{}},\"HostConfig\":{\"Binds\":[\"/data\"]}}"
    d start by-bind >/dev/null
    is 'the bind is only a path' "$(field by-bind '{{json .HostConfig.Binds}}')" '["/data"]'
    local name source
    local -A before
    source='{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}'
    for name in by-cli by-bind; do
        d exec "$name" sh -c 'echo kept >/data/file'
        before[$name]=$(field "$name" "$source")
        policy "$name" '"updates":1,"frequency":"* * * * *"'
    done
    release vols two 'CMD ["sleep","9999"]'
    task pulls
    for name in by-cli by-bind; do
        wait_for "the update of $name" 120 logged "$name: updated"
        is "$name is the new version, with its data" "$(d exec "$name" cat /version /data/file | tr '\n' ' ')" 'two kept '
        is "$name has the same volume" "$(field "$name" "$source")" "${before[$name]}"
    done
}

foreign_suffix() {
    d run -d -q --name mine-dwa-old alpine:3 sleep 9999 >/dev/null
    d create -q --name mine alpine:3 >/dev/null
    local old new
    old=$(field mine-dwa-old '{{.Id}} {{.State.StartedAt}}')
    new=$(field mine '{{.Id}}')
    d restart agent >/dev/null
    wait_for 'the report' 60 logged 'mine-dwa-old is left alone'
    is 'the one with the suffix is untouched' "$(field mine-dwa-old '{{.Id}} {{.State.StartedAt}}')" "$old"
    is 'so is the other' "$(field mine '{{.Id}}')" "$new"
    d rm -f mine-dwa-old mine >/dev/null
    wait_for 'the agent' 60 inner wget -qO- http://127.0.0.1:9999/ping
}

update_broken() {
    release broken one 'VOLUME /data' 'CMD ["sleep","9999"]'
    d run -d -q --name broken "$REPO/broken:latest" >/dev/null
    d exec broken sh -c 'echo kept >/data/file'
    local id
    id=$(field broken '{{.Id}}')
    release broken two 'VOLUME /data' 'CMD ["false"]'
    policy broken '"updates":1,"frequency":"* * * * *"'
    task pulls
    wait_for 'the failed update' 120 logged 'broken: failed'
    policy broken '"updates":0'
    is 'the old container is back' "$(field broken '{{.Id}}')" "$id"
    is 'it runs' "$(field broken '{{.State.Status}}')" running
    is 'it is the old version, with its data' "$(d exec broken cat /version /data/file | tr '\n' ' ')" 'one kept '
    is 'nothing is left set aside' "$(d ps -aq --filter name=dwa-old)" ''
}

restart_unhealthy() {
    release sick one 'HEALTHCHECK --interval=1s --retries=1 CMD test ! -e /run/sick' 'CMD ["sleep","9999"]'
    # The file that makes it unhealthy goes with a restart
    d run -d -q --name sick --tmpfs /run "$REPO/sick:latest" >/dev/null
    d run -d --name ignored --tmpfs /run "$REPO/sick:latest" >/dev/null
    policy sick '"restartUnhealthy":1'
    local before ignored
    before=$(field sick '{{.State.StartedAt}}')
    ignored=$(field ignored '{{.State.StartedAt}}')
    for name in sick ignored; do
        d exec "$name" touch /run/sick
        wait_for "$name to be unhealthy" 30 inner sh -c "docker inspect -f '{{.State.Health.Status}}' $name | grep unhealthy"
    done
    task health
    wait_for 'the restart' 60 logged 'restarted sick'
    is_not 'it was restarted' "$(field sick '{{.State.StartedAt}}')" "$before"
    wait_for 'it to be healthy' 30 inner sh -c "docker inspect -f '{{.State.Health.Status}}' sick | grep '^healthy'"
    is 'one not set to restart is left alone' "$(field ignored '{{.State.StartedAt}}')" "$ignored"
}

prune_volumes() {
    local unused used
    unused=$(d volume create)
    used=$(d volume create)
    d volume create named-unused >/dev/null
    d create --name holder -v "$used:/data" alpine:3 >/dev/null
    setting autoPruneVolumes 1
    task prune
    wait_for 'the prune' 60 logged 'volume prune: '
    is 'an unused unnamed volume is removed' "$(exists volume "$unused")" no
    is 'an unused named volume is kept' "$(exists volume named-unused)" yes
    is 'an unnamed volume of a stopped container is kept' "$(exists volume "$used")" yes
}

# post <file> <endpoint> <json>: api() in the background, with the answer in a file
post() { api "$2" "$3" >"$1" 2>/dev/null & }

hung_docker() {
    local tmp inspect replaced restarted shim
    tmp=$(mktemp -d)
    for name in replaced restarted; do d run -d -q --name "$name" alpine:3 sleep 9999 >/dev/null; done
    replaced=$(field replaced '{{.Id}}')
    restarted=$(field restarted '{{.State.StartedAt}}')
    inspect=$(d container inspect replaced | base64 -w0)
    # The inspect data is sent as a string within the JSON
    inspect=$(d exec agent node -e 'console.log(JSON.stringify({ inspect: Buffer.from(process.argv[1], "base64").toString() }))' "$inspect")
    api docker/container/stop '{"name":"replaced"}' >/dev/null

    # The daemon takes requests and does not answer
    inner pkill -STOP -x dockerd
    post "$tmp/remove" docker/container/remove '{"name":"replaced"}'
    sleep 1
    post "$tmp/create" docker/container/create "$inspect"
    # Each asks for the container first, for 15 seconds, or 10 more
    sleep 60
    is 'the create says that the agent goes on' "$(grep -c 'goes on trying' "$tmp/create")" 1
    inner pkill -CONT -x dockerd
    wait_for 'the replacement' 120 inner sh -c "docker container inspect -f '{{.Id}} {{.State.Status}}' replaced | grep running | grep -v $replaced"
    is_not 'the container whose removal was given up on is a new one' "$(field replaced '{{.Id}}')" "$replaced"

    # The daemon takes the stop and does not get it done, so that it comes after the start
    shim="containerd-shim.*$(field restarted '{{.Id}}')"
    inner pkill -STOP -f "$shim"
    post "$tmp/restart" docker/container/restart '{"name":"restarted"}'
    # Given up on after 150 seconds, or 10 more
    sleep 170
    is 'the restart has been answered' "$(grep -c 'timed out\|restarted' "$tmp/restart")" 1
    is 'to Docker it still runs' "$(field restarted '{{.State.StartedAt}} {{.State.Status}}')" "$restarted running"
    inner pkill -CONT -f "$shim"
    wait_for 'the late stop' 60 logged 'starting restarted, which is down'
    wait_for 'the start after it' 60 inner sh -c "docker container inspect -f '{{.State.Status}}' restarted | grep running"
    is_not 'the container whose stop came late was started again' "$(field restarted '{{.State.StartedAt}}')" "$restarted"
    is 'nothing is left to do for it' "$(d exec agent sh -c 'cat /config/pending-actions.json 2>/dev/null' | grep -c '"restarted":' || true)" 0
    rm -r "$tmp"
}

if [[ -z "${IMAGE:-}" ]]; then
    IMAGE=dockwatch-agent:test
    docker build -t "$IMAGE" "$HERE/../.."
fi

trap cleanup EXIT
# Its own arguments, so that the inner daemon listens on no TCP port
docker run -d --privileged --name "$DIND" "${DIND_IMAGE:-docker:dind}" \
    dockerd --host=unix:///var/run/docker.sock "$@" >/dev/null
wait_for 'the inner Docker' 60 d info
docker save "$IMAGE" | docker exec -i "$DIND" docker load >/dev/null
d run -d -q --name registry --network host registry:3 >/dev/null
d run -d --name agent --network host -e "DOCKWATCH_API_KEY=$KEY" \
    -v /var/run/docker.sock:/var/run/docker.sock "$IMAGE" >/dev/null
wait_for 'the agent' 60 inner wget -qO- http://127.0.0.1:9999/ping
# The registry here has no TLS
d exec agent regctl registry set --tls disabled "$REPO" >/dev/null 2>&1

case_of 'An update keeps what is the container'"'"'s own and takes the rest from the new image' update_app
case_of 'An update keeps unnamed volumes, however they were asked for' unnamed_volumes
case_of 'A container that only has the suffix of a set aside one is left alone' foreign_suffix
case_of 'A failed update puts the old container back' update_broken
case_of 'An unhealthy container is restarted' restart_unhealthy
case_of 'A prune removes only unnamed unused volumes' prune_volumes
case_of 'A Docker that hangs leaves no container down or gone' hung_docker

if [[ $PASSED -ne $CASES ]]; then
    echo "FAIL $PASSED/$CASES"
    exit 1
fi
echo "PASS $PASSED/$CASES"
