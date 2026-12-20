/**
 * Verified immutable execution of a digest-pinned file. Dependency-free on purpose: the Loop effect
 * executor (src/effect-executor.js) and the Anchor runner (src/loops.js runAnchor) both go through here.
 *
 * Separation of Authority (NVIDIA Control 1): the bytes that were hashed are the bytes that run. The file is
 * refused when it is a symlink or not a regular file, read once in memory with a bounded size, verified
 * against the pinned SHA-256, written to a private mkdtemp directory (0700) as a read-only (0500) copy, and
 * THAT copy is executed — nothing re-opens the original path, so replacing it after hashing cannot change
 * what runs. The child gets a fixed environment (never the parent's PATH / NODE_ENV) and no shell.
 */
import { spawn } from 'child_process';
import { constants as fsConstants } from 'fs';
import { createHash } from 'crypto';
import { chmodSync, closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

export const FIXED_CHILD_ENV = Object.freeze({ PATH: '/usr/bin:/bin', NODE_ENV: 'production' });
export const MAX_VERIFIED_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** An execution refusal/failure. `dispatchProvenAbsent` marks errors raised before any child existed. */
export class VerifiedExecError extends Error {
  constructor(code, message, props = {}) {
    super(message);
    this.name = 'VerifiedExecError';
    this.code = code;
    Object.assign(this, props);
  }
}

/**
 * Reads exactly the bytes of a regular, non-symlink file at most `maxBytes` long and verifies their
 * SHA-256 against `digest`. Every refusal here happens before anything is spawned.
 * @returns {Buffer} the verified bytes
 */
export function readVerifiedBytes(path, { digest, maxBytes = MAX_VERIFIED_FILE_BYTES, label = 'file' } = {}) {
  const refuse = (code, detail) => { throw new VerifiedExecError(code, `${label} "${path}" ${detail}`, { dispatchProvenAbsent: true }); };
  let lst;
  try { lst = lstatSync(path); } catch { refuse('EXEC_FILE_MISSING', 'does not exist or is not readable'); }
  if (lst.isSymbolicLink()) refuse('EXEC_FILE_SYMLINK', 'is a symlink');
  if (!lst.isFile()) refuse('EXEC_FILE_NOT_REGULAR', 'is not a regular file');
  if (lst.size > maxBytes) refuse('EXEC_FILE_TOO_LARGE', `is ${lst.size} bytes (limit ${maxBytes})`);
  const buf = Buffer.alloc(maxBytes + 1);
  let total = 0;
  let fd = null;
  try {
    // O_NOFOLLOW: even a path swapped for a symlink between lstat and open is refused rather than followed.
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) refuse('EXEC_FILE_NOT_REGULAR', 'is not a regular file');
    if (st.size > maxBytes) refuse('EXEC_FILE_TOO_LARGE', `is ${st.size} bytes (limit ${maxBytes})`);
    for (;;) {
      const n = readSync(fd, buf, total, buf.length - total, total);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) refuse('EXEC_FILE_TOO_LARGE', `exceeds ${maxBytes} bytes while reading`);
    }
  } finally {
    if (fd !== null) closeSync(fd);
  }
  const bytes = buf.subarray(0, total);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== digest) {
    throw new VerifiedExecError('EXEC_DIGEST_MISMATCH', `${label} "${path}" on-disk digest ${actual} != pinned ${digest}`, { dispatchProvenAbsent: true });
  }
  return Buffer.from(bytes);
}

function killGroup(child) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  try { child.kill('SIGKILL'); } catch {}
}

/**
 * Runs the verified bytes of `path` with `args` in a fixed environment, as the leader of its own process
 * group, so an abort or timeout tears down the whole subtree. Resolves `{ ok, exitCode, stdout, stderr }`
 * on exit 0; rejects with a VerifiedExecError otherwise:
 *   EXEC_TIMEOUT / EXEC_ABORTED     childSettled: false (killed, but what it did is of unknown outcome)
 *   EXEC_OUTPUT_TOO_LARGE           childSettled: true
 *   EXEC_FAILED (exit code)         childSettled: true
 *   EXEC_SPAWN_FAILED               dispatchProvenAbsent: true (no child was ever created)
 */
export async function runVerifiedFile({
  path, digest, args = [], cwd = undefined, timeoutMs, signal = null, maxBuffer = MAX_OUTPUT_BYTES,
  maxBytes = MAX_VERIFIED_FILE_BYTES, label = 'file',
} = {}) {
  if (signal?.aborted) {
    throw new VerifiedExecError('EXEC_ABORTED', `${label} "${path}" was aborted before it started`, { childSettled: false });
  }
  const bytes = readVerifiedBytes(path, { digest, maxBytes, label });
  const dir = mkdtempSync(join(tmpdir(), 'synapse-verified-')); // created 0700
  const copy = join(dir, 'program');
  try {
    writeFileSync(copy, bytes, { mode: 0o500 });
    chmodSync(copy, 0o500);
    return await new Promise((resolve, reject) => {
      const fail = (code, message, props) => reject(new VerifiedExecError(code, `${label} "${path}" ${message}`, props));
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let timer = null;
      let child = null;
      const onAbort = () => {
        if (settled) return;
        aborted = true;
        killGroup(child);
      };
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        fn();
      };
      let exitCode = null;
      let exitSignal = null;
      let spawnError = null;
      let overflow = false;
      let outBytes = 0;
      let errBytes = 0;
      const out = [];
      const err = [];
      try {
        // Plain spawn (not execFile): with `detached` the child leads its own process group, which execFile's
        // option normalisation drops on this Node line — and the group is what makes teardown complete.
        child = spawn(copy, args, {
          cwd,
          env: FIXED_CHILD_ENV,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
      } catch (spawnErr) {
        return finish(() => fail('EXEC_SPAWN_FAILED', `could not be started (${spawnErr.message})`, { dispatchProvenAbsent: true }));
      }
      const collect = (chunks, counter) => (chunk) => {
        if (counter.n + chunk.length > maxBuffer) {
          if (!overflow) { overflow = true; killGroup(child); }
          return;
        }
        counter.n += chunk.length;
        chunks.push(chunk);
      };
      child.stdout.on('data', collect(out, { n: 0 }));
      child.stderr.on('data', collect(err, { n: 0 }));
      child.on('error', (e) => { spawnError = e; });
      child.on('close', (code, sig) => {
        exitCode = code;
        exitSignal = sig;
        const stderr = Buffer.concat(err).toString('utf8');
        if (timedOut) return finish(() => fail('EXEC_TIMEOUT', `did not exit within ${timeoutMs} ms`, { childSettled: false }));
        if (aborted) return finish(() => fail('EXEC_ABORTED', 'was aborted', { childSettled: false }));
        if (overflow) return finish(() => fail('EXEC_OUTPUT_TOO_LARGE', `produced more than ${maxBuffer} bytes on one stream`, { childSettled: true }));
        if (spawnError) {
          if (spawnError.code === 'ENOENT' || spawnError.code === 'EACCES') {
            return finish(() => fail('EXEC_SPAWN_FAILED', `could not be started (${spawnError.code})`, { dispatchProvenAbsent: true }));
          }
          return finish(() => fail('EXEC_FAILED', `failed: ${spawnError.message}`, { childSettled: false }));
        }
        if (exitCode === 0) return finish(() => resolve({ ok: true, exitCode: 0, stdout: Buffer.concat(out).toString('utf8'), stderr }));
        if (typeof exitCode === 'number') {
          const tail = stderr.trim().slice(-300);
          return finish(() => fail('EXEC_FAILED', `failed: exit code ${exitCode}${tail ? ` (${tail})` : ''}`, { childSettled: true }));
        }
        finish(() => fail('EXEC_FAILED', `failed: killed by ${exitSignal || 'a signal'}`, { childSettled: false }));
      });
      timer = setTimeout(() => { timedOut = true; killGroup(child); }, Math.max(100, Number(timeoutMs) || 180_000));
      timer.unref?.();
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  } finally {
    try { chmodSync(copy, 0o700); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}
