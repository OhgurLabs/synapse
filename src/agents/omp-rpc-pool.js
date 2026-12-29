// omp-rpc-pool.js — warm persistent omp RPC workers for chat-only turns.
//
// One-shot chat dispatches pay the full CLI startup cost (binary boot, model
// session handshake) on every turn. The omp binary also speaks a line-JSONL
// RPC mode: spawn once with --mode rpc, wait for {"type":"ready"}, then feed
// {"type":"prompt"} turns over stdin and consume message_update /
// turn_end / agent_end events from stdout. A warm worker amortizes startup
// across every turn of a thread.
//
// Isolation is absolute: the pool key (buildWarmOmpKey) includes agent,
// project, channel, thread, model, thinking level, cwd, and an agent
// fingerprint (persona / instructions / harness options / endpoint) — a
// worker is NEVER shared across any of those dimensions. Aborted or errored
// workers are destroyed, never reused. While a turn is in flight the
// sandbox's virtual slot enforces the same agent/provider/backend caps as a
// real spawn (see ProcessSandbox.acquireVirtualSlot).
//
// Warm workers are detached children spawned OUTSIDE ProcessSandbox.spawn(),
// so this module reproduces the two guarantees that path provides: the same
// env secret stripping + SYNAPSE_SANDBOX_OWNER provenance marker (so
// _cleanupOrphans can reap a worker that outlived a crashed run), and
// process-exit cleanup of every live process group.

import { spawn } from 'child_process';
import { createHash } from 'node:crypto';
import { rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { buildPrlimitSpawn, filterEnv } from '../sandbox.js';
import {
  buildOmpDaemonEnv,
  extractWorktreeAttemptId,
  prepareContainedSpawn,
  sanitizeCgroupSegment,
} from '../containment.js';
import { terminateProcessGroup } from './process-abort.js';
import { createLogger } from '../logger.js';
import globalConfig from '../config.js';
import { createActivityWatchdog } from '../orchestrator/activity-watchdog.js';

const log = createLogger('omp-rpc-pool');

const READY_TIMEOUT_MS = 8000;
const TERMINATE_GRACE_MS = 1500;
const SWEEP_FLOOR_MS = 50;
const SWEEP_CEIL_MS = 30000;
// Per-worker stderr retention. Diagnostics only — but the pipe is ALWAYS
// drained: an unread stderr blocks the worker once its 64 KB buffer fills.
const STDERR_TAIL_BYTES = 4096;
const SANDBOX_OWNER_ENV = 'SYNAPSE_SANDBOX_OWNER';

// Pools that currently own live worker processes. One process-wide 'exit'
// hook SIGKILLs their detached process groups: during a synchronous exit no
// unref'd grace timer ever fires, and SIGTERM alone may be ignored.
const _poolsWithLiveWorkers = new Set();
let _exitHookInstalled = false;

function _armExitHook(pool) {
  _poolsWithLiveWorkers.add(pool);
  if (_exitHookInstalled) return;
  _exitHookInstalled = true;
  process.once('exit', () => {
    for (const live of _poolsWithLiveWorkers) {
      try { live._killAllSync(); } catch { /* nothing left to do during exit */ }
    }
    _poolsWithLiveWorkers.clear();
  });
}

/**
 * Stable fingerprint of everything about an agent that shapes its warm
 * session but is not already part of the pool key: persona, system
 * instructions, harness options, the provider endpoint, and the steering
 * rev. Object key order never matters, so editing an agent mid-thread
 * (same instance, new values) changes the fingerprint and invalidates its
 * warm worker immediately. Omitted and null steeringRev hash the same;
 * a rev change does not. This pool still speaks only {type:'prompt'} and
 * {type:'abort'} — steering never adds an RPC type.
 */
export function buildWarmOmpFingerprint({ persona, systemInstructions, harnessOptions, baseUrl, endpoint, steeringRev } = {}) {
  const material = JSON.stringify(
    [persona ?? null, systemInstructions ?? null, harnessOptions ?? null, baseUrl ?? null, endpoint ?? null, steeringRev ?? null],
    (_key, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.keys(value).sort().reduce((sorted, k) => { sorted[k] = value[k]; return sorted; }, {});
    },
  );
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/** Read the fingerprint inputs off an agent instance (CliAgent or orchestrator record). */
export function warmFingerprintFor(agent) {
  if (!agent || typeof agent !== 'object') return null;
  return buildWarmOmpFingerprint({
    persona: agent.persona,
    systemInstructions: agent.systemInstructions,
    harnessOptions: agent.harnessOptions,
    baseUrl: agent.baseUrl,
    endpoint: agent.endpoint,
    steeringRev: agent.steeringRev ?? null,
  });
}

/**
 * Build the strict warm-worker isolation key. Workers are never shared across
 * different threads, channels, projects, agents, models, thinking levels,
 * working directories, or agent configurations — every dimension participates.
 */
export function buildWarmOmpKey({ agentId, projectId, channelId, threadId, model, thinking, cwd, fingerprint } = {}) {
  const norm = (v) => (v === null || v === undefined ? '' : String(v));
  return JSON.stringify([
    norm(agentId),
    norm(projectId),
    norm(channelId),
    norm(threadId),
    norm(model),
    norm(thinking),
    norm(cwd),
    norm(fingerprint),
  ]);
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Extract usage/token counts from a turn_end/agent_end event. Field names
 * vary slightly across omp builds (camelCase and snake_case), so accept the
 * common spellings and normalize to one shape.
 */
function extractUsage(event) {
  const u = event?.usage;
  if (!u || typeof u !== 'object') return null;
  const usage = {
    input: numOrNull(u.input ?? u.inputTokens ?? u.promptTokens ?? u.input_tokens),
    output: numOrNull(u.output ?? u.outputTokens ?? u.completionTokens ?? u.output_tokens),
    cacheRead: numOrNull(u.cacheRead ?? u.cacheReadTokens ?? u.cache_read ?? u.cachedTokens),
    cacheWrite: numOrNull(u.cacheWrite ?? u.cacheWriteTokens ?? u.cache_write),
    totalTokens: numOrNull(u.totalTokens ?? u.total_tokens ?? u.total),
  };
  if (Object.values(usage).every(v => v === null)) return null;
  return usage;
}

function joinTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(part => (typeof part === 'string' ? part : (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')))
    .join('');
}

function isAssistantMessage(m) {
  return Boolean(m) && typeof m === 'object' && (m.role === undefined || m.role === 'assistant');
}

/**
 * The failure text of an assistant message, or null when the turn succeeded.
 * omp reports a provider failure as stopReason 'error' with an optional
 * errorMessage on the assistant message.
 */
function failureOf(message) {
  if (!isAssistantMessage(message)) return null;
  if (message.stopReason !== 'error' && !message.errorMessage) return null;
  const em = message.errorMessage;
  if (typeof em === 'string' && em) return em;
  if (em && typeof em === 'object' && typeof em.message === 'string' && em.message) return em.message;
  return 'omp provider error';
}

/**
 * Inspect the assistant message of a turn_end/agent_end event — event.message,
 * or the LAST assistant message in event.messages — for a provider failure.
 */
function extractAssistantFailure(event) {
  const direct = failureOf(event?.message);
  if (direct) return direct;
  const messages = Array.isArray(event?.messages) ? event.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!isAssistantMessage(messages[i])) continue;
    return failureOf(messages[i]);
  }
  return null;
}

/**
 * Extract fallback text from a turn_end/agent_end event when no text_delta
 * events streamed: event.message.content, or the last assistant message in
 * event.messages.
 */
function extractFallbackText(event) {
  const message = event?.message;
  if (message) {
    const text = joinTextContent(message.content);
    if (text) return text;
  }
  const messages = Array.isArray(event?.messages) ? event.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || (m.role !== undefined && m.role !== 'assistant')) continue;
    const text = joinTextContent(m.content);
    if (text) return text;
  }
  return '';
}

function isErrorEvent(event) {
  return event?.type === 'error' || (event?.error != null && event.error !== false);
}

function extractEventErrorMessage(event) {
  const err = event?.error;
  if (typeof err === 'string' && err) return err;
  if (err && typeof err === 'object') {
    if (typeof err.message === 'string' && err.message) return err.message;
    try { return JSON.stringify(err); } catch { /* fall through */ }
  }
  for (const raw of [event?.errorMessage, event?.message]) {
    if (typeof raw === 'string' && raw) return raw;
  }
  return null;
}

/**
 * Bounded pool of warm omp RPC workers.
 *
 * Options (all injectable for deterministic tests):
 *   - maxWorkers   pool capacity; excess spawns LRU-evict an idle worker
 *   - idleTtlMs    idle workers are terminated after this long
 *   - sandbox      default sandbox for virtual slots (per-call override wins)
 *   - spawnImpl    child spawn function (default: child_process.spawn)
 *   - now          clock function (default: Date.now)
 */
export class OmpRpcPool {
  constructor(opts = {}) {
    this.maxWorkers = opts.maxWorkers ?? globalConfig.agents?.warmOmpMaxWorkers ?? 8;
    this.idleTtlMs = opts.idleTtlMs ?? globalConfig.agents?.warmOmpIdleTtlMs ?? 300000;
    this.readyTimeoutMs = opts.readyTimeoutMs ?? READY_TIMEOUT_MS;
    this.sandbox = opts.sandbox ?? null;
    this._spawnImpl = opts.spawnImpl ?? spawn;
    this._prepareContainedSpawn = opts.prepareContainedSpawn ?? prepareContainedSpawn;
    this._hasCustomContainment = Boolean(opts.prepareContainedSpawn);
    this._now = typeof opts.now === 'function' ? opts.now : Date.now;
    this._workers = new Map(); // key → worker
    this._live = new Set(); // spawned workers whose 'close' has not fired
    this._sweepTimer = null;
    this._workerSeq = 0; // monotonic worker generation id
  }

  get workerCount() { return this._workers.size; }

  /**
   * The generation id of the warm worker for this exact scope — alive, not
   * mid-turn, at least one completed turn (turn 2+ of a thread) — or null.
   * A caller that collapses its prompt against this id can pass it back as
   * params.expectedWorkerId so a worker replaced in between is refused.
   */
  getWarmSessionId(scopeParams) {
    const worker = this._workers.get(buildWarmOmpKey(scopeParams));
    return worker && worker.alive && !worker.busy && worker.turnCount >= 1 ? worker.id : null;
  }

  /** True iff a warm worker exists for this exact scope (see getWarmSessionId). */
  hasWarmSession(scopeParams) {
    return this.getWarmSessionId(scopeParams) !== null;
  }

  /**
   * Run one chat turn on a warm worker (spawning one if needed).
   * Returns a promise with .abort(). Errors raised before any delta reached
   * the consumer carry err.fallbackToCli = true so the caller can fall back
   * to a one-shot CLI spawn transparently. When params.expectWarm is set and
   * no warm worker exists, the error also carries err.rebuildContext: the
   * caller collapsed its prompt for a session that is gone and must rebuild
   * the full context before any retry — never spawn a cold worker (or a
   * one-shot CLI) against that collapsed prompt.
   */
  chat(params = {}) {
    const turn = {
      settled: false,
      worker: null,
      sandbox: params.sandbox ?? this.sandbox ?? null,
      slotId: null,
      timer: null,
      watchdog: null,
      onAbortListener: null,
      onDelta: typeof params.onDelta === 'function' ? params.onDelta : null,
      onChatMark: typeof params.onChatMark === 'function' ? params.onChatMark : null,
      onActivity: typeof params.onActivity === 'function' ? params.onActivity : null,
      signal: params.signal ?? null,
      text: '',
      fallbackText: '',
      deltaCount: 0,
      firstByte: false,
      usage: null,
      resolve: null,
      reject: null,
    };
    const promise = new Promise((resolve, reject) => {
      turn.resolve = resolve;
      turn.reject = reject;
    });
    this._runTurn(turn, params).catch(err => this._finishTurn(turn, { error: err }));
    promise.abort = (reason) => this._abortTurn(turn,
      reason instanceof Error ? reason : new Error('omp rpc turn aborted'));
    return promise;
  }

  async _runTurn(turn, params) {
    const scope = {
      agentId: params.agentId,
      projectId: params.projectId,
      channelId: params.channelId,
      threadId: params.threadId ?? null,
      model: params.model,
      thinking: params.thinking,
      cwd: params.cwd,
      fingerprint: params.fingerprint,
    };
    turn.signal?.throwIfAborted();

    const key = buildWarmOmpKey(scope);
    let worker = this._workers.get(key);
    if (worker && !worker.alive) {
      this._evict(worker, 'dead');
      worker = null;
    }
    if (worker && worker.busy) {
      // Same thread cannot run two turns at once; fall back to one-shot.
      const err = new Error(`OmpRpcPool: warm worker for ${scope.agentId} is already running a turn`);
      err.fallbackToCli = true;
      err.rebuildContext = params.expectWarm === true;
      throw err;
    }
    if (params.expectedWorkerId != null && (!worker || worker.id !== params.expectedWorkerId)) {
      const err = new Error('omp rpc warm session identity changed');
      err.fallbackToCli = true;
      err.rebuildContext = true;
      throw err;
    }
    if (!worker && params.expectWarm === true) {
      // The caller collapsed its prompt because this scope was warm a moment
      // ago. A cold worker cannot answer that prompt — refuse instead of
      // silently spawning one, so the caller rebuilds the full context.
      const err = new Error('omp rpc warm session lost');
      err.fallbackToCli = true;
      err.rebuildContext = true;
      throw err;
    }
    if (!worker) {
      if (this._workers.size >= this.maxWorkers && !this._evictLruIdle()) {
        const err = new Error(`OmpRpcPool: warm worker limit reached (${this.maxWorkers}) and no idle worker to evict`);
        err.fallbackToCli = true;
        throw err;
      }
      worker = this._spawnWorker(key, scope, params);
      this._workers.set(key, worker);
      this._ensureSweep();
    }

    turn.worker = worker;
    worker.turn = turn;
    worker.busy = true;

    // Abort listener goes on BEFORE the ready handshake: an abort during the
    // startup window must cancel promptly, not wait for ready or timeout.
    if (turn.signal) {
      turn.onAbortListener = () => this._abortTurn(turn,
        turn.signal.reason instanceof Error ? turn.signal.reason : new Error('omp rpc turn aborted'));
      if (turn.signal.aborted) {
        turn.onAbortListener();
        // Nothing awaits the evicted worker's startup any more.
        worker.startup.catch(() => {});
        return;
      }
      turn.signal.addEventListener('abort', turn.onAbortListener, { once: true });
    }

    // Startup handshake (instant for a reused worker). The catch settles the
    // turn BEFORE evicting: eviction kills the child, whose synchronous
    // 'close' event must never steal the rejection reason.
    try {
      await worker.startup;
    } catch (err) {
      // Settle BEFORE evicting so the kill's 'close' event cannot steal the
      // rejection. An already-aborted turn keeps its own abort reason.
      if (!turn.settled) {
        err.fallbackToCli = true;
        this._finishTurn(turn, { error: err });
      }
      this._evict(worker, 'startup_failed');
      return;
    }
    if (turn.settled) return; // aborted while starting up

    // Virtual sandbox slot — enforces per-agent exclusivity + concurrency
    // caps for the duration of the turn, exactly like a one-shot spawn.
    if (turn.sandbox && typeof turn.sandbox.acquireVirtualSlot === 'function') {
      try {
        turn.slotId = turn.sandbox.acquireVirtualSlot({
          agent: scope.agentId,
          agentId: scope.agentId,
          provider: params.provider ?? null,
          backend: params.backend ?? null,
          defaultBackend: params.defaultBackend ?? null,
          kind: 'chat',
        });
      } catch (err) {
        // Cap denied — the same cap would deny a one-shot spawn; surface it.
        err.fallbackToCli = true;
        throw err;
      }
    }

    // Turn timeout (activity-resetting watchdog when inactivity/ceiling given)
    const timeoutMs = Number(params.timeoutMs);
    const inactivityMs = Number(params.inactivityTimeoutMs);
    const ceilingMs = Number(params.hardCeilingMs);
    if ((Number.isFinite(inactivityMs) && inactivityMs > 0) || (Number.isFinite(ceilingMs) && ceilingMs > 0)) {
      turn.watchdog = createActivityWatchdog({
        inactivityTimeoutMs: Number.isFinite(inactivityMs) && inactivityMs > 0 ? inactivityMs : null,
        hardCeilingMs: Number.isFinite(ceilingMs) && ceilingMs > 0 ? ceilingMs : (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : null),
        label: scope.agentId || 'omp rpc',
        onTimeout: (err) => this._abortTurn(turn, err),
      });
    } else if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      turn.timer = setTimeout(() => {
        this._abortTurn(turn, new Error('omp rpc turn timed out'));
      }, timeoutMs);
      turn.timer.unref?.();
    }

    // Send the prompt
    try {
      worker.child.stdin.write(JSON.stringify({ type: 'prompt', message: params.message }) + '\n');
    } catch (err) {
      err.fallbackToCli = turn.deltaCount === 0;
      this._finishTurn(turn, { error: err });
      this._evict(worker, 'stdin_write_failed');
      return;
    }
    // Resolution arrives via _handleEvent on agent_end (or the paths above).
  }

  _spawnWorker(key, scope, params) {
    const args = [
      '--mode', 'rpc',
      '--no-session',
      '--no-title',
      '--no-tools',
      '--model', String(scope.model ?? ''),
    ];
    if (scope.thinking) args.push('--thinking', String(scope.thinking));
    const limits = params.sandboxLimits ?? null;
    const shaped = buildPrlimitSpawn(params.binary, args, limits);
    const sandbox = params.sandbox ?? this.sandbox ?? null;
    let env = { ...(params.env || process.env) };
    // Same secret stripping ProcessSandbox.spawn() applies to one-shot
    // children: a warm worker is a detached, long-lived process and must
    // inherit nothing the sandbox would have stripped.
    if (sandbox?._envFilterEnabled === true) {
      env = (typeof sandbox.filterEnv === 'function' ? sandbox.filterEnv.bind(sandbox) : filterEnv)(env);
    }
    if (sandbox) {
      env.SYNAPSE_SANDBOX_COOKIE = 'omp-rpc';
      // Provenance marker, stamped AFTER filtering exactly like spawn(): this
      // is what _cleanupOrphans() reads back from /proc/<pid>/environ.
      if (sandbox._instanceId) env[SANDBOX_OWNER_ENV] = sandbox._instanceId;
    }
    // Stamp per-worker OMP daemon isolation env AFTER filtering so deny
    // patterns can never strip it (<=25B path for AF_UNIX 108B limit).
    Object.assign(env, buildOmpDaemonEnv());

    const workerId = this._workerSeq + 1;
    const workerAttemptId = `omp-rpc-${sanitizeCgroupSegment(scope.agentId)}-${workerId}`;
    // When a mock spawnImpl is injected (at construction OR mutated onto
    // pool._spawnImpl afterward) without a custom prepareContainedSpawn,
    // keep cmd/args/stdio unwrapped (proc-reaper tier) so protocol-level mock
    // assertions stay exact. Real spawns get full cgroup-v2 -> subreaper -> proc-reaper.
    const hasCustomSpawn = this._spawnImpl !== spawn;
    // Never pass a shared repo checkout or /tmp as worktreePath to the Tier 3
    // cwd reaper — only isolated .synapse-worktrees/<attemptId> directories.
    const worktreePath = scope.cwd && extractWorktreeAttemptId(scope.cwd) ? scope.cwd : null;
    const containment = this._prepareContainedSpawn(shaped.cmd, shaped.args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      attemptId: workerAttemptId,
      worktreePath,
      ownerInstanceId: sandbox?._instanceId || null,
      graceMs: TERMINATE_GRACE_MS,
      ...(hasCustomSpawn && !this._hasCustomContainment ? { preferTier: 'proc-reaper' } : {}),
    });

    const child = this._spawnImpl(containment.cmd, containment.args, {
      cwd: scope.cwd || undefined,
      env: containment.env,
      stdio: containment.stdio,
      detached: true,
    });
    containment.attachChild?.(child);

    const worker = {
      key,
      scope,
      child,
      containment,
      id: ++this._workerSeq,
      pid: child.pid ?? null,
      busy: false,
      alive: true,
      turnCount: 0,
      createdAt: this._now(),
      lastUsedAt: this._now(),
      lineBuffer: '',
      decoder: new StringDecoder('utf8'),
      stderrTail: '',
      stderrDecoder: new StringDecoder('utf8'),
      turn: null,
      startup: null,
      startupTimer: null,
      _readyResolve: null,
      _readyReject: null,
    };
    worker.startup = new Promise((resolve, reject) => {
      worker._readyResolve = resolve;
      worker._readyReject = reject;
      worker.startupTimer = setTimeout(() => {
        if (!worker._readyReject) return;
        const rej = worker._readyReject;
        worker._readyResolve = null;
        worker._readyReject = null;
        const err = new Error(`omp rpc worker for ${scope.agentId} did not signal ready within ${this.readyTimeoutMs}ms`);
        err.fallbackToCli = true;
        // Reject only — _runTurn's catch settles the turn and evicts, so the
        // eviction's 'close' event cannot race this rejection.
        rej(err);
      }, this.readyTimeoutMs);
      worker.startupTimer.unref?.();
    });

    child.stdout?.on('data', chunk => this._onStdoutData(worker, chunk));
    // stderr is diagnostics only: keep a capped tail, but ALWAYS drain it.
    child.stderr?.on('data', chunk => {
      worker.stderrTail = (worker.stderrTail + worker.stderrDecoder.write(chunk)).slice(-STDERR_TAIL_BYTES);
    });
    // 'close' (not 'exit'): stdout may still hold the final agent_end frame
    // when the process exits — settling on 'exit' would drop it on the floor.
    child.on('close', (code, signal) => this._onWorkerExit(worker, code, signal));
    child.on('error', err => this._onWorkerExit(worker, null, null, err));
    // A worker that dies mid-write surfaces EPIPE on the stream, not on the
    // child. Without a listener that 'error' is an uncaughtException. A broken
    // stdin/stdout can never carry another frame: the active turn is settled
    // and the worker evicted at once (never left to 'close', which may not
    // come). stderr is diagnostics only — its errors never abort a valid turn.
    child.stdin?.on('error', err => this._handleStreamError(worker, 'stdin', err));
    child.stdout?.on('error', err => this._handleStreamError(worker, 'stdout', err));
    child.stderr?.on('error', () => { /* diagnostics only */ });

    this._live.add(worker);
    _armExitHook(this);

    log.info('Warm omp rpc worker spawned', { agent: scope.agentId, pid: child.pid, model: scope.model });
    return worker;
  }

  _handleStreamError(worker, streamName, err) {
    const turn = worker.turn;
    if (turn && !turn.settled) {
      const error = new Error(`omp rpc ${streamName} error: ${err?.message ?? err}`);
      error.fallbackToCli = turn.deltaCount === 0;
      this._finishTurn(turn, { error });
    }
    this._evict(worker, `${streamName}_error`);
  }

  _onStdoutData(worker, chunk) {
    worker.lineBuffer += worker.decoder.write(chunk);
    let idx;
    while ((idx = worker.lineBuffer.indexOf('\n')) >= 0) {
      const line = worker.lineBuffer.slice(0, idx).trim();
      worker.lineBuffer = worker.lineBuffer.slice(idx + 1);
      if (!line) continue;
      let event = null;
      try { event = JSON.parse(line); } catch { event = null; }
      // The ready handshake is infrastructure, not turn output — it must not
      // count as the turn's first byte.
      if (event && typeof event === 'object' && event.type === 'ready') {
        this._handleReady(worker);
        continue;
      }
      const evtType = String(event?.type || '').toLowerCase();
      const isKeepalive = evtType === 'ping' || evtType === 'heartbeat' || evtType === 'keepalive';
      const turn = worker.turn;
      if (turn && !turn.settled && !isKeepalive) {
        turn.watchdog?.touch(line.length);
        let progressDetail;
        if (event && typeof event === 'object') {
          const isToolStreamingEvt = evtType === 'tool_execution_update' || evtType === 'tool_execution_end' || evtType === 'tool_result';
          const isToolStartEvt = evtType === 'tool_execution_start' || evtType === 'tool_use' || evtType === 'tool_call';
          const assistantDelta = typeof event.assistantMessageEvent?.delta === 'string'
            ? event.assistantMessageEvent.delta
            : null;
          let streamText = typeof event.text === 'string' ? event.text.slice(0, 512)
            : (typeof event.delta === 'string' ? event.delta.slice(0, 512)
              : (typeof assistantDelta === 'string' ? assistantDelta.slice(0, 512)
                : (typeof event.content === 'string' ? event.content.slice(0, 512) : undefined)));
          if (streamText === undefined && isToolStreamingEvt) {
            const pr = event.partialResult ?? event.result;
            if (typeof pr === 'string') {
              streamText = pr.slice(0, 512);
            } else if (pr && Array.isArray(pr.content)) {
              const firstText = pr.content.find(c => typeof c?.text === 'string' && c.text.trim().length > 0)?.text;
              if (firstText) streamText = firstText.slice(0, 512);
            }
          }
          progressDetail = {
            kind: event.type || null,
            tool: isToolStreamingEvt ? null : (isToolStartEvt || event.args != null || event.input != null || event.params != null
              ? (event.toolName || event.tool || event.name || null)
              : null),
            args: isToolStreamingEvt ? null : (event.args ?? event.input ?? event.params ?? event.toolCall?.arguments ?? null),
            toolCallId: event.toolCallId || event.tool_call_id || null,
            text: streamText,
            bytes: line.length,
          };
        } else {
          progressDetail = { text: line.slice(0, 512), bytes: line.length };
        }
        try { turn.onActivity?.(line.length, `${line}\n`, 'stdout', progressDetail); } catch { /* activity hook must never break stream */ }
        if (!turn.firstByte) {
          turn.firstByte = true;
          try { turn.onChatMark?.('t_first_byte'); } catch { /* marks must never break the stream */ }
        }
      }
      if (event && typeof event === 'object') this._handleEvent(worker, event);
    }
  }

  _handleReady(worker) {
    if (worker._readyResolve) {
      const resolve = worker._readyResolve;
      worker._readyResolve = null;
      worker._readyReject = null;
      if (worker.startupTimer) { clearTimeout(worker.startupTimer); worker.startupTimer = null; }
      resolve();
    }
  }

  _handleEvent(worker, event) {
    const turn = worker.turn;
    if (!turn || turn.settled) {
      // No turn in flight: only an error matters — the idle session is
      // poisoned, so drop it rather than let the next turn inherit it.
      if (isErrorEvent(event)) this._evict(worker, 'rpc_error_idle');
      return;
    }

    if (event.type === 'message_update' &&
        event.assistantMessageEvent?.type === 'text_delta' &&
        typeof event.assistantMessageEvent.delta === 'string') {
      const delta = event.assistantMessageEvent.delta;
      turn.text += delta;
      turn.deltaCount += 1;
      try { turn.onDelta?.(delta); } catch { /* consumer errors must not kill the turn */ }
      return;
    }

    if (event.type === 'response' && event.command === 'prompt' && event.success === false) {
      // A worker that failed a prompt is not trustworthy — destroy it. Fall
      // back to a one-shot CLI spawn only when nothing streamed yet, so the
      // consumer never sees a doubled reply. Settle BEFORE evicting so the
      // kill's 'close' event cannot replace this rejection.
      const err = new Error(extractEventErrorMessage(event) || 'omp rpc prompt failed');
      err.fallbackToCli = turn.deltaCount === 0;
      this._finishTurn(turn, { error: err });
      this._evict(worker, 'rpc_error');
      return;
    }

    // Top-level error frame: settle immediately (never hang until the turn
    // timeout) and destroy the worker — its session is no longer trustworthy.
    if (isErrorEvent(event)) {
      const err = new Error(extractEventErrorMessage(event) || 'omp rpc error');
      err.fallbackToCli = turn.deltaCount === 0;
      this._finishTurn(turn, { error: err });
      this._evict(worker, 'rpc_error');
      return;
    }

    if (event.type === 'turn_end' || event.type === 'agent_end') {
      const usage = extractUsage(event);
      if (usage) turn.usage = usage;
      // A provider failure lands here as an assistant message with
      // stopReason 'error' (or an errorMessage). That is a failed turn —
      // never an empty success — and the session that produced it is
      // poisoned, so the worker is never kept.
      const failure = extractAssistantFailure(event);
      if (failure) {
        const err = new Error(failure);
        err.fallbackToCli = turn.deltaCount === 0;
        this._finishTurn(turn, { error: err });
        this._evict(worker, 'provider_error');
        return;
      }
      if (turn.deltaCount === 0) {
        const fallback = extractFallbackText(event);
        if (fallback) turn.fallbackText = fallback;
      }
      if (event.type === 'agent_end') {
        this._finishTurn(turn, {
          result: {
            text: turn.deltaCount > 0 ? turn.text : (turn.fallbackText || turn.text),
            usage: turn.usage,
            sessionId: null,
          },
        });
      }
      return;
    }
  }

  _onWorkerExit(worker, code, signal, spawnError) {
    worker.alive = false;
    this._live.delete(worker);
    if (this._live.size === 0) _poolsWithLiveWorkers.delete(this);
    if (this._workers.get(worker.key) === worker) this._workers.delete(worker.key);
    if (this._workers.size === 0) this._stopSweep();
    if (worker.containment && typeof worker.containment.teardown === 'function' && !worker.containment.isTornDown?.()) {
      Promise.resolve(worker.containment.teardown({ reason: 'exit', waitTimeoutMs: TERMINATE_GRACE_MS })).catch(() => {});
    }

    if (worker._readyReject) {
      // Exit before the ready handshake: reject startup — the turn settles
      // (with fallbackToCli) through _runTurn's catch, which also evicts.
      const reject = worker._readyReject;
      worker._readyResolve = null;
      worker._readyReject = null;
      if (worker.startupTimer) { clearTimeout(worker.startupTimer); worker.startupTimer = null; }
      const err = spawnError
        ? new Error(`omp rpc worker spawn error: ${spawnError.message}`)
        : new Error(`omp rpc worker exited before ready (code=${code ?? 'null'} signal=${signal ?? 'null'})`);
      err.fallbackToCli = true;
      reject(err);
      return;
    }
    const turn = worker.turn;
    if (turn && !turn.settled) {
      const err = spawnError
        ? new Error(`omp rpc worker error: ${spawnError.message}`)
        : new Error(`omp rpc worker exited mid-turn (code=${code ?? 'null'} signal=${signal ?? 'null'})`);
      err.fallbackToCli = turn.deltaCount === 0;
      this._finishTurn(turn, { error: err });
    }
  }

  _abortTurn(turn, reason) {
    if (turn.settled) return;
    const worker = turn.worker;
    // Best-effort abort notification, then hard termination. An aborted
    // worker is never reused — its session state is unknowable.
    if (worker?.alive && worker.child?.stdin?.writable) {
      try { worker.child.stdin.write(JSON.stringify({ type: 'abort' }) + '\n'); } catch { /* best effort */ }
    }
    // Settle BEFORE terminating: the child's 'close' event (fired synchronously
    // by some kill paths) must not steal the rejection reason from the abort.
    this._finishTurn(turn, { error: reason });
    if (worker) this._evict(worker, 'aborted');
  }

  _finishTurn(turn, { error = null, result = null } = {}) {
    if (turn.settled) return;
    turn.settled = true;
    if (turn.timer) { clearTimeout(turn.timer); turn.timer = null; }
    if (turn.watchdog) { turn.watchdog.stop(); turn.watchdog = null; }
    if (turn.signal && turn.onAbortListener) {
      try { turn.signal.removeEventListener('abort', turn.onAbortListener); } catch { /* already removed */ }
      turn.onAbortListener = null;
    }
    const worker = turn.worker;
    if (worker) {
      if (worker.turn === turn) worker.turn = null;
      worker.busy = false;
      worker.lastUsedAt = this._now();
      if (result) worker.turnCount += 1;
    }
    if (turn.slotId != null) {
      const sandbox = turn.sandbox;
      if (sandbox && typeof sandbox.releaseVirtualSlot === 'function') {
        try { sandbox.releaseVirtualSlot(turn.slotId); } catch { /* never leak a turn error here */ }
      }
      turn.slotId = null;
    }
    if (error) turn.reject(error);
    else turn.resolve(result);
  }

  _evict(worker, reason) {
    if (!worker) return;
    if (this._workers.get(worker.key) === worker) this._workers.delete(worker.key);
    worker.alive = false;
    const containment = worker.containment || null;
    if (containment && typeof containment.teardown === 'function') {
      Promise.resolve(containment.teardown({ reason, waitTimeoutMs: TERMINATE_GRACE_MS })).catch(() => {});
    }
    if (containment?.tier === 'subreaper') {
      containment.closeCtlPipe?.();
      try { terminateProcessGroup(worker.child, TERMINATE_GRACE_MS); } catch { /* already gone */ }
    } else {
      try { terminateProcessGroup(worker.child, TERMINATE_GRACE_MS); } catch { /* already gone */ }
      try { worker.child?.kill?.('SIGTERM'); } catch { /* already gone */ }
    }
    if (this._workers.size === 0) this._stopSweep();
    log.debug('Warm omp rpc worker evicted', { agent: worker.scope?.agentId, pid: worker.pid, reason });
  }

  _evictLruIdle() {
    let oldest = null;
    for (const worker of this._workers.values()) {
      if (worker.busy || !worker.alive) continue;
      if (!oldest || worker.lastUsedAt < oldest.lastUsedAt) oldest = worker;
    }
    if (!oldest) return false;
    this._evict(oldest, 'lru_capacity');
    return true;
  }

  _ensureSweep() {
    if (this._sweepTimer || !(this.idleTtlMs > 0) || this._workers.size === 0) return;
    const interval = Math.max(SWEEP_FLOOR_MS, Math.min(Math.floor(this.idleTtlMs / 2) || SWEEP_FLOOR_MS, SWEEP_CEIL_MS));
    this._sweepTimer = setInterval(() => this._sweepIdle(), interval);
    this._sweepTimer.unref?.();
  }

  _sweepIdle() {
    const now = this._now();
    for (const worker of [...this._workers.values()]) {
      if (worker.busy || !worker.alive) continue;
      if (now - worker.lastUsedAt >= this.idleTtlMs) this._evict(worker, 'idle_ttl');
    }
    if (this._workers.size === 0) this._stopSweep();
  }

  _stopSweep() {
    if (this._sweepTimer) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
  }

  /**
   * Terminate every warm worker belonging to an agent (case-insensitive match
   * on the scope's agentId). Used when an agent is paused/aborted.
   */
  closeAgent(agentId) {
    if (agentId == null || agentId === '') return 0;
    const needle = String(agentId).toLowerCase();
    let closed = 0;
    for (const worker of [...this._workers.values()]) {
      if (String(worker.scope?.agentId ?? '').toLowerCase() === needle) {
        this._evict(worker, 'close_agent');
        closed++;
      }
    }
    return closed;
  }

  /**
   * Terminate every warm worker and poll until live workers emit 'close' or
   * the bounded timeout expires. Eviction and map clearing run synchronously
   * before the first await so non-awaiting callers remain safe.
   *
   * Returns { closed, settled, stuckPids }.
   */
  async closeAll(options = {}) {
    const timeoutMs = Number.isFinite(options?.timeoutMs)
      ? Math.max(0, options.timeoutMs)
      : TERMINATE_GRACE_MS + 1000;
    const pollMs = Number.isFinite(options?.pollMs) && options.pollMs > 0
      ? options.pollMs
      : 25;
    const sleepFn = options?.sleep || ((ms) => new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    }));

    const toClose = [...this._workers.values()];
    const closed = toClose.length;
    for (const worker of toClose) {
      this._evict(worker, 'close_all');
    }
    this._workers.clear();
    this._stopSweep();

    if (this._live.size === 0) {
      return { closed, settled: true, stuckPids: [] };
    }

    const deadline = Date.now() + timeoutMs;
    while (this._live.size > 0 && Date.now() < deadline) {
      await sleepFn(pollMs);
    }

    if (this._live.size === 0) {
      return { closed, settled: true, stuckPids: [] };
    }

    // Escalate surviving workers to SIGKILL.
    const escalated = [];
    for (const worker of [...this._live]) {
      const pid = worker.pid;
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid) {
        try { process.kill(-pid, 'SIGKILL'); } catch {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
        }
        try { worker.child?.kill?.('SIGKILL'); } catch { /* already gone */ }
        escalated.push(pid);
      } else if (worker.child?.kill && pid !== process.pid && pid !== process.ppid) {
        try { worker.child.kill('SIGKILL'); } catch { /* already gone */ }
        if (pid != null) escalated.push(pid);
      }
    }

    if (escalated.length > 0 && timeoutMs > 0) {
      await sleepFn(Math.min(pollMs, 25));
    }

    const stuckPids = [];
    for (const worker of [...this._live]) {
      if (Number.isInteger(worker.pid) && worker.pid > 1) {
        stuckPids.push(worker.pid);
      } else if (worker.pid != null) {
        stuckPids.push(worker.pid);
      }
    }

    return {
      closed,
      settled: this._live.size === 0,
      stuckPids,
    };
  }

  /**
   * Synchronous, timer-free teardown for the process 'exit' hook: SIGKILL the
   * detached process group of every worker whose 'close' has not been seen
   * (including ones already SIGTERMed by closeAll whose grace timer will
   * never fire).
   */
  _killAllSync() {
    for (const worker of this._live) {
      const pid = worker.pid;
      worker.alive = false;
      const containment = worker.containment || null;
      if (containment) {
        try { containment.closeCtlPipe?.(); } catch { /* ignore */ }
        if (typeof containment.killSync === 'function') {
          try { containment.killSync(); } catch { /* ignore */ }
        }
        const cg = containment.cgroup;
        if (cg && cg.path) {
          if (typeof cg.killSync === 'function') {
            try { cg.killSync(); } catch { /* ignore */ }
          } else if (cg.hasKill) {
            try { writeFileSync(join(cg.path, 'cgroup.kill'), '1\n'); } catch { /* ignore */ }
          } else if (typeof cg.readPids === 'function') {
            for (const cpid of cg.readPids()) {
              if (!Number.isInteger(cpid) || cpid <= 1 || cpid === process.pid || cpid === process.ppid) continue;
              try { process.kill(cpid, 'SIGKILL'); } catch { /* already gone */ }
            }
          }
          try { rmdirSync(cg.path); } catch { /* may still be draining */ }
        }
      }
      if (!pid || !Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) continue;
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    this._live.clear();
    this._workers.clear();
    this._stopSweep();
    _poolsWithLiveWorkers.delete(this);
  }
}

let _pool = null;

/** Process-wide warm worker pool (lazy singleton). */
export function getOmpRpcPool() {
  if (!_pool) _pool = new OmpRpcPool();
  return _pool;
}

/**
 * True iff the process-wide pool exists AND owns at least one worker. Lets
 * callers (pause/abort, warm-hit probing, shutdown) skip the pool entirely
 * when the feature is disabled or unused, without instantiating one.
 */
export function hasActiveOmpRpcPool() {
  return Boolean(_pool && _pool.workerCount > 0);
}

/** Drop the singleton (tests / shutdown). Terminates all warm workers. */
export function resetOmpRpcPool(options) {
  const pool = _pool;
  _pool = null;
  if (!pool) return Promise.resolve({ closed: 0, settled: true, stuckPids: [] });
  try {
    return Promise.resolve(pool.closeAll(options));
  } catch {
    return Promise.resolve({ closed: 0, settled: false, stuckPids: [] });
  }
}
