#!/usr/bin/env node
'use strict';
// Device migration is data-only: never source config/provider files or run hooks.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
    ENV,
    MAX,
    SERVICE,
    assignments,
    environmentShell,
    expand,
    fail,
    isUserStateFile,
    normalizedUserState,
    open,
    own,
    NAME,
    parseRegistryTsv,
    remapPaths,
    seal,
    validate,
} = require('./migration-archive.js');

const rawRoot = process.argv[2];
if (!rawRoot || !path.isAbsolute(rawRoot)) fail('storage directories must be absolute');
const root = fs.realpathSync(rawRoot);

const { createMigrationStore } = require('./migration-store');
const {withCredentialLock} = require('./credential-lock.js');
const {stateDirectory,assertReadable,pathsFor,selectionSnapshot,limitsOf,withStateLock}=require('./state-store.js');
const {userStateKind,modelRecord,targetText}=require('./state-schema.js');
const {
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
} = createMigrationStore({root, max: MAX, servicePattern: SERVICE, fail, own});
function userStateRevision(dir){
    assertReadable(dir);
    if(!fs.existsSync(dir))return '';
    const names=fs.readdirSync(dir).sort();
    if(names.some(name=>/^\.selection-.+\.lock$/.test(name)))fail('model state is locked; retry migration');
    return JSON.stringify(names.filter(isUserStateFile).map(name=>{
        const stat=fs.lstatSync(path.join(dir,name),{bigint:true});return [name,String(stat.dev),String(stat.ino),String(stat.size),String(stat.mtimeNs),String(stat.ctimeNs)];
    }));
}
function collectUserState(dir,payload){
    const before=userStateRevision(dir);
    if(!fs.existsSync(dir))return;
    const names=fs.readdirSync(dir).filter(isUserStateFile).sort(),providers=new Set(names.map(name=>userStateKind(name).provider).filter(Boolean));
    const add=(name,bytes)=>{if(bytes!==null)payload.files.push({area:'user',name,data:bytes.toString('base64')});};
    const target=regular(safe(path.join(dir,'selection')),true);if(target!==null){targetText(target);add('selection',target);}
    for(const provider of providers){
        const paths=pathsFor(dir,provider),saved=selectionSnapshot(paths);
        if(!saved.model)continue; // a context without a model has no identity
        const caps=limitsOf(saved,saved.model),updated=saved.identity?.updated_at;
        const record=modelRecord(provider,saved.model,caps.context??null,caps.output??null,Number.isSafeInteger(updated)&&updated>=0?updated:0);
        // Export a coherent snapshot, even when compatibility mirrors were
        // edited independently by an older client. Never move an unbound cap.
        add(`last-model-${provider}`,Buffer.from(saved.model+'\n'));
        if(record.context_length!==null&&record.context_length!==undefined)add(`${provider}-context`,Buffer.from(String(record.context_length)));
        add(`selection-${provider}.json`,Buffer.from(JSON.stringify(record,null,2)+'\n'));
    }
    if(userStateRevision(dir)!==before)fail('model state changed during export; retry');
}
function collect(stateOverride) {
    const home = fs.realpathSync(process.env.HOME);
    const paths = stateFiles();
    const payload = {format: 1, source: {root, home}, files: [], keys: [], env: [], notes: []};
    const config = regular(safe(path.join(root, 'config.sh')), true);
    const configText = config ? config.toString('utf8') : '';
    const configVars = assignments(configText);
    const vars = {...process.env, HOME: home, ROOT_DIR: root};
    for (const [k, v] of Object.entries(configVars)) {
        const resolved = expand(v, vars);
        if (resolved !== null) vars[k] = resolved;
    }
    const state = stateOverride || expand(configVars.STATE_DIR, vars) || process.env.STATE_DIR || paths.privateDir;
    if (/^\s*(?:export\s+)?STATE_DIR=/m.test(configText) && !stateOverride && expand(configVars.STATE_DIR, vars) === null) fail('dynamic STATE_DIR: pass --state-dir /absolute/path');
    const stateDir = base(state), userDir = base(stateDirectory());
    payload.source.state = stateDir;
    payload.source.userState = userDir;
    const add = (area, name, file) => {
        const b = regular(safe(file), true);
        if (b) payload.files.push({area, name, data: b.toString('base64')});
        return b;
    };
    if (config) payload.files.push({area: 'root', name: 'config.sh', data: config.toString('base64')});
    const refs = new Set(), requiredRefs = new Set(), envs = new Set(), providerAuth = Object.create(null);
    const importedEnv = regular(safe(paths.environmentJson), true);
    if (importedEnv) {
        for (const [k, v] of Object.entries(JSON.parse(importedEnv))) if (ENV.test(k) && typeof v === 'string' && !own(vars, k)) vars[k] = v;
    }
    for (const filename of fs.readdirSync(path.join(root, 'providers')).filter((x) => x.endsWith('.sh')).sort()) {
        const name = filename.slice(0, -3);
        if (!NAME.test(name)) fail('invalid provider filename');
        const b = add('provider', filename, path.join(root, 'providers', filename));
        const providerText = b.toString('utf8');
        const referencedAuth = [];
        const declared = assignments(providerText);
        for (const match of providerText.replace(/^[ \t]*#.*$/gm, '').matchAll(/\$\{?([A-Z][A-Z0-9_]*)/g)) {
            if (!['HOME', 'ROOT_DIR', 'STATE_DIR', 'LOG_DIR', 'NODE_BIN', 'CLAUDE_BIN', 'PATH', 'USER', 'TMPDIR', 'XDG_STATE_HOME'].includes(match[1]) && !own(declared, match[1])) {
                envs.add(match[1]);
                if (/(?:KEY|TOKEN|SECRET|CREDENTIAL)/.test(match[1])) referencedAuth.push(match[1]);
            }
        }
        const get = (k) => expand(declared[k], vars) || '';
        providerAuth[name] = {mode: get('AUTH_MODE'), refs: [], env: referencedAuth};
        const addRef = (ref) => { refs.add(ref); providerAuth[name].refs.push(ref); };
        const addEnv = (key) => { envs.add(key); providerAuth[name].env.push(key); };
        for (const field of ['PLAN_KEYS', 'API_KEYS', 'AUTH_KEYS', 'PLUS_KEYS', 'AUTH_KEYCHAIN_FALLBACK', 'API_KEY_REF']) {
            for (const ref of get(field).split(/\s+/).filter(Boolean)) { if (!SERVICE.test(ref)) fail('invalid registered Keychain service'); addRef(ref); }
        }
        if (get('AUTH_MODE') === 'keychain') addRef(get('AUTH_REFERENCE'));
        if (get('AUTH_MODE') === 'env' && get('AUTH_REFERENCE')) addEnv(get('AUTH_REFERENCE'));
        for (const field of ['PLAN_KEY_ENV', 'API_KEY_ENV', 'DEFAULT_TOKEN_ENV', 'DEFAULT_TOKEN_ENV_FALLBACK']) if (get(field)) addEnv(get(field));
        for (const field of get('PASSTHROUGH_ENV').split(/\s+/).filter(Boolean)) if (ENV.test(field)) envs.add(field);
        if (get('AUTH_MODE') === 'command') payload.notes.push('provider ' + name + ': authentication command output is not executed or captured');
        for (const field of ['AUTH_MODE', 'AUTH_REFERENCE', 'PLAN_KEYS', 'API_KEYS', 'AUTH_KEYS', 'PLUS_KEYS', 'API_KEY_REF']) {
            if (new RegExp('^\\s*(?:export\\s+)?' + field + '=', 'm').test(providerText) && expand(declared[field], vars) === null) payload.notes.push('provider ' + name + ': dynamic ' + field + ' requires review');
        }
        const registry = add('registry', name + '.tsv', path.join(stateDir, 'keypools', name + '.tsv'));
        if (registry) {
            for (const entry of parseRegistryTsv(registry.toString('utf8'), 'invalid key registry')) {
                addRef(entry.service);
                requiredRefs.add(entry.service);
            }
        }
    }
    collectUserState(userDir,payload);
    for (const service of refs) {
        if (!SERVICE.test(service)) fail('invalid Keychain service declaration');
        const value = readKey(service);
        if (value !== null) payload.keys.push({service, value});
        else if (requiredRefs.has(service)) fail('Keychain item registered in a keypool is missing; repair it before export');
    }
    for (const name of envs) {
        if (!ENV.test(name)) fail('invalid credential environment name');
        if (own(vars, name) && vars[name]) payload.env.push({name, value: vars[name]});
    }
    const selectedFile = payload.files.find((f) => f.area === 'user' && f.name === 'selection');
    const selected = selectedFile ? Buffer.from(selectedFile.data, 'base64').toString().trim() : '';
    const auth = providerAuth[selected];
    if (auth && !['none', 'static', 'native', 'command'].includes(auth.mode) && !auth.refs.some((ref) => payload.keys.some((k) => k.service === ref)) && !auth.env.some((key) => own(vars, key) && vars[key])) fail('selected provider has no available credential; repair it before export');
    payload.notes.push('Current shell environment takes precedence over imported environment values.');
    payload.notes.push('Native CLI logins, browser/OAuth sessions, external AWS/Google/Azure SDK credential files, and command/password-manager outputs need their own login or transfer.');
    payload.notes.push('Configuration and provider source is preserved byte-for-byte, including execution hooks and permission switches. Import never executes it; review it before the first launch.');
    return payload;
}
function targetFiles(p, stateOverride) {
    validate(p);
    const home = fs.realpathSync(process.env.HOME);
    const state = base(stateOverride || process.env.STATE_DIR || stateFiles().privateDir);
    const user = base(stateDirectory());
    const dest = {root, provider: path.join(root, 'providers'), registry: path.join(state, 'keypools'), user};
    const writes = p.files.filter(f=>f.area!=='user').map(f=>({area:f.area,file:safe(path.join(dest[f.area],f.name)),data:Buffer.from(f.data,'base64')}));
    for(const [name,data] of normalizedUserState(p.files))writes.push({area:'user',file:safe(path.join(user,name)),data});
    const mapped = [];
    for (const w of writes) if (['root','provider'].includes(w.area)&&w.file.endsWith('.sh')) {
        const original = w.data.toString('utf8');
        const text = remapPaths(original, p.source, {root, home, state, userState: user}, Boolean(stateOverride));
        if (text !== original) {
            if (!Buffer.from(original, 'utf8').equals(w.data)) fail('cannot rebase non-UTF-8 source without changing unrelated bytes');
            mapped.push(path.basename(w.file));
            w.data = Buffer.from(text);
        }
    }
    return {writes, mapped};
}
async function importPackage(p, password, yes, stateOverride, portable) {
    const {writes, mapped} = targetFiles(p, stateOverride);
    const paths = stateFiles();
    const keychain = !portable && hasSecurity();
    const nativeKeys = keychain ? p.keys.filter((k) => !/[\r\n]/.test(k.value)) : [];
    const fallbackKeys = p.keys.filter((k) => !nativeKeys.includes(k));
    const envObject = Object.fromEntries(p.env.map((x) => [x.name, x.value]));
    if (p.env.length) {
        writes.push({file: safe(paths.environmentShell), data: Buffer.from(environmentShell(p))});
        writes.push({file: safe(paths.environmentJson), data: Buffer.from(JSON.stringify(envObject))});
    }
    const existingPortable = portableKeys();
    if (fallbackKeys.length || nativeKeys.some((k) => Object.hasOwn(existingPortable, k.service))) {
        for (const k of nativeKeys) delete existingPortable[k.service];
        for (const k of fallbackKeys) existingPortable[k.service] = k.value;
        writes.push({file: safe(paths.credentials), data: Buffer.from(JSON.stringify(existingPortable))});
    }
    const duplicates = new Set();
    for (const w of writes) { if (duplicates.has(w.file)) fail('duplicate destination'); duplicates.add(w.file); }
    const beforeMap = new Map(writes.map((w) => [w.file, {file: w.file, data: regular(w.file, true), mode: fs.existsSync(w.file) ? fs.statSync(w.file).mode & 0o777 : null}]));
    const before = writes.map((w) => beforeMap.get(w.file));
    const previousKeys = nativeKeys.map((k) => ({service: k.service, value: readKey(k.service, true)}));
    if (previousKeys.some(k => k.value !== null && (/[\r\n\x00]/.test(k.value) || k.value.length > 65536))) fail('Keychain value cannot be safely restored through its native line prompt');
    const previousKeyMap = new Map(previousKeys.map((k) => [k.service, k.value]));
    const fileConflicts = writes.filter((w) => { const prev = beforeMap.get(w.file); return prev && prev.data && (w.data===null||!prev.data.equals(w.data)); }).length;
    const keyConflicts = nativeKeys.filter((k) => { const prev = previousKeyMap.get(k.service); return prev !== null && prev !== undefined && prev !== k.value; }).length;
    const conflicts = fileConflicts + keyConflicts;
    console.log('Import: ' + p.files.length + ' files, ' + p.keys.length + ' keys (' + (keychain ? 'Keychain' : 'private mode-600 fallback') + '), ' + p.env.length + ' environment values.');
    if (portable) console.log('Portable mode: Keychain is neither read nor written.');
    if (p.files.some((f) => /(?:BYPASS_PERMISSIONS\s*=\s*["']?1|dangerously-skip-permissions)/.test(Buffer.from(f.data, 'base64').toString()))) console.log('REVIEW: source configuration enables permission bypass; it is preserved, not executed.');
    console.log('REVIEW: config/provider shell source will execute only on a later normal launch. Check local binaries, external paths, endpoints and services before launching.');
    if (keychain && fallbackKeys.length) console.log('Note: multiline keys use the private fallback, because security(1) uses line prompts.');
    console.log('Paths rebased to this checkout/home/state: ' + new Set(mapped).size + ' files.');
    for (const n of p.notes) console.log('Note: ' + n);
    if (conflicts && !yes && (await ttyLine('Replace ' + conflicts + ' conflicting files/keys (encrypted backup first)? [y/N] ')).toLowerCase() !== 'y') fail('import cancelled; nothing changed');
    const backup = path.join(paths.backupsDir, new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(4).toString('hex') + '.crm');
    const rollback = {format: 'crouter-rollback-1', files: before.map((x) => ({file: x.file, mode: x.mode, data: x.data === null ? null : x.data.toString('base64')})), keys: previousKeys};
    atomic(backup, seal(rollback, password), true);
    let uncertainFile = false;
    const installedFiles = [];
    const writtenServices = [];
    try {
        for (const k of nativeKeys) {
            // Track the attempted write before calling an external writer;
            // failure does not prove the native Keychain stayed unchanged.
            writtenServices.push(k.service);
            writeKey(k.service, k.value);
            if (readKey(k.service, true) !== k.value || !nativeKeyPresent(k.service)) {
                fail('Keychain readback failed for service ' + k.service);
            }
        }
        for (const w of writes) {
            if(w.data!==null)installTracked(w.file,w.data,w.data,installedFiles,()=>{uncertainFile=true;});
            else{
                const original=beforeMap.get(w.file),actual=regular(w.file,true);
                if(original.data===null){if(actual!==null)fail('model state changed during import');continue;}
                if(actual===null||!actual.equals(original.data))fail('model state changed during import');
                try{fs.unlinkSync(w.file);installedFiles.push(w.file);}
                catch(error){try{const resulting=regular(w.file,true);if(resulting===null)installedFiles.push(w.file);else if(!resulting.equals(original.data))uncertainFile=true;}catch(_){uncertainFile=true;}throw error;}
            }
        }
    } catch (_) {
        const errors = uncertainFile ? ['file'] : [];
        for (const filePath of [...installedFiles].reverse()) try {
            const original = beforeMap.get(filePath);
            if (!original || original.data === null) { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); }
            else { atomic(filePath, original.data); fs.chmodSync(filePath, original.mode); }
            const restored = regular(filePath, true);
            if (original.data === null ? restored !== null : (!restored || !restored.equals(original.data) || (fs.statSync(filePath).mode & 0o777) !== original.mode)) fail('file rollback readback failed');
        } catch (__) { errors.push('file'); }
        for (const service of [...writtenServices].reverse()) try {
            const original = previousKeyMap.get(service);
            if (readKey(service, true) !== original) {
                if (original === null) deleteKey(service);
                else writeKey(service, original);
            }
            if (readKey(service, true) !== original || (original !== null && !nativeKeyPresent(service))) fail('Keychain rollback readback failed');
        } catch (__) { errors.push('Keychain'); }
        const failure = new Error('import failed; ' + (errors.length ? 'rollback needs attention: ' + errors.join(', ') : 'original files/keys restored') + '. Encrypted backup: ' + backup);
        if (errors.length) {failure.preserveCredentialLock=true;failure.preserveStateLock=true;}
        throw failure;
    }
    console.log('Imported. Encrypted backup: ' + backup);
    console.log('No provider, hook, proxy, model, or login was started. Run crouter doctor <provider> after reviewing configuration.');
}
function verifyPackage(p, stateOverride, portable) {
    const {writes} = targetFiles(p, stateOverride);
    const paths = stateFiles();
    const fileLabelByPath = new Map(p.files.map((f) => [safe(path.join(({root, provider: path.join(root, 'providers'), registry: path.join(base(stateOverride || process.env.STATE_DIR || paths.privateDir), 'keypools'), user: base(stateDirectory())})[f.area], f.name)), f.area + '/' + f.name]));
    let failed = 0;
    for (let i = 0; i < writes.length; i++) {
        const actual = regular(writes[i].file, true);
        if (writes[i].data===null?actual!==null:(!actual||!actual.equals(writes[i].data))) {
            const label = fileLabelByPath.get(writes[i].file) || path.basename(writes[i].file);
            console.log('MISSING/MISMATCH file: ' + label);
            failed++;
        }
    }
    const stored = portableKeys();
    for (const k of p.keys) {
        const value = portable ? stored[k.service] : readKey(k.service);
        if (value !== k.value || (!portable && !stored[k.service] && !nativeKeyPresent(k.service))) {
            const providers = p.files.filter((f) => f.area === 'provider' && Buffer.from(f.data, 'base64').toString().includes(k.service)).map((f) => f.name.slice(0, -3));
            for (const f of p.files.filter((f) => f.area === 'registry')) {
                if (parseRegistryTsv(Buffer.from(f.data, 'base64').toString()).some((entry) => entry.service === k.service)) {
                    providers.push(f.name.slice(0, -4));
                }
            }
            console.log('MISSING/MISMATCH credential: ' + k.service + (providers.length ? ' (providers: ' + [...new Set(providers)].join(', ') + ')' : ''));
            failed++;
        }
    }
    const bytes = regular(safe(paths.environmentJson), true);
    const env = bytes ? JSON.parse(bytes) : {};
    for (const item of p.env) if (!own(env, item.name) || env[item.name] !== item.value) {
        console.log('MISSING/MISMATCH environment: ' + item.name); failed++;
    }
    if (p.env.length) {
        const shell = regular(safe(paths.environmentShell), true);
        if (!shell || !shell.equals(Buffer.from(environmentShell(p)))) {
            console.log('MISSING/MISMATCH environment loader: migration-env.sh'); failed++;
        }
    }
    console.log('Verified ' + p.files.length + ' files, ' + p.keys.length + ' credentials, ' + p.env.length + ' environment values: ' + (failed ? failed + ' failures.' : 'all match.'));
    console.log('Offline comparison only; no provider requests or imported source execution.');
    if (failed) process.exitCode = 1;
}
async function main() {
    const [command, ...args] = process.argv.slice(3);
    if (command === '_get' || command === '_has' || command === '_forget') {
        if (args.length !== 1 || !SERVICE.test(args[0])) fail('invalid service');
        if (command === '_forget') {
            await withCredentialLock(root, () => {
                const entries = portableKeys();
                delete entries[args[0]];
                atomic(stateFiles().credentials, Buffer.from(JSON.stringify(entries)));
            });
            return;
        }
        const value = portableKeys()[args[0]];
        if (!value) process.exitCode = 44; else if (command === '_get') process.stdout.write(value);
        return;
    }
    if (!command || ['-h', '--help'].includes(command) || args.includes('--help') || args.includes('-h')) {
        console.log('usage: crouter migrate export <file> [--password-stdin] [--state-dir <path>]');
        console.log('       crouter migrate import <file> [--password-stdin] [--yes] [--portable] [--state-dir <path>]');
        console.log('       crouter migrate verify <file> [--password-stdin] [--portable] [--state-dir <path>]');
        console.log('Passphrase is requested without echo. --password-stdin reads stdin (one trailing line ending removed).');
        console.log('AES-256-GCM encrypted; API keys included. Keep the passphrase separately.');
        return;
    }
    if (!['export', 'import', 'verify'].includes(command) || !args[0] || args[0].startsWith('-')) fail('use migrate export|import|verify <file>; see --help');
    const requestedFile = path.resolve(args.shift());
    const file = path.join(base(path.dirname(requestedFile)), path.basename(requestedFile));
    let stdin = false, yes = false, portable = false, state;
    while (args.length) {
        const arg = args.shift();
        if (arg === '--password-stdin') stdin = true;
        else if (arg === '--yes' && command === 'import') yes = true;
        else if (arg === '--portable' && command !== 'export') portable = true;
        else if (arg === '--state-dir' && args[0]) state = args.shift();
        else fail('unknown migration option');
    }
    let password = stdin ? fs.readFileSync(0, 'utf8') : await ttyLine('Migration passphrase: ', true);
    if (stdin) { password = password.replace(/\r?\n$/, ''); }
    if (password.length < 12 || password.length > 4096) fail('passphrase must contain 12 to 4096 characters');
    if (command === 'export') {
        if (!stdin && password !== await ttyLine('Repeat passphrase: ', true)) fail('passphrases do not match');
        const p = collect(state); validate(p);
        const encrypted = seal(p, password);
        if (encrypted.length > MAX) fail('migration package exceeds 16 MiB; reduce custom provider/config size');
        atomic(file, encrypted, true);
        console.log('Exported: ' + p.files.length + ' files, ' + p.keys.length + ' keys, ' + p.env.length + ' environment values (encrypted, mode 600).');
        for (const n of p.notes) console.log('Note: ' + n);
    } else if (command === 'verify') {
        const payload=open(regular(file),password),user=base(stateDirectory()),before=userStateRevision(user);
        verifyPackage(payload,state,portable);
        if(userStateRevision(user)!==before)fail('model state changed during verification; retry');
    }
    else {
        const payload = open(regular(file), password);
        validate(payload); // reject malformed archives before creating a lock
        await withCredentialLock(root, () => {
            if(payload.files.some(f=>f.area==='user'))return withStateLock(base(stateDirectory()),()=>importPackage(payload,password,yes,state,portable),{kind:'migration'});
            return importPackage(payload,password,yes,state,portable);
        });
    }
}
main().catch((e) => {
    // Never echo raw JSON, source lines, process stderr or secret-bearing errors.
    const safeErrors = /^(?:expected|storage|linked|cannot|input|not a|incorrect|dynamic|invalid|duplicate|migration|Keychain|credential writer|interrupted credential|import|use migrate|unknown migration|pass|source|selected provider|model state|saved model)/;
    console.error('crouter: ' + (safeErrors.test(e.message) ? e.message : 'migration failed; check paths, permissions and package format'));
    process.exitCode = ['_get', '_has'].includes(process.argv[3]) ? 2 : 1;
});
