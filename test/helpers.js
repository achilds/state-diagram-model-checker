// Shared Spin (wasm32-wasi) and YoWASP Clang helpers for Node tests.

import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { MemFS, runWasi } from '../src/wasi.js';
import { MODEL_FILE } from '../src/model.js';

const SPIN_WASM_PATH = fileURLToPath(new URL('../vendor/spin.wasm', import.meta.url));
const CLANG_BUNDLE_URL = new URL('../vendor/clang/bundle.js', import.meta.url);

const CFLAGS = [
  '-O0', '-w',
  '-Wno-error=implicit-function-declaration', '-Wno-error=implicit-int',
  '-Wno-error=int-conversion', '-Wno-error=incompatible-pointer-types',
  '-D_WASI_EMULATED_SIGNAL', '-D_WASI_EMULATED_PROCESS_CLOCKS',
];
const LIBS = ['-lwasi-emulated-signal', '-lwasi-emulated-process-clocks'];

let spinModulePromise = null;
let clangModPromise = null;
const verifierCache = new Map();

export async function getSpinModule() {
  if (!spinModulePromise) {
    const bytes = fs.readFileSync(SPIN_WASM_PATH);
    spinModulePromise = WebAssembly.compile(bytes);
  }
  return spinModulePromise;
}

export function runWasiModule(module, argv, mfs = new MemFS()) {
  let out = '';
  const sink = (s) => {
    out += s;
  };
  let code;
  try {
    code = runWasi(module, { args: argv, fs: mfs, stdout: sink, stderr: sink });
  } catch (e) {
    out += `\n[wasm trap] ${e.message || e}`;
    code = -1;
  }
  return { code, out, fs: mfs };
}

/** Run `spin -a model.pml` on Promela source text and return { ok, code, out, fs }. */
export async function spinGenerate(promela) {
  const spin = await getSpinModule();
  const mfs = new MemFS();
  mfs.write(MODEL_FILE, promela);
  const { code, out } = runWasiModule(spin, ['spin', '-a', MODEL_FILE], mfs);
  const ok = code === 0 && mfs.has('pan.c') && !/\bError:|syntax error/i.test(out);
  return { ok, code, out, fs: mfs };
}

export async function assertSpinAccepts(promela, label = 'model') {
  const res = await spinGenerate(promela);
  assert.equal(res.ok, true, `Spin rejected ${label}:\n${res.out}\n--- Promela ---\n${promela}`);
  return res;
}

/** Create engine.js-compatible { spin, pan, compile } backed by spin.wasm + vendor/clang. */
export async function createWasmDeps() {
  const spin = await getSpinModule();
  if (!clangModPromise) {
    clangModPromise = import(CLANG_BUNDLE_URL.href);
  }
  const clang = await clangModPromise;

  return {
    spin: (args, mfs) => runWasiModule(spin, ['spin', ...args], mfs),
    pan: (verifier, args, mfs) => runWasiModule(verifier, ['pan', ...args], mfs),
    compile: async (files, defines, key) => {
      const cacheKey = defines.join(' ') + '\n' + key;
      if (verifierCache.has(cacheKey)) return verifierCache.get(cacheKey);
      let stderr = '';
      const dec = new TextDecoder();
      const capture = (bytes) => {
        if (bytes) stderr += dec.decode(bytes, { stream: true });
      };
      const args = ['clang', ...CFLAGS, ...defines, '-o', 'pan.wasm', 'pan.c', ...LIBS];
      const tree = await clang.runClang(args, { ...files }, { stdout: capture, stderr: capture });
      const bytes = tree['pan.wasm'];
      assert.ok(bytes instanceof Uint8Array, `Clang produced no pan.wasm:\n${stderr}`);
      const mod = await WebAssembly.compile(bytes);
      verifierCache.set(cacheKey, mod);
      return mod;
    },
  };
}
