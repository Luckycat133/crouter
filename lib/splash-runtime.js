#!/usr/bin/env node
'use strict';
// A process/lease registry only. Requests go directly to Splash's native API.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const {spawn, execFileSync} = require('node:child_process');
const pause = ms => new Promise(r => setTimeout(r, ms));
const kinds = {inkling: ['inkling-2-mini', 'local/inkling2-mini-nvfp4'], qwen36: ['hauhau/qwen3.6-35b-a3b', 'local/qwen36-vision'], qwen38: ['splash/qwen3.8-27b'], 'qwen38-huihui': ['splash-huihui/qwen3.8-27b'], 'inkling-unbound': ['inkling-2-mini-unbound-v3'], qwen4: ['splash/qwen4-35b-a3b']};
function positive(value, max) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > max) throw new Error('invalid positive runtime setting');
  return Number(value);
}
function stamp(pid) {
  try { return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {encoding: 'utf8', stdio: ['ignore','pipe','ignore'], env: {...process.env, LC_ALL: 'C', LANG: 'C'}}).trim() || null; }
  catch { return null; }
}
function state(pid) {
  try { return execFileSync('ps', ['-p', String(pid), '-o', 'stat='], {encoding: 'utf8', stdio: ['ignore','pipe','ignore']}).trim(); }
  catch { return ''; }
}
const alive = identity => Boolean(identity && identity.pid > 1 && typeof identity.stamp === 'string' && stamp(identity.pid) === identity.stamp && !state(identity.pid).startsWith('Z'));
function requireGone(identity) {
  // A localized ps timestamp or reused PID is not proof that the old owner
  // exited. Never delete its record or prune its lease while that PID lives.
  if (!identity) return;
  try { process.kill(identity.pid,0); }
  catch (e) { if (e.code === 'ESRCH') return; throw e; }
  if (stamp(identity.pid) === identity.stamp && state(identity.pid).startsWith('Z')) return;
  throw new Error('Splash process identity cannot be verified; the existing process and lease were left untouched');
}
function ownProcess(pid) { const s = stamp(pid); if (!s) throw new Error('process disappeared'); return {pid, stamp: s}; }
function read(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
function write(file, value) {
  const tmp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(value), {mode: 0o600}); fs.renameSync(tmp, file);
}
function json(port, route) {
  return new Promise((resolve, reject) => {
    const req = http.get({host:'127.0.0.1', port, path:route, timeout:2000}, res => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', c => { body += c; if (body.length > 8 * 1024 * 1024) req.destroy(new Error('status too large')); });
      res.on('end', () => { try { if (res.statusCode !== 200) throw new Error('status unavailable'); resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('status timeout'))); req.on('error', reject);
  });
}
function occupied(port) {
  return new Promise(resolve => {
    const socket = net.connect({host:'127.0.0.1',port});
    const done = value => { socket.destroy(); resolve(value); };
    socket.once('connect', () => done(true)); socket.once('error', () => done(false)); socket.setTimeout(500, () => done(true));
  });
}
function real(p) { return fs.realpathSync(p); }
function projectorIdentity(record) {
  // Splash's immutable assembly is the actual argument of the owned server
  // process. /status has no projector-path field; the native assembly links
  // the GGUF projector at vision/mmproj.gguf and records its original path.
  const command = execFileSync('ps', ['-ww','-p',String(record.process.pid),'-o','command='], {encoding:'utf8',stdio:['ignore','pipe','ignore']});
  const match = command.match(/(?:^|\s)-m server\.server (.+?\/\.resolved\/[a-f0-9]{64})(?=\s--model\s)/);
  if (!match || !path.isAbsolute(match[1])) return false;
  const assembly = real(match[1]);
  const metadata = read(path.join(assembly,'model.json'));
  return metadata?.target_format === 'gguf' && metadata.vision_format === 'gguf' &&
    real(metadata.model) === record.target &&
    real(metadata.files?.['vision/mmproj.gguf']?.path) === record.mmproj &&
    real(path.join(assembly,'vision/mmproj.gguf')) === record.mmproj;
}
async function identity(record, ready = true) {
  if (!alive(record.process)) return null;
  try {
    const s = await json(record.port, '/status');
    if ((ready && !s.ready) || s.instance?.pid !== record.process.pid || s.instance?.model !== (record.nativeModel || record.model) ||
        (record.instance && s.instance?.id !== record.instance) || real(s.memory_plan?.model?.model_name) !== record.target) return null;
    if ((record.mmproj || record.model === 'inkling-2-mini-unbound-v3') &&
        (!record.mmproj || s.vision !== true || !projectorIdentity(record))) return null;
    const models = await json(record.port, '/v1/models');
    if (!models.data?.some(m => m.id === record.model)) return null;
    if (record.nativeModel && (models.data[0]?.id !== record.model || !models.data.some(m => m.id === record.nativeModel))) return null;
    return s;
  } catch { return null; }
}
function prune(record) { record.leases = (record.leases || []).filter(lease => { if (alive(lease.session)) return true; requireGone(lease.session); return false; }); }
async function stop(record) {
  // Never signal a reused PID or a listener that changed model/instance.
  if (!alive(record.process)) { requireGone(record.process); return; }
  if (record.instance && !await identity(record, false)) throw new Error('managed Splash identity changed; not stopping it');
  process.kill(record.process.pid, 'SIGTERM');
  for (let n=0; n<100 && alive(record.process); n++) await pause(100);
  if (alive(record.process)) throw new Error('Splash is still draining; not forcing termination');
}
function reclaimStale(lockDir, observed) {
  const marker = path.join(lockDir,'reclaim');
  const claimant = {...ownProcess(process.pid), token:crypto.randomUUID()};
  let fd;
  try { fd = fs.openSync(marker,'wx',0o600); }
  catch (e) {
    if (e.code === 'ENOENT') return false;
    // APFS may report EINVAL when another reclaimer removes the parent
    // during exclusive creation. Retry only after proving this generation
    // disappeared; an EINVAL on the same directory is a real failure.
    if (e.code === 'EINVAL') {
      try {
        const current = fs.statSync(lockDir);
        if (current.dev !== observed.dev || current.ino !== observed.ino) return false;
      } catch (changed) { if (changed.code === 'ENOENT') return false; throw changed; }
    }
    if (e.code !== 'EEXIST') throw e;
    let active, markerInfo;
    try {
      markerInfo = fs.statSync(marker);
      try { active = read(marker); } catch { /* an in-progress writer may be initializing */ }
    } catch (changed) { if (changed.code === 'ENOENT') return false; throw changed; }
    if (active && !alive(active)) {
      const current = read(marker);
      if (current?.token === active.token) throw new Error('interrupted Splash lock recovery at '+marker+'; inspect this stale marker before retrying');
      return false;
    }
    if (!active && Date.now()-markerInfo.mtimeMs > 10000) {
      try { if (fs.statSync(marker).ino !== markerInfo.ino) return false; }
      catch (changed) { if (changed.code === 'ENOENT') return false; throw changed; }
      throw new Error('unverifiable Splash lock recovery marker at '+marker+'; inspect before retrying');
    }
    return false;
  }
  try {
    fs.writeFileSync(fd,JSON.stringify(claimant)); fs.closeSync(fd); fd = undefined;
    const current = fs.statSync(lockDir);
    if (current.dev !== observed.dev || current.ino !== observed.ino) return false;
    const owner = read(path.join(lockDir,'owner'));
    if (owner ? alive(owner) : Date.now()-observed.mtimeMs <= 10000) return false;
    // The claim serializes stale removers. Re-read identity after obtaining
    // it, so a waiter that observed an old generation cannot remove a new one.
    fs.rmSync(lockDir,{recursive:true,force:true});
    return true;
  } catch (e) { if (e.code !== 'ENOENT') throw e; return false; }
  finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      const current=fs.statSync(lockDir);
      if (current.dev===observed.dev && current.ino===observed.ino && read(marker)?.token===claimant.token) fs.unlinkSync(marker);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
async function lock(dir, cancelled) {
  const lockDir = path.join(dir, 'lock'); const owner = {...ownProcess(process.pid), token:crypto.randomUUID()};
  // Publish an already-populated directory atomically: a crash cannot leave a
  // newly acquired lock without its owner record.
  const staging = fs.mkdtempSync(path.join(dir,'.lock-'));
  write(path.join(staging,'owner'),owner);
  const deadline = Date.now() + 1000 * 1100;
  try {
    while (true) {
      if (cancelled()) throw new Error('session ended while waiting for Splash lifecycle lock');
      try {
        let existing;
        try { existing = fs.statSync(lockDir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (existing) {
          const old = read(path.join(lockDir,'owner'));
          // Legacy/interrupted initialization gets a grace period; never
          // remove a fresh ownerless directory while it may be initializing.
          if ((old && !alive(old)) || (!old && Date.now()-existing.mtimeMs > 10000)) {
            if (reclaimStale(lockDir,existing)) continue;
          }
          if (Date.now() > deadline) throw new Error('Splash lifecycle lock timed out');
          await pause(100); continue;
        }
        fs.renameSync(staging,lockDir);
        return () => { if (read(path.join(lockDir,'owner'))?.token === owner.token) fs.rmSync(lockDir,{recursive:true,force:true}); };
      } catch (e) {
        if (!['EEXIST','ENOTEMPTY'].includes(e.code)) throw e;
        await pause(100);
      }
    }
  } finally { fs.rmSync(staging,{recursive:true,force:true}); }
}
async function main() {
  const [command, kind, stateRoot, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(kinds, kind) || !stateRoot || !path.isAbsolute(stateRoot)) throw new Error('invalid Splash state binding');
  fs.mkdirSync(stateRoot,{recursive:true,mode:0o700});
  const state = path.join(stateRoot,kind); fs.mkdirSync(state,{recursive:true,mode:0o700});
  const sessionWhileWaiting = command === 'acquire' ? ownProcess(positive(args[5],2147483647)) : null;
  let interrupted = false;
  const onSignal = () => { interrupted = true; };
  process.on('SIGTERM',onSignal); process.on('SIGINT',onSignal);
  let unlock = () => {}; const file = path.join(state,'server.json'); let record; let created = false;
  try {
    unlock = await lock(state,()=>interrupted || (sessionWhileWaiting && !alive(sessionWhileWaiting)));
    record = read(file);
    if (command === 'release') {
      const [token] = args;
      if (!record || !record.leases?.some(lease => lease.token === token)) return;
      if (!kinds[kind].includes(record.model)) throw new Error('Splash record model does not match its runtime kind; preserving the existing process and leases');
      if (!alive(record.process)) requireGone(record.process);
      if (alive(record.process) && (kind === 'inkling-unbound' || record.mmproj) && !await identity(record,false)) {
        throw new Error('managed Splash identity cannot be verified; preserving the GGUF projector binding and leases');
      }
      prune(record); record.leases = record.leases.filter(l => l.token !== token);
      if (record.leases.length) { write(file,record); return; }
      await stop(record); fs.rmSync(file,{force:true}); return;
    }
    if (command !== 'acquire') throw new Error('unknown Splash lifecycle operation');
    const [model,targetArg,draftArg,portArg,contextArg,sessionArg,binary,waitArg,mmprojArg] = args;
    if (!kinds[kind].includes(model)) throw new Error('unsupported Splash model');
    const nativeModel = model.includes('/') ? model : 'splash/'+model;
    const target = real(targetArg), draft = real(draftArg), port = positive(portArg,65535), cap = positive(contextArg,1048576);
    const targetStat = fs.statSync(target);
    const isGgufTarget = targetStat.isFile() && path.extname(target).toLowerCase() === '.gguf';
    const supportsGguf = kind === 'inkling-unbound' || kind === 'qwen4';
    if (!fs.statSync(draft).isDirectory()) throw new Error('Splash draft must be a local directory');
    if (kind === 'inkling-unbound' ? !isGgufTarget : (supportsGguf ? !isGgufTarget && !targetStat.isDirectory() : !targetStat.isDirectory())) {
      throw new Error(kind === 'inkling-unbound' ? 'Inkling Unbound target must be a local GGUF file' : (supportsGguf ? 'Splash model must be a local directory or GGUF file' : 'Splash model must be a local directory'));
    }
    if (kind === 'inkling-unbound' && !mmprojArg) throw new Error('Inkling Unbound requires a local GGUF vision projector');
    if ((!supportsGguf || !isGgufTarget) && mmprojArg) throw new Error(supportsGguf ? 'a GGUF projector requires a local GGUF model file' : 'a GGUF projector is only accepted for GGUF Splash models');
    const mmproj = mmprojArg ? real(mmprojArg) : null;
    if (mmproj && (!fs.statSync(mmproj).isFile() || path.extname(mmproj).toLowerCase() !== '.gguf')) throw new Error(kind === 'inkling-unbound' ? 'Inkling Unbound projector must be a local GGUF file' : 'Splash projector must be a local GGUF file');
    const session = ownProcess(positive(sessionArg,2147483647)); const deadline = Date.now() + positive(waitArg,3600) * 1000;
    if (record) {
      if (!alive(record.process)) { requireGone(record.process); fs.rmSync(file,{force:true}); record = null; }
      else {
        prune(record);
        const sameSource = record.target === target && record.draft === draft && record.port === port && record.binary === binary && (record.mmproj || null) === mmproj;
        if (record.model !== model && sameSource && kinds[kind].includes(record.model)) {
          throw new Error('Splash is still running as '+record.model+'; the readable model name '+model+' takes effect after the current session finishes and its backend restarts. The existing session was left running');
        }
        if (record.model !== model || !sameSource || (record.nativeModel || record.model) !== nativeModel) throw new Error('another Splash configuration owns this model runtime');
        const current = await identity(record);
        if (current) record.instance = current.instance.id;
        else if (record.instance) throw new Error('managed Splash identity cannot be verified');
      }
    }
    if (!record) {
      if (await occupied(port)) throw new Error(`port ${port} belongs to an unmanaged listener; not replacing it`);
      const log = fs.openSync(path.join(state,'server.log'),'a',0o600);
      const command = ['serve','--model',nativeModel,'--model-dir',target,'--draft-model',draft,'--port',String(port)];
      if (nativeModel !== model) command.push('--served-model-name',model,'--announce-served-name');
      if (mmproj) command.push('--mmproj',mmproj);
      const child = spawn(binary,command, {detached:true,stdio:['ignore',log,log]});
      fs.closeSync(log); child.on('error', () => {});
      if (!child.pid) throw new Error('Splash executable could not start');
      child.unref();
      record = {schema:1,model,...(nativeModel !== model ? {nativeModel} : {}),target,draft,port,binary,...(mmproj ? {mmproj} : {}),process:ownProcess(child.pid),instance:null,leases:[]}; created = true; write(file,record);
    }
    let s;
    while (!(s = await identity(record))) {
      if (interrupted || !alive(session) || !alive(record.process)) throw new Error('Splash startup was interrupted or exited; inspect server.log');
      if (Date.now() > deadline) throw new Error('Splash startup timed out; inspect server.log');
      await pause(250);
    }
    if (interrupted || !alive(session)) throw new Error('session ended during Splash startup');
    const nativeContext = positive(s.maximum_context_tokens,1048576);
    const context = Math.min(nativeContext,cap);
    const token = crypto.randomUUID(); record.instance = s.instance.id; prune(record); record.leases.push({token,session}); write(file,record);
    process.stdout.write(JSON.stringify({lease:token,context,url:`http://127.0.0.1:${port}`,model}));
  } catch (e) {
    if (created && record) { await stop(record); fs.rmSync(file,{force:true}); }
    throw e;
  } finally { unlock(); process.removeListener('SIGTERM',onSignal); process.removeListener('SIGINT',onSignal); }
}
main().catch(e => { console.error('Splash: '+e.message); process.exitCode=1; });
