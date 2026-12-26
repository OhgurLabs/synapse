// 3-tier process containment and fail-soft orphan/descendant reaper.
//
// Tier 1 (Primary):   Writable delegated cgroup v2 directory per attempt
//                     (atomic kernel kill via cgroup.kill='1', await populated 0, rmdir).
// Tier 2 (Fallback):  Zero-compile Python 3 stdlib PR_SET_CHILD_SUBREAPER shim
//                     (src/containment/subreaper-shim.py) so setsid() grandchildren
//                     reparent to the attempt shim rather than PID 1.
// Tier 3 (Safety Net): Fail-soft Linux /proc reaper matching ONLY:
//                       - SYNAPSE_ATTEMPT_ID (NEVER '*TOKEN' — stripped by DEFAULT_ENV_DENY)
//                       - SYNAPSE_SANDBOX_OWNER (dead owners only)
//                       - Retired worktreePath / '(deleted)' .synapse-worktrees/<id> cwds
//                       - Transitive ppid/pgid closure (catches Chromium zygotes that strip env)
//                     Protected: process.pid, process.ppid, ancestors, own PGID,
//                     live attempts, live owners, other UIDs. Never matches by name or CPU%.
//
// Zero native compilation in src/, zero unshare calls, zero raw environ logging (A08).

import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from './logger.js';

const log = createLogger('containment');

export const ATTEMPT_ID_ENV = 'SYNAPSE_ATTEMPT_ID';
export const SANDBOX_OWNER_ENV = 'SYNAPSE_SANDBOX_OWNER';
export const ATTEMPT_CGROUP_ENV = 'SYNAPSE_ATTEMPT_CGROUP';
export const OMP_DAEMON_DIR_ENV = 'OMP_DAEMON_DIR';
export const OMP_DAEMON_IDLE_GRACE_ENV = 'OMP_DAEMON_IDLE_GRACE_MS';
export const SUBREAPER_CTL_FD_ENV = 'SYNAPSE_SUBREAPER_CTL_FD';
export const SUBREAPER_GRACE_MS_ENV = 'SYNAPSE_SUBREAPER_GRACE_MS';
export const OMP_DAEMON_DIR_MAX_BYTES = 25;

export const SUBREAPER_SHIM_PATH = fileURLToPath(
  new URL('./containment/subreaper-shim.py', import.meta.url),
);

const DEFAULT_CGROUP_ROOT = '/sys/fs/cgroup';
const DEFAULT_SELF_CGROUP = '/proc/self/cgroup';
const DEFAULT_REAP_GRACE_MS = 250;
const DEFAULT_DRAIN_TIMEOUT_MS = 2000;
const DEFAULT_DRAIN_POLL_MS = 25;
const DEFAULT_MAX_SCAN = 4096;

let _cachedCaps = null;

// ─── Shared-daemon isolation & naming helpers ─────────────────────────

/**
 * Build OMP per-attempt daemon isolation env vars.
 * Path length is strictly <= 25 bytes ('/tmp/syn-omp-' + 12 hex) to stay well
 * within the 108-byte AF_UNIX socket path limit even with nested socket files.
 */
export function buildOmpDaemonEnv(idSeed = null) {
  let hex;
  if (typeof idSeed === 'string' && /^[0-9a-f]{12,}$/i.test(idSeed)) {
    hex = idSeed.slice(0, 12).toLowerCase();
  } else {
    hex = randomBytes(6).toString('hex');
  }
  const dir = `/tmp/syn-omp-${hex}`;
  if (Buffer.byteLength(dir, 'utf8') > OMP_DAEMON_DIR_MAX_BYTES) {
    throw new Error(`OMP_DAEMON_DIR exceeds ${OMP_DAEMON_DIR_MAX_BYTES}B limit: ${dir}`);
  }
  return {
    [OMP_DAEMON_DIR_ENV]: dir,
    [OMP_DAEMON_IDLE_GRACE_ENV]: '500',
  };
}

/**
 * Sanitize an attempt/worker identifier into a safe cgroup directory name.
 */
export function sanitizeCgroupSegment(raw) {
  const cleaned = String(raw || '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 48);
  return cleaned || `att-${randomBytes(6).toString('hex')}`;
}

// ─── Linux /proc parsers (pure, fail-soft, secret-free) ───────────────

/**
 * Parse /proc/<pid>/stat safely, tolerating spaces and parens inside comm.
 */
export function parseProcStat(statText) {
  if (typeof statText !== 'string') return null;
  const openParen = statText.indexOf('(');
  const closeParen = statText.lastIndexOf(')');
  if (openParen < 0 || closeParen <= openParen) return null;
  const pid = Number.parseInt(statText.slice(0, openParen).trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const comm = statText.slice(openParen + 1, closeParen);
  const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
  // Suffix starts at field 3 (state); starttime is field 22 (index 19).
  if (fields.length < 20) return null;
  const state = fields[0];
  const ppid = Number.parseInt(fields[1], 10);
  const pgid = Number.parseInt(fields[2], 10);
  const sid = Number.parseInt(fields[3], 10);
  const startTime = fields[19];
  if (!/^\d+$/.test(startTime)) return null;
  return {
    pid,
    comm,
    state,
    ppid: Number.isInteger(ppid) ? ppid : 0,
    pgid: Number.isInteger(pgid) ? pgid : 0,
    sid: Number.isInteger(sid) ? sid : 0,
    startTime,
  };
}

/**
 * Read a process's birth timestamp (field 22) from /proc/<pid>/stat.
 */
export function readProcessStartTime(pid, readFile = readFileSync) {
  const parsed = parseProcStat(readFile(`/proc/${pid}/stat`, 'utf8'));
  if (!parsed) throw new Error(`Missing process start time for pid ${pid}`);
  return parsed.startTime;
}

/**
 * Verify a PID still refers to the same process instance (guards against PID reuse).
 */
export function verifyPidIdentity(pid, expectedStartTime, options = {}) {
  const readFile = options.readFile || readFileSync;
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (!expectedStartTime) return false;
  try {
    const parsed = parseProcStat(readFile(`/proc/${pid}/stat`, 'utf8'));
    return Boolean(parsed && parsed.startTime === String(expectedStartTime));
  } catch {
    return false;
  }
}

/**
 * Extract ONLY provenance keys (SYNAPSE_ATTEMPT_ID, SYNAPSE_SANDBOX_OWNER) from
 * NUL-separated /proc/<pid>/environ bytes. Never retains or returns arbitrary env
 * vars or values (A08).
 */
export function parseProvenanceEnv(rawEnviron) {
  let attemptId = null;
  let owner = null;
  if (rawEnviron == null) return { attemptId, owner };
  const text = Buffer.isBuffer(rawEnviron) ? rawEnviron.toString('utf8') : String(rawEnviron);
  const attemptPrefix = `${ATTEMPT_ID_ENV}=`;
  const ownerPrefix = `${SANDBOX_OWNER_ENV}=`;
  for (const kv of text.split('\0')) {
    if (attemptId === null && kv.startsWith(attemptPrefix)) {
      const val = kv.slice(attemptPrefix.length).trim();
      if (val) attemptId = val;
    } else if (owner === null && kv.startsWith(ownerPrefix)) {
      const val = kv.slice(ownerPrefix.length).trim();
      if (val) owner = val;
    }
    if (attemptId !== null && owner !== null) break;
  }
  return { attemptId, owner };
}

/**
 * Check whether a SYNAPSE_SANDBOX_OWNER marker belongs to a live process.
 * Format: "<pid>:<startTime>:<uuid>" (current) or "<pid>-..." (legacy).
 */
export function isOwnerAlive(owner, options = {}) {
  const readStartTime = options.readStartTime || ((pid) => readProcessStartTime(pid, options.readFile || readFileSync));
  const kill = options.kill || process.kill.bind(process);
  const raw = String(owner || '');
  const current = /^(\d+):(\d+):/.exec(raw);
  const legacy = /^(\d+)-/.exec(raw);
  const pid = Number(current?.[1] || legacy?.[1]);
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    kill(pid, 0);
    if (current) return readStartTime(pid) === current[2];
    return true; // Legacy owners lack birth marker; fail safe by treating as alive.
  } catch {
    return false;
  }
}

/**
 * Read real UID from /proc/<pid>/status. Returns integer UID or null.
 */
export function readProcessUid(pid, readFile = readFileSync) {
  try {
    const status = readFile(`/proc/${pid}/status`, 'utf8');
    const m = /^Uid:\s*(\d+)/m.exec(status);
    return m ? Number.parseInt(m[1], 10) : null;
  } catch {
    return null;
  }
}

/**
 * Collect the ancestor PID chain (including startPid itself) and their PGIDs.
 */
export function getProcessAncestors(startPid = process.pid, options = {}) {
  const readFile = options.readFile || readFileSync;
  const maxDepth = options.maxDepth || 64;
  const ancestorPids = new Set();
  const ancestorPgids = new Set();
  let pid = startPid;
  for (let depth = 0; Number.isInteger(pid) && pid > 1 && depth < maxDepth; depth++) {
    if (ancestorPids.has(pid)) break;
    ancestorPids.add(pid);
    try {
      const stat = parseProcStat(readFile(`/proc/${pid}/stat`, 'utf8'));
      if (stat) {
        if (stat.pgid > 0) ancestorPgids.add(stat.pgid);
        pid = stat.ppid;
        continue;
      }
    } catch { /* fallback to status below */ }
    try {
      const status = readFile(`/proc/${pid}/status`, 'utf8');
      const m = /^PPid:\s*(\d+)/m.exec(status);
      if (!m) break;
      pid = Number.parseInt(m[1], 10);
    } catch {
      break;
    }
  }
  return { ancestorPids, ancestorPgids };
}

/**
 * Strip Linux's trailing " (deleted)" suffix from /proc/<pid>/cwd readlink output.
 */
export function normalizeProcCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd) return { path: '', isDeleted: false };
  const suffix = ' (deleted)';
  if (cwd.endsWith(suffix)) {
    return { path: cwd.slice(0, -suffix.length).replace(/\/+$/, ''), isDeleted: true };
  }
  return { path: cwd.replace(/\/+$/, ''), isDeleted: false };
}

/**
 * Extract attemptId from a .synapse-worktrees/<attemptId>[/...] cwd string.
 */
export function extractWorktreeAttemptId(cwd) {
  const { path, isDeleted } = normalizeProcCwd(cwd);
  if (!path) return null;
  const m = /^(.*\/\.synapse-worktrees\/([^/]+))(?:\/.*)?$/.exec(path);
  if (!m) return null;
  return {
    worktreePath: m[1],
    attemptId: m[2],
    isDeleted,
  };
}

/**
 * Check whether a /proc/<pid>/cwd value lies at or inside a retired worktreePath
 * (matching both live paths and paths carrying the " (deleted)" suffix).
 */
export function isMatchingWorktreeCwd(cwd, retiredWorktreePath) {
  if (!cwd || !retiredWorktreePath) return false;
  const target = normalizeProcCwd(String(retiredWorktreePath)).path;
  const current = normalizeProcCwd(String(cwd)).path;
  if (!target || !current) return false;
  return current === target || current.startsWith(`${target}/`);
}

// ─── Tier 1: Delegated cgroup v2 detection & handle ───────────────────

function parseSelfCgroupV2Path(content) {
  if (typeof content !== 'string') return null;
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith('0::')) {
      return line.slice(3).trim() || '/';
    }
  }
  return null;
}

function defaultCanWrite(path) {
  accessSync(path, fsConstants.W_OK);
  return true;
}

/**
 * Detect writable delegated cgroup v2 directory for per-attempt isolation.
 * For systemd DelegateSubgroup=supervisor, probes the sibling <parent>/attempts
 * directory before <self>/attempts. Probes with an actual mkdir+rmdir.
 */
export function detectCgroupV2(options = {}) {
  const platform = options.platform || process.platform;
  const unavailable = (reason) => ({
    available: false,
    reason,
    basePath: null,
    attemptsDir: null,
    hasKill: false,
    hasEvents: false,
  });

  if (platform !== 'linux') return unavailable('non-linux');

  const readFile = options.readFile || readFileSync;
  const exists = options.existsSync || existsSync;
  const canWrite = options.canWrite || defaultCanWrite;
  const mkdir = options.mkdirSync || mkdirSync;
  const rmdir = options.rmdirSync || rmdirSync;
  const selfCgroupPath = options.selfCgroupPath || DEFAULT_SELF_CGROUP;
  const cgroupRoot = options.cgroupRoot || DEFAULT_CGROUP_ROOT;

  let selfRaw;
  try {
    selfRaw = readFile(selfCgroupPath, 'utf8');
  } catch (err) {
    return unavailable(`self-cgroup-unreadable:${err.code || 'err'}`);
  }
  const relPath = parseSelfCgroupV2Path(selfRaw);
  if (!relPath) return unavailable('not-cgroup-v2');

  const selfDir = join(cgroupRoot, relPath === '/' ? '' : relPath);
  const candidates = selfDir.endsWith('/supervisor')
    ? [dirname(selfDir), selfDir]
    : [selfDir];

  for (const basePath of candidates) {
    if (!exists(join(basePath, 'cgroup.procs'))) continue;
    const attemptsDir = join(basePath, 'attempts');
    const probeDir = join(attemptsDir, `.probe-${process.pid}-${randomBytes(4).toString('hex')}`);
    let createdAttempts = false;
    try {
      if (!exists(attemptsDir)) {
        mkdir(attemptsDir, { recursive: false });
        createdAttempts = true;
      }
      mkdir(probeDir, { recursive: false });
      const hasProcs = exists(join(probeDir, 'cgroup.procs'));
      if (hasProcs) canWrite(join(probeDir, 'cgroup.procs'));
      const hasKill = exists(join(probeDir, 'cgroup.kill'));
      const hasEvents = exists(join(probeDir, 'cgroup.events'));
      try { rmdir(probeDir); } catch { /* ignore */ }
      if (!hasProcs) {
        if (createdAttempts) {
          try { rmdir(attemptsDir); } catch { /* ignore */ }
        }
        continue;
      }
      return {
        available: true,
        reason: null,
        basePath,
        attemptsDir,
        hasKill,
        hasEvents,
      };
    } catch {
      try { rmdir(probeDir); } catch { /* ignore */ }
      if (createdAttempts) {
        try { rmdir(attemptsDir); } catch { /* ignore */ }
      }
    }
  }

  return unavailable('no-writable-delegated-cgroup');
}

function parsePopulatedEvent(content) {
  if (typeof content !== 'string') return null;
  const m = /^populated\s+(\d+)/m.exec(content);
  if (!m) return null;
  return Number.parseInt(m[1], 10);
}

/**
 * Create a per-attempt cgroup v2 directory handle.
 * Returns null if creation fails (caller falls back to Tier 2/3).
 */
export function createCgroupAttempt(attemptId, options = {}) {
  const cgroupInfo = options.cgroupInfo || detectCgroupV2(options);
  if (!cgroupInfo?.available || !cgroupInfo.attemptsDir) return null;

  const mkdir = options.mkdirSync || mkdirSync;
  const rmdir = options.rmdirSync || rmdirSync;
  const writeFile = options.writeFileSync || writeFileSync;
  const readFile = options.readFile || readFileSync;
  const exists = options.existsSync || existsSync;
  const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const killFn = options.kill || process.kill.bind(process);

  const segment = sanitizeCgroupSegment(attemptId);
  const dirName = `${segment}-${randomBytes(4).toString('hex')}`;
  const cgroupPath = join(cgroupInfo.attemptsDir, dirName);

  try {
    mkdir(cgroupPath, { recursive: false });
  } catch (err) {
    log.debug('Failed to create attempt cgroup; falling back', { error: err.code || err.message });
    return null;
  }

  const procsPath = join(cgroupPath, 'cgroup.procs');
  const killPath = join(cgroupPath, 'cgroup.kill');
  const eventsPath = join(cgroupPath, 'cgroup.events');
  const hasKill = exists(killPath);
  const hasEvents = exists(eventsPath);
  let removed = false;

  const readPids = () => {
    try {
      const raw = readFile(procsPath, 'utf8');
      return raw.split(/\s+/).map((s) => Number.parseInt(s, 10)).filter((n) => Number.isInteger(n) && n > 1);
    } catch {
      return [];
    }
  };

  const addPid = (pid) => {
    if (removed || !Number.isInteger(pid) || pid <= 1) return false;
    try {
      writeFile(procsPath, `${pid}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const isPopulated = () => {
    if (removed) return false;
    if (hasEvents) {
      try {
        const pop = parsePopulatedEvent(readFile(eventsPath, 'utf8'));
        if (pop !== null) return pop > 0;
      } catch (err) {
        if (err.code === 'ENOENT') return false;
      }
    }
    try {
      return readPids().length > 0;
    } catch {
      return false;
    }
  };

  const waitPopulatedZero = async (timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS, pollMs = DEFAULT_DRAIN_POLL_MS) => {
    const start = Date.now();
    const deadline = start + Math.max(0, timeoutMs);
    while (true) {
      if (!isPopulated()) {
        return { drained: true, elapsedMs: Date.now() - start };
      }
      if (Date.now() >= deadline) {
        return { drained: false, elapsedMs: Date.now() - start };
      }
      await sleep(pollMs);
    }
  };

  const kill = async ({ graceMs = DEFAULT_REAP_GRACE_MS } = {}) => {
    if (removed) return { killed: true, method: 'already-removed' };
    if (hasKill) {
      try {
        writeFile(killPath, '1\n');
        return { killed: true, method: 'cgroup.kill' };
      } catch (err) {
        if (err.code === 'ENOENT') return { killed: true, method: 'gone' };
        // Fall through to cgroup.procs signaling below.
      }
    }
    const { ancestorPids } = getProcessAncestors(process.pid, { readFile });
    const myPids = new Set([...ancestorPids, process.pid]);
    const pids = readPids().filter((p) => !myPids.has(p));
    for (const pid of pids) {
      try { killFn(pid, 'SIGTERM'); } catch { /* already dead */ }
    }
    if (pids.length > 0 && graceMs > 0) {
      await sleep(graceMs);
    }
    for (const pid of readPids()) {
      if (myPids.has(pid)) continue;
      try { killFn(pid, 'SIGKILL'); } catch { /* already dead */ }
    }
    return { killed: true, method: 'cgroup.procs' };
  };

  const cleanup = async ({ timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS, pollMs = DEFAULT_DRAIN_POLL_MS, graceMs = DEFAULT_REAP_GRACE_MS } = {}) => {
    if (removed) return { drained: true, removed: true, elapsedMs: 0 };
    await kill({ graceMs });
    const wait = await waitPopulatedZero(timeoutMs, pollMs);
    try {
      rmdir(cgroupPath);
      removed = true;
    } catch (err) {
      if (err.code === 'ENOENT') {
        removed = true;
      } else {
        log.warn('Attempt cgroup rmdir deferred', { cgroupPath, error: err.code || err.message });
      }
    }
    return { drained: wait.drained, removed, elapsedMs: wait.elapsedMs };
  };

  return {
    id: dirName,
    path: cgroupPath,
    procsPath,
    hasKill,
    hasEvents,
    addPid,
    readPids,
    isPopulated,
    waitPopulatedZero,
    kill,
    cleanup,
  };
}

/**
 * Terminate all attempt cgroups under the delegated cgroup v2 attempts dir
 * and verify each drains to populated 0 / no remaining non-protected PIDs
 * within a bounded timeout. Never kills self, parent, ancestors, or protected PIDs.
 *
 * Returns { settled: boolean, stuckPids: number[] }.
 */
export async function killAllAttemptCgroups(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'linux') return { settled: true, stuckPids: [] };

  const readFile = options.readFile || readFileSync;
  const readDir = options.readdirSync || readdirSync;
  const exists = options.existsSync || existsSync;
  const writeFile = options.writeFileSync || writeFileSync;
  const rmdir = options.rmdirSync || rmdirSync;
  const killFn = options.kill || process.kill.bind(process);
  const sleep = options.sleep || ((ms) => new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  }));

  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(0, options.timeoutMs)
    : DEFAULT_DRAIN_TIMEOUT_MS;
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0
    ? options.pollMs
    : DEFAULT_DRAIN_POLL_MS;
  const graceMs = Number.isFinite(options.graceMs)
    ? Math.max(0, options.graceMs)
    : DEFAULT_REAP_GRACE_MS;

  const cgroupInfo = options.attemptsDir
    ? { available: true, attemptsDir: options.attemptsDir }
    : (options.cgroupInfo || detectCgroupV2(options));
  const attemptsDir = cgroupInfo?.attemptsDir;
  if (!attemptsDir || !exists(attemptsDir)) {
    return { settled: true, stuckPids: [] };
  }

  const myPid = Number.isInteger(options.myPid) ? options.myPid : process.pid;
  const myPpid = Number.isInteger(options.myPpid) ? options.myPpid : process.ppid;
  const { ancestorPids } = getProcessAncestors(myPid, { readFile });
  const protectedPids = new Set(ancestorPids);
  protectedPids.add(myPid);
  if (myPpid > 1) protectedPids.add(myPpid);
  if (options.protectedPids) {
    for (const p of options.protectedPids) {
      if (Number.isInteger(p) && p > 0) protectedPids.add(p);
    }
  }

  const cgroupRoot = options.cgroupRoot || DEFAULT_CGROUP_ROOT;
  const selfCgroupPath = options.selfCgroupPath || DEFAULT_SELF_CGROUP;
  let selfCgroupDir = null;
  try {
    const rel = parseSelfCgroupV2Path(readFile(selfCgroupPath, 'utf8'));
    if (rel) selfCgroupDir = resolve(join(cgroupRoot, rel === '/' ? '' : rel));
  } catch { /* unreadable self cgroup; PID protection still applies */ }

  let entries;
  try {
    entries = readDir(attemptsDir);
  } catch (err) {
    log.debug('killAllAttemptCgroups: attempts dir unreadable', { attemptsDir, error: err.code || err.message });
    return { settled: true, stuckPids: [] };
  }

  const readPids = (cgPath) => {
    try {
      const raw = readFile(join(cgPath, 'cgroup.procs'), 'utf8');
      return raw.split(/\s+/).map((s) => Number.parseInt(s, 10)).filter((n) => Number.isInteger(n) && n > 1);
    } catch {
      return [];
    }
  };

  const getStatus = (cgPath) => {
    const pids = readPids(cgPath);
    const killablePids = pids.filter((p) => !protectedPids.has(p));
    const hasProtected = pids.length > killablePids.length;
    const eventsPath = join(cgPath, 'cgroup.events');
    let pop = null;
    if (exists(eventsPath)) {
      try {
        pop = parsePopulatedEvent(readFile(eventsPath, 'utf8'));
      } catch (err) {
        if (err.code === 'ENOENT') {
          return { exists: false, populated: false, pids: [], killablePids: [], hasProtected: false, pop: 0 };
        }
      }
    }
    const populated = pop !== null ? pop > 0 : pids.length > 0;
    // If the cgroup only holds protected self/parent PIDs, do not report it stuck.
    const unsettled = hasProtected
      ? killablePids.length > 0
      : (killablePids.length > 0 || (pop !== null && pop > 0));
    return { exists: true, populated, pids, killablePids, hasProtected, pop, unsettled };
  };

  const targets = [];
  for (const rawName of entries) {
    const name = String(rawName);
    if (!name || name.startsWith('.')) continue;
    const cgPath = resolve(join(attemptsDir, name));
    if (selfCgroupDir && (selfCgroupDir === cgPath || selfCgroupDir.startsWith(`${cgPath}/`))) {
      log.warn('killAllAttemptCgroups: skipping cgroup containing current process', { cgPath });
      continue;
    }
    const hasControl = exists(join(cgPath, 'cgroup.procs'))
      || exists(join(cgPath, 'cgroup.events'))
      || exists(join(cgPath, 'cgroup.kill'));
    if (!hasControl) continue;
    targets.push(cgPath);
  }

  if (targets.length === 0) return { settled: true, stuckPids: [] };

  const usedCgroupKill = new Set();
  const signaledTerm = new Set();
  const skippedProtected = new Set();

  // Phase 1: Issue atomic cgroup.kill (only when no protected PID resides inside)
  // or SIGTERM to individual non-protected PIDs.
  for (const cgPath of targets) {
    const status = getStatus(cgPath);
    if (!status.exists) continue;
    if (status.hasProtected) {
      skippedProtected.add(cgPath);
      if (status.killablePids.length === 0) continue;
      for (const pid of status.killablePids) {
        if (protectedPids.has(pid) || pid <= 1) continue;
        try {
          killFn(pid, 'SIGTERM');
          signaledTerm.add(cgPath);
        } catch { /* already gone */ }
      }
      continue;
    }

    const killPath = join(cgPath, 'cgroup.kill');
    if (exists(killPath)) {
      try {
        writeFile(killPath, '1\n');
        usedCgroupKill.add(cgPath);
        continue;
      } catch (err) {
        if (err.code === 'ENOENT') continue;
      }
    }

    for (const pid of status.killablePids) {
      if (protectedPids.has(pid) || pid <= 1) continue;
      try {
        killFn(pid, 'SIGTERM');
        signaledTerm.add(cgPath);
      } catch { /* already gone */ }
    }
  }

  // Phase 2: Wait for populated 0 / empty killable PIDs, escalating SIGTERM -> SIGKILL
  // after graceMs for any cgroup that did not use atomic cgroup.kill.
  const start = Date.now();
  const deadline = start + timeoutMs;
  let escalatedKill = false;
  let activeTargets = targets.slice();

  while (activeTargets.length > 0) {
    const elapsed = Date.now() - start;
    const shouldEscalate = !escalatedKill && elapsed >= graceMs;
    if (shouldEscalate) escalatedKill = true;

    const nextActive = [];
    for (const cgPath of activeTargets) {
      const status = getStatus(cgPath);
      if (!status.exists) continue;
      if (!status.unsettled) {
        if (!status.populated && !status.hasProtected) {
          try { rmdir(cgPath); } catch { /* ENOENT / EBUSY */ }
        }
        continue;
      }
      if (shouldEscalate && !usedCgroupKill.has(cgPath) && (signaledTerm.has(cgPath) || status.killablePids.length > 0)) {
        for (const pid of status.killablePids) {
          if (protectedPids.has(pid) || pid <= 1) continue;
          try { killFn(pid, 'SIGKILL'); } catch { /* already gone */ }
        }
      }
      nextActive.push(cgPath);
    }

    activeTargets = nextActive;
    if (activeTargets.length === 0 || Date.now() >= deadline) break;
    await sleep(pollMs);
  }

  const stuckPidSet = new Set();
  let anyUnsettled = false;
  for (const cgPath of activeTargets) {
    const status = getStatus(cgPath);
    if (!status.exists || !status.unsettled) {
      if (status.exists && !status.populated && !status.hasProtected) {
        try { rmdir(cgPath); } catch { /* ENOENT / EBUSY */ }
      }
      continue;
    }
    anyUnsettled = true;
    for (const pid of status.killablePids) {
      if (!protectedPids.has(pid) && pid > 1) stuckPidSet.add(pid);
    }
  }

  const stuckPids = [...stuckPidSet];
  const settled = !anyUnsettled && stuckPids.length === 0;
  if (!settled) {
    log.warn('Attempt cgroups did not fully settle before shutdown deadline', {
      stuckPids,
      unsettledCount: activeTargets.length,
    });
  }
  return { settled, stuckPids };
}

// ─── Tier 2: Python 3 stdlib PR_SET_CHILD_SUBREAPER detection ──────────

export function detectSubreaper(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'linux') {
    return { available: false, reason: 'non-linux', pythonPath: null, shimPath: SUBREAPER_SHIM_PATH };
  }
  const exists = options.existsSync || existsSync;
  const shimPath = options.shimPath || SUBREAPER_SHIM_PATH;
  if (!exists(shimPath)) {
    return { available: false, reason: 'shim-missing', pythonPath: null, shimPath };
  }
  let pythonPath = options.pythonPath || null;
  if (!pythonPath) {
    for (const candidate of ['/usr/bin/python3', '/bin/python3']) {
      if (exists(candidate)) {
        pythonPath = candidate;
        break;
      }
    }
  }
  if (!pythonPath) {
    const execSyncFn = options.execFileSync || execFileSync;
    try {
      const found = execSyncFn('which', ['python3'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (found) pythonPath = found;
    } catch { /* not found */ }
  }
  if (!pythonPath) {
    return { available: false, reason: 'python3-missing', pythonPath: null, shimPath };
  }
  return { available: true, reason: null, pythonPath, shimPath };
}

/**
 * Reset cached containment capability detection.
 */
export function resetContainmentCache() {
  _cachedCaps = null;
}

/**
 * Detect active containment capabilities across Tier 1/2/3.
 */
export function detectContainmentCapabilities(options = {}) {
  const hasOverrides = Boolean(
    options.forceRefresh || options.platform || options.readFile || options.existsSync
      || options.selfCgroupPath || options.cgroupRoot || options.pythonPath || options.shimPath,
  );
  if (_cachedCaps && !hasOverrides) return _cachedCaps;

  const platform = options.platform || process.platform;
  const cgroupV2 = detectCgroupV2(options);
  const subreaper = detectSubreaper(options);
  const tier = cgroupV2.available
    ? 'cgroup-v2'
    : (subreaper.available ? 'subreaper' : 'proc-reaper');

  const caps = { platform, tier, cgroupV2, subreaper };
  if (!hasOverrides) _cachedCaps = caps;
  return caps;
}

// ─── Tier 3: Fail-soft Linux /proc escaped-descendant reaper ──────────

function emptyReapResult() {
  return {
    reaped: 0,
    termSent: 0,
    killSent: 0,
    scanned: 0,
    skippedProtected: 0,
    matchedPids: [],
    reasons: {},
  };
}

function addReason(reasons, key) {
  reasons[key] = (reasons[key] || 0) + 1;
}

/**
 * Reap escaped descendant processes on Linux using strict provenance + worktree
 * CWD matching + transitive ppid/pgid closure (for Chromium zygotes that strip env).
 *
 * HARD INVARIANTS:
 *  - NEVER reads/matches any '*TOKEN' env var (DEFAULT_ENV_DENY strips /TOKEN$/i).
 *  - NEVER matches by process name (comm/cmdline) or CPU%.
 *  - NEVER signals process.pid, process.ppid, ancestors, own PGID, live attempts,
 *    live owners, or processes owned by a different UID.
 *  - Strictly fail-soft: non-Linux returns 0; EACCES/ENOENT/ESRCH ignored.
 *  - Zero raw environ contents logged or returned (A08).
 */
export async function reapEscapedDescendants(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'linux') return emptyReapResult();

  const attemptId = typeof options.attemptId === 'string' && options.attemptId.trim()
    ? options.attemptId.trim()
    : null;
  const worktreePath = typeof options.worktreePath === 'string' && options.worktreePath.trim()
    ? options.worktreePath.trim()
    : null;
  const ownerInstanceId = typeof options.ownerInstanceId === 'string' && options.ownerInstanceId.trim()
    ? options.ownerInstanceId.trim()
    : null;
  const reapDeadOwners = options.reapDeadOwners === true;
  const reapDeletedWorktrees = options.reapDeletedWorktrees === true;
  const dryRun = options.dryRun === true;
  const graceMs = Number.isFinite(options.graceMs) ? Math.max(0, options.graceMs) : DEFAULT_REAP_GRACE_MS;
  const maxScan = Number.isInteger(options.maxScan) && options.maxScan > 0 ? options.maxScan : DEFAULT_MAX_SCAN;

  const activeAttemptIds = new Set();
  if (options.activeAttemptIds && typeof options.activeAttemptIds[Symbol.iterator] === 'function') {
    for (const id of options.activeAttemptIds) {
      if (typeof id === 'string' && id.trim()) activeAttemptIds.add(id.trim());
    }
  }

  // Nothing concrete to match? Return immediately without scanning /proc.
  if (!attemptId && !worktreePath && !reapDeadOwners && !reapDeletedWorktrees) {
    return emptyReapResult();
  }

  const readDir = options.readdirSync || readdirSync;
  const readFile = options.readFile || readFileSync;
  const readLink = options.readlinkSync || readlinkSync;
  const killFn = options.kill || process.kill.bind(process);
  const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const myPid = Number.isInteger(options.myPid) ? options.myPid : process.pid;
  const myPpid = Number.isInteger(options.myPpid) ? options.myPpid : process.ppid;
  const myUid = Number.isInteger(options.myUid)
    ? options.myUid
    : (typeof process.getuid === 'function' ? process.getuid() : null);
  const ownerAliveFn = options.isOwnerAlive
    || ((owner) => isOwnerAlive(owner, { kill: killFn, readFile }));

  const { ancestorPids, ancestorPgids } = getProcessAncestors(myPid, { readFile });
  const protectedPids = new Set(ancestorPids);
  protectedPids.add(myPid);
  if (myPpid > 1) protectedPids.add(myPpid);
  if (options.protectedPids) {
    for (const p of options.protectedPids) {
      if (Number.isInteger(p) && p > 0) protectedPids.add(p);
    }
  }

  const protectedPgids = new Set(ancestorPgids);
  if (Number.isInteger(options.myPgid) && options.myPgid > 0) {
    protectedPgids.add(options.myPgid);
  }
  try {
    const myStat = parseProcStat(readFile(`/proc/${myPid}/stat`, 'utf8'));
    if (myStat && myStat.pgid > 0) protectedPgids.add(myStat.pgid);
  } catch { /* ignore */ }

  let entries;
  try {
    entries = readDir('/proc');
  } catch (err) {
    log.debug('Tier 3 reaper skipped: /proc unreadable', { error: err.code || err.message });
    return emptyReapResult();
  }

  const result = emptyReapResult();
  const procs = new Map(); // pid -> { pid, ppid, pgid, startTime, uid, attemptId, owner, cwd }
  const liveAttemptPids = new Set();

  for (const name of entries) {
    if (result.scanned >= maxScan) break;
    if (!/^\d+$/.test(String(name))) continue;
    const pid = Number.parseInt(name, 10);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    result.scanned++;

    let stat;
    try {
      stat = parseProcStat(readFile(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      continue; // disappeared or unreadable
    }
    if (!stat) continue;

    // UID guard: never touch processes belonging to another user.
    const uid = readProcessUid(pid, readFile);
    if (myUid !== null && uid !== null && uid !== myUid) continue;

    let envInfo = { attemptId: null, owner: null };
    try {
      envInfo = parseProvenanceEnv(readFile(`/proc/${pid}/environ`, 'utf8'));
    } catch {
      // EACCES/ENOENT on disappearing PID or stripped environ; keep scanning
      // so cwd & transitive ppid/pgid closure can still catch zygote workers.
    }

    let cwd = null;
    try {
      cwd = readLink(`/proc/${pid}/cwd`);
    } catch {
      cwd = null;
    }

    const proc = {
      pid,
      ppid: stat.ppid,
      pgid: stat.pgid,
      startTime: stat.startTime,
      uid,
      attemptId: envInfo.attemptId,
      owner: envInfo.owner,
      cwd,
    };
    procs.set(pid, proc);

    // Track live-attempt PIDs and PGIDs so closure can never spill into them.
    const wtFromCwd = cwd ? extractWorktreeAttemptId(cwd) : null;
    if (
      (proc.attemptId && activeAttemptIds.has(proc.attemptId))
      || (wtFromCwd && activeAttemptIds.has(wtFromCwd.attemptId))
    ) {
      liveAttemptPids.add(pid);
      if (proc.pgid > 0) protectedPgids.add(proc.pgid);
    }
    if (proc.owner && ownerInstanceId && proc.owner !== ownerInstanceId && ownerAliveFn(proc.owner)) {
      liveAttemptPids.add(pid);
      if (proc.pgid > 0) protectedPgids.add(proc.pgid);
    }
  }

  // Also ensure any protected PID's PGID is protected.
  for (const pid of protectedPids) {
    const p = procs.get(pid);
    if (p && p.pgid > 0) protectedPgids.add(p.pgid);
  }

  // Phase A: Direct seed matching (strict provenance / worktree CWD only).
  const matched = new Map(); // pid -> { proc, reason }
  const seedPgids = new Set();

  for (const [pid, proc] of procs) {
    if (protectedPids.has(pid) || liveAttemptPids.has(pid)) {
      if (
        (attemptId && proc.attemptId === attemptId)
        || (worktreePath && isMatchingWorktreeCwd(proc.cwd, worktreePath))
      ) {
        result.skippedProtected++;
      }
      continue;
    }
    if (proc.pgid > 0 && protectedPgids.has(proc.pgid)) {
      if (
        (attemptId && proc.attemptId === attemptId)
        || (worktreePath && isMatchingWorktreeCwd(proc.cwd, worktreePath))
      ) {
        result.skippedProtected++;
      }
      continue;
    }

    let reason = null;
    if (attemptId && proc.attemptId === attemptId && !activeAttemptIds.has(attemptId)) {
      reason = 'attempt_id';
    } else if (
      reapDeadOwners
      && proc.owner
      && (!ownerInstanceId || proc.owner !== ownerInstanceId)
      && !ownerAliveFn(proc.owner)
    ) {
      reason = 'dead_owner';
    } else if (worktreePath && isMatchingWorktreeCwd(proc.cwd, worktreePath)) {
      const wt = extractWorktreeAttemptId(proc.cwd);
      if (!wt || !activeAttemptIds.has(wt.attemptId)) {
        reason = 'worktree_cwd';
      }
    } else if (reapDeletedWorktrees && proc.cwd) {
      const wt = extractWorktreeAttemptId(proc.cwd);
      if (wt && wt.isDeleted && !activeAttemptIds.has(wt.attemptId)) {
        reason = 'deleted_worktree_cwd';
      }
    }

    if (reason) {
      matched.set(pid, { proc, reason });
      if (proc.pgid > 1 && !protectedPgids.has(proc.pgid)) {
        seedPgids.add(proc.pgid);
      }
    }
  }

  // Phase B: Transitive ppid and safe-pgid closure (catches env-stripped zygotes).
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const [pid, proc] of procs) {
      if (matched.has(pid)) continue;
      if (protectedPids.has(pid) || liveAttemptPids.has(pid)) continue;
      if (proc.pgid > 0 && protectedPgids.has(proc.pgid)) continue;

      if (matched.has(proc.ppid)) {
        matched.set(pid, { proc, reason: 'transitive_ppid' });
        if (proc.pgid > 1 && !protectedPgids.has(proc.pgid)) seedPgids.add(proc.pgid);
        expanded = true;
      } else if (proc.pgid > 1 && seedPgids.has(proc.pgid)) {
        matched.set(pid, { proc, reason: 'transitive_pgid' });
        expanded = true;
      }
    }
  }

  if (matched.size === 0) return result;

  // Phase C: SIGTERM -> grace -> SIGKILL with startTime identity verification.
  const verifyIdentity = options.verifyPidIdentity
    || ((pid, expectedStart) => verifyPidIdentity(pid, expectedStart, { readFile }));
  const survivors = [];

  for (const [pid, { proc, reason }] of matched) {
    result.matchedPids.push(pid);
    addReason(result.reasons, reason);
    if (dryRun) {
      result.reaped++;
      continue;
    }
    if (!verifyIdentity(pid, proc.startTime)) continue;
    try {
      killFn(pid, 'SIGTERM');
      result.termSent++;
      result.reaped++;
      survivors.push(proc);
    } catch { /* already dead / EPERM */ }
  }

  if (!dryRun && survivors.length > 0) {
    if (graceMs > 0) {
      await sleep(graceMs);
    }
    for (const proc of survivors) {
      if (!verifyIdentity(proc.pid, proc.startTime)) continue;
      try {
        killFn(proc.pid, 0);
      } catch {
        continue; // already exited
      }
      try {
        killFn(proc.pid, 'SIGKILL');
        result.killSent++;
      } catch { /* already dead / EPERM */ }
    }
  }

  if (result.reaped > 0) {
    log.info('Reaped escaped descendant processes', {
      attemptId,
      reaped: result.reaped,
      termSent: result.termSent,
      killSent: result.killSent,
      reasons: result.reasons,
      dryRun,
    });
  }

  return result;
}

// ─── Unified 3-tier launch & teardown orchestration ───────────────────

/**
 * Prepare a spawn configuration wrapped in the best available containment tier.
 *
 * Stamps SYNAPSE_ATTEMPT_ID (when attemptId is provided) and SYNAPSE_ATTEMPT_CGROUP
 * (when Tier 1 is active) onto the returned env. NEVER injects any '*TOKEN' env var.
 */
export function prepareContainedSpawn(cmd, args, options = {}) {
  const attemptId = options.attemptId || null;
  const worktreePath = options.worktreePath || null;
  const ownerInstanceId = options.ownerInstanceId || null;
  const graceMs = Number.isFinite(options.graceMs) ? options.graceMs : 2000;
  const effectiveArgs = Array.isArray(args) ? [...args] : [];
  const baseEnv = { ...(options.env || {}) };
  if (attemptId) baseEnv[ATTEMPT_ID_ENV] = String(attemptId);

  const caps = options.caps || detectContainmentCapabilities(options);
  const preferTier = options.preferTier || null;

  let cgroup = null;
  if ((!preferTier || preferTier === 'cgroup-v2') && caps.cgroupV2?.available) {
    cgroup = createCgroupAttempt(attemptId || `proc-${Date.now()}`, {
      ...options,
      cgroupInfo: caps.cgroupV2,
    });
    if (cgroup) {
      baseEnv[ATTEMPT_CGROUP_ENV] = cgroup.path;
    }
  }

  const useSubreaper = Boolean(
    caps.subreaper?.available
    && (preferTier === 'subreaper' || (!preferTier && true))
    && preferTier !== 'proc-reaper',
  );

  const tier = cgroup
    ? 'cgroup-v2'
    : (useSubreaper ? 'subreaper' : 'proc-reaper');

  let finalCmd = cmd;
  let finalArgs = effectiveArgs;
  let finalStdio = options.stdio || ['ignore', 'pipe', 'pipe'];
  let ctlFdIndex = null;

  if (useSubreaper && tier !== 'proc-reaper') {
    const stdioArr = Array.isArray(finalStdio) ? [...finalStdio] : [finalStdio, finalStdio, finalStdio];
    while (stdioArr.length < 3) stdioArr.push('ignore');
    ctlFdIndex = stdioArr.length;
    stdioArr.push('pipe'); // Parent holds write end; EOF signals shim to terminate subtree.
    finalStdio = stdioArr;
    baseEnv[SUBREAPER_CTL_FD_ENV] = String(ctlFdIndex);
    baseEnv[SUBREAPER_GRACE_MS_ENV] = String(graceMs);
    finalCmd = caps.subreaper.pythonPath;
    finalArgs = [caps.subreaper.shimPath, '--grace-ms', String(graceMs), '--ctl-fd', String(ctlFdIndex), '--', cmd, ...effectiveArgs];
  }

  let attachedChild = null;
  let childClosed = false;
  let childClosePromise = null;
  let tornDown = false;
  let teardownPromise = null;

  const attachChild = (child) => {
    attachedChild = child;
    if (child && typeof child.once === 'function') {
      childClosePromise = new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          childClosed = true;
          resolve();
          return;
        }
        child.once('close', () => {
          childClosed = true;
          resolve();
        });
      });
    }
    if (cgroup && child?.pid && ctlFdIndex === null) {
      // Only add the spawned child directly when no subreaper shim sits in front;
      // when the shim is active, only descendants join via preexec_fn so cgroup.kill
      // never kills the shim itself mid-teardown.
      cgroup.addPid(child.pid);
    }
  };

  const closeCtlPipe = () => {
    if (ctlFdIndex === null || !attachedChild?.stdio) return;
    const stream = attachedChild.stdio[ctlFdIndex];
    if (stream && typeof stream.destroy === 'function' && !stream.destroyed) {
      try { stream.end(); } catch { /* ignore */ }
      try { stream.destroy(); } catch { /* ignore */ }
    }
  };

  const waitForChildClose = async (ms) => {
    if (ctlFdIndex === null || !childClosePromise || childClosed || ms <= 0) return;
    await Promise.race([
      childClosePromise,
      new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        if (t.unref) t.unref();
      }),
    ]);
  };

  const teardown = ({
    reason = 'exit',
    waitTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
    activeAttemptIds = null,
  } = {}) => {
    if (teardownPromise) return teardownPromise;
    tornDown = true;
    teardownPromise = (async () => {
      const deadline = waitTimeoutMs > 0 ? Date.now() + waitTimeoutMs : 0;
      closeCtlPipe();
      // When a subreaper shim sits in front, give it a bounded grace window to
      // SIGTERM -> grace -> SIGKILL descendants and report exit status cleanly
      // before cgroup.cleanup() issues cgroup.kill.
      if (ctlFdIndex !== null && childClosePromise && !childClosed && waitTimeoutMs > 0) {
        const reserveForCgroupMs = cgroup ? Math.min(250, Math.floor(waitTimeoutMs / 4)) : 0;
        const shimWaitMs = cgroup
          ? Math.max(0, Math.min(waitTimeoutMs - reserveForCgroupMs, Math.max(0, graceMs) + 250))
          : waitTimeoutMs;
        await waitForChildClose(shimWaitMs);
      }
      let cgroupResult = null;
      if (cgroup) {
        const remainingMs = deadline > 0 ? Math.max(0, deadline - Date.now()) : waitTimeoutMs;
        cgroupResult = await cgroup.cleanup({ timeoutMs: remainingMs, graceMs });
      }
      if (ctlFdIndex !== null && childClosePromise && !childClosed && waitTimeoutMs > 0) {
        const remainingMs = deadline > 0 ? Math.max(0, deadline - Date.now()) : 0;
        await waitForChildClose(remainingMs);
      }
      let reapResult = emptyReapResult();
      if (attemptId || worktreePath) {
        reapResult = await reapEscapedDescendants({
          attemptId,
          worktreePath,
          ownerInstanceId,
          activeAttemptIds,
          graceMs: Math.min(graceMs, DEFAULT_REAP_GRACE_MS),
        });
      }
      return {
        tier,
        reason,
        cgroupDrained: cgroupResult ? cgroupResult.drained : null,
        cgroupRemoved: cgroupResult ? cgroupResult.removed : null,
        reaped: reapResult.reaped,
        reapResult,
      };
    })();
    return teardownPromise;
  };

  const getCgroupPath = () => (cgroup ? cgroup.path : null);
  const isTornDown = () => tornDown;

  return {
    tier,
    cmd: finalCmd,
    args: finalArgs,
    env: baseEnv,
    stdio: finalStdio,
    ctlFdIndex,
    cgroup,
    getCgroupPath,
    isTornDown,
    attachChild,
    closeCtlPipe,
    teardown,
  };
}
