// Minimal WASI (preview1) host with an in-memory filesystem.
// Just enough to run spin.wasm and the pan.wasm verifiers it generates,
// in a browser worker or in node. One flat directory, preopened as ".".

const ESUCCESS = 0, EBADF = 8, EEXIST = 20, EINVAL = 28, EISDIR = 31, ENOENT = 44, ENOSYS = 52;
const FT_CHAR = 2, FT_DIR = 3, FT_FILE = 4;
const O_CREAT = 1, O_DIRECTORY = 2, O_EXCL = 4, O_TRUNC = 8;
const FDFLAG_APPEND = 1;

export class WasiExit extends Error {
  constructor(code) {
    super(`exit(${code})`);
    this.code = code;
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** In-memory flat filesystem: name -> { buf: Uint8Array, size: number }. */
export class MemFS {
  constructor() {
    this.files = new Map();
  }
  static norm(path) {
    const parts = [];
    for (const p of path.split('/')) {
      if (p === '' || p === '.') continue;
      if (p === '..') parts.pop();
      else parts.push(p);
    }
    return parts.join('/');
  }
  write(path, data) {
    const bytes = typeof data === 'string' ? enc.encode(data) : new Uint8Array(data);
    this.files.set(MemFS.norm(path), { buf: bytes, size: bytes.length });
  }
  has(path) {
    return this.files.has(MemFS.norm(path));
  }
  read(path) {
    const f = this.files.get(MemFS.norm(path));
    return f ? f.buf.subarray(0, f.size) : null;
  }
  readText(path) {
    const b = this.read(path);
    return b ? dec.decode(b) : null;
  }
  remove(path) {
    return this.files.delete(MemFS.norm(path));
  }
  list() {
    return [...this.files.keys()];
  }
}

function fileWrite(file, pos, bytes) {
  const end = pos + bytes.length;
  if (end > file.buf.length) {
    const grown = new Uint8Array(Math.max(end, file.buf.length * 2, 1024));
    grown.set(file.buf.subarray(0, file.size));
    file.buf = grown;
  }
  if (pos > file.size) file.buf.fill(0, file.size, pos);
  file.buf.set(bytes, pos);
  if (end > file.size) file.size = end;
}

/**
 * Run a WASI command module to completion.
 * @param {WebAssembly.Module} module
 * @param {{args: string[], fs: MemFS, stdout?: (s: string) => void, stderr?: (s: string) => void}} opts
 * @returns {number} exit code
 */
export function runWasi(module, { args, fs, stdout = () => {}, stderr = () => {} }) {
  let memory;
  const view = () => new DataView(memory.buffer);
  const u8 = () => new Uint8Array(memory.buffer);
  const str = (ptr, len) => dec.decode(u8().subarray(ptr, ptr + len));

  const outDec = [null, new TextDecoder(), new TextDecoder()];
  const sinks = [null, stdout, stderr];

  // fd table: 0-2 stdio, 3 preopened dir
  const fds = [{ type: 'stdin' }, { type: 'out', n: 1 }, { type: 'out', n: 2 }, { type: 'dir' }];
  const getFd = (fd) => fds[fd] || null;
  const argv = args.map((a) => enc.encode(a + '\0'));

  const writeFilestat = (ptr, filetype, size) => {
    const v = view();
    for (let i = 0; i < 64; i += 8) v.setBigUint64(ptr + i, 0n, true);
    v.setUint8(ptr + 16, filetype);
    v.setBigUint64(ptr + 24, 1n, true);
    v.setBigUint64(ptr + 32, BigInt(size), true);
  };

  const iovecs = (iovs, n) => {
    const v = view();
    const out = [];
    for (let i = 0; i < n; i++) {
      out.push([v.getUint32(iovs + i * 8, true), v.getUint32(iovs + i * 8 + 4, true)]);
    }
    return out;
  };

  const impl = {
    args_sizes_get(argcPtr, sizePtr) {
      const v = view();
      v.setUint32(argcPtr, argv.length, true);
      v.setUint32(sizePtr, argv.reduce((n, a) => n + a.length, 0), true);
      return ESUCCESS;
    },
    args_get(argvPtr, bufPtr) {
      for (const a of argv) {
        view().setUint32(argvPtr, bufPtr, true);
        u8().set(a, bufPtr);
        argvPtr += 4;
        bufPtr += a.length;
      }
      return ESUCCESS;
    },
    environ_sizes_get(countPtr, sizePtr) {
      const v = view();
      v.setUint32(countPtr, 0, true);
      v.setUint32(sizePtr, 0, true);
      return ESUCCESS;
    },
    environ_get() {
      return ESUCCESS;
    },
    clock_res_get(id, ptr) {
      view().setBigUint64(ptr, 1000000n, true);
      return ESUCCESS;
    },
    clock_time_get(id, precision, ptr) {
      const ms = id === 0 ? Date.now() : performance.now();
      view().setBigUint64(ptr, BigInt(Math.round(ms * 1e6)), true);
      return ESUCCESS;
    },
    random_get(ptr, len) {
      const b = u8().subarray(ptr, ptr + len);
      for (let i = 0; i < len; i++) b[i] = (Math.random() * 256) | 0;
      return ESUCCESS;
    },
    sched_yield() {
      return ESUCCESS;
    },
    proc_exit(code) {
      throw new WasiExit(code);
    },

    fd_prestat_get(fd, ptr) {
      if (fd !== 3) return EBADF;
      const v = view();
      v.setUint8(ptr, 0);
      v.setUint32(ptr + 4, 1, true);
      return ESUCCESS;
    },
    fd_prestat_dir_name(fd, ptr, len) {
      if (fd !== 3) return EBADF;
      u8().set(enc.encode('.').subarray(0, len), ptr);
      return ESUCCESS;
    },
    fd_fdstat_get(fd, ptr) {
      const f = getFd(fd);
      if (!f) return EBADF;
      const v = view();
      v.setUint8(ptr, f.type === 'file' ? FT_FILE : f.type === 'dir' ? FT_DIR : FT_CHAR);
      v.setUint8(ptr + 1, 0);
      v.setUint16(ptr + 2, f.append ? FDFLAG_APPEND : 0, true);
      v.setUint32(ptr + 4, 0, true);
      v.setBigUint64(ptr + 8, 0xffffffffffffffffn, true);
      v.setBigUint64(ptr + 16, 0xffffffffffffffffn, true);
      return ESUCCESS;
    },
    fd_fdstat_set_flags() {
      return ESUCCESS;
    },
    fd_filestat_get(fd, ptr) {
      const f = getFd(fd);
      if (!f) return EBADF;
      if (f.type === 'file') writeFilestat(ptr, FT_FILE, f.file.size);
      else writeFilestat(ptr, f.type === 'dir' ? FT_DIR : FT_CHAR, 0);
      return ESUCCESS;
    },
    fd_close(fd) {
      if (!getFd(fd)) return EBADF;
      if (fd > 3) fds[fd] = null;
      return ESUCCESS;
    },
    fd_sync() {
      return ESUCCESS;
    },
    fd_datasync() {
      return ESUCCESS;
    },
    fd_seek(fd, offset, whence, newPtr) {
      const f = getFd(fd);
      if (!f) return EBADF;
      if (f.type !== 'file') return EINVAL;
      const base = whence === 0 ? 0 : whence === 1 ? f.pos : f.file.size;
      const pos = base + Number(offset);
      if (pos < 0) return EINVAL;
      f.pos = pos;
      view().setBigUint64(newPtr, BigInt(pos), true);
      return ESUCCESS;
    },
    fd_tell(fd, ptr) {
      const f = getFd(fd);
      if (!f || f.type !== 'file') return EBADF;
      view().setBigUint64(ptr, BigInt(f.pos), true);
      return ESUCCESS;
    },
    fd_write(fd, iovs, iovsLen, nwrittenPtr) {
      const f = getFd(fd);
      if (!f) return EBADF;
      let total = 0;
      for (const [ptr, len] of iovecs(iovs, iovsLen)) {
        if (len === 0) continue;
        const chunk = u8().subarray(ptr, ptr + len);
        if (f.type === 'out') {
          sinks[f.n](outDec[f.n].decode(chunk, { stream: true }));
        } else if (f.type === 'file') {
          if (f.append) f.pos = f.file.size;
          fileWrite(f.file, f.pos, chunk);
          f.pos += len;
        } else {
          return EBADF;
        }
        total += len;
      }
      view().setUint32(nwrittenPtr, total, true);
      return ESUCCESS;
    },
    fd_read(fd, iovs, iovsLen, nreadPtr) {
      const f = getFd(fd);
      if (!f) return EBADF;
      let total = 0;
      if (f.type === 'file') {
        for (const [ptr, len] of iovecs(iovs, iovsLen)) {
          const n = Math.min(len, f.file.size - f.pos);
          if (n <= 0) break;
          u8().set(f.file.buf.subarray(f.pos, f.pos + n), ptr);
          f.pos += n;
          total += n;
        }
      } else if (f.type !== 'stdin') {
        return EBADF;
      }
      view().setUint32(nreadPtr, total, true);
      return ESUCCESS;
    },
    fd_readdir(fd, buf, len, cookie, usedPtr) {
      view().setUint32(usedPtr, 0, true);
      return ESUCCESS;
    },

    path_open(dirfd, dirflags, pathPtr, pathLen, oflags, rightsBase, rightsInh, fdflags, fdPtr) {
      if (dirfd !== 3) return EBADF;
      const name = MemFS.norm(str(pathPtr, pathLen));
      let entry;
      if (name === '') {
        entry = { type: 'dir' };
      } else {
        if (oflags & O_DIRECTORY) return ENOENT;
        let file = fs.files.get(name);
        if (file && oflags & O_CREAT && oflags & O_EXCL) return EEXIST;
        if (!file) {
          if (!(oflags & O_CREAT)) return ENOENT;
          file = { buf: new Uint8Array(0), size: 0 };
          fs.files.set(name, file);
        }
        if (oflags & O_TRUNC) file.size = 0;
        entry = { type: 'file', file, pos: 0, append: !!(fdflags & FDFLAG_APPEND) };
      }
      let fd = 4;
      while (fds[fd]) fd++;
      fds[fd] = entry;
      view().setUint32(fdPtr, fd, true);
      return ESUCCESS;
    },
    path_filestat_get(dirfd, flags, pathPtr, pathLen, ptr) {
      const name = MemFS.norm(str(pathPtr, pathLen));
      if (name === '') {
        writeFilestat(ptr, FT_DIR, 0);
        return ESUCCESS;
      }
      const file = fs.files.get(name);
      if (!file) return ENOENT;
      writeFilestat(ptr, FT_FILE, file.size);
      return ESUCCESS;
    },
    path_unlink_file(dirfd, pathPtr, pathLen) {
      return fs.files.delete(MemFS.norm(str(pathPtr, pathLen))) ? ESUCCESS : ENOENT;
    },
    path_rename(oldFd, oldPtr, oldLen, newFd, newPtr, newLen) {
      const from = MemFS.norm(str(oldPtr, oldLen));
      const file = fs.files.get(from);
      if (!file) return ENOENT;
      fs.files.delete(from);
      fs.files.set(MemFS.norm(str(newPtr, newLen)), file);
      return ESUCCESS;
    },
    path_create_directory() {
      return ENOSYS;
    },
    path_remove_directory(dirfd, pathPtr, pathLen) {
      return fs.files.has(MemFS.norm(str(pathPtr, pathLen))) ? EISDIR : ENOENT;
    },
    poll_oneoff(inPtr, outPtr, n, neventsPtr) {
      view().setUint32(neventsPtr, 0, true);
      return ESUCCESS;
    },
  };

  // Anything the module imports that we do not implement reports ENOSYS.
  const wasiImports = {};
  for (const imp of WebAssembly.Module.imports(module)) {
    if (imp.kind !== 'function') continue;
    if (imp.module === 'wasi_snapshot_preview1') {
      wasiImports[imp.name] = impl[imp.name] || (() => ENOSYS);
    }
  }

  const instance = new WebAssembly.Instance(module, { wasi_snapshot_preview1: wasiImports });
  memory = instance.exports.memory;
  let code = 0;
  try {
    instance.exports._start();
  } catch (e) {
    if (e instanceof WasiExit) code = e.code;
    else throw e;
  } finally {
    for (const n of [1, 2]) {
      const tail = outDec[n].decode();
      if (tail) sinks[n](tail);
    }
  }
  return code;
}
