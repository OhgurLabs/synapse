// Structured provider-attempt tracking for subtasks (Bug #24 / v0.2.1-A).
//
// Binary `failedProviders` hard-exclusion locked single-provider projects out
// permanently after one timeout. This module keeps `failedProviders` as a
// backwards-compatible legacy view while making structured capability-failure
// history (`meta.providerAttempts`) the source of truth for soft preference.
// All helpers here are deterministic and side-effect free: they never touch
// disk or mutate their inputs.

import { classifyExitSignal } from './execution-exit.js';

const SANDBOX_CAPACITY_RE = /per-provider limit reached|sandbox[^\n]*(?:capacity|limit reached|pool (?:is )?full|busy)|max concurrent/i;
const DUPLICATE_SPAWN_RE = /duplicate spawn blocked|already has an active process/i;
const BILLING_FAILURE_RE = /payment required|HTTP 402|status(?::| code)? 402|\b402\b.*(?:payment|balance|billing|spending[- ]limit|personal-team-blocked)|balance (?:is )?exhausted|insufficient (?:credits?|balance|funds)|billing (?:hard )?limit|spending[- ]limit|personal-team-blocked/i;
const RATE_LIMIT_FAILURE_RE = /rate.?limit|too many requests|HTTP 429|status(?::| code)? 429|\b429\b.*(?:resource_exhausted|quota|rate)|resource_exhausted|quota.?exhausted|quota exceeded|limit.*exhausted|try again at \d|retry-?after/i;
const SIGTERM_TEXT_RE = /\bSIGTERM\b|exit(?:\s+code)?\s*[:=]?\s*143(?:\s|$|[):,])/i;

// Patterns aligned with classifyCbFailureReason / error classifiers in
// src/orchestrator/agent-interaction.js (kept local so this module remains
// side-effect free and cycle-free with agent-interaction.js).
const AUTH_ERROR_RE = /unauthorized|forbidden|invalid.?(?:token|api.?key|credentials)|\b(?:401|403)\b|oauth.{0,20}(?:expired|invalid)|(?:token|session|credentials?).{0,20}expired|please run .{0,10}\/login|not logged in|authentication failed|permission denied/i;
const CONFIG_ERROR_RE = /ModelNotFoundError|model.?not.?found|Requested entity was not found|invalid model|unknown model|unknown provider|unsupported model|missing.?api.?key|(?:invalid|bad|malformed).{0,15}config|\bENOENT\b|command not found|executable not found|cli not found/i;
const POLICY_ERROR_RE = /policy.?(?:error|violation|blocked|denied|rejected)|(?:blocked|denied|rejected|forbidden) by policy|not permitted|access denied|scope denied|persona.?tampered/i;
const TRANSIENT_ERROR_RE = /service unavailable|overloaded|try again later|\b503\b|upstream request timeout/i;
const TIMEOUT_ERROR_RE = /timed?[\s-]?out|timeout|\bSIGKILL\b|exit (?:124|137)|exceeded.{0,20}(?:wall|deadline)|opencode.{0,40}(?:no response|never produced)/i;
const EMPTY_RESPONSE_RE = /empty (?:response|output|stdout)|no (?:text|content|usable) (?:response|output|content)|0 bytes/i;
const TRANSIENT_STREAM_NETWORK_RE = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_\w+|bad gateway|gateway timeout|502|504)\b|socket hang up|fetch failed|network error|connection (?:reset|closed|refused|dropped|lost|timed?[\s-]?out)|stream (?:ended|closed|aborted|reset|interrupted|error|disconnected)|unexpected end of (?:json|stream|input)/i;

const NON_RETRYABLE_REASONS = new Set([
  'auth_error', 'auth_expired', 'billing', 'rate_limit',
  'config', 'config_error', 'model_not_found', 'cli_not_found',
  'policy', 'policy_error', 'policy_denied', 'policy_violation',
  'permission_denied', 'persona_tampered',
]);

const NON_RETRYABLE_CODES = new Set([
  'ERR_AUTH', 'AUTH_ERROR', 'AUTH_EXPIRED', 'PERMISSION_DENIED',
  'MODEL_NOT_FOUND', 'CONFIG_ERROR', 'ENOENT', 'EACCES', 'EPERM',
  'POLICY_DENIED', 'POLICY_ERROR', 'PERSONA_TAMPERED',
]);

const RETRYABLE_REASONS = new Set([
  'empty_response', 'timeout', 'timed_out', 'transient',
  'network_error', 'stream_error',
]);

const TRANSIENT_CODES = new Set([
  'AGENT_TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED',
  'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

const DEFAULT_SAME_PROVIDER_MAX_RETRIES = 2;
const DEFAULT_SAME_PROVIDER_BACKOFF_MS = Object.freeze([30000, 90000]);

function toIsoTimestamp(at) {
  if (at instanceof Date && !Number.isNaN(at.getTime())) return at.toISOString();
  if (typeof at === 'number' && Number.isFinite(at)) return new Date(at).toISOString();
  if (typeof at === 'string' && at.trim()) {
    const ms = Date.parse(at);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
    return at;
  }
  return new Date().toISOString();
}

function toEpochMs(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof now === 'string' && now.trim()) {
    const ms = Date.parse(now);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

function errorMessage(error) {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    return String(error.message || error.reason || '');
  }
  return '';
}

/**
 * Normalize a subtask's structured provider attempts, migrating legacy
 * `failedProviders` entries into `meta.providerAttempts` without discarding
 * existing structured entries. Returns a fresh plain object; the input is not
 * mutated.
 *
 * Entry shape: { count, lastFailureAt, lastReason, salvaged }
 */
export function normalizeProviderAttempts(subtask) {
  const normalized = {};
  const raw = subtask?.meta?.providerAttempts;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [provider, rawEntry] of Object.entries(raw)) {
      if (!provider) continue;
      const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
      const numericCount = Number(entry.count);
      const count = Number.isFinite(numericCount)
        ? Math.max(0, Math.floor(numericCount))
        : (entry.count === true ? 1 : 0);
      normalized[provider] = {
        ...entry,
        count,
        lastFailureAt: entry.lastFailureAt ?? null,
        lastReason: entry.lastReason ?? null,
        salvaged: Boolean(entry.salvaged),
      };
    }
  }

  const legacy = Array.isArray(subtask?.failedProviders) ? subtask.failedProviders : [];
  for (const provider of legacy) {
    if (typeof provider !== 'string' || !provider.trim()) continue;
    if (!normalized[provider]) {
      normalized[provider] = {
        count: 1,
        lastFailureAt: null,
        lastReason: 'legacy_failed_provider',
        salvaged: false,
      };
    } else if (normalized[provider].count < 1) {
      // A legacy exclusion proves at least one capability failure even when a
      // structured entry was recorded with count 0 (e.g. a salvaged attempt).
      normalized[provider] = { ...normalized[provider], count: 1 };
    }
  }

  return normalized;
}

/**
 * Classify a provider failure as capability (penalizable) or non-capability
 * (infrastructure/capacity/availability/salvage). Non-capability failures must
 * never increment attempt counts or add a provider to `failedProviders`.
 *
 * Returns { capabilityFailure, penalize, reason, category }.
 */
export function classifyProviderFailure({ error, exitInfo, salvaged = false, lastPreservationSha = null } = {}) {
  const msg = errorMessage(error);
  const exit = exitInfo || classifyExitSignal(error);

  if (exit?.isExit143 || SIGTERM_TEXT_RE.test(msg)) {
    return { capabilityFailure: false, penalize: false, reason: 'sigterm', category: 'infra' };
  }
  if (exit?.isExitNull) {
    return { capabilityFailure: false, penalize: false, reason: 'signal_kill', category: 'infra' };
  }
  if (SANDBOX_CAPACITY_RE.test(msg)) {
    return { capabilityFailure: false, penalize: false, reason: 'sandbox_capacity', category: 'capacity' };
  }
  if (DUPLICATE_SPAWN_RE.test(msg)) {
    return { capabilityFailure: false, penalize: false, reason: 'duplicate_spawn', category: 'capacity' };
  }
  if (BILLING_FAILURE_RE.test(msg)) {
    return { capabilityFailure: false, penalize: false, reason: 'billing', category: 'availability' };
  }
  if (RATE_LIMIT_FAILURE_RE.test(msg)) {
    return { capabilityFailure: false, penalize: false, reason: 'rate_limit', category: 'availability' };
  }
  if (salvaged === true || Boolean(lastPreservationSha)) {
    return { capabilityFailure: false, penalize: false, reason: 'salvaged_timeout', category: 'salvage' };
  }

  return { capabilityFailure: true, penalize: true, reason: 'capability_failure', category: 'capability' };
}

/**
 * Record one provider attempt on a subtask without mutating it.
 *
 * Capability failures increment `count`, stamp `lastFailureAt`/`lastReason`,
 * and add the provider to the legacy `failedProviders` array (unless
 * `updateFailedProviders === false`). Non-capability and salvaged failures
 * never increment `count` and never add `failedProviders`; an existing entry is
 * only annotated with the salvage marker/reason.
 *
 * Returns { providerAttempts, failedProviders, recorded, changed, capabilityFailure }.
 */
export function recordProviderAttempt(subtask, provider, {
  capabilityFailure = true,
  reason = null,
  salvaged = false,
  at = Date.now(),
  updateFailedProviders = true,
} = {}) {
  const normalizedProvider = typeof provider === 'string' ? provider.trim() : '';
  const attempts = normalizeProviderAttempts(subtask);
  const failedProviders = Array.isArray(subtask?.failedProviders)
    ? subtask.failedProviders.filter(Boolean)
    : [];

  if (!normalizedProvider) {
    return { providerAttempts: attempts, failedProviders, recorded: false, changed: false, capabilityFailure: false };
  }

  const effectiveCapability = capabilityFailure === true && salvaged !== true;
  const existing = attempts[normalizedProvider] ? { ...attempts[normalizedProvider] } : null;
  let recorded = false;
  let changed = false;

  if (effectiveCapability) {
    const prevCount = existing ? Math.max(0, Number(existing.count) || 0) : 0;
    attempts[normalizedProvider] = {
      ...(existing || {}),
      count: prevCount + 1,
      lastFailureAt: toIsoTimestamp(at),
      lastReason: reason || 'capability_failure',
      salvaged: false,
    };
    recorded = true;
    changed = true;
    if (updateFailedProviders && !failedProviders.includes(normalizedProvider)) {
      failedProviders.push(normalizedProvider);
      changed = true;
    }
  } else if (existing && salvaged) {
    // A salvaged failure annotates an existing entry without penalizing it.
    const next = { ...existing, salvaged: true };
    if (reason) next.lastReason = reason;
    attempts[normalizedProvider] = next;
    changed = true;
  }

  return {
    providerAttempts: attempts,
    failedProviders,
    recorded,
    changed,
    capabilityFailure: effectiveCapability,
  };
}

/**
 * Numeric capability-failure score for one provider on a subtask. Higher means
 * more capability failures; 0 means no penalty. Accepts either a subtask or a
 * normalized attempts map.
 */
export function providerAttemptScore(subtaskOrAttempts, provider) {
  if (typeof provider !== 'string' || !provider.trim()) return 0;
  const key = provider.trim();
  let attempts;
  if (subtaskOrAttempts && typeof subtaskOrAttempts === 'object'
      && (subtaskOrAttempts.meta !== undefined || Array.isArray(subtaskOrAttempts.failedProviders))) {
    attempts = normalizeProviderAttempts(subtaskOrAttempts);
  } else if (subtaskOrAttempts && typeof subtaskOrAttempts === 'object') {
    attempts = subtaskOrAttempts;
  } else {
    attempts = {};
  }
  const entry = attempts[key];
  if (!entry) return 0;
  const count = Number(entry.count);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function resolveAlternateScores(alternateEligible, subtask, provider) {
  if (alternateEligible === true) {
    return [{ provider: null, score: 0 }];
  }
  if (!alternateEligible) return [];
  if (Array.isArray(alternateEligible)) {
    return alternateEligible.map((item) => {
      if (typeof item === 'string') {
        return { provider: item, score: providerAttemptScore(subtask, item) };
      }
      if (item && typeof item === 'object') {
        const p = item.provider || item.providerId || item.id || null;
        const score = Number.isFinite(item.score)
          ? item.score
          : (p && p !== provider ? providerAttemptScore(subtask, p) : 0);
        return { provider: p, score };
      }
      return null;
    }).filter(Boolean);
  }
  if (typeof alternateEligible === 'object') {
    return Object.entries(alternateEligible).map(([key, value]) => {
      if (typeof value === 'number' && Number.isFinite(value)) {
        return { provider: key, score: value };
      }
      if (value && typeof value === 'object') {
        const p = value.provider || key;
        const score = Number.isFinite(value.score)
          ? value.score
          : (value.meta !== undefined || Array.isArray(value.failedProviders)
            ? providerAttemptScore(value, p)
            : providerAttemptScore(subtask, p));
        return { provider: p, score };
      }
      return { provider: key, score: providerAttemptScore(subtask, key) };
    });
  }
  return [];
}

/**
 * Decide whether `provider` should yield a queued subtask to an alternate
 * eligible roster provider with fewer capability failures.
 *
 * - Within the short yield window (default 15s from `lastFailureAt`) and with a
 *   strictly better alternate eligible, yield so the alternate claims first.
 * - After the window, or when no better alternate exists (including the sole
 *   eligible provider on a single-provider project), allow the retry.
 * - `nextRetryAt` in the future keeps the retry blocked by backoff.
 *
 * `alternateEligible` may be a boolean (true = a better alternate exists), an
 * array of provider ids / {provider, score} objects, or a map of provider →
 * score.
 */
export function providerYieldDecision({ subtask, provider, alternateEligible = false, now = Date.now(), yieldMs = 15000 } = {}) {
  const attempts = normalizeProviderAttempts(subtask);
  const key = typeof provider === 'string' ? provider.trim() : '';
  const entry = key ? attempts[key] : null;
  const providerScore = key ? providerAttemptScore(attempts, key) : 0;
  const nowMs = toEpochMs(now);
  const windowMs = Number.isFinite(Number(yieldMs)) && Number(yieldMs) >= 0 ? Number(yieldMs) : 15000;

  const nextRetryRaw = subtask?.nextRetryAt;
  const nextRetryMs = nextRetryRaw ? Date.parse(nextRetryRaw) : NaN;
  if (Number.isFinite(nextRetryMs) && nowMs < nextRetryMs) {
    return {
      yield: true,
      retryAllowed: false,
      reason: 'retry_backoff',
      providerScore,
      alternateScore: null,
      alternateProvider: null,
      nextRetryAt: nextRetryRaw,
    };
  }

  if (!entry || providerScore <= 0) {
    return {
      yield: false,
      retryAllowed: true,
      reason: 'no_capability_failures',
      providerScore,
      alternateScore: null,
      alternateProvider: null,
    };
  }

  const lastFailureMs = entry.lastFailureAt ? Date.parse(entry.lastFailureAt) : NaN;
  const withinWindow = Number.isFinite(lastFailureMs)
    && nowMs >= lastFailureMs
    && (nowMs - lastFailureMs) < windowMs;

  if (withinWindow) {
    const alternates = resolveAlternateScores(alternateEligible, subtask, key)
      .filter(alt => alt.provider !== key);
    const better = alternates.find(alt => alt.score < providerScore);
    if (better) {
      return {
        yield: true,
        retryAllowed: false,
        reason: 'yield_to_alternate',
        providerScore,
        alternateScore: better.score,
        alternateProvider: better.provider,
      };
    }
  }

  return {
    yield: false,
    retryAllowed: true,
    reason: withinWindow ? 'no_better_alternate' : 'yield_window_expired',
    providerScore,
    alternateScore: null,
    alternateProvider: null,
  };
}

/**
 * Return the permanent non-retryable failure category (`auth_error`,
 * `config_error`, or `policy_error`) when an error must skip same-provider
 * retry and park immediately on single-provider rosters. Returns null for
 * transient, unknown, billing, rate-limit, and signal-kill failures.
 */
export function classifyPermanentFailureReason({ error, reason } = {}) {
  const normReason = typeof reason === 'string' ? reason.trim().toLowerCase() : '';
  const errCode = error && typeof error === 'object' && typeof error.code === 'string'
    ? error.code.trim().toUpperCase()
    : '';
  const msg = errorMessage(error);
  const combined = normReason && msg ? `${normReason}: ${msg}` : (msg || normReason);

  if (normReason === 'auth_error' || normReason === 'auth_expired' || normReason === 'permission_denied'
      || errCode === 'ERR_AUTH' || errCode === 'AUTH_ERROR' || errCode === 'AUTH_EXPIRED' || errCode === 'PERMISSION_DENIED'
      || AUTH_ERROR_RE.test(combined)) {
    return 'auth_error';
  }
  if (normReason === 'config' || normReason === 'config_error' || normReason === 'model_not_found' || normReason === 'cli_not_found'
      || errCode === 'MODEL_NOT_FOUND' || errCode === 'CONFIG_ERROR' || errCode === 'ENOENT'
      || CONFIG_ERROR_RE.test(combined)) {
    return 'config_error';
  }
  if (normReason === 'policy' || normReason === 'policy_error' || normReason === 'policy_denied'
      || normReason === 'policy_violation' || normReason === 'persona_tampered'
      || errCode === 'POLICY_DENIED' || errCode === 'POLICY_ERROR' || errCode === 'PERSONA_TAMPERED'
      || POLICY_ERROR_RE.test(combined)) {
    return 'policy_error';
  }
  return null;
}

/**
 * Pure check for whether a subtask execution failure is a transient error
 * eligible for bounded same-provider retry (empty_response, timeout, transient
 * stream/network errors). Permanent auth, billing, config, policy, rate-limit,
 * and signal-kill failures always return false.
 */
export function isTransientRetryableError({ error, reason, exitInfo } = {}) {
  const normReason = typeof reason === 'string' ? reason.trim().toLowerCase() : '';
  const errCode = error && typeof error === 'object' && typeof error.code === 'string'
    ? error.code.trim().toUpperCase()
    : '';
  const msg = errorMessage(error);
  const combined = normReason && msg ? `${normReason}: ${msg}` : (msg || normReason);

  // Permanent/non-retryable classifications take strict precedence over transient text.
  if (NON_RETRYABLE_REASONS.has(normReason)) return false;
  if (NON_RETRYABLE_CODES.has(errCode)) return false;
  if (BILLING_FAILURE_RE.test(combined)) return false;
  if (RATE_LIMIT_FAILURE_RE.test(combined)) return false;
  if (AUTH_ERROR_RE.test(combined)) return false;
  if (CONFIG_ERROR_RE.test(combined)) return false;
  if (POLICY_ERROR_RE.test(combined)) return false;

  // SIGTERM / signal kills are handled by dedicated requeue paths, not retry budget.
  const exit = exitInfo || classifyExitSignal(error);
  if (exit?.isExit143 || exit?.isExitNull || SIGTERM_TEXT_RE.test(msg)) return false;

  if (RETRYABLE_REASONS.has(normReason)) return true;
  if (TRANSIENT_CODES.has(errCode)) return true;
  if (EMPTY_RESPONSE_RE.test(msg)) return true;
  if (TIMEOUT_ERROR_RE.test(msg)) return true;
  if (TRANSIENT_ERROR_RE.test(msg)) return true;
  if (TRANSIENT_STREAM_NETWORK_RE.test(msg)) return true;

  return false;
}

/**
 * Bounded same-provider retry decision for single-provider rosters facing
 * transient execution errors. Tracks attempts on `subtask.meta.sameProviderRetries`
 * and schedules exponential backoff via `nextRetryAt` (default: 30s -> 90s).
 */
export function sameProviderRetryDecision({
  subtask,
  maxRetries = DEFAULT_SAME_PROVIDER_MAX_RETRIES,
  backoffMsList = DEFAULT_SAME_PROVIDER_BACKOFF_MS,
  now = Date.now(),
} = {}) {
  const numericMax = Number(maxRetries);
  const limit = Number.isFinite(numericMax)
    ? Math.max(0, Math.floor(numericMax))
    : DEFAULT_SAME_PROVIDER_MAX_RETRIES;

  const rawSchedule = Array.isArray(backoffMsList)
    ? backoffMsList.map(v => Number(v)).filter(v => Number.isFinite(v) && v >= 0)
    : [];
  const schedule = rawSchedule.length > 0 ? rawSchedule : DEFAULT_SAME_PROVIDER_BACKOFF_MS;

  const prevCountRaw = Number(subtask?.meta?.sameProviderRetries);
  const prevCount = Number.isFinite(prevCountRaw) ? Math.max(0, Math.floor(prevCountRaw)) : 0;

  if (prevCount >= limit) {
    return {
      retry: false,
      outcome: 'exhausted',
      sameProviderRetries: prevCount,
      maxRetries: limit,
      backoffMs: 0,
      lastRetryAt: null,
      nextRetryAt: null,
      reason: 'same_provider_retries_exhausted',
    };
  }

  const sameProviderRetries = prevCount + 1;
  const backoffIdx = Math.min(sameProviderRetries - 1, schedule.length - 1);
  const backoffMs = Math.floor(schedule[backoffIdx]);
  const nowMs = toEpochMs(now);
  const lastRetryAt = new Date(nowMs).toISOString();
  const nextRetryAt = new Date(nowMs + backoffMs).toISOString();

  return {
    retry: true,
    outcome: 'retry',
    sameProviderRetries,
    maxRetries: limit,
    backoffMs,
    lastRetryAt,
    nextRetryAt,
    reason: 'same_provider_retry',
  };
}
