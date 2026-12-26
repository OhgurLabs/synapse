// Process sandbox — isolation, resource limits, and monitoring for agent child processes.
// Process isolation with resource limits (#8). Zero external dependencies.
//
// Features:
//   - Output buffer cap: prevents OOM from runaway agent stdout/stderr
//   - Concurrent process limit: prevents resource exhaustion
//   - Environment filtering: strips sensitive env vars from child processes
//   - Global process registry: tracks all active agent processes for monitoring
//   - Graceful cleanup: SIGTERM → grace → SIGKILL on all tracked processes

import { spawn, execFileSync } from 'child_process';
import { StringDecoder } from 'node:string_decoder';

let _cachedSandboxCaps = null;

/**
 * Phase 1B.3: Detect host enforcement capability for per-child resource limits.
 * Never fakes enforcement with shell ulimit strings; requires real `prlimit` on child PID.
 */
export function detectSandboxCapabilities({ forceRefresh = false } = {}) {
  if (_cachedSandboxCaps && !forceRefresh) return _cachedSandboxCaps;
  let prlimitPath = null;
  if (process.platform === 'linux') {
    for (const candidate of ['/usr/bin/prlimit', '/bin/prlimit']) {
      if (existsSync(candidate)) { prlimitPath = candidate; break; }
    }
    if (!prlimitPath) {
      try {
        const found = execFileSync('which', ['prlimit'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (found) prlimitPath = found;
      } catch { /* not found */ }
    }
  }
  _cachedSandboxCaps = {
    supported: Boolean(prlimitPath),
    backend: prlimitPath ? 'prlimit' : null,
    prlimitPath,
    limits: prlimitPath ? [...SUPPORTED_SANDBOX_LIMIT_KEYS] : [],
  };
  return _cachedSandboxCaps;
}

export const SUPPORTED_SANDBOX_LIMIT_KEYS = ['maxMemoryMb', 'maxCpuSeconds'];

/**
 * Validate per-child sandboxLimits against the keys actually enforced by prlimit.
 * Rejects cosmetic/unenforced keys such as maxCpuPercent.
 */
export function validateSandboxLimits(limits) {
  if (limits === null || limits === undefined) {
    return { valid: true, normalized: null, unsupportedKeys: [] };
  }
  if (typeof limits !== 'object' || Array.isArray(limits)) {
    return { valid: false, error: 'sandboxLimits must be a plain object or null', unsupportedKeys: [] };
  }
  const unsupportedKeys = [];
  const normalized = {};
  for (const [key, rawVal] of Object.entries(limits)) {
    if (!SUPPORTED_SANDBOX_LIMIT_KEYS.includes(key)) {
      unsupportedKeys.push(key);
      continue;
    }
    if (rawVal === null || rawVal === undefined) continue;
    const num = Number(rawVal);
    if (!Number.isFinite(num) || num <= 0) {
      return { valid: false, error: `sandboxLimits.${key} must be a positive number`, unsupportedKeys: [] };
    }
    normalized[key] = num;
  }
  if (unsupportedKeys.length > 0) {
    return {
      valid: false,
      error: `Unsupported sandboxLimits key(s): ${unsupportedKeys.join(', ')}. Supported keys: ${SUPPORTED_SANDBOX_LIMIT_KEYS.join(', ')}`,
      unsupportedKeys,
    };
  }
  return { valid: true, normalized: Object.keys(normalized).length > 0 ? normalized : null, unsupportedKeys: [] };
}

/**
 * Shape (cmd, args) to apply real child-PID prlimit enforcement when sandboxLimits
 * are configured. Used by BOTH ProcessSandbox.spawn and CliAgent._sendDirectOnce.
 */
export function buildPrlimitSpawn(cmd, args, sandboxLimits, { caps = detectSandboxCapabilities() } = {}) {
  const effectiveArgs = Array.isArray(args) ? [...args] : [];
  if (!sandboxLimits || typeof sandboxLimits !== 'object') {
    return { cmd, args: effectiveArgs, applied: false };
  }
  const check = validateSandboxLimits(sandboxLimits);
  if (!check.valid) {
    const err = new Error(check.error);
    err.code = 'SANDBOX_LIMITS_UNSUPPORTED';
    throw err;
  }
  const limits = check.normalized;
  if (!limits) {
    return { cmd, args: effectiveArgs, applied: false };
  }
  const prArgs = [];
  if (limits.maxMemoryMb > 0) {
    const bytes = Math.floor(limits.maxMemoryMb * 1024 * 1024);
    prArgs.push(`--as=${bytes}`);
  }
  if (limits.maxCpuSeconds > 0) {
    prArgs.push(`--cpu=${Math.floor(limits.maxCpuSeconds)}`);
  }
  if (prArgs.length === 0) {
    return { cmd, args: effectiveArgs, applied: false };
  }
  if (!caps?.supported || !caps?.prlimitPath) {
    const err = new Error('Sandbox limits configured but host lacks prlimit/cgroup enforcement');
    err.code = 'SANDBOX_LIMITS_UNSUPPORTED';
    throw err;
  }
  return {
    cmd: caps.prlimitPath,
    args: [...prArgs, '--', cmd, ...effectiveArgs],
    applied: true,
  };
}
import { existsSync, readFileSync, readdirSync, mkdtempSync, rmSync, lstatSync, openSync, writeSync, closeSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID, randomBytes } from 'crypto';
import { createLogger } from './logger.js';

/**
 * Write UTF-8/Buffer content to a mode-0600 temp file and return a read-only
 * fd suitable for passing as `stdio[0]` to `child_process.spawn`. Keeps large
 * prompts out of argv (avoiding Linux MAX_ARG_STRLEN E2BIG), avoids shell
 * invocation/injection, and avoids Node pipe EBADF issues on bun-based CLIs.
 *
 * Caller should call `closeFd()` in a `finally` block right after spawn()
 * returns (the child holds its dup'd fd), and `cleanup()` on close/error/throw.
 */
export function createStdinTempFile(content, baseDir = tmpdir()) {
  const dir = baseDir || tmpdir();
  const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
  const filePath = join(dir, `synapse-stdin-${process.pid}-${randomBytes(12).toString('hex')}`);
  const writeFd = openSync(filePath, 'wx', 0o600);
  try {
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(writeFd, data, offset, data.length - offset);
    }
  } catch (err) {
    try { closeSync(writeFd); } catch { /* ignore */ }
    try { unlinkSync(filePath); } catch { /* ignore */ }
    throw err;
  }
  try { closeSync(writeFd); } catch { /* ignore */ }

  let readFd = null;
  let cleaned = false;
  try {
    readFd = openSync(filePath, 'r');
  } catch (err) {
    try { unlinkSync(filePath); } catch { /* ignore */ }
    throw err;
  }

  const closeFd = () => {
    if (readFd === null) return;
    const fd = readFd;
    readFd = null;
    try { closeSync(fd); } catch { /* ignore */ }
  };

  const cleanup = () => {
    closeFd();
    if (cleaned) return;
    cleaned = true;
    try { unlinkSync(filePath); } catch { /* ignore */ }
  };

  return { filePath, fd: readFd, closeFd, cleanup };
}

export const STALE_TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const STALE_TMP_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const STALE_TMP_PREFIXES = ['synapse-run-', 'visual-check-', 'synapse-stdin-'];

/**
 * Best-effort sweep of stale (> maxAgeMs) `synapse-run-*` and `visual-check-*`
 * directories and `synapse-stdin-*` regular files under `tmpRoot`. Never
 * deletes symlinks, < maxAgeMs entries, non-matching entries, or any path
 * listed in `activeDirs`.
 */
export function sweepStaleTempDirs({
  tmpRoot = tmpdir(),
  maxAgeMs = STALE_TMP_MAX_AGE_MS,
  now = Date.now(),
  activeDirs = null,
} = {}) {
  const removed = [];
  const skipped = [];
  if (!tmpRoot || !existsSync(tmpRoot)) return { removed, skipped };

  const activeSet = new Set();
  if (activeDirs) {
    for (const d of activeDirs) {
      if (d) activeSet.add(String(d));
    }
  }

  let entries = [];
  try {
    entries = readdirSync(tmpRoot);
  } catch {
    return { removed, skipped };
  }

  const cutoff = now - maxAgeMs;
  for (const name of entries) {
    if (!STALE_TMP_PREFIXES.some(prefix => name.startsWith(prefix))) continue;
    const fullPath = join(tmpRoot, name);
    if (activeSet.has(fullPath)) {
      skipped.push(fullPath);
      continue;
    }
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) continue;
      const isStdinFile = name.startsWith('synapse-stdin-');
      if (isStdinFile ? !st.isFile() : !st.isDirectory()) continue;
      const mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : now;
      if (mtimeMs >= cutoff) {
        skipped.push(fullPath);
        continue;
      }
      if (isStdinFile) {
        unlinkSync(fullPath);
      } else {
        rmSync(fullPath, { recursive: true, force: true });
      }
      removed.push(fullPath);
    } catch {
      skipped.push(fullPath);
    }
  }
  return { removed, skipped };
}
import {
  ATTEMPT_ID_ENV,
  SANDBOX_OWNER_ENV,
  buildOmpDaemonEnv,
  getProcessAncestors,
  isOwnerAlive,
  parseProcStat,
  prepareContainedSpawn,
  readProcessStartTime as containmentReadProcessStartTime,
  reapEscapedDescendants,
} from './containment.js';

const log = createLogger('sandbox');

export function readProcessStartTime(pid, readFile = readFileSync) {
  return containmentReadProcessStartTime(pid, readFile);
}

export function isSandboxOwnerAlive(owner, options = {}) {
  return isOwnerAlive(owner, { readStartTime: readProcessStartTime, ...options });
}

// ─── Sensitive env var patterns to strip from child processes ──────────
const DEFAULT_ENV_DENY = [
  /^SYNAPSE_AUTH/i,
  /^AWS_/i,
  /^AZURE_/i,
  /^GCP_/i,
  /^GOOGLE_APPLICATION_CREDENTIALS$/i,
  /^DATABASE_URL$/i,
  /^DB_/i,
  /^REDIS_/i,
  /^MONGO/i,
  /^POSTGRES/i,
  /^MYSQL/i,
  /SECRET/i,
  /PRIVATE_KEY/i,
  /API_KEY$/i,
  /TOKEN$/i,          // but not PATH or HOME which end differently
  /PASSWORD/i,
  /^NPM_TOKEN$/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
];

// Env vars that should NEVER be stripped (override deny patterns)
const ENV_ALLOW = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',  // needed for Claude CLI auth
  'GEMINI_API_KEY',           // needed for Gemini CLI auth
  'OMP_API_KEY',              // needed for OMP CLI / warm RPC worker auth
  'OLLAMA_HOST',              // needed for Ollama endpoint
  'HOME',
  'PATH',
  'SHELL',
  'USER',
  'LANG',
  'LC_ALL',
  'TERM',
  'NODE_ENV',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
]);

/**
 * Filter environment variables — remove sensitive vars, keep allowed ones.
 * @param {Object} env - source environment (default: process.env)
 * @param {RegExp[]} denyPatterns - patterns to match against env var names
 * @param {Iterable<string>|string|null} extraAllow - additional env var names to keep
 * @returns {Object} filtered environment
 */
export function filterEnv(env = process.env, denyPatterns = DEFAULT_ENV_DENY, extraAllow = null) {
  const allowExtra = new Set();
  if (typeof extraAllow === 'string') {
    const trimmed = extraAllow.trim();
    if (trimmed) allowExtra.add(trimmed);
  } else if (extraAllow && typeof extraAllow[Symbol.iterator] === 'function') {
    for (const item of extraAllow) {
      if (typeof item === 'string' && item.trim()) allowExtra.add(item.trim());
    }
  }
  const filtered = {};
  for (const [key, value] of Object.entries(env)) {
    if (ENV_ALLOW.has(key) || allowExtra.has(key)) {
      filtered[key] = value;
      continue;
    }
    const denied = denyPatterns.some(re => re.test(key));
    if (!denied) {
      filtered[key] = value;
    }
  }
  return filtered;
}

/**
 * Capped string buffer — accumulates string data up to a byte limit.
 * By default (preserveTail = false), strictly keeps the head and drops
 * further writes after truncation. When preserveTail = true, retains both
 * a head slice and a rolling tail queue so end-of-stream markers (such as
 * omp NDJSON turn_end/agent_end lines) are preserved within maxBytes.
 */
function isUtf8Continuation(byte) {
  return (byte & 0xC0) === 0x80;
}

function utf8LeadLength(byte) {
  if (byte < 0x80) return 1;
  if (byte >= 0xC2 && byte <= 0xDF) return 2;
  if (byte >= 0xE0 && byte <= 0xEF) return 3;
  if (byte >= 0xF0 && byte <= 0xF4) return 4;
  return 0;
}

function findIncompleteTrailingUtf8(buf) {
  const len = buf.length;
  if (len === 0) return 0;
  const minIdx = Math.max(0, len - 3);
  for (let i = len - 1; i >= minIdx; i--) {
    const b = buf[i];
    if (b < 0x80) return len;
    if (!isUtf8Continuation(b)) {
      const expected = utf8LeadLength(b);
      if (expected > 1 && (len - i) < expected) {
        return i;
      }
      return len;
    }
  }
  return len;
}

export class CappedBuffer {
  constructor(maxBytes, { preserveTail = false, headRatio = 0.2 } = {}) {
    this._maxBytes = maxBytes;
    this._preserveTail = Boolean(preserveTail);
    this._data = '';
    this._bytes = 0;
    this._totalBytes = 0;
    this._truncated = false;
    this._ended = false;
    this._decoder = new StringDecoder('utf8');
    this._pending = Buffer.alloc(0);

    const safeHeadRatio = Number.isFinite(headRatio) ? Math.min(1, Math.max(0, headRatio)) : 0.2;
    if (this._preserveTail && this._maxBytes > 0) {
      this._headLimit = Math.min(2 * 1024 * 1024, Math.floor(this._maxBytes * safeHeadRatio));
      this._tailLimit = Math.max(0, this._maxBytes - this._headLimit);
    } else {
      this._headLimit = this._maxBytes;
      this._tailLimit = 0;
    }
    this._headChunks = [];
    this._headBytes = 0;
    this._tailChunks = [];
    this._tailHeadIdx = 0;
    this._tailHeadOffset = 0;
    this._tailBytes = 0;
  }

  _copySlice(buf, start, end) {
    const out = Buffer.allocUnsafe(end - start);
    buf.copy(out, 0, start, end);
    return out;
  }

  _appendTail(bytes, startOffset) {
    const len = bytes.length - startOffset;
    if (len <= 0) return;

    if (this._tailLimit <= 0) {
      this._truncated = true;
      return;
    }

    if (this._tailBytes + len > this._tailLimit) {
      this._truncated = true;
    }

    if (len >= this._tailLimit) {
      let sliceStart = bytes.length - this._tailLimit;
      if (this._truncated) {
        while (sliceStart < bytes.length && isUtf8Continuation(bytes[sliceStart])) {
          sliceStart++;
        }
      }
      if (sliceStart >= bytes.length) {
        this._tailChunks = [];
        this._tailHeadIdx = 0;
        this._tailHeadOffset = 0;
        this._tailBytes = 0;
      } else {
        this._tailChunks = [this._copySlice(bytes, sliceStart, bytes.length)];
        this._tailHeadIdx = 0;
        this._tailHeadOffset = 0;
        this._tailBytes = bytes.length - sliceStart;
      }
      return;
    }

    let overflow = this._tailBytes + len - this._tailLimit;
    while (overflow > 0 && this._tailHeadIdx < this._tailChunks.length) {
      const front = this._tailChunks[this._tailHeadIdx];
      const available = front.length - this._tailHeadOffset;
      if (overflow >= available) {
        overflow -= available;
        this._tailBytes -= available;
        this._tailChunks[this._tailHeadIdx] = null;
        this._tailHeadIdx++;
        this._tailHeadOffset = 0;
      } else {
        const nextOffset = this._tailHeadOffset + overflow;
        this._tailBytes -= overflow;
        overflow = 0;
        if (nextOffset >= 64 * 1024 || (nextOffset * 2 >= front.length && front.length > 4096)) {
          this._tailChunks[this._tailHeadIdx] = this._copySlice(front, nextOffset, front.length);
          this._tailHeadOffset = 0;
        } else {
          this._tailHeadOffset = nextOffset;
        }
      }
    }

    this._tailChunks.push(this._copySlice(bytes, startOffset, bytes.length));
    this._tailBytes += len;

    if (this._truncated) {
      this._advanceTailPastContinuation();
    }

    if (this._tailHeadIdx > 64 && this._tailHeadIdx * 2 >= this._tailChunks.length) {
      this._tailChunks = this._tailChunks.slice(this._tailHeadIdx);
      this._tailHeadIdx = 0;
    }
  }

  _advanceTailPastContinuation() {
    while (this._tailHeadIdx < this._tailChunks.length) {
      const front = this._tailChunks[this._tailHeadIdx];
      if (!front) {
        this._tailHeadIdx++;
        this._tailHeadOffset = 0;
        continue;
      }
      if (this._tailHeadOffset >= front.length) {
        this._tailChunks[this._tailHeadIdx] = null;
        this._tailHeadIdx++;
        this._tailHeadOffset = 0;
        continue;
      }
      if (!isUtf8Continuation(front[this._tailHeadOffset])) {
        break;
      }
      this._tailHeadOffset++;
      this._tailBytes--;
    }
    if (this._tailHeadIdx < this._tailChunks.length) {
      const front = this._tailChunks[this._tailHeadIdx];
      if (front && this._tailHeadOffset >= front.length) {
        this._tailChunks[this._tailHeadIdx] = null;
        this._tailHeadIdx++;
        this._tailHeadOffset = 0;
      } else if (front && (this._tailHeadOffset >= 64 * 1024 || (this._tailHeadOffset * 2 >= front.length && front.length > 4096))) {
        this._tailChunks[this._tailHeadIdx] = this._copySlice(front, this._tailHeadOffset, front.length);
        this._tailHeadOffset = 0;
      }
    }
  }

  _skipLeadingContinuations(chunks, startIdx, startOffset) {
    let idx = startIdx;
    let offset = startOffset;
    while (idx < chunks.length) {
      const cur = chunks[idx];
      if (!cur || offset >= cur.length) {
        idx++;
        offset = 0;
        continue;
      }
      if (!isUtf8Continuation(cur[offset])) {
        break;
      }
      offset++;
    }
    return { chunkIdx: idx, byteOffset: offset };
  }

  _decodeChunks(chunks, startIdx = 0, startOffset = 0, flush = false) {
    const decoder = new StringDecoder('utf8');
    let out = '';
    for (let i = startIdx; i < chunks.length; i++) {
      const c = chunks[i];
      if (!c) continue;
      const slice = (i === startIdx && startOffset > 0) ? c.subarray(startOffset) : c;
      if (slice.length > 0) out += decoder.write(slice);
    }
    if (flush) out += decoder.end();
    return out;
  }

  _findFirstNewline(chunks, startIdx, startOffset) {
    for (let i = startIdx; i < chunks.length; i++) {
      const c = chunks[i];
      if (!c) continue;
      const from = (i === startIdx) ? startOffset : 0;
      const idx = c.indexOf(0x0a, from);
      if (idx !== -1) return { chunkIdx: i, byteOffset: idx };
    }
    return null;
  }

  _hasBytesAfter(chunkIdx, byteOffset) {
    const cur = this._tailChunks[chunkIdx];
    if (cur && byteOffset + 1 < cur.length) return true;
    for (let i = chunkIdx + 1; i < this._tailChunks.length; i++) {
      if (this._tailChunks[i] && this._tailChunks[i].length > 0) return true;
    }
    return false;
  }

  append(chunk) {
    const byteLen = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
    this._totalBytes += byteLen;

    if (!this._preserveTail) {
      if (this._truncated) return;
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (incoming.length === 0) return;

      const bytes = this._pending.length > 0
        ? Buffer.concat([this._pending, incoming])
        : incoming;
      const remaining = Math.max(0, this._maxBytes - this._bytes);

      if (remaining === 0) {
        this._pending = Buffer.alloc(0);
        this._truncated = true;
        this._data += `\n[output truncated at ${(this._maxBytes / 1024 / 1024).toFixed(1)}MB]`;
        return;
      }

      const sliceEnd = Math.min(bytes.length, remaining);
      const slice = bytes.subarray(0, sliceEnd);
      const incompleteStart = findIncompleteTrailingUtf8(slice);

      if (incompleteStart < slice.length) {
        const leadLen = utf8LeadLength(slice[incompleteStart]);
        const completePart = slice.subarray(0, incompleteStart);
        if (completePart.length > 0) {
          this._data += this._decoder.write(completePart);
          this._bytes += completePart.length;
        }
        if (bytes.length > remaining || incompleteStart + leadLen > remaining) {
          this._pending = Buffer.alloc(0);
          this._truncated = true;
          this._data += `\n[output truncated at ${(this._maxBytes / 1024 / 1024).toFixed(1)}MB]`;
          return;
        }
        this._pending = Buffer.from(slice.subarray(incompleteStart));
        return;
      }

      this._data += this._decoder.write(slice);
      this._bytes += slice.length;
      this._pending = Buffer.alloc(0);
      if (slice.length < bytes.length) {
        this._truncated = true;
        this._data += `\n[output truncated at ${(this._maxBytes / 1024 / 1024).toFixed(1)}MB]`;
      }
      return;
    }

    if (byteLen === 0) return;
    if (this._maxBytes <= 0) {
      this._truncated = true;
      return;
    }

    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    if (this._headBytes < this._headLimit) {
      const headRoom = this._headLimit - this._headBytes;
      const take = Math.min(headRoom, bytes.length);
      this._headChunks.push(this._copySlice(bytes, 0, take));
      this._headBytes += take;
      offset = take;
    }
    if (offset < bytes.length) {
      this._appendTail(bytes, offset);
    }
  }

  toString() {
    if (!this._preserveTail) {
      // Decoding is incremental. A read while the child is live must not flush
      // the partial character held by the decoder.
      return this._data;
    }

    if (!this._truncated) {
      const decoder = new StringDecoder('utf8');
      let out = '';
      for (const c of this._headChunks) {
        if (c.length > 0) out += decoder.write(c);
      }
      for (let i = this._tailHeadIdx; i < this._tailChunks.length; i++) {
        const c = this._tailChunks[i];
        if (!c) continue;
        const slice = (i === this._tailHeadIdx && this._tailHeadOffset > 0)
          ? c.subarray(this._tailHeadOffset)
          : c;
        if (slice.length > 0) out += decoder.write(slice);
      }
      if (this._ended) out += decoder.end();
      return out;
    }

    const head = this._decodeChunks(this._headChunks, 0, 0, false);
    let tailStartIdx = this._tailHeadIdx;
    let tailStartOffset = this._tailHeadOffset;
    const nl = this._findFirstNewline(this._tailChunks, tailStartIdx, tailStartOffset);
    if (nl && this._hasBytesAfter(nl.chunkIdx, nl.byteOffset)) {
      tailStartIdx = nl.chunkIdx;
      tailStartOffset = nl.byteOffset + 1;
      if (tailStartOffset >= this._tailChunks[tailStartIdx].length) {
        tailStartIdx++;
        tailStartOffset = 0;
      }
    }
    const safeTail = this._skipLeadingContinuations(this._tailChunks, tailStartIdx, tailStartOffset);
    const tail = this._decodeChunks(this._tailChunks, safeTail.chunkIdx, safeTail.byteOffset, false);
    return `${head}\n[output truncated: middle omitted to preserve tail]\n${tail}`;
  }

  end() {
    if (this._preserveTail) {
      this._ended = true;
      return;
    }
    if (!this._ended) {
      this._ended = true;
      if (this._pending.length > 0) {
        this._data += this._decoder.write(this._pending);
        this._bytes += this._pending.length;
        this._pending = Buffer.alloc(0);
      }
      this._data += this._decoder.end();
    }
  }

  get maxBytes() { return this._maxBytes; }
  get truncated() { return this._truncated; }
  get bytes() { return this._preserveTail ? (this._headBytes + this._tailBytes) : (this._bytes + this._pending.length); }
  get totalBytes() { return this._totalBytes; }
}

/**
 * Global process sandbox — tracks and limits all agent child processes.
 */
export class ProcessSandbox {
  constructor(config = {}) {
    this._maxConcurrent = config.maxConcurrentProcesses || 8;
    this._maxOutputBytes = config.maxOutputBytes || 10 * 1024 * 1024; // 10MB default
    this._envFilterEnabled = config.envFilter !== false;
    this._enabled = config.enabled !== false;
    this._stopGraceMs = config.stopGraceMs || 5000;
    this._maxLifetimeMs = config.maxProcessLifetimeMs || 900000; // 15 min default
    this._maxPerProvider = config.maxPerProvider || {};  // provider → max concurrent
    this._maxPerBackend = config.maxPerBackend || {};    // backend key → max concurrent (de-ollama Phase 2.3)
    this._reapOrphans = config.reapOrphans !== false;
    // How often the stale-entry reaper runs. Default 30s, unchanged from when
    // it was hard-coded. Injectable so a test asserting the max-lifetime kill
    // does not have to sit through a 30-second tick — that test previously
    // outlived its own harness's 3s summary, so its result was printed after
    // the pass/fail totals and never counted at all.
    this._reaperIntervalMs = config.reaperIntervalMs || 30000;
    this._prepareContainedSpawn = config.prepareContainedSpawn || prepareContainedSpawn;
    this._reapEscapedDescendants = config.reapEscapedDescendants || reapEscapedDescendants;
    this._containmentDrainTimeoutMs = Number.isFinite(config.containmentDrainTimeoutMs)
      ? Math.max(0, config.containmentDrainTimeoutMs)
      : null;
    this._containmentTier = config.containmentTier || null;
    this._hasCustomKill = Boolean(config.kill);
    this._killFn = config.kill || process.kill.bind(process);

    // Identity for this sandbox instance. Stamped into every child's env so a
    // LATER run can tell "left over from a previous Synapse" apart from
    // "someone else's process that happens to be named similarly".
    let processStartTime = 'unknown';
    try { processStartTime = readProcessStartTime(process.pid); } catch { /* non-Linux fallback */ }
    this._instanceId = `${process.pid}:${processStartTime}:${randomUUID()}`;
    this._protectedPgids = new Set();
    try {
      const { ancestorPgids } = getProcessAncestors(process.pid);
      for (const pgid of ancestorPgids) {
        if (Number.isInteger(pgid) && pgid > 0) this._protectedPgids.add(pgid);
      }
    } catch { /* non-Linux fallback */ }

    // Global registry: pid → { child, agent, cmd, startedAt, stdout, stderr }
    // Virtual slots (warm RPC workers) are keyed 'vslot:<seq>' and carry no pid.
    this._processes = new Map();
    this._vslotSeq = 0;
    // Track last process group ID per agent — reaper backstop kills orphaned groups
    this._lastPgid = new Map(); // agentId (lowercase) → pgid (= root pid for detached processes)
    this._tmpRoot = config.tmpRoot || tmpdir();
    this._staleTmpMaxAgeMs = Number.isFinite(config.staleTmpMaxAgeMs) && config.staleTmpMaxAgeMs >= 0
      ? config.staleTmpMaxAgeMs
      : STALE_TMP_MAX_AGE_MS;
    this._staleTmpSweepIntervalMs = Number.isFinite(config.staleTmpSweepIntervalMs) && config.staleTmpSweepIntervalMs >= 0
      ? config.staleTmpSweepIntervalMs
      : STALE_TMP_SWEEP_INTERVAL_MS;
    this._lastTmpSweepAt = 0;
    this._activeTmpDirs = new Set();
    this._onEvent = null;
    this._reaperInterval = null;

    // Startup: kill orphaned agent processes from prior runs, then start reaper
    if (this._enabled) {
      if (this._reapOrphans) this._cleanupOrphans();
      this._startReaper();
    }
  }

  /**
   * Kill agent processes left over from a PRIOR Synapse run.
   *
   * Identification is by provenance, not by name.
   *
   * ── Why this was rewritten (2026-08-05) ────────────────────────────────
   * The original scanned `pgrep -af "claude"` (plus codex/gemini/opencode/
   * mcp-server) and SIGTERMed every match whose ppid was not literally this
   * process. That is catastrophically broad on a developer machine:
   *
   *   - `pgrep -af claude` matches the operator's own interactive Claude Code
   *     sessions (`claude --resume ...`), any process whose command line
   *     merely CONTAINS the string -- including every Claude Code Bash tool
   *     shell, whose argv holds `~/.claude/shell-snapshots/...`.
   *   - `ppid === myPid` spares only DIRECT children, so every unrelated
   *     process on the box was classified an orphan.
   *   - It ran from the CONSTRUCTOR, so merely constructing a sandbox -- which
   *     `sandbox.test.js` and the characterization suite both do -- swept the
   *     machine.
   *
   * Observed: running one mocha file SIGTERMed two unrelated Claude Code
   * sessions and a signal canary within 30ms, captured on the kernel
   * signal:signal_generate tracepoint. It looked like random session death
   * because the victim's own activity was irrelevant.
   *
   * Now: we stamp SYNAPSE_SANDBOX_OWNER=<instanceId> into every child we
   * spawn, and reap only processes carrying that marker with a DIFFERENT
   * instance id. A process we never spawned cannot carry the marker, so an
   * operator's session can never match no matter what it is called.
   */
  _cleanupOrphans() {
    const myPid = process.pid;
    let scanned = 0;
    let reaped = 0;

    // Never signal our own ancestors. Synapse can be launched BY a
    // sandbox-spawned agent (the self-hosting topology behind the 2026-06-10
    // orchestrator crash-loop), in which case this process inherited its
    // parent's SYNAPSE_SANDBOX_OWNER. That marker is a different instance id,
    // so without this guard the inner orchestrator would SIGTERM the outer one
    // that started it -- a crash loop with a plausible-looking log line.
    const ancestors = new Set();
    for (let pid = myPid, depth = 0; pid > 1 && depth < 64; depth++) {
      ancestors.add(pid);
      try {
        const status = readFileSync(`/proc/${pid}/status`, 'utf8');
        const m = status.match(/^PPid:\s*(\d+)/m);
        if (!m) break;
        pid = parseInt(m[1], 10);
      } catch { break; }
    }

    let entries;
    try {
      entries = readdirSync('/proc');
    } catch (err) {
      // Non-Linux or /proc unavailable: reaping by provenance is impossible.
      // Do NOT fall back to name matching -- that is the bug this replaced.
      log.debug('Orphan scan skipped: /proc unreadable', { error: err.message });
      return;
    }

    for (const name of entries) {
      const pid = parseInt(name, 10);
      if (!pid || pid === 1 || ancestors.has(pid)) continue;

      let owner;
      try {
        // environ is NUL-separated and readable only for our own uid, which is
        // an additional safety bound: we cannot touch another user's process.
        const environ = readFileSync(`/proc/${pid}/environ`, 'utf8');
        for (const kv of environ.split('\0')) {
          if (kv.startsWith(`${SANDBOX_OWNER_ENV}=`)) {
            owner = kv.slice(SANDBOX_OWNER_ENV.length + 1);
            break;
          }
        }
      } catch { continue; /* gone, kernel thread, or not ours to read */ }

      scanned++;
      if (!owner || owner === this._instanceId) continue; // not ours, or current run
      if (isSandboxOwnerAlive(owner)) continue; // another live orchestrator owns it

      try {
        process.kill(pid, 'SIGTERM');
        reaped++;
        log.warn('Killed orphaned agent process from a prior run', { pid, owner });
      } catch { /* already dead */ }
    }

    if (reaped > 0) log.info('Orphan cleanup complete', { scanned, reaped });
  }

  _getDrainTimeoutMs() {
    if (this._containmentDrainTimeoutMs !== null) return this._containmentDrainTimeoutMs;
    return Math.min(Math.max(this._stopGraceMs + 1000, 2000), 10000);
  }

  _getActiveAttemptIds(excludePid = null) {
    const ids = new Set();
    for (const [pid, info] of this._processes) {
      if (excludePid !== null && pid === excludePid) continue;
      if (info.attemptId) ids.add(info.attemptId);
    }
    return ids;
  }

  _isSafeTargetPgid(pgid) {
    if (!Number.isInteger(pgid) || pgid <= 1) return false;
    if (pgid === process.pid || pgid === process.ppid) return false;
    if (this._protectedPgids?.has(pgid)) return false;
    return true;
  }

  _signalGroup(pgid, sig) {
    if (!this._isSafeTargetPgid(pgid)) return false;
    try {
      this._killFn(-pgid, sig);
      return true;
    } catch {
      return false;
    }
  }

  _isGroupAlive(pgid) {
    if (!this._isSafeTargetPgid(pgid)) return false;
    try {
      this._killFn(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async _runContainmentTeardown(entry, pid, reason = 'exit') {
    if (!entry) return null;
    if (entry._teardownPromise) return entry._teardownPromise;
    const waitTimeoutMs = this._getDrainTimeoutMs();
    const activeAttemptIds = this._getActiveAttemptIds(pid);

    const runBounded = (workPromise) => new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ timedOut: true, reason }), waitTimeoutMs);
      if (timer.unref) timer.unref();
      Promise.resolve(workPromise).then(finish, (err) => {
        log.warn('Containment teardown failed (fail-soft)', {
          pid,
          agent: entry.agent,
          attemptId: entry.attemptId || null,
          reason,
          error: err?.code || err?.message || String(err),
        });
        finish({ error: true, reason });
      });
    });

    const p = (async () => {
      if (entry.containment && typeof entry.containment.teardown === 'function') {
        return await runBounded(
          entry.containment.teardown({ reason, waitTimeoutMs, activeAttemptIds }),
        );
      }
      if (entry.attemptId || entry.worktreePath) {
        return await runBounded(
          this._reapEscapedDescendants({
            attemptId: entry.attemptId || null,
            worktreePath: entry.worktreePath || null,
            ownerInstanceId: this._instanceId,
            activeAttemptIds,
            graceMs: Math.min(this._stopGraceMs, 250),
          }),
        );
      }
      return null;
    })();

    entry._teardownPromise = p;
    return p;
  }

  _triggerContainmentKill(entry, pid, reason = 'kill') {
    if (!entry) return Promise.resolve({ forced: false, teardown: null });
    if (entry._killPromise) return entry._killPromise;

    const tier = entry.containment?.tier || 'proc-reaper';
    const pgid = Number.isInteger(pid) ? pid : entry.child?.pid;
    const waitTimeoutMs = this._getDrainTimeoutMs();

    const p = (async () => {
      let forced = false;
      let teardown = null;

      if (tier === 'subreaper') {
        // Trigger shim shutdown via control-pipe EOF (inside teardown) and
        // SIGTERM nudge. Do NOT SIGKILL the shim early while it is draining
        // its start_new_session child tree; only force-kill if still alive
        // after teardown finishes or hits its bounded timeout.
        const teardownPromise = this._runContainmentTeardown(entry, pgid, reason);
        this._signalGroup(pgid, 'SIGTERM');
        teardown = await teardownPromise;
        if (this._isGroupAlive(pgid)) {
          this._signalGroup(pgid, 'SIGKILL');
          forced = true;
          log.warn('Force-killed subreaper group after bounded drain', {
            pid: pgid, agent: entry.agent, reason,
          });
        }
        return { forced, teardown };
      }

      if (tier === 'cgroup-v2') {
        teardown = await this._runContainmentTeardown(entry, pgid, reason);
        if (teardown?.cgroupDrained === false || this._isGroupAlive(pgid)) {
          this._signalGroup(pgid, 'SIGTERM');
          const graceMs = Math.min(this._stopGraceMs, waitTimeoutMs);
          if (graceMs > 0) await new Promise((r) => setTimeout(r, graceMs));
          if (this._isGroupAlive(pgid)) {
            this._signalGroup(pgid, 'SIGKILL');
            forced = true;
            log.warn('Force-killed process group after cgroup drain fallback', {
              pid: pgid, agent: entry.agent, reason,
            });
          }
        }
        return { forced, teardown };
      }

      // Tier 3 / fallback (proc-reaper or no containment handle):
      // SIGTERM -> grace -> SIGKILL on process group + fail-soft teardown.
      const signaled = this._signalGroup(pgid, 'SIGTERM');
      const teardownPromise = this._runContainmentTeardown(entry, pgid, reason);
      if (signaled && this._stopGraceMs > 0) {
        await new Promise((r) => setTimeout(r, this._stopGraceMs));
      }
      if (this._isGroupAlive(pgid)) {
        this._signalGroup(pgid, 'SIGKILL');
        forced = true;
        log.warn('Force-killed process after grace period', {
          pid: pgid, agent: entry.agent, reason,
        });
      }
      teardown = await teardownPromise;
      return { forced, teardown };
    })();

    entry._killPromise = p;
    return p;
  }

  /**
   * Periodic reaper — removes stale entries from the process map where the PID has died
   * without emitting a 'close' event, AND kills processes that exceed max lifetime.
   */
  _startReaper() {
    this._reaperInterval = setInterval(() => {
      const now = Date.now();
      for (const [pid, info] of this._processes) {
        // Virtual slots (warm omp RPC workers) have no numeric pid to probe,
        // signal, or lifetime-kill — the OmpRpcPool owns their lifecycle. The
        // liveness probe below would classify the string key as dead and
        // silently unregister a slot that is still held by a live turn.
        if (info.virtual) continue;
        // Check if process is actually alive (not just a zombie/stale PID)
        let alive = true;
        try {
          process.kill(pid, 0);
          // kill(0) succeeds for zombies too — also check /proc for actual state
          try {
            const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
            if (stat.includes(' Z ') || stat.includes(') Z')) {
              alive = false; // Zombie process
              log.warn('Reaped zombie process', { pid, agent: info.agent });
            }
          } catch {
            alive = false; // /proc entry gone — truly dead
          }
        } catch {
          alive = false;
        }
        if (!alive) {
          if (info.staleReaping) continue;
          info.staleReaping = true;
          this._runContainmentTeardown(info, pid, 'stale_reap').finally(() => {
            if (info.tmpDir) this._cleanupAttemptTmpDir(info.tmpDir);
            if (this._processes.get(pid) === info) {
              this._processes.delete(pid);
              log.warn('Reaped stale process entry', { pid, agent: info.agent });
            }
          });
          continue;
        }

        // Inactivity stall + hard max-lifetime enforcement
        const lifetimeLimitMs = Math.max(
          info.maxLifetimeMs || this._maxLifetimeMs,
          info.hardCeilingMs ? Number(info.hardCeilingMs) + 300000 : 0
        );
        const idleMs = now - (info.lastActivityAt || info.startedAt);
        const runningMs = now - info.startedAt;
        const hitInactivity = Boolean(info.inactivityTimeoutMs && idleMs > info.inactivityTimeoutMs);
        const hitLifetime = runningMs > lifetimeLimitMs;
        if (alive && (hitInactivity || hitLifetime) && !info.killing) {
          const killReason = hitInactivity && !hitLifetime ? 'inactivity_timeout' : 'max_lifetime_exceeded';
          info.killing = true;
          info.killReason = killReason;
          log.warn(hitInactivity ? 'Killing stalled process exceeding inactivity timeout' : 'Killing process exceeding max lifetime', {
            pid, agent: info.agent, taskId: info.taskId,
            runningMs, idleMs, maxLifetimeMs: lifetimeLimitMs, inactivityTimeoutMs: info.inactivityTimeoutMs,
          });

          // Route through containment teardown (with bounded drain + fallback SIGKILL).
          // Slot deletion happens in the 'close' handler after teardown completes.
          this._triggerContainmentKill(info, pid, killReason).catch(() => {});

          if (this._onEvent && !info.killEventEmitted) {
            info.killEventEmitted = true;
            this._onEvent('sandbox:process_killed', {
              pid, agent: info.agent, taskId: info.taskId,
              reason: killReason, runningMs, idleMs,
            });
          }
        }
      }
      this._maybeSweepStaleTempDirs();
      // PGID backstop REMOVED — was killing active agent processes.
      // The cookie system + per-agent exclusivity in spawn() handles
      // process lifecycle. The exit handler's group kill (SIGTERM+SIGKILL)
      // cleans up orphan children when a process exits normally.
      // See: incident 2026-03-25 — reaper PGID backstop killed every
      // agent process because _processes was empty by the time it ran.
      // See: incident 2026-04-02 — disabled reaper left stale entries blocking
      // agent spawns (local agents stuck for hours).
    }, this._reaperIntervalMs); // REAPER ENABLED: clears stale entries on a timer
    // Don't hold the event loop open for the reaper
    if (this._reaperInterval.unref) this._reaperInterval.unref();
  }

  setOnEvent(fn) { this._onEvent = fn; }

  _cleanupAttemptTmpDir(dir) {
    if (!dir) return;
    this._activeTmpDirs.delete(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      log.debug('Best-effort per-attempt TMPDIR cleanup failed', { dir, error: err.message });
    }
  }

  _maybeSweepStaleTempDirs({ force = false, now = Date.now() } = {}) {
    if (!force && this._lastTmpSweepAt > 0 && (now - this._lastTmpSweepAt) < this._staleTmpSweepIntervalMs) {
      return { removed: [], skipped: [], throttled: true };
    }
    this._lastTmpSweepAt = now;
    try {
      const res = sweepStaleTempDirs({
        tmpRoot: this._tmpRoot,
        maxAgeMs: this._staleTmpMaxAgeMs,
        now,
        activeDirs: this._activeTmpDirs,
      });
      if (res.removed.length > 0) {
        log.info('Swept stale temporary directories', {
          tmpRoot: this._tmpRoot,
          removedCount: res.removed.length,
        });
      }
      return { ...res, throttled: false };
    } catch (err) {
      log.debug('Best-effort stale TMPDIR sweep failed', { tmpRoot: this._tmpRoot, error: err.message });
      return { removed: [], skipped: [], throttled: false };
    }
  }

  /**
   * Spawn a sandboxed child process.
   *
   * @param {string} cmd - command to run
   * @param {string[]} args - command arguments
   * @param {Object} spawnOpts - options for child_process.spawn (cwd, env, stdio, detached)
   * @param {Object} meta - process metadata, including an optional defaultBackend pool
   * @returns {{ child, stdout, stderr, promise, abort, touch, containment }}
   *   - child: the ChildProcess
   *   - stdout: CappedBuffer
   *   - stderr: CappedBuffer
   *   - promise: Promise<{ code, stdout, stderr, stats }>
   *   - abort: Function to kill the process group
   *   - containment: Containment handle returned by prepareContainedSpawn (or null)
   */
  spawn(cmd, args, spawnOpts = {}, meta = {}) {
    // Per-agent exclusivity: one process per agent at all times.
    // Registry check only — the process group kill on exit (below) ensures
    // orphan children are cleaned up, so detection at spawn time is unnecessary.
    if (this._enabled && meta.agent) {
      const agentId = meta.agent.toLowerCase();
      const alreadyRunning = [...this._processes.values()].some(
        p => p.agent && p.agent.toLowerCase() === agentId
      );
      if (alreadyRunning) {
        const err = new Error(
          `Sandbox: agent ${meta.agent} already has an active process`
        );
        log.warn('Per-agent exclusivity: duplicate spawn blocked', { agent: meta.agent });
        return {
          child: null,
          stdout: new CappedBuffer(0),
          stderr: new CappedBuffer(0),
          promise: Promise.reject(err),
          abort: () => {},
        };
      }
    }

    // Concurrent process limit check
    if (this._enabled && this._processes.size >= this._maxConcurrent) {
      const err = new Error(
        `Sandbox: concurrent process limit reached (${this._maxConcurrent}). ` +
        `Active: ${[...this._processes.values()].map(p => p.agent || p.cmd).join(', ')}`
      );
      log.warn('Concurrent limit reached', {
        limit: this._maxConcurrent,
        active: this._processes.size,
        agent: meta.agent,
      });
      return {
        child: null,
        stdout: new CappedBuffer(0),
        stderr: new CappedBuffer(0),
        promise: Promise.reject(err),
        abort: () => {},
      };
    }

    // Per-provider concurrency limit — prevents overwhelming single-GPU backends like llama.cpp
    if (this._enabled && meta.provider && this._maxPerProvider[meta.provider]) {
      const cap = this._maxPerProvider[meta.provider];
      const active = [...this._processes.values()].filter(p => p.provider === meta.provider).length;
      if (active >= cap) {
        const err = new Error(
          `Sandbox: per-provider limit reached for ${meta.provider} (${cap}). ` +
          `Active: ${[...this._processes.values()].filter(p => p.provider === meta.provider).map(p => p.agent).join(', ')}`
        );
        log.warn('Per-provider concurrent limit reached', {
          provider: meta.provider, limit: cap, active, agent: meta.agent,
        });
        return {
          child: null,
          stdout: new CappedBuffer(0),
          stderr: new CappedBuffer(0),
          promise: Promise.reject(err),
          abort: () => {},
        };
      }
    }

    // Per-BACKEND concurrency limit (de-ollama Phase 2.3, #103). Providers
    // are names; the GPU is a backend. Agents from DIFFERENT providers
    // (pi/omp/opencode/ollama) sharing one inference server count against
    // ONE pool — the per-provider check above cannot see across names
    // (observed 2026-08-01: 4 agents stacked on one GPU). Same falsy-zero
    // semantics as the provider cap, deliberately (pinned in the
    // characterization suite; fixing it is its own decision).
    const backend = meta.backend && !Object.hasOwn(this._maxPerBackend, meta.backend)
      ? meta.defaultBackend || meta.backend
      : meta.backend || null;
    if (this._enabled && backend && Object.hasOwn(this._maxPerBackend, backend) && this._maxPerBackend[backend]) {
      const cap = this._maxPerBackend[backend];
      const group = [...this._processes.values()].filter(p => p.backend === backend);
      if (group.length >= cap) {
        const err = new Error(
          `Sandbox: per-backend limit reached for ${backend} (${cap}). ` +
          `Active: ${group.map(p => `${p.agent}(${p.provider})`).join(', ')}`
        );
        log.warn('Per-backend concurrent limit reached', {
          backend, limit: cap, active: group.length, agent: meta.agent, provider: meta.provider,
        });
        return {
          child: null,
          stdout: new CappedBuffer(0),
          stderr: new CappedBuffer(0),
          promise: Promise.reject(err),
          abort: () => {},
        };
      }
    }

    // CWD existence check — fail fast with clear message instead of cryptic ENOENT
    if (spawnOpts.cwd && !existsSync(spawnOpts.cwd)) {
      const err = new Error(`Sandbox: cwd does not exist: "${spawnOpts.cwd}" (agent: ${meta.agent || 'unknown'})`);
      log.error('Spawn rejected — cwd missing', { cwd: spawnOpts.cwd, agent: meta.agent, cmd });
      return {
        child: null,
        stdout: new CappedBuffer(0),
        stderr: new CappedBuffer(0),
        promise: Promise.reject(err),
        abort: () => {},
      };
    }

    // Environment filtering
    const extraAllow = meta?.apiKeyEnv
      ? (Array.isArray(meta.apiKeyEnv) ? meta.apiKeyEnv : [meta.apiKeyEnv])
      : null;
    const baseEnv = this._envFilterEnabled
      ? filterEnv(spawnOpts.env || process.env, DEFAULT_ENV_DENY, extraAllow)
      : (spawnOpts.env || process.env);

    // Stamp provenance and per-attempt isolation AFTER filtering so a deny
    // pattern can never strip them. NEVER stamp any '*TOKEN' env var
    // (DEFAULT_ENV_DENY strips /TOKEN$/i).
    const attemptId = meta?.attemptId ? String(meta.attemptId).trim() : null;
    const worktreePath = meta?.worktreePath && String(meta.worktreePath).trim()
      ? String(meta.worktreePath).trim()
      : null;
    const ompDaemonEnv = buildOmpDaemonEnv();
    const env = {
      ...baseEnv,
      [SANDBOX_OWNER_ENV]: this._instanceId,
      ...ompDaemonEnv,
      ...(attemptId ? { [ATTEMPT_ID_ENV]: attemptId } : {}),
    };

    // Phase 1B.3: Apply per-child sandboxLimits via prlimit on CHILD PID ONLY (never parent orchestrator!)
    // Applied BEFORE prepareContainedSpawn so prlimit wraps the target command inside any shim.
    let effectiveCmd = cmd;
    let effectiveArgs = Array.isArray(args) ? [...args] : [];
    const limits = meta?.sandboxLimits && typeof meta.sandboxLimits === 'object' ? meta.sandboxLimits : null;
    if (limits) {
      try {
        const shaped = buildPrlimitSpawn(cmd, effectiveArgs, limits);
        effectiveCmd = shaped.cmd;
        effectiveArgs = shaped.args;
      } catch (err) {
        return {
          child: null,
          stdout: new CappedBuffer(0),
          stderr: new CappedBuffer(0),
          promise: Promise.reject(err),
          abort: () => {},
        };
      }
    }

    // Per-attempt TMPDIR hygiene: assign an isolated dir unless explicitly overridden,
    // and run a throttled best-effort sweep of stale (>24h) temp directories.
    this._maybeSweepStaleTempDirs();
    const hasExplicitTmpDir = Boolean(
      spawnOpts?.env
      && Object.prototype.hasOwnProperty.call(spawnOpts.env, 'TMPDIR')
      && spawnOpts.env.TMPDIR
      && spawnOpts.env.TMPDIR !== process.env.TMPDIR
    );
    let attemptTmpDir = null;
    if (!hasExplicitTmpDir) {
      const safeAttempt = String(attemptId || meta?.taskId || 'anon')
        .replace(/[^a-zA-Z0-9._-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 48) || 'anon';
      try {
        attemptTmpDir = mkdtempSync(join(this._tmpRoot, `synapse-run-${safeAttempt}-`));
        this._activeTmpDirs.add(attemptTmpDir);
        env.TMPDIR = attemptTmpDir;
      } catch (err) {
        attemptTmpDir = null;
        log.warn('Failed to create per-attempt TMPDIR', { tmpRoot: this._tmpRoot, attemptId, error: err.message });
      }
    }

    // Strip synthetic stdinContent option before forwarding options to Node spawn.
    const { stdinContent, ...nodeSpawnOpts } = spawnOpts || {};
    const baseStdio = Array.isArray(nodeSpawnOpts.stdio)
      ? [...nodeSpawnOpts.stdio]
      : (typeof nodeSpawnOpts.stdio === 'string'
        ? [nodeSpawnOpts.stdio, nodeSpawnOpts.stdio, nodeSpawnOpts.stdio]
        : ['ignore', 'pipe', 'pipe']);
    while (baseStdio.length < 3) baseStdio.push('pipe');

    // If stdinContent is provided, deliver it via a mode-0600 temp file fd on
    // stdin so large prompts never hit Linux 128 KiB MAX_ARG_STRLEN (E2BIG),
    // never spawn /bin/sh, and never hit bun pipe EBADF issues.
    let stdinTempFile = null;
    if (stdinContent !== undefined && stdinContent !== null) {
      try {
        stdinTempFile = createStdinTempFile(stdinContent, attemptTmpDir || this._tmpRoot);
        baseStdio[0] = stdinTempFile.fd;
      } catch (err) {
        if (attemptTmpDir) this._cleanupAttemptTmpDir(attemptTmpDir);
        throw err;
      }
    }

    // Wrap child launch with 3-tier containment (cgroup v2 -> subreaper shim -> proc reaper).
    let containment;
    try {
      containment = this._prepareContainedSpawn(effectiveCmd, effectiveArgs, {
        env,
        stdio: baseStdio,
        attemptId,
        worktreePath,
        ownerInstanceId: this._instanceId,
        sandboxLimits: limits,
        graceMs: this._stopGraceMs,
        ...(this._containmentTier ? { preferTier: this._containmentTier } : {}),
      });
    } catch (err) {
      if (stdinTempFile) stdinTempFile.cleanup();
      if (attemptTmpDir) this._cleanupAttemptTmpDir(attemptTmpDir);
      throw err;
    }

    // Spawn with filtered, provenance-tagged, contained command/env/stdio
    let child;
    try {
      child = spawn(containment.cmd, containment.args, {
        ...nodeSpawnOpts,
        env: containment.env,
        stdio: containment.stdio,
        detached: nodeSpawnOpts.detached !== false, // default true
      });
    } catch (err) {
      if (stdinTempFile) stdinTempFile.cleanup();
      if (attemptTmpDir) this._cleanupAttemptTmpDir(attemptTmpDir);
      if (containment && typeof containment.teardown === 'function') {
        Promise.resolve(
          containment.teardown({
            reason: 'spawn_throw',
            waitTimeoutMs: this._getDrainTimeoutMs(),
            activeAttemptIds: this._getActiveAttemptIds(),
          }),
        ).catch(() => {});
      }
      throw err;
    } finally {
      if (stdinTempFile) stdinTempFile.closeFd();
    }
    if (containment && typeof containment.attachChild === 'function') {
      containment.attachChild(child);
    }

    const stdoutBuf = new CappedBuffer(this._maxOutputBytes, { preserveTail: true });
    const stderrBuf = new CappedBuffer(this._maxOutputBytes, { preserveTail: true });
    const activityCutoffBytes = this._maxOutputBytes * 10;
    const startedAt = Date.now();

    // Register in global process map
    const entry = {
      child,
      agent: meta.agent || 'unknown',
      agentId: meta.agentId || null,
      provider: meta.provider || null,
      backend,
      taskId: meta.taskId || null,
      attemptId,
      worktreePath,
      tmpDir: attemptTmpDir,
      containment,
      killing: false,
      staleReaping: false,
      killReason: null,
      killEventEmitted: false,
      kind: meta.kind || null,  // 'probe' = validation/introduction/test dispatch
      // Per-process lifetime override (ms). Verbatim one-shot dispatches run
      // uncapped-by-design; without this the reaper would kill them at the
      // global 45-min default mid-build.
      maxLifetimeMs: meta.maxLifetimeMs || (meta.hardCeilingMs ? Number(meta.hardCeilingMs) + 300000 : null),
      inactivityTimeoutMs: meta.inactivityTimeoutMs || null,
      hardCeilingMs: meta.hardCeilingMs || null,
      lastActivityAt: startedAt,
      hadActivity: false,
      cmd,
      startedAt,
      stdout: stdoutBuf,
      stderr: stderrBuf,
    };
    if (child.pid) {
      this._processes.set(child.pid, entry);
      // Track PGID for process-group-level exclusivity checks.
      // Detached processes get PGID = their own PID.
      if (meta.agent) {
        this._lastPgid.set(meta.agent.toLowerCase(), child.pid);
      }
    }

    // Pipe stdout/stderr through capped buffers
    let stdoutTruncLogEmitted = false;
    let stderrTruncLogEmitted = false;
    if (child.stdout) {
      child.stdout.once('end', () => stdoutBuf.end());
      child.stdout.on('data', (chunk) => {
        const wasTruncated = stdoutBuf.truncated;
        stdoutBuf.append(chunk);
        if (stdoutBuf.totalBytes < activityCutoffBytes) {
          entry.lastActivityAt = Date.now();
          entry.hadActivity = true;
        }
        if (!wasTruncated && stdoutBuf.truncated && !stdoutTruncLogEmitted) {
          stdoutTruncLogEmitted = true;
          log.warn('Output truncated', {
            pid: child.pid,
            agent: meta.agent,
            stream: 'stdout',
            maxBytes: this._maxOutputBytes,
          });
        }
      });
    }
    if (child.stderr) {
      child.stderr.once('end', () => stderrBuf.end());
      child.stderr.on('data', (chunk) => {
        const wasTruncated = stderrBuf.truncated;
        stderrBuf.append(chunk);
        if (stderrBuf.totalBytes < activityCutoffBytes) {
          entry.lastActivityAt = Date.now();
          entry.hadActivity = true;
        }
        if (!wasTruncated && stderrBuf.truncated && !stderrTruncLogEmitted) {
          stderrTruncLogEmitted = true;
          log.warn('Output truncated', {
            pid: child.pid,
            agent: meta.agent,
            stream: 'stderr',
            maxBytes: this._maxOutputBytes,
          });
        }
      });
    }

    // Promise that resolves on 'close' (NOT 'exit') AFTER containment teardown
    // (cgroup populated 0 / subreaper drain / fail-soft /proc reap) finishes,
    // ensuring the per-agent and global slots cannot release while escaped
    // descendants are still alive.
    const promise = new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = async (code, signal = null, isError = false, spawnErr = null) => {
        if (settled) return;
        settled = true;

        const reason = isError ? 'spawn_error' : (entry.killReason || 'exit');
        const teardown = await this._runContainmentTeardown(entry, child.pid, reason);

        // For non-contained fallback (proc-reaper), ensure surviving group members
        // are signaled before releasing the slot.
        if (child.pid && (!containment || containment.tier === 'proc-reaper') && this._isGroupAlive(child.pid)) {
          this._signalGroup(child.pid, 'SIGTERM');
          const pgid = child.pid;
          setTimeout(() => {
            if (this._isGroupAlive(pgid)) this._signalGroup(pgid, 'SIGKILL');
          }, Math.min(this._stopGraceMs, 2000)).unref?.();
        }

        if (child.pid && this._processes.get(child.pid) === entry) {
          this._processes.delete(child.pid);
        }

        if (stdinTempFile) {
          stdinTempFile.cleanup();
        }

        if (attemptTmpDir) {
          this._cleanupAttemptTmpDir(attemptTmpDir);
        }

        if (isError) {
          reject(new Error(`Sandbox spawn error (${meta.agent || cmd}): ${spawnErr?.message || spawnErr}`));
          return;
        }

        const durationMs = Date.now() - startedAt;
        const stats = {
          pid: child.pid,
          exitCode: code,
          durationMs,
          stdoutBytes: stdoutBuf.bytes,
          stderrBytes: stderrBuf.bytes,
          stdoutTruncated: stdoutBuf.truncated,
          stderrTruncated: stderrBuf.truncated,
          ...(containment?.tier ? { containmentTier: containment.tier } : {}),
          ...(teardown && typeof teardown.reaped === 'number' ? { reapedDescendants: teardown.reaped } : {}),
        };

        if (this._onEvent) {
          this._onEvent('sandbox:process_exit', {
            ...stats, agent: meta.agent, taskId: meta.taskId,
          });
        }

        resolve({
          code,
          signal: signal ?? null,
          stdout: stdoutBuf,
          stderr: stderrBuf,
          stats,
          killReason: entry.killReason || null,
        });
      };

      // Intentionally settle on 'close', NOT 'exit'.
      child.on('close', (code, signal) => { void cleanup(code, signal, false, null); });

      child.on('error', (err) => {
        void cleanup(null, null, true, err);
      });
    });

    // Abort function — routes through containment handle + fail-soft teardown.
    const abort = (reason = 'abort') => {
      // Never negate a falsy pid (kill(-null, sig) === kill(0, sig), which
      // signals the caller's own process group).
      const pgid = child.pid;
      if (!pgid && !containment) return;
      const effectiveReason = (typeof reason === 'string' && reason.trim()) ? reason.trim() : 'abort';
      entry.killing = true;
      entry.killReason = entry.killReason || effectiveReason;
      this._triggerContainmentKill(entry, pgid, entry.killReason).catch(() => {});
    };

    log.info('Process spawned', {
      pid: child.pid,
      agent: meta.agent,
      cmd,
      tier: containment?.tier || 'proc-reaper',
      concurrent: this._processes.size,
    });

    const touch = (stream) => {
      if (stream === 'stdout' && stdoutBuf.totalBytes >= activityCutoffBytes) return;
      if (stream === 'stderr' && stderrBuf.totalBytes >= activityCutoffBytes) return;
      if (stdoutBuf.totalBytes >= activityCutoffBytes && stderrBuf.totalBytes >= activityCutoffBytes) return;
      entry.lastActivityAt = Date.now();
      entry.hadActivity = true;
    };

    return { child, stdout: stdoutBuf, stderr: stderrBuf, promise, abort, touch, containment };
  }

  /**
   * Acquire a virtual concurrency slot for a warm RPC worker (omp-rpc-pool).
   *
   * Warm workers are long-lived children the sandbox did not spawn itself,
   * but while a turn is in flight they consume exactly the same resources a
   * spawned CLI does: the agent's exclusivity slot, the global concurrent
   * limit, and the per-provider/per-backend (local-gpu) pools. This method
   * enforces the same caps as spawn() and registers a virtual entry under a
   * 'vslot:<seq>' key so those checks — and monitoring — see the worker.
   *
   * @param {Object} meta - same shape as spawn()'s meta (agent/provider/backend)
   * @returns {string} slotId for releaseVirtualSlot()
   * @throws when any cap is exceeded (same messages as spawn())
   */
  acquireVirtualSlot(meta = {}) {
    // Per-agent exclusivity: one process per agent at all times — real or virtual.
    if (this._enabled && meta.agent) {
      const agentId = meta.agent.toLowerCase();
      const alreadyRunning = [...this._processes.values()].some(
        p => p.agent && p.agent.toLowerCase() === agentId
      );
      if (alreadyRunning) {
        log.warn('Per-agent exclusivity: duplicate virtual slot blocked', { agent: meta.agent });
        throw new Error(
          `Sandbox: agent ${meta.agent} already has an active process`
        );
      }
    }

    // Concurrent process limit check (virtual entries count — they occupy a worker)
    if (this._enabled && this._processes.size >= this._maxConcurrent) {
      log.warn('Concurrent limit reached', {
        limit: this._maxConcurrent,
        active: this._processes.size,
        agent: meta.agent,
      });
      throw new Error(
        `Sandbox: concurrent process limit reached (${this._maxConcurrent}). ` +
        `Active: ${[...this._processes.values()].map(p => p.agent || p.cmd).join(', ')}`
      );
    }

    // Per-provider concurrency limit
    if (this._enabled && meta.provider && this._maxPerProvider[meta.provider]) {
      const cap = this._maxPerProvider[meta.provider];
      const active = [...this._processes.values()].filter(p => p.provider === meta.provider).length;
      if (active >= cap) {
        log.warn('Per-provider concurrent limit reached', {
          provider: meta.provider, limit: cap, active, agent: meta.agent,
        });
        throw new Error(
          `Sandbox: per-provider limit reached for ${meta.provider} (${cap}). ` +
          `Active: ${[...this._processes.values()].filter(p => p.provider === meta.provider).map(p => p.agent).join(', ')}`
        );
      }
    }

    // Per-BACKEND concurrency limit — same normalization as spawn()
    const backend = meta.backend && !Object.hasOwn(this._maxPerBackend, meta.backend)
      ? meta.defaultBackend || meta.backend
      : meta.backend || null;
    if (this._enabled && backend && Object.hasOwn(this._maxPerBackend, backend) && this._maxPerBackend[backend]) {
      const cap = this._maxPerBackend[backend];
      const group = [...this._processes.values()].filter(p => p.backend === backend);
      if (group.length >= cap) {
        log.warn('Per-backend concurrent limit reached', {
          backend, limit: cap, active: group.length, agent: meta.agent, provider: meta.provider,
        });
        throw new Error(
          `Sandbox: per-backend limit reached for ${backend} (${cap}). ` +
          `Active: ${group.map(p => `${p.agent}(${p.provider})`).join(', ')}`
        );
      }
    }

    const slotId = 'vslot:' + (++this._vslotSeq);
    this._processes.set(slotId, {
      child: null,
      agent: meta.agent || 'unknown',
      agentId: meta.agentId || null,
      provider: meta.provider || null,
      backend,
      taskId: meta.taskId || null,
      kind: meta.kind || 'chat',
      maxLifetimeMs: null,
      cmd: 'omp-rpc',
      startedAt: Date.now(),
      stdout: new CappedBuffer(0),
      stderr: new CappedBuffer(0),
      virtual: true,
    });
    return slotId;
  }

  /**
   * Release a virtual slot acquired via acquireVirtualSlot(). Deleting the
   * entry frees the agent/provider/backend capacity it was holding.
   */
  releaseVirtualSlot(slotId) {
    if (slotId == null) return false;
    const entry = this._processes.get(slotId);
    if (!entry || entry.virtual !== true) return false;
    this._processes.delete(slotId);
    return true;
  }

  /**
   * Get snapshot of all active processes for monitoring/health endpoint.
   */
  getActiveProcesses() {
    const now = Date.now();
    return [...this._processes.entries()].map(([pid, entry]) => ({
      pid: entry.virtual ? null : pid,
      virtual: entry.virtual === true,
      agent: entry.agent,
      ...(entry.agentId ? { agentId: entry.agentId } : {}),
      ...(entry.attemptId ? { attemptId: entry.attemptId } : {}),
      taskId: entry.taskId,
      kind: entry.kind || null,
      cmd: entry.cmd,
      runningMs: now - entry.startedAt,
      stdoutBytes: entry.stdout.bytes,
      stderrBytes: entry.stderr.bytes,
    }));
  }

  /**
   * Kill a single process by PID — used by cookie reconciliation for stuck/orphan processes.
   * SIGTERM → grace → SIGKILL. Removes from process registry and emits event.
   *
   * @param {number} pid - process ID to kill
   * @param {string} [reason='reconcile'] - reason for the kill (logged + emitted)
   */
  killProcess(pid, reason = 'reconcile') {
    const info = this._processes.get(pid);
    if (!info) {
      log.debug('killProcess: pid not in registry', { pid, reason });
      return Promise.resolve({ forced: false, teardown: null });
    }

    // Virtual slots have no numeric pid — process.kill would throw on the
    // 'vslot:<seq>' string key. Just unregister; the pool owns the worker.
    if (info.virtual || !Number.isInteger(pid)) {
      this._processes.delete(pid);
      log.debug('Unregistered virtual slot', { slotId: pid, agent: info.agent, reason });
      return Promise.resolve({ forced: false, teardown: null });
    }

    info.killing = true;
    info.killReason = info.killReason || reason;
    log.warn('Killing single process', { pid, agent: info.agent, taskId: info.taskId, reason });

    // Route through containment teardown and await completion before releasing slot.
    return this._triggerContainmentKill(info, pid, reason).finally(() => {
      if (this._processes.get(pid) === info) {
        this._processes.delete(pid);
      }
      if (this._onEvent && !info.killEventEmitted) {
        info.killEventEmitted = true;
        this._onEvent('sandbox:process_killed', {
          pid, agent: info.agent, taskId: info.taskId,
          reason, runningMs: Date.now() - info.startedAt,
        });
      }
    });
  }

  /**
   * Kill all active processes — for graceful shutdown — with bounded liveness
   * polling so callers know whether every process actually exited or remains
   * stuck (e.g. D-state).
   *
   * Returns { cleaned, forced, settled, stuckPids }.
   */
  async killAll(reason = 'shutdown', options = {}) {
    // Stop reaper before cleanup
    if (this._reaperInterval) {
      clearInterval(this._reaperInterval);
      this._reaperInterval = null;
    }

    if (this._processes.size === 0) {
      return { cleaned: 0, forced: 0, settled: true, stuckPids: [] };
    }

    const entries = [...this._processes.entries()];
    const count = entries.length;
    log.info('Killing all processes', { count, reason });

    const realEntries = entries.filter(([, info]) => !info.virtual);

    // Route every real process through containment teardown in parallel
    // (virtual slots skipped — the pool owns their lifecycle).
    const results = await Promise.allSettled(
      realEntries.map(([pid, info]) => {
        info.killing = true;
        info.killReason = info.killReason || reason;
        return this._triggerContainmentKill(info, pid, reason);
      }),
    );

    let forced = 0;
    const undrainedCgroupPids = new Set();
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === 'fulfilled') {
        if (r.value?.forced) forced++;
        if (r.value?.teardown?.cgroupDrained === false) {
          const [pid] = realEntries[i];
          if (Number.isInteger(pid) && pid > 1) undrainedCgroupPids.add(pid);
        }
      }
    }

    const readProcFile = options.readFile || readFileSync;
    const hasCustomKill = this._hasCustomKill;
    const pollTimeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.max(0, options.timeoutMs)
      : Math.min(Math.max(this._containmentDrainTimeoutMs ?? 500, 100), 2000);
    const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0
      ? options.pollMs
      : 25;
    const sleepFn = options.sleep || ((ms) => new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    }));

    const isPidAlive = (pid) => {
      if (!this._isSafeTargetPgid(pid)) return false;
      let groupAlive = false;
      let procAlive = false;
      try {
        this._killFn(-pid, 0);
        groupAlive = true;
      } catch (err) {
        if (err?.code === 'EPERM') groupAlive = true;
      }
      try {
        this._killFn(pid, 0);
        procAlive = true;
      } catch (err) {
        if (err?.code === 'EPERM') procAlive = true;
      }
      if (!groupAlive && !procAlive) return false;
      if (procAlive && (!hasCustomKill || options.readFile)) {
        try {
          const stat = readProcFile(`/proc/${pid}/stat`, 'utf8');
          const parsed = parseProcStat(stat);
          if (parsed?.state === 'Z') return false;
        } catch (err) {
          if (!hasCustomKill && err?.code === 'ENOENT') return false;
        }
      }
      return true;
    };

    const realPids = realEntries
      .map(([pid]) => pid)
      .filter((pid) => Number.isInteger(pid) && pid > 1);

    let alivePids = realPids.filter((pid) => isPidAlive(pid));
    if (alivePids.length > 0 && pollTimeoutMs > 0) {
      const deadline = Date.now() + pollTimeoutMs;
      while (alivePids.length > 0 && Date.now() < deadline) {
        await sleepFn(pollMs);
        alivePids = alivePids.filter((pid) => isPidAlive(pid));
      }
    }

    const stuckSet = new Set([...alivePids, ...undrainedCgroupPids]);
    const stuckPids = [...stuckSet];
    const settled = stuckPids.length === 0;
    if (!settled) {
      log.warn('Sandbox processes did not fully settle before shutdown deadline', {
        reason,
        stuckPids,
      });
    }

    this._processes.clear();
    return { cleaned: count, forced, settled, stuckPids };
  }

  /**
   * Kill every registered process belonging to an agent (case-insensitive).
   * Used by probe/validation timeouts: an abandoned probe CLI holds the
   * per-agent exclusivity slot, wedging every later dispatch with
   * "already has an active process" until the process dies on its own.
   *
   * @param {string} agentName - agent name or id as recorded at spawn
   * @param {string} [reason='probe_timeout']
   * @returns {number} count of processes killed
   */
  killByAgent(agentName, reason = 'probe_timeout') {
    if (!agentName) return 0;
    const needle = String(agentName).toLowerCase();
    let killed = 0;
    for (const [pid, info] of [...this._processes]) {
      if (info.agent && String(info.agent).toLowerCase() === needle) {
        this.killProcess(pid, reason);
        killed++;
      }
    }
    return killed;
  }

  get activeCount() { return this._processes.size; }
  get maxConcurrent() { return this._maxConcurrent; }
  get maxOutputBytes() { return this._maxOutputBytes; }
}
