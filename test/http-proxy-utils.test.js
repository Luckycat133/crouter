'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
