'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

function createMigrationStore({root, max, servicePattern, fail, own}) {
    function stateFiles(rootDir = root) {
        const privateDir = path.join(rootDir, '.state');
        return {
            privateDir,
            credentials: path.join(privateDir, 'migration-credentials.json'),
            environmentJson: path.join(privateDir, 'migration-environment.json'),
            environmentShell: path.join(privateDir, 'migration-env.sh'),
            backupsDir: path.join(privateDir, 'migration-backups'),
        };
    }

    function keychainAccount() {
        return process.env.USER || process.env.LOGNAME || os.userInfo().username || '';
    }

    function runSecurity(action, service, extraArgs = [], options = {stdio: 'ignore'}) {
        return cp.spawnSync('security', [action, '-a', keychainAccount(), '-s', service, ...extraArgs], options);
    }

    function regular(file, optional = false) {
        let st;
        try { st = fs.lstatSync(file); } catch (e) { if (optional && e.code === 'ENOENT') return null; throw e; }
        if (!st.isFile() || st.nlink !== 1 || st.size > max) fail('expected a bounded regular file (no links)');
        return fs.readFileSync(file);
    }

    function base(input) {
        if (!path.isAbsolute(input)) fail('storage directories must be absolute');
        let p = input, rest = [];
        while (!fs.existsSync(p)) { rest.unshift(path.basename(p)); p = path.dirname(p); }
        return path.join(fs.realpathSync(p), ...rest);
    }

    function safe(file) {
        let p = path.parse(file).root;
        for (const part of file.slice(p.length).split(path.sep).filter(Boolean)) {
            p = path.join(p, part);
            try {
                const st = fs.lstatSync(p);
                if (st.isSymbolicLink() || (!st.isDirectory() && p !== file)) fail('linked/non-directory storage path');
            } catch (e) { if (e.code !== 'ENOENT') throw e; }
        }
        if (fs.existsSync(file)) regular(file);
        return file;
    }

    function atomic(file, bytes, exclusive = false, install = null) {
        safe(file);
        fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
        const tmp = path.join(path.dirname(file), '.migration-' + crypto.randomBytes(12).toString('hex'));
        try {
            fs.writeFileSync(tmp, bytes, {mode: 0o600, flag: 'wx'});
            if (exclusive) { fs.linkSync(tmp, file); fs.unlinkSync(tmp); }
            else if (install) install(tmp, file);
            else fs.renameSync(tmp, file);
        } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
    }

    function installTracked(file, bytes, expectedData, installedFiles, onUncertain) {
        atomic(file, bytes, false, (tmp, dest) => {
            const staged = fs.lstatSync(tmp, {bigint: true});
            try { fs.renameSync(tmp, dest); }
            catch (error) {
                const sameFile = (p, expected) => {
                    try {
                        const actual = fs.lstatSync(p, {bigint: true});
                        return staged.ino > 0n && staged.dev === actual.dev && staged.ino === actual.ino &&
                            (expected === undefined || regular(p).equals(expected));
                    } catch (_) { return false; }
                };
                if (!sameFile(tmp)) {
                    if (sameFile(dest, expectedData)) installedFiles.push(dest);
                    else if (onUncertain) onUncertain();
                }
                throw error;
            }
            installedFiles.push(dest);
        });
    }

    async function ttyLine(prompt, hidden = false) {
        const fd = fs.openSync('/dev/tty', 'r+');
        // Let the shell own terminal state and signals; a Node read stream leaves a
        // pending TTY worker read when closed between the two password prompts.
        const script = `
set +x
_old=$(stty -g) || exit 1
trap 'stty "$_old" 2>/dev/null' 0
trap 'exit 130' INT TERM HUP
if [ "$2" = hidden ]; then stty -echo || exit 1; fi
printf '%s' "$1" >&2
IFS= read -r _value || exit 1
if [ "$2" = hidden ]; then printf '\n' >&2; fi
printf '%s' "$_value"
`;
        const child = cp.spawn('/bin/sh', ['-c', script, 'migration-prompt', prompt, hidden ? 'hidden' : 'visible'], {stdio: [fd, 'pipe', fd]});
        const chunks = []; let length = 0;
        const interrupt = () => child.kill('SIGTERM');
        process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
        try {
            return await new Promise((resolve, reject) => {
                child.stdout.on('data', (chunk) => { chunks.push(chunk); length += chunk.length; if (length > 4096) child.kill('SIGTERM'); });
                child.once('error', reject);
                child.once('close', (code, signal) => {
                    // SIGTERM is sent intentionally on >4096 byte overflow or interrupt.
                    if (code === 0 && length <= 4096) resolve(Buffer.concat(chunks).toString('utf8'));
                    else if (length > 4096) reject(new Error('input exceeds maximum length'));
                    else if (signal) reject(new Error('input cancelled or interrupted'));
                    else reject(new Error('input cancelled or terminal input unavailable'));
                });
            });
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
            fs.closeSync(fd);
        }
    }

    function portableKeys() {
        const b = regular(safe(stateFiles().credentials), true);
        if (!b) return Object.create(null);
        const obj = JSON.parse(b);
        if (!obj || Array.isArray(obj) || typeof obj !== 'object' || Object.entries(obj).some(([k, v]) => !servicePattern.test(k) || typeof v !== 'string')) fail('invalid portable credential store');
        return Object.assign(Object.create(null), obj);
    }

    function readKey(service, nativeOnly = false) {
        const portable = nativeOnly ? null : portableKeys()[service];
        if (portable) return portable;
        const r = runSecurity('find-generic-password', service, ['-w'], {encoding: 'utf8', maxBuffer: max, stdio: ['ignore', 'pipe', 'ignore']});
        if (r.status === 0) return r.stdout.replace(/\r?\n$/, '');
        if (r.error && r.error.code !== 'ENOENT') fail('cannot read crouter Keychain item');
        if (!r.error && ![44, 45].includes(r.status)) fail('Keychain access failed; unlock it and retry');
        return null;
    }

    function nativeKeyPresent(service) {
        return runSecurity('find-generic-password', service).status === 0;
    }

    function writeKey(service, value) {
        if (!servicePattern.test(service)) fail('invalid Keychain service declaration');
        const resolvedRoot = fs.realpathSync(root);
        const keyMgmt = path.join(resolvedRoot, 'lib', 'key-mgmt.sh');
        if (!fs.existsSync(keyMgmt)) fail('cannot read Keychain helper');
        const script = 'ROOT_DIR="$1" LIB_DIR="$1/lib"; . "$1/lib/key-mgmt.sh"; IFS= read -r _migration_secret; _keychain_put "$2" "$_migration_secret"';
        const childEnv = {
            PATH: process.env.PATH || '/usr/bin:/bin',
            HOME: process.env.HOME || os.homedir(),
            USER: keychainAccount(),
            ROOT_DIR: resolvedRoot,
            LIB_DIR: path.join(resolvedRoot, 'lib'),
            CROUTER_MIGRATING: '1',
        };
        for (const k of ['FAKE_KEYS', 'ARGV_LOG', 'FAIL_ONCE', 'DROP_SERVICE', 'FAIL_SERVICE', 'WRONG_SERVICE', 'METADATA_FAIL_SERVICE']) {
            if (process.env[k] !== undefined) childEnv[k] = process.env[k];
        }
        const r = cp.spawnSync('sh', ['-c', script, 'migration', resolvedRoot, service], {
            input: value + '\n',
            env: childEnv,
            stdio: ['pipe', 'ignore', 'ignore'],
        });
        if (r.status !== 0) fail('Keychain write failed');
    }

    function hasSecurity() {
        return cp.spawnSync('sh', ['-c', 'command -v security >/dev/null 2>&1 && command -v expect >/dev/null 2>&1']).status === 0;
    }

    function deleteKey(service) {
        const r = runSecurity('delete-generic-password', service);
        if (![0, 44].includes(r.status)) fail('delete failed');
    }

    return {
        stateFiles,
        keychainAccount,
        runSecurity,
        regular,
        base,
        safe,
        atomic,
        installTracked,
        ttyLine,
        portableKeys,
        readKey,
        nativeKeyPresent,
        writeKey,
        deleteKey,
        hasSecurity,
    };
}

module.exports = {createMigrationStore};
