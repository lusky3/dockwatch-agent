const Docker = require('dockerode');

let _docker = null;

function getDocker() {
    if (!_docker) {
        // With DOCKER_HOST set, dockerode reads it (and the TLS variables) itself
        _docker = process.env.DOCKER_HOST ? new Docker() : new Docker({ socketPath: '/var/run/docker.sock' });
    }
    return _docker;
}

// For testing: allows injecting a mock
getDocker._setInstance = (instance) => { _docker = instance; };

module.exports = getDocker;
