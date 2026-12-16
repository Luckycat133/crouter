'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const implementation = path.join(__dirname, '../lib/local-model-profiles.js');
const source = fs.readFileSync(implementation, 'utf8');
const file = '/fixture/local-models.json';
const model = '/fixture/model';
const one = 1024 * 1024;
const row = (i, location = model) => ({ provider: 'mlx-vlm', id: 'model-' + i, source: location });
const encode = (models, pretty = false) => JSON.stringify({ schema: 1, models }, null, pretty ? 2 : undefined) + '\n';

function fixture(original) {
  const files = new Map([[file, original]]);
  const handles = new Map();
  let nextFD = 3;
  const err = code => Object.assign(new Error(code), { code });
  const io = {
    statSync(key) {
      if (key === model) return { isDirectory: () => true, isFile: () => false, dev: 1, ino: 2, size: 1, mtimeMs: 1 };
      if (!files.has(key)) throw err('ENOENT');
      return { isFile: () => true, size: Buffer.byteLength(files.get(key)) };
    },
    realpathSync: key => key,
    mkdirSync() {},
    readFileSync(key) { if (!files.has(key)) throw err('ENOENT'); return files.get(key); },
    openSync(key) {
      if (files.has(key)) throw err('EEXIST');
      handles.set(nextFD, key);
      files.set(key, '');
      return nextFD++;
    },
    writeFileSync(fd, text) { files.set(handles.get(fd), text); },
    closeSync(fd) { handles.delete(fd); },
    fsyncSync() {},
    unlinkSync(key) { files.delete(key); },
    renameSync(old, target) { files.set(target, files.get(old)); files.delete(old); }
  };
  function cli(...args) {
    const module = { exports: {} };
    const localRequire = key => key === 'node:fs' ? io : require(key);
    localRequire.main = module;
    let output = '', stderr = '';
    const process = { argv: ['node', implementation, ...args], env: { CROUTER_LOCAL_MODELS_FILE: file },
      stdout: { write: value => { output += value; } }, exitCode: 0 };
    vm.runInNewContext(source, { module, require: localRequire, process, Buffer,
      console: { error: message => { stderr += message; } } }, { filename: implementation });
    return { code: process.exitCode, output, stderr };
  }
  const add = (id, ...extra) => cli('register', 'mlx-vlm', id, '--source', model, ...extra);
  const list = () => cli('list', 'mlx-vlm');
  return { add, list, files, handles };
}

function untouched(f, original) {
  assert.equal(f.files.get(file), original);
  assert.deepEqual([...f.files.keys()], [file]);
  assert.equal(f.handles.size, 0);
}

test('registration at the maximum profile count leaves a readable inventory', () => {
  const before = encode(Array.from({ length: 4095 }, (_, i) => row(i)));
  const f = fixture(before);
  assert.equal(f.add('new-last-slot').code, 0);
  assert.equal(f.list().output.split('\n').length, 4096);
  const saved = f.files.get(file);
  const rejected = f.add('over-the-limit');
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /too many model profiles/);
  untouched(f, saved);
  assert.equal(f.add('new-last-slot', '--replace', '--context', '4096').code, 0);
  assert.equal(f.list().output.split('\n').length, 4096);
});

test('registration refuses to replace a readable compact UTF-8 file with oversized output', () => {
  const rows = Array.from({ length: 1500 }, (_, i) => row(i, '/fixture/' + '界'.repeat(210)));
  const original = encode(rows);
  assert.ok(Buffer.byteLength(original) < one);
  const pretty = encode([...rows, row('incoming')], true);
  assert.ok(pretty.length < one && Buffer.byteLength(pretty) > one);
  const f = fixture(original);
  assert.equal(f.list().code, 0);
  const refused = f.add('incoming');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /output exceeds 1 MiB/);
  untouched(f, original);
  assert.equal(f.list().output.split('\n').length, rows.length);
});
