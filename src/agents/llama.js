import { spawn } from 'child_process';
import { backendKeyFor } from '../provider-capabilities.js';
import {
  ATTEMPT_ID_ENV,
  buildOmpDaemonEnv,
  extractWorktreeAttemptId,
  prepareContainedSpawn,
  reapEscapedDescendants,
} from '../containment.js';
import globalConfig from '../config.js';
import { guardedFetch } from '../guarded-fetch.js';
import { ResponseObject, estimateTokensFromText } from './token-parsing.js';
import { toProviderError } from '../utils/provider-error.js';
import { attachProcessAbort } from './process-abort.js';

const STOP_GRACE_MS = globalConfig.agents.stopGraceMs;

function _safeGroupKill(child, sig) {
  const pid = child?.pid;
  if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid) {
    try { process.kill(-pid, sig); return true; } catch { /* already dead */ }
  }
  return false;
}

function _isGroupAlive(child) {
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return false;
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

export class LlamaAgent {
  constructor(config = {}) {
    const normalizedProvider = typeof config.provider === 'string' && config.provider.trim()
      ? config.provider.trim().toLowerCase()
      : 'llama';
    this.provider = normalizedProvider;
    const defaults = globalConfig.agents.defaults[this.provider] || globalConfig.agents.defaults.ollama;
    this.name = config.name || 'Ollama';
    this.color = config.color || defaults.color;
    this.model = config.model || defaults.model;
    this.persona = config.persona || null;
    this.projectDir = config.projectDir || process.cwd();
    this.baseUrl = config.baseUrl || config.endpoint || process.env.OLLAMA_HOST || null;
    this.endpoint = this.baseUrl;
    if (!this.endpoint) throw new Error(`Agent "${this.name}" (${this.provider}) requires an endpoint. Set OLLAMA_HOST in .env or pass endpoint in agent config. (Any OpenAI-compatible server works — llama.cpp, vLLM, LM Studio, the Ollama daemon; OLLAMA_HOST is the legacy name of the variable, not a requirement to run Ollama.)`);
    // opencode provider prefix — corresponds to a named provider in opencode.json
    this.opencodeProvider = config.opencodeProvider || 'ollama-local';
    this.cliPath = config.cliPath || 'opencode';
    this.cliArgs = config.cliArgs || [];
    this.harnessOptions = config.harnessOptions || {};
    this._defaultCliPath = 'opencode';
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
    this._healthy = null; // null = unknown, true/false = cached
    this._healthCheckedAt = 0;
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
    } catch (err) {
      // Never throw from metrics recording
    }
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
    } catch (err) {
      // Never throw from audit logging
    }
  }

  async _checkHealth() {
    const check = async (path) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const res = await guardedFetch(`${this.endpoint}${path}`, { signal: controller.signal });
        return res.ok;
      } finally {
        clearTimeout(timeout);
      }
    };

    try {
      // Try lightweight /health endpoint first (doesn't consume inference slot)
      // Fall back to /api/tags or /v1/models for compatibility
      this._healthy = await check('/health') || await check('/api/tags') || await check('/v1/models');
      this._healthCheckedAt = Date.now();
      return this._healthy;
    } catch (e) {
      this._healthy = false;
      this._healthCheckedAt = Date.now();
      return false;
    }
  }

  async send(message, workingDir = null, options = {}) {
    const dispatchId = options.dispatchId || null;
    const campaignId = options.campaignId || null;
    const startTime = Date.now();

    // Health check: on first call, after failure, or if cache expired (60s TTL)
    const HEALTH_TTL_MS = 60000;
    if (this._healthy !== true || (Date.now() - this._healthCheckedAt > HEALTH_TTL_MS)) {
      const ok = await this._checkHealth();
      if (!ok) {
        const durationMs = Date.now() - startTime;
        this._logDispatchEvent(dispatchId, false, durationMs, 'llama.cpp unavailable (health check failed)', campaignId).catch(() => {});
        throw toProviderError('llama.cpp unavailable (health check failed)', {
          provider: this.provider,
          errorType: 'SERVICE_UNAVAILABLE',
        });
      }
    }

    // Use opencode run with the ollama-local provider for full tool use.
    // Unlike Claude/Gemini/Codex CLIs, opencode does not expose a per-run
    // sandbox/approval "yolo" flag here, so Synapse's ProcessSandbox remains the
    // authoritative sandbox layer for local llama agents.
    options.signal?.throwIfAborted();
    const modelId = `${this.opencodeProvider}/${this.model}`;
    const args = ['run', '--auto', '-m', modelId];
    const cArgs = this.cliArgs || this._defaultCliArgs;
    args.push(...cArgs);
    const cliPath = this.cliPath || this._defaultCliPath;

    // Use sandbox if available, otherwise direct spawn
    if (this.sandbox) {
      return this._sendSandboxed(cliPath, args, workingDir, options, dispatchId, campaignId, startTime, message);
    }
    return this._sendDirect(cliPath, args, workingDir, options, message, dispatchId, campaignId, startTime);
  }

  _sendDirect(cliPath, args, workingDir, options = {}, message = '', dispatchId = options.dispatchId || null, campaignId = options.campaignId || null, startTime = Date.now()) {
    const attemptId = options?.attemptId ? String(options.attemptId).trim() : null;
    const execCwd = workingDir || this.projectDir || null;
    const worktreePath = options?.worktreePath
      || (execCwd && extractWorktreeAttemptId(execCwd) ? execCwd : null);
    const graceMs = this._stopGraceMs;
    const directEnv = {
      ...process.env,
      ...buildOmpDaemonEnv(),
      ...(attemptId ? { [ATTEMPT_ID_ENV]: attemptId } : {}),
    };

    let ownedChild = null;
    let ownedContainment = null;
    const promise = new Promise((resolve, reject) => {
      const containment = this._prepareContainedSpawn(cliPath, args, {
        env: directEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        attemptId,
        worktreePath,
        graceMs,
      });
      ownedContainment = containment;

      const child = this._spawnImpl(containment.cmd, containment.args, {
        cwd: execCwd,
        env: containment.env,
        stdio: containment.stdio,
        detached: true,
      });
      containment.attachChild?.(child);
      ownedChild = child;
      this._childMeta.set(child, { containment, attemptId, worktreePath });
      if (child.stdin && typeof child.stdin.write === 'function') {
        child.stdin.write(message);
        child.stdin.end?.();
      }
      this.activeChildren.add(child);

      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', d => stdout += d);
      child.stderr?.on('data', d => stderr += d);

      const runTeardownBounded = async (reason) => {
        if (!containment || typeof containment.teardown !== 'function') return;
        const waitTimeoutMs = Math.min(Math.max(graceMs + 500, 1000), 5000);
        await new Promise((done) => {
          const timer = setTimeout(done, waitTimeoutMs);
          timer.unref?.();
          Promise.resolve(containment.teardown({ reason, waitTimeoutMs }))
            .catch(() => {})
            .finally(() => { clearTimeout(timer); done(); });
        });
      };

      child.on('close', async (code) => {
        await runTeardownBounded('exit');
        this.activeChildren.delete(child);
        const durationMs = Date.now() - startTime;
        // Fallback cleanup for orphaned MCP children when not in cgroup/subreaper
        if (containment.tier === 'proc-reaper' && _isGroupAlive(child)) {
          _safeGroupKill(child, 'SIGTERM');
        }
        // opencode run outputs the agent's final text to stdout
        // Strip ANSI escape codes and tool-use log lines (prefixed with |)
        const cleaned = this._cleanOutput(stdout);
        if (code !== 0 && !cleaned) {
          const detail = stderr.trim() ? `\nstderr: ${stderr.trim().slice(0, 500)}` : '';
          const errorMessage = `llama.cpp/opencode error: exit ${code}${detail}`;
          this._recordLatency(dispatchId, durationMs, false, campaignId);
          this._logDispatchEvent(dispatchId, false, durationMs, errorMessage, campaignId).catch(() => {});
          return reject(toProviderError(errorMessage, { provider: this.provider }));
        }

        const outputTokens = estimateTokensFromText(cleaned);
        this._recordLatency(dispatchId, durationMs, true, campaignId);
        this._logDispatchEvent(dispatchId, true, durationMs, null, campaignId).catch(() => {});
        resolve(new ResponseObject({
          text: cleaned,
          inputTokens: 0,
          outputTokens,
          model: this.model,
          provider: 'local',
          confidence: 'estimated',
        }));
      });

      child.on('error', async (err) => {
        await runTeardownBounded('spawn_error');
        this.activeChildren.delete(child);
        const durationMs = Date.now() - startTime;
        this._recordLatency(dispatchId, durationMs, false, campaignId);
        this._logDispatchEvent(dispatchId, false, durationMs, `llama.cpp/opencode spawn error: ${err.message}`, campaignId).catch(() => {});
        reject(toProviderError(`llama.cpp/opencode spawn error: ${err.message}`, {
          provider: this.provider,
          errorType: 'NETWORK_ERROR',
        }));
      });
    });

    promise.abort = () => {
      const child = ownedChild;
      if (!child) return;
      if (ownedContainment && typeof ownedContainment.teardown === 'function') {
        const teardownPromise = Promise.resolve(
          ownedContainment.teardown({ reason: 'abort', waitTimeoutMs: Math.max(graceMs + 500, 1000) }),
        ).catch(() => {});
        if (ownedContainment.tier === 'subreaper') {
          _safeGroupKill(child, 'SIGTERM');
          const timer = setTimeout(() => {
            if (_isGroupAlive(child)) _safeGroupKill(child, 'SIGKILL');
          }, Math.max(graceMs + 250, 500));
          timer.unref?.();
          teardownPromise.finally(() => clearTimeout(timer));
          return;
        }
        if (ownedContainment.tier === 'cgroup-v2') {
          const timer = setTimeout(() => {
            if (_isGroupAlive(child)) {
              _safeGroupKill(child, 'SIGTERM');
              const hardTimer = setTimeout(() => {
                if (_isGroupAlive(child)) _safeGroupKill(child, 'SIGKILL');
              }, graceMs);
              hardTimer.unref?.();
            }
          }, graceMs);
          timer.unref?.();
          teardownPromise.finally(() => clearTimeout(timer));
          return;
        }
      }
      if (_safeGroupKill(child, 'SIGTERM')) {
        const timer = setTimeout(() => {
          if (_isGroupAlive(child)) _safeGroupKill(child, 'SIGKILL');
        }, graceMs);
        timer.unref?.();
      }
    };

    return attachProcessAbort(promise, options.signal, promise.abort);
  }

  async _sendSandboxed(cmd, args, workingDir, options = {}, dispatchId = null, campaignId = null, startTime = Date.now(), stdinMessage = null) {
    const execCwd = workingDir || this.projectDir || null;
    const worktreePath = options?.worktreePath
      || (execCwd && extractWorktreeAttemptId(execCwd) ? execCwd : null);
    const attemptId = options?.attemptId ? String(options.attemptId).trim() : null;
    const { child, promise, abort } = this.sandbox.spawn(cmd, args, {
      cwd: execCwd, env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }, {
      agent: this.name,
      agentId: options.chatAgentId,
      provider: this.provider,
      backend: backendKeyFor({ provider: this.provider, model: this.model, backend: this.backend }),
      taskId: options.taskId,
      attemptId,
      worktreePath,
      maxLifetimeMs: options.maxLifetimeMs ?? options.timeoutMs,
    });

    if (child && child.stdin && stdinMessage) {
      child.stdin.write(stdinMessage);
      child.stdin.end();
    }

    if (!child) {
      const result = promise;
      result.abort = () => {};
      return result;
    }
    this.activeChildren.add(child);

    const resultPromise = promise.then(({ code, stdout, stderr }) => {
      this.activeChildren.delete(child);
      const durationMs = Date.now() - startTime;
      const cleaned = this._cleanOutput(stdout.toString());
      if (code !== 0 && !cleaned) {
        const detail = stderr.toString().trim();
        const errorMessage = `llama.cpp/opencode error: exit ${code}${detail ? `\nstderr: ${detail.slice(0, 500)}` : ''}`;
        this._recordLatency(dispatchId, durationMs, false, campaignId);
        this._logDispatchEvent(dispatchId, false, durationMs, errorMessage, campaignId).catch(() => {});
        throw toProviderError(errorMessage, { provider: this.provider });
      }
      const outputTokens = estimateTokensFromText(cleaned);
      this._recordLatency(dispatchId, durationMs, true, campaignId);
      this._logDispatchEvent(dispatchId, true, durationMs, null, campaignId).catch(() => {});
      return new ResponseObject({
        text: cleaned,
        inputTokens: 0,
        outputTokens,
        model: this.model,
        provider: 'local',
        confidence: 'estimated',
      });
    }).catch(err => {
      this.activeChildren.delete(child);
      const durationMs = Date.now() - startTime;
      this._recordLatency(dispatchId, durationMs, false, campaignId);
      this._logDispatchEvent(dispatchId, false, durationMs, err.message, campaignId).catch(() => {});
      throw err;
    });

    return attachProcessAbort(resultPromise, options.signal, abort);
  }

  async stop(reason = 'unknown') {
    const snapshot = [...this.activeChildren];
    if (snapshot.length === 0) return { agent: this.name, reason, cleaned: 0, forced: 0 };
    const count = snapshot.length;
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
          _safeGroupKill(child, 'SIGTERM');
          await teardownPromise;
          if (_isGroupAlive(child)) {
            _safeGroupKill(child, 'SIGKILL');
            forced = true;
          }
        } else if (containment.tier === 'cgroup-v2') {
          await teardownPromise;
          if (_isGroupAlive(child)) {
            _safeGroupKill(child, 'SIGTERM');
            if (graceMs > 0) await new Promise((r) => setTimeout(r, graceMs));
            if (_isGroupAlive(child)) {
              _safeGroupKill(child, 'SIGKILL');
              forced = true;
            }
          }
        } else {
          _safeGroupKill(child, 'SIGTERM');
          if (graceMs > 0) await new Promise((r) => setTimeout(r, graceMs));
          if (_isGroupAlive(child)) {
            _safeGroupKill(child, 'SIGKILL');
            forced = true;
          }
          await teardownPromise;
        }
      } else {
        _safeGroupKill(child, 'SIGTERM');
        if (graceMs > 0) await new Promise((r) => setTimeout(r, graceMs));
        if (_isGroupAlive(child)) {
          _safeGroupKill(child, 'SIGKILL');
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
    this._healthy = null;
    return { agent: this.name, reason, cleaned: count, forced };
  }

  _cleanOutput(raw) {
    // Strip ANSI escape codes
    const stripped = raw.replace(/\x1b\[[0-9;]*m/g, '');
    // opencode run outputs tool-use log lines prefixed with "| " — filter those
    const lines = stripped.split('\n');
    const content = lines.filter(line => {
      const trimmed = line.trim();
      // Skip tool-use indicator lines (e.g., "| Read     package.json")
      if (trimmed.startsWith('|')) return false;
      // Skip empty lines at start/end (we'll trim later)
      return true;
    });
    return content.join('\n').trim();
  }
}
