import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MemFS, WasiExit, runWasi } from '../src/wasi.js';
import { getSpinModule, runWasiModule } from './helpers.js';

describe('MemFS', () => {
  test('normalizes relative paths, dots, and parent segments', () => {
    assert.equal(MemFS.norm('./model.pml'), 'model.pml');
    assert.equal(MemFS.norm('/a/b/../c/./file.txt'), 'a/c/file.txt');
    assert.equal(MemFS.norm('.'), '');
    assert.equal(MemFS.norm(''), '');
  });

  test('writes, reads, lists, and removes text and binary files', () => {
    const fs = new MemFS();
    assert.equal(fs.has('foo.txt'), false);
    assert.equal(fs.read('foo.txt'), null);
    assert.equal(fs.readText('foo.txt'), null);

    fs.write('./foo.txt', 'hello spin');
    assert.equal(fs.has('foo.txt'), true);
    assert.equal(fs.readText('foo.txt'), 'hello spin');

    const raw = new Uint8Array([1, 2, 3, 255]);
    fs.write('bin.dat', raw);
    assert.deepEqual([...fs.read('bin.dat')], [1, 2, 3, 255]);
    assert.deepEqual(fs.list().sort(), ['bin.dat', 'foo.txt']);

    assert.equal(fs.remove('./foo.txt'), true);
    assert.equal(fs.has('foo.txt'), false);
    assert.equal(fs.remove('foo.txt'), false);
  });
});

describe('WASI host with spin.wasm', () => {
  test('WasiExit stores exit status code', () => {
    const err = new WasiExit(42);
    assert.equal(err.code, 42);
    assert.match(err.message, /42/);
  });

  test('runs spin -V and captures stdout', async () => {
    const spin = await getSpinModule();
    const { code, out } = runWasiModule(spin, ['spin', '-V']);
    assert.equal(code, 0);
    assert.match(out, /Spin Version/i);
  });

  test('reports missing input file cleanly via WASI ENOENT', async () => {
    const spin = await getSpinModule();
    const fs = new MemFS();
    let out = '';
    const code = runWasi(spin, {
      args: ['spin', '-a', 'nonexistent.pml'],
      fs,
      stdout: (s) => { out += s; },
      stderr: (s) => { out += s; },
    });
    assert.notEqual(code, 0);
    assert.equal(fs.has('pan.c'), false);
    assert.match(out, /nonexistent\.pml/);
  });

  test('writes pan.* files into MemFS when generating a verifier', async () => {
    const spin = await getSpinModule();
    const fs = new MemFS();
    fs.write('model.pml', 'active proctype p() { skip }\n');
    const { code } = runWasiModule(spin, ['spin', '-a', 'model.pml'], fs);
    assert.equal(code, 0);
    for (const f of ['pan.c', 'pan.h', 'pan.m', 'pan.t', 'pan.b']) {
      assert.equal(fs.has(f), true, `expected ${f} to exist in MemFS`);
      assert.ok(fs.read(f).length > 0, `expected ${f} to be non-empty`);
    }
  });
});
