#!/usr/bin/env node
'use strict';
// A session-owned transport wait gate. Splash retains its native API and defaults.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn, execFileSync} = require('node:child_process');
const helper = path.join(__dirname, 'splash-runtime.js');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function positive(value, max = 2147483647) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > max) throw new Error('invalid Splash session setting');
  return Number(value);
}
function stamp(pid) {
  try { return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {encoding:'utf8', stdio:['ignore','pipe','ignore'], env:{...process.env, LC_ALL:'C', LANG:'C'}}).trim() || null; }
  catch { return null; }
}
function atomic(file, value) {
  const tmp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(value), {mode:0o600}); fs.renameSync(tmp, file);
}
function command(args) {
  const child = spawn(process.execPath, [helper, ...args], {stdio:['ignore','pipe','pipe']});
  const result = new Promise((resolve, reject) => {
    let stdout = '', stderr = '', oversized = false;
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 65536) { oversized = true; child.kill('SIGTERM'); } });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0 || oversized) reject(new Error(stderr.trim() || 'Splash lifecycle helper failed'));
      else resolve(stdout);
    });
  });
  return {child, result};
}
function fail(res, message, status = 503) {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, {'content-type':'application/json', 'connection':'close'});
  res.end(JSON.stringify({type:'error', error:{type:'api_error', message}}));
}
function sources(kind, args) {
  const [model, target, draft, port, cap, session, binary, wait, mmproj] = args;
  const models = {inkling:['inkling-2-mini','local/inkling2-mini-nvfp4'], qwen36:['hauhau/qwen3.6-35b-a3b','local/qwen36-vision'], qwen38:['splash/qwen3.8-27b'], 'qwen38-huihui':['splash-huihui/qwen3.8-27b'], 'inkling-unbound':['inkling-2-mini-unbound-v3'], qwen4:['splash/qwen4-35b-a3b']};
  if (!models[kind]?.includes(model) || !binary) throw new Error('invalid Splash session model');
  const targetStat = fs.statSync(target);
  const isGgufTarget = targetStat.isFile() && path.extname(target).toLowerCase() === '.gguf';
  const supportsGguf = kind === 'inkling-unbound' || kind === 'qwen4';
  if (!fs.statSync(draft).isDirectory() || (kind === 'inkling-unbound' ? !isGgufTarget : (supportsGguf ? !isGgufTarget && !targetStat.isDirectory() : !targetStat.isDirectory()))) throw new Error('invalid local Splash model or draft source');
  if (kind === 'inkling-unbound' ? !mmproj || !fs.statSync(mmproj).isFile() || path.extname(mmproj).toLowerCase() !== '.gguf' : (mmproj ? (!isGgufTarget || !fs.statSync(mmproj).isFile() || path.extname(mmproj).toLowerCase() !== '.gguf') : false)) throw new Error('invalid Splash projector binding');
  positive(port,65535); positive(cap,1048576); positive(session); positive(wait,3600);
  return {cap:Number(cap), session:Number(session), model, port:Number(port)};
}
function localSettings(workerArg, sessionArg, urlArg, contextArg, model, endpointMode = 'fixed') {
  const worker = positive(workerArg), session = positive(sessionArg);
  const cap = contextArg === '' ? null : positive(contextArg, 2147483647);
  const url = new URL(urlArg);
  if (!['fixed','songe-dynamic'].includes(endpointMode)) throw new Error('invalid local session endpoint mode');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin !== urlArg ||
      typeof model !== 'string' || !model || model.length>512 || !/^[A-Za-z0-9._:/@\[\]-]+$/.test(model)) throw new Error('invalid local session binding');
  const workerStamp = stamp(worker);
  let parent;
  try { parent = Number(execFileSync('ps',['-p',String(worker),'-o','ppid='],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()); } catch { /* gone */ }
  if (!workerStamp || parent !== session) throw new Error('local startup worker ownership cannot be verified');
  return {worker, workerStamp, session, cap, model, url:urlArg, port:Number(url.port), local:true,dynamicEndpoint:endpointMode==='songe-dynamic'};
}
function processState(pid) {
  try { return execFileSync('ps',['-p',String(pid),'-o','stat='],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim(); } catch { return ''; }
}
function workerAlive(settings) {
  if (stamp(settings.worker) !== settings.workerStamp) return false;
  const status = processState(settings.worker);
  if (status) return !status.startsWith('Z');
  // The worker may be reaped between ps probes. A still-live worker of
  // uncertain status must not be signaled or reported as cleaned up.
  try { process.kill(settings.worker,0); }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  throw new Error('local startup worker status cannot be verified; left untouched');
}
async function waitBackend(directory, settings, stopped) {
  while (!stopped()) {
    if (fs.existsSync(path.join(directory,'failed'))) throw new Error('local startup hook failed');
    if (!workerAlive(settings)) throw new Error('local startup worker exited');
    try {
      const file = path.join(directory,'backend.json');
      if (fs.statSync(file).size > 65536) throw new Error('local startup record too large');
      const result = JSON.parse(fs.readFileSync(file,'utf8'));
      if (result.context !== null) {
        if (typeof result.context !== 'number') throw new Error('invalid local startup context');
        positive(result.context);
      }
      if (settings.dynamicEndpoint) {
        const url=new URL(result.url);
        if(result.service!=='songe'||url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.origin!==result.url)throw new Error('invalid Songe startup endpoint');
      }
      if ((!settings.dynamicEndpoint && result.url !== settings.url) || result.model !== settings.model ||
          (result.context !== null && settings.cap !== null && result.context > settings.cap)) throw new Error('invalid local startup result');
      return result;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await pause(50);
  }
  throw new Error('local session stopped while loading');
}
async function stopWorker(settings) {
  // A recycled PID never grants authority over its replacement.
  if (stamp(settings.worker) !== settings.workerStamp) {
    try { process.kill(settings.worker,0); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
    throw new Error('local startup worker identity changed; left untouched');
  }
  if (!workerAlive(settings)) return;
  try { process.kill(settings.worker,'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  const deadline = Date.now()+15000;
  while (Date.now()<deadline && workerAlive(settings)) await pause(50);
  if (workerAlive(settings)) throw new Error('local startup worker is still cleaning up');
}
async function serve(directory, kind, state, args, local = null) {
  if (!path.isAbsolute(directory) || (!local && !path.isAbsolute(state)) || !fs.statSync(directory).isDirectory()) throw new Error('invalid Splash session directory');
  atomic(path.join(directory,'owner.json'), {pid:process.pid,stamp:stamp(process.pid)});
  const settings = local || sources(kind, args), ownerStamp = stamp(settings.session);
  if (!ownerStamp) throw new Error('Splash client session disappeared');
  let closing = false, lease = null, launchedContext, actual = null, startupError = null;
  const label = settings.local ? 'Local model' : 'Splash';
  const clients = new Set(), upstreams = new Set();
  let acquiring, ready;
  const server = http.createServer(async (req,res) => {
    req.pause();
    if (closing) return fail(res,`${label} session is closing.`);
    if (clients.size >= 64) return fail(res,`${label} is loading and its session request queue is full.`,429);
    clients.add(res);
    let cancelled = false, outgoing;
    const cancel = () => { cancelled = true; outgoing?.destroy(); clients.delete(res); };
    req.on('aborted', cancel); res.on('close', cancel);
    try {
      const backend = await ready;
      if (cancelled || res.destroyed || closing) return;
      if (settings.local && backend.context !== null && launchedContext !== null && backend.context < launchedContext) return fail(res,'The local provider context is smaller than this client window; start with CROUTER_LOCAL_WAIT_FOR_READY=1 to use synchronous readiness. Input was not sent or truncated.');
      if (backend.context !== null && launchedContext !== null && backend.context < launchedContext) return fail(res,`Splash automatically selected ${backend.context} context tokens, below this client's ${launchedContext}. Run SPLASH_WAIT_FOR_READY=1 crouter splash --model ${settings.model} to launch with its actual window; input was not sent or truncated.`);
      const backendPort=settings.dynamicEndpoint?Number(new URL(backend.url).port):settings.port;
      outgoing = http.request({host:'127.0.0.1',port:backendPort,method:req.method,path:req.url,
        headers:{...req.headers,host:`127.0.0.1:${backendPort}`},timeout:1800000}, response => {
        upstreams.add(response);
        response.on('error', () => res.destroy());
        response.on('aborted', () => res.destroy());
        response.on('close', () => upstreams.delete(response));
        res.writeHead(response.statusCode,response.headers);
        response.pipe(res);
      });
      upstreams.add(outgoing);
      outgoing.on('close', () => upstreams.delete(outgoing));
      outgoing.on('timeout', () => outgoing.destroy(new Error(`native ${label} transport timeout`)));
      outgoing.on('error', () => fail(res,`The native ${label} connection ended; the request was not replayed.`,502));
      req.pipe(outgoing);
    } catch { fail(res,settings.local ? 'The local provider could not start. Inspect this session startup.log and gate.log, and the provider native log before retrying.' : 'Splash could not load the selected model. Inspect its server.log, then re-enter crouter splash.'); }
  });
  server.requestTimeout = 1800000; server.headersTimeout = 1800000;
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  acquiring = settings.local ? null : command(['acquire',kind,state,...args]);
  // Always observe rejection, including when no client has sent a request yet.
  ready = settings.local ? waitBackend(directory,settings,()=>closing).then(result => { actual=result; return result; }).catch(error => { startupError=error; console.error('Local provider: '+error.message); throw error; }) : acquiring.result.then(output => {
    const result = JSON.parse(output);
    positive(result.context,1010000);
    if (result.context > settings.cap || result.model !== settings.model || result.url !== `http://127.0.0.1:${settings.port}` || typeof result.lease !== 'string' || !result.lease) throw new Error('invalid Splash lifecycle result');
    lease = result.lease; actual = result; return result;
  }).catch(error => { startupError = error; console.error('Splash: ' + error.message); throw error; });
  ready.catch(() => {});
  let monitor;
  let shutdownPromise;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    closing = true;
    shutdownPromise = (async () => {
      clearInterval(monitor);
      server.close();
      for (const res of clients) fail(res,`${label} session closed before this request completed.`);
      for (const stream of upstreams) stream.destroy();
      server.closeAllConnections();
      // This exact child owns startup. Its existing cancellation path releases
      // newly created resources; it never kills another session's backend.
      if (settings.local) await stopWorker(settings);
      else if (acquiring.child.exitCode === null && acquiring.child.signalCode === null) acquiring.child.kill('SIGTERM');
      await ready.catch(() => {});
      if (lease) await command(['release',kind,state,lease]).result;
    })();
    return shutdownPromise;
  };
  const stop = () => { shutdown().catch(error => { console.error(label+' cleanup: '+error.message); process.exitCode = 1; }); };
  process.on('SIGTERM',stop); process.on('SIGINT',stop);
  monitor = setInterval(() => { if (stamp(settings.session) !== ownerStamp) stop(); },1000);
  try {
    // Warm shared backends usually return their exact context within this
    // short grace. Cold loads must not block opening the client interface.
    await Promise.race([ready.catch(() => {}),pause(settings.local ? 0 : 250)]);
    if (closing) return;
    if (startupError) throw startupError;
    launchedContext = actual?.context ?? settings.cap;
    atomic(path.join(directory,'frontend.json'), {url:`http://127.0.0.1:${server.address().port}`,context:launchedContext,pid:process.pid,stamp:stamp(process.pid),context_pending:actual?.context == null,loading:!actual});
  } catch (error) { await shutdown(); throw error; }
}
async function stop(directory) {
  let record;
  try { record = JSON.parse(fs.readFileSync(path.join(directory,'owner.json'),'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const pid = positive(record.pid);
  if (pid <= 1) throw new Error('invalid Splash session owner');
  if (typeof record.stamp !== 'string' || !record.stamp || stamp(pid) !== record.stamp) {
    try { process.kill(pid,0); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
    throw new Error('Splash session process identity cannot be verified; left untouched');
  }
  const commandLine = execFileSync('ps',['-ww','-p',String(pid),'-o','command='],{encoding:'utf8',stdio:['ignore','pipe','ignore']});
  if (!['serve','wait'].some(operation => commandLine.includes(path.resolve(process.argv[1])+' '+operation+' '+directory+' '))) throw new Error('Splash session process identity changed; left untouched');
  try { process.kill(pid,'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  const deadline = Date.now()+15000;
  while (Date.now()<deadline && stamp(pid)===record.stamp) {
    let state;
    try { state = execFileSync('ps',['-p',String(pid),'-o','stat='],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim(); } catch { return; }
    if (state.startsWith('Z')) return;
    await pause(50);
  }
  if (stamp(pid)===record.stamp) throw new Error('Splash session is still cleaning up; its directory was preserved');
}
async function main() {
  const [operation,directory,kind,state,...args] = process.argv.slice(2);
  if (operation === 'serve') return serve(directory,kind,state,args);
  if (operation === 'wait') return serve(directory,null,null,[],localSettings(kind,state,...args));
  if (operation === 'stop' && path.isAbsolute(directory)) return stop(directory);
  throw new Error('invalid Splash session operation');
}
main().catch(error => { console.error('Splash session: '+error.message); process.exitCode = 1; });
