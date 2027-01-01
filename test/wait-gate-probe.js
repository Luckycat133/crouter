'use strict';

// Preloaded ONLY into synthetic gate child processes. Observe the gate's own
// HTTP admission and server-side cancellation (not merely a client's close).
// The optional hold models a busy event loop at the first native admission.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

function installProbe(directory) {
  if (!path.isAbsolute(directory) || !fs.statSync(directory).isDirectory()) throw Error('invalid gate fixture probe directory');
  const marker = name => path.join(directory, name);
  const mark = name => fs.writeFileSync(marker(name), '');
  const idFor = headers => {
    const id = headers?.['x-crouter-fixture-id'];
    return typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
  };
  const createServer = http.createServer;
  http.createServer = function (...args) {
    const server = createServer.apply(this, args);
    server.prependListener('request', (req, res) => {
      const id = idFor(req.headers);
      if (!id) return;
      mark('received-' + id);
      let recorded = false;
      const closed = () => {
        if (recorded || res.writableFinished) return;
        recorded = true;
        // Let the gate's request-scope handlers finish this event before
        // telling the parent that cancellation has reached the server.
        setImmediate(() => mark('closed-' + id));
      };
      req.once('aborted', closed);
      res.once('close', closed);
    });
    return server;
  };
  const request = http.request;
  http.request = function (options, ...args) {
    const id = idFor(options?.headers);
    if (id) {
      mark('native-' + id);
      let held = '';
      try { held = fs.readFileSync(marker('hold-admission'), 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (held === id && !fs.existsSync(marker('released-admission'))) {
        mark('held-admission');
        const deadline = Date.now() + 5000;
        const words = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(marker('released-admission'))) {
          if (Date.now() >= deadline) throw Error('fixture admission was never released');
          Atomics.wait(words, 0, 0, 5);
        }
      }
    }
    return request.call(this, options, ...args);
  };
}

const directory = process.env.CROUTER_TEST_GATE_PROBE;
if (directory) installProbe(directory);

function createProbe(directory, {blockIdentity=false} = {}) {
  fs.mkdirSync(directory, {mode: 0o700});
  const env = {...process.env,CROUTER_TEST_GATE_PROBE:directory};
  if(blockIdentity){
    const {execFileSync}=require('node:child_process');
    const ps=execFileSync('/bin/sh',['-c','command -v ps'],{encoding:'utf8'}).trim();
    if(!path.isAbsolute(ps))throw Error('fixture cannot locate the real ps');
    const quote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'";
    const bin=path.join(directory,'bin');fs.mkdirSync(bin,{mode:0o700});
    fs.writeFileSync(path.join(bin,'ps'),`#!/bin/sh
set -eu
if [ -f "$CROUTER_TEST_GATE_PROBE/hold-identity" ] && [ ! -f "$CROUTER_TEST_GATE_PROBE/released-identity" ]; then
  printf '%s' "$$" >"$CROUTER_TEST_GATE_PROBE/held-identity"
  i=0
  while [ ! -f "$CROUTER_TEST_GATE_PROBE/released-identity" ]; do
    i=$((i+1)); [ "$i" -lt 300 ] || exit 1
    sleep 0.05
  done
fi
exec ${quote(ps)} "$@"
`,{mode:0o700});
    env.PATH=bin+path.delimiter+env.PATH;
  }
  return {
    args: ['--require', __filename],
    env,
    has: name => fs.existsSync(path.join(directory, name)),
    set: (name, value = '') => fs.writeFileSync(path.join(directory, name), value),
  };
}

module.exports = {createProbe};
