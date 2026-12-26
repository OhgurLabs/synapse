/**
 * Self-audit telemetry harvester and secret-redacting snapshot module.
 *
 * Design decisions:
 * - A08: Zero secrets in snapshots, logs, error messages, or diff excerpts.
 * - A11: Read-only runtime vs worktree separation (runtimeGuardrails section).
 * - A18: Preserve active task.type === 'daemon' tasks during orphan scans.
 *
 * This module is strictly read-only and deterministic when given an explicit clock.
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { redactSensitive } from '../logger.js';
import { runRuntimeGuardrails } from './runtime-guardrails.js';

export const SELF_AUDIT_SCHEMA_VERSION = 1;
export const REDACTED_MARKER = '[REDACTED]';

// Ordered from most-specific to least-specific to prevent partial leaks.
// Complements redactSensitive() from src/logger.js with SECRET_PATTERNS concepts
// from src/orchestrator/code-validation.js plus multi-line PEM and auth header patterns.
export const AUDIT_SECRET_PATTERNS = Object.freeze([
  // Closed PEM private key blocks (handles optional git diff +/-/space line prefixes)
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // Truncated/unclosed PEM private key headers plus any following base64 key lines
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\r\n]+[+\- ]?[A-Za-z0-9+/=]{16,})*/g,
  // Provider / platform tokens (matches code-validation.js SECRET_PATTERNS + broader coverage)
  /sk-ant-[a-zA-Z0-9\-_]{20,}/g,
  /sk-proj-[a-zA-Z0-9\-_]{20,}/g,
  /sk-[a-zA-Z0-9\-_]{20,}/g,
  /AIzaSy[a-zA-Z0-9\-_]{33}/g,
  /AIza[a-zA-Z0-9\-_]{35}/g,
  /gh[pousr]_[a-zA-Z0-9]{36,}/g,
  /github_pat_[a-zA-Z0-9_]{22,}/g,
  /xox[bpors]-[a-zA-Z0-9\-]+/g,
  // HTTP Authorization headers (Bearer, Basic, Token, etc.)
  /(Authorization["']?\s*[:=]\s*["']?(?:Bearer|Basic|Token|Digest)\s+)[^\s"',;\r\n]+/gi,
  // Standalone Bearer / Basic token strings
  /\b(Bearer\s+)[a-zA-Z0-9\-_.~+/]+=*/gi,
  /\b(Basic\s+)[A-Za-z0-9+/]{8,}={0,2}/gi,
  // Cookie / Set-Cookie headers
  /((?:Set-)?Cookie["']?\s*[:=]\s*["']?)[^"'\r\n]+/gi,
  // URL userinfo credentials (scheme with username and password before @host)
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^:\s/'"@]+:)[^@\s/'"]+(@)/gi,
]);

// Matches inline quoted or unquoted assignments for sensitive field names,
// including JSON ("api_key": "..."), JS/TS (const password = '...'), and logfmt (token=...).
// No overlapping prefix quantifier before the alternation so matching stays linear (no ReDoS).
const SENSITIVE_ASSIGNMENT_RE =
  /(["']?(?:password|passwd|pwd|passphrase|secret|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|jwt[_-]?token|bearer[_-]?token|session[_-]?token|client[_-]?secret|signing[_-]?key|encryption[_-]?key|master[_-]?key|webhook[_-]?secret|credentials?|authorization|cookie|token)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&|}'")\]]+)/gi;

// Matches .env-style uppercase KEY=value lines (quoted or unquoted), with optional
// git diff prefix (+, -, or leading spaces) and optional shell `export ` prefix.
const ENV_LINE_RE =
  /^([ \t]*(?:[+-][ \t]*)?(?:export[ \t]+)?)([A-Z][A-Z0-9_]{1,})([ \t]*=[ \t]*)(.+)$/gm;

// Normalized snake_case key matching for recursive object redaction.
const SENSITIVE_KEY_NAME_RE =
  /(?:^|_)(?:password|passwd|pwd|passphrase|secret|apikey|api_key|private_key|access_key|auth_token|access_token|refresh_token|id_token|jwt_token|bearer_token|session_token|client_secret|signing_key|encryption_key|master_key|webhook_secret|credential|credentials|authorization|cookie|set_cookie|bearer|dsn|token)(?:$|_)|(?:^|_)pass$/;

const SENSITIVE_ENV_KEY_SUFFIX_RE =
  /(?:_KEY|_TOKEN|_SECRET|_PASSWORD|_PASS|_PASSWD|_PWD|_AUTH|_CREDENTIAL|_CREDENTIALS|_DSN|_COOKIE|_BEARER|_PASSPHRASE)$/;

const URL_CREDENTIALS_RE = /^[a-z][a-z0-9+.-]*:\/\/[^:\s/'"@]+:[^@\s/'"]+@/i;

function normalizeKeyForCheck(key) {
  return String(key || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s.-]+/g, '_')
    .toLowerCase();
}

/**
 * Return true when an object or environment variable key is likely to hold a secret.
 * @param {string} key
 * @returns {boolean}
 */
export function isSensitiveKey(key) {
  const raw = String(key || '').trim();
  if (!raw) return false;
  const upper = raw.toUpperCase();
  if (upper === 'KEY' || SENSITIVE_ENV_KEY_SUFFIX_RE.test(upper)) {
    return true;
  }
  const normalized = normalizeKeyForCheck(raw);
  return SENSITIVE_KEY_NAME_RE.test(normalized);
}

/**
 * Extract literal secret values from an environment map (e.g. process.env or mock env)
 * so exact occurrences can be scrubbed even if they appear unlabelled in logs or diffs.
 * Ignores very short strings (< 4 chars) to avoid corrupting benign output.
 * @param {Record<string, unknown> | null | undefined} env
 * @returns {string[]} Sorted longest-first list of unique secret literals
 */
export function extractSensitiveEnvValues(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return [];
  const secrets = new Set();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length < 4) continue;
    if (isSensitiveKey(key) || URL_CREDENTIALS_RE.test(trimmed)) {
      secrets.add(value);
      secrets.add(trimmed);
    }
  }
  return Array.from(secrets).sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}

function buildSecretList(options = {}) {
  const combined = new Set();
  const addAll = (list) => {
    for (const s of list) {
      if (typeof s === 'string' && s.length >= 4) combined.add(s);
    }
  };
  if (Array.isArray(options.knownSecrets)) {
    addAll(options.knownSecrets);
  }
  if (options.env && typeof options.env === 'object') {
    addAll(extractSensitiveEnvValues(options.env));
  }
  if (options.includeProcessEnv !== false && typeof process !== 'undefined' && process?.env) {
    addAll(extractSensitiveEnvValues(process.env));
  }
  return Array.from(combined).sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}

function replaceQuotedOrRaw(prefix, match) {
  const valuePart = match.slice(prefix.length);
  if (valuePart.startsWith('"') && valuePart.endsWith('"')) {
    return `${prefix}"${REDACTED_MARKER}"`;
  }
  if (valuePart.startsWith("'") && valuePart.endsWith("'")) {
    return `${prefix}'${REDACTED_MARKER}'`;
  }
  return `${prefix}${REDACTED_MARKER}`;
}

/**
 * Scrub secrets, API keys, Bearer/Basic tokens, PEM private keys, URL credentials,
 * sensitive inline assignments, and .env KEY=value lines from a string.
 * Reuses redactSensitive() from src/logger.js.
 *
 * @param {string} input
 * @param {{ env?: Record<string, unknown>, knownSecrets?: string[], includeProcessEnv?: boolean }} [options]
 * @returns {string}
 */
export function scrubEnvAndSecrets(input, options = {}) {
  if (typeof input !== 'string' || input.length === 0) return input;

  // 1. Scrub multi-line PEM blocks first so logger/line rules do not leave key bodies behind.
  let out = input
    .replace(AUDIT_SECRET_PATTERNS[0], REDACTED_MARKER)
    .replace(AUDIT_SECRET_PATTERNS[1], REDACTED_MARKER);

  // 2. Reuse src/logger.js redactSensitive for shared credential patterns.
  out = redactSensitive(out);

  // 3. Apply remaining structured secret patterns (code-validation.js concepts, headers, URLs).
  for (let i = 2; i < AUDIT_SECRET_PATTERNS.length; i++) {
    const pattern = AUDIT_SECRET_PATTERNS[i];
    if (pattern.source.startsWith('(Authorization')) {
      out = out.replace(pattern, `$1${REDACTED_MARKER}`);
    } else if (pattern.source.startsWith('\\b(Bearer') || pattern.source.startsWith('\\b(Basic')) {
      out = out.replace(pattern, `$1${REDACTED_MARKER}`);
    } else if (pattern.source.startsWith('((?:Set-)?Cookie')) {
      out = out.replace(pattern, `$1${REDACTED_MARKER}`);
    } else if (pattern.source.startsWith('(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\\/\\/')) {
      out = out.replace(pattern, `$1${REDACTED_MARKER}$2`);
    } else {
      out = out.replace(pattern, REDACTED_MARKER);
    }
  }

  // 4. Scrub inline quoted/unquoted sensitive assignments (JSON, JS/TS, logfmt).
  out = out.replace(SENSITIVE_ASSIGNMENT_RE, (match, prefix) => replaceQuotedOrRaw(prefix, match));

  // 5. Scrub .env KEY=value lines (quoted and unquoted, with optional diff prefix / export).
  out = out.replace(ENV_LINE_RE, (match, leading, key, eq) => {
    const rawValue = match.slice(leading.length + key.length + eq.length);
    if (rawValue.trim().length === 0) return match;
    return `${leading}${key}${eq}${REDACTED_MARKER}`;
  });

  // 6. Scrub any known literal secret values extracted from env maps.
  const knownSecrets = options._resolvedSecrets || buildSecretList(options);
  for (const secret of knownSecrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join(REDACTED_MARKER);
    }
  }

  return out;
}

/**
 * Recursively redact secrets and deterministically sort object keys.
 * Handles strings, arrays, plain objects, Error instances, Dates, Maps, Sets, and cycles.
 *
 * @param {unknown} value
 * @param {{ env?: Record<string, unknown>, knownSecrets?: string[], includeProcessEnv?: boolean, redactAllValues?: boolean }} [options]
 * @returns {unknown}
 */
export function redactAuditValue(value, options = {}) {
  const resolvedSecrets = options._resolvedSecrets || buildSecretList(options);
  const ctxOptions = { ...options, _resolvedSecrets: resolvedSecrets };
  const active = new WeakSet();

  function walk(node, keyName, forceRedactValues) {
    if (node === null || node === undefined) return node;

    if (typeof node === 'string') {
      if (forceRedactValues) return REDACTED_MARKER;
      if (keyName !== null && isSensitiveKey(keyName) && node.trim().length > 0) {
        return REDACTED_MARKER;
      }
      return scrubEnvAndSecrets(node, ctxOptions);
    }

    if (typeof node === 'number' || typeof node === 'boolean') {
      if (forceRedactValues) return REDACTED_MARKER;
      if (keyName !== null && isSensitiveKey(keyName)) {
        // Avoid redacting numeric counters like totalTokens while protecting non-count secrets.
        const norm = normalizeKeyForCheck(keyName);
        if (norm !== 'token' && !norm.endsWith('_count') && !norm.startsWith('total_')) {
          return REDACTED_MARKER;
        }
      }
      return node;
    }

    if (typeof node === 'bigint') {
      return forceRedactValues ? REDACTED_MARKER : node.toString();
    }

    if (node instanceof Date) {
      return Number.isNaN(node.getTime()) ? 'Invalid Date' : node.toISOString();
    }

    if (node instanceof RegExp) {
      return node.toString();
    }

    if (typeof node !== 'object') {
      return String(node);
    }

    if (active.has(node)) {
      return '[CIRCULAR]';
    }
    active.add(node);

    try {
      if (node instanceof Error) {
        const errObj = {
          code: node.code !== undefined ? walk(node.code, 'code', false) : null,
          message: walk(node.message || '', 'message', false),
          name: walk(node.name || 'Error', 'name', false),
          stack: typeof node.stack === 'string' ? walk(node.stack, 'stack', false) : null,
        };
        return errObj;
      }

      if (Array.isArray(node)) {
        return node.map((item) => walk(item, null, forceRedactValues));
      }

      if (node instanceof Set) {
        return Array.from(node).map((item) => walk(item, null, forceRedactValues));
      }

      const entries = node instanceof Map
        ? Array.from(node.entries()).map(([k, v]) => [String(k), v])
        : Object.entries(node);

      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

      const out = {};
      for (const [k, v] of entries) {
        if (v === undefined) continue;
        const safeKey = scrubEnvAndSecrets(k, ctxOptions);
        const childForceRedact = forceRedactValues || k === 'env' || k === 'rawEnv';
        // Never emit raw values from env maps; keep sorted keys with redacted markers.
        if (k === 'env' || k === 'rawEnv') {
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            out[safeKey] = walk(v, k, true);
          } else {
            out[safeKey] = walk(v, k, false);
          }
          continue;
        }
        out[safeKey] = walk(v, k, childForceRedact);
      }
      return out;
    } finally {
      active.delete(node);
    }
  }

  return walk(value, null, Boolean(options.redactAllValues));
}

/**
 * Recursively sort plain object keys for deterministic JSON serialization.
 * @param {unknown} value
 * @returns {unknown}
 */
export function sortObjectKeysDeep(value) {
  const active = new WeakSet();

  function walk(node) {
    if (node === null || typeof node !== 'object') return node;
    if (node instanceof Date || node instanceof RegExp) return node;
    if (active.has(node)) return '[CIRCULAR]';
    active.add(node);
    try {
      if (Array.isArray(node)) return node.map(walk);
      const keys = Object.keys(node).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const out = {};
      for (const k of keys) {
        if (node[k] === undefined) continue;
        out[k] = walk(node[k]);
      }
      return out;
    } finally {
      active.delete(node);
    }
  }

  return walk(value);
}

/**
 * Resolve an injectable clock/timestamp option into an ISO-8601 UTC string.
 * @param {Date | number | string | (() => Date | number | string) | undefined} nowOption
 * @returns {string}
 */
export function resolveCollectedAt(nowOption) {
  const raw = typeof nowOption === 'function' ? nowOption() : nowOption;
  if (raw === undefined || raw === null) {
    return new Date().toISOString();
  }
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? new Date(0).toISOString() : raw.toISOString();
  }
  if (typeof raw === 'number' || typeof raw === 'string') {
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
  }
  return new Date().toISOString();
}

/**
 * Helper to construct a standardized unavailable signal section.
 * Never fabricates zeros when a source or probe is absent or fails.
 * @param {string} reason
 */
export function makeUnavailableSection(reason) {
  return {
    reason: String(reason || 'unavailable'),
    status: 'unavailable',
    value: null,
  };
}

/**
 * Helper to construct a standardized available signal section.
 * @param {unknown} value
 */
export function makeOkSection(value) {
  return {
    status: 'ok',
    value,
  };
}

const DEFAULT_SPIKE_SAMPLE_LIMIT = 5;
const DEFAULT_MAX_SAMPLE_LENGTH = 300;
const DEFAULT_ANOMALY_HISTORY_LIMIT = 100;
const MAX_ANOMALY_HISTORY_LIMIT = 500;
const DEFAULT_GIT_TIMEOUT_MS = 5000;
const DEFAULT_GIT_MAX_BUFFER = 10 * 1024 * 1024;
const DEFAULT_MAX_CHANGED_FILES = 100;
const DEFAULT_MAX_DIFF_LINES = 120;
const DEFAULT_MAX_DIFF_CHARS = 4096;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._~^/@:+-]+$/;

// Patterns aligned with src/orchestrator/lifecycle.js log messages without modifying lifecycle.js.
const SPIKE_ERROR_RE =
  /(?:^|[\s\[{"'])(?:ERROR|FATAL)(?:[\s\]},"':=]|$)|"level"\s*:\s*"(?:error|fatal)"|\blevel\s*=\s*(?:error|fatal)\b/m;
const SPIKE_ERROR_LEVEL_RE = /"level"\s*:\s*"(?:error|fatal)"|\blevel\s*=\s*(?:error|fatal)\b/i;
const SPIKE_SUBTASK_FAILED_RE = /\bsubtask[-_ ]failed\b/i;
const SPIKE_P0_HARD_STOP_RE = /\bp0[-_ ]hard[-_ ]stop\b/i;
const SPIKE_FALSE_COOLDOWN_RE =
  /\b(?:false|spurious|mistaken)[-_ ]cooldown\b|cooldown[^\r\n]{0,40}false[-_ ]?positive/i;
const FALSE_COOLDOWN_REASON_RE =
  /^(?:false|spurious|mistaken)[-_ ]?(?:cooldown|positive)$|\b(?:false[-_ ]cooldown|sigterm|signal_kill|pool_busy|sandbox_capacity|duplicate_spawn)\b/i;

function compareLex(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function formatErrorMessage(err, ctxOptions) {
  const raw = err instanceof Error ? err.message || err.name : String(err ?? 'unknown_error');
  const scrubbed = scrubEnvAndSecrets(raw, ctxOptions);
  return scrubbed.length > DEFAULT_MAX_SAMPLE_LENGTH
    ? `${scrubbed.slice(0, DEFAULT_MAX_SAMPLE_LENGTH)}...`
    : scrubbed;
}

function redactAndBoundSample(raw, ctxOptions) {
  const str = typeof raw === 'string' ? raw : safeSerializeCompact(raw);
  // Redact before truncating so partial tokens cannot evade secret patterns.
  const scrubbed = scrubEnvAndSecrets(str, ctxOptions);
  return scrubbed.length > DEFAULT_MAX_SAMPLE_LENGTH
    ? `${scrubbed.slice(0, DEFAULT_MAX_SAMPLE_LENGTH)}...`
    : scrubbed;
}

function safeSerializeCompact(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value ?? '');
  }
}

function parseTimestampMs(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : Number.NaN;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return Date.parse(value);
  }
  return Number.NaN;
}

function resolveNowMs(nowOption) {
  const raw = typeof nowOption === 'function' ? nowOption() : nowOption;
  if (raw === undefined || raw === null) return Date.now();
  const parsed = parseTimestampMs(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pushSample(list, value, limit) {
  if (limit <= 0 || list.length >= limit) return;
  list.push(value);
}

function extractEntryText(entry) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return String(entry ?? '');
  const parts = [];
  for (const field of ['level', 'severity', 'type', 'event', 'name', 'status', 'message', 'msg', 'error', 'reason', 'detail', 'pattern', 'clearedReason', 'cleared_reason']) {
    if (entry[field] !== undefined && entry[field] !== null) {
      parts.push(typeof entry[field] === 'string' ? entry[field] : safeSerializeCompact(entry[field]));
    }
  }
  if (entry.payload && typeof entry.payload === 'object') {
    for (const field of ['status', 'error', 'reason', 'message', 'type']) {
      if (entry.payload[field] !== undefined && entry.payload[field] !== null) {
        parts.push(String(entry.payload[field]));
      }
    }
  }
  return parts.join(' ');
}

function classifySpikeEntry(entry, sourceKind) {
  const matches = {
    error: false,
    falseCooldown: false,
    p0HardStop: false,
    subtaskFailed: false,
  };

  const text = extractEntryText(entry);
  const obj = entry && typeof entry === 'object' ? entry : null;
  const level = String(obj?.level ?? obj?.severity ?? '').toLowerCase();
  const type = String(obj?.type ?? obj?.event ?? '').toLowerCase();
  const status = String(obj?.status ?? obj?.payload?.status ?? '').toLowerCase();

  if (
    level === 'error' ||
    level === 'fatal' ||
    type === 'error' ||
    type.endsWith(':error') ||
    type.endsWith('_error') ||
    SPIKE_ERROR_RE.test(text) ||
    SPIKE_ERROR_LEVEL_RE.test(text)
  ) {
    matches.error = true;
  }

  if (
    SPIKE_SUBTASK_FAILED_RE.test(text) ||
    type === 'subtask:failed' ||
    type === 'subtask_failed' ||
    type === 'subtask-failed' ||
    (status === 'failed' && (obj?.subtaskId || obj?.payload?.subtaskId || type.includes('subtask')))
  ) {
    matches.subtaskFailed = true;
  }

  if (
    SPIKE_P0_HARD_STOP_RE.test(text) ||
    type === 'p0_hard_stop' ||
    type === 'p0-hard-stop' ||
    type === 'p0:hard_stop' ||
    obj?.reason === 'p0_hard_stop' ||
    obj?.failureReason === 'p0_hard_stop'
  ) {
    matches.p0HardStop = true;
  }

  if (SPIKE_FALSE_COOLDOWN_RE.test(text)) {
    matches.falseCooldown = true;
  } else if (obj) {
    if (
      obj.falseCooldown === true ||
      obj.false_cooldown === true ||
      obj.wasFalse === true ||
      obj.classification === 'false_cooldown' ||
      obj.reason === 'false_cooldown'
    ) {
      matches.falseCooldown = true;
    } else if (sourceKind === 'cooldowns' || type.includes('cooldown')) {
      const resolution = String(
        obj.clearedReason ?? obj.cleared_reason ?? obj.resolution ?? obj.error ?? '',
      );
      if (resolution && FALSE_COOLDOWN_REASON_RE.test(resolution)) {
        matches.falseCooldown = true;
      }
    }
  }

  return matches;
}

function normalizeSourceList(raw, sourceKind) {
  if (raw === undefined || raw === null) return null;
  if (sourceKind === 'logs' && typeof raw === 'string') {
    return raw
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
  }
  if (Array.isArray(raw)) return raw;
  if (raw instanceof Map) {
    return Array.from(raw.entries()).map(([key, val]) =>
      val && typeof val === 'object' && !Array.isArray(val) ? { key, ...val } : { key, value: val },
    );
  }
  if (raw instanceof Set) return Array.from(raw);
  if (sourceKind === 'cooldowns' && typeof raw === 'object') {
    return Object.entries(raw)
      .sort(([a], [b]) => compareLex(a, b))
      .map(([key, val]) =>
        val && typeof val === 'object' && !Array.isArray(val) ? { key, ...val } : { key, value: val },
      );
  }
  throw new TypeError(`Invalid ${sourceKind} source: expected array or compatible collection`);
}

/**
 * Harvest spike counts for ERROR, Subtask failed, P0 hard stop, and false-cooldown
 * signals from provided read-only log/event/cooldown sources.
 *
 * @param {object} [options]
 * @param {string | Array<string | object> | (() => string | Array<string | object>)} [options.logs]
 * @param {Array<string | object> | (() => Array<string | object>)} [options.events]
 * @param {Array<object> | Map<string, object> | Record<string, object> | (() => unknown)} [options.cooldowns]
 * @param {number} [options.spikeSampleLimit=5]
 * @param {object} [ctxOptions] - Secret redaction context options
 */
export async function harvestSpikes(options = {}, ctxOptions = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const sourceSpecs = [
    ['cooldowns', opts.cooldowns],
    ['events', opts.events],
    ['logs', opts.logs],
  ].filter(([, src]) => src !== undefined && src !== null);

  if (sourceSpecs.length === 0) {
    return makeUnavailableSection('missing_telemetry_sources');
  }

  const rawLimit = opts.spikeSampleLimit ?? DEFAULT_SPIKE_SAMPLE_LIMIT;
  const sampleLimit = Number.isFinite(rawLimit) && rawLimit >= 0
    ? Math.floor(rawLimit)
    : DEFAULT_SPIKE_SAMPLE_LIMIT;

  const counts = {
    error: 0,
    falseCooldown: 0,
    p0HardStop: 0,
    subtaskFailed: 0,
  };
  const samples = {
    error: [],
    falseCooldown: [],
    p0HardStop: [],
    subtaskFailed: [],
  };
  const sourceErrors = [];
  const sourcesProvided = [];
  let entriesScanned = 0;
  let totalSignals = 0;
  let succeededCount = 0;

  for (const [sourceKind, source] of sourceSpecs) {
    sourcesProvided.push(sourceKind);
    try {
      const resolved = typeof source === 'function' ? await source() : source;
      if (resolved === undefined || resolved === null) {
        sourceErrors.push({
          reason: `${sourceKind}_returned_empty`,
          source: sourceKind,
        });
        continue;
      }
      const list = normalizeSourceList(resolved, sourceKind);
      if (list === null) {
        sourceErrors.push({
          reason: `${sourceKind}_returned_empty`,
          source: sourceKind,
        });
        continue;
      }
      succeededCount++;
      for (const entry of list) {
        if (entry === undefined || entry === null) continue;
        entriesScanned++;
        const m = classifySpikeEntry(entry, sourceKind);
        let matchedAny = false;
        if (m.error) {
          counts.error++;
          matchedAny = true;
          pushSample(samples.error, redactAndBoundSample(entry, ctxOptions), sampleLimit);
        }
        if (m.falseCooldown) {
          counts.falseCooldown++;
          matchedAny = true;
          pushSample(samples.falseCooldown, redactAndBoundSample(entry, ctxOptions), sampleLimit);
        }
        if (m.p0HardStop) {
          counts.p0HardStop++;
          matchedAny = true;
          pushSample(samples.p0HardStop, redactAndBoundSample(entry, ctxOptions), sampleLimit);
        }
        if (m.subtaskFailed) {
          counts.subtaskFailed++;
          matchedAny = true;
          pushSample(samples.subtaskFailed, redactAndBoundSample(entry, ctxOptions), sampleLimit);
        }
        if (matchedAny) totalSignals++;
      }
    } catch (err) {
      sourceErrors.push({
        reason: formatErrorMessage(err, ctxOptions),
        source: sourceKind,
      });
    }
  }

  if (succeededCount === 0) {
    const firstErr = sourceErrors[0]?.reason || 'telemetry_source_error';
    return makeUnavailableSection(`telemetry_source_error: ${firstErr}`);
  }

  sourceErrors.sort((a, b) => compareLex(a.source, b.source) || compareLex(a.reason, b.reason));
  sourcesProvided.sort(compareLex);

  return makeOkSection({
    counts,
    entriesScanned,
    samples,
    sourceErrors,
    sourcesProvided,
    totalSignals,
  });
}

/**
 * Scan tasks for stuck/orphaned executing or claimed subtasks.
 * Explicitly skips `task.type === 'daemon'` (matching execution-contract.js line 1165, A18).
 *
 * @param {object} [options]
 * @param {Array<object> | (() => Array<object> | Promise<Array<object>>)} [options.tasks]
 * @param {object} [options.executionContract]
 * @param {(attemptId: string | null, subtask: object, task: object) => boolean | Promise<boolean>} [options.isAttemptLive]
 * @param {Iterable<string>} [options.activeAttemptIds]
 * @param {number} [options.leaseMs]
 * @param {Date | number | string | (() => Date | number | string)} [options.now]
 * @param {object} [ctxOptions]
 */
export async function harvestStuckSubtasks(options = {}, ctxOptions = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.tasks === undefined || opts.tasks === null) {
    return makeUnavailableSection('missing_tasks_source');
  }

  let tasks;
  try {
    tasks = typeof opts.tasks === 'function' ? await opts.tasks() : opts.tasks;
  } catch (err) {
    return makeUnavailableSection(`tasks_source_error: ${formatErrorMessage(err, ctxOptions)}`);
  }

  if (!Array.isArray(tasks)) {
    return makeUnavailableSection('invalid_tasks_source: expected array');
  }

  const nowMs = resolveNowMs(opts.now);
  const leaseMs = Number.isFinite(opts.leaseMs) && opts.leaseMs > 0 ? opts.leaseMs : null;
  const executionContract = opts.executionContract || null;
  const isAttemptLiveFn = typeof opts.isAttemptLive === 'function' ? opts.isAttemptLive : null;

  const activeIds = new Set();
  if (opts.activeAttemptIds && typeof opts.activeAttemptIds[Symbol.iterator] === 'function') {
    for (const id of opts.activeAttemptIds) {
      if (typeof id === 'string' && id.trim()) activeIds.add(id.trim());
    }
  }

  let scannedTasks = 0;
  let scannedSubtasks = 0;
  let skippedDaemonTasks = 0;
  const items = [];

  for (const task of tasks) {
    if (!task) continue;
    // CRITICAL (A18): explicitly skip daemon tasks (matching execution-contract.js line 1165)
    if (task.type === 'daemon') {
      skippedDaemonTasks++;
      continue;
    }
    if (task.status !== 'executing') continue;
    scannedTasks++;

    const subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
    for (const st of subtasks) {
      if (!st || (st.status !== 'executing' && st.status !== 'claimed')) continue;
      scannedSubtasks++;

      const attemptId = st.meta?.attemptId || null;
      const worktreePath = st.meta?.worktreePath || null;
      const subtaskBranch = st.meta?.subtaskBranch || null;

      let live = false;
      let orphanReason = 'missing_lease';

      if (isAttemptLiveFn) {
        try {
          live = Boolean(await isAttemptLiveFn(attemptId, st, task));
        } catch (err) {
          return makeUnavailableSection(
            `attempt_liveness_error: ${formatErrorMessage(err, ctxOptions)}`,
          );
        }
        if (!live) orphanReason = 'attempt_not_live';
      } else if (executionContract && typeof executionContract.isAttemptLive === 'function') {
        try {
          live = Boolean(
            executionContract.isAttemptLive(
              attemptId,
              leaseMs !== null ? { leaseMs, now: nowMs } : { now: nowMs },
            ),
          );
        } catch (err) {
          return makeUnavailableSection(
            `attempt_liveness_error: ${formatErrorMessage(err, ctxOptions)}`,
          );
        }
        if (!live) orphanReason = 'attempt_not_live';
      } else if (st.claimedUntil !== undefined && st.claimedUntil !== null && st.claimedUntil !== '') {
        const claimedUntilMs = parseTimestampMs(st.claimedUntil);
        if (!Number.isFinite(claimedUntilMs)) {
          live = false;
          orphanReason = 'invalid_claimed_until';
        } else {
          live = nowMs <= claimedUntilMs;
          if (!live) orphanReason = 'lease_expired';
        }
      } else if (activeIds.size > 0 && attemptId) {
        live = activeIds.has(attemptId);
        if (!live) orphanReason = 'attempt_not_live';
      } else if (leaseMs !== null) {
        const startedMs = parseTimestampMs(st.startedAt ?? st.claimedAt ?? st.updatedAt);
        if (Number.isFinite(startedMs)) {
          live = nowMs - startedMs <= leaseMs;
          if (!live) orphanReason = 'lease_timeout';
        }
      }

      if (live) continue;

      items.push({
        agentId: st.agentId || st.assignee || st.owner || null,
        attemptId,
        claimedUntil: st.claimedUntil || null,
        projectId: task.project || task.projectId || null,
        reason: orphanReason,
        status: st.status,
        subtaskBranch,
        subtaskId: st.id || null,
        taskId: task.id || null,
        taskType: task.type || null,
        worktreePath,
      });
    }
  }

  items.sort(
    (a, b) =>
      compareLex(a.taskId, b.taskId) ||
      compareLex(a.subtaskId, b.subtaskId) ||
      compareLex(a.attemptId, b.attemptId),
  );

  return makeOkSection({
    count: items.length,
    items,
    scannedSubtasks,
    scannedTasks,
    skippedDaemonTasks,
  });
}

function normalizeAnomalyEntry(entry, ctxOptions) {
  if (!entry || typeof entry !== 'object') return null;
  const rawSuccess = Number.isFinite(entry.rollingSuccessRate)
    ? entry.rollingSuccessRate
    : Number.isFinite(entry.rollingRate)
      ? entry.rollingRate
      : null;
  const rollingSuccessRate = rawSuccess !== null ? Number(rawSuccess.toFixed(6)) : null;
  const rollingFailureRate =
    rollingSuccessRate !== null && rollingSuccessRate >= 0 && rollingSuccessRate <= 1
      ? Number((1 - rollingSuccessRate).toFixed(6))
      : null;
  const threshold = Number.isFinite(entry.threshold) ? Number(entry.threshold.toFixed(6)) : null;
  const detail =
    typeof entry.detail === 'string'
      ? redactAndBoundSample(entry.detail, ctxOptions)
      : null;

  return {
    agentId: entry.agentId ?? null,
    condition: entry.condition ?? null,
    detail,
    dispatchCount: Number.isFinite(entry.dispatchCount) ? entry.dispatchCount : null,
    firedAt: entry.firedAt ?? entry.timestamp ?? null,
    resolvedAt: entry.resolvedAt ?? null,
    rollingFailureRate,
    rollingSuccessRate,
    severity: entry.severity ?? null,
    taskCategory: entry.taskCategory ?? null,
    threshold,
    type: entry.type ?? null,
    windowSize: Number.isFinite(entry.windowSize) ? entry.windowSize : null,
  };
}

function compareAnomalyEntries(a, b) {
  return (
    compareLex(a.firedAt, b.firedAt) ||
    compareLex(a.agentId, b.agentId) ||
    compareLex(a.taskCategory, b.taskCategory) ||
    compareLex(a.type, b.type) ||
    compareLex(a.severity, b.severity)
  );
}

/**
 * Harvest rolling failure anomalies from injected detector and/or history store sources.
 * Compatible with src/orchestrator/anomaly-detector.js (`getActiveAlerts`, `getAlertHistory`)
 * and src/orchestrator/anomaly-history-store.js (`query`).
 *
 * @param {object} [options]
 * @param {object} [options.anomalyDetector]
 * @param {object} [options.anomalyHistoryStore]
 * @param {number} [options.anomalyHistoryLimit=100]
 * @param {string} [options.anomalySince]
 * @param {object} [ctxOptions]
 */
export async function harvestAnomalies(options = {}, ctxOptions = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const detector = opts.anomalyDetector ?? null;
  const store = opts.anomalyHistoryStore ?? null;

  if (!detector && !store) {
    return makeUnavailableSection('missing_anomaly_source');
  }

  const rawLimit = opts.anomalyHistoryLimit ?? DEFAULT_ANOMALY_HISTORY_LIMIT;
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), MAX_ANOMALY_HISTORY_LIMIT)
    : DEFAULT_ANOMALY_HISTORY_LIMIT;

  const sourcesProvided = [];
  const sourceErrors = [];
  const activeAlerts = [];
  const historyEntries = [];
  let historyTotal = null;
  let succeededCount = 0;

  if (detector) {
    sourcesProvided.push('anomalyDetector');
    let detectorHasMethod = false;

    if (typeof detector.getActiveAlerts === 'function') {
      detectorHasMethod = true;
      try {
        const rawActive = await detector.getActiveAlerts();
        if (!Array.isArray(rawActive)) {
          throw new TypeError('getActiveAlerts() must return an array');
        }
        succeededCount++;
        for (const entry of rawActive) {
          const normalized = normalizeAnomalyEntry(entry, ctxOptions);
          if (normalized) activeAlerts.push(normalized);
        }
      } catch (err) {
        sourceErrors.push({
          reason: formatErrorMessage(err, ctxOptions),
          source: 'anomalyDetector.getActiveAlerts',
        });
      }
    }

    if (typeof detector.getAlertHistory === 'function') {
      detectorHasMethod = true;
      try {
        const rawHistory = await detector.getAlertHistory();
        if (!Array.isArray(rawHistory)) {
          throw new TypeError('getAlertHistory() must return an array');
        }
        succeededCount++;
        for (const entry of rawHistory) {
          const normalized = normalizeAnomalyEntry(entry, ctxOptions);
          if (normalized) historyEntries.push(normalized);
        }
        historyTotal = historyEntries.length;
      } catch (err) {
        sourceErrors.push({
          reason: formatErrorMessage(err, ctxOptions),
          source: 'anomalyDetector.getAlertHistory',
        });
      }
    }

    if (!detectorHasMethod) {
      sourceErrors.push({
        reason: 'missing getActiveAlerts/getAlertHistory methods',
        source: 'anomalyDetector',
      });
    }
  }

  if (store) {
    sourcesProvided.push('anomalyHistoryStore');
    if (typeof store.query === 'function') {
      try {
        const filters = { limit };
        if (typeof opts.anomalySince === 'string' && opts.anomalySince.trim()) {
          filters.since = opts.anomalySince.trim();
        }
        const result = await store.query(filters);
        const entries = Array.isArray(result)
          ? result
          : Array.isArray(result?.entries)
            ? result.entries
            : null;
        if (!entries) {
          throw new TypeError('query() must return { entries: Array } or an Array');
        }
        succeededCount++;
        for (const entry of entries) {
          const normalized = normalizeAnomalyEntry(entry, ctxOptions);
          if (normalized) historyEntries.push(normalized);
        }
        if (Number.isFinite(result?.total)) {
          historyTotal = result.total;
        } else if (historyTotal === null) {
          historyTotal = historyEntries.length;
        }
      } catch (err) {
        sourceErrors.push({
          reason: formatErrorMessage(err, ctxOptions),
          source: 'anomalyHistoryStore.query',
        });
      }
    } else {
      sourceErrors.push({
        reason: 'missing query method',
        source: 'anomalyHistoryStore',
      });
    }
  }

  if (succeededCount === 0) {
    const firstErr = sourceErrors[0]?.reason || 'anomaly_source_error';
    return makeUnavailableSection(`anomaly_source_error: ${firstErr}`);
  }

  activeAlerts.sort(compareAnomalyEntries);
  historyEntries.sort(compareAnomalyEntries);
  sourceErrors.sort((a, b) => compareLex(a.source, b.source) || compareLex(a.reason, b.reason));
  sourcesProvided.sort(compareLex);

  // Rolling drops: active alerts plus any history entry with rollingSuccessRate below threshold.
  const dropPool = activeAlerts.concat(historyEntries);
  const rollingDrops = dropPool
    .filter(
      (e) =>
        e.rollingSuccessRate !== null &&
        ((e.threshold !== null && e.rollingSuccessRate < e.threshold) || e.type === 'fired'),
    )
    .sort(compareAnomalyEntries);

  const ratePool = activeAlerts.length > 0 ? activeAlerts : historyEntries;
  let lowestRollingSuccessRate = null;
  let maxRollingFailureRate = null;
  for (const entry of ratePool) {
    if (entry.rollingSuccessRate !== null) {
      if (lowestRollingSuccessRate === null || entry.rollingSuccessRate < lowestRollingSuccessRate) {
        lowestRollingSuccessRate = entry.rollingSuccessRate;
      }
    }
    if (entry.rollingFailureRate !== null) {
      if (maxRollingFailureRate === null || entry.rollingFailureRate > maxRollingFailureRate) {
        maxRollingFailureRate = entry.rollingFailureRate;
      }
    }
  }

  return makeOkSection({
    activeAlerts,
    activeCount: activeAlerts.length,
    historyCount: historyEntries.length,
    historyTotal: historyTotal ?? historyEntries.length,
    lowestRollingSuccessRate,
    maxRollingFailureRate,
    rollingDrops,
    sourceErrors,
    sourcesProvided,
  });
}

function readCpuProbe(probeOption, ctxOptions) {
  if (probeOption === null || probeOption === false) {
    return makeUnavailableSection('cpu_probe_disabled');
  }
  const probe = typeof probeOption === 'function'
    ? probeOption
    : typeof process !== 'undefined' && typeof process.cpuUsage === 'function'
      ? () => process.cpuUsage()
      : null;

  if (!probe) {
    return makeUnavailableSection('cpu_probe_unavailable');
  }

  try {
    const raw = probe();
    if (
      !raw ||
      typeof raw !== 'object' ||
      !Number.isFinite(raw.user) ||
      !Number.isFinite(raw.system)
    ) {
      return makeUnavailableSection('cpu_probe_invalid');
    }
    return makeOkSection({
      systemMicros: raw.system,
      totalMicros: raw.user + raw.system,
      userMicros: raw.user,
    });
  } catch (err) {
    return makeUnavailableSection(`cpu_probe_error: ${formatErrorMessage(err, ctxOptions)}`);
  }
}

function readMemoryProbe(probeOption, ctxOptions) {
  if (probeOption === null || probeOption === false) {
    return makeUnavailableSection('memory_probe_disabled');
  }
  const probe = typeof probeOption === 'function'
    ? probeOption
    : typeof process !== 'undefined' && typeof process.memoryUsage === 'function'
      ? () => process.memoryUsage()
      : null;

  if (!probe) {
    return makeUnavailableSection('memory_probe_unavailable');
  }

  try {
    const raw = probe();
    if (!raw || typeof raw !== 'object' || !Number.isFinite(raw.rss)) {
      return makeUnavailableSection('memory_probe_invalid');
    }
    return makeOkSection({
      arrayBuffersBytes: Number.isFinite(raw.arrayBuffers) ? raw.arrayBuffers : null,
      externalBytes: Number.isFinite(raw.external) ? raw.external : null,
      heapTotalBytes: Number.isFinite(raw.heapTotal) ? raw.heapTotal : null,
      heapUsedBytes: Number.isFinite(raw.heapUsed) ? raw.heapUsed : null,
      rssBytes: raw.rss,
    });
  } catch (err) {
    return makeUnavailableSection(`memory_probe_error: ${formatErrorMessage(err, ctxOptions)}`);
  }
}

function evaluateResourceBounds(cpuSection, memorySection, rawBounds) {
  if (!rawBounds || typeof rawBounds !== 'object') return null;

  const configured = {};
  const exceeded = [];
  let checkedCount = 0;

  const checkBound = (boundKey, actualValue) => {
    const limit = rawBounds[boundKey];
    if (!Number.isFinite(limit)) return;
    configured[boundKey] = limit;
    if (actualValue === null || actualValue === undefined || !Number.isFinite(actualValue)) return;
    checkedCount++;
    if (actualValue > limit) {
      exceeded.push(boundKey);
    }
  };

  checkBound('maxCpuSystemMicros', cpuSection.status === 'ok' ? cpuSection.value.systemMicros : null);
  checkBound('maxCpuTotalMicros', cpuSection.status === 'ok' ? cpuSection.value.totalMicros : null);
  checkBound('maxCpuUserMicros', cpuSection.status === 'ok' ? cpuSection.value.userMicros : null);
  checkBound('maxHeapUsedBytes', memorySection.status === 'ok' ? memorySection.value.heapUsedBytes : null);
  checkBound('maxRssBytes', memorySection.status === 'ok' ? memorySection.value.rssBytes : null);

  exceeded.sort(compareLex);
  return {
    configured,
    exceeded,
    withinBounds: checkedCount > 0 ? exceeded.length === 0 : null,
  };
}

/**
 * Harvest CPU/RSS process resource usage and optional bound evaluations.
 * Defaults to `process.cpuUsage()` and `process.memoryUsage()`.
 *
 * @param {object} [options]
 * @param {(() => { user: number, system: number }) | null | false} [options.cpuUsage]
 * @param {(() => { rss: number, heapTotal?: number, heapUsed?: number, external?: number, arrayBuffers?: number }) | null | false} [options.memoryUsage]
 * @param {object} [options.resourceBounds]
 * @param {object} [ctxOptions]
 */
export function harvestResources(options = {}, ctxOptions = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cpu = readCpuProbe(opts.cpuUsage, ctxOptions);
  const memory = readMemoryProbe(opts.memoryUsage, ctxOptions);

  if (cpu.status !== 'ok' && memory.status !== 'ok') {
    return makeUnavailableSection(`resource_probes_unavailable: ${cpu.reason}; ${memory.reason}`);
  }

  return makeOkSection({
    bounds: evaluateResourceBounds(cpu, memory, opts.resourceBounds),
    cpu,
    memory,
  });
}

function isSafeGitRef(ref) {
  if (typeof ref !== 'string') return false;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  if (trimmed.includes('..') || trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) {
    return false;
  }
  return SAFE_GIT_REF_RE.test(trimmed);
}

function defaultRunGitReadOnly(cwd, args, timeoutMs) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: DEFAULT_GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
  });
}

function resolveCommitSha(runGit, cwd, ref, timeoutMs) {
  if (!isSafeGitRef(ref)) return null;
  try {
    const out = runGit(cwd, ['rev-parse', '--verify', `${ref.trim()}^{commit}`], timeoutMs);
    const sha = String(out || '').trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function isAncestorCommit(runGit, cwd, ancestorSha, descendantSha, timeoutMs) {
  try {
    runGit(cwd, ['merge-base', '--is-ancestor', ancestorSha, descendantSha], timeoutMs);
    return true;
  } catch {
    return false;
  }
}

function parseNameStatusOutput(rawOutput, maxChangedFiles, ctxOptions) {
  const entries = [];
  const lines = String(rawOutput || '')
    .split(/\r?\n/)
    .filter((line) => line.length > 0);

  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const status = scrubEnvAndSecrets(parts[0].trim(), ctxOptions);
    if ((status.startsWith('R') || status.startsWith('C')) && parts.length >= 3) {
      entries.push({
        path: scrubEnvAndSecrets(parts[2], ctxOptions),
        previousPath: scrubEnvAndSecrets(parts[1], ctxOptions),
        status,
      });
    } else {
      entries.push({
        path: scrubEnvAndSecrets(parts[1], ctxOptions),
        status,
      });
    }
  }

  entries.sort(
    (a, b) =>
      compareLex(a.path, b.path) ||
      compareLex(a.status, b.status) ||
      compareLex(a.previousPath, b.previousPath),
  );

  const totalChangedFiles = entries.length;
  const changedFilesTruncated = totalChangedFiles > maxChangedFiles;
  const changedFiles = changedFilesTruncated ? entries.slice(0, maxChangedFiles) : entries;
  return { changedFiles, changedFilesTruncated, totalChangedFiles };
}

function parseNumstatOutput(rawOutput) {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  let binaryFiles = 0;

  const lines = String(rawOutput || '')
    .split(/\r?\n/)
    .filter((line) => line.length > 0);

  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    filesChanged++;
    const insRaw = parts[0].trim();
    const delRaw = parts[1].trim();
    if (insRaw === '-' || delRaw === '-') {
      binaryFiles++;
      continue;
    }
    const ins = Number.parseInt(insRaw, 10);
    const del = Number.parseInt(delRaw, 10);
    if (Number.isFinite(ins)) insertions += ins;
    if (Number.isFinite(del)) deletions += del;
  }

  return { binaryFiles, deletions, filesChanged, insertions };
}

function boundRedactedDiff(rawDiff, maxDiffLines, maxDiffChars, ctxOptions) {
  // Redact BEFORE truncating so partial secret tokens cannot survive line/char slicing (A08).
  const scrubbed = scrubEnvAndSecrets(String(rawDiff || ''), ctxOptions);
  if (!scrubbed) {
    return { diffExcerpt: '', diffExcerptTruncated: false };
  }

  let truncated = false;
  let lines = scrubbed.split(/\r?\n/);
  if (lines.length > maxDiffLines) {
    lines = lines.slice(0, maxDiffLines);
    truncated = true;
  }
  let joined = lines.join('\n');
  if (joined.length > maxDiffChars) {
    joined = joined.slice(0, maxDiffChars);
    truncated = true;
  }
  return {
    diffExcerpt: truncated ? `${joined}\n...[diff truncated]` : joined,
    diffExcerptTruncated: truncated,
  };
}

/**
 * Harvest read-only git diff metadata comparing `lastGreenAuditSha` (when provided
 * and reachable) against HEAD, falling back to configured `baseBranch` or `HEAD~1`.
 * Never mutates git state (uses `--no-optional-locks` on read-only commands only).
 *
 * @param {object} [options]
 * @param {string} [options.projectDir=process.cwd()]
 * @param {string | null} [options.lastGreenAuditSha]
 * @param {string | null} [options.baseBranch]
 * @param {number} [options.gitTimeoutMs=5000]
 * @param {number} [options.maxChangedFiles=100]
 * @param {number} [options.maxDiffLines=120]
 * @param {number} [options.maxDiffChars=4096]
 * @param {boolean | null} [options.gitDiff] - Set false/null to skip collection
 * @param {(cwd: string, args: string[], timeoutMs: number) => string} [options.execGit]
 * @param {object} [ctxOptions]
 */
export function harvestGitDiff(options = {}, ctxOptions = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.gitDiff === false || opts.gitDiff === null) {
    return makeUnavailableSection('git_diff_disabled');
  }

  const cwd = resolve(opts.projectDir || process.cwd());
  const timeoutMs = Number.isFinite(opts.gitTimeoutMs) && opts.gitTimeoutMs > 0
    ? Math.floor(opts.gitTimeoutMs)
    : DEFAULT_GIT_TIMEOUT_MS;
  const maxChangedFiles = Number.isFinite(opts.maxChangedFiles) && opts.maxChangedFiles >= 0
    ? Math.floor(opts.maxChangedFiles)
    : DEFAULT_MAX_CHANGED_FILES;
  const maxDiffLines = Number.isFinite(opts.maxDiffLines) && opts.maxDiffLines >= 0
    ? Math.floor(opts.maxDiffLines)
    : DEFAULT_MAX_DIFF_LINES;
  const maxDiffChars = Number.isFinite(opts.maxDiffChars) && opts.maxDiffChars >= 0
    ? Math.floor(opts.maxDiffChars)
    : DEFAULT_MAX_DIFF_CHARS;
  const runGit = typeof opts.execGit === 'function' ? opts.execGit : defaultRunGitReadOnly;

  let insideRepo = false;
  try {
    insideRepo = String(runGit(cwd, ['rev-parse', '--is-inside-work-tree'], timeoutMs) || '').trim() === 'true';
  } catch {
    insideRepo = false;
  }
  if (!insideRepo) {
    return makeUnavailableSection('not_a_git_repo');
  }

  const headSha = resolveCommitSha(runGit, cwd, 'HEAD', timeoutMs);
  if (!headSha) {
    return makeUnavailableSection('head_unavailable');
  }

  const rawLastGreen = typeof opts.lastGreenAuditSha === 'string' ? opts.lastGreenAuditSha.trim() : '';
  const rawBaseBranch = typeof opts.baseBranch === 'string' ? opts.baseBranch.trim() : '';

  let baseRef = null;
  let baseSha = null;
  let fallbackUsed = false;
  const fallbackReasons = [];

  if (rawLastGreen) {
    if (!isSafeGitRef(rawLastGreen)) {
      fallbackReasons.push('invalid_last_green_sha');
    } else {
      const candidateSha = resolveCommitSha(runGit, cwd, rawLastGreen, timeoutMs);
      if (!candidateSha) {
        fallbackReasons.push('last_green_sha_not_found');
      } else if (!isAncestorCommit(runGit, cwd, candidateSha, headSha, timeoutMs)) {
        fallbackReasons.push('last_green_sha_not_reachable');
      } else {
        baseRef = rawLastGreen;
        baseSha = candidateSha;
      }
    }
  } else {
    fallbackReasons.push('missing_last_green_sha');
  }

  if (!baseSha) {
    fallbackUsed = true;
    if (rawBaseBranch) {
      if (!isSafeGitRef(rawBaseBranch)) {
        fallbackReasons.push('invalid_base_branch');
      } else {
        const branchSha = resolveCommitSha(runGit, cwd, rawBaseBranch, timeoutMs);
        if (branchSha) {
          baseRef = rawBaseBranch;
          baseSha = branchSha;
        } else {
          fallbackReasons.push('base_branch_not_found');
        }
      }
    }
  }

  if (!baseSha) {
    const parentSha = resolveCommitSha(runGit, cwd, 'HEAD~1', timeoutMs);
    if (parentSha) {
      baseRef = 'HEAD~1';
      baseSha = parentSha;
    } else {
      fallbackReasons.push('head_parent_unavailable');
    }
  }

  if (!baseSha) {
    return makeUnavailableSection(`no_valid_base_ref: ${fallbackReasons.join('; ')}`);
  }

  try {
    const nameStatusOut = runGit(
      cwd,
      ['diff', '--name-status', '--no-ext-diff', '--no-color', baseSha, headSha],
      timeoutMs,
    );
    const numstatOut = runGit(
      cwd,
      ['diff', '--numstat', '--no-ext-diff', '--no-color', baseSha, headSha],
      timeoutMs,
    );
    const patchOut = runGit(
      cwd,
      ['diff', '--unified=2', '--no-ext-diff', '--no-color', baseSha, headSha],
      timeoutMs,
    );

    const { changedFiles, changedFilesTruncated, totalChangedFiles } = parseNameStatusOutput(
      nameStatusOut,
      maxChangedFiles,
      ctxOptions,
    );
    const stats = parseNumstatOutput(numstatOut);
    const { diffExcerpt, diffExcerptTruncated } = boundRedactedDiff(
      patchOut,
      maxDiffLines,
      maxDiffChars,
      ctxOptions,
    );

    return makeOkSection({
      baseRef: scrubEnvAndSecrets(baseRef, ctxOptions),
      baseSha,
      changedFiles,
      changedFilesTruncated,
      diffExcerpt,
      diffExcerptTruncated,
      fallbackReason: fallbackUsed ? fallbackReasons.join('; ') : null,
      fallbackUsed,
      headSha,
      stats,
      totalChangedFiles,
    });
  } catch (err) {
    return makeUnavailableSection(`git_diff_error: ${formatErrorMessage(err, ctxOptions)}`);
  }
}

/**
 * Invoke `runRuntimeGuardrails` (A11) read-only and surface redacted drift signals.
 * Never mutates git state.
 *
 * @param {object} [options]
 * @param {string} [options.projectDir=process.cwd()]
 * @param {object} [options.runtimeGuardrailOptions]
 * @param {boolean | null} [options.runtimeGuardrails] - Set false/null to skip collection
 * @param {(args: { projectDir: string, options: object }) => object} [options.runRuntimeGuardrails]
 * @param {object} [ctxOptions]
 */
export function harvestRuntimeGuardrails(options = {}, ctxOptions = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.runtimeGuardrails === false || opts.runtimeGuardrails === null) {
    return makeUnavailableSection('runtime_guardrails_disabled');
  }

  const projectDir = resolve(opts.projectDir || process.cwd());
  const guardrailOptions = opts.runtimeGuardrailOptions && typeof opts.runtimeGuardrailOptions === 'object'
    ? opts.runtimeGuardrailOptions
    : {};
  const runner = typeof opts.runRuntimeGuardrails === 'function'
    ? opts.runRuntimeGuardrails
    : runRuntimeGuardrails;

  let result;
  try {
    result = runner({ options: guardrailOptions, projectDir });
  } catch (err) {
    return makeUnavailableSection(`runtime_guardrails_error: ${formatErrorMessage(err, ctxOptions)}`);
  }

  if (!result || typeof result !== 'object') {
    return makeUnavailableSection('runtime_guardrails_invalid_result');
  }

  const rawState = result.state && typeof result.state === 'object' ? result.state : null;
  const normalizedState = rawState
    ? {
        ...rawState,
        dirtyTrackedPaths: Array.isArray(rawState.dirtyTrackedPaths)
          ? [...rawState.dirtyTrackedPaths].sort(compareLex)
          : [],
        dirtyUntrackedPaths: Array.isArray(rawState.dirtyUntrackedPaths)
          ? [...rawState.dirtyUntrackedPaths].sort(compareLex)
          : [],
        trackedRuntimeStatePaths: Array.isArray(rawState.trackedRuntimeStatePaths)
          ? [...rawState.trackedRuntimeStatePaths].sort(compareLex)
          : [],
      }
    : null;

  return makeOkSection(
    redactAuditValue(
      {
        details: result.details && typeof result.details === 'object' ? result.details : null,
        errors: Array.isArray(result.errors) ? result.errors : [],
        ok: Boolean(result.ok),
        state: normalizedState,
        warnings: Array.isArray(result.warnings) ? result.warnings : [],
      },
      ctxOptions,
    ),
  );
}

/**
 * Collect a deterministic, read-only, secret-redacted self-audit snapshot.
 *
 * All signal sections default to `{ status: 'unavailable', value: null, reason }`
 * rather than throwing or fabricating zeros when sources are absent or fail.
 * Every field, log line, error message, and diff excerpt passes through A08 redaction.
 *
 * @param {object} [options]
 * @param {Date | number | string | (() => Date | number | string)} [options.now] - Injectable clock
 * @param {Record<string, unknown>} [options.env] - Optional env map used only to extract secret literals for redaction (never emitted raw)
 * @param {string[]} [options.knownSecrets] - Additional literal secret strings to scrub
 * @param {boolean} [options.includeProcessEnv=true] - Whether to scrub literal secret values from process.env
 * @param {string | Array<string | object> | (() => string | Array<string | object>)} [options.logs] - Telemetry log lines/records
 * @param {Array<string | object> | (() => Array<string | object>)} [options.events] - Runtime event records
 * @param {Array<object> | Map<string, object> | Record<string, object> | (() => unknown)} [options.cooldowns] - Cooldown records
 * @param {number} [options.spikeSampleLimit=5] - Max redacted sample strings per spike category
 * @param {Array<object> | (() => Array<object> | Promise<Array<object>>)} [options.tasks] - Tasks to scan for stuck/orphaned subtasks (A18)
 * @param {object} [options.executionContract] - Optional execution contract exposing isAttemptLive()
 * @param {(attemptId: string | null, subtask: object, task: object) => boolean | Promise<boolean>} [options.isAttemptLive] - Optional liveness callback
 * @param {Iterable<string>} [options.activeAttemptIds] - Optional active attempt ID set
 * @param {number} [options.leaseMs] - Optional lease duration in ms
 * @param {object} [options.anomalyDetector] - Optional anomaly detector exposing getActiveAlerts()/getAlertHistory()
 * @param {object} [options.anomalyHistoryStore] - Optional anomaly history store exposing query()
 * @param {number} [options.anomalyHistoryLimit=100] - Max rows queried from anomalyHistoryStore
 * @param {string} [options.anomalySince] - Optional ISO timestamp lower bound for anomalyHistoryStore.query()
 * @param {(() => { user: number, system: number }) | null | false} [options.cpuUsage] - Injectable CPU probe (defaults to process.cpuUsage)
 * @param {(() => { rss: number, heapTotal?: number, heapUsed?: number, external?: number, arrayBuffers?: number }) | null | false} [options.memoryUsage] - Injectable memory probe (defaults to process.memoryUsage)
 * @param {object} [options.resourceBounds] - Optional CPU/RSS upper-bound thresholds
 * @param {string} [options.projectDir=process.cwd()] - Target directory for git diff and runtime guardrails
 * @param {string | null} [options.lastGreenAuditSha] - Last green audit commit SHA for git diff baseline
 * @param {string | null} [options.baseBranch] - Fallback base branch when lastGreenAuditSha is missing/invalid
 * @param {number} [options.gitTimeoutMs=5000] - Timeout in ms for read-only git commands
 * @param {number} [options.maxChangedFiles=100] - Max changed file entries returned in gitDiff
 * @param {number} [options.maxDiffLines=120] - Max lines returned in gitDiff.value.diffExcerpt
 * @param {number} [options.maxDiffChars=4096] - Max characters returned in gitDiff.value.diffExcerpt
 * @param {boolean | null} [options.gitDiff] - Set false/null to skip git diff harvesting
 * @param {(cwd: string, args: string[], timeoutMs: number) => string} [options.execGit] - Injectable read-only git runner
 * @param {object} [options.runtimeGuardrailOptions] - Options forwarded to runRuntimeGuardrails (A11)
 * @param {boolean | null} [options.runtimeGuardrails] - Set false/null to skip runtime guardrails harvesting
 * @param {(args: { projectDir: string, options: object }) => object} [options.runRuntimeGuardrails] - Injectable guardrail runner
 * @returns {Promise<object>} Deterministic, read-only, redacted snapshot object
 */
export async function collectSelfAuditSnapshot(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolvedSecrets = buildSecretList({
    env: opts.env,
    knownSecrets: opts.knownSecrets,
    includeProcessEnv: opts.includeProcessEnv,
  });
  const ctxOptions = {
    env: opts.env,
    knownSecrets: opts.knownSecrets,
    includeProcessEnv: opts.includeProcessEnv,
    _resolvedSecrets: resolvedSecrets,
  };

  const collectedAt = resolveCollectedAt(opts.now);

  const [spikes, stuckSubtasks, anomalies] = await Promise.all([
    harvestSpikes(opts, ctxOptions),
    harvestStuckSubtasks(opts, ctxOptions),
    harvestAnomalies(opts, ctxOptions),
  ]);
  const resources = harvestResources(opts, ctxOptions);
  const gitDiff = harvestGitDiff(opts, ctxOptions);
  const runtimeGuardrails = harvestRuntimeGuardrails(opts, ctxOptions);

  const snapshot = {
    anomalies,
    collectedAt,
    gitDiff,
    readOnly: true,
    resources,
    runtimeGuardrails,
    schemaVersion: SELF_AUDIT_SCHEMA_VERSION,
    spikes,
    stuckSubtasks,
  };

  return sortObjectKeysDeep(redactAuditValue(snapshot, ctxOptions));
}
