// Loads the real app against throwaway directories, with a fake docker CLI.
import { createRequire } from 'module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import supertest from 'supertest';

const require = createRequire(import.meta.url);

export function loadApp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwa-'));
    process.env.DB_PATH = path.join(dir, 'database', 'dockwatch.db');
    process.env.CONFIG_PATH = dir;
    process.env.LOG_PATH = path.join(dir, 'logs');

    const app = require('../../index.js');
    const cli = require('../../utils/dockerCli.js');
    const getDb = require('../../utils/database.js');
    const fileStore = require('../../utils/fileStore.js');

    const pending = require('../../utils/pending.js');

    const calls = [];
    let responder = () => ({});
    cli._setExec((file, args, opts, cb) => {
        const call = { args, opts, input: '' };
        calls.push(call);
        const { code = 0, stdout = '', stderr = '', timedOut = false } = responder(args) || {};
        const error = code || timedOut ? Object.assign(new Error('failed'), timedOut ? { killed: true } : { code }) : null;
        const child = { stdin: { on: () => {}, end: (data) => { call.input = data ?? ''; } } };
        // Answer after the caller has written stdin
        setImmediate(() => cb(error, stdout, stderr));
        return child;
    });

    const key = process.env.DOCKWATCH_API_KEY || 'dockwatch';
    const auth = { 'X-Api-Key': key };

    return {
        app,
        dir,
        getDb,
        fileStore,
        pending,
        calls,
        /** Argument arrays of every docker call so far. */
        args: () => calls.map((c) => c.args),
        /** The same without the looks at a container before its stop. */
        actions: () => calls.map((c) => c.args).filter((args) => args[0] !== 'container' || args[1] !== 'inspect'),
        /** fn(args) returns {stdout, stderr, code}, or {timedOut: true} */
        docker: (fn) => { responder = fn; },
        reset: () => {
            calls.length = 0;
            responder = () => ({});
            fs.rmSync(pending.FILE, { force: true });
            pending._reload();
        },
        get: (url) => supertest(app).get(url).set(auth),
        post: (url, body) => supertest(app).post(url).set(auth).send(body),
    };
}

/** One `docker ... --format '{{json .}}'` output line per row. */
export const lines = (...rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
