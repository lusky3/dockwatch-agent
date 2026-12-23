<?php
// Calls the agent through upstream Dockwatch's own client (functions/curl.php
// and api.php), the way a primary talks to a remote server.
// Env: AGENT_URL, API_KEY, TARGET (a throwaway container this test may recreate).
error_reporting(E_ERROR | E_PARSE);

define('APP_SERVER_ID', 1);
define('APP_NAME', 'Dockwatch');
define('REMOTE_SERVER_TIMEOUT', 20);
define('SYSTEM_LOG', 'contract');
define('IS_MAINTENANCE', false);

// The few helpers those two files need
function logger(...$args) {}
function str_equals_any($haystack, $needles) { return in_array($haystack, $needles); }
function makeArray($value) { return is_array($value) ? $value : []; }
function str_contains_any($haystack, $needles)
{
    foreach ($needles as $needle) {
        if (str_contains($haystack, $needle)) {
            return true;
        }
    }
    return false;
}

require '/upstream/curl.php';
require '/upstream/api.php';

$server = ['id' => 2, 'name' => 'agent', 'url' => getenv('AGENT_URL'), 'apikey' => getenv('API_KEY')];
$target = getenv('TARGET');
$failed = 0;

function call($endpoint, $parameters = [], $payload = [])
{
    global $server;
    return apiRequestRemote($endpoint, $parameters, $payload, $server);
}

// Prints only the verdict: responses describe every container on the host
function check($description, $ok)
{
    global $failed;
    echo ($ok ? '  PASS  ' : '  FAIL  ') . $description . "\n";
    $failed += $ok ? 0 : 1;
}

function inspectTarget()
{
    global $target;
    $result = call('docker/container/inspect', ['name' => $target, 'format' => true])['result'];
    return [(string) $result, json_decode((string) $result, true)[0] ?? []];
}

for ($attempt = 0; $attempt < 30 && @file_get_contents(getenv('AGENT_URL') . '/ping') !== 'pong'; $attempt++) {
    sleep(1);
}

check('server/ping returns code 200', call('server/ping')['code'] === 200);

$processes = json_decode((string) call('docker/processList', ['format' => true])['result'], true);
check(
    'docker/processList rows have ID, Names, State and Image',
    isset($processes[0]['ID'], $processes[0]['Names'], $processes[0]['State'], $processes[0]['Image'])
);

$overview = call('stats/overview');
check('stats/overview counts containers', ($overview['result']['result']['status']['total'] ?? 0) > 0);

$servers = call('database/servers')['result'];
check('database/servers has the key of server 1', !empty($servers[1]['apikey']));

[, $before] = inspectTarget();
check('docker/container/inspect finds the throwaway container', !empty($before['Id']));
$volume = fn($inspected) => $inspected['Mounts'][0]['Name'] ?? '';
check('it has an anonymous volume', $volume($before) !== '');

$preview = json_decode((string) call('dockerAPI/container/create', ['name' => $target])['result'], true);
check('dockerAPI/container/create returns a payload', !empty($preview['payload']['Image']));
[$inspect, $after] = inspectTarget();
check('dockerAPI/container/create leaves the container alone', !empty($after['Id']) && $after['Id'] === $before['Id']);

// The update sequence a primary runs
call('docker/container/stop', [], ['name' => $target]);
[, $stopped] = inspectTarget();
check('docker/container/stop stops it', ($stopped['State']['Running'] ?? null) === false);

call('docker/container/remove', [], ['name' => $target]);
[, $removed] = inspectTarget();
check('docker/container/remove removes it', empty($removed['Id']));

$created = call('docker/container/create', [], ['inspect' => $inspect])['result'];
check('docker/container/create returns the new ID', strlen($created['Id'] ?? '') === 64);

call('docker/container/start', [], ['name' => $target]);
[, $updated] = inspectTarget();
check(
    'the recreated container runs under a new ID',
    ($updated['State']['Running'] ?? false) && $updated['Id'] !== $before['Id']
);
check('it keeps the same volume', $volume($updated) === $volume($before));

exit($failed ? 1 : 0);
