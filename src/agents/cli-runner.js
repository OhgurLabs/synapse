// cli-runner.js — Unified CLI agent runner (BYOH).
//
// One class replaces the per-CLI agent classes (claude.js, codex.js, etc.)
// by reading a harness descriptor and dispatching according to its named
// strategies. Adding a new CLI is a descriptor entry, not a new class.
//
// Architecture decision: maintainer-shipped strategies only — descriptors
// hold static values + strategy IDs, never inline code. See
// docs/byoh-harness-descriptors.md (to be written) for the full design
// and the 3-agent / 3-round deliberation that converged on it.

import { StringDecoder } from 'node:string_decoder';
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { isAbsolute, join } from 'path';
import { buildPrlimitSpawn, createStdinTempFile } from '../sandbox.js';
import {
  ATTEMPT_ID_ENV,
  buildOmpDaemonEnv,
  extractWorktreeAttemptId,
  prepareContainedSpawn,
  reapEscapedDescendants,
} from '../containment.js';
import globalConfig from '../config.js';
import { ResponseObject } from './token-parsing.js';
import { toProviderError } from '../utils/provider-error.js';
import { executeWithNetworkResilience } from './network-resilience.js';
import { resolveBinary } from './resolve-bin.js';
import { createStdoutPreview, parseResponse } from './response-parsers.js';
import { getOmpRpcPool, warmFingerprintFor } from './omp-rpc-pool.js';
import { backendKeyFor } from '../provider-capabilities.js';
import { readTokens } from './token-readers.js';
import { loadRoutingPolicy, assertGeminiTransport } from './routing-policy.js';
import { createActivityWatchdog } from '../orchestrator/activity-watchdog.js';

const STOP_GRACE_MS = globalConfig.agents.stopGraceMs;
const REQUEST_KILL_GRACE_MS = 1500;

export const AGY_MIN_EXEC_TIMEOUT_MS = 60_000;
export const AGY_COLD_BOOT_BUFFER_MS = 20_000;

/**
 * True iff dispatch is an execution attempt for Antigravity CLI (`agy`) —
 * excludes chatOnly and probe dispatches.
 */
export function isAntigravityExecutionAttempt(desc, options = {}) {
  if (!desc || desc.id !== 'antigravity') return false;
  if (options.probe === true) return false;
  if (options.chatOnly === true) return false;
  if (options.kind === 'probe' || options.kind === 'chat') return false;
  return true;
}

/**
 * Enforce >=60s floor plus +20s cold-boot buffer (17.6s measured cold boot) for
 * Antigravity execution timeouts. Non-positive/unset timeouts (e.g. verbatim)
 * are returned unchanged.
 */
export function applyAntigravityTimeoutBuffer(timeoutMs, { isExecution = false } = {}) {
  if (!isExecution) return timeoutMs;
  const num = Number(timeoutMs);
  if (!Number.isFinite(num) || num <= 0) return timeoutMs;
  return Math.max(AGY_MIN_EXEC_TIMEOUT_MS, num) + AGY_COLD_BOOT_BUFFER_MS;
}

const GO_DURATION_UNITS_MS = {
  ns: 1e-6,
  us: 1e-3,
  'µs': 1e-3,
  'μs': 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

const GO_DURATION_RE = /^(?:(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h))+$/i;
const GO_DURATION_PART_RE = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/gi;

/**
 * Parse a timeout value (positive finite number in ms, or Go-duration string
 * such as "30s", "2m", "1h30m") into milliseconds. Returns null when unset or
 * invalid.
 */
export function parseTimeoutMs(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || !GO_DURATION_RE.test(trimmed)) return null;
  let totalMs = 0;
  for (const match of trimmed.matchAll(GO_DURATION_PART_RE)) {
    const amount = Number(match[1]);
    const factor = GO_DURATION_UNITS_MS[match[2].toLowerCase()];
    if (!Number.isFinite(amount) || !factor) return null;
    totalMs += amount * factor;
  }
  const rounded = Math.round(totalMs);
  return Number.isFinite(rounded) && rounded > 0 ? rounded : null;
}

export function normalizeAntigravityPrintTimeout(value) {
  const minSec = AGY_MIN_EXEC_TIMEOUT_MS / 1000;
  const bufSec = AGY_COLD_BOOT_BUFFER_MS / 1000;
  const formatBuffered = (secs) => {
    if (!Number.isFinite(secs) || secs <= 0) return '0s';
    return `${Math.ceil(Math.max(minSec, secs) + bufSec)}s`;
  };
  if (typeof value === 'number') {
    return formatBuffered(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || /^0(?:\.0+)?(?:ms|s|m|h)?$/i.test(trimmed)) return '0s';
    const msMatch = /^(\d+(?:\.\d+)?)ms$/i.exec(trimmed);
    if (msMatch) return formatBuffered(Number(msMatch[1]) / 1000);
    const secMatch = /^(\d+(?:\.\d+)?)s$/i.exec(trimmed);
    if (secMatch) return formatBuffered(Number(secMatch[1]));
    const minMatch = /^(\d+(?:\.\d+)?)m$/i.exec(trimmed);
    if (minMatch) return formatBuffered(Number(minMatch[1]) * 60);
    const hrMatch = /^(\d+(?:\.\d+)?)h$/i.exec(trimmed);
    if (hrMatch) return formatBuffered(Number(hrMatch[1]) * 3600);
    const bareMatch = /^(\d+(?:\.\d+)?)$/.exec(trimmed);
    if (bareMatch) return formatBuffered(Number(bareMatch[1]));
  }
  return '0s';
}

/**
 * SIGTERM then SIGKILL one child only. A later sibling, or a child added to
 * the agent during grace, is not in this closure and is never signaled.
 * Idempotent: signal abort and promise.abort share one timer.
 */
export function cancelOwnedChild(child, { graceMs = REQUEST_KILL_GRACE_MS, containment = null, reason = 'abort' } = {}) {
  if (!child || child._cancelOwned) return child?._cancelOwned || null;
  const pid = child.pid;
  const grace = Number.isFinite(Number(graceMs)) && Number(graceMs) >= 0 ? Number(graceMs) : REQUEST_KILL_GRACE_MS;
  const safeGroupKill = (sig) => {
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid) {
      try { process.kill(-pid, sig); return true; } catch { /* fall through */ }
    }
    try { child.kill?.(sig); return true; } catch { return false; }
  };
  if (containment && typeof containment.teardown === 'function') {
    const teardownPromise = Promise.resolve(
      containment.teardown({ reason, waitTimeoutMs: Math.max(grace + 500, 1000) }),
    ).catch(() => {});
    if (containment.tier === 'subreaper') {
      safeGroupKill('SIGTERM');
      const timer = setTimeout(() => {
        safeGroupKill('SIGKILL');
      }, Math.max(grace + 250, 500));
      timer.unref?.();
      teardownPromise.finally(() => clearTimeout(timer));
      child._cancelOwned = timer;
      return timer;
    }
    if (containment.tier === 'cgroup-v2') {
      const timer = setTimeout(() => {
        safeGroupKill('SIGTERM');
        const hardTimer = setTimeout(() => { safeGroupKill('SIGKILL'); }, grace);
        hardTimer.unref?.();
      }, grace);
      timer.unref?.();
      teardownPromise.finally(() => clearTimeout(timer));
      child._cancelOwned = timer;
      return timer;
    }
  }
  safeGroupKill('SIGTERM');
  const timer = setTimeout(() => {
    safeGroupKill('SIGKILL');
  }, grace);
  timer.unref?.();
  child._cancelOwned = timer;
  return timer;
}

// These flags can choose another thread or override chat's tool boundary.
const CHAT_CONFLICTING_FLAGS = {
  claude: /^(?:--(?:continue|resume|fork-session|session-id|from-pr|teleport|remote|mcp-config|strict-mcp-config|tools|allowed-?tools|dangerously-skip-permissions|permission-mode|chrome|output-format)|-[cr])(?:=|$)/i,
  codex: /^(?:--(?:last|all|sandbox|dangerously-bypass-approvals-and-sandbox|full-auto|remote|trust)|-s)(?:=|$)/,
  omp: /^(?:--(?:continue|resume|restore|from-claude|from-codex|tools|mode)|-[cr])(?:=|$)/,
  grok: /^(?:--(?:continue|resume|fork-session|session-id|tools|allowed-?tools|always-approve|permission-mode|output-format)|-[crs])(?:=|$)/i,
  antigravity: /^(?:--(?:continue|resume|conversation|dangerously-skip-permissions|mode|sandbox|remote-agent|remote-control|settings|output-format)|-[cr])(?:=|$)/i,
};

/**
 * Build the argv array from descriptor + dispatch parameters.
 *
 * Order: [subcommand?, outputFormatArgs..., modelFlag model, maxTurnsFlag N,
 *         optionalFlags..., bypassPermissionsFlag?, chromeFlag?,
 *         cliArgs..., promptFlag message OR positional-last([--] message)]
 *
 * A positional-last message that starts with '-' is an option to clap-style
 * CLIs (omp exits 2 on `----- BEGIN AGENT PERSONA`). `--` ends option parsing
 * immediately before that message. Descriptors that pin a raw positional set
 * positionalSeparator: false and still get the separator for a leading dash.
 * A `--` already in argv (codex resume) has ended options; a second one would
 * be a literal positional.
 *
 * Heredoc/stdin promptMode produces argv with NO message; the runner
 * supplies the message via stdin.
 */
export function buildArgs(desc, message, model, extraCliArgs, options, harnessOptions) {
  const args = [];
  const cont = desc.continuation;
  const chatOnly = options.chatOnly === true && options.noTools === true && !options.isVerbatim;
  const isAgyExec = isAntigravityExecutionAttempt(desc, options);
  const scoped = chatOnly && cont?.chat && options.scopedChatSession;
  const resume = scoped && options.resumeSession && options.sessionId;

  if (desc.subcommand) args.push(desc.subcommand);
  if (resume && cont.resumeSubcommand) args.push(cont.resumeSubcommand);
  if (Array.isArray(desc.outputFormatArgs) && desc.outputFormatArgs.length > 0) {
    let outputFormatArgs = desc.outputFormatArgs.filter(arg => !scoped || arg !== cont.ephemeralFlag);
    // grok chat streaming re-declares --output-format via chatStreamingArgs;
    // drop the descriptor's default pair so the flag is never duplicated.
    if (chatOnly && desc.id === 'grok' && options.onDelta && Array.isArray(desc.chatStreamingArgs) && desc.chatStreamingArgs.length > 0) {
      const kept = [];
      for (let i = 0; i < outputFormatArgs.length; i++) {
        if (outputFormatArgs[i] === '--output-format' && outputFormatArgs[i + 1] === 'json') { i++; continue; }
        if (/^--output-format=json$/i.test(outputFormatArgs[i])) continue;
        kept.push(outputFormatArgs[i]);
      }
      outputFormatArgs = kept;
    }
    args.push(...outputFormatArgs);
  }

  if (model && desc.modelFlag && !shouldOmitModel(desc, model)) {
    args.push(desc.modelFlag, String(model));
  }

  if (options.maxTurns != null && desc.maxTurnsFlag) {
    args.push(desc.maxTurnsFlag, String(options.maxTurns));
  }

  // Optional flags from harnessOptions (descriptor declares which keys)
  const hOpts = harnessOptions || {};
  const cliArgs = Array.isArray(extraCliArgs) ? extraCliArgs : [];
  const explicitThinking = cliArgs.some(arg => /^--thinking(?:=|$)/.test(arg));
  const explicitPrintTimeout = cliArgs.some(arg => /^--print-timeout(?:=|$)/.test(arg));
  const explicitMaxTime = cliArgs.some(arg => /^--max-time(?:=|$)/.test(arg));
  let hasPrintTimeoutFlag = explicitPrintTimeout;
  let hasMaxTimeFlag = explicitMaxTime;
  for (const flagSpec of (desc.optionalFlags || [])) {
    if (chatOnly && flagSpec.sourceKey === 'tools') continue;
    if (chatOnly && flagSpec.sourceKey === 'thinking' && explicitThinking) continue;
    if (desc.id === 'antigravity' && flagSpec.flag === '--print-timeout' && explicitPrintTimeout) continue;
    if (desc.id === 'omp' && flagSpec.flag === '--max-time' && explicitMaxTime) continue;
    // Precedence:
    // - chatOnly: per-dispatch option wins (chat sets thinking per local/cloud
    //   policy — the harness default must not override it).
    // - planningDispatch: options.thinking and options.maxTime win over the
    //   harness for those keys only, so JSON decomposition cannot inherit an
    //   xhigh 60m budget. Every other key still prefers the harness option.
    // - execution (no planningDispatch): persistent harness option wins,
    //   including thinking xhigh (D09 — execution identity/effort unchanged).
    const planningOverride = options.planningDispatch === true
      && (flagSpec.sourceKey === 'thinking' || flagSpec.sourceKey === 'maxTime');
    let v = chatOnly
      ? (flagSpec.sourceKey === 'noTools' ? true : (options[flagSpec.sourceKey] ?? hOpts[flagSpec.sourceKey]))
      : planningOverride
        ? (options[flagSpec.sourceKey] ?? hOpts[flagSpec.sourceKey])
        : (hOpts[flagSpec.sourceKey] ?? options[flagSpec.sourceKey]);
    if (v == null || v === false || v === '') continue;
    if (isAgyExec && flagSpec.sourceKey === 'timeout') {
      v = normalizeAntigravityPrintTimeout(v);
      hasPrintTimeoutFlag = true;
    }
    if (desc.id === 'omp' && flagSpec.sourceKey === 'maxTime') {
      const ceilingMs = Number(options.hardCeilingMs);
      if (!options.isVerbatim && Number.isFinite(ceilingMs) && ceilingMs > 0) {
        const trimmed = typeof v === 'string' ? v.trim() : '';
        const isBareNumeric = typeof v === 'number' || (trimmed !== '' && /^\d+(?:\.\d+)?$/.test(trimmed));
        const parsedMs = isBareNumeric ? Number(v) * 1000 : parseTimeoutMs(v);
        const ceilingSec = Math.max(1, Math.ceil(ceilingMs / 1000));
        if (Number.isFinite(parsedMs) && parsedMs > ceilingMs) v = ceilingSec;
      }
      hasMaxTimeFlag = true;
    }
    args.push(flagSpec.flag);
    if (typeof v === 'string') args.push(v);
    else if (typeof v === 'number') args.push(String(v));
    // booleans contribute the flag alone
  }

  if (desc.id === 'omp' && !hasMaxTimeFlag && !options.isVerbatim && !options.chatOnly && !options.probe) {
    const rawBoundMs = (Number.isFinite(Number(options.hardCeilingMs)) && Number(options.hardCeilingMs) > 0)
      ? Number(options.hardCeilingMs)
      : Number(options.timeoutMs);
    if (Number.isFinite(rawBoundMs) && rawBoundMs > 0) {
      args.push('--max-time', String(Math.max(1, Math.ceil(rawBoundMs / 1000))));
      hasMaxTimeFlag = true;
    }
  }

  if (isAgyExec && !hasPrintTimeoutFlag && !options.isVerbatim) {
    // A renewable run may outlive its ordinary limit, so the harness's own
    // timer must sit at the emergency bound.
    const rawMs = Number(options.renewable ? options.hardCeilingMs : options.timeoutMs);
    if (Number.isFinite(rawMs) && rawMs > 0) {
      const bufferedMs = applyAntigravityTimeoutBuffer(rawMs, { isExecution: true });
      args.push('--print-timeout', `${Math.ceil(bufferedMs / 1000)}s`);
      hasPrintTimeoutFlag = true;
    }
  }

  // Bypass permissions flag: explicit false in harnessOptions acts as a hard opt-out
  // that callers cannot silently override, and explicit false in options also vetoes.
  const bypass = hOpts.bypassPermissions === false
    ? false
    : (options.bypassPermissions ?? hOpts.bypassPermissions ?? desc.capabilities?.supportsBypassPermissions ?? false);
  if (!chatOnly && bypass && desc.bypassPermissionsFlag) {
    args.push(desc.bypassPermissionsFlag);
  }

  // Chrome support (claude-specific historically; descriptor-driven now)
  if (!chatOnly && (options.chrome || hOpts.chrome) && desc.chromeFlag) {
    args.push(desc.chromeFlag);
  }

  // Session continuation precedes the prompt. Chat rejects conflicting
  // operator flags so only the thread-scoped ID can be resumed.
  //
  // 'session-id-provided' means WE generate the id: idFlag on the first call of
  // a task series, resumeFlag on every later one. options.sessionId absent means
  // "no continuation for this dispatch", which is the safe default and exactly
  // what a verbatim campaign, a model change, or a missing prior session all
  // reduce to -- the caller decides, this only renders the decision.
  if (cont && cont.strategy === 'session-id-provided' && options.sessionId && (!chatOnly || scoped)) {
    const flag = options.resumeSession ? cont.resumeFlag : cont.idFlag;
    if (flag) args.push(flag, String(options.sessionId));
  } else if (resume && cont.resumeFlag) {
    args.push(cont.resumeFlag, String(options.sessionId));
  }

  if (isAgyExec && !cliArgs.includes('--no-server') && !args.includes('--no-server')) {
    args.push('--no-server');
  }

  const conflictingFlags = chatOnly && Object.hasOwn(CHAT_CONFLICTING_FLAGS, desc.id) && CHAT_CONFLICTING_FLAGS[desc.id];
  if (conflictingFlags && cliArgs.some(arg => arg === '--' || conflictingFlags.test(arg))) {
    throw new Error('Agent CLI arguments conflict with chat session or tool settings');
  }
  args.push(...cliArgs);

  if (chatOnly && desc.id === 'claude') {
    args.push('--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools=');
  }
  if (chatOnly && desc.id === 'codex') {
    args.push('-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-c', 'mcp_servers={}');
  }
  if (chatOnly && desc.id === 'grok') {
    // Chat threads must stay read-only and side-effect free: no session
    // memory writes, no planning, no subagents, no web fetches.
    args.push('--no-memory', '--no-plan', '--no-subagents');
    if (!args.includes('--disable-web-search')) args.push('--disable-web-search');
  }

  if (chatOnly && options.onDelta && desc.chatStreamingArgs) args.push(...desc.chatStreamingArgs);
  if (resume && cont.resumeSubcommand) args.push('--', String(options.sessionId));

  // The message itself
  if (desc.promptMode === 'flag') {
    args.push(desc.promptFlag, message);
  } else if (desc.promptMode === 'positional-last') {
    const dashLeading = typeof message === 'string' && message.startsWith('-');
    if ((desc.positionalSeparator !== false || dashLeading) && !args.includes('--')) {
      args.push('--');
    }
    args.push(message);
  } else if (desc.promptMode === 'stdin-heredoc') {
    // No message in argv — supplied via stdin/heredoc by the spawner
  }

  return args;
}

function shouldOmitModel(desc, model) {
  // gemini emits no model flag when model is 'auto'. Extend with rules from
  // descriptor.modelFlagOmitWhen if needed.
  if (desc.modelFlagOmitWhen === 'auto' && model === 'auto') return true;
  return false;
}

// Warm workers can only be worth their keep when the binary actually exists.
// Bare command names are resolved against PATH (cached); anything path-like
// is checked directly. A missing binary skips the warm path so the one-shot
// dispatch — and its synchronous listener attachment — stays untouched.
const _bareBinaryCache = new Map();
function warmBinaryReady(cliPath) {
  if (!cliPath || typeof cliPath !== 'string') return false;
  if (isAbsolute(cliPath) || cliPath.includes('/')) {
    try { return existsSync(cliPath); } catch { return false; }
  }
  if (_bareBinaryCache.has(cliPath)) return _bareBinaryCache.get(cliPath);
  let found = false;
  for (const dir of String(process.env.PATH || '').split(':').filter(Boolean)) {
    try { if (existsSync(join(dir, cliPath))) { found = true; break; } } catch { /* unreadable dir */ }
  }
  _bareBinaryCache.set(cliPath, found);
  return found;
}

/**
 * Build the environment passed to the spawn. Starts from process.env,
 * deletes anything in descriptor.envDelete, and injects baseUrl if the
 * descriptor declares a baseUrlEnv and the agent config supplies one.
 */
export function buildEnv(baseEnv, desc, agentBaseUrl) {
  const env = { ...baseEnv };
  for (const k of (desc.envDelete || [])) delete env[k];
  if (desc.baseUrlEnv && agentBaseUrl) env[desc.baseUrlEnv] = agentBaseUrl;
  return env;
}

function observeChatOutput(child, desc, options, limit) {
  if (!options.onChatMark && !options.onDelta) return null;
  child.once('spawn', () => options.onChatMark?.('t_spawn'));
  const preview = options.onDelta && createStdoutPreview(desc.responseSource, options.onDelta, limit);
  child.stdout?.once('data', () => options.onChatMark?.('t_first_byte'));
  if (preview) child.stdout?.on('data', chunk => {
    if (!options.signal?.aborted) preview.write(chunk);
  });
  return new Promise(resolve => child.once('close', () => {
    if (!options.signal?.aborted) preview?.end();
    options.onChatMark?.('t_close');
    resolve();
  }));
}

/**
 * The unified CLI agent. Constructor signature matches the existing
 * ClaudeAgent/CodexAgent/etc. classes so the rest of Synapse doesn't need
 * to change.
 */
export class CliAgent {
  constructor(config = {}) {
    if (!config.descriptor) {
      throw new Error('CliAgent: config.descriptor is required');
    }
    this.descriptor = config.descriptor;
    this.provider = this.descriptor.identity?.providers?.[0] || this.descriptor.id;

    this.name = config.name || this.descriptor.label || this.descriptor.id;
    // An omitted color inherits the provider palette in the UI.
    this.color = config.color;
    this.model = config.model || (this.descriptor.defaultModels || [])[0] || '';
    this.persona = config.persona || null;
    this.projectDir = config.projectDir || process.cwd();
    this.cliPath = config.cliPath || resolveBinary(this.descriptor.binaries, this.descriptor.knownPaths);
    this.cliArgs = config.cliArgs || [];
    this.harnessOptions = config.harnessOptions || {};
    this._timeout = parseTimeoutMs(
      config.timeout != null ? config.timeout : this.harnessOptions?.timeout,
    );
    this.baseUrl = config.baseUrl || null;
    this.backend = config.backend || null;
    this.apiKeyEnv = config.apiKeyEnv || null;

    this._defaultCliPath = this.cliPath;
    this._defaultCliArgs = [];
    this._defaultHarnessOptions = {};
    this.activeChildren = new Set();
    this._childMeta = new WeakMap();
    this._prepareContainedSpawn = config.prepareContainedSpawn || prepareContainedSpawn;
    this._reapEscapedDescendants = config.reapEscapedDescendants || reapEscapedDescendants;
    this._spawnImpl = config.spawnImpl || spawn;
    this._stopGraceMs = Number.isFinite(Number(config.stopGraceMs)) && Number(config.stopGraceMs) >= 0
      ? Number(config.stopGraceMs)
      : STOP_GRACE_MS;
    this.sandbox = null; // injected by orchestrator
    this.auditLogger = config.auditLogger || null;
    this.metricsStore = config.metricsStore || null;
  }

  _resolveFallbackTimeoutMs() {
    return parseTimeoutMs(this._timeout) ?? parseTimeoutMs(this.harnessOptions?.timeout);
  }

  send(message, workingDir = null, options = {}) {
    let setup;
    try {
      assertGeminiTransport(this, loadRoutingPolicy(globalConfig.server.projectDir));
      const desc = this.descriptor;
      const responseSource = options.chatOnly && options.noTools && options.onDelta && !options.isVerbatim
        ? desc.chatResponseSource || desc.responseSource : desc.responseSource;
      const responseDescriptor = responseSource === desc.responseSource ? desc : { ...desc, responseSource };
      const env = buildEnv(process.env, desc, this.baseUrl);
      const args = buildArgs(desc, message, this.model, this.cliArgs, options, this.harnessOptions);
      const cliPath = this.cliPath || this._defaultCliPath;
      const dispatchId = options.dispatchId || null;
      const campaignId = options.campaignId || null;
      const useHeredoc = desc.promptMode === 'stdin-heredoc';
      setup = { responseDescriptor, env, args, cliPath, dispatchId, campaignId, useHeredoc };
    } catch (err) {
      const rejected = Promise.reject(err);
      rejected.abort = () => {};
      return rejected;
    }

    const { responseDescriptor, env, args, cliPath, dispatchId, campaignId, useHeredoc } = setup;

    const dispatch = () => {
      const sendOnce = () => {
        if (options.signal?.aborted) {
          const reason = options.signal.reason ?? Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
          const rejected = Promise.reject(reason);
          rejected.abort = () => {};
          return rejected;
        }
        return this.sandbox
          ? this._sendSandboxedOnce(cliPath, args, message, useHeredoc, workingDir, env, options, responseDescriptor)
          : this._sendDirectOnce(cliPath, args, message, useHeredoc, workingDir, env, dispatchId, campaignId, options, responseDescriptor);
      };
      if (this._warmOmpEligible(options)) {
        return this._sendWarmOmp(message, workingDir, options, sendOnce);
      }
      return options.chatOnly ? sendOnce() : executeWithNetworkResilience(sendOnce, { provider: this.provider });
    };

    // BYOH diagnostic: dump exact prompt + args to a per-dispatch file so we can
    // post-mortem why a descriptor-backed agent fails where bespoke agents succeed.
    // Keyed by descriptor id so multiple harnesses don't collide. Activated only
    // for descriptor-backed agents (CliAgent — bespoke agent classes don't import this).
    if (process.env.SYNAPSE_CLI_TRACE === '1' || process.env.SYNAPSE_CLI_TRACE === 'true') {
      let activeAbort = null;
      let aborted = false;
      const tracePromise = (async () => {
        try {
          const fs = await import('fs/promises');
          const path = await import('path');
          const traceDir = path.join(workingDir || this.projectDir, '..', '.synapse-cli-trace');
          try { await fs.mkdir(traceDir, { recursive: true }); } catch (_) {}
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const traceFile = path.join(traceDir, `${stamp}_${this.descriptor.id}_${this.name}.txt`);
          const body = [
            `=== descriptor: ${this.descriptor.id} | agent: ${this.name} | model: ${this.model} ===`,
            `cliPath: ${cliPath}`,
            `cwd: ${workingDir || this.projectDir}`,
            `args: ${JSON.stringify(args)}`,
            `useHeredoc: ${useHeredoc}`,
            `options: ${JSON.stringify(options)}`,
            `--- MESSAGE (length=${message.length}) ---`,
            message,
            `--- END MESSAGE ---`,
          ].join('\n');
          await fs.writeFile(traceFile, body);
          this._lastTracePath = traceFile;
        } catch (e) { /* never throw from trace */ }
        if (aborted) {
          throw toProviderError('operation aborted', { provider: this.provider, errorType: 'NETWORK_ERROR' });
        }
        const inner = dispatch();
        activeAbort = typeof inner?.abort === 'function' ? inner.abort : null;
        try {
          return await inner;
        } finally {
          activeAbort = null;
        }
      })();
      tracePromise.abort = (reason) => {
        aborted = true;
        if (activeAbort) activeAbort(reason);
      };
      return tracePromise;
    }

    return dispatch();
  }

  /**
   * Warm omp RPC workers are eligible only for the narrow chat fast-path:
   * omp descriptor, chatOnly + noTools, non-verbatim, unsealed thread with a
   * chat scope, no operator CLI args to conflict with the RPC mode, and the
   * pool not opted out via config.
   *
   * planTask and autonomous review are intentionally excluded from OmpRpcPool:
   * planning needs repo-reading tools and `omp --mode rpc` has no set_cwd or
   * tool-disposal, so OmpRpcPool remains strictly `--no-tools` chat-only.
   */
  _warmOmpEligible(options) {
    if (!options || typeof options !== 'object') return false;
    // Fail closed: reject planning and review dispatches even if chat flags
    // are also set — they must take the one-shot CLI path.
    if (options.purpose === 'plan' || options.purpose === 'review' || options.planningDispatch === true) {
      return false;
    }
    return this.descriptor?.id === 'omp' &&
      options.chatOnly === true &&
      options.noTools === true &&
      !options.isVerbatim &&
      !options.sealed &&
      Boolean(options.chatScope) &&
      (!Array.isArray(this.cliArgs) || this.cliArgs.length === 0) &&
      globalConfig.agents?.warmOmpChatWorkers !== false &&
      warmBinaryReady(this.cliPath || this._defaultCliPath);
  }

  /**
   * Run a chat turn on a warm omp RPC worker. Startup/RPC failures before any
   * delta streamed fall back transparently to the one-shot CLI dispatch —
   * UNLESS the caller collapsed its prompt for a warm session
   * (options.warmHit): a one-shot spawn would answer that context-free prompt,
   * so the error is rethrown with err.rebuildContext instead and the caller
   * retries from the full context. Returns a promise with .abort(), matching
   * the one-shot paths.
   */
  _sendWarmOmp(message, workingDir, options, sendOnce) {
    const chatScope = options.chatScope;
    const dispatchId = options.dispatchId || null;
    const campaignId = options.campaignId || null;
    const startTime = Date.now();
    const pending = getOmpRpcPool().chat({
      agentId: chatScope.agentId ?? this.name,
      projectId: chatScope.projectId,
      channelId: chatScope.channelId,
      threadId: chatScope.threadId ?? null,
      model: this.model,
      // Same precedence buildArgs applies in chatOnly mode (per-dispatch
      // option, then the harness option), so the worker's --thinking matches
      // the one-shot dispatch it stands in for — including under
      // SYNAPSE_CLOUD_CHAT_THINKING=inherit, where options.thinking is unset.
      thinking: options.thinking ?? this.harnessOptions?.thinking ?? null,
      cwd: workingDir || this.projectDir,
      fingerprint: warmFingerprintFor({
        persona: this.persona,
        systemInstructions: this.systemInstructions,
        harnessOptions: this.harnessOptions,
        baseUrl: this.baseUrl,
        endpoint: this.endpoint,
        steeringRev: options.steeringRev ?? this.steeringRev ?? null,
      }),
      expectWarm: options.warmHit === true,
      expectedWorkerId: options.expectedWorkerId ?? null,
      binary: this.cliPath || this._defaultCliPath,
      env: buildEnv(process.env, this.descriptor, this.baseUrl),
      message,
      onDelta: options.onDelta,
      onChatMark: options.onChatMark,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      inactivityTimeoutMs: options.inactivityTimeoutMs,
      hardCeilingMs: options.hardCeilingMs,
      onActivity: options.onActivity,
      sandbox: this.sandbox,
      provider: this.provider,
      backend: backendKeyFor(this),
      defaultBackend: backendKeyFor(this) ? 'local-gpu' : null,
      sandboxLimits: options.sandboxLimits || this._sandboxLimits || null,
    });
    const result = pending.then(
      (r) => {
        const durationMs = Date.now() - startTime;
        this._recordLatency(dispatchId, durationMs, true, campaignId);
        this._logDispatchEvent(dispatchId, true, durationMs, null, campaignId).catch(() => {});
        return new ResponseObject({
          text: r.text,
          inputTokens: r.usage?.input ?? null,
          outputTokens: r.usage?.output ?? null,
          model: this.model,
          provider: this.provider,
          confidence: null,
          sessionId: null,
        });
      },
      (err) => {
        if (err && err.fallbackToCli && !options.signal?.aborted) {
          if (options.warmHit === true) {
            err.rebuildContext = true;
          } else {
            return sendOnce(); // transparent one-shot fallback (it records its own dispatch)
          }
        }
        const durationMs = Date.now() - startTime;
        this._recordLatency(dispatchId, durationMs, false, campaignId);
        this._logDispatchEvent(dispatchId, false, durationMs, err?.message || String(err), campaignId).catch(() => {});
        throw err;
      }
    );
    result.abort = () => {
      try { pending.abort?.(); } catch { /* already settled */ }
    };
    return result;
  }

  _sendDirectOnce(cliPath, args, message, useHeredoc, workingDir, env, dispatchId, campaignId, options = {}, desc = this.descriptor) {
    const startTime = Date.now();
    let ownedChild = null;
    let ownedContainment = null;
    let ownedGraceMs = REQUEST_KILL_GRACE_MS;

    const promise = new Promise((resolve, reject) => {
      let actualCmd = cliPath;
      let actualArgs = args;

      const effectiveLimits = options?.sandboxLimits || this._sandboxLimits || null;
      if (effectiveLimits) {
        try {
          const shaped = buildPrlimitSpawn(actualCmd, actualArgs, effectiveLimits);
          actualCmd = shaped.cmd;
          actualArgs = shaped.args;
        } catch (limitErr) {
          return reject(limitErr);
        }
      }

      const attemptId = options?.attemptId ? String(options.attemptId).trim() : null;
      const execCwd = workingDir || this.projectDir || null;
      const worktreePath = options?.worktreePath
        || (execCwd && extractWorktreeAttemptId(execCwd) ? execCwd : null);
      const directEnv = {
        ...env,
        ...buildOmpDaemonEnv(),
        ...(attemptId ? { [ATTEMPT_ID_ENV]: attemptId } : {}),
      };
      const killGraceMs = Number.isFinite(Number(options?.killGraceMs)) && Number(options.killGraceMs) >= 0
        ? Number(options.killGraceMs)
        : REQUEST_KILL_GRACE_MS;
      ownedGraceMs = killGraceMs;

      // opencode-style `stdin-heredoc`: deliver prompt via a mode-0600 temp file
      // fd on stdin instead of `/bin/sh -c "cat <<... ${message}"` so large
      // prompts never hit Linux MAX_ARG_STRLEN (E2BIG), never pass through a
      // shell (zero injection surface), and avoid bun pipe EBADF issues.
      let stdinTempFile = null;
      if (useHeredoc) {
        try {
          stdinTempFile = createStdinTempFile(message);
        } catch (stdinErr) {
          return reject(toProviderError(`stdin temp file error: ${stdinErr.message}`, { provider: this.provider }));
        }
      }

      let containment;
      try {
        containment = this._prepareContainedSpawn(actualCmd, actualArgs, {
          env: directEnv,
          stdio: stdinTempFile ? [stdinTempFile.fd, 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
          attemptId,
          worktreePath,
          graceMs: killGraceMs,
        });
      } catch (prepErr) {
        stdinTempFile?.cleanup();
        return reject(prepErr);
      }
      ownedContainment = containment;

      let child;
      try {
        child = this._spawnImpl(containment.cmd, containment.args, {
          cwd: execCwd,
          env: containment.env,
          stdio: containment.stdio,
          detached: true,
        });
      } catch (spawnErr) {
        stdinTempFile?.cleanup();
        if (containment && typeof containment.teardown === 'function') {
          Promise.resolve(containment.teardown({ reason: 'spawn_throw', waitTimeoutMs: 1000 })).catch(() => {});
        }
        return reject(toProviderError(`spawn error: ${spawnErr.message}`, { provider: this.provider, errorType: 'NETWORK_ERROR' }));
      } finally {
        stdinTempFile?.closeFd();
      }
      containment.attachChild?.(child);
      ownedChild = child;
      this._childMeta.set(child, { containment, attemptId, worktreePath });
      this.activeChildren.add(child);
      observeChatOutput(child, desc, options);
      let onAbort = null;
      let timeoutHandle = null;
      let directWatchdog = null;
      let watchdogTimeoutErr = null;
      const isAgyExec = isAntigravityExecutionAttempt(desc, options);
      const rawEffectiveTimeoutMs = options?.isVerbatim ? null : (
        (Number.isFinite(Number(options?.timeoutMs)) && Number(options.timeoutMs) > 0)
          ? Number(options.timeoutMs)
          : this._resolveFallbackTimeoutMs()
      );
      const effectiveTimeoutMs = applyAntigravityTimeoutBuffer(rawEffectiveTimeoutMs, { isExecution: isAgyExec });
      const effectiveHardCeilingMs = applyAntigravityTimeoutBuffer(options?.hardCeilingMs || rawEffectiveTimeoutMs, { isExecution: isAgyExec });
      const hasWatchdogConfig = !options?.isVerbatim && (
        (Number.isFinite(Number(options?.inactivityTimeoutMs)) && Number(options.inactivityTimeoutMs) > 0) ||
        (Number.isFinite(Number(options?.hardCeilingMs)) && Number(options.hardCeilingMs) > 0)
      );
      const killDirectChild = (reason = 'timeout') => {
        cancelOwnedChild(child, { graceMs: killGraceMs, containment, reason });
      };
      if (hasWatchdogConfig) {
        directWatchdog = createActivityWatchdog({
          inactivityTimeoutMs: options?.inactivityTimeoutMs,
          hardCeilingMs: effectiveHardCeilingMs,
          label: this.name || this.provider || 'agent',
          checkActivity: typeof options?.checkActivity === 'function' ? options.checkActivity : null,
          onProgress: (bytes) => { options?.onActivity?.(bytes); },
          onTimeout: (wdErr) => {
            watchdogTimeoutErr = wdErr;
            killDirectChild('timeout');
          },
        });
      } else if (effectiveTimeoutMs) {
        timeoutHandle = setTimeout(() => killDirectChild('timeout'), effectiveTimeoutMs);
        timeoutHandle.unref?.();
      }
      if (options?.signal) {
        onAbort = () => { cancelOwnedChild(child, { graceMs: killGraceMs, containment, reason: 'abort' }); };
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      let stdout = '';
      let stderr = '';
      const stdoutDecoder = new StringDecoder('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        const chunk = stdoutDecoder.write(d);
        stdout += chunk;
        directWatchdog?.touch(d.length);
        options?.onActivity?.(d.length, d, 'stdout', { text: chunk.slice(0, 512), bytes: d.length, stream: 'stdout' });
      });
      child.stderr.on('data', (d) => {
        stderr += d;
        directWatchdog?.touch(d.length);
        options?.onActivity?.(d.length, d, 'stderr', { text: String(d).slice(0, 512), bytes: d.length, stream: 'stderr' });
      });

      const runTeardownBounded = async (reason) => {
        if (!containment || typeof containment.teardown !== 'function') return;
        const waitTimeoutMs = Math.min(Math.max(killGraceMs + 500, 1000), 5000);
        await new Promise((done) => {
          const timer = setTimeout(done, waitTimeoutMs);
          timer.unref?.();
          Promise.resolve(containment.teardown({ reason, waitTimeoutMs }))
            .catch(() => {})
            .finally(() => { clearTimeout(timer); done(); });
        });
      };

      child.on('close', async (code, signal) => {
        stdinTempFile?.cleanup();
        stdout += stdoutDecoder.end();
        if (timeoutHandle) { clearTimeout(timeoutHandle); timeoutHandle = null; }
        directWatchdog?.stop();
        if (child._cancelOwned) { clearTimeout(child._cancelOwned); child._cancelOwned = null; }
        await runTeardownBounded(watchdogTimeoutErr ? 'timeout' : (options.signal?.aborted ? 'abort' : 'exit'));
        this.activeChildren.delete(child);
        if (options?.signal && onAbort) { try { options.signal.removeEventListener('abort', onAbort); } catch {} }
        if (watchdogTimeoutErr) return reject(watchdogTimeoutErr);
        const durationMs = Date.now() - startTime;

        if (options.signal?.aborted) return reject(options.signal.reason);
        let parsed;
        try {
          parsed = parseResponse({ stdout, stderr, exitCode: code }, desc);
        } catch (e) {
          this._recordLatency(dispatchId, durationMs, false, campaignId);
          this._logDispatchEvent(dispatchId, false, durationMs, `parse error: ${e.message}`, campaignId).catch(() => {});
          return reject(toProviderError(`parse error: ${e.message}`, { provider: this.provider }));
        }

        // Exit-code handling per descriptor
        const lenient = !options.chatOnly && desc.exitCodeBehavior === 'lenient-if-parsed';
        if (code !== 0 && (!lenient || (!parsed.text && !parsed.error))) {
          const detail = parsed.error || stderr.trim();
          const errorMessage = detail ? `exit ${code}: ${detail}` : `exit ${code}`;
          this._recordLatency(dispatchId, durationMs, false, campaignId);
          this._logDispatchEvent(dispatchId, false, durationMs, errorMessage, campaignId).catch(() => {});
          return reject(toProviderError(errorMessage, { provider: this.provider, exitCode: code, signal: signal ?? null }));
        }

        // When code === 0 && parsed.sawEvent === true && !parsed.text, benign stderr
        // warnings are placed in parsed.stderrWarning (not parsed.error) so lifecycle's
        // commit-aware empty-response path can inspect the worktree cleanly.
        if (parsed.error && (!parsed.text || options.chatOnly)) {
          this._recordLatency(dispatchId, durationMs, false, campaignId);
          this._logDispatchEvent(dispatchId, false, durationMs, parsed.error, campaignId).catch(() => {});
          return reject(toProviderError(parsed.error, { provider: this.provider }));
        }

        const tokenCtx = {
          stdout, stderr,
          workingDir: workingDir || this.projectDir,
          sessionId: parsed.sessionId,
          message,
          inputText: message,
          outputText: parsed.text,
        };
        const tok = readTokens(tokenCtx, desc.tokenSource);

        this._recordLatency(dispatchId, durationMs, true, campaignId);
        this._logDispatchEvent(dispatchId, true, durationMs, null, campaignId).catch(() => {});

        resolve(new ResponseObject({
          text: parsed.text,
          inputTokens: tok.inputTokens,
          outputTokens: tok.outputTokens,
          model: this.model,
          provider: this.provider,
          confidence: tok.confidence,
          // Previously parsed and thrown away: it fed only the ${sessionId}
          // placeholder used to locate a token-count file. Surfacing it is the
          // prerequisite for resuming a task series instead of starting cold.
          sessionId: parsed.sessionId ?? null,
        }));
      });

      child.on('error', async (err) => {
        stdinTempFile?.cleanup();
        if (timeoutHandle) { clearTimeout(timeoutHandle); timeoutHandle = null; }
        directWatchdog?.stop();
        await runTeardownBounded('spawn_error');
        this.activeChildren.delete(child);
        if (options?.signal && onAbort) { try { options.signal.removeEventListener('abort', onAbort); } catch {} }
        const durationMs = Date.now() - startTime;
        this._recordLatency(dispatchId, durationMs, false, campaignId);
        this._logDispatchEvent(dispatchId, false, durationMs, `spawn error: ${err.message}`, campaignId).catch(() => {});
        reject(toProviderError(`spawn error: ${err.message}`, { provider: this.provider, errorType: 'NETWORK_ERROR' }));
      });
    });

    promise.abort = (reason = 'abort') => {
      const effectiveReason = (typeof reason === 'string' && reason.trim()) ? reason.trim() : 'abort';
      if (ownedChild) cancelOwnedChild(ownedChild, { graceMs: ownedGraceMs, containment: ownedContainment, reason: effectiveReason });
    };

    return promise;
  }

  _sendSandboxedOnce(cliPath, args, message, useHeredoc, workingDir, env, options, desc = this.descriptor) {
    // opencode-style `stdin-heredoc`: deliver prompt via sandbox.spawn's
    // `stdinContent` option (mode-0600 temp file fd on stdin) instead of
    // `/bin/sh -c "cat <<... ${message}"`, avoiding Linux E2BIG and shell
    // injection while keeping argv free of prompt text.
    const backend = backendKeyFor(this);
    const execCwd = workingDir || this.projectDir || null;
    const worktreePath = options?.worktreePath
      || (execCwd && extractWorktreeAttemptId(execCwd) ? execCwd : null);
    const attemptId = options?.attemptId ? String(options.attemptId).trim() : null;
    const isAgyExec = isAntigravityExecutionAttempt(desc, options);
    const rawSbTimeoutMs = options?.isVerbatim ? null : (
      (Number.isFinite(Number(options?.timeoutMs)) && Number(options.timeoutMs) > 0)
        ? Number(options.timeoutMs)
        : this._resolveFallbackTimeoutMs()
    );
    const sbEffectiveTimeoutMs = applyAntigravityTimeoutBuffer(rawSbTimeoutMs, { isExecution: isAgyExec });
    const sbHardCeilingMs = options.isVerbatim
      ? null
      : (options.hardCeilingMs ? applyAntigravityTimeoutBuffer(options.hardCeilingMs, { isExecution: isAgyExec }) : null);
    const sbMaxLifetimeFallback = options.isVerbatim
      ? null
      : ((sbHardCeilingMs || sbEffectiveTimeoutMs) ? Number(sbHardCeilingMs || sbEffectiveTimeoutMs) + 300_000 : null);
    // Give ProcessSandbox reaper a +60s grace margin over the inner watchdog
    // so createActivityWatchdog classifies clean AGENT_TIMEOUTs first.
    const sandboxInactivityMs = (!options.isVerbatim && Number.isFinite(Number(options.inactivityTimeoutMs)) && Number(options.inactivityTimeoutMs) > 0)
      ? Number(options.inactivityTimeoutMs) + 60_000
      : null;
    let spawned;
    try {
      spawned = this.sandbox.spawn(cliPath, args, {
        cwd: execCwd,
        env,
        ...(useHeredoc ? { stdinContent: message } : {}),
      }, {
        agent: this.name,
        agentId: options.chatAgentId,
        provider: this.provider,
        backend,
        defaultBackend: backend ? 'local-gpu' : null,
        taskId: options.taskId,
        attemptId,
        worktreePath,
        kind: options.probe ? 'probe' : (options.chatAgentId ? 'chat' : null),
        maxLifetimeMs: options.maxLifetimeMs || sbMaxLifetimeFallback,
        inactivityTimeoutMs: sandboxInactivityMs,
        hardCeilingMs: sbHardCeilingMs,
        sandboxLimits: options.sandboxLimits || this._sandboxLimits || null,
        apiKeyEnv: this.apiKeyEnv,
      });
    } catch (err) {
      const rejected = Promise.reject(err);
      rejected.abort = () => {};
      return rejected;
    }
    const { child, promise, abort, stdout: stdoutBuffer, stderr: stderrBuffer, touch: sandboxTouch, containment } = spawned;

    const dispatchId = options.dispatchId || null;
    const campaignId = options.campaignId || null;
    const startTime = Date.now();

    if (!child) {
      const result = promise;
      result.abort = () => {};
      return result;
    }
    this._childMeta.set(child, { containment: containment || null, attemptId, worktreePath });
    this.activeChildren.add(child);
    const chatClose = observeChatOutput(child, desc, options, stdoutBuffer?.maxBytes);
    let sbTimeoutHandle = null;
    let sbWatchdog = null;
    let sbWatchdogErr = null;
    const sbHasWatchdog = !options?.isVerbatim && (
      (Number.isFinite(Number(options?.inactivityTimeoutMs)) && Number(options.inactivityTimeoutMs) > 0) ||
      (Number.isFinite(Number(options?.hardCeilingMs)) && Number(options.hardCeilingMs) > 0)
    );
    if (sbHasWatchdog) {
      sbWatchdog = createActivityWatchdog({
        inactivityTimeoutMs: options?.inactivityTimeoutMs,
        hardCeilingMs: sbHardCeilingMs || sbEffectiveTimeoutMs,
        label: this.name || this.provider || 'agent',
        checkActivity: typeof options?.checkActivity === 'function' ? options.checkActivity : null,
        onProgress: (bytes) => {
          sandboxTouch?.();
          options?.onActivity?.(bytes);
        },
        onTimeout: (wdErr) => {
          sbWatchdogErr = wdErr;
          try { abort?.('timeout'); } catch { /* ignore */ }
        },
      });
    } else if (sbEffectiveTimeoutMs) {
      sbTimeoutHandle = setTimeout(() => {
        try { abort?.('timeout'); } catch { /* ignore */ }
      }, sbEffectiveTimeoutMs);
      sbTimeoutHandle.unref?.();
    }
    const sbStdoutMaxBytes = Number(stdoutBuffer?.maxBytes);
    const sbStdoutActivityCutoffBytes = (Number.isFinite(sbStdoutMaxBytes) && sbStdoutMaxBytes > 0)
      ? sbStdoutMaxBytes * 10
      : null;
    const sbStderrMaxBytes = Number(stderrBuffer?.maxBytes);
    const sbStderrActivityCutoffBytes = (Number.isFinite(sbStderrMaxBytes) && sbStderrMaxBytes > 0)
      ? sbStderrMaxBytes * 10
      : sbStdoutActivityCutoffBytes;
    let sbStdoutBytes = 0;
    let sbStderrBytes = 0;
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        sbStdoutBytes += chunk.length;
        const total = Number.isFinite(stdoutBuffer?.totalBytes) ? stdoutBuffer.totalBytes : sbStdoutBytes;
        if (sbStdoutActivityCutoffBytes !== null && total >= sbStdoutActivityCutoffBytes) return;
        sandboxTouch?.('stdout');
        sbWatchdog?.touch(chunk.length);
        const chunkText = Buffer.isBuffer(chunk) ? chunk.toString('utf8', 0, Math.min(chunk.length, 512)) : String(chunk).slice(0, 512);
        options?.onActivity?.(chunk.length, chunk, 'stdout', { text: chunkText, bytes: chunk.length, stream: 'stdout' });
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        sbStderrBytes += chunk.length;
        const total = Number.isFinite(stderrBuffer?.totalBytes) ? stderrBuffer.totalBytes : sbStderrBytes;
        if (sbStderrActivityCutoffBytes !== null && total >= sbStderrActivityCutoffBytes) return;
        sandboxTouch?.('stderr');
        sbWatchdog?.touch(chunk.length);
        const chunkText = Buffer.isBuffer(chunk) ? chunk.toString('utf8', 0, Math.min(chunk.length, 512)) : String(chunk).slice(0, 512);
        options?.onActivity?.(chunk.length, chunk, 'stderr', { text: chunkText, bytes: chunk.length, stream: 'stderr' });
      });
    }
    let onAbort = null;
    if (options?.signal) {
      onAbort = () => {
        const sigReason = options.signal.reason;
        const killReason = (
          (typeof sigReason === 'string' && /timeout|max_lifetime/i.test(sigReason)) ||
          (sigReason && typeof sigReason === 'object' && (sigReason.code === 'AGENT_TIMEOUT' || sigReason.name === 'TimeoutError'))
        ) ? 'timeout' : 'abort';
        try { abort?.(killReason); } catch { /* ignore */ }
      };
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const resultPromise = promise.then(async ({ code, signal = null, stdout, stderr, killReason = null }) => {
      if (chatClose) await chatClose;
      if (sbTimeoutHandle) { clearTimeout(sbTimeoutHandle); sbTimeoutHandle = null; }
      sbWatchdog?.stop();
      if (sbWatchdogErr) throw sbWatchdogErr;
      this.activeChildren.delete(child);
        if (options?.signal && onAbort) { try { options.signal.removeEventListener('abort', onAbort); } catch {} }
      const durationMs = Date.now() - startTime;
      const outStr = stdout?.toString?.() || '';
      const errStr = stderr?.toString?.() || '';

      // BYOH diagnostic: append raw exit/stdout/stderr to the trace file paired
      // with the prompt that produced them. Lets us read prompt+response as one
      // unit when post-mortemming why a harness fails.
      if ((process.env.SYNAPSE_CLI_TRACE === '1' || process.env.SYNAPSE_CLI_TRACE === 'true') && this._lastTracePath) {
        try {
          // fire-and-forget; never block on diag
          import('fs/promises').then(fs => fs.appendFile(this._lastTracePath, [
            '',
            `--- RESULT (durationMs=${durationMs}, exit=${code}) ---`,
            `--- STDOUT (length=${outStr.length}) ---`,
            outStr,
            `--- STDERR (length=${errStr.length}) ---`,
            errStr,
            `--- END RESULT ---`,
          ].join('\n')).catch(() => {}));
        } catch (_) {}
      }

      options.signal?.throwIfAborted();
      if (killReason) {
        const killDetail = errStr.trim();
        const isTimeoutKill = /timeout|max_lifetime/i.test(String(killReason));
        const baseMsg = isTimeoutKill
          ? `Sandbox timed out and killed process (${killReason})`
          : `Sandbox killed process (${killReason})`;
        const exitMeta = [];
        if (code !== null && code !== undefined) exitMeta.push(`exit ${code}`);
        if (signal) exitMeta.push(`signal ${signal}`);
        const suffix = exitMeta.length ? ` [${exitMeta.join(', ')}]` : '';
        const errorMessage = killDetail ? `${baseMsg}${suffix}: ${killDetail}` : `${baseMsg}${suffix}`;
        throw toProviderError(errorMessage, {
          provider: this.provider,
          exitCode: code ?? null,
          signal: signal ?? null,
          killReason,
        });
      }
      let parsed;
      try {
        parsed = parseResponse({ stdout: outStr, stderr: errStr, exitCode: code }, desc);
      } catch (e) {
        throw toProviderError(`parse error: ${e.message}`, { provider: this.provider });
      }

      const lenient = !options.chatOnly && desc.exitCodeBehavior === 'lenient-if-parsed';
      if (code !== 0 && (!lenient || (!parsed.text && !parsed.error))) {
        const detail = parsed.error || errStr.trim();
        const errorMessage = detail ? `exit ${code}: ${detail}` : `exit ${code}`;
        throw toProviderError(errorMessage, { provider: this.provider, exitCode: code, signal: signal ?? null });
      }
      // When code === 0 && parsed.sawEvent === true && !parsed.text, benign stderr
      // warnings are placed in parsed.stderrWarning (not parsed.error) so lifecycle's
      // commit-aware empty-response path can inspect the worktree cleanly.
      if (parsed.error && (!parsed.text || options.chatOnly)) {
        throw toProviderError(parsed.error, { provider: this.provider });
      }

      const tokenCtx = {
        stdout: outStr, stderr: errStr,
        workingDir: workingDir || this.projectDir,
        sessionId: parsed.sessionId,
        message,
        inputText: message,
        outputText: parsed.text,
      };
      const tok = readTokens(tokenCtx, desc.tokenSource);
      this._recordLatency(dispatchId, durationMs, true, campaignId);
      this._logDispatchEvent(dispatchId, true, durationMs, null, campaignId).catch(() => {});
      return new ResponseObject({
        text: parsed.text,
        inputTokens: tok.inputTokens,
        outputTokens: tok.outputTokens,
        model: this.model,
        provider: this.provider,
        confidence: tok.confidence,
        // Second of the two success paths — both must carry it, or resume would
        // work on one branch and silently not on the other.
        sessionId: parsed.sessionId ?? null,
      });
    }).catch((err) => {
      if (sbTimeoutHandle) { clearTimeout(sbTimeoutHandle); sbTimeoutHandle = null; }
      sbWatchdog?.stop();
      this.activeChildren.delete(child);
        if (options?.signal && onAbort) { try { options.signal.removeEventListener('abort', onAbort); } catch {} }
      const durationMs = Date.now() - startTime;
      this._recordLatency(dispatchId, durationMs, false, campaignId);
      this._logDispatchEvent(dispatchId, false, durationMs, err.message, campaignId).catch(() => {});
      throw err;
    });

    resultPromise.abort = abort;
    return resultPromise;
  }

  _recordLatency(dispatchId, durationMs, success, campaignId = null) {
    if (!this.metricsStore) return;
    try {
      this.metricsStore.recordProviderLatency({
        provider: this.provider,
        latencyMs: durationMs,
        dispatchId: dispatchId || null,
        agentId: this.name,
        campaignId: campaignId || null,
        success,
      });
    } catch { /* never throw */ }
  }

  async _logDispatchEvent(dispatchId, success, durationMs, error = null, campaignId = null) {
    if (!this.auditLogger) return;
    try {
      await this.auditLogger.logAction({
        traceId: dispatchId || null,
        agentId: this.name,
        actionType: 'provider_dispatch',
        inputSummary: `Provider dispatch to ${this.model}`,
        outputSummary: success ? 'dispatch completed' : (error || 'dispatch failed'),
        outcome: success ? 'success' : 'failure',
        contextMetadata: {
          provider: this.provider,
          model: this.model,
          dispatchId: dispatchId || null,
          campaignId: campaignId || null,
          durationMs: durationMs || null,
          error: error || null,
        },
      });
    } catch { /* never throw */ }
  }

  async stop(reason = 'unknown') {
    // Snapshot at entry. A child started during grace belongs to a newer
    // request and must not receive this stop's SIGKILL.
    const snapshot = [...this.activeChildren];
    if (snapshot.length === 0) return { agent: this.name, reason, cleaned: 0, forced: 0 };
    const safeGroupKill = (child, sig) => {
      const pid = child?.pid;
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid) {
        try { process.kill(-pid, sig); return true; } catch { /* fall through */ }
      }
      return false;
    };
    const isGroupAlive = (child) => {
      const pid = child?.pid;
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return false;
      try { process.kill(-pid, 0); return true; } catch { return false; }
    };
    const graceMs = this._stopGraceMs;
    const results = await Promise.allSettled(snapshot.map(async (child) => {
      const meta = this._childMeta.get(child) || null;
      const containment = meta?.containment || child?._containment || null;
      let forced = false;
      if (containment && typeof containment.teardown === 'function') {
        const teardownPromise = Promise.resolve(
          containment.teardown({ reason, waitTimeoutMs: Math.max(graceMs + 500, 1000) }),
        ).catch(() => null);
        if (containment.tier === 'subreaper') {
          safeGroupKill(child, 'SIGTERM');
          await teardownPromise;
          if (isGroupAlive(child)) {
            safeGroupKill(child, 'SIGKILL');
            forced = true;
          }
        } else if (containment.tier === 'cgroup-v2') {
          await teardownPromise;
          if (isGroupAlive(child)) {
            safeGroupKill(child, 'SIGTERM');
            if (graceMs > 0) await new Promise((r) => setTimeout(r, graceMs));
            if (isGroupAlive(child)) {
              safeGroupKill(child, 'SIGKILL');
              forced = true;
            }
          }
        } else {
          safeGroupKill(child, 'SIGTERM');
          if (graceMs > 0) await new Promise((r) => setTimeout(r, graceMs));
          if (isGroupAlive(child)) {
            safeGroupKill(child, 'SIGKILL');
            forced = true;
          }
          await teardownPromise;
        }
      } else {
        safeGroupKill(child, 'SIGTERM');
        if (graceMs > 0) await new Promise((r) => setTimeout(r, graceMs));
        if (isGroupAlive(child)) {
          safeGroupKill(child, 'SIGKILL');
          forced = true;
        }
        if (meta?.attemptId || meta?.worktreePath) {
          await Promise.resolve(this._reapEscapedDescendants({
            attemptId: meta.attemptId || null,
            worktreePath: meta.worktreePath || null,
            graceMs: Math.min(graceMs, 250),
          })).catch(() => {});
        }
      }
      this.activeChildren.delete(child);
      return forced;
    }));
    const forced = results.filter((r) => r.status === 'fulfilled' && r.value === true).length;
    return { agent: this.name, reason, cleaned: snapshot.length - forced, forced };
  }
}
