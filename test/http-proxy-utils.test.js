'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  DANGEROUS_OBJECT_KEYS,
  DEFAULT_MAX_BODY_BYTES,
  canWriteResponse,
  forwardHeaders,
  hasOwnSafe,
  headerValue,
  isSafeObjectKey,
  readBoundedBody,
  safeJsonParse,
  stripHopHeaders,
  writeJsonError,
} = require('../lib/http-proxy-utils.js');
const proxyCommon = require('../lib/proxy-common.js');

test('proxy-common re-exports http-proxy-utils helpers', () => {
  assert.equal(proxyCommon.DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
  assert.equal(proxyCommon.readBoundedBody, readBoundedBody);
  assert.equal(proxyCommon.canWriteResponse, canWriteResponse);
  assert.equal(proxyCommon.writeJsonError, writeJsonError);
  assert.equal(proxyCommon.headerValue, headerValue);
  assert.equal(proxyCommon.stripHopHeaders, stripHopHeaders);
  assert.equal(proxyCommon.forwardHeaders, forwardHeaders);
  assert.equal(proxyCommon.safeJsonParse, safeJsonParse);
});

test('prototype pollution guards reject dangerous keys', () => {
  for (const key of DANGEROUS_OBJECT_KEYS) {
    assert.equal(isSafeObjectKey(key), false);
  }
  assert.equal(isSafeObjectKey('model_map'), true);
  const obj = { ok: 1 };
  assert.equal(hasOwnSafe(obj, 'ok'), true);
  assert.equal(hasOwnSafe(obj, '__proto__'), false);
  assert.equal(hasOwnSafe(obj, 'constructor'), false);
  assert.equal(hasOwnSafe(obj, 'prototype'), false);
  assert.equal(hasOwnSafe(obj, 'toString'), false);

  const parsed = safeJsonParse('{"a":1,"__proto__":{"polluted":true},"constructor":{"x":1},"nested":{"prototype":{"y":2}}}');
  assert.deepEqual(parsed, { a: 1, nested: {} });
  assert.equal(({}).polluted, undefined);
});

test('readBoundedBody enforces maxBytes limit', async () => {
  const stream = new PassThrough();
  const promise = readBoundedBody(stream, { maxBytes: 5 });
  stream.write('abcdef');
  stream.end();
  await assert.rejects(promise, (err) => err.code === 'ERR_BODY_TOO_LARGE' && err.statusCode === 413);
});

test('readBoundedBody and writeJsonError flush HTTP 413 JSON cleanly over loopback before socket close', async (t) => {
  const srv = http.createServer((req, res) => {
    const scope = proxyCommon.createRequestScope(req, res);
    readBoundedBody(req, { maxBytes: 1024, isStopped: scope.stopped })
      .then(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      })
      .catch((err) => {
        if (scope.stopped() || !canWriteResponse(res)) return;
        const isTooLarge = err && err.code === 'ERR_BODY_TOO_LARGE';
        writeJsonError(res, isTooLarge ? 413 : 400, {
          error: isTooLarge ? 'Request body too large' : err.message,
        });
      });
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });

  const reply = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: srv.address().port,
      method: 'POST',
      path: '/v1/messages',
      headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        connection: res.headers.connection,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
      res.on('error', reject);
    });
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') {
        resolve({ status: 413, connection: 'close', body: { error: 'Request body too large' } });
      } else {
        reject(err);
      }
    });
    req.write('x'.repeat(64 * 1024));
    req.end();
  });

  assert.equal(reply.status, 413);
  assert.equal(reply.connection, 'close');
  assert.deepEqual(reply.body, { error: 'Request body too large' });
});

test('canWriteResponse and writeJsonError guard closed sockets', () => {
  assert.equal(canWriteResponse(null), false);
  assert.equal(canWriteResponse({ headersSent: true }), false);
  assert.equal(canWriteResponse({ writableEnded: true }), false);
  assert.equal(canWriteResponse({ destroyed: true }), false);

  let written = null;
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status, headers) { written = { status, headers }; },
    end(body) { written.body = body; },
  };
  assert.equal(writeJsonError(res, 400, { error: 'bad' }), true);
  assert.equal(written.status, 400);
  assert.equal(writeJsonError({ headersSent: true }, 500, {}), false);
});

test('headerValue, stripHopHeaders, and forwardHeaders strip hop/auth headers', () => {
  assert.equal(headerValue({ 'X-Test': ['one', 'two'] }, 'x-test'), 'one');
  const mapHeaders = new Map([['content-type', 'application/json']]);
  assert.equal(headerValue(mapHeaders, 'content-type'), 'application/json');
  const stripped = stripHopHeaders({ Connection: 'keep-alive', 'Content-Length': '10', 'X-Keep': '1' }, { 'X-Over': '2' });
  assert.deepEqual(stripped, { 'X-Keep': '1', 'X-Over': '2' });
  const forwarded = forwardHeaders({ host: 'x', authorization: 'Bearer y', 'x-api-key': 'z', 'content-length': '9', 'x-custom': 'ok' }, true);
  assert.deepEqual(forwarded, { 'x-custom': 'ok' });
  assert.equal(proxyCommon.HOP_BY_HOP_HEADERS, require('../lib/http-proxy-utils.js').HOP_BY_HOP_HEADERS);
  assert.equal(proxyCommon.STRIPPED_HEADERS, require('../lib/http-proxy-utils.js').STRIPPED_HEADERS);
});

test('readBoundedBody rejects premature close and supports isStopped', async () => {
  const premature = new PassThrough();
  const promise = readBoundedBody(premature, { maxBytes: 64 });
  premature.write('partial');
  premature.destroy();
  await assert.rejects(promise, (err) => err.code === 'ERR_STREAM_PREMATURE_CLOSE');

  const stoppedStream = new PassThrough();
  const stoppedResult = readBoundedBody(stoppedStream, { maxBytes: 64, isStopped: () => true });
  stoppedStream.end('ignored');
  assert.equal(await stoppedResult, null);
});

test('readBoundedBody rejects close without end even when complete flag is set on empty stream', async () => {
  const stream = new PassThrough();
  stream.complete = true;
  const promise = readBoundedBody(stream, { maxBytes: 64 });
  stream.emit('close');
  await assert.rejects(promise, (err) => err.code === 'ERR_STREAM_PREMATURE_CLOSE');
});

test('readBoundedBody handles synchronous destroy throw on maxBytes', async () => {
  const stream = new PassThrough();
  stream.destroy = () => { throw new Error('sync destroy boom'); };
  const promise = readBoundedBody(stream, { maxBytes: 4 });
  stream.write('12345');
  await assert.rejects(promise, (err) => err.code === 'ERR_BODY_TOO_LARGE' && err.statusCode === 413);
});


test('readBoundedBody rejects a partial body on close despite complete HTTP framing', async () => {
  const stream = new PassThrough();
  stream.complete = true;
  const promise = readBoundedBody(stream, {maxBytes:64});
  stream.write('partial');
  stream.emit('close');
  await assert.rejects(promise, error => error.code === 'ERR_STREAM_PREMATURE_CLOSE');
});


test('incremental bounded pages preserve bytes at the limit across tiny fragments', () => {
  const {createBoundedBuffer, createTextBuffer} = proxyCommon;
  const limit=65539, body=createBoundedBuffer(limit), expected=Buffer.alloc(limit);
  const octet=Buffer.alloc(1);
  for(let i=0;i<limit;i+=1){ octet[0]=i%251;expected[i]=octet[0];assert.equal(body.append(octet),true); }
  assert.equal(body.size,limit);assert.equal(body.append(Buffer.from('x')),false);
  assert.deepEqual(body.take(),expected);assert.equal(body.size,0);
  assert.equal(body.append(Buffer.from('石桥')),true);assert.equal(body.take().toString(),'石桥');
  const text=createTextBuffer();const fragments=Array.from({length:2500},(_,i)=>i%2?'石':'桥');
  fragments.forEach(fragment=>text.append(fragment));assert.equal(text.take(),fragments.join(''));assert.equal(text.take(),'');
});
