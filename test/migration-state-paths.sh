#!/bin/sh
# An unchanged state path inside a moved checkout must stay put.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
export ROOT_DIR TEST_SHELL=${TEST_SHELL:-sh}
node <<'JS'
'use strict';
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crouter-state-paths-')));
let archive = path.join(tmp, 'sample.crm');
const input = require('node:crypto').randomBytes(24).toString('hex') + '\n';

function fixture(name) {
    const root = path.join(tmp, name);
    for (const dir of ['bin', 'lib', 'providers', 'home']) fs.mkdirSync(path.join(root, dir), {recursive: true});
    for (const file of ['bin/crouter', 'lib/device-migration.js', 'lib/migration-archive.js', 'lib/migration-store.js', 'lib/migration-transaction.js', 'lib/credential-registry.js', 'lib/credential-lock.js', 'lib/state-schema.js', 'lib/state-store.js', 'lib/catalog-models.js']) {
        fs.copyFileSync(path.join(process.env.ROOT_DIR, file), path.join(root, file));
    }
    return root;
}

function run(root, command, state, expected = 0) {
    const args = ['bin/crouter', 'migrate', command, archive, '--password-stdin', '--state-dir', state];
    if (command !== 'export') args.push('--portable');
    if (command === 'import') args.push('--yes');
    const result = cp.spawnSync(process.env.TEST_SHELL, args, {
        cwd: root, encoding: 'utf8', input,
        env: {HOME: path.join(root, 'home'), NODE_BIN: process.execPath, PATH: process.env.PATH},
    });
    assert.equal(result.status, expected, command + ': ' + result.stderr);
}

try {
    const source = fixture('old');
    const target = fixture('new');
    const fixed = path.join(source, 'shared state');
    const config = path.join(target, 'config.sh');
    const selection = path.join(target, 'home/.local/state/crouter/selection');
    const original = `STATE_DIR="${fixed}"\nLOG_DIR="${fixed}/logs"\nINSTALL_DIR='${fixed}-tools'\n`;
    fs.mkdirSync(fixed);
    fs.writeFileSync(path.join(source, 'config.sh'), original);
    const selected = path.join(source, 'home/.local/state/crouter/selection');
    fs.mkdirSync(path.dirname(selected), {recursive: true});
    fs.writeFileSync(selected, 'demo\n');
    run(source, 'export', fixed);

    // An unusable destination must not replace existing config. Retry the same archive.
    fs.writeFileSync(config, '# old config\n');
    fs.mkdirSync(selection, {recursive: true});
    run(target, 'import', fixed, 1);
    assert.equal(fs.readFileSync(config, 'utf8'), '# old config\n');
    fs.rmdirSync(selection);
    run(target, 'import', fixed);
    run(target, 'verify', fixed);
    assert.equal(fs.readFileSync(selection, 'utf8'), 'demo\n');
    const pinned = `STATE_DIR="${fixed}"\nLOG_DIR="${fixed}/logs"\nINSTALL_DIR='${target}/shared state-tools'\n`;
    assert.equal(fs.readFileSync(config, 'utf8'), pinned);

    // Moving the same state root explicitly must still rebase it and its descendants.
    const moved = path.join(tmp, 'relocated');
    run(target, 'import', moved);
    run(target, 'verify', moved);
    const expected = `STATE_DIR='${moved}'\nLOG_DIR='${moved}/logs'\nINSTALL_DIR='${target}/shared state-tools'\n`;
    assert.equal(fs.readFileSync(config, 'utf8'), expected);
    run(target, 'verify', fixed, 1);
    assert.equal(fs.readFileSync(path.join(source, 'config.sh'), 'utf8'), original);
    const xdg = path.dirname(selected);
    for (const [id, state, literal] of [
        ['checkout', source, source],
        ['xdg', xdg, xdg],
        ['dot', fixed, source + '/./shared state'],
        ['separators', fixed, source + '//./shared state'],
    ]) {
        archive = path.join(tmp, id + '.crm');
        const configText = (statePath, install, user) =>
            `STATE_DIR='${statePath}'\nLOG_DIR='${statePath}/logs'\n` +
            `INSTALL_DIR='${install}/bin'\nCLAUDE_CONFIG_DIR='${user}/profiles'\n`;
        fs.writeFileSync(path.join(source, 'config.sh'), configText(literal, source, xdg));
        run(source, 'export', state);
        for (const destination of [state, moved]) {
            run(target, 'import', destination);
            run(target, 'verify', destination);
            const statePath = destination === state ? literal : moved;
            assert.equal(fs.readFileSync(config, 'utf8'), configText(statePath, target, path.dirname(selection)), id);
            assert.equal(fs.readFileSync(selection, 'utf8'), 'demo\n');
        }
    }

    // Without an explicit override, retain the old behavior of exact aliases.
    const {remapPaths} = require(path.join(process.env.ROOT_DIR, 'lib/migration-archive.js'));
    const dirs = {root: '/old', home: '/home/demo', state: '/old', userState: '/state/demo'};
    assert.equal(remapPaths("STATE_DIR='/old'\n", dirs, {...dirs, state: '/new'}), "STATE_DIR='/new'\n");
    const ambiguous = "STATE_DIR='//old/state'\nLOG_DIR='/old/path/../logs'\n";
    assert.equal(remapPaths(ambiguous, dirs, {...dirs, root: '/new'}, true),
        "STATE_DIR='//old/state'\nLOG_DIR='/new/path/../logs'\n");
    // A more specific checkout still owns its own logs, even in a fixed state tree.
    const parent = {...dirs, root: '/old/revA'};
    const logs = "STATE_DIR='/old'\nLOG_DIR='/old/./revA/logs'\n";
    assert.equal(remapPaths(logs, parent, {...parent, root: '/old/revB'}, true),
        "STATE_DIR='/old'\nLOG_DIR='/old/revB/logs'\n");
    const moving = {...parent, root: '/old/revB', state: '/'};
    assert.equal(remapPaths("LOG_DIR='/old//logs'\n", parent, moving, true), "LOG_DIR='/logs'\n");
    console.log('ok: pinned and relocated migration state, conflict recovery and verification');
} finally {
    fs.rmSync(tmp, {recursive: true, force: true});
}
JS
