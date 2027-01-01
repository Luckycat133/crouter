'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const {snapshot,parsePortableCredentials,stageFile,sameFile} = require('./credential-registry.js');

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

    function base(input) {
        if (!path.isAbsolute(input)) fail('storage directories must be absolute');
        let p = input, rest = [];
        while (!fs.existsSync(p)) { rest.unshift(path.basename(p)); p = path.dirname(p); }
        return path.join(fs.realpathSync(p), ...rest);
    }

    // Check every existing component, without following internal storage
    // links. Only explicitly selected root/home/state directories are
    // canonicalized by base(); data paths beneath them are not.
    function safe(file, directory = false) {
        if (!path.isAbsolute(file) || path.resolve(file) !== file) fail('invalid migration storage path');
        let p = path.parse(file).root;
        for (const part of file.slice(p.length).split(path.sep).filter(Boolean)) {
            p = path.join(p, part);
            try {
                const st = fs.lstatSync(p, {bigint: true});
                if (p !== file || directory) {
                    if (!st.isDirectory()) fail('linked/non-directory storage path');
                } else if (!st.isFile() || st.nlink !== 1n || st.size > BigInt(max)) fail('expected a bounded regular file (no links)');
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        return file;
    }

    function inspect(file) {
        return snapshot(safe(file), max);
    }

    function regular(file, optional = false) {
        const data = inspect(file).bytes;
        if (data === null && !optional) fail('expected a bounded regular file (no links)');
        return data;
    }

    function directorySnapshot(dir, filter) {
        safe(dir, true);
        try {
            const before = fs.lstatSync(dir, {bigint: true});
            if (!before.isDirectory()) fail('linked/non-directory storage path');
            const names = fs.readdirSync(dir).filter(filter).sort();
            const after = fs.lstatSync(dir, {bigint: true});
            if (!sameFile(before, after) || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) fail('migration directory changed during read');
            return {stat: before, names};
        } catch (error) { if (error.code !== 'ENOENT') throw error; return {stat: null, names: []}; }
    }

    function ensureDirectory(dir) {
        safe(dir, true);
        let p = path.parse(dir).root;
        for (const part of dir.slice(p.length).split(path.sep).filter(Boolean)) {
            p = path.join(p, part);
            const previous = process.umask(0o077);
            try { fs.mkdirSync(p, {mode: 0o700}); }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
            finally { process.umask(previous); }
            if (!fs.lstatSync(p).isDirectory()) fail('linked/non-directory storage path');
        }
    }

    function stage(file, bytes, mode = 0o600) {
        if (!Buffer.isBuffer(bytes) || bytes.length > max) fail('migration file exceeds size limit');
        safe(file);
        ensureDirectory(path.dirname(file));
        safe(file);
        const staged = stageFile(file, bytes, mode);
        try {
            const actual = inspect(staged.temp);
            if (!sameFile(staged.stat, actual.stat) || actual.mode !== mode || !actual.bytes.equals(bytes)) fail('migration staged file readback failed');
            return staged;
        } catch (error) { discardStage(staged); throw error; }
    }

    // Do not unlink a temp name if another process replaced it. The staged
    // inode may temporarily have two links during exclusive publication.
    function discardStage(staged) {
        try {
            safe(path.dirname(staged.temp), true);
            if (sameFile(staged.stat, fs.lstatSync(staged.temp, {bigint: true}))) fs.unlinkSync(staged.temp);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }

    // Archives and rollback backups are exclusive publications: a failed
    // backup must never authorize mutation. The staged fd is fsynced by the
    // shared storage helper; pathname, identity, bytes and exact mode are
    // verified after removing its temporary hardlink.
    function atomic(file, bytes, exclusive = false) {
        if (!exclusive) fail('migration publication requires an exclusive destination');
        const old = inspect(file);
        if (old.bytes !== null) fail('migration destination already exists');
        const staged = stage(file, bytes);
        let linked = false;
        try {
            fs.linkSync(staged.temp, file);
            linked = true;
            discardStage(staged);
            const actual = inspect(file);
            if (!sameFile(staged.stat, actual.stat) || actual.mode !== 0o600 || !actual.bytes.equals(bytes)) fail('migration package publication readback failed');
            return actual;
        } catch (error) {
            // A link may report an error after completing. Only remove the
            // link to our staged inode, never a foreign destination.
            try {
                safe(path.dirname(file), true);
                const current = fs.lstatSync(file, {bigint: true});
                if (sameFile(staged.stat, current) && (!linked || current.nlink > 1n)) fs.unlinkSync(file);
            } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') throw cleanupError; }
            throw error;
        } finally { discardStage(staged); }
    }

    async function ttyLine(prompt, hidden = false) {
        const fd = fs.openSync('/dev/tty', 'r+');
        // Let the shell own terminal state and signals; a Node read stream leaves a
        // pending TTY worker read when closed between the two password prompts.
        const script = `
set +x
_old=$(stty -g) || exit 1
trap 'trap "" INT TERM HUP; stty "$_old" 2>/dev/null' 0
trap 'exit 130' INT TERM HUP
if [ "$2" = hidden ]; then stty -echo || exit 1; fi
printf '%s' "$1" >&2
IFS= read -r _value || exit 1
if [ "$2" = hidden ]; then printf '\n' >&2; fi
printf '%s' "$_value"
`;
        const child = cp.spawn('/bin/sh', ['-c', script, 'migration-prompt', prompt, hidden ? 'hidden' : 'visible'], {stdio: [fd, 'pipe', fd]});
        const chunks = []; let length = 0;
        // An interrupted confirmation has not authorized mutation. Keep the
        // parent alive until its owned prompt restores the terminal and the
        // caller can release its transaction locks. Repeated signals must
        // not short-circuit that cleanup.
        let interrupted = false;
        const interrupt = () => {
            if (interrupted) return;
            interrupted = true;
            child.kill('SIGTERM');
        };
        for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, interrupt);
        try {
            return await new Promise((resolve, reject) => {
                child.stdout.on('data', (chunk) => { chunks.push(chunk); length += chunk.length; if (length > 4096) child.kill('SIGTERM'); });
                child.once('error', reject);
                child.once('close', (code, signal) => {
                    // SIGTERM is sent intentionally on >4096 byte overflow or interrupt.
                    if (code === 0 && length <= 4096 && !interrupted) resolve(Buffer.concat(chunks).toString('utf8'));
                    else if (length > 4096) reject(new Error('input exceeds maximum length'));
                    else if (signal || interrupted) reject(new Error('input cancelled or interrupted'));
                    else reject(new Error('input cancelled or terminal input unavailable'));
                });
            });
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(signal, interrupt);
            fs.closeSync(fd);
        }
    }

    function portableKeys() {
        return parsePortableCredentials(snapshot(safe(stateFiles().credentials),max).bytes);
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

    function nativeKeyStatus(service) {
        const r = runSecurity('find-generic-password', service);
        if (r.status === 0) return true;
        if ([44, 45].includes(r.status) || r.error?.code === 'ENOENT') return false;
        fail('Keychain access failed; unlock it and retry');
    }

    function nativeKeyPresent(service) {
        return nativeKeyStatus(service);
    }

    function writeKey(service, value) {
        if (!servicePattern.test(service)) fail('invalid Keychain service declaration');
        const resolvedRoot = fs.realpathSync(root);
        const keyMgmt = path.join(resolvedRoot, 'lib', 'keychain-io.sh');
        if (!fs.existsSync(keyMgmt)) fail('cannot read Keychain helper');
        const script = 'ROOT_DIR="$1" LIB_DIR="$1/lib"; . "$1/lib/keychain-io.sh"; IFS= read -r _migration_secret; _keychain_put_native "$2" "$_migration_secret"';
        const childEnv = {
            PATH: process.env.PATH || '/usr/bin:/bin',
            HOME: process.env.HOME || os.homedir(),
            USER: keychainAccount(),
            ROOT_DIR: resolvedRoot,
            LIB_DIR: path.join(resolvedRoot, 'lib'),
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
        inspect,
        base,
        safe,
        directorySnapshot,
        stage,
        discardStage,
        atomic,
        ttyLine,
        portableKeys,
        readKey,
        nativeKeyPresent,
        nativeKeyStatus,
        writeKey,
        deleteKey,
        hasSecurity,
    };
}

module.exports = {createMigrationStore};
