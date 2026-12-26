'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state snapshot-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'crouter', 'selection-demo.json');
  const cli = path.join(__dirname, '..', 'lib', 'model-state.js');
  const call = (args, extra = {}, flags = []) => execFileSync(process.execPath, [...flags, cli, ...args],
    {encoding: 'utf8', env: {HOME: dir, XDG_STATE_HOME: dir, ...extra}}).trim().split(' ');
  call(['write-default', 'demo', 'initial', '4096', '512']);
  return {file, call, dir};
}

test('stable limits still allow conditional save', (t) => {
  const {call, file} = fixture(t);
  const values = call(['limits', 'demo', 'initial']);
  assert.deepEqual(values.slice(0, 4), ['4096', '512', '0', '0']);
  call(['write-if-current', 'demo', 'delayed', '2048', '256', values[4]]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).model, 'delayed');
});

for (const next of ['initial', 'other']) {
  test('delayed write cannot undo a concurrent explicit save for ' + next, (t) => {
    const {file, call, dir} = fixture(t);
    const hook = path.join(dir, 'interleave.cjs');
    // Let another ordinary writer commit after reading the record, without changing the read result.
    fs.writeFileSync(hook, `
      const fs = require('node:fs');
      const original = fs.readFileSync;
      fs.readFileSync = function (...args) {
        const value = original.apply(this, args);
        if (args[0] === process.env.RECORD) {
          fs.readFileSync = original;
          require('node:child_process').execFileSync(process.execPath,
            [process.argv[1], 'write-default', 'demo', process.env.NEXT, '2048', '256']);
        }
        return value;
      };
    `);
    const read = ['limits', 'demo', 'initial'];
    const before = call(read);
    const delayed = call(read, {RECORD: file, NEXT: next}, ['--require', hook]);
    const updated = fs.readFileSync(file, 'utf8');
    const saved = JSON.parse(updated);
    assert.deepEqual([saved.model, saved.context_length, saved.max_output_tokens], [next, 2048, 256]);
    assert.notEqual(call(read)[4], before[4]);
    assert.deepEqual(delayed.slice(0, 4), before.slice(0, 4));
    call(['write-if-current', 'demo', 'initial', delayed[0], delayed[1], delayed[4]]);
    assert.equal(fs.readFileSync(file, 'utf8'), updated);
    assert.equal(delayed[4], before[4]);
  });
}
