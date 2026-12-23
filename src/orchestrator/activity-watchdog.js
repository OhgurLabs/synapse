import { lstat, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const EXPIRY_CHECK_DEADLINE_MS = 6_000;
const CACHE_MAX_ENTRIES = 256;
const CACHE_MAX_AGE_MS = 60_000;

const clampDelay = (ms) => Math.min(MAX_TIMER_DELAY_MS, Math.max(1, Math.floor(Number(ms) || 1)));
const yieldEventLoop = () => new Promise(resolve => setImmediate(resolve));

// Shared short-TTL async worktree snapshot cache so multiple watchdogs
// (outer withTimeout + inner CliAgent) share one git status/walk poll while
// keeping independent per-consumer lastSig cursors.
const snapshotCache = new Map();

function pruneSnapshotCache(now) {
  for (const [k, entry] of snapshotCache) {
    if (!entry.inflight && (now - entry.at) > CACHE_MAX_AGE_MS) {
      snapshotCache.delete(k);
    }
  }
  while (snapshotCache.size >= CACHE_MAX_ENTRIES) {
    let evicted = false;
    for (const [k, entry] of snapshotCache) {
      if (!entry.inflight) {
        snapshotCache.delete(k);
        evicted = true;
        break;
      }
    }
    if (!evicted) break;
  }
}

export function _getSnapshotCacheSize() {
  return snapshotCache.size;
}

function parseGitStatusPaths(statusBuf, maxPaths = 2_000) {
  const paths = [];
  let pos = 0;
  while (pos < statusBuf.length && paths.length < maxPaths) {
    const nul = statusBuf.indexOf(0, pos);
    if (nul === -1) break;
    const entry = statusBuf.subarray(pos, nul).toString('utf8');
    pos = nul + 1;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const relPath = entry.slice(3);
    if (relPath) paths.push(relPath);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const oldNul = statusBuf.indexOf(0, pos);
      if (oldNul === -1) break;
      pos = oldNul + 1;
    }
  }
  return paths;
}

async function resolveGitHead(worktreePath) {
  try {
    const res = await execFileAsync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'], {
      cwd: worktreePath,
      timeout: 3000,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
    });
    return (res.stdout || '').trim() || 'unborn';
  } catch (err) {
    // Only treat genuine unborn repo (no commits yet) as 'unborn'; propagate timeouts/kills
    // so we fall back or fail cleanly rather than pretending HEAD changed.
    if (err?.killed || err?.signal === 'SIGKILL' || err?.code === 'ETIMEDOUT') throw err;
    const msg = String(err?.stderr || err?.message || '');
    if (/unknown revision|ambiguous argument 'HEAD'|needed a single revision/i.test(msg)) {
      return 'unborn';
    }
    throw err;
  }
}

async function sampleGitWorktreeAsync(worktreePath) {
  const [statusRes, headRes] = await Promise.all([
    execFileAsync(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      {
        cwd: worktreePath,
        timeout: 5000,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'buffer',
      },
    ),
    resolveGitHead(worktreePath),
  ]);

  const statusBuf = Buffer.isBuffer(statusRes.stdout)
    ? statusRes.stdout
    : Buffer.from(statusRes.stdout || '', 'utf8');
  const statusHash = createHash('sha256').update(statusBuf).digest('hex').slice(0, 16);
  const paths = parseGitStatusPaths(statusBuf, 2_000);

  let newest = 0;
  let sumMtime = 0;
  let totalSize = 0;
  let count = 0;

  for (let i = 0; i < paths.length; i += 32) {
    const batch = paths.slice(i, i + 32);
    const stats = await Promise.all(
      batch.map(rel => lstat(join(worktreePath, rel)).catch(() => null))
    );
    for (const st of stats) {
      if (!st || st.isSymbolicLink()) continue;
      count++;
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      sumMtime += Math.floor(st.mtimeMs);
      if (!st.isDirectory()) totalSize += Number(st.size) || 0;
    }
  }

  return `git:${headRes}:${statusHash}:${count}:${totalSize}:${newest}:${sumMtime}`;
}

async function walkDirectoryAsync(worktreePath, maxEntries = 20_000) {
  let newest = 0;
  let sumMtime = 0;
  let totalSize = 0;
  let count = 0;
  let sinceYield = 0;
  const queue = [worktreePath];

  while (queue.length > 0 && count < maxEntries) {
    const dir = queue.shift();
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (count >= maxEntries) break;
      if (
        entry.name === '.git'
        || entry.name === 'node_modules'
        || entry.name === '.synapse-worktrees'
        || entry.isSymbolicLink()
      ) continue;
      count++;
      sinceYield++;
      const full = join(dir, entry.name);
      try {
        const st = await lstat(full);
        if (st.isSymbolicLink()) continue;
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        sumMtime += Math.floor(st.mtimeMs);
        if (!st.isDirectory()) totalSize += Number(st.size) || 0;
        if (entry.isDirectory()) queue.push(full);
      } catch { /* ignore transient file race */ }
      if (sinceYield >= 100) {
        sinceYield = 0;
        await yieldEventLoop();
      }
    }
  }
  return `fs:${count}:${totalSize}:${newest}:${sumMtime}`;
}

/**
 * Compute an async, non-blocking worktree signature so file edits reset the
 * inactivity watchdog without blocking the Node.js event loop.
 */
export async function sampleWorktreeActivityAsync(worktreePath, maxEntries = 20_000) {
  if (!worktreePath) return null;
  const hasGit = await lstat(join(worktreePath, '.git')).then(() => true, () => false);
  if (hasGit) {
    try {
      return await sampleGitWorktreeAsync(worktreePath);
    } catch { /* fall back to async directory walk */ }
  }
  return walkDirectoryAsync(worktreePath, maxEntries);
}

async function getSharedWorktreeSnapshot(worktreePath, ttlMs = 5_000) {
  const now = Date.now();
  const cached = snapshotCache.get(worktreePath);
  if (cached?.inflight) return cached.inflight;
  if (ttlMs > 0 && cached?.sig && (now - cached.at) < ttlMs) return cached.sig;

  pruneSnapshotCache(now);

  const inflight = sampleWorktreeActivityAsync(worktreePath)
    .then((sig) => {
      snapshotCache.set(worktreePath, { sig, at: Date.now(), inflight: null });
      return sig;
    })
    .catch((err) => {
      if (snapshotCache.get(worktreePath)?.inflight === inflight) {
        snapshotCache.delete(worktreePath);
      }
      throw err;
    });

  snapshotCache.set(worktreePath, {
    sig: cached?.sig ?? null,
    at: cached?.at ?? 0,
    inflight,
  });
  return inflight;
}

const sigPrefix = (sig) => {
  const idx = typeof sig === 'string' ? sig.indexOf(':') : -1;
  return idx >= 0 ? sig.slice(0, idx + 1) : '';
};

export function createWorktreeActivityChecker(worktreePath, { ttlMs: defaultTtlMs = 5_000 } = {}) {
  if (!worktreePath) return null;
  let lastSig = null;
  // Eagerly capture pre-spawn baseline asynchronously so edits during [0, pollMs)
  // are caught on the first poll instead of swallowed as baseline initialization.
  let baselinePromise = getSharedWorktreeSnapshot(worktreePath, 0)
    .then((sig) => {
      if (lastSig === null && sig) lastSig = sig;
      return sig;
    })
    .catch(() => null);

  return async (opts = {}) => {
    if (baselinePromise) {
      await baselinePromise;
      baselinePromise = null;
    }
    const ttlMs = Number.isFinite(Number(opts?.ttlMs)) ? Number(opts.ttlMs) : defaultTtlMs;
    const sig = await getSharedWorktreeSnapshot(worktreePath, ttlMs);
    if (!sig) return false;
    if (lastSig === null) {
      lastSig = sig;
      return false;
    }
    if (sigPrefix(sig) !== sigPrefix(lastSig)) {
      // Transient git: <-> fs: mode switch: re-baseline silently without false reset.
      lastSig = sig;
      return false;
    }
    if (sig !== lastSig) {
      lastSig = sig;
      return true;
    }
    return false;
  };
}

/**
 * Create an activity-resetting stall watchdog bounded by a hard safety ceiling.
 * - Resets inactivity timer whenever touch(bytes) is called or async checkActivity() reports true.
 * - Joins any in-flight poll on expiry, forces a fresh ttlMs=0 check, and guards against touch() mid-await.
 * - Distinguishes 'stall' ("stalled (no activity for Xs)") from 'ceiling' ("hit hard ceiling after Xs").
 */
export function createActivityWatchdog({
  inactivityTimeoutMs = null,
  hardCeilingMs = null,
  label = 'agent',
  onTimeout,
  onProgress = null,
  checkActivity = null,
} = {}) {
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let hadActivity = false;
  let totalActivityBytes = 0;
  let stopped = false;
  let inflightCheck = null;
  let inactivityTimer = null;
  let ceilingTimer = null;
  let pollTimer = null;

  const hasInactivity = Number.isFinite(Number(inactivityTimeoutMs)) && Number(inactivityTimeoutMs) > 0;
  const hasCeiling = Number.isFinite(Number(hardCeilingMs)) && Number(hardCeilingMs) > 0;
  const effInactivity = hasInactivity ? Number(inactivityTimeoutMs) : null;
  const effCeiling = hasCeiling ? Number(hardCeilingMs) : null;
  const pollMs = effInactivity ? clampDelay(Math.min(30_000, Math.max(50, Math.floor(effInactivity / 4)))) : null;
  const snapshotTtlMs = pollMs ? Math.min(5_000, Math.max(15, Math.floor(pollMs / 2))) : 5_000;

  function stop() {
    stopped = true;
    if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
    if (ceilingTimer) { clearTimeout(ceilingTimer); ceilingTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function makeError(kind, ms) {
    const secs = Math.max(1, Math.round(ms / 1000));
    const msg = kind === 'stall'
      ? `${label} stalled (no activity for ${secs}s)`
      : `${label} hit hard ceiling after ${secs}s`;
    const err = new Error(msg);
    err.code = 'AGENT_TIMEOUT';
    err.timeoutKind = kind;
    err.timeoutMs = ms;
    err.hadActivity = hadActivity;
    err.outputBytes = totalActivityBytes;
    return err;
  }

  async function runCheck({ forceFresh = false } = {}) {
    if (stopped || typeof checkActivity !== 'function') return false;
    let deadlineTimer = null;
    const withDeadline = (p) => {
      const deadline = new Promise(resolve => {
        deadlineTimer = setTimeout(() => resolve(false), EXPIRY_CHECK_DEADLINE_MS);
        deadlineTimer.unref?.();
      });
      return Promise.race([p, deadline]).finally(() => {
        if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
      });
    };

    if (inflightCheck) {
      const inFlightProgressed = await withDeadline(inflightCheck);
      if (inFlightProgressed) return true;
      if (!forceFresh || stopped || (Date.now() - lastActivityAt) < effInactivity) return false;
    }

    const ttlMs = forceFresh ? 0 : snapshotTtlMs;
    const p = Promise.resolve()
      .then(() => checkActivity({ ttlMs }))
      .then(Boolean)
      .catch(() => false)
      .finally(() => { if (inflightCheck === p) inflightCheck = null; });
    inflightCheck = p;
    return withDeadline(p);
  }

  function scheduleInactivity() {
    if (stopped || !effInactivity) return;
    if (inactivityTimer) clearTimeout(inactivityTimer);
    const remaining = clampDelay(effInactivity - (Date.now() - lastActivityAt));
    inactivityTimer = setTimeout(() => {
      void (async () => {
        if (stopped) return;
        if (typeof checkActivity === 'function') {
          const progressed = await runCheck({ forceFresh: true });
          if (stopped) return;
          if (progressed) {
            touch(1);
            try { onProgress?.(1); } catch {}
            return;
          }
        }
        if (stopped) return;
        if ((Date.now() - lastActivityAt) < effInactivity) {
          scheduleInactivity();
          return;
        }
        const err = makeError('stall', effInactivity);
        stop();
        onTimeout?.(err);
      })();
    }, remaining);
    inactivityTimer.unref?.();
  }

  function touch(bytes = 0) {
    if (stopped) return;
    lastActivityAt = Date.now();
    if (Number(bytes) > 0) totalActivityBytes += Number(bytes);
    hadActivity = true;
    if (effInactivity) scheduleInactivity();
  }

  if (effInactivity) {
    scheduleInactivity();
    if (typeof checkActivity === 'function' && pollMs) {
      pollTimer = setInterval(() => {
        void (async () => {
          if (stopped || inflightCheck) return;
          const progressed = await runCheck({ forceFresh: false });
          if (stopped) return;
          if (progressed) {
            touch(1);
            try { onProgress?.(1); } catch {}
          }
        })();
      }, pollMs);
      pollTimer.unref?.();
    }
  }

  if (effCeiling) {
    ceilingTimer = setTimeout(() => {
      if (stopped) return;
      const err = makeError('ceiling', effCeiling);
      stop();
      onTimeout?.(err);
    }, clampDelay(effCeiling));
    ceilingTimer.unref?.();
  }

  return {
    touch,
    stop,
    getStats: () => ({
      startedAt,
      lastActivityAt,
      hadActivity,
      totalActivityBytes,
      stopped,
    }),
  };
}
