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
    validateCredentialRecords,
} = require('./migration-archive.js');

const rawRoot = process.argv[2];
if (!rawRoot || !path.isAbsolute(rawRoot)) fail('storage directories must be absolute');
const root = fs.realpathSync(rawRoot);

const { createMigrationStore } = require('./migration-store');
const {withCredentialLock,withCredentialRead} = require('./credential-lock.js');
const {parsePortableCredentials}=require('./credential-registry.js');
const {snapshotScope,nativeSnapshot,fileChanges,nativeChanges,applyMigration,replacePrivateFile}=require('./migration-transaction.js');
const {stateDirectory,assertReadable,pathsFor,selectionSnapshot,limitsOf,withStateLock}=require('./state-store.js');
const {userStateKind,modelRecord,targetText}=require('./state-schema.js');
const store=createMigrationStore({root, max: MAX, servicePattern: SERVICE, fail, own});
const {stateFiles,regular,base,safe,atomic,ttyLine,portableKeys,hasSecurity}=store;

// JSON and the generated loader are two mirrors of one environment record.
// Never silently export stale JSON or replace unrelated destination values.
function readEnvironment(scope,paths=stateFiles()){
    const json=scope.file(paths.environmentJson),shell=scope.file(paths.environmentShell);
    if(json.bytes===null&&shell.bytes===null)return [];
    if(json.bytes===null||shell.bytes===null)fail('invalid migration environment metadata/loader pair');
    let object;
    try{object=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(json.bytes));}catch(_){fail('invalid migration environment metadata');}
    if(!object||typeof object!=='object'||Array.isArray(object))fail('invalid migration environment metadata');
    const env=Object.entries(object).map(([name,value])=>({name,value}));
    validateCredentialRecords(env,'name',ENV,1024);
    if(!shell.bytes.equals(Buffer.from(environmentShell({env}))))fail('invalid migration environment metadata/loader pair');
    return env;
}
function appendFiles(payload){
    let bytes=0;
    return (area,name,data)=>{
        if(data===null)return;
        bytes+=data.length;
        if(bytes>MAX||payload.files.length>=1024)fail('migration content is too large');
        payload.files.push({area,name,data:data.toString('base64')});
    };
}
function userStateRevision(dir){
    assertReadable(dir);
    if(!fs.existsSync(dir))return '';
    const names=fs.readdirSync(dir).sort();
    if(names.some(name=>/^\.selection-.+\.lock$/.test(name)))fail('model state is locked; retry migration');
    return JSON.stringify(names.filter(isUserStateFile).map(name=>{
        const stat=fs.lstatSync(path.join(dir,name),{bigint:true});return [name,String(stat.dev),String(stat.ino),String(stat.size),String(stat.mtimeNs),String(stat.ctimeNs)];
    }));
}
function collectUserState(dir,addFile){
    const before=userStateRevision(dir);
    if(!fs.existsSync(dir))return;
    const names=fs.readdirSync(dir).filter(isUserStateFile).sort(),providers=new Set(names.map(name=>userStateKind(name).provider).filter(Boolean));
    const add=(name,bytes)=>addFile('user',name,bytes);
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
    const scope=snapshotScope(store,MAX), addFile=appendFiles(payload);
    const config = scope.file(path.join(root, 'config.sh')).bytes;
    const configText = config ? config.toString('utf8') : '';
    const configVars = assignments(configText);
    const vars = {...process.env, HOME: home, ROOT_DIR: root};
    for (const [k, v] of Object.entries(configVars)) {
        const resolved = expand(v, vars);
        if (resolved !== null) vars[k] = resolved;
    }
    const state = stateOverride || expand(configVars.STATE_DIR, vars) || process.env.STATE_DIR || paths.privateDir;
    if (/^\s*(?:export\s+)?STATE_DIR=/m.test(configText) && !stateOverride && expand(configVars.STATE_DIR, vars) === null) fail('dynamic STATE_DIR: pass --state-dir /absolute/path');
    const stateDir = base(state), userDir = base(stateDirectory()), userRevision=userStateRevision(userDir);
    payload.source.state = stateDir;
    payload.source.userState = userDir;
    const add = (area, name, file) => {
        const b = scope.file(file).bytes;
        addFile(area,name,b);
        return b;
    };
    addFile('root','config.sh',config);
    const refs = new Set(), requiredRefs = new Set(), envs = new Set(), providerAuth = Object.create(null);
    const importedEnv=readEnvironment(scope,paths);
    for(const {name,value} of importedEnv)if(!own(vars,name))vars[name]=value;
    const providerDir=path.join(root,'providers');
    if(!store.directorySnapshot(providerDir,()=>false).stat)fail('invalid migration provider directory');
    for (const filename of scope.names(providerDir,x=>x.endsWith('.sh'))) {
        const name = filename.slice(0, -3);
        if (!NAME.test(name)) fail('invalid provider filename');
        const b = add('provider', filename, path.join(root, 'providers', filename));
        if(b===null)fail('migration provider inventory changed during export; retry');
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
    collectUserState(userDir,addFile);
    const stored=parsePortableCredentials(scope.file(paths.credentials).bytes);
    let credentialBytes=0;
    const addCredential=(items,item)=>{
        credentialBytes+=Buffer.byteLength(item.value);
        if(credentialBytes>MAX||items.length>=(items===payload.keys?4096:1024))fail('migration credential content is too large');
        items.push(item);
    };
    for (const service of refs) {
        if (!SERVICE.test(service)) fail('invalid Keychain service declaration');
        const value = Object.hasOwn(stored,service)?stored[service]:nativeSnapshot(store,service).value;
        if (value !== null) addCredential(payload.keys,{service,value});
        else if (requiredRefs.has(service)) fail('Keychain item registered in a keypool is missing; repair it before export');
    }
    for (const name of envs) {
        if (!ENV.test(name)) fail('invalid credential environment name');
        if (own(vars, name) && vars[name]) addCredential(payload.env,{name,value:vars[name]});
    }
    scope.verify();
    if(userStateRevision(userDir)!==userRevision)fail('model state changed during export; retry');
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
    const writes = p.files.filter(f=>f.area!=='user').map(f=>({area:f.area,label:f.area+'/'+f.name,file:safe(path.join(dest[f.area],f.name)),data:Buffer.from(f.data,'base64')}));
    for(const [name,data] of normalizedUserState(p.files))writes.push({area:'user',label:'user/'+name,file:safe(path.join(user,name)),data});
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
    return {writes,mapped,registryDir:dest.registry,user};
}
function checkForeignRegistries(p,registryDir,scope){
    // A package may replace its own declarations/registries and explicitly
    // confirmed old values. It must not silently rotate a service still
    // registered by an unrelated destination provider.
    const providers=new Set(p.files.filter(f=>f.area==='provider'||f.area==='registry').map(f=>f.name.slice(0,f.area==='provider'?-3:-4)));
    const services=new Set(p.keys.map(k=>k.service));
    if(!services.size)return;
    for(const filename of scope.names(registryDir,name=>name.endsWith('.tsv')&&!providers.has(name.slice(0,-4)),{allowCreation:true})){
        const old=scope.file(path.join(registryDir,filename));
        if(old.bytes===null)fail('migration destination registry changed during planning');
        if(parseRegistryTsv(old.bytes.toString('utf8')).some(row=>services.has(row.service)))fail('migration credential is registered by an unrelated destination provider');
    }
}
async function importPackage(p, password, yes, stateOverride, portable, archiveFile, checkCancelled) {
    const {writes,mapped,registryDir}=targetFiles(p,stateOverride);
    const paths=stateFiles(),scope=snapshotScope(store,MAX);
    const keychain=!portable&&hasSecurity();
    const nativeKeys=keychain?p.keys.filter(k=>!/[\r\n]/.test(k.value)):[];
    const fallbackKeys=p.keys.filter(k=>!nativeKeys.includes(k));
    if(p.env.length){
        const merged=new Map(readEnvironment(scope,paths).map(item=>[item.name,item.value]));
        for(const item of p.env)merged.set(item.name,item.value);
        const env=[...merged].map(([name,value])=>({name,value}));
        validateCredentialRecords(env,'name',ENV,1024);
        writes.push({file:safe(paths.environmentShell),data:Buffer.from(environmentShell({env}))});
        writes.push({file:safe(paths.environmentJson),data:Buffer.from(JSON.stringify(Object.fromEntries(merged)))});
    }
    const existingPortable=parsePortableCredentials(scope.file(paths.credentials).bytes);
    if(fallbackKeys.length||nativeKeys.some(k=>Object.hasOwn(existingPortable,k.service))){
        for(const k of nativeKeys)delete existingPortable[k.service];
        for(const k of fallbackKeys)existingPortable[k.service]=k.value;
        writes.push({file:safe(paths.credentials),data:Buffer.from(JSON.stringify(existingPortable))});
    }
    checkForeignRegistries(p,registryDir,scope);
    const files=fileChanges(writes,scope,MAX,archiveFile), keys=nativeChanges(store,nativeKeys,MAX,files);
    const fileConflicts=files.filter(c=>c.old.bytes!==null&&(c.data===null||!c.old.bytes.equals(c.data))).length;
    const keyConflicts=keys.filter(c=>c.old.value!==null&&c.old.value!==c.value).length;
    const conflicts=fileConflicts+keyConflicts;
    console.log('Import: ' + p.files.length + ' files, ' + p.keys.length + ' keys (' + (keychain ? 'Keychain' : 'private mode-600 fallback') + '), ' + p.env.length + ' environment values.');
    if (portable) console.log('Portable mode: Keychain is neither read nor written.');
    if (p.files.some((f) => /(?:BYPASS_PERMISSIONS\s*=\s*["']?1|dangerously-skip-permissions)/.test(Buffer.from(f.data, 'base64').toString()))) console.log('REVIEW: source configuration enables permission bypass; it is preserved, not executed.');
    console.log('REVIEW: config/provider shell source will execute only on a later normal launch. Check local binaries, external paths, endpoints and services before launching.');
    if (keychain && fallbackKeys.length) console.log('Note: multiline keys use the private fallback, because security(1) uses line prompts.');
    console.log('Paths rebased to this checkout/home/state: ' + new Set(mapped).size + ' files.');
    for (const n of p.notes) console.log('Note: ' + n);
    if (conflicts && !yes && (await ttyLine('Replace ' + conflicts + ' conflicting files/keys (encrypted backup first)? [y/N] ')).toLowerCase() !== 'y') fail('import cancelled; nothing changed');
    // Give a queued terminal signal its turn before authorizing any
    // publication. The surrounding guard outlives the prompt and both locks.
    await new Promise(resolve=>setImmediate(resolve));
    checkCancelled();
    const backup=path.join(paths.backupsDir,new Date().toISOString().replace(/[:.]/g,'-')+'-'+crypto.randomBytes(4).toString('hex')+'.crm');
    applyMigration(store,files,keys,scope,backup,rollback=>{
        const encrypted=seal(rollback,password);
        if(encrypted.length>MAX)fail('migration rollback backup exceeds 16 MiB; no files or keys imported');
        return atomic(backup,encrypted,true);
    });
    console.log('Imported. Encrypted backup: ' + backup);
    console.log('No provider, hook, proxy, model, or login was started. Run crouter doctor <provider> after reviewing configuration.');
}
function verifyPackage(p, stateOverride, portable) {
    const {writes,user}=targetFiles(p,stateOverride);
    const paths=stateFiles(),scope=snapshotScope(store,MAX),before=userStateRevision(user);
    let failed=0;
    for(const w of writes){
        const actual=scope.file(w.file);
        if(w.data===null?actual.bytes!==null:(!actual.bytes||!actual.bytes.equals(w.data)||actual.mode!==0o600)){
            console.log('MISSING/MISMATCH file: '+w.label);
            failed++;
        }
    }
    const portableFile=scope.file(paths.credentials),stored=parsePortableCredentials(portableFile.bytes);
    for (const k of p.keys) {
        const fromPortable=Object.hasOwn(stored,k.service);
        const value=fromPortable?stored[k.service]:portable?null:nativeSnapshot(store,k.service).value;
        if(value!==k.value||fromPortable&&portableFile.mode!==0o600){
            const providers=p.files.filter(f=>f.area==='provider'&&Buffer.from(f.data,'base64').toString().includes(k.service)).map(f=>f.name.slice(0,-3));
            for(const f of p.files.filter(f=>f.area==='registry'))if(parseRegistryTsv(Buffer.from(f.data,'base64').toString()).some(entry=>entry.service===k.service))providers.push(f.name.slice(0,-4));
            console.log('MISSING/MISMATCH credential: '+k.service+(providers.length?' (providers: '+[...new Set(providers)].join(', ')+')':''));
            failed++;
        }
    }
    if(p.env.length){
        let entries;
        try{entries=readEnvironment(scope,paths);}
        catch(_){console.log('MISSING/MISMATCH environment loader: migration-env.sh');failed++;entries=[];}
        const env=new Map(entries.map(x=>[x.name,x.value]));
        for(const item of p.env)if(env.get(item.name)!==item.value){
            console.log('MISSING/MISMATCH environment: '+item.name);failed++;
        }
        if(scope.file(paths.environmentJson).mode!==0o600||scope.file(paths.environmentShell).mode!==0o600){
            console.log('MISSING/MISMATCH environment file mode');failed++;
        }
    }
    scope.verify();
    if(userStateRevision(user)!==before)fail('model state changed during verification; retry');
    return failed;
}
// The TTY helper owns its child and echo state, not the full transaction.
// A group INT can arrive as the child closes, after its local listener was
// removed but before the async writer-lock finally runs. Retain a parent
// signal guard until *both* cooperative locks have been retired.
async function withMigrationCancellation(command,operation){
    let interrupted=false;
    const cancel=()=>{interrupted=true;};
    const check=()=>{if(interrupted)fail((command==='import'?'import':'migration '+command)+' cancelled; nothing changed');};
    const signals=['SIGINT','SIGTERM','SIGHUP'];
    for(const signal of signals)process.on(signal,cancel);
    try{
        const result=await operation(check);
        // Capture and comparison have not published anything. A signal
        // queued during a synchronous native read must cancel their result
        // even if the read lock has just been safely retired.
        if(command!=='import'){await new Promise(resolve=>setImmediate(resolve));check();}
        return result;
    }finally{for(const signal of signals)process.removeListener(signal,cancel);}
}

async function main() {
    const [command, ...args] = process.argv.slice(3);
    if (command === '_get' || command === '_has' || command === '_forget') {
        if (args.length !== 1 || !SERVICE.test(args[0])) fail('invalid service');
        if (command === '_forget') {
            await withCredentialLock(root, () => {
                replacePrivateFile(store,stateFiles().credentials,old=>{
                    if(old===null)return null;
                    const entries=parsePortableCredentials(old);
                    delete entries[args[0]];
                    return Buffer.from(JSON.stringify(entries));
                },MAX);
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
        const p = await withMigrationCancellation('export',check=>withCredentialRead(root,()=>{check();return collect(state);})); validate(p);
        const encrypted = seal(p, password);
        if (encrypted.length > MAX) fail('migration package exceeds 16 MiB; reduce custom provider/config size');
        atomic(file, encrypted, true);
        console.log('Exported: ' + p.files.length + ' files, ' + p.keys.length + ' keys, ' + p.env.length + ' environment values (encrypted, mode 600).');
        for (const n of p.notes) console.log('Note: ' + n);
    } else if (command === 'verify') {
        const payload=open(regular(file),password);validate(payload);
        const failed=await withMigrationCancellation('verify',check=>withCredentialRead(root,()=>{check();return verifyPackage(payload,state,portable);}));
        console.log('Verified '+payload.files.length+' files, '+payload.keys.length+' credentials, '+payload.env.length+' environment values: '+(failed?failed+' failures.':'all match.'));
        console.log('Offline comparison only; no provider requests or imported source execution.');
        if(failed)process.exitCode=1;
    }
    else {
        const payload = open(regular(file), password);
        validate(payload); // reject malformed archives before creating a lock
        await withMigrationCancellation('import',check=>withCredentialLock(root,()=>{
            check();
            const run=()=>importPackage(payload,password,yes,state,portable,file,check);
            if(payload.files.some(f=>f.area==='user'))return withStateLock(base(stateDirectory()),run,{kind:'migration'});
            return run();
        }));
    }
}
main().catch((e) => {
    // Never echo raw JSON, source lines, process stderr or secret-bearing errors.
    const safeErrors = /^(?:expected|storage|linked|cannot|input|not a|incorrect|dynamic|invalid|duplicate|migration|Keychain|credential writer|interrupted credential|import|use migrate|unknown migration|pass|source|selected provider|model state|saved model)/;
    console.error('crouter: ' + (safeErrors.test(e.message) ? e.message : 'migration failed; check paths, permissions and package format'));
    process.exitCode = ['_get', '_has'].includes(process.argv[3]) ? 2 : 1;
});
