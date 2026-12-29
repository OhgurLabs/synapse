// Centralized configuration — single source of truth for all tunable values.
//
// Precedence (highest wins): CLI > ENV > config.js defaults
// Agent-specific overrides live in .synapse/agents.json (loaded by orchestrator).
//
// ENV override convention: SYNAPSE_{CATEGORY}_{KEY} in SCREAMING_SNAKE_CASE
// Example: SYNAPSE_SERVER_PORT=9090, SYNAPSE_ORCHESTRATOR_MAX_TOTAL_TURNS=30
//
// All ENV overrides (114):
//   Server:      SYNAPSE_SERVER_PORT, SYNAPSE_PREVIEW_PORT, SYNAPSE_BIND_HOST, SYNAPSE_PROJECT_DIR, SYNAPSE_KEEP_ALIVE_TIMEOUT_MS,
//                SYNAPSE_HEADERS_TIMEOUT_MS, SYNAPSE_REQUEST_TIMEOUT_MS, SYNAPSE_SOCKET_TIMEOUT_MS
//   Orchestrator: SYNAPSE_MAX_TOTAL_TURNS, SYNAPSE_BASE_TURN_BUDGET, SYNAPSE_REPETITION_THRESHOLD,
//                 SYNAPSE_INFO_GAIN_THRESHOLD, SYNAPSE_REPETITION_PATIENCE, SYNAPSE_WRAP_UP_BUDGET,
//                 SYNAPSE_MAX_CONSECUTIVE, SYNAPSE_EXECUTION_MAX_TURNS, SYNAPSE_EXECUTION_TIMEOUT_MULTIPLIER,
//                 SYNAPSE_RATE_LIMIT_COOLDOWN_MS, SYNAPSE_TIMEOUT_COOLDOWN_MS, SYNAPSE_VOTE_TIMEOUT_MS,
//                 SYNAPSE_DEFAULT_MESSAGE_LIMIT, SYNAPSE_API_DEFAULT_LIMIT
//   Agents:      SYNAPSE_AGENT_STOP_GRACE_MS, SYNAPSE_AGENT_DEFAULT_MAX_TURNS,
//                 SYNAPSE_TIMEOUT_CLAUDE_MS, SYNAPSE_TIMEOUT_CODEX_MS, SYNAPSE_TIMEOUT_GEMINI_MS, SYNAPSE_TIMEOUT_OLLAMA_MS,
//                 SYNAPSE_CB_FAILURE_THRESHOLD, SYNAPSE_CB_COOLDOWN_MS, SYNAPSE_CB_MAX_FAILURE_AGE_MS,
//                 SYNAPSE_CB_FAILURE_THRESHOLD_CLAUDE, SYNAPSE_CB_FAILURE_THRESHOLD_CODEX, SYNAPSE_CB_FAILURE_THRESHOLD_GEMINI, SYNAPSE_CB_FAILURE_THRESHOLD_OLLAMA,
//                 SYNAPSE_CB_COOLDOWN_MS_CLAUDE, SYNAPSE_CB_COOLDOWN_MS_CODEX, SYNAPSE_CB_COOLDOWN_MS_GEMINI, SYNAPSE_CB_COOLDOWN_MS_OLLAMA,
//                 SYNAPSE_CB_MAX_FAILURE_AGE_MS_CLAUDE, SYNAPSE_CB_MAX_FAILURE_AGE_MS_CODEX, SYNAPSE_CB_MAX_FAILURE_AGE_MS_GEMINI, SYNAPSE_CB_MAX_FAILURE_AGE_MS_OLLAMA,
//                 SYNAPSE_CB_AGENT_THRESHOLDS
//   Compaction:  SYNAPSE_COMPACTION_THRESHOLD, SYNAPSE_COMPACTION_RECENT_KEEP, SYNAPSE_COMPACTION_SUMMARY_MAX
//   Threading:   SYNAPSE_JACCARD_THRESHOLD, SYNAPSE_MIN_TOKEN_LENGTH, SYNAPSE_THREAD_LABEL_MAX,
//                 SYNAPSE_THREAD_LABEL_OVERFLOW, SYNAPSE_DYNAMIC_KEYWORDS_CAP
//   Tasks:       SYNAPSE_TASK_HEARTBEAT_MS, SYNAPSE_HEARTBEAT_STALL_MS, SYNAPSE_TASK_MAX_REQUEUES, SYNAPSE_TASK_PLANNING_MAX_TURNS,
//                 SYNAPSE_TASK_PLANNING_TIMEOUT_MS, SYNAPSE_TASK_PLANNING_THINKING, SYNAPSE_TASK_EXEC_MAX_TURNS,
//                 SYNAPSE_TASK_TIMEOUT_CLAUDE_MS, SYNAPSE_TASK_TIMEOUT_CODEX_MS,
//                 SYNAPSE_TASK_TIMEOUT_GEMINI_MS, SYNAPSE_TASK_TIMEOUT_LOCAL_MS,
//                 SYNAPSE_TASK_STUCK_TIMEOUT_LOCAL_MS (legacy *_OLLAMA_MS keys remain accepted),
//                 SYNAPSE_AUDIT_INTERVAL, SYNAPSE_AUDIT_ON_FAILURE,
//                 SYNAPSE_TASK_MAX_CONCURRENT, SYNAPSE_TASK_STUCK_TIMEOUT_MS
//   Router:      SYNAPSE_DIRECTED_ROUTING, SYNAPSE_LOCAL_FIRST, SYNAPSE_CLOUD_BUDGET_MAX_DAY,
//                 SYNAPSE_CLOUD_BUDGET_WINDOW_MS, SYNAPSE_ROUTER_SOLO_BUDGET, SYNAPSE_ROUTER_PAIR_BUDGET,
//                 SYNAPSE_ROUTER_COUNCIL_BUDGET, SYNAPSE_ROUTER_COUNCIL_ROUNDS,
//                 SYNAPSE_ROUTER_CONFIDENCE, SYNAPSE_ROUTER_LOAD_WINDOW_MS, SYNAPSE_ROUTER_AUDIT_INTERVAL,
//                 SYNAPSE_ROUTER_DECAY_HALF_LIFE_MS, SYNAPSE_ROUTER_ALERT_WINDOW_SIZE,
//                 SYNAPSE_ROUTER_FLOOR_WEIGHT, SYNAPSE_ROUTER_SENSITIVITY_THRESHOLD, SYNAPSE_ROUTER_COST_WEIGHT
//   Daemon:      SYNAPSE_DAEMON_SLEEP_MS, SYNAPSE_DAEMON_MAX_DAILY_COST,
//                 SYNAPSE_DAEMON_MAX_PER_CYCLE_COST, SYNAPSE_DAEMON_REPLAN_INTERVAL
//   Campaigns:   SYNAPSE_STRATEGIST_INTERVAL_MS, SYNAPSE_CAMPAIGN_DECOMPOSE_MAX_TURNS,
//                 SYNAPSE_CAMPAIGN_DECOMPOSE_TIMEOUT_MS, SYNAPSE_CAMPAIGN_MAX_MILESTONES,
//                 SYNAPSE_CAMPAIGN_MAX_TASKS_PER_MS, SYNAPSE_CAMPAIGN_AUTO_RETRY, SYNAPSE_CAMPAIGN_MAX_RETRIES,
//                 SYNAPSE_CAMPAIGN_APPROVAL_TIMEOUT_MS, SYNAPSE_MAX_PARALLEL_MILESTONES,
//                 SYNAPSE_CAMPAIGN_MAX_TURNS_ESCALATION
//   ApprovalTimeoutWatcher: SYNAPSE_APPROVAL_TIMEOUT_SCAN_INTERVAL_MS
//   Review:      SYNAPSE_REVIEW_MAX_FIX_CYCLES, SYNAPSE_REVIEW_AND_REVISE_ENABLED,
//                SYNAPSE_REVIEW_AND_REVISE_MAX_ITERATIONS, SYNAPSE_REVIEW_AND_REVISE_TRIGGER_TYPES
//   Tracing:     SYNAPSE_TRACING_ENABLED, SYNAPSE_TRACING_ENDPOINT, SYNAPSE_TRACING_SAMPLING_RATE
//   AlertMonitor: SYNAPSE_ALERT_MONITOR_INTERVAL_MS, SYNAPSE_ALERT_MONITOR_RETENTION_MS
//   AnomalyDetector: SYNAPSE_ANOMALY_RETENTION_MS
//   AnomalyAlerts: SYNAPSE_ANOMALY_ALERTS_MAX_SIZE_BYTES, SYNAPSE_ANOMALY_ALERTS_ARCHIVE_DIR, SYNAPSE_ANOMALY_ALERTS_ROTATION_INTERVAL_MS
//   AnalyticsPipeline: SYNAPSE_ANALYTICS_PIPELINE_ENABLED, SYNAPSE_ANALYTICS_PIPELINE_INTERVAL_MS, SYNAPSE_ANALYTICS_PIPELINE_WINDOW_MS
//   DegradationDetector: SYNAPSE_DEGRADATION_DETECTOR_ENABLED, SYNAPSE_DEGRADATION_MIN_CONSECUTIVE, SYNAPSE_DEGRADATION_WEIGHT_SCALE
//   Timeline:    SYNAPSE_TIMELINE_RETENTION_MS, SYNAPSE_TIMELINE_MAX_SIZE, SYNAPSE_TIMELINE_DB_PATH
//   Syslog:      SYNAPSE_SYSLOG_ENABLED, SYNAPSE_SYSLOG_HOST, SYNAPSE_SYSLOG_PORT, SYNAPSE_SYSLOG_PROTOCOL,
//                 SYNAPSE_SYSLOG_FACILITY, SYNAPSE_SYSLOG_APP_NAME, SYNAPSE_SYSLOG_HOSTNAME, SYNAPSE_SYSLOG_DROP_ON_FAILURE,
//                 SYNAPSE_SYSLOG_TLS_REJECT_UNAUTHORIZED, SYNAPSE_SYSLOG_TLS_CA, SYNAPSE_SYSLOG_TLS_CERT, SYNAPSE_SYSLOG_TLS_KEY
//   Sandbox:     SYNAPSE_SANDBOX, SYNAPSE_SANDBOX_MAX_OUTPUT, SYNAPSE_SANDBOX_MAX_PROCS, SYNAPSE_SANDBOX_ENV_FILTER
//   Auth:        SYNAPSE_AUTH, SYNAPSE_AUTH_TOKEN, SYNAPSE_AUTH_EXPIRY_DAYS, SYNAPSE_AUTH_GRACE_MS, SYNAPSE_PASSWORD
//   Rate Limit:  SYNAPSE_RATE_LIMIT, SYNAPSE_RATE_LIMIT_MAX, SYNAPSE_RATE_LIMIT_WINDOW_MS
//   Permissions:  SYNAPSE_PERMISSIONS_ENFORCE, SYNAPSE_PERMISSIONS_AUDIT
//   Orchestrator (dynamic routing): SYNAPSE_ORCHESTRATOR_DYNAMIC_ROUTING_ENABLED
//   Recovery:    SYNAPSE_RECOVERY_MODE
//   Git:         SYNAPSE_GIT_AUTOCOMMIT, SYNAPSE_GIT_COMMIT_STATE, SYNAPSE_REPO_DIR
//   SLA:         SYNAPSE_SLA_MONITOR_INTERVAL_MS,
//                 SYNAPSE_SLA_LATENCY_P95_THRESHOLD_MS, SYNAPSE_SLA_LATENCY_P95_WINDOW_MIN, SYNAPSE_SLA_LATENCY_P95_ENABLED,
//                 SYNAPSE_SLA_ERROR_RATE_THRESHOLD_PCT, SYNAPSE_SLA_ERROR_RATE_WINDOW_MIN, SYNAPSE_SLA_ERROR_RATE_ENABLED,
//                 SYNAPSE_SLA_HOURLY_COST_THRESHOLD_USD, SYNAPSE_SLA_HOURLY_COST_ENABLED
//   SLA (per-project): Set sla overrides in .synapse/projects/<id>/config.json, e.g.:
//                 { "sla": { "latency_p95": { "thresholdMs": 2000, "enabled": true },
//                            "error_rate":  { "thresholdPct": 10 } } }
//                 Use getSlaConfigForProject(projectSla) to merge with global defaults.
//   Logging:     SYNAPSE_LOG_LEVEL, SYNAPSE_LOG_FILE_ENABLED, SYNAPSE_LOG_FILE_DIR, SYNAPSE_LOG_FILE_NAME,
//                SYNAPSE_LOG_FILE_MAX_SIZE, SYNAPSE_LOG_FILE_MAX_FILES, SYNAPSE_LOG_OUTPUT_TARGETS
//   MCP:         SYNAPSE_MCP_ENABLED, SYNAPSE_MCP_SERVERS (JSON array),
//                 SYNAPSE_MCP_RECONNECT_INITIAL_DELAY_MS, SYNAPSE_MCP_RECONNECT_MAX_DELAY_MS, SYNAPSE_MCP_RECONNECT_MULTIPLIER,
//                 SYNAPSE_MCP_TOOL_TIMEOUT_MS, SYNAPSE_MCP_TOOL_CB_THRESHOLD, SYNAPSE_MCP_TOOL_CB_COOLDOWN_MS,
//                 SYNAPSE_MCP_FALLBACK_ENABLED, SYNAPSE_MCP_FALLBACK_MAX_ATTEMPTS, SYNAPSE_MCP_FALLBACK_TIMEOUT_MS,
//                 SYNAPSE_MCP_FALLBACK_RETRY_ENABLED, SYNAPSE_MCP_FALLBACK_RETRY_MAX, SYNAPSE_MCP_FALLBACK_RETRY_BASE_DELAY_MS,
//                 SYNAPSE_MCP_FALLBACK_RETRY_MAX_DELAY_MS, SYNAPSE_MCP_FALLBACK_RETRY_MULTIPLIER, SYNAPSE_MCP_FALLBACK_RETRY_JITTER_MS,
//                 SYNAPSE_MCP_FALLBACK_STRATEGY, SYNAPSE_MCP_FALLBACK_DIVERSIFY_SERVERS, SYNAPSE_MCP_FALLBACK_SKIP_OPEN_CIRCUITS,
//                 SYNAPSE_MCP_FALLBACK_ON_TIMEOUT, SYNAPSE_MCP_FALLBACK_ON_CONNECTION_ERROR, SYNAPSE_MCP_FALLBACK_ON_TOOL_ERROR, SYNAPSE_MCP_FALLBACK_ON_CIRCUIT_OPEN

import { isAbsolute } from 'path';
import { PROVIDER_DEFAULT_MODELS } from './model-defaults.js';
import { DESCRIPTORS, knownProviderIds } from './harnesses/registry.js';
import { localProviders, LOCAL_PROVIDER_ALIASES } from './provider-inference.js';
import { parseBindHost } from './bind-host.js';

export const DEFAULT_WORKTREES_DIR = '.synapse-worktrees';

/** Operator restart: how long to wait for active work when no time is given. */
export const DEFAULT_RESTART_DRAIN_TIMEOUT_MS = 1_800_000;
/** Longest wait an operator restart accepts. Fixed; larger requests get a 400. */
export const MAX_RESTART_DRAIN_TIMEOUT_MS = 14_400_000;

export function normalizeWorktreesDirName(value, fallback = DEFAULT_WORKTREES_DIR) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    throw new Error(`[config] worktrees.dirName / SYNAPSE_WORKTREES_DIR must be a string (got ${typeof value})`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('[config] worktrees.dirName / SYNAPSE_WORKTREES_DIR must not be empty or whitespace-only');
  }
  if (trimmed.includes('\0')) {
    throw new Error('[config] worktrees.dirName / SYNAPSE_WORKTREES_DIR must not contain null bytes');
  }
  if (isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`[config] worktrees.dirName / SYNAPSE_WORKTREES_DIR must be a relative path (got ${JSON.stringify(value)})`);
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  const segments = normalized.split('/');
  if (!normalized || segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new Error(`[config] worktrees.dirName / SYNAPSE_WORKTREES_DIR contains invalid path segment (got ${JSON.stringify(value)})`);
  }
  return normalized;
}

function envInt(key, fallback, min, max) {
  const v = process.env[key];
  // Empty/whitespace means unset (a bare `KEY=` line in .env). Number('') is
  // 0, which would silently min-clamp — SYNAPSE_SERVER_PORT= became port 1.
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n)) {
    console.warn(`[config] ${key}=${JSON.stringify(v)} is not an integer; using ${fallback}`);
    return fallback;
  }
  if (min !== undefined && n < min) return min;
  if (max !== undefined && n > max) return max;
  return n;
}

function envFloat(key, fallback, min, max) {
  const v = process.env[key];
  // Empty/whitespace means unset — same Number('')===0 trap as envInt.
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) {
    console.warn(`[config] ${key}=${JSON.stringify(v)} is not a number; using ${fallback}`);
    return fallback;
  }
  if (min !== undefined && n < min) return min;
  if (max !== undefined && n > max) return max;
  return n;
}

function envStr(key, fallback) {
  return process.env[key] || fallback;
}

// Unset or blank keeps Node's historical listen(port) default. A non-empty
// value must be a hostname or IP; invalid values throw so a typo cannot
// silently widen the bind.
function envBindHost(key) {
  try {
    return parseBindHost(process.env[key]);
  } catch (err) {
    throw new Error(`[config] ${err.message}`);
  }
}

function envBool(key, fallback) {
  const v = process.env[key];
  if (v === undefined) return fallback;
  if (v === 'true') return true;
  if (v === 'false') return false;
  console.warn(`[config] ${key}=${JSON.stringify(v)} must be "true" or "false"; using ${fallback}`);
  return fallback;
}

// Helper for per-provider circuit breaker overrides: only return a value if ENV var is set
function envIntOverride(key, min, max) {
  const v = process.env[key];
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n)) {
    console.warn(`[config] ${key}=${JSON.stringify(v)} is not an integer; ignoring override`);
    return undefined;
  }
  if (min !== undefined && n < min) return min;
  if (max !== undefined && n > max) return max;
  return n;
}

// Track pace keys explicitly configured via non-empty integer env vars so
// getPaceGateStatus() can distinguish active env overrides from defaults.
const explicitPaceEnvKeys = new Set();
function paceEnvInt(paceKey, envKey, fallback, min, max) {
  const v = process.env[envKey];
  if (v !== undefined && v.trim() !== '' && Number.isInteger(Number(v))) {
    explicitPaceEnvKeys.add(paceKey);
  }
  return envInt(envKey, fallback, min, max);
}


// de-ollama Phase 3 (#103): the circuit-breaker override machinery derives
// its provider set from the harness registry (identity.providers union) so a
// new descriptor's CB env vars are scanned and validated without editing
// this file. The legacy five remain a hard FLOOR: if the registry ever
// changes shape, boot behavior can only broaden, never lose a provider.
// Local-inference provider aliases come from src/provider-inference.js
// (single source of truth shared with LEGACY_STATIC and parity guards).
//
// DELIBERATELY NOT ALIASED: `pace.maxPerProvider` and `pace.maxPerModel`.
// Local providers are exempt from pacing by a different mechanism
// (`pace.localProviders`), and `/api/settings/pace` ENUMERATES that table into
// operator-facing defaults - aliases there would be phantom entries.
// Operator overrides follow the inference backend, including local models
// behind generic harnesses. Preserve old provider defaults when unset.
const localExecutionTimeoutMs = envInt('SYNAPSE_TASK_TIMEOUT_LOCAL_MS', null, 1000, 86400000);
const localStuckTimeoutMs = envInt('SYNAPSE_TASK_STUCK_TIMEOUT_LOCAL_MS', null, 1000, 86400000);

/**
 * Copy a local-provider entry onto its aliases so a provider-keyed lookup
 * cannot silently miss. Applied BEFORE Object.freeze at each definition.
 */
function withLocalAliases(table, sourceKey = 'ollama') {
  if (!table || !(sourceKey in table)) return table;
  const out = { ...table };
  for (const alias of LOCAL_PROVIDER_ALIASES) {
    if (!(alias in out)) out[alias] = table[sourceKey];
  }
  return out;
}

const CB_PROVIDER_FLOOR = ['claude', 'codex', 'gemini', 'glm', 'ollama', ...LOCAL_PROVIDER_ALIASES];
export function cbProviderIds() {
  try {
    return [...new Set([...CB_PROVIDER_FLOOR, ...knownProviderIds()])];
  } catch {
    return CB_PROVIDER_FLOOR; // registry failure must never break boot
  }
}

// Build per-provider circuit breaker overrides from ENV vars
// ENV format: SYNAPSE_CB_FAILURE_THRESHOLD_CLAUDE, SYNAPSE_CB_COOLDOWN_MS_CODEX, etc.
function buildCircuitBreakerOverrides() {
  const providers = cbProviderIds();
  const overrides = {};

  for (const provider of providers) {
    // Normalize hyphenated/non-alphanumeric provider ids (e.g. llama-cpp -> LLAMA_CPP)
    // so env override names are valid POSIX identifiers (CORE-07).
    const providerUpper = provider.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase();
    const failureThreshold = envIntOverride(`SYNAPSE_CB_FAILURE_THRESHOLD_${providerUpper}`, 1, 100);
    const cooldownMs = envIntOverride(`SYNAPSE_CB_COOLDOWN_MS_${providerUpper}`, 1000, 600000);
    const maxFailureAgeMs = envIntOverride(`SYNAPSE_CB_MAX_FAILURE_AGE_MS_${providerUpper}`, 60000, 86400000);

    // Only add override if at least one ENV var is set for this provider
    if (failureThreshold !== undefined || cooldownMs !== undefined || maxFailureAgeMs !== undefined) {
      const override = {};
      if (failureThreshold !== undefined) override.failureThreshold = failureThreshold;
      if (cooldownMs !== undefined) override.cooldownMs = cooldownMs;
      if (maxFailureAgeMs !== undefined) override.maxFailureAgeMs = maxFailureAgeMs;
      overrides[provider] = Object.freeze(override);
    }
  }

  return Object.freeze(overrides);
}

// Build per-agent circuit breaker thresholds from SYNAPSE_CB_AGENT_THRESHOLDS env var
// ENV format: JSON string mapping agentId → {failureThreshold, cooldownMs, maxFailureAgeMs}
// Example: SYNAPSE_CB_AGENT_THRESHOLDS='{"agent-1": {"failureThreshold": 5}, "agent-2": {"cooldownMs": 120000}}'
function buildAgentThresholds() {
  const raw = process.env.SYNAPSE_CB_AGENT_THRESHOLDS;
  if (!raw) return Object.freeze({});

  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      console.warn('[config] SYNAPSE_CB_AGENT_THRESHOLDS must be a JSON object');
      return Object.freeze({});
    }

    const validated = {};
    const bounds = {
      failureThreshold: { min: 1, max: 100 },
      cooldownMs: { min: 1000, max: 600000 },
      maxFailureAgeMs: { min: 60000, max: 86400000 },
    };

    for (const [agentId, thresholds] of Object.entries(parsed)) {
      if (typeof agentId !== 'string' || agentId.trim() === '') {
        console.warn(`[config] Skipping agent with invalid id: "${agentId}"`);
        continue;
      }

      if (typeof thresholds !== 'object' || thresholds === null) {
        console.warn(`[config] Skipping agent "${agentId}" - thresholds must be an object`);
        continue;
      }

      const validatedThresholds = {};
      let hasValidOverride = false;

      for (const [key, value] of Object.entries(thresholds)) {
        if (!bounds[key]) {
          console.warn(`[config] Unknown threshold key "${key}" for agent "${agentId}"`);
          continue;
        }

        if (typeof value !== 'number' || !Number.isFinite(value)) {
          console.warn(`[config] Invalid numeric value for ${key} on agent "${agentId}"`);
          continue;
        }

        // Clamp to bounds
        const clamped = Math.max(bounds[key].min, Math.min(bounds[key].max, value));
        if (clamped !== value) {
          console.error(`[config] Clamped ${key} from ${value} to ${clamped} for agent "${agentId}"`);
        }
        validatedThresholds[key] = clamped;
        hasValidOverride = true;
      }

      if (hasValidOverride) {
        validated[agentId] = Object.freeze(validatedThresholds);
      }
    }

    const result = Object.freeze(validated);
    if (Object.keys(result).length > 0) {
      console.error('[config] Per-agent circuit breaker thresholds configured:');
      for (const [agentId, thresholds] of Object.entries(result)) {
        console.error(`  - ${agentId}: ${JSON.stringify(thresholds)}`);
      }
    } else {
      console.error('[config] No valid per-agent circuit breaker thresholds configured (SYNAPSE_CB_AGENT_THRESHOLDS was empty or invalid)');
    }

    return result;
  } catch (err) {
    console.warn(`[config] Failed to parse SYNAPSE_CB_AGENT_THRESHOLDS JSON: ${err.message}`);
    return Object.freeze({});
  }
}

// Validate circuit breaker overrides at startup
// Ensures override keys match known providers and values are within acceptable bounds
function validateCircuitBreakerOverrides(overrides) {
  // Registry-derived since #103 Phase 3 (the old hardcoded copy existed to
  // avoid a cycle with agents.js — the HARNESS registry is builtins-only, so
  // no cycle). Floor guarantees the legacy five survive any registry change.
  const knownProviders = cbProviderIds();
  const bounds = {
    failureThreshold: { min: 1, max: 100 },
    cooldownMs: { min: 1000, max: 600000 },
    maxFailureAgeMs: { min: 60000, max: 86400000 },
  };

  const warnings = [];
  const validated = [];

  // Check for unknown provider keys
  for (const provider of Object.keys(overrides)) {
    if (!knownProviders.includes(provider)) {
      warnings.push(`Unknown provider "${provider}" in circuit breaker overrides (known: ${knownProviders.join(', ')})`);
      continue;
    }

    const override = overrides[provider];
    const details = [];

    // Validate each override value
    for (const [key, value] of Object.entries(override)) {
      const bound = bounds[key];
      if (!bound) {
        warnings.push(`Unknown override key "${key}" for provider "${provider}"`);
        continue;
      }

      // Values should already be clamped by envIntOverride, but verify
      if (value < bound.min || value > bound.max) {
        warnings.push(`Override ${key}=${value} for provider "${provider}" outside bounds [${bound.min}, ${bound.max}]`);
      }

      details.push(`${key}=${value}`);
    }

    if (details.length > 0) {
      validated.push(`${provider}: ${details.join(', ')}`);
    }
  }

  // Log warnings
  if (warnings.length > 0) {
    console.warn('[config] Circuit breaker override validation warnings:');
    for (const warning of warnings) {
      console.warn(`  - ${warning}`);
    }
  }

  // Log validated config
  if (validated.length > 0) {
    console.error('[config] Circuit breaker provider overrides:');
    for (const entry of validated) {
      console.error(`  - ${entry}`);
    }
  } else {
    console.error('[config] No circuit breaker provider overrides configured (using global defaults)');
  }
}

// Opt-in provider/bucket pacing caps (antigravity and its quota buckets).
// Kept out of clean-install pace.maxPerProvider/maxPerDay/maxPerWeek defaults
// unless explicitly configured via env, while remaining available as internal
// fallbacks in pace.bucketFallbacks for cap resolution when active.
function buildPaceBucketTable(spec) {
  const configured = {};
  const fallbacks = {};
  for (const [bucket, [envKey, fallback]] of Object.entries(spec)) {
    const parsed = envIntOverride(envKey, 0);
    fallbacks[bucket] = parsed ?? fallback;
    if (parsed !== undefined) {
      configured[bucket] = parsed;
      explicitPaceEnvKeys.add(bucket);
    }
  }
  return { configured, fallbacks: Object.freeze(fallbacks) };
}

const antigravityPaceHourly = buildPaceBucketTable({
  antigravity:              ['SYNAPSE_PACE_MAX_ANTIGRAVITY', 12],
  'antigravity:gemini':     ['SYNAPSE_PACE_MAX_ANTIGRAVITY_GEMINI', 16],
  'antigravity:claude-gpt': ['SYNAPSE_PACE_MAX_ANTIGRAVITY_CLAUDE_GPT', 6],
  'antigravity:argon':      ['SYNAPSE_PACE_MAX_ANTIGRAVITY_ARGON', 4],
});

const antigravityPaceDaily = buildPaceBucketTable({
  antigravity:              ['SYNAPSE_PACE_MAX_DAY_ANTIGRAVITY', 80],
  'antigravity:gemini':     ['SYNAPSE_PACE_MAX_DAY_ANTIGRAVITY_GEMINI', 120],
  'antigravity:claude-gpt': ['SYNAPSE_PACE_MAX_DAY_ANTIGRAVITY_CLAUDE_GPT', 36],
  'antigravity:argon':      ['SYNAPSE_PACE_MAX_DAY_ANTIGRAVITY_ARGON', 24],
});

const antigravityPaceWeekly = buildPaceBucketTable({
  'antigravity:gemini':     ['SYNAPSE_PACE_MAX_WEEK_ANTIGRAVITY_GEMINI', 750],
  'antigravity:claude-gpt': ['SYNAPSE_PACE_MAX_WEEK_ANTIGRAVITY_CLAUDE_GPT', 210],
  'antigravity:argon':      ['SYNAPSE_PACE_MAX_WEEK_ANTIGRAVITY_ARGON', 140],
});

const serverPort = envInt('SYNAPSE_SERVER_PORT', 8080, 1, 65535);

const config = Object.freeze({

  server: Object.freeze({
    port:               serverPort,
    previewPort:        envInt('SYNAPSE_PREVIEW_PORT', serverPort < 65535 ? serverPort + 1 : 0, 0, 65535),
    // null = server.listen(port) with no host argument (previous behaviour).
    bindHost:           envBindHost('SYNAPSE_BIND_HOST'),
    projectDir:         envStr('SYNAPSE_PROJECT_DIR', process.cwd()),
    keepAliveTimeoutMs: envInt('SYNAPSE_KEEP_ALIVE_TIMEOUT_MS', 65000, 1),
    headersTimeoutMs:   envInt('SYNAPSE_HEADERS_TIMEOUT_MS', 66000, 1),
    requestTimeoutMs:   envInt('SYNAPSE_REQUEST_TIMEOUT_MS', 30000, 1),
    socketTimeoutMs:    envInt('SYNAPSE_SOCKET_TIMEOUT_MS', 120000, 1),
    publicOrigin:       envStr('SYNAPSE_PUBLIC_ORIGIN', ''),
  }),

  auth: Object.freeze({
    enabled: envBool('SYNAPSE_AUTH', true),
    tokenExpiryDays: envInt('SYNAPSE_AUTH_EXPIRY_DAYS', 30, 0, 365),  // 0 = never expire
    graceMs: envInt('SYNAPSE_AUTH_GRACE_MS', 3600000),  // 1 hour grace after rotation
    // Role mapping: userId -> role. If userId not found, defaults to 'operator'.
    userRoles: Object.freeze({}),
    // Available roles in the system
    roles: Object.freeze({
      ADMIN: 'admin',
      OPERATOR: 'operator',
      VIEWER: 'viewer',
    }),
  }),

  operator: Object.freeze({
    name: envStr('SYNAPSE_OPERATOR_NAME', 'operator'),
  }),

  // Instance timezone. Everything an operator reads or schedules is expressed
  // in this zone. Not frozen — operator-tunable via /api/settings/timezone.
  //
  // This exists because the server's own zone is not the operator's: a host on
  // Etc/UTC evaluated `0 9 * * *` as 09:00 UTC while the operator meant 09:00
  // local, a silent seven-hour error on every cron schedule with nothing in
  // the UI disclosing which zone was in play.
  //
  // null = fall back to the host zone (previous behaviour, kept so an
  // unconfigured instance behaves exactly as before).
  time: ({
    timezone: envStr('SYNAPSE_TIMEZONE', '') || null,  // IANA name, e.g. America/Los_Angeles
  }),

  rateLimit: Object.freeze({
    enabled: envBool('SYNAPSE_RATE_LIMIT', true),
    maxRequests: envInt('SYNAPSE_RATE_LIMIT_MAX', 120, 1, 10000),  // per window
    readMaxRequests: envInt('SYNAPSE_READ_RATE_LIMIT_MAX', 600, 1, 50000),
    loginMaxRequests: envInt('SYNAPSE_LOGIN_RATE_LIMIT_MAX', 10, 1, 1000),
    windowMs: envInt('SYNAPSE_RATE_LIMIT_WINDOW_MS', 60000, 1000, 3600000),  // 1 min default
    // Forwarded addresses are trusted only when the immediate peer is listed.
    trustedProxies: Object.freeze(envStr('SYNAPSE_TRUSTED_PROXY_IPS', '')
      .split(',').map(v => v.trim()).filter(Boolean)),
  }),

  orchestrator: Object.freeze({
    maxTotalTurns:          envInt('SYNAPSE_MAX_TOTAL_TURNS', 30, 1, 10000),
    baseTurnBudget:         envInt('SYNAPSE_BASE_TURN_BUDGET', 15, 1, 30),
    repetitionThreshold:    envFloat('SYNAPSE_REPETITION_THRESHOLD', 0.65, 0, 1),
    infoGainThreshold:      envFloat('SYNAPSE_INFO_GAIN_THRESHOLD', 0.15, 0, 1),
    repetitionPatience:     envInt('SYNAPSE_REPETITION_PATIENCE', 2, 1, 10),
    wrapUpBudget:           envInt('SYNAPSE_WRAP_UP_BUDGET', 2, 1, 10),
    maxConsecutivePerAgent: envInt('SYNAPSE_MAX_CONSECUTIVE', 2),
    executionMaxTurns:      envInt('SYNAPSE_EXECUTION_MAX_TURNS', 30),
    executionTimeoutMultiplier: envFloat('SYNAPSE_EXECUTION_TIMEOUT_MULTIPLIER', 2),
    rateLimitCooldownMs:    envInt('SYNAPSE_RATE_LIMIT_COOLDOWN_MS', 15 * 60 * 1000),
    timeoutCooldownMs:      envInt('SYNAPSE_TIMEOUT_COOLDOWN_MS', 60000),
    voteTimeoutMs:          envInt('SYNAPSE_VOTE_TIMEOUT_MS', 45000),
    defaultMessageLimit:    envInt('SYNAPSE_DEFAULT_MESSAGE_LIMIT', 50),
    apiDefaultLimit:        envInt('SYNAPSE_API_DEFAULT_LIMIT', 50),
    dynamicRoutingEnabled:  process.env.SYNAPSE_ORCHESTRATOR_DYNAMIC_ROUTING_ENABLED !== 'false',  // default: on
  }),

  chat: {},
  agents: Object.freeze({
    stopGraceMs: envInt('SYNAPSE_AGENT_STOP_GRACE_MS', 5000),
    defaultMaxTurns: envInt('SYNAPSE_AGENT_DEFAULT_MAX_TURNS', 20),
    networkResilience: Object.freeze({
      maxAttempts: envInt('SYNAPSE_NETWORK_RETRY_MAX_ATTEMPTS', 3, 1, 10),
      initialBackoffMs: envInt('SYNAPSE_NETWORK_RETRY_INITIAL_BACKOFF_MS', 1000, 1, 60000),
      maxBackoffMs: envInt('SYNAPSE_NETWORK_RETRY_MAX_BACKOFF_MS', 10000, 1, 120000),
    }),
    chatTimeoutMs: envInt('SYNAPSE_CHAT_TIMEOUT_MS', 180000, 1000, 1800000),
    localChatThinking: process.env.SYNAPSE_LOCAL_CHAT_THINKING || 'off',
    localChatTimeoutMs: envInt('SYNAPSE_LOCAL_CHAT_TIMEOUT_MS', 900000, 1000, 1800000),
    // Chat-mode knobs (Sprint D): thinking level for cloud-harness chat turns,
    // and warm-worker pool for omp-backed chat dispatches. Warm workers avoid
    // cold-start latency on interactive turns; idle TTL reaps them.
    cloudChatThinking: process.env.SYNAPSE_CLOUD_CHAT_THINKING || 'low',
    warmOmpChatWorkers: process.env.SYNAPSE_WARM_OMP_CHAT_WORKERS !== 'false',
    warmOmpIdleTtlMs: parseInt(process.env.SYNAPSE_WARM_OMP_IDLE_TTL_MS || '300000', 10),
    warmOmpMaxWorkers: parseInt(process.env.SYNAPSE_WARM_OMP_MAX_WORKERS || '8', 10),
    timeouts: Object.freeze(withLocalAliases({
      claude:   envInt('SYNAPSE_TIMEOUT_CLAUDE_MS', 900000),   // 15 min
      codex:    envInt('SYNAPSE_TIMEOUT_CODEX_MS', 360000),    // 6 min
      gemini:   envInt('SYNAPSE_TIMEOUT_GEMINI_MS', 270000),   // 4.5 min
      // opencode wraps any provider — local llama.cpp inference + tool use
      // can run long; default to the broad 15-min envelope.
      opencode: envInt('SYNAPSE_TIMEOUT_OPENCODE_MS', 900000), // 15 min
      ollama:   envInt('SYNAPSE_TIMEOUT_OLLAMA_MS', 900000),   // 15 min (legacy wrapper-HTTP path)
      glm:      envInt('SYNAPSE_TIMEOUT_GLM_MS', 900000),      // 15 min (legacy wrapper-HTTP path)
    })),
    defaults: Object.freeze(withLocalAliases((() => {
      // Models come from src/model-defaults.js — the SINGLE table shared
      // with the CLI wizard. (Two hand-maintained copies drifted; the stale
      // one surfaced as onboarding offers and failed first dispatch.)
      const out = {
        claude:   Object.freeze({ model: PROVIDER_DEFAULT_MODELS.claude,   color: '#d97706' }),
        codex:    Object.freeze({ model: PROVIDER_DEFAULT_MODELS.codex,    color: '#10a37f' }),
        gemini:   Object.freeze({ model: PROVIDER_DEFAULT_MODELS.gemini,   color: '#4285f4' }),
        // opencode dispatches to whatever provider/model the user has configured
        // via `opencode auth`; the model string is in opencode's `provider/model`
        // form. No meaningful default — the user supplies it.
        opencode: Object.freeze({ model: PROVIDER_DEFAULT_MODELS.opencode, color: '#a855f7' }),
        glm:      Object.freeze({ model: PROVIDER_DEFAULT_MODELS.glm,      color: '#1565c0' }),
        // Local llama-server model names vary per install — no meaningful
        // default; the user supplies the exact model their server hosts.
        ollama:   Object.freeze({ model: PROVIDER_DEFAULT_MODELS.ollama,   color: '#ff6b35' }),
      };
      // Fill missing entries from DESCRIPTORS so newer BYOH harnesses appear
      // without hand-editing this table (CORE-04).
      for (const desc of DESCRIPTORS) {
        const ids = Array.isArray(desc.identity?.providers) && desc.identity.providers.length
          ? desc.identity.providers
          : [desc.id];
        for (const pid of ids) {
          if (!(pid in out) && !LOCAL_PROVIDER_ALIASES.includes(pid)) {
            out[pid] = Object.freeze({
              model: PROVIDER_DEFAULT_MODELS[pid] ?? PROVIDER_DEFAULT_MODELS[desc.id] ?? desc.defaultModels?.[0] ?? '',
              color: '#888888',
            });
          }
        }
      }
      return out;
    })())),
    circuitBreaker: ({ // not frozen — operator-tunable (see router comment)
      failureThreshold:  envInt('SYNAPSE_CB_FAILURE_THRESHOLD', 3, 1, 100),
      cooldownMs:        envInt('SYNAPSE_CB_COOLDOWN_MS', 60000, 1000, 600000),
      maxFailureAgeMs:   envInt('SYNAPSE_CB_MAX_FAILURE_AGE_MS', 3600000, 60000, 86400000),  // 1h default, failures older than this are ignored
      // Per-provider threshold overrides: allows customizing circuit breaker behavior per provider.
      // Each key is a provider name (claude, codex, gemini, ollama) with optional overrides for failureThreshold, cooldownMs, maxFailureAgeMs.
      // Missing keys inherit from the defaults above.
      // Set via ENV: SYNAPSE_CB_FAILURE_THRESHOLD_CLAUDE, SYNAPSE_CB_COOLDOWN_MS_CODEX, SYNAPSE_CB_MAX_FAILURE_AGE_MS_GEMINI, etc.
      overrides: buildCircuitBreakerOverrides(),
      // Per-agent threshold overrides: allows customizing circuit breaker behavior per agent.
      // Each key is an agentId with optional overrides for failureThreshold, cooldownMs, maxFailureAgeMs.
      // Set via ENV: SYNAPSE_CB_AGENT_THRESHOLDS='{"agent-1": {"failureThreshold": 5}, "agent-2": {"cooldownMs": 120000}}'
      agentThresholds: buildAgentThresholds(),
    }),
  }),

  compaction: Object.freeze({
    threshold:        envFloat('SYNAPSE_COMPACTION_THRESHOLD', 0.7),
    recentMessagesKeep: envInt('SYNAPSE_COMPACTION_RECENT_KEEP', 20),
    summaryMaxChars:  envInt('SYNAPSE_COMPACTION_SUMMARY_MAX', 8000),
    contextLimits: Object.freeze(withLocalAliases((() => {
      const localLimit = envInt('SYNAPSE_COMPACTION_CONTEXT_OLLAMA', 32768 * 4, 4096, 4000000);
      const byohDefault = envInt('SYNAPSE_COMPACTION_CONTEXT_DEFAULT', 128000 * 4, 4096, 4000000);
      const out = {
        claude: 200000 * 4,    // ~200K tokens * 4 chars/token
        codex:  128000 * 4,    // ~128K tokens
        gemini: 1000000 * 4,   // ~1M tokens
        glm:    200000 * 4,    // ~200K tokens
        ollama: localLimit,    // conservative local default (~32K tokens)
        local:  localLimit,
      };
      // Conservative defaults for BYOH providers not listed above (CORE-06).
      for (const desc of DESCRIPTORS) {
        const ids = Array.isArray(desc.identity?.providers) && desc.identity.providers.length
          ? desc.identity.providers
          : [desc.id];
        for (const pid of ids) {
          if (pid in out || LOCAL_PROVIDER_ALIASES.includes(pid)) continue;
          const descLocality = desc.providerCapabilities?.[pid]?.locality ?? desc.capabilities?.locality;
          out[pid] = desc.capabilities?.contextLimitChars
            ?? (descLocality === 'local' ? localLimit : byohDefault);
        }
      }
      return out;
    })())),
  }),

  threading: Object.freeze({
    jaccardThreshold:    envFloat('SYNAPSE_JACCARD_THRESHOLD', 0.20),
    minTokenLength:      envInt('SYNAPSE_MIN_TOKEN_LENGTH', 3),
    labelMaxLength:      envInt('SYNAPSE_THREAD_LABEL_MAX', 60),
    labelSoftOverflow:   envInt('SYNAPSE_THREAD_LABEL_OVERFLOW', 12),
    slugMaxTokens:       4,
    shortMessageThreshold: 2,
    dynamicKeywordsCap:  envInt('SYNAPSE_DYNAMIC_KEYWORDS_CAP', 80),
  }),

  // config.fallback.chains REMOVED (de-ollama Phase 5, #106): zero readers.
  // Automatic failover follows operator priority ranks (rank-walk,
  // lifecycle.selectCircuitBreakerFallback); the manual provider-failover
  // endpoint uses the circuit breaker's providerFallbacks table
  // (orchestrator.js). The old table also pinned a STALE model id
  // (SYNAPSE_FALLBACK_MODEL default Qwen3.5) — rank-based failover needs no
  // model: the fallback agent runs its own.

  embeddings: Object.freeze({
    endpoint:    envStr('SYNAPSE_EMBED_ENDPOINT', null),
    model:       envStr('SYNAPSE_EMBED_MODEL', 'nomic-embed-text'),
    dimensions:  768,
    maxChars:    envInt('SYNAPSE_EMBED_MAX_CHARS', 4000),
    topK:        envInt('SYNAPSE_EMBED_TOP_K', 5),
    threshold:   envFloat('SYNAPSE_EMBED_THRESHOLD', 0.3, 0, 1),
    timeoutMs:   envInt('SYNAPSE_EMBED_TIMEOUT_MS', 10000),
    ragBudget:   envInt('SYNAPSE_EMBED_RAG_BUDGET', 4000),
    retries:     3,
    retryDelays: [1000, 2000, 4000],
    maxConsecutiveFailures: 3,
  }),

  // Directed routing — classify messages and route to optimal agent(s)
  // NOT frozen: router/tasks/agents.circuitBreaker/pace are operator-tunable
  // at runtime via the gated /api/settings PATCH endpoints (persisted in
  // .synapse/settings-overrides.json). Object.freeze here made every PATCH
  // throw "Cannot assign to read only property" → 400, silently breaking the
  // Settings UI. Nested maps that are NOT PATCHable stay frozen.
  router: ({
    enabled:             process.env.SYNAPSE_DIRECTED_ROUTING !== 'false',
    localFirst:          process.env.SYNAPSE_LOCAL_FIRST !== 'false',       // prefer ollama for low/medium complexity
    // Per-provider rate windows — dispatches allowed within rolling window.
    // Subscription rate limits: Claude Max ~45/5h, ChatGPT Plus ~80/3h, Gemini free ~30/1h.
    // Override via env: SYNAPSE_RATE_MAX_CLAUDE=45, SYNAPSE_RATE_WINDOW_CLAUDE_MS=18000000, etc.
    rateWindows: Object.freeze(withLocalAliases({
      claude:  { max: envInt('SYNAPSE_RATE_MAX_CLAUDE', 45),  windowMs: envInt('SYNAPSE_RATE_WINDOW_CLAUDE_MS', 5 * 3600000),  label: '5h' },
      codex:   { max: envInt('SYNAPSE_RATE_MAX_CODEX', 80),   windowMs: envInt('SYNAPSE_RATE_WINDOW_CODEX_MS', 3 * 3600000),   label: '3h' },
      gemini:  { max: envInt('SYNAPSE_RATE_MAX_GEMINI', 30),   windowMs: envInt('SYNAPSE_RATE_WINDOW_GEMINI_MS', 3600000),      label: '1h' },
      glm:    { max: envInt('SYNAPSE_RATE_MAX_GLM', 400),     windowMs: envInt('SYNAPSE_RATE_WINDOW_GLM_MS', 5 * 3600000),  label: '5h' },
      ollama:  null, // local — unlimited
      local:   null, // local — unlimited
    })),
    soloBudget:          envInt('SYNAPSE_ROUTER_SOLO_BUDGET', 2),
    pairBudget:          envInt('SYNAPSE_ROUTER_PAIR_BUDGET', 4),
    confidenceThreshold: envFloat('SYNAPSE_ROUTER_CONFIDENCE', 0.6, 0, 1),
    loadWindowMs:        envInt('SYNAPSE_ROUTER_LOAD_WINDOW_MS', 60000),
    // Production default: 5 (was 3)
    auditInterval:       envInt('SYNAPSE_ROUTER_AUDIT_INTERVAL', 5),
    decayHalfLife:       envInt('SYNAPSE_ROUTER_DECAY_HALF_LIFE_MS', 10000),
    alertWindowSize:     envInt('SYNAPSE_ROUTER_ALERT_WINDOW_SIZE', 10),
    // Proportional routing weight config — passed to computeRoutingWeights()
    floorWeight:         envFloat('SYNAPSE_ROUTER_FLOOR_WEIGHT', 0.05, 0, 0.5),           // min weight (5% preserves exploration)
    sensitivityThreshold: envFloat('SYNAPSE_ROUTER_SENSITIVITY_THRESHOLD', 0.001, 0, 0.1), // if max-min rate < threshold, use uniform
    cost_weight:         envFloat('SYNAPSE_ROUTER_COST_WEIGHT', 0.0, 0, 1.0),              // cost blending (0=perf only, 1=cost only)
  }),

  state: Object.freeze({
    maxIdLength:         100,
    defaultChannel:      'general',
    defaultMessageLimit: 50,
    defaultThreadLimit:  50,
  }),

  tasks: ({ // not frozen — operator-tunable (see router comment)
    heartbeatIntervalMs: envInt('SYNAPSE_TASK_HEARTBEAT_MS', 30000),
    // How long a queued subtask is reserved for higher-ranked agents before any
    // eligible agent may claim it (non-strict rank mode). Strict mode ignores this
    // and queues indefinitely for the top-ranked agent. 0 disables the grace window.
    rankGraceMs: envInt('SYNAPSE_RANK_GRACE_MS', 15000),
    heartbeatStallMs:    envInt('SYNAPSE_HEARTBEAT_STALL_MS', 300000),
    maxRequeues:         envInt('SYNAPSE_TASK_MAX_REQUEUES', 3),
    // Bounded same-provider retry defaults for single-provider rosters facing
    // transient errors (empty_response, timeout, stream/network) before hard stop.
    sameProviderMaxRetries: envInt('SYNAPSE_SAME_PROVIDER_MAX_RETRIES', 2, 0, 10),
    sameProviderBackoffMs:  Object.freeze([30000, 90000]),
    // Pull model: agents seek work themselves via idle loops; pickup slots limit simultaneous grabs.
    // maxConcurrentTasks / dispatchStaggerMs are replaced by this token-bucket approach.
    pickupSlots:         envInt('SYNAPSE_TASK_PICKUP_SLOTS', 3),      // max simultaneous grab attempts
    agentIdlePollMs:     envInt('SYNAPSE_AGENT_IDLE_POLL_MS', 10000), // how often idle agents scan for work
    // Kept for backward-compat env vars but no longer drives dispatch cap:
    maxConcurrentTasks:  envInt('SYNAPSE_TASK_MAX_CONCURRENT', 20),
    dispatchStaggerMs:   envInt('SYNAPSE_TASK_DISPATCH_STAGGER_MS', 2000),
    stuckSubtaskTimeoutMs: envInt('SYNAPSE_TASK_STUCK_TIMEOUT_MS', 600000), // 10 min (global default)
    // Pre-process grace while cookie.phase === 'preparing' (claim → agent.send setup:
    // branch checkout, PR open, context build). Without progress heartbeats, reconcile
    // requeues after this window even though the agent is still in setup.
    preparingGraceMs:    envInt('SYNAPSE_TASK_PREPARING_GRACE_MS', 180000), // 3 min default
    // Per-provider overrides — local inference is much slower than cloud APIs
    localExecutionTimeoutMs,
    localStuckTimeoutMs,
    stuckSubtaskTimeoutMsByProvider: Object.freeze(withLocalAliases({
      ollama: localStuckTimeoutMs ?? envInt('SYNAPSE_TASK_STUCK_TIMEOUT_OLLAMA_MS', 1800000), // 30 min (9-35B local inference + large context)
    })),
    // Max complexity per provider for implementation tasks
    // Agents exceeding their gate are excluded from routing
    complexityGate: Object.freeze(withLocalAliases({
      ollama: envStr('SYNAPSE_TASK_OLLAMA_MAX_COMPLEXITY', 'high'),
      // codex and claude have no gate (unrestricted)
    })),
    // Per-provider concurrent cap for cloud providers requiring explicit
    // orchestration throttling. Local inference concurrency is governed solely
    // by sandbox.maxPerProvider / sandbox.maxPerBackend (single source of truth).
    maxConcurrentPerProvider: Object.freeze({
      claude: envInt('SYNAPSE_TASK_MAX_CONCURRENT_CLAUDE', 4), // cap=4: Anthropic Max allows ~3 concurrent sessions; SIGTERMs requeue cleanly so marginal overshoot is OK
      glm:    envInt('SYNAPSE_TASK_MAX_CONCURRENT_GLM', 3),    // cap=3: GLM Coding Plan concurrent request limit
    }),
    // Autonomous task execution — agents need room to work
    planningMaxTurns:    envInt('SYNAPSE_TASK_PLANNING_MAX_TURNS', 30),
    // 8 min wall for JSON decomposition. A local xhigh planner previously held
    // a slot for 16-19m and starved the other 50% project. Env still overrides.
    planningTimeoutMs:   envInt('SYNAPSE_TASK_PLANNING_TIMEOUT_MS', 480000),
    // Never inherit harness thinking (xhigh's 60m local budget) for planning.
    planningThinking:    envStr('SYNAPSE_TASK_PLANNING_THINKING', 'low'),
    executionMaxTurns:   envInt('SYNAPSE_TASK_EXEC_MAX_TURNS', 50),           // 50 turns per subtask
    auditMaxTurns:       envInt('SYNAPSE_TASK_AUDIT_MAX_TURNS', 40),          // 40 turns for post-task audit review
    // Verbatim one-shot dispatches (A/B parity mode): the outside one-shot
    // runs uncapped, so wall-clock must be a RESULT, not a parameter. 24h is
    // "effectively uncapped" while keeping withTimeout() well-defined. The
    // dispatch also passes this as the sandbox per-process lifetime so the
    // 45-min reaper default doesn't kill a long build mid-run.
    oneshotTimeoutMs:    envInt('SYNAPSE_ONESHOT_TIMEOUT_MS', 86400000),
    inactivityTimeoutMs:      envInt('SYNAPSE_TASK_INACTIVITY_TIMEOUT_MS', 900000, 1000, 86400000),
    localInactivityTimeoutMs: envInt('SYNAPSE_TASK_LOCAL_INACTIVITY_TIMEOUT_MS', 1500000, 1000, 86400000),
    hardCeilingMs:            envInt('SYNAPSE_TASK_HARD_CEILING_MS', 3600000, 1000, 86400000),
    hardCeilingConfigured:    envIntOverride('SYNAPSE_TASK_HARD_CEILING_MS', 1000, 86400000) !== undefined,
    // The ordinary ceiling above is a progress CHECKPOINT for default runs: a
    // worker with fresh meaningful progress is renewed one window at a time, up
    // to this emergency bound. An explicit SYNAPSE_TASK_HARD_CEILING_MS or agent
    // timeout stays a hard cap. An explicit per-provider/global task timeout also
    // stays a hard cap unless the operator sets the emergency ceiling explicitly,
    // which opts those runs into renewal.
    emergencyCeilingMs:         envInt('SYNAPSE_TASK_EMERGENCY_CEILING_MS', 21600000, 1000, 86400000), // 6h
    emergencyCeilingConfigured: envIntOverride('SYNAPSE_TASK_EMERGENCY_CEILING_MS', 1000, 86400000) !== undefined,
    progressWindowMs:           envInt('SYNAPSE_TASK_PROGRESS_WINDOW_MS', 900000, 1000, 86400000),      // 15m
    globalExecutionTimeoutMs: envIntOverride('SYNAPSE_TASK_TIMEOUT_MS', 1000, 86400000) ?? null,
    explicitExecutionTimeouts: Object.freeze(withLocalAliases((() => {
      const g = envIntOverride('SYNAPSE_TASK_TIMEOUT_MS', 1000, 86400000) !== undefined;
      const has = (k) => g || envIntOverride(k, 1000, 86400000) !== undefined;
      return {
        claude: has('SYNAPSE_TASK_TIMEOUT_CLAUDE_MS'),
        codex: has('SYNAPSE_TASK_TIMEOUT_CODEX_MS'),
        gemini: has('SYNAPSE_TASK_TIMEOUT_GEMINI_MS'),
        antigravity: has('SYNAPSE_TASK_TIMEOUT_ANTIGRAVITY_MS'),
        grok: has('SYNAPSE_TASK_TIMEOUT_GROK_MS'),
        glm: has('SYNAPSE_TASK_TIMEOUT_GLM_MS'),
        ollama: localExecutionTimeoutMs != null || has('SYNAPSE_TASK_TIMEOUT_OLLAMA_MS'),
      };
    })())),
    executionTimeouts: Object.freeze(withLocalAliases((() => {
      const globalTimeout = envIntOverride('SYNAPSE_TASK_TIMEOUT_MS', 1000, 86400000);
      const resolveTimeout = (key, fallback) => envIntOverride(key, 1000, 86400000) ?? globalTimeout ?? fallback;
      return {
        claude:      resolveTimeout('SYNAPSE_TASK_TIMEOUT_CLAUDE_MS', 600000),
        codex:       resolveTimeout('SYNAPSE_TASK_TIMEOUT_CODEX_MS', 600000),
        gemini:      resolveTimeout('SYNAPSE_TASK_TIMEOUT_GEMINI_MS', 1800000),
        antigravity: resolveTimeout('SYNAPSE_TASK_TIMEOUT_ANTIGRAVITY_MS', 900000),
        grok:        resolveTimeout('SYNAPSE_TASK_TIMEOUT_GROK_MS', 600000),
        glm:         resolveTimeout('SYNAPSE_TASK_TIMEOUT_GLM_MS', 600000),
        ollama:      localExecutionTimeoutMs ?? resolveTimeout('SYNAPSE_TASK_TIMEOUT_OLLAMA_MS', 2400000),
      };
    })())),
    // Audit: periodically dispatch a reviewer to check completed work
    audit: Object.freeze({
      interval:    envInt('SYNAPSE_AUDIT_INTERVAL', 1, 1, 100),    // audit every task (was 3 — too lax for unattended)
      onFailure:   true,                                            // always audit when subtasks failed
    }),
    review: Object.freeze({
      maxFixCycles:       envInt('SYNAPSE_REVIEW_MAX_FIX_CYCLES', 3),   // max fix→re-review loops before failing
      structuredFindings: true,                                          // request JSON findings from reviewers
    }),
   // Review-and-Revise: Multi-agent deliberation workflow for iterative refinement
    reviewAndRevise: Object.freeze({
      enabled:           envBool('SYNAPSE_REVIEW_AND_REVISE_ENABLED', true), // enabled by default for audit tasks
      maxIterations:     envInt('SYNAPSE_REVIEW_AND_REVISE_MAX_ITERATIONS', 3), // max revision cycles
      triggerTaskTypes:  (process.env.SYNAPSE_REVIEW_AND_REVISE_TRIGGER_TYPES || 'code-review,architecture-design,architecture_design,architecture_decision')
                            .split(',').map(s => s.trim()).filter(Boolean),
      // Cap on raw deliberation messages injected into a reviewer prompt. The
      // whole messageHistory used to go in unbounded, so a task on its third
      // revision carried every earlier round's messages -- prompt size grew
      // with iteration count, on the most expensive task types.
      maxHistoryMessages: envInt('SYNAPSE_REVIEW_AND_REVISE_MAX_HISTORY', 20, 1, 500),
      // Cap on structured REVIEW_FEEDBACK items extracted alongside it.
      maxFeedbackItems:   envInt('SYNAPSE_REVIEW_AND_REVISE_MAX_FEEDBACK', 10, 1, 100),
    }),
    // Daemon task defaults
    daemon: Object.freeze({
      defaultSleepMs:      envInt('SYNAPSE_DAEMON_SLEEP_MS', 60 * 60 * 1000),       // 1 hour between cycles
      maxDailyCostUsd:     envFloat('SYNAPSE_DAEMON_MAX_DAILY_COST', 10.0),          // $10/day default cap
      maxPerCycleCostUsd:  envFloat('SYNAPSE_DAEMON_MAX_PER_CYCLE_COST', 2.0),       // $2/cycle default cap
      rePlanInterval:      envInt('SYNAPSE_DAEMON_REPLAN_INTERVAL', 5),              // re-plan every 5 cycles
    }),
  }),

  // Dispatch rate gate — spreads usage evenly across the weekly subscription allotment.
  // Stamps are recorded ONLY on successful CAS claim (not on seek/check).
  // Window = 1 hour; limits set to weekly_budget / (7 * 24) so quota never exhausts early.
  // LOCAL providers are ALWAYS uncapped. Gemini is paced per-model (each model has its own quota).
  pace: Object.freeze({
    enabled: envBool('SYNAPSE_PACE_ENABLED', true),
    windowMs: envInt('SYNAPSE_PACE_WINDOW_MS', 3_600_000),            // 1-hour rolling window
    dailyWindowMs: envInt('SYNAPSE_PACE_DAILY_WINDOW_MS', 86_400_000), // 24-hour rolling window (prevents 2-day week-burn)
    weeklyWindowMs: envInt('SYNAPSE_PACE_WEEKLY_WINDOW_MS', 7 * 86_400_000), // 7-day rolling window
    // Providers that run locally (no rate limits, no cloud quotas) — never pace-gated.
    // ENV: SYNAPSE_PACE_LOCAL_PROVIDERS=ollama,llama,llama-cpp (comma-separated, overrides default)
    localProviders,
    // Cloud provider caps per rolling 1h window. Tune live via PATCH /api/settings/pace.
    // Gemini uses maxPerModel (below) instead — provider-level entry kept for unknown Gemini models.
    // Opt-in bucket caps (antigravity and antigravity:*) are only enumerated here when set via env;
    // their internal defaults live in bucketFallbacks below so clean-install GET /api/settings/pace
    // does not expose phantom entries.
    maxPerProvider: Object.freeze({
      claude:                    paceEnvInt('claude', 'SYNAPSE_PACE_MAX_CLAUDE', 15),
      codex:                     paceEnvInt('codex', 'SYNAPSE_PACE_MAX_CODEX',  10),
      gemini:                    paceEnvInt('gemini', 'SYNAPSE_PACE_MAX_GEMINI', 15),
      glm:                       paceEnvInt('glm', 'SYNAPSE_PACE_MAX_GLM', 70),
      grok:                      paceEnvInt('grok', 'SYNAPSE_PACE_MAX_GROK', 15),
      ...antigravityPaceHourly.configured,
    }),
    // Cloud provider caps per rolling 24h window — spreads 7-day quotas across the full week.
    maxPerDay: Object.freeze({
      claude:                    paceEnvInt('claude', 'SYNAPSE_PACE_MAX_DAY_CLAUDE', 120),
      codex:                     paceEnvInt('codex', 'SYNAPSE_PACE_MAX_DAY_CODEX',  80),
      gemini:                    paceEnvInt('gemini', 'SYNAPSE_PACE_MAX_DAY_GEMINI', 120),
      glm:                       paceEnvInt('glm', 'SYNAPSE_PACE_MAX_DAY_GLM', 240),
      grok:                      paceEnvInt('grok', 'SYNAPSE_PACE_MAX_DAY_GROK', 120),
      ...antigravityPaceDaily.configured,
    }),
    // Optional rolling 7-day caps per bucket (configurable via env or PATCH /api/settings/pace).
    maxPerWeek: Object.freeze({
      codex:                     paceEnvInt('codex', 'SYNAPSE_PACE_MAX_WEEK_CODEX',  500),
      grok:                      paceEnvInt('grok', 'SYNAPSE_PACE_MAX_WEEK_GROK', 750),
      ...antigravityPaceWeekly.configured,
    }),
    // Internal fallback caps for opt-in provider/bucket keys — consulted during cap resolution
    // and for actively configured agents, NOT enumerated into clean-install API defaults.
    bucketFallbacks: Object.freeze({
      maxPerProvider: antigravityPaceHourly.fallbacks,
      maxPerDay:      antigravityPaceDaily.fallbacks,
      maxPerWeek:     antigravityPaceWeekly.fallbacks,
    }),
    explicitEnvKeys: Object.freeze([...explicitPaceEnvKeys]),
    // Gemini: per-model rate limits (each model has its own quota bucket).
    // Flash models have higher limits; Pro models are more restricted.
    // Override via ENV: SYNAPSE_PACE_MAX_GEMINI_MODEL_<SLUG>=N (dots/dashes → underscores, uppercase)
    maxPerModel: Object.freeze({
      'gemini-3-flash-preview':  envInt('SYNAPSE_PACE_MAX_GEMINI_FLASH3',    20),
      'gemini-2.5-flash':        envInt('SYNAPSE_PACE_MAX_GEMINI_FLASH25',   20),
      'gemini-2.5-pro':          envInt('SYNAPSE_PACE_MAX_GEMINI_PRO25',      8),
      'gemini-3-pro-preview':    envInt('SYNAPSE_PACE_MAX_GEMINI_PRO3',       8),
      'GLM-5.1':                 envInt('SYNAPSE_PACE_MAX_GLM_51',             6),
      'GLM-5':                   envInt('SYNAPSE_PACE_MAX_GLM_5',              6),
      'GLM-4.7':                 envInt('SYNAPSE_PACE_MAX_GLM_47',            15),
      'GLM-4.6':                 envInt('SYNAPSE_PACE_MAX_GLM_46',            15),
      'GLM-4.5-Air':             envInt('SYNAPSE_PACE_MAX_GLM_45_AIR',        20),
    }),
  }),

  permissions: Object.freeze({
    enforce:  process.env.SYNAPSE_PERMISSIONS_ENFORCE !== 'false',  // default: on
    auditLog: process.env.SYNAPSE_PERMISSIONS_AUDIT !== 'false',    // log dispatch decisions
  }),

  git: Object.freeze({
    autoCommit:       process.env.SYNAPSE_GIT_AUTOCOMMIT !== 'false',   // default: on
    commitStateFiles: process.env.SYNAPSE_GIT_COMMIT_STATE === 'true',  // opt-in: state files no longer tracked by git
    synapseRepoDir:   envStr('SYNAPSE_REPO_DIR', process.cwd()),        // platform repo root
    commitGuard: Object.freeze({
      enabled:      envBool('SYNAPSE_COMMIT_GUARD_ENABLED', true),
      maxFiles:     parseInt(envStr('SYNAPSE_COMMIT_GUARD_MAX_FILES', '10'), 10),
      syntaxCheck:  envBool('SYNAPSE_COMMIT_GUARD_SYNTAX_CHECK', true),
      auditLogDir:  envStr('SYNAPSE_COMMIT_GUARD_AUDIT_DIR', ''),
      blockedPatterns: (process.env.SYNAPSE_COMMIT_GUARD_BLOCKED || '.env,credentials,secret,key.pem,.pem,.key').split(',').filter(Boolean),
      // Three-zone budget (#110 design): artifact paths are exempt from the
      // FILE-COUNT cap (evidence bundles are born atomic; count proxies risk
      // only for source) but bounded by BYTES; oversized bundles warn first,
      // then block. Runtime-state artifacts are rejected outright in the
      // guard regardless of these settings.
      artifactPaths: Object.freeze((process.env.SYNAPSE_COMMIT_GUARD_ARTIFACT_PATHS || 'evidence/,audit-verdicts/').split(',').map(s => s.trim()).filter(Boolean)),
      artifactWarnBytes: parseInt(envStr('SYNAPSE_COMMIT_GUARD_ARTIFACT_WARN_BYTES', String(1024 * 1024)), 10),
      artifactMaxBytes:  parseInt(envStr('SYNAPSE_COMMIT_GUARD_ARTIFACT_MAX_BYTES', String(5 * 1024 * 1024)), 10),
    }),
  }),

  runtimeGuardrails: Object.freeze({
    enabled: envBool('SYNAPSE_GUARDRAILS_ENABLED', true),
    // Deployments can opt in to strict branch checks.
    requireNonProtectedBranch: envBool('SYNAPSE_GUARDRAILS_REQUIRE_BRANCH', false),
    failOnDirtyProtectedBranch: envBool('SYNAPSE_GUARDRAILS_FAIL_DIRTY_PROTECTED', false),
    failOnTrackedRuntimeState: envBool('SYNAPSE_GUARDRAILS_FAIL_TRACKED_STATE', true),
    protectedBranches: envStr('SYNAPSE_GUARDRAILS_PROTECTED_BRANCHES', 'main,master'),
  }),

  recovery: Object.freeze({
    mode: ['safe', 'fast'].includes(envStr('SYNAPSE_RECOVERY_MODE', 'safe'))
      ? envStr('SYNAPSE_RECOVERY_MODE', 'safe')
      : 'safe',  // safe = full validation + git-based dedup; fast = skip git checks for quicker startup
    campaignStaleMs: envInt('SYNAPSE_RECOVERY_CAMPAIGN_STALE_MS', 600000),  // 10 min threshold for interrupted campaigns
    skipCampaignRecovery: process.env.SYNAPSE_SKIP_CAMPAIGN_RECOVERY === 'true' || process.argv.includes('--skip-recovery'),
  }),

  scheduler: Object.freeze({
    checkIntervalMs: envInt('SYNAPSE_SCHEDULER_CHECK_MS', 30000),   // check due schedules every 30s
  }),

  triggers: Object.freeze({
    checkIntervalMs: envInt('SYNAPSE_TRIGGER_CHECK_MS', 60000),     // heartbeat every 60s
  }),

  workflows: Object.freeze({
    checkIntervalMs: envInt('SYNAPSE_WORKFLOW_CHECK_MS', 10000),   // advance ready nodes every 10s
  }),

  alertMonitor: Object.freeze({
    intervalMs:  envInt('SYNAPSE_ALERT_MONITOR_INTERVAL_MS', 60000),              // 60s default check interval
    retentionMs: envInt('SYNAPSE_ALERT_MONITOR_RETENTION_MS', 7 * 24 * 60 * 60 * 1000), // 7 days default retention
    // Architect starvation (#103): transient threshold — architects exist on
    // the roster but none has been able to take queued architect-gated work
    // for this long. Must exceed a normal long planning dispatch (10 min).
    // The STRUCTURAL case (no eligible architect on the roster at all) fires
    // immediately, ignoring this threshold.
    architectStarvationMs: envInt('SYNAPSE_ALERT_ARCHITECT_STARVATION_MS', 900000), // 15 min
  }),

  sla: Object.freeze({
    intervalMs: envInt('SYNAPSE_SLA_MONITOR_INTERVAL_MS', 60000),              // 60s default check interval
    latency_p95: Object.freeze({
      type:        'latency_p95',
      thresholdMs: envInt('SYNAPSE_SLA_LATENCY_P95_THRESHOLD_MS', 5000),      // 5s default p95 latency threshold
      windowMinutes: envInt('SYNAPSE_SLA_LATENCY_P95_WINDOW_MIN', 15),        // 15min rolling window
      enabled:     envBool('SYNAPSE_SLA_LATENCY_P95_ENABLED', false),          // disabled by default
    }),
    error_rate: Object.freeze({
      type:          'error_rate',
      thresholdPct:  envFloat('SYNAPSE_SLA_ERROR_RATE_THRESHOLD_PCT', 5.0),   // 5% default error rate threshold
      windowMinutes: envInt('SYNAPSE_SLA_ERROR_RATE_WINDOW_MIN', 15),         // 15min rolling window
      enabled:       envBool('SYNAPSE_SLA_ERROR_RATE_ENABLED', false),        // disabled by default
    }),
    hourly_cost: Object.freeze({
      type:          'hourly_cost',
      thresholdUsd:  envFloat('SYNAPSE_SLA_HOURLY_COST_THRESHOLD_USD', 10.0), // $10 default hourly cost threshold
      windowMinutes: 60,                                                       // 60min rolling window (fixed)
      enabled:       envBool('SYNAPSE_SLA_HOURLY_COST_ENABLED', false),       // disabled by default
    }),
  }),

  anomalyDetector: Object.freeze({
    retentionMs: envInt('SYNAPSE_ANOMALY_RETENTION_MS', 604800000), // 7 days default retention (604800000ms = 7 * 24 * 60 * 60 * 1000)
  }),

  anomalyAlerts: Object.freeze({
    maxSizeBytes: envInt('SYNAPSE_ANOMALY_ALERTS_MAX_SIZE_BYTES', 10 * 1024 * 1024),
    archiveDir:   envStr('SYNAPSE_ANOMALY_ALERTS_ARCHIVE_DIR', '.synapse/alerts-archive'),
    rotationIntervalMs: envInt('SYNAPSE_ANOMALY_ALERTS_ROTATION_INTERVAL_MS', 86400000),
  }),

  analyticsPipeline: Object.freeze({
    enabled:    envBool('SYNAPSE_ANALYTICS_PIPELINE_ENABLED', true),
    intervalMs: envInt('SYNAPSE_ANALYTICS_PIPELINE_INTERVAL_MS', 86400000), // 24h default
    windowMs:   envInt('SYNAPSE_ANALYTICS_PIPELINE_WINDOW_MS', 86400000),   // 24h default
  }),

  degradationDetector: Object.freeze({
    enabled:            envBool('SYNAPSE_DEGRADATION_DETECTOR_ENABLED', true),
    minConsecutiveDeclines: envInt('SYNAPSE_DEGRADATION_MIN_CONSECUTIVE', 3, 2, 10),
    declineThreshold:   envFloat('SYNAPSE_DEGRADATION_DECLINE_THRESHOLD', 0.03, 0.01, 0.5),
    weightReductionScale: envFloat('SYNAPSE_DEGRADATION_WEIGHT_SCALE', 0.5, 0.01, 1.0),
    defaultTtlMs:       envInt('SYNAPSE_DEGRADATION_PROPOSAL_TTL_MS', 604800000, 86400000, 2592000000), // 7 days default (1-30 days)
  }),

  autoresearchBridge: Object.freeze({
    enabled:              envBool('SYNAPSE_AUTORESEARCH_BRIDGE_ENABLED', true),
    proposalTtlMs:        envInt('SYNAPSE_AUTORESEARCH_PROPOSAL_TTL_MS', 14 * 24 * 60 * 60 * 1000, 86400000, 2592000000), // 14 days default (1-30 days)
    minRelativeImprovement: envFloat('SYNAPSE_AUTORESEARCH_MIN_RELATIVE_IMPROVEMENT', 0.15, 0.01, 1.0), // 15% default relative improvement
    minSampleSize:        envInt('SYNAPSE_AUTORESEARCH_MIN_SAMPLE_SIZE', 10, 5, 100), // 10 data points default
  }),

  timeline: Object.freeze({
    // Production default: 14 days (was 7 days)
    retentionMs: envInt('SYNAPSE_TIMELINE_RETENTION_MS', 14 * 24 * 60 * 60 * 1000, 1),
    maxSize:     envInt('SYNAPSE_TIMELINE_MAX_SIZE', 10000, 100, 100000),
    dbPath:      envStr('SYNAPSE_TIMELINE_DB_PATH', '.synapse/projects/_timeline-events.sqlite'),
  }),

  syslog: Object.freeze({
    enabled:  envBool('SYNAPSE_SYSLOG_ENABLED', false),                               // default: off (opt-in)
    host:     envStr('SYNAPSE_SYSLOG_HOST', 'localhost'),                             // syslog receiver hostname/IP
    port:     envInt('SYNAPSE_SYSLOG_PORT', 514, 1, 65535),                           // syslog receiver port (default: 514)
    protocol: envStr('SYNAPSE_SYSLOG_PROTOCOL', 'udp'),                               // transport: udp, tcp, or tls
    facility: envInt('SYNAPSE_SYSLOG_FACILITY', 16, 0, 23),                           // syslog facility (default: LOCAL0 = 16)
    appName:  envStr('SYNAPSE_SYSLOG_APP_NAME', 'synapse'),                           // application name tag
    hostname: envStr('SYNAPSE_SYSLOG_HOSTNAME', ''),                                  // originator hostname (default: os.hostname())
    dropOnFailure: envBool('SYNAPSE_SYSLOG_DROP_ON_FAILURE', true),                   // swallow send errors (default: true)
    // TLS options (only used when protocol='tls')
    tlsOptions: Object.freeze({
      rejectUnauthorized: envBool('SYNAPSE_SYSLOG_TLS_REJECT_UNAUTHORIZED', true),   // verify server certificate (default: true)
      ca:   envStr('SYNAPSE_SYSLOG_TLS_CA', ''),                                      // CA certificate path
      cert: envStr('SYNAPSE_SYSLOG_TLS_CERT', ''),                                    // client certificate path
      key:  envStr('SYNAPSE_SYSLOG_TLS_KEY', ''),                                     // client private key path
    }),
  }),

  sandbox: Object.freeze({
    enabled:               process.env.SYNAPSE_SANDBOX !== 'false',         // default: on
    maxOutputBytes:        envInt('SYNAPSE_SANDBOX_MAX_OUTPUT', 10 * 1024 * 1024),  // 10MB default
    maxConcurrentProcesses: envInt('SYNAPSE_SANDBOX_MAX_PROCS', 20),        // pull model: all non-gov agents can run concurrently (15 non-gov + headroom)
    envFilter:             process.env.SYNAPSE_SANDBOX_ENV_FILTER !== 'false',  // strip sensitive env vars
    maxProcessLifetimeMs:  Math.max(
      envInt('SYNAPSE_SANDBOX_MAX_LIFETIME_MS', 4200000),
      envInt('SYNAPSE_TASK_HARD_CEILING_MS', 3600000, 1000, 86400000) + 300000
    ),
    // An explicit lifetime also bounds progress renewals (see resolveRunBounds).
    maxProcessLifetimeConfigured: envIntOverride('SYNAPSE_SANDBOX_MAX_LIFETIME_MS') !== undefined,
    // Per-provider concurrency caps
    // ENV override: SYNAPSE_SANDBOX_MAX_PER_PROVIDER_OLLAMA=2
    maxPerProvider: Object.freeze(withLocalAliases({
      ollama: envInt('SYNAPSE_SANDBOX_MAX_PER_PROVIDER_OLLAMA', 2),
    })),
    // Per-BACKEND concurrency caps (de-ollama Phase 2.3, #103). Providers are
    // names; the GPU is a backend. pi/omp/opencode/ollama agents all pointed
    // at one llama.cpp server share ONE capacity, which per-provider caps
    // cannot express — observed 2026-08-01: 4 agents stacked on one GPU.
    // Keys are backend keys (see provider-capabilities.js backendKeyFor):
    // by default EVERY local-capability agent shares the one 'local-gpu'
    // pool — deliberately as tight as today's ollama cap, never looser.
    // Operators with genuinely separate GPUs/backends opt in to more pools
    // by setting agent.backend in agents.json + a matching cap entry here.
    // ENV: SYNAPSE_SANDBOX_MAX_PER_BACKEND_LOCAL=2
    maxPerBackend: Object.freeze({
      'local-gpu': envInt('SYNAPSE_SANDBOX_MAX_PER_BACKEND_LOCAL', 2),
    }),
  }),

  vault: Object.freeze({
    enabled:         envBool('SYNAPSE_VAULT_ENABLED', true),
    staleAfterDays:  envInt('SYNAPSE_VAULT_STALE_AFTER_DAYS', 30, 1, 365),
    patternThreshold: envInt('SYNAPSE_VAULT_PATTERN_THRESHOLD', 3, 2, 20),
    scoreThreshold:  envInt('SYNAPSE_VAULT_SCORE_THRESHOLD', 5, 0, 100),
    maxChars: Object.freeze(withLocalAliases({
      claude:  envInt('SYNAPSE_VAULT_MAX_CHARS_CLAUDE', 2000, 200, 8000),
      codex:   envInt('SYNAPSE_VAULT_MAX_CHARS_CODEX', 1500, 200, 8000),
      gemini:  envInt('SYNAPSE_VAULT_MAX_CHARS_GEMINI', 1500, 200, 8000),
      glm:     envInt('SYNAPSE_VAULT_MAX_CHARS_GLM',   1500, 200, 8000),
      ollama:  envInt('SYNAPSE_VAULT_MAX_CHARS_OLLAMA', 800, 200, 4000),
    })),
  }),

  crossProjectScan: Object.freeze({
    intervalMs: envInt('SYNAPSE_CROSS_PROJECT_SCAN_INTERVAL_MS', 4 * 60 * 60 * 1000),  // 4 hours
    minProjectsForPattern: envInt('SYNAPSE_CROSS_PROJECT_MIN_PROJECTS', 2),
  }),

  campaigns: Object.freeze({
    strategistIntervalMs:    envInt('SYNAPSE_STRATEGIST_INTERVAL_MS', 300000),           // 5 min periodic review
    decomposeMaxTurns:       envInt('SYNAPSE_CAMPAIGN_DECOMPOSE_MAX_TURNS', 30),         // architect turns for decomposition
    decomposeTimeoutMs:      envInt('SYNAPSE_CAMPAIGN_DECOMPOSE_TIMEOUT_MS', 600000),    // 10 min timeout
    maxMilestonesPerCampaign: envInt('SYNAPSE_CAMPAIGN_MAX_MILESTONES', 20),             // sanity cap
    maxTasksPerMilestone:    envInt('SYNAPSE_CAMPAIGN_MAX_TASKS_PER_MS', 10),            // sanity cap
    autoRetryFailedTasks:    process.env.SYNAPSE_CAMPAIGN_AUTO_RETRY !== 'false',        // auto-retry on partial failure
    maxAutoRetries:          envInt('SYNAPSE_CAMPAIGN_MAX_RETRIES', 3),                  // retry up to 3x with escalation before giving up
    maxActiveCampaigns:      envInt('SYNAPSE_MAX_ACTIVE_CAMPAIGNS', 2),                  // 2 active per project: Campaign 1 has priority; Campaign 2 absorbs capacity during time-gates
    maxParallelMilestones:   envInt('SYNAPSE_MAX_PARALLEL_MILESTONES', 2, 1, 5),         // concurrent unblocked milestones per campaign (clamped 1..5)
    // Approval gate timeout — milestones with requireApproval flag pause execution until operator /approve or timeout
    approvalTimeoutMs:       envInt('SYNAPSE_CAMPAIGN_APPROVAL_TIMEOUT_MS', 86400000),   // 24h default timeout for pending approvals (auto-resume with circuit breaker)
    // Max conversation turns before the resolver escalates to the architect
    maxTurnsEscalation:      envInt('SYNAPSE_CAMPAIGN_MAX_TURNS_ESCALATION', 10, 1, 100),
  }),

  // Approval timeout watcher — scans for milestones pending approval > timeout and auto-resumes them
  // Implements circuit breaker pattern to prevent system overload during timeout events
  approvalTimeoutWatcher: Object.freeze({
    scanIntervalMs: envInt('SYNAPSE_APPROVAL_TIMEOUT_SCAN_INTERVAL_MS', 300000), // 5 min scan interval (default)
  }),

  // MCP (Model Context Protocol) server connections
  // Configure external MCP servers for tool discovery and integration
  // Env override: SYNAPSE_MCP_ENABLED, SYNAPSE_MCP_SERVERS (JSON array),
  //               SYNAPSE_MCP_TOOL_TIMEOUT_MS, SYNAPSE_MCP_TOOL_CB_THRESHOLD, SYNAPSE_MCP_TOOL_CB_COOLDOWN_MS,
  //               SYNAPSE_MCP_FALLBACK_ENABLED, SYNAPSE_MCP_FALLBACK_MAX_ATTEMPTS, SYNAPSE_MCP_FALLBACK_TIMEOUT_MS,
  //               SYNAPSE_MCP_FALLBACK_RETRY_MAX, SYNAPSE_MCP_FALLBACK_RETRY_BASE_DELAY_MS, SYNAPSE_MCP_FALLBACK_RETRY_MAX_DELAY_MS
  mcp: Object.freeze({
    enabled: envBool('SYNAPSE_MCP_ENABLED', false),  // default: off (opt-in)
    servers: (() => {
      const envServers = process.env.SYNAPSE_MCP_SERVERS;
      if (envServers) {
        try {
          const parsed = JSON.parse(envServers);
          if (!Array.isArray(parsed)) {
            console.warn('[config] SYNAPSE_MCP_SERVERS must be a JSON array');
            return [];
          }
          return parsed;
        } catch (err) {
          console.warn('[config] Failed to parse SYNAPSE_MCP_SERVERS:', err.message);
          return [];
        }
      }
      // Default: empty array (no MCP servers configured)
      return [];
    })(),
    reconnect: Object.freeze({
      initialDelayMs: envInt('SYNAPSE_MCP_RECONNECT_INITIAL_DELAY_MS', 1000, 100, 60000),  // 1s default
      maxDelayMs:     envInt('SYNAPSE_MCP_RECONNECT_MAX_DELAY_MS', 60000, 1000, 300000),   // 60s default
      multiplier:     envFloat('SYNAPSE_MCP_RECONNECT_MULTIPLIER', 2.0, 1.0, 5.0),         // 2x default
    }),
    // Tool invocation timeout (default 30s, min 1s, max 300s)
    toolInvocationTimeoutMs: envInt('SYNAPSE_MCP_TOOL_TIMEOUT_MS', 30000, 1000, 300000),
    // Per-tool circuit breaker configuration
    toolCircuitBreaker: Object.freeze({
      failureThreshold: envInt('SYNAPSE_MCP_TOOL_CB_THRESHOLD', 3, 1, 20),              // Open breaker after N consecutive failures
      cooldownMs:       envInt('SYNAPSE_MCP_TOOL_CB_COOLDOWN_MS', 60000, 5000, 600000),  // 60s cooldown, min 5s, max 10m
    }),
    // Fallback policy configuration
    fallback: Object.freeze({
      // Global fallback settings
      default: Object.freeze({
        enabled: envBool('SYNAPSE_MCP_FALLBACK_ENABLED', true),
        maxAttempts: envInt('SYNAPSE_MCP_FALLBACK_MAX_ATTEMPTS', 3, 1, 10),
        timeoutMs: envInt('SYNAPSE_MCP_FALLBACK_TIMEOUT_MS', 30000, 1000, 300000),
        retry: Object.freeze({
          enabled: envBool('SYNAPSE_MCP_FALLBACK_RETRY_ENABLED', true),
          maxRetries: envInt('SYNAPSE_MCP_FALLBACK_RETRY_MAX', 2, 0, 5),
          baseDelayMs: envInt('SYNAPSE_MCP_FALLBACK_RETRY_BASE_DELAY_MS', 1000, 100, 10000),
          maxDelayMs: envInt('SYNAPSE_MCP_FALLBACK_RETRY_MAX_DELAY_MS', 10000, 1000, 60000),
          multiplier: envFloat('SYNAPSE_MCP_FALLBACK_RETRY_MULTIPLIER', 2.0, 1.0, 5.0),
          jitterMs: envInt('SYNAPSE_MCP_FALLBACK_RETRY_JITTER_MS', 500, 0, 5000)
        }),
        selection: Object.freeze({
          strategy: envStr('SYNAPSE_MCP_FALLBACK_STRATEGY', 'ranked'),
          diversifyServers: envBool('SYNAPSE_MCP_FALLBACK_DIVERSIFY_SERVERS', true),
          skipOpenCircuits: envBool('SYNAPSE_MCP_FALLBACK_SKIP_OPEN_CIRCUITS', true)
        }),
        triggers: Object.freeze({
          onTimeout: envBool('SYNAPSE_MCP_FALLBACK_ON_TIMEOUT', true),
          onConnectionError: envBool('SYNAPSE_MCP_FALLBACK_ON_CONNECTION_ERROR', true),
          onToolError: envBool('SYNAPSE_MCP_FALLBACK_ON_TOOL_ERROR', true),
          onCircuitOpen: envBool('SYNAPSE_MCP_FALLBACK_ON_CIRCUIT_OPEN', true)
        })
      }),
      // Category-specific policy overrides (loaded from fallback-policy.js defaults)
      categories: {}
    })
  }),

  logging: Object.freeze({
    level: envStr('SYNAPSE_LOG_LEVEL', 'info'),
    file: Object.freeze({
      enabled: process.env.SYNAPSE_LOG_FILE_ENABLED !== 'false',
      directory: envStr('SYNAPSE_LOG_FILE_DIR', process.cwd() + '/.synapse/logs'),
      filename: envStr('SYNAPSE_LOG_FILE_NAME', 'synapse.log'),
      maxSizeBytes: envInt('SYNAPSE_LOG_FILE_MAX_SIZE', 10 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
      maxFiles: envInt('SYNAPSE_LOG_FILE_MAX_FILES', 5, 1, 100),
    }),
    outputTargets: Object.freeze(
      (process.env.SYNAPSE_LOG_OUTPUT_TARGETS || 'console,file').split(',').map(t => t.trim()).filter(Boolean)
    ),
  }),

  tracing: Object.freeze({
    enabled:      process.env.SYNAPSE_TRACING_ENABLED === 'true',               // default: off (opt-in for production)
    endpoint:     envStr('SYNAPSE_TRACING_ENDPOINT', 'http://localhost:4318/v1/traces'),  // OTLP HTTP endpoint
    // Production default: 0.1 (10% sampling, was 1.0)
    samplingRate: envFloat('SYNAPSE_TRACING_SAMPLING_RATE', 0.1, 0, 1),
  }),
  // Phase 1A: Single Authoritative Execution Contract & Shared-Pool K-Slot Arbiter
  executionContract: Object.freeze({
    maxConcurrentPoolSessions: envInt('SYNAPSE_MAX_CONCURRENT_POOL_SESSIONS', 4, 1, 64),
    evictionCooldownMs:        envInt('SYNAPSE_POOL_EVICTION_COOLDOWN_MS', 600_000, 1_000, 86_400_000),
    leaseMs:                   envInt('SYNAPSE_ATTEMPT_LEASE_MS', 720_000, 5_000, 86_400_000),
    // Default 12s leaves headroom inside systemd TimeoutStopSec=30 for
    // teardown, detached worktree salvage, and SQLite WAL checkpoints.
    // Set to 0 in unit tests to skip drain wait instantly.
    shutdownDrainTimeoutMs:    envInt('SYNAPSE_SHUTDOWN_DRAIN_TIMEOUT_MS', 12_000, 0, 85_000),
    // Wait before an operator restart begins teardown. Separate from the limit
    // above, which still governs SIGTERM/SIGINT.
    restartDrainTimeoutMs:     envInt('SYNAPSE_RESTART_DRAIN_TIMEOUT_MS', DEFAULT_RESTART_DRAIN_TIMEOUT_MS, 0, MAX_RESTART_DRAIN_TIMEOUT_MS),
    restartDrainMaxMs:         MAX_RESTART_DRAIN_TIMEOUT_MS,
    poolLimits: Object.freeze(withLocalAliases((() => {
      const localPoolLimit = envInt('SYNAPSE_POOL_LIMIT_LLAMA', 2, 1, 64);
      return {
        'anthropic-shared':       envInt('SYNAPSE_POOL_LIMIT_ANTHROPIC_SHARED', 4, 1, 64),
        'antigravity:gemini':     envInt('SYNAPSE_POOL_LIMIT_ANTIGRAVITY_GEMINI', 4, 1, 64),
        'antigravity:claude-gpt': envInt('SYNAPSE_POOL_LIMIT_ANTIGRAVITY_CLAUDE_GPT', 2, 1, 64),
        'antigravity:argon':      envInt('SYNAPSE_POOL_LIMIT_ANTIGRAVITY_ARGON', 2, 1, 64),
        'local-gpu':              localPoolLimit,
        ollama:                   localPoolLimit,
        llama:                    localPoolLimit,
      };
    })())),
  }),

  // Phase 1A: Per-subtask Git Worktree Transactionality
  worktrees: Object.freeze({
    enabled: envBool('SYNAPSE_WORKTREES_ENABLED', true),
    dirName: normalizeWorktreesDirName(process.env.SYNAPSE_WORKTREES_DIR),
  }),
});

// Validate circuit breaker overrides at startup
validateCircuitBreakerOverrides(config.agents.circuitBreaker.overrides);

// Validate SLA configuration at startup
// Ensures SLA types are known and thresholds are within valid ranges
function validateSlaConfig(slaConfig) {
  const knownTypes = ['latency_p95', 'error_rate', 'hourly_cost'];
  const bounds = {
    thresholdMs: { min: 100, max: 300000 },      // 100ms to 5min
    thresholdPct: { min: 0, max: 100 },          // 0% to 100%
    thresholdUsd: { min: 0.01, max: 10000 },     // $0.01 to $10,000
    windowMinutes: { min: 1, max: 1440 },        // 1min to 24hrs
  };

  const warnings = [];
  const validated = [];

  for (const slaType of knownTypes) {
    const config = slaConfig[slaType];
    if (!config) {
      warnings.push(`Missing SLA configuration for type "${slaType}"`);
      continue;
    }

    const details = [];

    // Validate thresholdMs for latency_p95
    if (slaType === 'latency_p95') {
      if (config.thresholdMs < bounds.thresholdMs.min || config.thresholdMs > bounds.thresholdMs.max) {
        warnings.push(`SLA ${slaType} thresholdMs=${config.thresholdMs} outside bounds [${bounds.thresholdMs.min}, ${bounds.thresholdMs.max}]`);
      }
      if (config.windowMinutes < bounds.windowMinutes.min || config.windowMinutes > bounds.windowMinutes.max) {
        warnings.push(`SLA ${slaType} windowMinutes=${config.windowMinutes} outside bounds [${bounds.windowMinutes.min}, ${bounds.windowMinutes.max}]`);
      }
      details.push(`thresholdMs=${config.thresholdMs}ms, window=${config.windowMinutes}min, enabled=${config.enabled}`);
    }

    // Validate thresholdPct for error_rate
    if (slaType === 'error_rate') {
      if (config.thresholdPct < bounds.thresholdPct.min || config.thresholdPct > bounds.thresholdPct.max) {
        warnings.push(`SLA ${slaType} thresholdPct=${config.thresholdPct} outside bounds [${bounds.thresholdPct.min}, ${bounds.thresholdPct.max}]`);
      }
      if (config.windowMinutes < bounds.windowMinutes.min || config.windowMinutes > bounds.windowMinutes.max) {
        warnings.push(`SLA ${slaType} windowMinutes=${config.windowMinutes} outside bounds [${bounds.windowMinutes.min}, ${bounds.windowMinutes.max}]`);
      }
      details.push(`thresholdPct=${config.thresholdPct}%, window=${config.windowMinutes}min, enabled=${config.enabled}`);
    }

    // Validate thresholdUsd for hourly_cost
    if (slaType === 'hourly_cost') {
      if (config.thresholdUsd < bounds.thresholdUsd.min || config.thresholdUsd > bounds.thresholdUsd.max) {
        warnings.push(`SLA ${slaType} thresholdUsd=${config.thresholdUsd} outside bounds [${bounds.thresholdUsd.min}, ${bounds.thresholdUsd.max}]`);
      }
      details.push(`thresholdUsd=$${config.thresholdUsd}, window=60min, enabled=${config.enabled}`);
    }

    if (details.length > 0) {
      validated.push(`${slaType}: ${details.join(', ')}`);
    }
  }

  // Log warnings
  if (warnings.length > 0) {
    console.warn('[config] SLA configuration validation warnings:');
    for (const warning of warnings) {
      console.warn(`  - ${warning}`);
    }
  }

  // Log validated config
  if (validated.length > 0) {
    console.error('[config] SLA configuration:');
    for (const entry of validated) {
      console.error(`  - ${entry}`);
    }
  }
}

validateSlaConfig(config.sla);

if (config.server.headersTimeoutMs <= config.server.keepAliveTimeoutMs) {
  throw new Error('[config] SYNAPSE_HEADERS_TIMEOUT_MS must be greater than SYNAPSE_KEEP_ALIVE_TIMEOUT_MS');
}

// Merge per-project SLA overrides with global defaults.
// Called by orchestrator when initializing SLAMonitor per project.
//
// projectSla is the `sla` field from a project's config.json, e.g.:
//   { "sla": { "latency_p95": { "thresholdMs": 2000, "enabled": true } } }
//
// Only fields present in projectSla override the global value; omitted
// fields fall back to the global default.  The caller receives a plain
// (non-frozen) object suitable for passing into createSLAMonitor().
//
// Supported per-project fields (all optional):
//   latency_p95:  { thresholdMs, windowMinutes, enabled }
//   error_rate:   { thresholdPct, windowMinutes, enabled }
//   hourly_cost:  { thresholdUsd, enabled }
export function getSlaConfigForProject(projectSla = {}) {
  const global = config.sla;

  function merge(globalCfg, overrides = {}) {
    if (!overrides || typeof overrides !== 'object') return { ...globalCfg };
    return { ...globalCfg, ...overrides };
  }

  return {
    latency_p95: merge(global.latency_p95, projectSla.latency_p95),
    error_rate:  merge(global.error_rate,  projectSla.error_rate),
    hourly_cost: merge(global.hourly_cost, projectSla.hourly_cost),
    intervalMs:  projectSla.intervalMs ?? global.intervalMs,
  };
}

export default config;
