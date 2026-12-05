// Verification worker. Everything heavy happens here, off the UI thread:
//   spin.wasm   - Spin itself (parses Promela, writes pan.c, replays trails)
//   clang wasm  - compiles pan.c into a WebAssembly verifier, in the browser
//   pan.wasm    - the model-specific verifier Spin generated

import { runWasi } from './wasi.js';
import { parseSource } from './source.js';
import { buildModel } from './model.js';
import { verify } from './engine.js';

const SPIN_URL = new URL('../vendor/spin.wasm', import.meta.url);

//const CLANG_URL = new URL('https://cdn.taventry.com/clang-v1/clang/bundle.js', import.meta.url);
//host large files from cdn to stay under github pages cap
const CLANG_URL = location.hostname === 'achilds.github.io'
          ? new URL('https://cdn.taventry.com/clang-v1/clang/bundle.js')
          : new URL('../vendor/clang/bundle.js', import.meta.url);

// pan.c is pre-ANSI-flavoured C and expects signals and process clocks.
const CFLAGS = [
  '-O0', '-w',
  '-Wno-error=implicit-function-declaration', '-Wno-error=implicit-int',
  '-Wno-error=int-conversion', '-Wno-error=incompatible-pointer-types',
  '-D_WASI_EMULATED_SIGNAL', '-D_WASI_EMULATED_PROCESS_CLOCKS',
];
const LIBS = ['-lwasi-emulated-signal', '-lwasi-emulated-process-clocks'];

let spinModule = null;
let clang = null;
const verifiers = new Map(); // model text + defines -> compiled WebAssembly.Module
const MAX_CACHED = 8;

const post = (id, msg) => self.postMessage({ id, ...msg });

function run(module, argv, fs) {
  let out = '';
  const sink = (s) => {
    out += s;
  };
  let code;
  try {
    code = runWasi(module, { args: argv, fs, stdout: sink, stderr: sink });
  } catch (e) {
    out += `\n[wasm trap] ${e.message || e}`;
    code = -1;
  }
  return { code, out };
}

async function loadSpin() {
  if (!spinModule) {
    const resp = await fetch(SPIN_URL);
    if (!resp.ok) throw new Error(`Could not load spin.wasm (${resp.status})`);
    spinModule = await WebAssembly.compile(await resp.arrayBuffer());
  }
  return spinModule;
}

async function compileVerifier(id, files, defines, key) {
  const cacheKey = defines.join(' ') + '\n' + key;
  if (verifiers.has(cacheKey)) return verifiers.get(cacheKey);

  if (!clang) {
    post(id, { type: 'stage', text: 'Loading the C compiler…' });
    const mod = await import(CLANG_URL.href);
    // Fetch the compiler (about 100 MB, cached by the browser afterwards).
    let lastPct = -1;
    await mod.runClang(null, {}, {
      fetchProgress: ({ totalLength, doneLength }) => {
        const pct = Math.floor((100 * doneLength) / totalLength);
        if (pct === lastPct) return;
        lastPct = pct;
        post(id, { type: 'download', done: doneLength, total: totalLength });
      },
    });
    clang = mod;
    post(id, { type: 'stage', text: 'Compiling the verifier…' });
  }
  let stderr = '';
  const dec = new TextDecoder();
  const capture = (bytes) => {
    if (bytes) stderr += dec.decode(bytes, { stream: true });
  };
  const args = ['clang', ...CFLAGS, ...defines, '-o', 'pan.wasm', 'pan.c', ...LIBS];
  const t0 = performance.now();
  let tree;
  try {
    tree = await clang.runClang(args, { ...files }, { stdout: capture, stderr: capture });
  } catch (e) {
    post(id, { type: 'log', title: args.join(' '), text: stderr || String(e) });
    throw new Error('Compiling the verifier failed:\n' + (stderr.trim() || e.message || e));
  }
  const bytes = tree['pan.wasm'];
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('The C compiler produced no pan.wasm.\n' + stderr);
  }
  const module = await WebAssembly.compile(bytes);
  post(id, {
    type: 'log',
    title: args.join(' '),
    text: `${stderr.trim() ? stderr.trim() + '\n' : ''}pan.wasm: ${bytes.length} bytes, ${((performance.now() - t0) / 1000).toFixed(1)}s`,
  });
  if (verifiers.size >= MAX_CACHED) verifiers.delete(verifiers.keys().next().value);
  verifiers.set(cacheKey, module);
  return module;
}

self.onmessage = async ({ data }) => {
  const { id, source } = data;
  try {
    const model = buildModel(parseSource(source));
    if (!model.states.length) throw new Error('The diagram has no connections, so there is nothing to check.');
    const spin = await loadSpin();
    const deps = {
      spin: (args, fs) => run(spin, ['spin', ...args], fs),
      pan: (verifier, args, fs) => run(verifier, ['pan', ...args], fs),
      compile: (files, defines, key) => compileVerifier(id, files, defines, key),
    };
    await verify(model, deps, (ev) => post(id, ev));
    post(id, { type: 'done' });
  } catch (e) {
    post(id, { type: 'error', message: e.message || String(e) });
  }
};
