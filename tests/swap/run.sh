#!/usr/bin/env bash
# Swaps the agent for a full upstream Dockwatch on the same /config volume and
# checks that Dockwatch has everything saved on the agent and acts on it.
# IMAGE: agent image to test; built from the checkout when unset.
# FROM_IMAGE: an older agent image to save the settings with, which IMAGE then
# takes over from after a kill.
# DIND_IMAGE: the Docker version to test with.
#
# All of it runs in the daemon of a docker:dind container started here, with
# nothing of the host mounted and no ports published. On the host this removes
# only that one container.
set -euo pipefail

# Upstream's main of 2026-11-05. By digest, so that a change there cannot break this.
UPSTREAM="ghcr.io/notifiarr/dockwatch@sha256:de76ac8a66d6fb62d69b1b95a2ef9b0ba3195c506bdd292559556d867c601c6c"
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DIND="dwa-swap-$$-${RANDOM}"
KEY="swap-test-key"
W=/tmp/swap
CASES=6
PASSED=0
ERRORS=0
# Upstream reports its start to these. Not from a test.
OFFLINE=(--add-host notifiarr.com:127.0.0.1 --add-host www.notifiarr.com:127.0.0.1 --add-host gh.notifiarr.com:127.0.0.1)

cleanup() {
    status=$?
    if [[ $status -ne 0 ]]; then
        for name in agent dockwatch; do
            echo "--- $name log ---"
            d logs --tail 60 "$name" 2>&1 | grep -v ' /api/' || true
        done
    fi
    # -v drops the anonymous volume with the inner daemon's data
    docker rm -f -v "$DIND" >/dev/null 2>&1 || true
}

# In the inner daemon's container, and its docker
inner() { docker exec "$DIND" "$@"; }
d() { inner docker "$@"; }
dw() { d exec dockwatch "$@"; }

# agent <endpoint> [json]
agent() {
    inner wget -qO- --header "X-Api-Key: $KEY" --header 'Content-Type: application/json' ${2:+--post-data "$2"} "http://127.0.0.1:9999/api/$1"
}

# upstream <endpoint>: with the agent's key, which has come along
upstream() { inner wget -qO- --header "X-Api-Key: $KEY" "http://127.0.0.1:8080/api/?request=$1"; }

# page <file> <form data>: a page as the browser asks for it
page() {
    dw curl -s -c /tmp/jar -b /tmp/jar --data-urlencode "csrf=$CSRF" -d "$2" "http://localhost/ajax/$1.php"
}

open_ui() {
    dw rm -f /tmp/jar
    CSRF=$(dw curl -s -c /tmp/jar -b /tmp/jar http://localhost/ | grep -o "CSRF_TOKEN[^;]*" | head -1 | grep -o "'[^']*'" | tr -d "'" || true)
}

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

logged() { d logs "$1" 2>&1 | grep -F -- "$2" >/dev/null; }
hash_of() { printf %s "$1" | md5sum | cut -d' ' -f1; }
started() { d container inspect --format '{{.State.StartedAt}}' "$1"; }
restarted() { [[ "$(started "$1")" != "$2" ]]; }

is() {
    local what=$1 actual=$2 expected=$3
    if [[ "$actual" == "$expected" ]]; then
        echo "  ok    $what"
    else
        echo "  FAIL  $what: expected '$expected', got '${actual:0:1500}'"
        ERRORS=$((ERRORS + 1))
    fi
}

has() {
    if grep -F -- "$3" <<<"$2" >/dev/null; then echo "  ok    $1"; else is "$1" "$2" "something with $3"; fi
}

case_of() {
    echo "$1"
    ERRORS=0
    "$2" || ERRORS=$((ERRORS + 1))
    [[ $ERRORS -ne 0 ]] || PASSED=$((PASSED + 1))
}

ENDPOINTS=(containers groups group/links notification/links notification/triggers notification/platforms servers settings)

start_agent() {
    d run -d --name agent --network swap -p 127.0.0.1:9999:9999 -v config:/config -v /var/run/docker.sock:/var/run/docker.sock \
        -e "DOCKWATCH_API_KEY=$KEY" "${OFFLINE[@]}" "$1" >/dev/null
    wait_for 'the agent' 60 inner wget -qO- http://127.0.0.1:9999/ping
}

# start_dockwatch <volume>
start_dockwatch() {
    d run -d --name dockwatch --network swap -p 127.0.0.1:8080:80 -v "$1:/config" -v /var/run/docker.sock:/var/run/docker.sock \
        "${OFFLINE[@]}" "$UPSTREAM" >/dev/null
    wait_for 'the start of Dockwatch' 300 logged dockwatch 'startup.php) <-'
    wait_for 'its web server' 60 dw curl -sf http://localhost/health
    open_ui
}

compare() {
    local endpoint file
    for endpoint in "${ENDPOINTS[@]}"; do
        file=${endpoint//\//-}.json
        upstream "database/$endpoint" | docker exec -i "$DIND" sh -c "cat >$W/actual.json"
        is "database/$endpoint is as it was on the agent" "$(d exec sink node /w/compare.js "/w/$file" /w/actual.json 2>&1)" same
    done
}

# Only this user of the container may connect
sql() { d exec -u abc dockwatch mariadb -N -uabc -pabc dockwatch -e "$1"; }
schema() { d exec -u abc dockwatch mariadb-dump --no-data --skip-comments -uabc -pabc dockwatch | sed -E 's/ AUTO_INCREMENT=[0-9]+//'; }
no_errors() { is 'the migration log has no error' "$(dw sh -c 'grep -hiE "\[ERROR\]|error occurred" /config/logs/system/migrations.log || true')" ''; }

configure() {
    local name id endpoint
    for name in web:'"updates":2,"frequency":"30 4 * * 1","minAge":5,"restartUnhealthy":1,"disableNotifications":1,"shutdownDelay":1,"shutdownDelaySeconds":45,"containerGui":"https://web.example.test:8443"' \
        cronned:'"updates":0,"frequency":"1,2,3,4,5,6,7,8 4 * * 1-5","autoRestart":1,"autoRestartFrequency":"*/5 * * * *"' \
        target:'"updates":3,"frequency":"45 5 1 * *"'; do
        agent "database/container/hash?hash=$(hash_of "${name%%:*}")" >/dev/null
        agent database/container/update "{\"hash\":\"$(hash_of "${name%%:*}")\",${name#*:}}" >/dev/null
    done
    agent database/container/group/add '{"name":"Media & Müll"}' >/dev/null
    agent database/container/group/add "{\"name\":\"It's a group\"}" >/dev/null
    id=$(agent "database/container/hash?hash=$(hash_of web)" | sed -E 's/.*"id":([0-9]+).*/\1/')
    agent database/group/container/link/add "{\"groupId\":2,\"containerId\":$id}" >/dev/null
    agent database/notification/link/add '{"platformId":3,"triggerIds":["3","12"],"platformParameters":{"url":"http://sink:8080/hooks/swap","username":"SwapBot"},"senderName":"Swap Mattermost"}' >/dev/null
    agent database/notification/link/add '{"platformId":2,"triggerIds":["11"],"platformParameters":{"botToken":"000:FAKE","chatId":"-100000"},"senderName":"Swap Telegram"}' >/dev/null
    agent database/servers '{"serverList":{"1":{"name":"swapnode","url":"http://swapnode.example.test:9999"},"0":{"name":"othernode","url":"http://othernode.example.test:9999","apikey":"remote-key"}}}' >/dev/null
    agent database/settings '{"newSettings":{"serverName":"swapnode","loginFailures":"7","updates":"3","updatesFrequency":"20 1 * * *","autoPruneImages":true,"autoPruneHour":"4","cpuThreshold":"81","memThreshold":"82","cronLogLength":"3","taskPruneDisabled":"1","remoteServerTimeout":"17","stateCronTime":"2","telemetry":"0","defaultPage":"containers","defaultTheme":"cyborg","usageMetricsRetention":"2","websocketPort":"9911","securityScanHour":"5","loginWhitelist":"192.0.2.7","backupTime":"02:20","backupKeep":"11"}}' >/dev/null
    # The server as text, which upstream would never run. The agent makes it a number.
    agent file/commands '{"contents":"{\"aaaa\":{\"command\":\"docker/container/restart\",\"container\":\"target\",\"parameters\":\"\",\"servers\":\"1\",\"cron\":\"* * * * *\"},\"bbbb\":{\"command\":\"docker/processList\",\"container\":\"\",\"parameters\":\"--all\",\"servers\":2,\"cron\":\"7 5 * * *\"}}"}' >/dev/null

    if [[ -n "${FROM_IMAGE:-}" ]]; then
        # Alike to upstream's database, two by two. An older agent takes them all.
        local long
        long=$(printf 'a%.0s' {1..150})
        for name in "${long}x" "${long}y" abc ABC; do agent "database/container/hash?hash=$name" >/dev/null; done
        agent database/settings "{\"newSettings\":{\"${long}x\":\"one\",\"${long}y\":\"two\",\"swapName\":\"three\",\"SwapName\":\"four\",\"UPDATES\":\"1\"}}" >/dev/null
        # Nothing is written back from the -wal file this way
        d kill agent >/dev/null
        d rm agent >/dev/null
        start_agent "$IMAGE"
        is 'no container row is lost' "$(agent database/containers | grep -o '"hash":' | wc -l)" 7
        has 'nor a setting' "$(agent database/settings)" '"SwapName (2)":"four"'
        has 'nor is one in use replaced' "$(agent database/settings)" '"updates":"3"'
    fi
    for endpoint in "${ENDPOINTS[@]}"; do
        agent "database/$endpoint" | docker exec -i "$DIND" sh -c "cat >$W/${endpoint//\//-}.json"
    done
    has 'the agent has what was saved' "$(agent database/settings)" '"serverName":"swapnode"'
    has 'it has the command' "$(agent file/commands)" '"servers":1,'
    agent server/task/run '{"task":"backup"}' >/dev/null
    wait_for 'the backup' 60 logged agent 'result=success path=backups/'
    d stop agent >/dev/null
    is 'the database is one file where Dockwatch looks for it' "$(d run --rm -v config:/config alpine:3 ls /config/database)" dockwatch.db
    # For the other way: only the backup, as brought to another Dockwatch
    d run --rm -v config:/from -v restored:/to alpine:3 cp -a /from/backups /to/
}

imported() {
    TARGET=$(started target)
    CRONNED=$(started cronned)
    start_dockwatch config
    compare
    is 'it is at its newest migration' "$(dw sh -c "ls /app/www/public/migrations | tail -1 | cut -c1-3")" "$(sql "SELECT value FROM settings WHERE name = 'migration'")"
    no_errors
    schema | docker exec -i "$DIND" sh -c "cat >$W/schema.sql"
    is 'it has all its tables' "$(inner grep -c '^CREATE TABLE' "$W/schema.sql")" 12
}

shown() {
    has 'the settings page has the default schedule' "$(page settings m=init)" 'value="20 1 * * *"'
    has 'it has the backup time' "$(page settings m=init)" '02:20'
    has "the update options have the container's schedule" "$(page containers m=openUpdateOptions | grep -F "container-frequency-$(hash_of web)")" 'value="30 4 * * 1"'
    has 'the container page has its restart schedule' "$(page containers "m=containerInfo&hash=$(hash_of cronned)" | grep -F 'id="autoRestartFrequency"')" '*/5 * * * *'
    has 'the groups are there' "$(page containers m=openContainerGroups)" 'a group'
    has 'the sender is there' "$(page notification m=init)" 'Swap Mattermost'
    has 'the commands are there' "$(page commands m=listCommand)" '7 5 * * *'
}

fires() {
    wait_for 'the notification of the start' 60 logged sink /hooks/swap
    echo '  ok    a notification goes to the saved sender'
    wait_for 'the scheduled command' 180 restarted target "$TARGET"
    echo '  ok    a saved command runs'
    wait_for 'the scheduled restart' 400 restarted cronned "$CRONNED"
    echo "  ok    a container's saved schedule runs"
    is 'by Dockwatch' "$(dw sh -c 'grep -c "Auto Restarted: cronned" /config/logs/crons/pulls.log')" 1
}

restored() {
    d rm -f -v dockwatch >/dev/null
    start_dockwatch restored
    local run answer
    run=$(dw sh -c 'cd /config/backups && ls -d */*_manual')
    has 'the backup is in the list' "$(page database m=listBackups)" "restoreBackup('${run%/*}', '${run#*/}')"
    answer=$(page database "m=restoreBackup&folder=${run%/*}&run=${run#*/}")
    is 'the Restore button says it worked' "$answer" '{"success":true}'
    compare
    schema | docker exec -i "$DIND" sh -c "cat >$W/schema2.sql"
    is 'the tables are those of an import' "$(inner diff "$W/schema.sql" "$W/schema2.sql" 2>&1)" ''
    is 'there are no users in the way' "$(sql 'SELECT COUNT(*) FROM users')" 0
    d restart dockwatch >/dev/null
    sleep 5
    wait_for 'the restart of Dockwatch' 300 inner sh -c "[ \$(docker logs dockwatch 2>&1 | grep -cF 'startup.php) <-') -ge 2 ]"
    compare
    no_errors
}

back() {
    d rm -f -v dockwatch agent >/dev/null
    start_agent "$IMAGE"
    is 'it warns that it does not read what was changed there' "$(d logs agent 2>&1 | grep -c 'WARNING: a full Dockwatch has run on this volume')" 1
    has 'it still has its own settings' "$(agent database/settings)" '"serverName":"swapnode"'
    is 'it does not take over its database a second time' "$(d run --rm -v config:/config alpine:3 sh -c 'ls /config/database | grep dockwatch')" dockwatch.db
}

if [[ -z "${IMAGE:-}" ]]; then
    IMAGE=dockwatch-agent:test
    docker build -t "$IMAGE" "$HERE/../.."
fi

trap cleanup EXIT
# Its own arguments, so that the inner daemon listens on no TCP port
docker run -d --privileged --name "$DIND" "${DIND_IMAGE:-docker:dind}" dockerd --host=unix:///var/run/docker.sock >/dev/null
wait_for 'the inner Docker' 60 d info
docker save "$IMAGE" ${FROM_IMAGE:+"$FROM_IMAGE"} | docker exec -i "$DIND" docker load >/dev/null
d pull -q "$UPSTREAM" >/dev/null
inner mkdir -p "$W"
docker exec -i "$DIND" sh -c "cat >$W/compare.js" <"$HERE/compare.js"
d network create swap >/dev/null
d run -d --name sink --network swap -v "$W:/w:ro" "$IMAGE" node -e '
    require("node:http").createServer((req, res) => { console.log(req.method, req.url); req.resume(); res.end("{}"); }).listen(8080);
' >/dev/null
for name in web cronned target; do d run -d -q --name "$name" --stop-timeout 1 alpine:3 sleep 999999 >/dev/null; done
start_agent "${FROM_IMAGE:-$IMAGE}"

case_of 'The agent stores what is saved on it' configure
case_of 'A full Dockwatch on the same volume has all of it' imported
case_of 'Its pages show it' shown
case_of 'It acts on it' fires
case_of 'Restore takes the .sql files of a backup' restored
case_of 'The agent can come back to the volume' back

if [[ $PASSED -ne $CASES ]]; then
    echo "FAIL $PASSED/$CASES"
    exit 1
fi
echo "PASS $PASSED/$CASES"
