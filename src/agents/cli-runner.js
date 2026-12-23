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
import { buildPrlimitSpawn } from '../sandbox.js';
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

/**
 * SIGTERM then SIGKILL one child only. A later sibling, or a child added to
 * the agent during grace, is not in this closure and is never signaled.
 * Idempotent: signal abort and promise.abort share one timer.
 */
export function cancelOwnedChild(child, { graceMs = REQUEST_KILL_GRACE_MS } = {}) {
  if (!child || child._cancelOwned) return child?._cancelOwned || null;
  const pid = child.pid;
  const grace = Number.isFinite(Number(graceMs)) && Number(graceMs) >= 0 ? Number(graceMs) : REQUEST_KILL_GRACE_MS;
  try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill?.('SIGTERM'); } catch { /* already dead */ } }
  const timer = setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill?.('SIGKILL'); } catch { /* dead */ } }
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
  for (const flagSpec of (desc.optionalFlags || [])) {
    if (chatOnly && flagSpec.sourceKey === 'tools') continue;
    if (chatOnly && flagSpec.sourceKey === 'thinking' && explicitThinking) continue;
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
    const v = chatOnly
      ? (flagSpec.sourceKey === 'noTools' ? true : (options[flagSpec.sourceKey] ?? hOpts[flagSpec.sourceKey]))
      : planningOverride
        ? (options[flagSpec.sourceKey] ?? hOpts[flagSpec.sourceKey])
        : (hOpts[flagSpec.sourceKey] ?? options[flagSpec.sourceKey]);
    if (v == null || v === false || v === '') continue;
    args.push(flagSpec.flag);
    if (typeof v === 'string') args.push(v);
    else if (typeof v === 'number') args.push(String(v));
    // booleans contribute the flag alone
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
    this.color = config.color || '#888';
    this.model = config.model || (this.descriptor.defaultModels || [])[0] || '';
    this.persona = config.persona || null;
    this.projectDir = config.projectDir || process.cwd();
    this.cliPath = config.cliPath || resolveBinary(this.descriptor.binaries, this.descriptor.knownPaths);
    this.cliArgs = config.cliArgs || [];
    this.harnessOptions = config.harnessOptions || {};
    this.baseUrl = config.baseUrl || null;
    this.backend = config.backend || null;
    this.apiKeyEnv = config.apiKeyEnv || null;

    this._defaultCliPath = this.cliPath;
    this._defaultCliArgs = [];
    this._defaultHarnessOptions = {};
    this.activeChildren = new Set();
    this.sandbox = null; // injected by orchestrator
    this.auditLogger = config.auditLogger || null;
    this.metricsStore = config.metricsStore || null;
  }

  async send(message, workingDir = null, options = {}) {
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

    // BYOH diagnostic: dump exact prompt + args to a per-dispatch file so we can
    // post-mortem why a descriptor-backed agent fails where bespoke agents succeed.
    // Keyed by descriptor id so multiple harnesses don't collide. Activated only
    // for descriptor-backed agents (CliAgent — bespoke agent classes don't import this).
    if (process.env.SYNAPSE_CLI_TRACE === '1' || process.env.SYNAPSE_CLI_TRACE === 'true') {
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
    }

    const sendOnce = () => {
      options.signal?.throwIfAborted();
      return this.sandbox
        ? this._sendSandboxedOnce(cliPath, args, message, useHeredoc, workingDir, env, options, responseDescriptor)
        : this._sendDirectOnce(cliPath, args, message, useHeredoc, workingDir, env, dispatchId, campaignId, options, responseDescriptor);
    };
    if (this._warmOmpEligible(options)) {
      return this._sendWarmOmp(message, workingDir, options, sendOnce);
    }
    return options.chatOnly ? sendOnce() : executeWithNetworkResilience(sendOnce, { provider: this.provider });
  }

  /**
   * Warm omp RPC workers are eligible only for the narrow chat fast-path:
   * omp descriptor, chatOnly + noTools, non-verbatim, unsealed thread with a
   * chat scope, no operator CLI args to conflict with the RPC mode, and the
   * pool not opted out via config.
   */
  _warmOmpEligible(options) {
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
    let ownedGraceMs = REQUEST_KILL_GRACE_MS;

    const promise = new Promise((resolve, reject) => {
      let actualCmd = cliPath;
      let actualArgs = args;

      if (useHeredoc) {
        // opencode-style: spawn /bin/sh and pipe the message via heredoc.
        const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
        const argString = [cliPath, ...args].map(shellQuote).join(' ');
        const sentinel = 'SYN_HDOC_' + Math.random().toString(36).slice(2, 12).toUpperCase();
        const shellCmd = `cat <<'${sentinel}' | ${argString}\n${message}\n${sentinel}\n`;
        actualCmd = '/bin/sh';
        actualArgs = ['-c', shellCmd];
      }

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

      const child = spawn(actualCmd, actualArgs, {
        cwd: workingDir || this.projectDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      ownedChild = child;
      this.activeChildren.add(child);
      observeChatOutput(child, desc, options);
      let onAbort = null;
      let timeoutHandle = null;
      let directWatchdog = null;
      let watchdogTimeoutErr = null;
      const effectiveTimeoutMs = options?.isVerbatim ? null : (
        (Number.isFinite(Number(options?.timeoutMs)) && Number(options.timeoutMs) > 0)
          ? Number(options.timeoutMs)
          : ((Number.isFinite(Number(this._timeout)) && Number(this._timeout) > 0) ? Number(this._timeout) : null)
      );
      const hasWatchdogConfig = !options?.isVerbatim && (
        (Number.isFinite(Number(options?.inactivityTimeoutMs)) && Number(options.inactivityTimeoutMs) > 0) ||
        (Number.isFinite(Number(options?.hardCeilingMs)) && Number(options.hardCeilingMs) > 0)
      );
      const killDirectChild = () => {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
        const pid = child.pid;
        setTimeout(() => {
          try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
        }, 1500).unref?.();
      };
      if (hasWatchdogConfig) {
        directWatchdog = createActivityWatchdog({
          inactivityTimeoutMs: options?.inactivityTimeoutMs,
          hardCeilingMs: options?.hardCeilingMs || effectiveTimeoutMs,
          label: this.name || this.provider || 'agent',
          checkActivity: typeof options?.checkActivity === 'function' ? options.checkActivity : null,
          onProgress: (bytes) => { options?.onActivity?.(bytes); },
          onTimeout: (wdErr) => {
            watchdogTimeoutErr = wdErr;
            killDirectChild();
          },
        });
      } else if (effectiveTimeoutMs) {
        timeoutHandle = setTimeout(killDirectChild, effectiveTimeoutMs);
        timeoutHandle.unref?.();
      }
      const killGraceMs = Number.isFinite(Number(options?.killGraceMs)) && Number(options.killGraceMs) >= 0
        ? Number(options.killGraceMs)
        : REQUEST_KILL_GRACE_MS;
      ownedGraceMs = killGraceMs;
      if (options?.signal) {
        onAbort = () => { cancelOwnedChild(child, { graceMs: killGraceMs }); };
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
        options?.onActivity?.(d.length);
      });
      child.stderr.on('data', (d) => {
        stderr += d;
        directWatchdog?.touch(d.length);
        options?.onActivity?.(d.length);
      });

      child.on('close', (code, signal) => {
        stdout += stdoutDecoder.end();
        if (timeoutHandle) { clearTimeout(timeoutHandle); timeoutHandle = null; }
        directWatchdog?.stop();
        if (child._cancelOwned) { clearTimeout(child._cancelOwned); child._cancelOwned = null; }
        this.activeChildren.delete(child);
        if (options?.signal && onAbort) { try { options.signal.removeEventListener('abort', onAbort); } catch {} }
        if (watchdogTimeoutErr) return reject(watchdogTimeoutErr);
        const durationMs = Date.now() - startTime;

        if (options.signal?.aborted) return reject(options.signal.reason);
        let parsed;
        try {
          parsed = parseResponse({ stdout, stderr }, desc);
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

      child.on('error', (err) => {
        this.activeChildren.delete(child);
        if (options?.signal && onAbort) { try { options.signal.removeEventListener('abort', onAbort); } catch {} }
        const durationMs = Date.now() - startTime;
        this._recordLatency(dispatchId, durationMs, false, campaignId);
        this._logDispatchEvent(dispatchId, false, durationMs, `spawn error: ${err.message}`, campaignId).catch(() => {});
        reject(toProviderError(`spawn error: ${err.message}`, { provider: this.provider, errorType: 'NETWORK_ERROR' }));
      });
    });

    promise.abort = () => {
      if (ownedChild) cancelOwnedChild(ownedChild, { graceMs: ownedGraceMs });
    };

    return promise;
  }

  async _sendSandboxedOnce(cliPath, args, message, useHeredoc, workingDir, env, options, desc = this.descriptor) {
    // The existing sandbox.spawn API doesn't accept stdin/heredoc — for
    // sandboxed dispatch we fall back to non-heredoc spawn. opencode's
    // heredoc-via-sh path also works through the sandbox because the
    // sandbox just sees /bin/sh as the binary. So we re-shape the same way.
    let actualCmd = cliPath;
    let actualArgs = args;
    if (useHeredoc) {
      const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
      const argString = [cliPath, ...args].map(shellQuote).join(' ');
      const sentinel = 'SYN_HDOC_' + Math.random().toString(36).slice(2, 12).toUpperCase();
      const shellCmd = `cat <<'${sentinel}' | ${argString}\n${message}\n${sentinel}\n`;
      actualCmd = '/bin/sh';
      actualArgs = ['-c', shellCmd];
    }

    const backend = backendKeyFor(this);
    // Give ProcessSandbox reaper a +60s grace margin over the inner watchdog
    // so createActivityWatchdog classifies clean AGENT_TIMEOUTs first.
    const sandboxInactivityMs = (!options.isVerbatim && Number.isFinite(Number(options.inactivityTimeoutMs)) && Number(options.inactivityTimeoutMs) > 0)
      ? Number(options.inactivityTimeoutMs) + 60_000
      : null;
    const { child, promise, abort, stdout: stdoutBuffer, touch: sandboxTouch } = this.sandbox.spawn(actualCmd, actualArgs, {
      cwd: workingDir || this.projectDir,
      env,
    }, {
      agent: this.name,
      agentId: options.chatAgentId,
      provider: this.provider,
      backend,
      defaultBackend: backend ? 'local-gpu' : null,
      taskId: options.taskId,
      kind: options.probe ? 'probe' : (options.chatAgentId ? 'chat' : null),
      maxLifetimeMs: options.maxLifetimeMs || (options.isVerbatim ? null : ((options.hardCeilingMs || options.timeoutMs || this._timeout) ? Number(options.hardCeilingMs || options.timeoutMs || this._timeout) + 300_000 : null)),
      inactivityTimeoutMs: sandboxInactivityMs,
      hardCeilingMs: options.isVerbatim ? null : (options.hardCeilingMs || null),
      sandboxLimits: options.sandboxLimits || this._sandboxLimits || null,
    });

    const dispatchId = options.dispatchId || null;
    const campaignId = options.campaignId || null;
    const startTime = Date.now();

    if (!child) {
      const result = promise;
      result.abort = () => {};
      return result;
    }
    this.activeChildren.add(child);
    const chatClose = observeChatOutput(child, desc, options, stdoutBuffer?.maxBytes);
    let sbTimeoutHandle = null;
    let sbWatchdog = null;
    let sbWatchdogErr = null;
    const sbEffectiveTimeoutMs = options?.isVerbatim ? null : (
      (Number.isFinite(Number(options?.timeoutMs)) && Number(options.timeoutMs) > 0)
        ? Number(options.timeoutMs)
        : ((Number.isFinite(Number(this._timeout)) && Number(this._timeout) > 0) ? Number(this._timeout) : null)
    );
    const sbHasWatchdog = !options?.isVerbatim && (
      (Number.isFinite(Number(options?.inactivityTimeoutMs)) && Number(options.inactivityTimeoutMs) > 0) ||
      (Number.isFinite(Number(options?.hardCeilingMs)) && Number(options.hardCeilingMs) > 0)
    );
    if (sbHasWatchdog) {
      sbWatchdog = createActivityWatchdog({
        inactivityTimeoutMs: options?.inactivityTimeoutMs,
        hardCeilingMs: options?.hardCeilingMs || sbEffectiveTimeoutMs,
        label: this.name || this.provider || 'agent',
        checkActivity: typeof options?.checkActivity === 'function' ? options.checkActivity : null,
        onProgress: (bytes) => {
          sandboxTouch?.();
          options?.onActivity?.(bytes);
        },
        onTimeout: (wdErr) => {
          sbWatchdogErr = wdErr;
          try { abort?.(); } catch { /* ignore */ }
        },
      });
    } else if (sbEffectiveTimeoutMs) {
      sbTimeoutHandle = setTimeout(() => {
        try { abort?.(); } catch { /* ignore */ }
      }, sbEffectiveTimeoutMs);
      sbTimeoutHandle.unref?.();
    }
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        sandboxTouch?.();
        sbWatchdog?.touch(chunk.length);
        options?.onActivity?.(chunk.length);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        sandboxTouch?.();
        sbWatchdog?.touch(chunk.length);
        options?.onActivity?.(chunk.length);
      });
    }
    let onAbort = null;
    if (options?.signal) {
      onAbort = () => {
        try { abort?.(); } catch { /* ignore */ }
      };
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const resultPromise = promise.then(async ({ code, signal = null, stdout, stderr }) => {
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
      let parsed;
      try {
        parsed = parseResponse({ stdout: outStr, stderr: errStr }, desc);
      } catch (e) {
        this._recordLatency(dispatchId, durationMs, false, campaignId);
        this._logDispatchEvent(dispatchId, false, durationMs, `parse error: ${e.message}`, campaignId).catch(() => {});
        throw toProviderError(`parse error: ${e.message}`, { provider: this.provider });
      }

      const lenient = !options.chatOnly && desc.exitCodeBehavior === 'lenient-if-parsed';
      if (code !== 0 && (!lenient || (!parsed.text && !parsed.error))) {
        const detail = parsed.error || errStr.trim();
        const errorMessage = detail ? `exit ${code}: ${detail}` : `exit ${code}`;
        this._recordLatency(dispatchId, durationMs, false, campaignId);
        this._logDispatchEvent(dispatchId, false, durationMs, errorMessage, campaignId).catch(() => {});
        throw toProviderError(errorMessage, { provider: this.provider, exitCode: code, signal: signal ?? null });
      }
      if (parsed.error && (!parsed.text || options.chatOnly)) {
        this._recordLatency(dispatchId, durationMs, false, campaignId);
        this._logDispatchEvent(dispatchId, false, durationMs, parsed.error, campaignId).catch(() => {});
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
    for (const child of snapshot) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already dead */ }
    }
    await new Promise((r) => setTimeout(r, STOP_GRACE_MS));
    let forced = 0;
    for (const child of snapshot) {
      try {
        process.kill(-child.pid, 0);
        process.kill(-child.pid, 'SIGKILL');
        forced++;
      } catch { /* dead */ }
      this.activeChildren.delete(child);
    }
    return { agent: this.name, reason, cleaned: snapshot.length - forced, forced };
  }
}
