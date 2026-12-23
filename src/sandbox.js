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
import { existsSync, readFileSync, readdirSync } from 'fs';
import { randomUUID } from 'crypto';
import { createLogger } from './logger.js';

const log = createLogger('sandbox');

// Stamped into every child we spawn so a later run can recognise OUR leftovers
// by provenance instead of by name. Read back from /proc/<pid>/environ, which
// is the environment captured at exec() and cannot be rewritten afterwards.
const SANDBOX_OWNER_ENV = 'SYNAPSE_SANDBOX_OWNER';

export function readProcessStartTime(pid, readFile = readFileSync) {
  const stat = readFile(`/proc/${pid}/stat`, 'utf8');
  const closeParen = stat.lastIndexOf(')');
  if (closeParen < 0) throw new Error(`Invalid /proc stat for pid ${pid}`);
  const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
  const startTime = fields[19]; // field 22 overall; suffix starts at field 3
  if (!/^\d+$/.test(startTime || '')) throw new Error(`Missing process start time for pid ${pid}`);
  return startTime;
}

export function isSandboxOwnerAlive(owner, options = {}) {
  const readStartTime = options.readStartTime || readProcessStartTime;
  const kill = options.kill || process.kill.bind(process);
  const current = /^(\d+):(\d+):/.exec(String(owner));
  const legacy = /^(\d+)-/.exec(String(owner));
  const pid = Number(current?.[1] || legacy?.[1]);
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    kill(pid, 0);
    if (current) return readStartTime(pid) === current[2];
    return true; // Legacy owners have no birth marker; prefer a safe leak.
  } catch {
    return false;
  }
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
  /^SECRET/i,
  /^PRIVATE_KEY/i,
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
 * @returns {Object} filtered environment
 */
export function filterEnv(env = process.env, denyPatterns = DEFAULT_ENV_DENY) {
  const filtered = {};
  for (const [key, value] of Object.entries(env)) {
    if (ENV_ALLOW.has(key)) {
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
 * When the limit is exceeded, further writes are silently dropped and
 * a truncation notice is appended.
 */
export class CappedBuffer {
  constructor(maxBytes) {
    this._maxBytes = maxBytes;
    this._data = '';
    this._bytes = 0;
    this._truncated = false;
    this._decoder = new StringDecoder('utf8');
  }

  append(chunk) {
    if (this._truncated) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = Math.max(0, this._maxBytes - this._bytes);
    const accepted = bytes.subarray(0, remaining);
    this._data += this._decoder.write(accepted);
    this._bytes += accepted.length;
    if (accepted.length < bytes.length) {
      this._truncated = true;
      this._data += this._decoder.end() + `\n[output truncated at ${(this._maxBytes / 1024 / 1024).toFixed(1)}MB]`;
    }
  }

  toString() {
    // Decoding is incremental. A read while the child is live must not flush
    // the partial character held by the decoder.
    return this._data;
  }
  end() { this._data += this._decoder.end(); }
  get maxBytes() { return this._maxBytes; }
  get truncated() { return this._truncated; }
  get bytes() { return this._bytes; }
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

    // Identity for this sandbox instance. Stamped into every child's env so a
    // LATER run can tell "left over from a previous Synapse" apart from
    // "someone else's process that happens to be named similarly".
    let processStartTime = 'unknown';
    try { processStartTime = readProcessStartTime(process.pid); } catch { /* non-Linux fallback */ }
    this._instanceId = `${process.pid}:${processStartTime}:${randomUUID()}`;

    // Global registry: pid → { child, agent, cmd, startedAt, stdout, stderr }
    // Virtual slots (warm RPC workers) are keyed 'vslot:<seq>' and carry no pid.
    this._processes = new Map();
    this._vslotSeq = 0;
    // Track last process group ID per agent — reaper backstop kills orphaned groups
    this._lastPgid = new Map(); // agentId (lowercase) → pgid (= root pid for detached processes)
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
          this._processes.delete(pid);
          log.warn('Reaped stale process entry', { pid, agent: info.agent });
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
        if (alive && (hitInactivity || hitLifetime)) {
          const killReason = hitInactivity && !hitLifetime ? 'inactivity_timeout' : 'max_lifetime_exceeded';
          log.warn(hitInactivity ? 'Killing stalled process exceeding inactivity timeout' : 'Killing process exceeding max lifetime', {
            pid, agent: info.agent, taskId: info.taskId,
            runningMs, idleMs, maxLifetimeMs: lifetimeLimitMs, inactivityTimeoutMs: info.inactivityTimeoutMs,
          });

          // SIGTERM → grace → SIGKILL (same pattern as killAll/agent.stop)
          try { process.kill(-pid, 'SIGTERM'); } catch { /* already dead */ }
          setTimeout(() => {
            try {
              process.kill(-pid, 0); // still alive?
              process.kill(-pid, 'SIGKILL');
              log.warn('Force-killed process after grace period', { pid, agent: info.agent });
            } catch { /* already dead */ }
          }, this._stopGraceMs);

          if (this._onEvent) {
            this._onEvent('sandbox:process_killed', {
              pid, agent: info.agent, taskId: info.taskId,
              reason: killReason, runningMs, idleMs,
            });
          }
        }
      }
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

  /**
   * Spawn a sandboxed child process.
   *
   * @param {string} cmd - command to run
   * @param {string[]} args - command arguments
   * @param {Object} spawnOpts - options for child_process.spawn (cwd, env, stdio, detached)
   * @param {Object} meta - process metadata, including an optional defaultBackend pool
   * @returns {{ child, stdout, stderr, promise, abort }}
   *   - child: the ChildProcess
   *   - stdout: CappedBuffer
   *   - stderr: CappedBuffer
   *   - promise: Promise<{ code, stdout, stderr, stats }>
   *   - abort: Function to kill the process group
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
    const baseEnv = this._envFilterEnabled
      ? filterEnv(spawnOpts.env || process.env)
      : (spawnOpts.env || process.env);

    // Stamp provenance AFTER filtering so a deny pattern can never strip it.
    // This is what _cleanupOrphans() reads back from /proc/<pid>/environ on a
    // later run; without it, a crashed Synapse leaves unreapable agent
    // processes. Children inherit it, so grandchildren are reapable too.
    const env = { ...baseEnv, [SANDBOX_OWNER_ENV]: this._instanceId };

    // Phase 1B.3: Apply per-child sandboxLimits via prlimit on CHILD PID ONLY (never parent orchestrator!)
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

    // Spawn with filtered env
    const child = spawn(effectiveCmd, effectiveArgs, {
      ...spawnOpts,
      env,
      stdio: spawnOpts.stdio || ['ignore', 'pipe', 'pipe'],
      detached: spawnOpts.detached !== false, // default true
    });

    const stdoutBuf = new CappedBuffer(this._maxOutputBytes);
    const stderrBuf = new CappedBuffer(this._maxOutputBytes);
    const startedAt = Date.now();

    // Register in global process map
    const entry = {
      child,
      agent: meta.agent || 'unknown',
      agentId: meta.agentId || null,
      provider: meta.provider || null,
      backend,
      taskId: meta.taskId || null,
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
    if (child.stdout) {
      child.stdout.once('end', () => stdoutBuf.end());
      child.stdout.on('data', (chunk) => {
        entry.lastActivityAt = Date.now();
        entry.hadActivity = true;
        stdoutBuf.append(chunk);
        if (stdoutBuf.truncated) {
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
        entry.lastActivityAt = Date.now();
        entry.hadActivity = true;
        stderrBuf.append(chunk);
      });
    }

    // Promise that resolves when process exits.
    // On exit, kill the entire process group to clean up orphaned children
    // (e.g., opencode's MCP servers, ESLint, language servers). detached:true
    // means PGID = child.pid. Children retain this PGID even after reparenting
    // to init, so kill(-pid, SIGTERM) reaches them. Safe no-op for agents
    // whose children already exited (ESRCH caught by try/catch).
    const promise = new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = (code, signal = null) => {
        if (settled) return;
        settled = true;
        // Kill surviving children in the process group before clearing registry.
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGTERM'); } catch { /* group already dead */ }
          const pgid = child.pid;
          setTimeout(() => {
            try { process.kill(-pgid, 'SIGKILL'); } catch { /* already dead */ }
          }, 2000);
        }
        if (child.pid) this._processes.delete(child.pid);
        const durationMs = Date.now() - startedAt;
        const stats = {
          pid: child.pid,
          exitCode: code,
          durationMs,
          stdoutBytes: stdoutBuf.bytes,
          stderrBytes: stderrBuf.bytes,
          stdoutTruncated: stdoutBuf.truncated,
          stderrTruncated: stderrBuf.truncated,
        };

        if (this._onEvent) {
          this._onEvent('sandbox:process_exit', {
            ...stats, agent: meta.agent, taskId: meta.taskId,
          });
        }

        resolve({ code, signal: signal ?? null, stdout: stdoutBuf, stderr: stderrBuf, stats });
      };

      child.on('exit', (code, signal) => cleanup(code, signal));
      child.on('close', (code, signal) => cleanup(code, signal));

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        if (child.pid) this._processes.delete(child.pid);
        reject(new Error(`Sandbox spawn error (${meta.agent || cmd}): ${err.message}`));
      });
    });

    // Abort function — kills entire process group (SIGTERM → grace → SIGKILL)
    const abort = () => {
      // Capture the pgid ONCE, and bail out if there isn't one. detached:true
      // means PGID === child.pid, but that property is undefined when spawn
      // failed — and negating a falsy pid is a live footgun:
      //   -undefined  -> NaN, which process.kill() rejects (harmless)
      //   -null / -0  -> 0, and POSIX kill(0, sig) signals EVERY PROCESS IN
      //                  THE CALLER'S OWN PROCESS GROUP
      // The second form would have this sandbox signal the orchestrator (or, in
      // tests, the terminal that launched them) instead of a child. Verified
      // empirically: kill(-null, 0) does not throw.
      //
      // The guards here used to be asymmetric — SIGTERM and the liveness probe
      // were wrapped in `if (child.pid)` but the SIGKILL was not — so the one
      // call that could construct a bad pid was the one left unchecked.
      // Returning early makes the whole class unreachable, and matches what
      // cleanup() above already does correctly.
      const pgid = child.pid;
      if (!pgid) return;

      try {
        process.kill(-pgid, 'SIGTERM');
      } catch { return; /* group already gone — nothing to escalate to */ }

      // SIGKILL fallback after grace period. The liveness probe and the kill
      // share one try block on purpose: the probe throws ESRCH once the group
      // is gone, which skips the kill.
      setTimeout(() => {
        try {
          process.kill(-pgid, 0); // still alive?
          process.kill(-pgid, 'SIGKILL');
          log.warn('Force-killed aborted process', { pid: pgid, agent: meta.agent });
        } catch { /* already dead */ }
      }, this._stopGraceMs);
    };

    log.info('Process spawned', {
      pid: child.pid,
      agent: meta.agent,
      cmd,
      concurrent: this._processes.size,
    });

    const touch = () => {
      entry.lastActivityAt = Date.now();
      entry.hadActivity = true;
    };

    return { child, stdout: stdoutBuf, stderr: stderrBuf, promise, abort, touch };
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
      return;
    }

    // Virtual slots have no numeric pid — process.kill would throw on the
    // 'vslot:<seq>' string key. Just unregister; the pool owns the worker.
    if (info.virtual || !Number.isInteger(pid)) {
      this._processes.delete(pid);
      log.debug('Unregistered virtual slot', { slotId: pid, agent: info.agent, reason });
      return;
    }

    log.warn('Killing single process', { pid, agent: info.agent, taskId: info.taskId, reason });

    // SIGTERM the process group
    try { process.kill(-pid, 'SIGTERM'); } catch { /* already dead */ }

    // SIGKILL fallback after grace period
    setTimeout(() => {
      try {
        process.kill(-pid, 0); // still alive?
        process.kill(-pid, 'SIGKILL');
        log.warn('Force-killed process after grace period', { pid, agent: info.agent, reason });
      } catch { /* already dead */ }
    }, this._stopGraceMs);

    // Remove from registry
    this._processes.delete(pid);

    // Emit event so sandbox listeners (error registry, etc.) are notified
    if (this._onEvent) {
      this._onEvent('sandbox:process_killed', {
        pid, agent: info.agent, taskId: info.taskId,
        reason, runningMs: Date.now() - info.startedAt,
      });
    }
  }

  /**
   * Kill all active processes — for graceful shutdown.
   */
  async killAll(reason = 'shutdown') {
    // Stop reaper before cleanup
    if (this._reaperInterval) {
      clearInterval(this._reaperInterval);
      this._reaperInterval = null;
    }

    if (this._processes.size === 0) return { cleaned: 0, forced: 0 };

    const count = this._processes.size;
    log.info('Killing all processes', { count, reason });

    // Phase 1: SIGTERM all process groups (virtual slots skipped — no real pid)
    for (const [pid, info] of this._processes) {
      if (info.virtual) continue;
      try { process.kill(-pid, 'SIGTERM'); } catch (e) { /* already dead */ }
    }

    // Phase 2: Wait grace period
    await new Promise(r => setTimeout(r, this._stopGraceMs));

    // Phase 3: SIGKILL survivors
    let forced = 0;
    for (const [pid, info] of this._processes) {
      if (info.virtual) continue;
      try {
        process.kill(-pid, 0); // check alive
        process.kill(-pid, 'SIGKILL');
        forced++;
      } catch (e) { /* already dead */ }
    }
    this._processes.clear();
    return { cleaned: count, forced };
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
