/* Force-included into every Spin source file when building for wasm32-wasi.
 * WASI has no subprocesses, so Spin's calls to system() are redirected to a
 * shim (see wasi_compat.c) that only knows how to "preprocess" a model. */
#ifndef SPIN_WASI_COMPAT_H
#define SPIN_WASI_COMPAT_H

int spin_wasi_system(const char *cmd);
#define system(x) spin_wasi_system(x)

#endif
