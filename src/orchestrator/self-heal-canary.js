/**
 * self-heal-canary.js
 *
 * Fail-closed 2-tier promotion gate, cross-provider review receipt validator
 * (D10), exact 40-hex commit SHA pinning (A10), and explicit operator Approve
 * & Close pin helper (D06/A13) for the bounded self-heal remediation engine.
 *
 * Design guarantees:
 * - D06/A13: Tier-2 protected paths (auth, RBAC, governance, sandbox/containment,
 *   config/secrets, protected vault paths) and any ambiguous, invalid, empty, or
 *   unmapped path unconditionally reject auto-merge and auto-promote even when
 *   `tier1AutoMergeEnabled === true`.
 * - Tier-1 findings stage `awaiting_operator_approval` by default and reject
 *   auto-merge unless `tier1AutoMergeEnabled === true`, a valid cross-provider
 *   PASS review receipt is present, and the exact 40-hex reviewed SHA matches
 *   the current HEAD SHA.
 * - D10: Cross-provider review receipts reject missing, non-PASS, same-provider
 *   (case/whitespace normalized), and same-agent-ID reviews.
 * - A10: All reviewed, approved, and HEAD SHAs must be exact 40-hex commit SHAs
 *   with zero drift.
 */

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve as pathResolve } from 'node:path';
import config from '../config.js';
import {
  assertNotRuntimeTree,
  rollbackLastMerge,
  withRepoIntegrationLock,
} from './git-branches.js';
import { isSafeBranchRef } from './git-remotes.js';
import {
  redactAuditValue,
  scrubEnvAndSecrets,
} from './self-audit-harvester.js';
import {
  assertPromotionAllowed,
  canAutoPromoteFinding,
  classifyBlastRadius,
  DEFAULT_SELF_HEAL_CONFIG,
  ensureSelfHealEngineTables,
  loadSelfHealConfig,
  recordIncident,
  saveSelfHealConfig,
  SELF_HEAL_CONFIG_LIMITS,
  SelfHealEngineError,
} from './self-heal-engine.js';
import { checkUrl } from '../ssrf-filter.js';
import { checkTriageIndependence } from './verify-bug-findings.js';

export const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
export const DEFAULT_CANARY_WINDOW_MS = 300000;
export const DEFAULT_CANARY_INTERVAL_MS = 15000;
export const DEFAULT_CANARY_HEALTH_URL = `http://127.0.0.1:${config.server.port || 8080}/api/health`;
export const DEFAULT_CANARY_TIMEOUT_MS = 5000;

const HEALTHY_STATUS_VALUES = new Set(['ok', 'healthy', 'up', 'pass', 'ready']);
const FORBIDDEN_GIT_FLAGS = new Set([
  '--force',
  '-f',
  '--force-with-lease',
  '--force-if-includes',
]);
const DEFAULT_GIT_TIMEOUT_MS = 30000;
const MAX_SNIPPET_LENGTH = 512;
const CANARY_SSRF_POLICY = Object.freeze({
  enabled: true,
  blockPrivateRanges: true,
  allowlist: Object.freeze(['127.0.0.1', 'localhost', '::1']),
  denylist: Object.freeze(['*']),
});
const LOOPBACK_IP_RE = /^(?:127\.(?:\d{1,3}\.){2}\d{1,3}|::1|::ffff:127\.(?:\d{1,3}\.){2}\d{1,3})$/i;

const ALLOWED_OPERATOR_ROLES = new Set(['admin', 'operator']);
const ALLOWED_OPERATOR_ACTIONS = new Set(['approve_and_close', 'approve']);
const PATH_ARRAY_KEYS = Object.freeze(['paths', 'changedPaths', 'files']);
const PATH_SCALAR_KEYS = Object.freeze(['filePath', 'file', 'path']);

/** @type {Map<string, Object>} per-target fail-closed auto-merge pause state */
const pausedAutoMergeTargets = new Map();

function realpathOrResolve(p) {
  try {
    return realpathSync(p);
  } catch {
    return pathResolve(String(p || ''));
  }
}

function normalizeTargetKey(projectDir, targetBranch = 'main') {
  const dirKey = realpathOrResolve(projectDir);
  const branchKey = normalizeNonEmptyString(targetBranch) ?? 'main';
  return `${dirKey}::${branchKey}`;
}

function parsePauseArgs(targetOrProjectDir, branchOrOptions = undefined, maybeOptions = undefined) {
  if (isPlainObject(targetOrProjectDir)) {
    const projectDir = normalizeNonEmptyString(targetOrProjectDir.projectDir);
    const targetBranch = normalizeNonEmptyString(targetOrProjectDir.targetBranch) ?? 'main';
    return { projectDir, targetBranch, options: targetOrProjectDir };
  }
  const projectDir = normalizeNonEmptyString(targetOrProjectDir);
  if (isPlainObject(branchOrOptions)) {
    const targetBranch = normalizeNonEmptyString(branchOrOptions.targetBranch) ?? 'main';
    return { projectDir, targetBranch, options: branchOrOptions };
  }
  const targetBranch = normalizeNonEmptyString(branchOrOptions) ?? 'main';
  const options = isPlainObject(maybeOptions) ? maybeOptions : {};
  return { projectDir, targetBranch, options };
}

function hasTable(db, tableName) {
  if (!db || typeof db.prepare !== 'function') return false;
  try {
    const row = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(tableName);
    return Boolean(row);
  } catch {
    return false;
  }
}

function parseJsonArraySafe(raw) {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mapRemediationRow(row) {
  if (!row) return null;
  return {
    findingId: row.finding_id,
    projectId: row.project_id,
    state: row.state,
    cooldownUntil: row.cooldown_until ?? null,
    retryCount: row.retry_count,
    campaignId: row.campaign_id ?? null,
    milestoneId: row.milestone_id ?? null,
    taskId: row.task_id ?? null,
    blastRadiusTier: row.blast_radius_tier,
    blastRadiusReasons: parseJsonArraySafe(row.blast_radius_reasons_json),
    blastRadiusReasonsJson: row.blast_radius_reasons_json,
    worktreePath: row.worktree_path ?? null,
    subtaskBranch: row.subtask_branch ?? null,
    repairProvider: row.repair_provider ?? null,
    reviewProvider: row.review_provider ?? null,
    lastError: row.last_error ?? null,
    dismissReason: row.dismiss_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAttemptAt: row.last_attempt_at ?? null,
    resolvedAt: row.resolved_at ?? null,
    dismissedAt: row.dismissed_at ?? null,
    haltedAt: row.halted_at ?? null,
  };
}

function resolveClockNowMs(clockNow) {
  if (clockNow === undefined || clockNow === null) return Date.now();
  if (clockNow instanceof Date) {
    const ms = clockNow.getTime();
    if (Number.isFinite(ms)) return ms;
  } else if (typeof clockNow === 'number' && Number.isFinite(clockNow)) {
    return clockNow;
  } else if (typeof clockNow === 'string' && clockNow.trim()) {
    const ms = Date.parse(clockNow.trim());
    if (Number.isFinite(ms)) return ms;
  } else if (isPlainObject(clockNow) && typeof clockNow.now === 'function') {
    const ms = clockNow.now();
    if (typeof ms === 'number' && Number.isFinite(ms)) return ms;
  }
  throw new SelfHealEngineError('Invalid timestamp value', 'INVALID_TIMESTAMP');
}

function computeCooldownUntilIso(cooldownHours, nowMs) {
  const limits = SELF_HEAL_CONFIG_LIMITS.cooldownHours;
  if (
    typeof cooldownHours !== 'number'
    || !Number.isFinite(cooldownHours)
    || cooldownHours < limits.min
    || cooldownHours > limits.max
  ) {
    throw new SelfHealEngineError(
      `cooldownHours must be a finite number between ${limits.min} and ${limits.max}`,
      'INVALID_CONFIG_VALUE',
      { key: 'cooldownHours', value: cooldownHours, min: limits.min, max: limits.max },
    );
  }
  if (cooldownHours === 0) return null;
  return new Date(nowMs + cooldownHours * 3600_000).toISOString();
}

function sanitizeBranchSegment(value, fallback = 'finding') {
  const cleaned = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function buildRevertBranchName(findingId, mergeCommitSha) {
  const safeFinding = sanitizeBranchSegment(findingId, 'finding');
  const shortSha = String(mergeCommitSha || '').toLowerCase().slice(0, 12) || 'unknown';
  return `synapse/self-heal-revert-${safeFinding}-${shortSha}`;
}

function resolveCooldownHours(src, opts) {
  if (typeof opts.cooldownHours === 'number') return opts.cooldownHours;
  if (typeof src.cooldownHours === 'number') return src.cooldownHours;
  if (isPlainObject(opts.config) && typeof opts.config.cooldownHours === 'number') {
    return opts.config.cooldownHours;
  }
  if (isPlainObject(src.config) && typeof src.config.cooldownHours === 'number') {
    return src.config.cooldownHours;
  }
  const synapseDir = normalizeNonEmptyString(opts.synapseDir ?? src.synapseDir);
  if (synapseDir) {
    const loaded = loadSelfHealConfig(synapseDir);
    if (typeof loaded?.cooldownHours === 'number') return loaded.cooldownHours;
  }
  return DEFAULT_SELF_HEAL_CONFIG.cooldownHours;
}

/**
 * Check whether auto-merge is currently paused for a target `(projectDir, targetBranch)`
 * following a fail-closed canary rollback conflict.
 *
 * Accepts `(projectDir, targetBranch = 'main', options = {})`,
 * `(projectDir, options)`, or `({ projectDir, targetBranch, db, projectId })`.
 *
 * @returns {boolean}
 */
export function isTargetAutoMergePaused(targetOrProjectDir, branchOrOptions = undefined, maybeOptions = undefined) {
  const { projectDir, targetBranch, options } = parsePauseArgs(
    targetOrProjectDir,
    branchOrOptions,
    maybeOptions,
  );
  if (!projectDir) return false;

  const targetKey = normalizeTargetKey(projectDir, targetBranch);
  if (pausedAutoMergeTargets.has(targetKey)) {
    return true;
  }

  const db = options.db;
  const projectId = normalizeNonEmptyString(options.projectId);
  if (db && projectId && hasTable(db, 'self_heal_incidents')) {
    try {
      const rows = db.prepare(`
        SELECT event_type, details_json
        FROM self_heal_incidents
        WHERE project_id = ?
          AND event_type IN ('canary_rollback_conflict_paused', 'target_auto_merge_resumed')
          AND CASE WHEN json_valid(details_json) THEN json_extract(details_json, '$.targetKey') END = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `).all(projectId, targetKey);
      if (rows.length > 0) {
        return rows[0].event_type === 'canary_rollback_conflict_paused';
      }
    } catch {
      // Fail closed if pause state cannot be read from an existing incidents table.
      return true;
    }
  }

  return false;
}

/**
 * Explicitly clear a fail-closed auto-merge pause for `(projectDir, targetBranch)`.
 * Does NOT silently re-enable `selfHealEnabled` unless `reEnableSelfHeal === true`.
 *
 * @returns {Object}
 */
export function resumeTargetAutoMerge(targetOrProjectDir, branchOrOptions = undefined, maybeOptions = undefined) {
  const { projectDir, targetBranch, options } = parsePauseArgs(
    targetOrProjectDir,
    branchOrOptions,
    maybeOptions,
  );
  if (!projectDir) {
    throw new SelfHealEngineError(
      'projectDir is required to resume target auto-merge',
      'MISSING_PROJECT_DIR',
    );
  }
  if (!isSafeBranchRef(targetBranch)) {
    throw new SelfHealEngineError(
      `Invalid or unsafe targetBranch: ${JSON.stringify(targetBranch)}`,
      'INVALID_TARGET_BRANCH',
    );
  }
  if (options.isAgent === true) {
    throw new SelfHealEngineError(
      'Agents cannot clear a fail-closed target auto-merge pause (D06/A13)',
      'OPERATOR_ROLE_REQUIRED',
    );
  }
  if (hasOwn(options, 'role') && options.role !== undefined) {
    const rawRole = normalizeNonEmptyString(options.role);
    const role = rawRole ? rawRole.toLowerCase() : null;
    if (!role || !ALLOWED_OPERATOR_ROLES.has(role)) {
      throw new SelfHealEngineError(
        `Role ${JSON.stringify(options.role)} is not authorized to resume target auto-merge (A07/A13)`,
        'OPERATOR_ROLE_REQUIRED',
      );
    }
  }

  const targetKey = normalizeTargetKey(projectDir, targetBranch);
  const previous = pausedAutoMergeTargets.get(targetKey) ?? null;
  const wasPaused = pausedAutoMergeTargets.delete(targetKey);

  const redactOpts = buildRedactOptions(options);
  const nowIso = new Date(resolveClockNowMs(options.now ?? options.clock)).toISOString();
  const clearedBy = normalizeNonEmptyString(options.clearedBy ?? options.operatorId ?? options.actor) ?? 'operator';

  let selfHealReEnabled = false;
  const synapseDir = normalizeNonEmptyString(options.synapseDir);
  if (synapseDir && options.reEnableSelfHeal === true) {
    saveSelfHealConfig(synapseDir, { selfHealEnabled: true });
    selfHealReEnabled = true;
  }

  let incident = null;
  const db = options.db;
  const projectId = normalizeNonEmptyString(options.projectId);
  if (db && projectId) {
    ensureSelfHealEngineTables(db);
    incident = recordIncident(db, {
      projectId,
      findingId: normalizeNonEmptyString(options.findingId ?? previous?.findingId),
      taskId: normalizeNonEmptyString(options.taskId ?? previous?.taskId),
      eventType: 'target_auto_merge_resumed',
      severity: 'info',
      message: `Operator ${clearedBy} cleared auto-merge pause for target ${targetBranch}`,
      details: {
        targetKey,
        projectDir: realpathOrResolve(projectDir),
        targetBranch,
        clearedBy,
        wasPaused,
        selfHealReEnabled,
      },
      redactOptions: redactOpts,
      createdAt: nowIso,
    });
  }

  return redactAuditValue({
    ok: true,
    resumed: true,
    wasPaused: wasPaused || Boolean(previous),
    targetKey,
    projectDir: realpathOrResolve(projectDir),
    targetBranch,
    clearedBy,
    selfHealReEnabled,
    incident,
    previousPause: previous,
  }, redactOpts);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeNonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Strictly validate an exact 40-hex git commit SHA.
 * Rejects leading/trailing whitespace, short SHAs, non-hex strings, ref names,
 * and non-string values.
 *
 * @param {unknown} value
 * @returns {{ ok: true, sha: string } | { ok: false, code: 'MISSING' | 'INVALID' }}
 */
function parseCommitSha(value) {
  if (value === undefined || value === null) {
    return { ok: false, code: 'MISSING' };
  }
  if (typeof value !== 'string') {
    return { ok: false, code: 'INVALID' };
  }
  if (value.length === 0 || value.trim().length === 0) {
    return { ok: false, code: 'MISSING' };
  }
  if (!FULL_COMMIT_SHA_RE.test(value)) {
    return { ok: false, code: 'INVALID' };
  }
  return { ok: true, sha: value.toLowerCase() };
}

function resolvePauseAll(input) {
  if (!isPlainObject(input)) return false;
  if (input.pauseAllActive === true || input.paused === true) return true;
  if (typeof input.isPauseAllActive === 'function') {
    try {
      return Boolean(input.isPauseAllActive());
    } catch {
      return true;
    }
  }
  return false;
}

function resolveEffectiveTier1Flag(input, options) {
  const opts = isPlainObject(options) ? options : {};
  const inputConfig = isPlainObject(input?.config) ? input.config : null;
  const optConfig = isPlainObject(opts.config) ? opts.config : null;

  if (hasOwn(opts, 'tier1AutoMergeEnabled')) {
    return opts.tier1AutoMergeEnabled === true;
  }
  if (optConfig && hasOwn(optConfig, 'tier1AutoMergeEnabled')) {
    return optConfig.tier1AutoMergeEnabled === true;
  }
  if (hasOwn(input, 'tier1AutoMergeEnabled')) {
    return input.tier1AutoMergeEnabled === true;
  }
  if (inputConfig && hasOwn(inputConfig, 'tier1AutoMergeEnabled')) {
    return inputConfig.tier1AutoMergeEnabled === true;
  }
  return false;
}

function collectCandidatePathsAndTierSignals(input) {
  const finding = isPlainObject(input.finding) ? input.finding : null;
  const sources = [];
  if (finding) sources.push(finding);
  sources.push(input);

  const collected = [];
  let hasInvalidContainer = false;
  let preclassifiedTier2 = false;
  const preclassifiedReasons = new Set();

  for (const src of sources) {
    if (
      src.tier === 2
      || src.classification === 'tier2'
      || src.autoMergeAllowed === false
      || src.blastRadiusTier === 2
      || src.remediation?.blastRadiusTier === 2
    ) {
      preclassifiedTier2 = true;
      if (Array.isArray(src.reasons)) {
        for (const r of src.reasons) {
          if (typeof r === 'string' && r.trim()) preclassifiedReasons.add(r.trim());
        }
      }
      if (Array.isArray(src.blastRadiusReasons)) {
        for (const r of src.blastRadiusReasons) {
          if (typeof r === 'string' && r.trim()) preclassifiedReasons.add(r.trim());
        }
      }
      if (Array.isArray(src.remediation?.blastRadiusReasons)) {
        for (const r of src.remediation.blastRadiusReasons) {
          if (typeof r === 'string' && r.trim()) preclassifiedReasons.add(r.trim());
        }
      }
    }

    if (hasOwn(src, 'pathResults') && src.pathResults !== undefined) {
      if (!Array.isArray(src.pathResults) || src.pathResults.length === 0) {
        hasInvalidContainer = true;
      } else {
        for (const entry of src.pathResults) {
          if (isPlainObject(entry) && hasOwn(entry, 'input')) {
            collected.push(entry.input);
          } else if (isPlainObject(entry) && typeof entry.normalizedPath === 'string') {
            collected.push(entry.normalizedPath);
          } else {
            hasInvalidContainer = true;
          }
        }
      }
    }

    for (const key of PATH_ARRAY_KEYS) {
      if (hasOwn(src, key) && src[key] !== undefined) {
        if (!Array.isArray(src[key]) || src[key].length === 0) {
          hasInvalidContainer = true;
        } else {
          collected.push(...src[key]);
        }
      }
    }

    for (const key of PATH_SCALAR_KEYS) {
      if (hasOwn(src, key) && src[key] !== undefined) {
        collected.push(src[key]);
      }
    }
  }

  return {
    collected,
    hasInvalidContainer,
    preclassifiedTier2,
    preclassifiedReasons: [...preclassifiedReasons],
  };
}

function resolveFirstDefined(obj, keys) {
  for (const key of keys) {
    if (hasOwn(obj, key) && obj[key] !== undefined) {
      return { found: true, key, value: obj[key] };
    }
  }
  return { found: false, key: null, value: undefined };
}

function failReceipt(code, reason, extra = {}) {
  return {
    ok: false,
    valid: false,
    code,
    reason,
    verdict: null,
    repairProvider: null,
    reviewProvider: null,
    repairAgentId: null,
    reviewAgentId: null,
    reviewedSha: null,
    ...extra,
  };
}

// ─── Cross-Provider Review Receipt Validation (D10 / A10) ───────────────────

/**
 * Validate an independent cross-provider review receipt for a self-heal repair.
 *
 * Rejects (fail closed):
 * - Missing or non-object receipts (`REVIEW_RECEIPT_MISSING`, `INVALID_REVIEW_RECEIPT`)
 * - Missing or non-PASS verdicts (`REVIEW_NOT_PASSED`)
 * - Missing, empty, or mismatched repair/review providers (`INVALID_REPAIR_PROVIDER`,
 *   `REPAIR_PROVIDER_MISMATCH`, `SAME_PROVIDER_REVIEW`) using `checkTriageIndependence`
 * - Missing/mismatched or identical agent IDs (`REPAIR_AGENT_MISMATCH`,
 *   `REVIEW_AGENT_MISMATCH`, `SAME_PROVIDER_REVIEW`)
 * - Missing, malformed, or mismatched 40-hex `reviewedSha` (`MISSING_REVIEWED_SHA`,
 *   `INVALID_REVIEWED_SHA`, `REVIEWED_SHA_MISMATCH`)
 *
 * @param {unknown} receipt
 * @param {{
 *   repairProvider?: string | null,
 *   repairAgentId?: string | null,
 *   reviewAgentId?: string | null,
 *   expectedSha?: string | null,
 *   reviewedSha?: string | null,
 *   headSha?: string | null,
 * }} [options]
 * @returns {{
 *   ok: boolean,
 *   valid: boolean,
 *   code: string,
 *   reason: string,
 *   verdict: string | null,
 *   repairProvider: string | null,
 *   reviewProvider: string | null,
 *   repairAgentId: string | null,
 *   reviewAgentId: string | null,
 *   reviewedSha: string | null,
 * }}
 */
export function validateReviewReceipt(receipt, options = {}) {
  const opts = isPlainObject(options) ? options : {};

  if (receipt === undefined || receipt === null) {
    return failReceipt(
      'REVIEW_RECEIPT_MISSING',
      'Cross-provider review receipt is required for Tier-1 auto-merge (D10)',
    );
  }
  if (!isPlainObject(receipt)) {
    return failReceipt(
      'INVALID_REVIEW_RECEIPT',
      'Review receipt must be a plain object',
    );
  }

  const rawVerdict = normalizeNonEmptyString(receipt.verdict);
  const verdict = rawVerdict ? rawVerdict.toUpperCase() : null;
  if (verdict !== 'PASS') {
    return failReceipt(
      'REVIEW_NOT_PASSED',
      `Review receipt verdict must be PASS (got ${JSON.stringify(receipt.verdict ?? null)})`,
      { verdict },
    );
  }

  const receiptRepairProvider = normalizeNonEmptyString(receipt.repairProvider);
  const optionRepairProvider = normalizeNonEmptyString(opts.repairProvider);
  if (
    receiptRepairProvider
    && optionRepairProvider
    && receiptRepairProvider.toLowerCase() !== optionRepairProvider.toLowerCase()
  ) {
    return failReceipt(
      'REPAIR_PROVIDER_MISMATCH',
      `Review receipt repairProvider "${receiptRepairProvider}" does not match expected "${optionRepairProvider}"`,
      { verdict, repairProvider: receiptRepairProvider },
    );
  }
  const effectiveRepairProvider = optionRepairProvider ?? receiptRepairProvider;

  const receiptReviewProvider = normalizeNonEmptyString(receipt.reviewProvider);
  const independence = checkTriageIndependence(effectiveRepairProvider, receiptReviewProvider);
  if (!independence.ok) {
    const code = independence.code === 'INVALID_HUNT_PROVIDER'
      ? 'INVALID_REPAIR_PROVIDER'
      : 'SAME_PROVIDER_REVIEW';
    return failReceipt(code, independence.reason, {
      verdict,
      repairProvider: independence.huntProvider,
      reviewProvider: independence.triageProvider,
    });
  }

  const receiptRepairAgentId = normalizeNonEmptyString(receipt.repairAgentId);
  const optionRepairAgentId = normalizeNonEmptyString(opts.repairAgentId);
  if (
    receiptRepairAgentId
    && optionRepairAgentId
    && receiptRepairAgentId.toLowerCase() !== optionRepairAgentId.toLowerCase()
  ) {
    return failReceipt(
      'REPAIR_AGENT_MISMATCH',
      `Review receipt repairAgentId "${receiptRepairAgentId}" does not match expected "${optionRepairAgentId}"`,
      {
        verdict,
        repairProvider: independence.huntProvider,
        reviewProvider: independence.triageProvider,
        repairAgentId: receiptRepairAgentId,
      },
    );
  }
  const effectiveRepairAgentId = optionRepairAgentId ?? receiptRepairAgentId;

  const receiptReviewAgentId = normalizeNonEmptyString(receipt.reviewAgentId);
  const optionReviewAgentId = normalizeNonEmptyString(opts.reviewAgentId);
  if (
    receiptReviewAgentId
    && optionReviewAgentId
    && receiptReviewAgentId.toLowerCase() !== optionReviewAgentId.toLowerCase()
  ) {
    return failReceipt(
      'REVIEW_AGENT_MISMATCH',
      `Review receipt reviewAgentId "${receiptReviewAgentId}" does not match expected "${optionReviewAgentId}"`,
      {
        verdict,
        repairProvider: independence.huntProvider,
        reviewProvider: independence.triageProvider,
        repairAgentId: effectiveRepairAgentId,
        reviewAgentId: receiptReviewAgentId,
      },
    );
  }
  const effectiveReviewAgentId = receiptReviewAgentId ?? optionReviewAgentId;

  if (
    effectiveRepairAgentId
    && effectiveReviewAgentId
    && effectiveRepairAgentId.toLowerCase() === effectiveReviewAgentId.toLowerCase()
  ) {
    return failReceipt(
      'SAME_PROVIDER_REVIEW',
      `D10 violation: reviewAgentId "${effectiveReviewAgentId}" must differ from repairAgentId`,
      {
        verdict,
        repairProvider: independence.huntProvider,
        reviewProvider: independence.triageProvider,
        repairAgentId: effectiveRepairAgentId,
        reviewAgentId: effectiveReviewAgentId,
      },
    );
  }

  const shaCheck = parseCommitSha(receipt.reviewedSha);
  if (!shaCheck.ok) {
    const isMissing = shaCheck.code === 'MISSING';
    return failReceipt(
      isMissing ? 'MISSING_REVIEWED_SHA' : 'INVALID_REVIEWED_SHA',
      isMissing
        ? 'Review receipt reviewedSha is required for SHA-pinned promotion (A10)'
        : 'Review receipt reviewedSha must be an exact 40-hex commit SHA (A10)',
      {
        verdict,
        repairProvider: independence.huntProvider,
        reviewProvider: independence.triageProvider,
        repairAgentId: effectiveRepairAgentId,
        reviewAgentId: effectiveReviewAgentId,
      },
    );
  }

  const reviewedSha = shaCheck.sha;
  const expectedCandidates = [
    { key: 'expectedSha', val: opts.expectedSha },
    { key: 'reviewedSha', val: opts.reviewedSha },
    { key: 'headSha', val: opts.headSha },
  ];
  for (const candidate of expectedCandidates) {
    if (candidate.val === undefined) continue;
    const expectedParsed = parseCommitSha(candidate.val);
    if (!expectedParsed.ok) {
      return failReceipt(
        expectedParsed.code === 'MISSING'
          ? (candidate.key === 'headSha' ? 'MISSING_HEAD_SHA' : 'MISSING_REVIEWED_SHA')
          : (candidate.key === 'headSha' ? 'INVALID_HEAD_SHA' : 'INVALID_REVIEWED_SHA'),
        `${candidate.key} must be an exact 40-hex commit SHA (A10)`,
        {
          verdict,
          repairProvider: independence.huntProvider,
          reviewProvider: independence.triageProvider,
          repairAgentId: effectiveRepairAgentId,
          reviewAgentId: effectiveReviewAgentId,
          reviewedSha,
        },
      );
    }
    if (expectedParsed.sha !== reviewedSha) {
      return failReceipt(
        'REVIEWED_SHA_MISMATCH',
        `Review receipt reviewedSha (${reviewedSha}) does not match ${candidate.key} (${expectedParsed.sha}) (A10)`,
        {
          verdict,
          repairProvider: independence.huntProvider,
          reviewProvider: independence.triageProvider,
          repairAgentId: effectiveRepairAgentId,
          reviewAgentId: effectiveReviewAgentId,
          reviewedSha,
        },
      );
    }
  }

  return {
    ok: true,
    valid: true,
    code: 'REVIEW_RECEIPT_VALID',
    reason: 'Cross-provider PASS review receipt is valid and SHA-pinned',
    verdict,
    repairProvider: independence.huntProvider,
    reviewProvider: independence.triageProvider,
    repairAgentId: effectiveRepairAgentId,
    reviewAgentId: effectiveReviewAgentId,
    reviewedSha,
  };
}

// ─── 2-Tier Auto-Merge Promotion Gate (D06 / D10 / A10 / A13) ────────────────

/**
 * Evaluate the fail-closed 2-tier promotion gate for a self-heal finding.
 *
 * Evaluation order (fail closed):
 * 1. Target validity + blast-radius classification (`classifyBlastRadius` &
 *    `canAutoPromoteFinding`). Tier-2 protected paths (auth, RBAC, governance,
 *    sandbox/containment, config/secrets, protected vault) and any ambiguous,
 *    invalid, empty, or unmapped path unconditionally reject auto-merge and
 *    auto-promote even when `tier1AutoMergeEnabled === true` (D06/A13).
 * 2. Opt-in `tier1AutoMergeEnabled === true` gate (defaults to staging
 *    `awaiting_operator_approval`).
 * 3. Pause-all kill switch check.
 * 4. Cross-provider review receipt validation (`validateReviewReceipt`, D10).
 * 5. Exact 40-hex `reviewedSha` vs current `headSha` pin check (A10).
 * 6. Authoritative `assertPromotionAllowed` check from `self-heal-engine.js`.
 *
 * @param {Object} input
 * @param {Object} [options]
 * @returns {Object} Gate decision with `allowed`, `code`, `reason`, `tier`,
 *   `nextState`, `requiresOperatorApproval`, `classification`, and details.
 */
export function evaluateTier1AutoMergeGate(input, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const baseDir = opts.baseDir ?? input?.baseDir ?? input?.projectDir;
  const tier1AutoMergeEnabled = resolveEffectiveTier1Flag(input, opts);

  if (!isPlainObject(input)) {
    const classification = classifyBlastRadius(null, { baseDir });
    return {
      allowed: false,
      code: 'INVALID_PROMOTION_TARGET',
      reason: 'Auto-merge gate target must be a plain object',
      tier: 2,
      nextState: 'awaiting_operator_approval',
      requiresOperatorApproval: true,
      reasons: ['invalid_promotion_target'],
      classification,
      promotionDecision: null,
      reviewReceipt: null,
      reviewedSha: null,
      headSha: null,
    };
  }

  const {
    collected,
    hasInvalidContainer,
    preclassifiedTier2,
    preclassifiedReasons,
  } = collectCandidatePathsAndTierSignals(input);

  const promotionTarget = hasInvalidContainer
    ? {
        paths: null,
        ...(preclassifiedTier2 ? { tier: 2, reasons: preclassifiedReasons } : {}),
      }
    : {
        paths: collected,
        ...(preclassifiedTier2 ? { tier: 2, reasons: preclassifiedReasons } : {}),
      };

  const baseDecision = canAutoPromoteFinding(promotionTarget, {
    config: { tier1AutoMergeEnabled: true },
    baseDir,
  });

  if (baseDecision.tier !== 1 || !baseDecision.allowed) {
    return {
      allowed: false,
      code: 'TIER2_OPERATOR_APPROVAL_REQUIRED',
      reason: baseDecision.reason,
      tier: 2,
      nextState: 'awaiting_operator_approval',
      requiresOperatorApproval: true,
      reasons: baseDecision.reasons,
      classification: baseDecision.classification,
      promotionDecision: baseDecision,
      reviewReceipt: null,
      reviewedSha: null,
      headSha: null,
    };
  }

  // Tier 1: stage awaiting_operator_approval by default unless opt-in is strictly true.
  const disabledDecision = canAutoPromoteFinding(promotionTarget, {
    config: { tier1AutoMergeEnabled },
    baseDir,
  });
  if (!disabledDecision.allowed) {
    return {
      allowed: false,
      code: disabledDecision.code,
      reason: disabledDecision.reason,
      tier: 1,
      nextState: 'awaiting_operator_approval',
      requiresOperatorApproval: true,
      reasons: disabledDecision.reasons,
      classification: disabledDecision.classification,
      promotionDecision: disabledDecision,
      reviewReceipt: null,
      reviewedSha: null,
      headSha: null,
    };
  }

  // Pause-all kill switch blocks autonomous promotion.
  if (resolvePauseAll(input) || resolvePauseAll(opts)) {
    return {
      allowed: false,
      code: 'PAUSE_ALL_ACTIVE',
      reason: 'Pause all kill switch is active; Tier-1 auto-merge is blocked',
      tier: 1,
      nextState: 'awaiting_operator_approval',
      requiresOperatorApproval: true,
      reasons: ['pause_all_active'],
      classification: disabledDecision.classification,
      promotionDecision: disabledDecision,
      reviewReceipt: null,
      reviewedSha: null,
      headSha: null,
    };
  }

  // Per-target fail-closed pause (e.g., after a canary rollback conflict).
  const gateProjectDir = normalizeNonEmptyString(opts.projectDir ?? input.projectDir);
  if (gateProjectDir) {
    const gateTargetBranch = normalizeNonEmptyString(opts.targetBranch ?? input.targetBranch) ?? 'main';
    const paused = isTargetAutoMergePaused({
      projectDir: gateProjectDir,
      targetBranch: gateTargetBranch,
      db: opts.db ?? input.db,
      projectId: opts.projectId ?? input.projectId,
    });
    if (paused) {
      return {
        allowed: false,
        code: 'TARGET_AUTO_MERGE_PAUSED',
        reason: `Auto-merge is paused for target "${gateTargetBranch}" pending operator review`,
        tier: 1,
        nextState: 'needs_operator_attention',
        requiresOperatorApproval: true,
        reasons: ['target_auto_merge_paused'],
        classification: disabledDecision.classification,
        promotionDecision: disabledDecision,
        reviewReceipt: null,
        reviewedSha: null,
        headSha: null,
      };
    }
  }

  // Resolve exact HEAD SHA candidate before validating receipt SHA pinning.
  const headField = resolveFirstDefined(input, [
    'headSha',
    'currentHeadSha',
    'sourceHeadSha',
    'currentSha',
  ]);
  const receipt = hasOwn(input, 'reviewReceipt')
    ? input.reviewReceipt
    : (hasOwn(input, 'receipt') ? input.receipt : undefined);

  const findingRepairProvider = isPlainObject(input.finding)
    ? input.finding.repairProvider ?? input.finding.remediation?.repairProvider
    : undefined;
  const repairProvider = input.repairProvider ?? findingRepairProvider ?? input.remediation?.repairProvider;
  const repairAgentId = input.repairAgentId ?? input.finding?.repairAgentId ?? input.remediation?.repairAgentId;
  const reviewAgentId = input.reviewAgentId;

  const receiptResult = validateReviewReceipt(receipt, {
    repairProvider,
    repairAgentId,
    reviewAgentId,
    reviewedSha: hasOwn(input, 'reviewedSha') ? input.reviewedSha : undefined,
  });

  if (!receiptResult.ok) {
    return {
      allowed: false,
      code: receiptResult.code,
      reason: receiptResult.reason,
      tier: 1,
      nextState: 'awaiting_operator_approval',
      requiresOperatorApproval: true,
      reasons: [receiptResult.code.toLowerCase()],
      classification: disabledDecision.classification,
      promotionDecision: disabledDecision,
      reviewReceipt: receiptResult,
      reviewedSha: receiptResult.reviewedSha,
      headSha: null,
    };
  }

  // Require exact 40-hex HEAD SHA and prove it matches receipt.reviewedSha (A10).
  const headCheck = parseCommitSha(headField.found ? headField.value : undefined);
  if (!headCheck.ok) {
    const code = headCheck.code === 'MISSING' ? 'MISSING_HEAD_SHA' : 'INVALID_HEAD_SHA';
    const reason = headCheck.code === 'MISSING'
      ? 'Current HEAD commit SHA is required to verify pinned Tier-1 auto-merge (A10)'
      : 'Current HEAD commit SHA must be an exact 40-hex SHA (A10)';
    return {
      allowed: false,
      code,
      reason,
      tier: 1,
      nextState: 'awaiting_operator_approval',
      requiresOperatorApproval: true,
      reasons: [code.toLowerCase()],
      classification: disabledDecision.classification,
      promotionDecision: disabledDecision,
      reviewReceipt: receiptResult,
      reviewedSha: receiptResult.reviewedSha,
      headSha: null,
    };
  }

  if (headCheck.sha !== receiptResult.reviewedSha) {
    return {
      allowed: false,
      code: 'REVIEWED_SHA_MISMATCH',
      reason: `HEAD SHA (${headCheck.sha}) does not match reviewed SHA (${receiptResult.reviewedSha}) (A10)`,
      tier: 1,
      nextState: 'awaiting_operator_approval',
      requiresOperatorApproval: true,
      reasons: ['reviewed_sha_mismatch'],
      classification: disabledDecision.classification,
      promotionDecision: disabledDecision,
      reviewReceipt: receiptResult,
      reviewedSha: receiptResult.reviewedSha,
      headSha: headCheck.sha,
    };
  }

  // Final authoritative assertion through self-heal-engine.js promotion gate.
  const promotionDecision = assertPromotionAllowed(promotionTarget, {
    config: { tier1AutoMergeEnabled: true },
    baseDir,
  });

  return {
    allowed: true,
    code: 'TIER1_AUTO_MERGE_ALLOWED',
    reason: 'Tier-1 finding passed cross-provider review with exact 40-hex SHA pin under tier1AutoMergeEnabled=true',
    tier: 1,
    nextState: 'auto_merge_eligible',
    requiresOperatorApproval: false,
    reasons: [],
    classification: promotionDecision.classification,
    promotionDecision,
    reviewReceipt: receiptResult,
    reviewedSha: receiptResult.reviewedSha,
    headSha: headCheck.sha,
  };
}

/**
 * Assert that Tier-1 auto-merge/auto-promote is permitted.
 * Throws `SelfHealEngineError` with the specific gate code whenever denied.
 *
 * @param {Object} input
 * @param {Object} [options]
 * @returns {Object} The allowed decision returned by `evaluateTier1AutoMergeGate`.
 */
export function assertTier1AutoMergeAllowed(input, options = {}) {
  const decision = evaluateTier1AutoMergeGate(input, options);
  if (!decision.allowed) {
    throw new SelfHealEngineError(decision.reason, decision.code, decision);
  }
  return decision;
}

// ─── Explicit Operator Approve & Close Pin Helper (D06 / A10 / A13) ──────────

function failOperatorPin(code, reason, extra = {}, throwOnError = false) {
  const result = {
    ok: false,
    approved: false,
    code,
    reason,
    approvedBy: null,
    role: null,
    action: null,
    approvedSha: null,
    pinnedSha: null,
    headSha: null,
    approvedAt: null,
    ...extra,
  };
  if (throwOnError) {
    throw new SelfHealEngineError(reason, code, result);
  }
  return result;
}

/**
 * Verify an explicit operator Approve & Close pin against the exact current
 * 40-hex HEAD commit SHA (D06/A10/A13).
 *
 * Enforces:
 * - Explicit approval is present and not negated (`approved === false` rejected)
 * - Non-empty operator identifier (`approvedBy` / `operatorId` / `actor`)
 * - Operator role authority when `role` is provided (`admin` or `operator` only;
 *   rejects `viewer`, `agent`, `worker`, `reviewer`, and `isAgent: true`)
 * - Exact 40-hex `approvedSha` / `pinnedSha` / `reviewedSha`
 * - Exact 40-hex `headSha` / `currentHeadSha` / `sourceHeadSha` / `currentSha` / `targetSha`
 * - Zero SHA drift (`pinnedSha === headSha`, and matches `reviewReceipt.reviewedSha` if supplied)
 *
 * @param {Object} input
 * @param {{ throwOnError?: boolean, now?: string | number | Date, maxAgeMs?: number }} [options]
 * @returns {Object}
 */
export function verifyOperatorApprovalPin(input, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const throwOnError = opts.throwOnError === true;

  if (!isPlainObject(input)) {
    return failOperatorPin(
      'INVALID_OPERATOR_APPROVAL',
      'Operator approval pin payload must be a plain object',
      {},
      throwOnError,
    );
  }

  if (input.approved === false || input.explicitApproval === false) {
    return failOperatorPin(
      'OPERATOR_APPROVAL_REQUIRED',
      'Explicit operator Approve & Close confirmation is required (D06/A13)',
      {},
      throwOnError,
    );
  }

  if (input.isAgent === true) {
    return failOperatorPin(
      'OPERATOR_ROLE_REQUIRED',
      'Agents cannot satisfy operator Approve & Close gates (D06/A13)',
      {},
      throwOnError,
    );
  }

  const approverField = resolveFirstDefined(input, ['approvedBy', 'operatorId', 'actor']);
  const approvedBy = approverField.found ? normalizeNonEmptyString(approverField.value) : null;
  if (!approvedBy) {
    return failOperatorPin(
      'MISSING_OPERATOR_APPROVER',
      'Operator identifier (approvedBy / operatorId / actor) is required (D06/A13)',
      {},
      throwOnError,
    );
  }

  let normalizedRole = null;
  if (hasOwn(input, 'role') && input.role !== undefined) {
    const rawRole = normalizeNonEmptyString(input.role);
    normalizedRole = rawRole ? rawRole.toLowerCase() : null;
    if (!normalizedRole || !ALLOWED_OPERATOR_ROLES.has(normalizedRole)) {
      return failOperatorPin(
        'OPERATOR_ROLE_REQUIRED',
        `Role ${JSON.stringify(input.role)} is not authorized for Approve & Close; requires admin or operator (A07/A13)`,
        { approvedBy, role: normalizedRole },
        throwOnError,
      );
    }
  }

  let normalizedAction = 'approve_and_close';
  if (hasOwn(input, 'action') && input.action !== undefined) {
    const rawAction = normalizeNonEmptyString(input.action);
    normalizedAction = rawAction ? rawAction.toLowerCase() : null;
    if (!normalizedAction || !ALLOWED_OPERATOR_ACTIONS.has(normalizedAction)) {
      return failOperatorPin(
        'INVALID_APPROVAL_ACTION',
        `Invalid operator approval action ${JSON.stringify(input.action)}; expected approve_and_close`,
        { approvedBy, role: normalizedRole, action: normalizedAction },
        throwOnError,
      );
    }
  }

  const pinField = resolveFirstDefined(input, ['approvedSha', 'pinnedSha', 'reviewedSha']);
  const pinCheck = parseCommitSha(pinField.found ? pinField.value : undefined);
  if (!pinCheck.ok) {
    const code = pinCheck.code === 'MISSING' ? 'MISSING_APPROVED_SHA' : 'INVALID_APPROVED_SHA';
    return failOperatorPin(
      code,
      pinCheck.code === 'MISSING'
        ? 'Operator approval must be pinned to an exact 40-hex commit SHA (A10)'
        : 'Operator approvedSha must be an exact 40-hex commit SHA (A10)',
      { approvedBy, role: normalizedRole, action: normalizedAction },
      throwOnError,
    );
  }

  const headField = resolveFirstDefined(input, [
    'headSha',
    'currentHeadSha',
    'sourceHeadSha',
    'currentSha',
    'targetSha',
  ]);
  const headCheck = parseCommitSha(headField.found ? headField.value : undefined);
  if (!headCheck.ok) {
    const code = headCheck.code === 'MISSING' ? 'MISSING_HEAD_SHA' : 'INVALID_HEAD_SHA';
    return failOperatorPin(
      code,
      headCheck.code === 'MISSING'
        ? 'Current HEAD commit SHA is required to verify operator approval pin (A10)'
        : 'Current HEAD commit SHA must be an exact 40-hex SHA (A10)',
      {
        approvedBy,
        role: normalizedRole,
        action: normalizedAction,
        approvedSha: pinCheck.sha,
        pinnedSha: pinCheck.sha,
      },
      throwOnError,
    );
  }

  if (pinCheck.sha !== headCheck.sha) {
    return failOperatorPin(
      'OPERATOR_APPROVAL_SHA_DRIFT',
      `Stale operator approval: pinned SHA (${pinCheck.sha}) does not match HEAD (${headCheck.sha}) (A10)`,
      {
        approvedBy,
        role: normalizedRole,
        action: normalizedAction,
        approvedSha: pinCheck.sha,
        pinnedSha: pinCheck.sha,
        headSha: headCheck.sha,
      },
      throwOnError,
    );
  }

  if (hasOwn(input, 'reviewReceipt') && input.reviewReceipt !== undefined && input.reviewReceipt !== null) {
    if (!isPlainObject(input.reviewReceipt)) {
      return failOperatorPin(
        'INVALID_REVIEW_RECEIPT',
        'Attached reviewReceipt must be a plain object',
        {
          approvedBy,
          role: normalizedRole,
          action: normalizedAction,
          approvedSha: pinCheck.sha,
          pinnedSha: pinCheck.sha,
          headSha: headCheck.sha,
        },
        throwOnError,
      );
    }
    if (hasOwn(input.reviewReceipt, 'reviewedSha') && input.reviewReceipt.reviewedSha !== undefined) {
      const receiptShaCheck = parseCommitSha(input.reviewReceipt.reviewedSha);
      if (!receiptShaCheck.ok) {
        return failOperatorPin(
          receiptShaCheck.code === 'MISSING' ? 'MISSING_REVIEWED_SHA' : 'INVALID_REVIEWED_SHA',
          'Attached reviewReceipt.reviewedSha must be an exact 40-hex commit SHA (A10)',
          {
            approvedBy,
            role: normalizedRole,
            action: normalizedAction,
            approvedSha: pinCheck.sha,
            pinnedSha: pinCheck.sha,
            headSha: headCheck.sha,
          },
          throwOnError,
        );
      }
      if (receiptShaCheck.sha !== pinCheck.sha) {
        return failOperatorPin(
          'OPERATOR_APPROVAL_SHA_DRIFT',
          `Operator approval SHA (${pinCheck.sha}) does not match reviewReceipt.reviewedSha (${receiptShaCheck.sha}) (A10)`,
          {
            approvedBy,
            role: normalizedRole,
            action: normalizedAction,
            approvedSha: pinCheck.sha,
            pinnedSha: pinCheck.sha,
            headSha: headCheck.sha,
          },
          throwOnError,
        );
      }
    }
  }

  let approvedAtIso = null;
  if (hasOwn(input, 'approvedAt') && input.approvedAt !== undefined && input.approvedAt !== null) {
    const parsedMs = input.approvedAt instanceof Date
      ? input.approvedAt.getTime()
      : (typeof input.approvedAt === 'number'
          ? input.approvedAt
          : (typeof input.approvedAt === 'string' && input.approvedAt.trim()
              ? Date.parse(input.approvedAt.trim())
              : NaN));
    if (!Number.isFinite(parsedMs)) {
      return failOperatorPin(
        'INVALID_APPROVAL_TIMESTAMP',
        'approvedAt must be a valid timestamp',
        {
          approvedBy,
          role: normalizedRole,
          action: normalizedAction,
          approvedSha: pinCheck.sha,
          pinnedSha: pinCheck.sha,
          headSha: headCheck.sha,
        },
        throwOnError,
      );
    }
    approvedAtIso = new Date(parsedMs).toISOString();

    if (typeof opts.maxAgeMs === 'number' && Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs > 0) {
      const nowMs = opts.now instanceof Date
        ? opts.now.getTime()
        : (typeof opts.now === 'number'
            ? opts.now
            : (typeof opts.now === 'string' && opts.now.trim()
                ? Date.parse(opts.now.trim())
                : Date.now()));
      if (!Number.isFinite(nowMs)) {
        return failOperatorPin(
          'INVALID_APPROVAL_TIMESTAMP',
          'options.now must be a valid timestamp',
          {
            approvedBy,
            role: normalizedRole,
            action: normalizedAction,
            approvedSha: pinCheck.sha,
            pinnedSha: pinCheck.sha,
            headSha: headCheck.sha,
            approvedAt: approvedAtIso,
          },
          throwOnError,
        );
      }
      if (nowMs - parsedMs > opts.maxAgeMs) {
        return failOperatorPin(
          'OPERATOR_APPROVAL_EXPIRED',
          'Operator approval pin has expired and must be re-approved at HEAD (A10)',
          {
            approvedBy,
            role: normalizedRole,
            action: normalizedAction,
            approvedSha: pinCheck.sha,
            pinnedSha: pinCheck.sha,
            headSha: headCheck.sha,
            approvedAt: approvedAtIso,
          },
          throwOnError,
        );
      }
    }
  }

  return {
    ok: true,
    approved: true,
    code: 'OPERATOR_APPROVAL_PIN_VALID',
    reason: 'Operator Approve & Close pin matches exact HEAD commit SHA',
    approvedBy,
    role: normalizedRole,
    action: normalizedAction,
    approvedSha: pinCheck.sha,
    pinnedSha: pinCheck.sha,
    headSha: headCheck.sha,
    approvedAt: approvedAtIso,
  };
}

// ─── Safe Git Execution & Redaction Helpers (A08 / A10 / A11 / A12 / A15) ────

function buildRedactOptions(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const redactOpts = {};
  if (isPlainObject(opts.env)) redactOpts.env = opts.env;
  if (Array.isArray(opts.knownSecrets)) redactOpts.knownSecrets = opts.knownSecrets;
  if (opts.includeProcessEnv === false) redactOpts.includeProcessEnv = false;
  return redactOpts;
}

function scrubText(value, redactOpts, maxLen = 0) {
  const scrubbed = scrubEnvAndSecrets(String(value ?? ''), redactOpts);
  if (maxLen > 0 && scrubbed.length > maxLen) {
    return scrubbed.slice(0, maxLen);
  }
  return scrubbed;
}

function assertNoForbiddenGitFlags(args) {
  if (!Array.isArray(args)) {
    throw new SelfHealEngineError('git args must be an array', 'INVALID_GIT_ARGS');
  }
  const hasReset = args[0] === 'reset';
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (
      FORBIDDEN_GIT_FLAGS.has(arg)
      || arg.startsWith('--force-with-lease=')
      || arg.startsWith('--force-if-includes=')
      || (hasReset && arg === '--hard')
    ) {
      throw new SelfHealEngineError(
        `Refusing forbidden destructive git flag "${arg}" (A10/A15)`,
        'FORBIDDEN_GIT_FLAG',
        { flag: arg, args: args.map(String) },
      );
    }
  }
}

function runSafeGit(cwd, args, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const strArgs = args.map(String);
  assertNoForbiddenGitFlags(strArgs);
  if (typeof opts.gitArgsObserver === 'function') {
    opts.gitArgsObserver([...strArgs], { cwd });
  }
  const redactOpts = buildRedactOptions(opts);
  try {
    const output = execFileSync('git', strArgs, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      timeout: opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    });
    return opts.trim === false ? output : output.trim();
  } catch (err) {
    const stderr = err?.stderr ? err.stderr.toString().trim() : '';
    const detail = stderr || err?.message || 'git command failed';
    const scrubbedDetail = scrubText(detail, redactOpts, MAX_SNIPPET_LENGTH);
    const wrapped = new Error(`git ${strArgs[0] || ''} failed: ${scrubbedDetail}`);
    wrapped.code = err?.code;
    wrapped.status = err?.status;
    wrapped.stderr = scrubbedDetail;
    throw wrapped;
  }
}

function resolveClock(clock) {
  const cfg = isPlainObject(clock) ? clock : {};
  const now = typeof cfg.now === 'function' ? cfg.now : () => Date.now();
  const sleep = typeof cfg.sleep === 'function'
    ? cfg.sleep
    : (ms) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (typeof timer?.unref === 'function') timer.unref();
    });
  return { now, sleep };
}

function evaluateCanaryHealthPayload(payload, redactOpts) {
  if (!isPlainObject(payload)) {
    return {
      healthy: false,
      code: 'CANARY_INVALID_JSON',
      reason: 'Health endpoint returned a non-object JSON payload',
    };
  }
  if (payload.ok === false || payload.healthy === false) {
    const detail = typeof payload.error === 'string' && payload.error.trim()
      ? `: ${scrubText(payload.error.trim(), redactOpts, 200)}`
      : '';
    return {
      healthy: false,
      code: 'CANARY_PAYLOAD_UNHEALTHY',
      reason: `Health payload reported unhealthy state${detail}`,
    };
  }
  if (payload.error === true || (typeof payload.error === 'string' && payload.error.trim().length > 0)) {
    const detail = typeof payload.error === 'string'
      ? `: ${scrubText(payload.error.trim(), redactOpts, 200)}`
      : '';
    return {
      healthy: false,
      code: 'CANARY_PAYLOAD_UNHEALTHY',
      reason: `Health payload reported error${detail}`,
    };
  }
  if (isPlainObject(payload.degradation) && payload.degradation.active === true) {
    const warnings = Array.isArray(payload.degradation.warnings)
      ? payload.degradation.warnings.slice(0, 3).map((w) => scrubText(w, redactOpts, 120)).join('; ')
      : '';
    return {
      healthy: false,
      code: 'CANARY_PAYLOAD_DEGRADED',
      reason: warnings
        ? `Health payload reported active degradation: ${warnings}`
        : 'Health payload reported active degradation',
    };
  }
  if (hasOwn(payload, 'status') && payload.status !== undefined && payload.status !== null) {
    if (typeof payload.status !== 'string' || !payload.status.trim()) {
      return {
        healthy: false,
        code: 'CANARY_PAYLOAD_UNHEALTHY',
        reason: 'Health payload status must be a non-empty string',
      };
    }
    const normalizedStatus = payload.status.trim().toLowerCase();
    if (!HEALTHY_STATUS_VALUES.has(normalizedStatus)) {
      return {
        healthy: false,
        code: normalizedStatus === 'degraded' ? 'CANARY_PAYLOAD_DEGRADED' : 'CANARY_PAYLOAD_UNHEALTHY',
        reason: `Health payload reported status "${scrubText(normalizedStatus, redactOpts, 64)}"`,
      };
    }
  }
  return {
    healthy: true,
    code: 'CANARY_HEALTHY',
    reason: 'Health endpoint reported healthy',
  };
}

async function readResponseBody(response) {
  if (typeof response.text === 'function') {
    const rawText = await response.text();
    return { hasText: true, rawText: typeof rawText === 'string' ? rawText : String(rawText ?? ''), parsed: undefined, jsonError: null };
  }
  if (typeof response.json === 'function') {
    try {
      const parsed = await response.json();
      return { hasText: false, rawText: null, parsed, jsonError: null };
    } catch (err) {
      return { hasText: false, rawText: null, parsed: undefined, jsonError: err };
    }
  }
  return { hasText: false, rawText: null, parsed: undefined, jsonError: new Error('Response has neither text() nor json()') };
}

function summarizeRawOrJsonBody(bodyRead, redactOpts) {
  if (bodyRead.hasText) {
    const trimmed = bodyRead.rawText.trim();
    if (!trimmed) {
      return { parsed: undefined, hasParsed: false, snippet: '', jsonError: new Error('Empty response body') };
    }
    try {
      const parsed = JSON.parse(trimmed);
      const redacted = redactAuditValue(parsed, redactOpts);
      return {
        parsed,
        hasParsed: true,
        snippet: scrubText(JSON.stringify(redacted), redactOpts, MAX_SNIPPET_LENGTH),
        jsonError: null,
      };
    } catch (err) {
      return {
        parsed: undefined,
        hasParsed: false,
        snippet: scrubText(trimmed, redactOpts, MAX_SNIPPET_LENGTH),
        jsonError: err,
      };
    }
  }
  if (bodyRead.jsonError) {
    return { parsed: undefined, hasParsed: false, snippet: '', jsonError: bodyRead.jsonError };
  }
  const redacted = redactAuditValue(bodyRead.parsed, redactOpts);
  let serialized = '';
  try {
    serialized = JSON.stringify(redacted) ?? '';
  } catch {
    serialized = String(redacted ?? '');
  }
  return {
    parsed: bodyRead.parsed,
    hasParsed: true,
    snippet: scrubText(serialized, redactOpts, MAX_SNIPPET_LENGTH),
    jsonError: null,
  };
}

// ─── /api/health Canary Monitor (A08 / A12) ─────────────────────────────────

/**
 * Poll `/api/health` over a configurable canary window (default 5 minutes /
 * 300000 ms). Treats HTTP >= 400 (or non-2xx), network/fetch errors, timeouts,
 * non-JSON/unreachable responses, and unhealthy payloads (`ok === false`,
 * `healthy === false`, `error`, `degradation.active === true`, or
 * unhealthy/error/degraded status) as canary failure.
 *
 * All telemetry and error strings are scrubbed via `scrubEnvAndSecrets` and
 * `redactAuditValue` (A08). Never triggers a restart (A12).
 *
 * @param {{
 *   healthUrl?: string,
 *   windowMs?: number,
 *   intervalMs?: number,
 *   timeoutMs?: number,
 *   fetcher?: Function,
 *   clock?: { now?: () => number, sleep?: (ms: number) => Promise<void> },
 *   env?: Record<string, unknown>,
 *   knownSecrets?: string[],
 *   includeProcessEnv?: boolean,
 * }} [options]
 * @returns {Promise<Object>} Redacted canary monitoring outcome & poll telemetry
 */
export async function monitorCanaryHealth(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const redactOpts = buildRedactOptions(opts);
  const windowMs = opts.windowMs ?? DEFAULT_CANARY_WINDOW_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_CANARY_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CANARY_TIMEOUT_MS;
  const rawHealthUrl = opts.healthUrl ?? DEFAULT_CANARY_HEALTH_URL;

  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs < 0) {
    throw new SelfHealEngineError('canary windowMs must be a finite number >= 0', 'INVALID_CANARY_CONFIG');
  }
  if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new SelfHealEngineError('canary intervalMs must be a finite number > 0', 'INVALID_CANARY_CONFIG');
  }
  const healthUrl = normalizeNonEmptyString(rawHealthUrl);
  if (!healthUrl) {
    throw new SelfHealEngineError('canary healthUrl must be a non-empty string', 'INVALID_CANARY_CONFIG');
  }

  const scrubbedHealthUrl = scrubText(healthUrl, redactOpts);
  const fetcher = opts.fetcher ?? globalThis.fetch;
  const { now, sleep } = resolveClock(opts.clock);

  const startedAtMs = now();
  const deadlineMs = startedAtMs + windowMs;
  const polls = [];

  const ssrfCheck = await checkUrl(healthUrl, CANARY_SSRF_POLICY);
  const resolvedIpIsLoopback = !ssrfCheck?.resolvedIp || LOOPBACK_IP_RE.test(ssrfCheck.resolvedIp);
  if (!ssrfCheck?.allowed || !resolvedIpIsLoopback) {
    const rawReason = !ssrfCheck?.allowed
      ? (ssrfCheck?.reason || 'blocked by SSRF policy')
      : `Resolved IP ${ssrfCheck.resolvedIp} is not a loopback address`;
    const failedPoll = {
      index: 0,
      timestampMs: startedAtMs,
      elapsedMs: 0,
      ok: false,
      healthy: false,
      httpStatus: null,
      code: 'CANARY_URL_BLOCKED',
      reason: `Canary healthUrl blocked: ${scrubText(rawReason, redactOpts, MAX_SNIPPET_LENGTH)}`,
    };
    polls.push(failedPoll);
    return redactAuditValue({
      ok: false,
      healthy: false,
      code: failedPoll.code,
      reason: failedPoll.reason,
      healthUrl: scrubbedHealthUrl,
      windowMs,
      intervalMs,
      elapsedMs: 0,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date(startedAtMs).toISOString(),
      pollCount: 1,
      failedPoll,
      polls,
    }, redactOpts);
  }

  if (typeof fetcher !== 'function') {
    const failedPoll = {
      index: 0,
      timestampMs: startedAtMs,
      elapsedMs: 0,
      ok: false,
      healthy: false,
      httpStatus: null,
      code: 'CANARY_FETCHER_UNAVAILABLE',
      reason: 'No fetch implementation available for /api/health canary polling',
    };
    polls.push(failedPoll);
    return redactAuditValue({
      ok: false,
      healthy: false,
      code: failedPoll.code,
      reason: failedPoll.reason,
      healthUrl: scrubbedHealthUrl,
      windowMs,
      intervalMs,
      elapsedMs: 0,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date(startedAtMs).toISOString(),
      pollCount: 1,
      failedPoll,
      polls,
    }, redactOpts);
  }

  const maxPolls = windowMs === 0 ? 1 : Math.ceil(windowMs / intervalMs) + 5;
  let failedPoll = null;
  let index = 0;

  while (index < maxPolls) {
    const pollTimeMs = now();
    const elapsedMs = Math.max(0, pollTimeMs - startedAtMs);
    let pollEntry;

    let controller = null;
    let timeoutHandle = null;
    try {
      const fetchInit = {
        method: 'GET',
        headers: { Accept: 'application/json' },
      };
      if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof AbortController === 'function') {
        controller = new AbortController();
        fetchInit.signal = controller.signal;
        timeoutHandle = setTimeout(() => {
          try { controller.abort(); } catch { /* ignore */ }
        }, timeoutMs);
        if (typeof timeoutHandle?.unref === 'function') timeoutHandle.unref();
      }

      const response = await fetcher(healthUrl, fetchInit);
      if (!response || typeof response !== 'object') {
        pollEntry = {
          index,
          timestampMs: pollTimeMs,
          elapsedMs,
          ok: false,
          healthy: false,
          httpStatus: null,
          code: 'CANARY_HEALTH_UNREACHABLE',
          reason: 'Health endpoint returned an empty/invalid response object',
        };
      } else {
        const httpStatus = typeof response.status === 'number'
          ? response.status
          : (response.ok === false ? 500 : 200);
        const bodyRead = await readResponseBody(response);
        const bodySummary = summarizeRawOrJsonBody(bodyRead, redactOpts);

        if (httpStatus >= 400 || httpStatus < 200 || response.ok === false) {
          pollEntry = {
            index,
            timestampMs: pollTimeMs,
            elapsedMs,
            ok: false,
            healthy: false,
            httpStatus,
            code: 'CANARY_HTTP_ERROR',
            reason: `Health endpoint returned HTTP ${httpStatus}`,
            ...(bodySummary.snippet ? { bodySnippet: bodySummary.snippet } : {}),
          };
        } else if (bodySummary.jsonError || !bodySummary.hasParsed) {
          const errDetail = bodySummary.jsonError?.message
            ? `: ${scrubText(bodySummary.jsonError.message, redactOpts, 200)}`
            : '';
          pollEntry = {
            index,
            timestampMs: pollTimeMs,
            elapsedMs,
            ok: false,
            healthy: false,
            httpStatus,
            code: 'CANARY_INVALID_JSON',
            reason: `Health endpoint returned non-JSON or unreadable payload${errDetail}`,
            ...(bodySummary.snippet ? { bodySnippet: bodySummary.snippet } : {}),
          };
        } else {
          const evaluation = evaluateCanaryHealthPayload(bodySummary.parsed, redactOpts);
          pollEntry = {
            index,
            timestampMs: pollTimeMs,
            elapsedMs,
            ok: evaluation.healthy,
            healthy: evaluation.healthy,
            httpStatus,
            code: evaluation.code,
            reason: evaluation.reason,
            ...(!evaluation.healthy && bodySummary.snippet ? { bodySnippet: bodySummary.snippet } : {}),
          };
        }
      }
    } catch (err) {
      const isTimeout = err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
      const scrubbedErr = scrubText(err?.message || String(err), redactOpts, MAX_SNIPPET_LENGTH);
      pollEntry = {
        index,
        timestampMs: pollTimeMs,
        elapsedMs,
        ok: false,
        healthy: false,
        httpStatus: null,
        code: isTimeout ? 'CANARY_HEALTH_TIMEOUT' : 'CANARY_HEALTH_UNREACHABLE',
        reason: isTimeout
          ? `Health endpoint request timed out: ${scrubbedErr}`
          : `Health endpoint unreachable: ${scrubbedErr}`,
        error: scrubbedErr,
      };
    } finally {
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    }

    polls.push(pollEntry);
    if (!pollEntry.healthy) {
      failedPoll = pollEntry;
      break;
    }

    const afterPollMs = now();
    if (afterPollMs >= deadlineMs) {
      break;
    }
    const waitMs = Math.min(intervalMs, deadlineMs - afterPollMs);
    await sleep(waitMs);
    index += 1;
  }

  const finishedAtMs = now();
  const totalElapsedMs = Math.max(0, finishedAtMs - startedAtMs);
  const healthy = failedPoll === null;

  return redactAuditValue({
    ok: healthy,
    healthy,
    code: healthy ? 'CANARY_HEALTH_PASSED' : failedPoll.code,
    reason: healthy
      ? `Health canary remained healthy for ${totalElapsedMs}ms across ${polls.length} poll(s)`
      : failedPoll.reason,
    healthUrl: scrubbedHealthUrl,
    windowMs,
    intervalMs,
    elapsedMs: totalElapsedMs,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
    pollCount: polls.length,
    failedPoll,
    polls,
  }, redactOpts);
}

// ─── Policy-Bound Tier-1 Auto-Merge Execution (D06 / D10 / A08 / A10 / A11) ──

/**
 * Execute a policy-bound Tier-1 auto-merge under `withRepoIntegrationLock` and
 * `assertNotRuntimeTree` from `src/orchestrator/git-branches.js`.
 *
 * Guarantees:
 * - Rejects orchestrator runtime-tree mutations (A11).
 * - Validates safe git branch refs and clean target working tree.
 * - Resolves live `sourceBranch` HEAD SHA inside the lock and runs
 *   `assertTier1AutoMergeAllowed` immediately before merging so Tier-2 paths
 *   (D06/A13), missing/invalid cross-provider review receipts (D10), and SHA
 *   drift between review and merge (A10) fail closed with target HEAD untouched.
 * - Runs `execFileSync('git', ['merge', '--no-ff', ...])` with `shell: false`,
 *   rejects destructive/force-push flags (A10/A15), and never self-restarts (A12).
 * - Releases the repo integration lock before polling `/api/health` via
 *   `monitorCanaryHealth` (when canary polling is enabled or configured).
 *
 * @param {Object} input
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
export async function executeTier1AutoMerge(input, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const src = isPlainObject(input) ? input : {};
  const redactOpts = buildRedactOptions({ ...src, ...opts });

  const projectDir = normalizeNonEmptyString(opts.projectDir ?? src.projectDir);
  if (!projectDir) {
    throw new SelfHealEngineError(
      'projectDir is required to execute Tier-1 auto-merge',
      'MISSING_PROJECT_DIR',
    );
  }

  // Runtime-tree guardrail (A11) — reject before any lock or git invocation.
  assertNotRuntimeTree(projectDir, 'auto-merge Tier-1 self-heal branch');

  const sourceBranch = normalizeNonEmptyString(opts.sourceBranch ?? src.sourceBranch);
  const targetBranch = normalizeNonEmptyString(opts.targetBranch ?? src.targetBranch) ?? 'main';

  if (!sourceBranch || !isSafeBranchRef(sourceBranch)) {
    throw new SelfHealEngineError(
      `Invalid or unsafe sourceBranch: ${JSON.stringify(opts.sourceBranch ?? src.sourceBranch ?? null)}`,
      'INVALID_SOURCE_BRANCH',
    );
  }
  if (!isSafeBranchRef(targetBranch)) {
    throw new SelfHealEngineError(
      `Invalid or unsafe targetBranch: ${JSON.stringify(opts.targetBranch ?? src.targetBranch ?? null)}`,
      'INVALID_TARGET_BRANCH',
    );
  }
  if (sourceBranch === targetBranch) {
    throw new SelfHealEngineError(
      `sourceBranch and targetBranch must differ (${sourceBranch})`,
      'SAME_SOURCE_AND_TARGET_BRANCH',
    );
  }

  // Fail closed if this target is paused after a previous rollback conflict.
  const pauseCheckContext = {
    projectDir,
    targetBranch,
    db: opts.db ?? src.db,
    projectId: opts.projectId ?? src.projectId,
  };
  if (isTargetAutoMergePaused(pauseCheckContext)) {
    throw new SelfHealEngineError(
      `Auto-merge is paused for target "${targetBranch}" pending operator review`,
      'TARGET_AUTO_MERGE_PAUSED',
      { projectDir: realpathOrResolve(projectDir), targetBranch },
    );
  }

  // Fail closed on policy/Tier-2/D10 before touching git state.
  const preflightHead = src.headSha ?? src.currentHeadSha ?? src.sourceHeadSha ?? src.currentSha;
  if (preflightHead !== undefined) {
    assertTier1AutoMergeAllowed(src, opts);
  } else {
    // Validate blast radius, tier1AutoMergeEnabled, pause-all, and receipt shape early
    // even before resolving live HEAD inside the lock.
    const preliminaryDecision = evaluateTier1AutoMergeGate(src, opts);
    if (!preliminaryDecision.allowed && preliminaryDecision.code !== 'MISSING_HEAD_SHA') {
      throw new SelfHealEngineError(
        preliminaryDecision.reason,
        preliminaryDecision.code,
        preliminaryDecision,
      );
    }
  }

  const gitArgsObserver = opts.gitArgsObserver ?? src.gitArgsObserver;
  const gitTimeoutMs = opts.gitTimeoutMs ?? src.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const gitOpts = {
    gitArgsObserver,
    timeoutMs: gitTimeoutMs,
    ...redactOpts,
  };

  const mergeResult = await withRepoIntegrationLock(projectDir, async () => {
    // Re-check inside lock (A11).
    assertNotRuntimeTree(projectDir, 'auto-merge Tier-1 self-heal branch');

    if (isTargetAutoMergePaused(pauseCheckContext)) {
      throw new SelfHealEngineError(
        `Auto-merge is paused for target "${targetBranch}" pending operator review`,
        'TARGET_AUTO_MERGE_PAUSED',
        { projectDir: realpathOrResolve(projectDir), targetBranch },
      );
    }

    // Confirm git repo and clean working tree.
    const dirtyStatus = runSafeGit(projectDir, ['status', '--porcelain'], gitOpts);
    if (dirtyStatus.length > 0) {
      throw new SelfHealEngineError(
        'Refusing Tier-1 auto-merge: target working tree is dirty',
        'DIRTY_WORKING_TREE',
        { dirtyCount: dirtyStatus.split('\n').filter(Boolean).length },
      );
    }

    // Confirm target branch exists and switch to it if needed.
    const targetHeadBefore = runSafeGit(
      projectDir,
      ['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`],
      gitOpts,
    ).toLowerCase();

    try {
      const currentBranch = runSafeGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD'], gitOpts);
      if (currentBranch !== targetBranch) {
        runSafeGit(projectDir, ['checkout', targetBranch], gitOpts);
      }
    } catch (checkoutErr) {
      throw new SelfHealEngineError(
        `Failed to checkout target branch "${targetBranch}": ${scrubText(checkoutErr?.message || String(checkoutErr), redactOpts, MAX_SNIPPET_LENGTH)}`,
        'TARGET_CHECKOUT_FAILED',
        { sourceBranch, targetBranch, targetHeadBefore },
      );
    }

    // Confirm exact source branch HEAD SHA immediately before merging (A10).
    const sourceHeadSha = runSafeGit(
      projectDir,
      ['rev-parse', '--verify', `refs/heads/${sourceBranch}^{commit}`],
      gitOpts,
    ).toLowerCase();

    if (preflightHead !== undefined) {
      const preflightParsed = parseCommitSha(preflightHead);
      if (!preflightParsed.ok || preflightParsed.sha !== sourceHeadSha) {
        throw new SelfHealEngineError(
          `Source branch "${sourceBranch}" HEAD (${sourceHeadSha}) drifted from expected reviewed HEAD (${String(preflightHead)}) (A10)`,
          'REVIEWED_SHA_MISMATCH',
          { sourceHeadSha, expectedHeadSha: preflightParsed.ok ? preflightParsed.sha : null },
        );
      }
    }

    // Inspect the actual git diff of sourceBranch vs targetBranch so caller
    // metadata (finding.filePath / changedPaths) cannot omit Tier-2 or
    // unmapped files (D06/A13). Use --no-renames and -z so renames expose both
    // paths and non-ASCII/special filenames are never quoted or mangled.
    const rawDiffOutput = runSafeGit(
      projectDir,
      ['diff', '--name-only', '--no-renames', '-z', `${targetHeadBefore}...${sourceHeadSha}`],
      { ...gitOpts, trim: false },
    );
    const gitDiffPaths = rawDiffOutput.split('\0').filter((p) => p.length > 0);
    if (gitDiffPaths.length === 0) {
      throw new SelfHealEngineError(
        `Refusing Tier-1 auto-merge: git diff ${targetHeadBefore.slice(0, 12)}...${sourceHeadSha.slice(0, 12)} is empty (D06/A13)`,
        'EMPTY_MERGE_DIFF',
        { sourceBranch, targetBranch, targetHeadBefore, sourceHeadSha },
      );
    }

    let mergedChangedPaths;
    if (hasOwn(src, 'changedPaths') && src.changedPaths !== undefined) {
      mergedChangedPaths = Array.isArray(src.changedPaths) && src.changedPaths.length > 0
        ? [...new Set([...src.changedPaths, ...gitDiffPaths])]
        : src.changedPaths; // Preserve invalid/empty container so the gate fails closed.
    } else {
      mergedChangedPaths = [...new Set(gitDiffPaths)];
    }

    // Authoritative gate check pinned to live sourceHeadSha and actual git diff paths immediately prior to merge.
    const gate = assertTier1AutoMergeAllowed(
      { ...src, headSha: sourceHeadSha, changedPaths: mergedChangedPaths },
      opts,
    );

    const findingId = normalizeNonEmptyString(src.finding?.findingId ?? src.findingId) ?? 'unknown';
    const mergeMessage = normalizeNonEmptyString(opts.mergeMessage ?? src.mergeMessage)
      ?? `Merge Tier-1 self-heal ${findingId} (${sourceHeadSha.slice(0, 12)})\n\nFinding-ID: ${findingId}\nReviewed-SHA: ${sourceHeadSha}\nBranch: ${sourceBranch}\nMerged-by: synapse-self-heal`;

    try {
      runSafeGit(
        projectDir,
        ['merge', '--no-ff', '--no-edit', '-m', mergeMessage, sourceHeadSha],
        gitOpts,
      );
    } catch (mergeErr) {
      try {
        runSafeGit(projectDir, ['merge', '--abort'], gitOpts);
      } catch {
        // No merge state left to abort.
      }
      throw new SelfHealEngineError(
        `Tier-1 auto-merge failed: ${scrubText(mergeErr?.message || String(mergeErr), redactOpts, MAX_SNIPPET_LENGTH)}`,
        'AUTO_MERGE_FAILED',
        { sourceBranch, targetBranch, targetHeadBefore, sourceHeadSha },
      );
    }

    const mergeCommitSha = runSafeGit(
      projectDir,
      ['rev-parse', '--verify', 'HEAD'],
      gitOpts,
    ).toLowerCase();

    return {
      gate,
      sourceBranch,
      targetBranch,
      targetHeadBefore,
      sourceHeadSha,
      reviewedSha: gate.reviewedSha,
      mergeCommitSha,
    };
  });

  // Poll /api/health canary OUTSIDE the repo integration lock so concurrent
  // operations and subsequent rollback can acquire the lock without deadlock.
  const explicitRunCanary = opts.runCanary ?? src.runCanary;
  const canaryConfig = isPlainObject(opts.canary)
    ? opts.canary
    : (isPlainObject(src.canary) ? src.canary : null);
  const shouldRunCanary = explicitRunCanary === true || (
    explicitRunCanary !== false
    && Boolean(
      canaryConfig
      || opts.fetcher
      || src.fetcher
      || opts.healthUrl
      || src.healthUrl
      || opts.clock
      || src.clock,
    )
  );

  let canary = null;
  if (shouldRunCanary) {
    canary = await monitorCanaryHealth({
      healthUrl: canaryConfig?.healthUrl ?? opts.healthUrl ?? src.healthUrl ?? DEFAULT_CANARY_HEALTH_URL,
      windowMs: canaryConfig?.windowMs ?? opts.windowMs ?? src.windowMs ?? DEFAULT_CANARY_WINDOW_MS,
      intervalMs: canaryConfig?.intervalMs ?? opts.intervalMs ?? src.intervalMs ?? DEFAULT_CANARY_INTERVAL_MS,
      timeoutMs: canaryConfig?.timeoutMs ?? opts.timeoutMs ?? src.timeoutMs ?? DEFAULT_CANARY_TIMEOUT_MS,
      fetcher: canaryConfig?.fetcher ?? opts.fetcher ?? src.fetcher,
      clock: canaryConfig?.clock ?? opts.clock ?? src.clock,
      ...redactOpts,
    });
  }

  const healthy = canary ? canary.ok : true;
  return redactAuditValue({
    ok: healthy,
    merged: true,
    healthy,
    code: canary
      ? (canary.ok ? 'TIER1_AUTO_MERGE_HEALTHY' : 'CANARY_HEALTH_FAILED')
      : 'TIER1_AUTO_MERGE_COMMITTED',
    reason: canary
      ? canary.reason
      : 'Tier-1 auto-merge committed; canary polling was skipped',
    sourceBranch: mergeResult.sourceBranch,
    targetBranch: mergeResult.targetBranch,
    targetHeadBefore: mergeResult.targetHeadBefore,
    sourceHeadSha: mergeResult.sourceHeadSha,
    reviewedSha: mergeResult.reviewedSha,
    mergeCommitSha: mergeResult.mergeCommitSha,
    gate: mergeResult.gate,
    canary,
  }, redactOpts);
}

// ─── Non-Destructive Canary Rollback & Conflict Recovery (A08/A10/A11/A12/A15)

function transitionRemediationNeedsOperatorAttention(db, params) {
  if (!db || !params.projectId || !params.findingId) return null;
  if (!hasTable(db, 'self_heal_remediations')) return null;

  const existing = db.prepare(
    'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
  ).get(params.projectId, params.findingId);
  if (!existing) return null;

  db.prepare(`
    UPDATE self_heal_remediations
    SET state = 'needs_operator_attention',
        retry_count = retry_count + 1,
        cooldown_until = @cooldown_until,
        last_error = @last_error,
        updated_at = @updated_at
    WHERE project_id = @project_id AND finding_id = @finding_id
      AND state NOT IN ('dismissed', 'halted', 'resolved', 'awaiting_operator_approval')
  `).run({
    project_id: params.projectId,
    finding_id: params.findingId,
    cooldown_until: params.cooldownUntil,
    last_error: params.lastError,
    updated_at: params.updatedAt,
  });

  const updated = db.prepare(
    'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
  ).get(params.projectId, params.findingId);
  return mapRemediationRow(updated);
}

function tryAbortRevertCleanly(projectDir, gitOpts) {
  try {
    runSafeGit(projectDir, ['rev-parse', '--verify', '--quiet', 'REVERT_HEAD'], gitOpts);
  } catch {
    return;
  }
  try {
    runSafeGit(projectDir, ['revert', '--abort'], gitOpts);
  } catch {
    // Best-effort abort; tree cleanliness is verified immediately afterward.
  }
}

function persistTargetConflictPause(params) {
  const {
    projectDir,
    targetBranch,
    synapseDir,
    db,
    projectId,
    findingId,
    taskId,
    mergeCommitSha,
    targetHeadBefore,
    targetHeadAfter,
    targetTreeClean,
    revertBranch,
    rollbackMethod,
    scrubbedError,
    cooldownHours,
    cooldownUntil,
    canary,
    redactOpts,
    nowIso,
  } = params;

  const targetKey = normalizeTargetKey(projectDir, targetBranch);
  const pauseRecord = redactAuditValue({
    targetKey,
    projectDir: realpathOrResolve(projectDir),
    targetBranch,
    findingId: findingId ?? null,
    taskId: taskId ?? null,
    mergeCommitSha,
    revertBranch,
    rollbackMethod,
    reason: scrubbedError,
    pausedAt: nowIso,
    cooldownUntil,
  }, redactOpts);

  pausedAutoMergeTargets.set(targetKey, pauseRecord);

  let selfHealEnabledPersistedFalse = false;
  let configPersistError = null;
  if (synapseDir) {
    try {
      saveSelfHealConfig(synapseDir, { selfHealEnabled: false });
      selfHealEnabledPersistedFalse = true;
    } catch (cfgErr) {
      configPersistError = scrubText(cfgErr?.message || String(cfgErr), redactOpts, MAX_SNIPPET_LENGTH);
    }
  }

  let incident = null;
  let remediation = null;
  if (db && projectId) {
    ensureSelfHealEngineTables(db);
    remediation = transitionRemediationNeedsOperatorAttention(db, {
      projectId,
      findingId,
      cooldownUntil,
      lastError: scrubbedError,
      updatedAt: nowIso,
    });
    incident = recordIncident(db, {
      projectId,
      findingId: findingId ?? null,
      taskId: taskId ?? remediation?.taskId ?? null,
      eventType: 'canary_rollback_conflict_paused',
      severity: 'critical',
      message: `Canary rollback failed/conflicted for merge ${mergeCommitSha.slice(0, 12)} on ${targetBranch}; auto-merge halted and paused pending operator review (${revertBranch}): ${scrubbedError}`,
      details: {
        targetKey,
        projectDir: realpathOrResolve(projectDir),
        targetBranch,
        mergeCommitSha,
        targetHeadBefore,
        targetHeadAfter,
        targetTreeClean,
        revertBranch,
        revertBranchRetained: Boolean(revertBranch),
        rollbackMethod,
        autoMergeHalted: true,
        paused: true,
        selfHealEnabledPersistedFalse,
        ...(configPersistError ? { configPersistError } : {}),
        cooldownHours,
        cooldownUntil,
        error: scrubbedError,
        ...(canary ? { canary } : {}),
      },
      redactOptions: redactOpts,
      createdAt: nowIso,
    });
  }

  return {
    targetKey,
    pauseRecord,
    selfHealEnabledPersistedFalse,
    configPersistError,
    incident,
    remediation,
  };
}

/**
 * Safely roll back a Tier-1 auto-merge without destructive git operations or
 * self-restart (A10/A12/A15).
 *
 * - Runs under `withRepoIntegrationLock` and `assertNotRuntimeTree` (A11).
 * - Reuses `rollbackLastMerge` from `src/orchestrator/git-branches.js` when
 *   target branch HEAD === `mergeCommitSha`.
 * - Runs non-destructive `git revert -m 1 <mergeCommitSha> --no-edit` when the
 *   target branch has moved cleanly.
 * - On revert conflict or failure: aborts revert cleanly, leaves target branch
 *   HEAD intact and clean, creates/retains a revert/repair branch
 *   (`synapse/self-heal-revert-<findingId>-<shortSha>`), persists a redacted
 *   incident record in `self_heal_incidents` (A08), halts auto-merge and pauses
 *   the target (also persisting `{ selfHealEnabled: false }` when `synapseDir`
 *   is provided), and transitions `self_heal_remediations` to
 *   `needs_operator_attention` with `cooldown_until` enforced from `cooldownHours`.
 *
 * @param {Object} input
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
export async function rollbackTier1Merge(input, options = {}) {
  const src = isPlainObject(input) ? input : {};
  const opts = isPlainObject(options) ? options : {};
  const redactOpts = buildRedactOptions({ ...src, ...opts });

  const projectDir = normalizeNonEmptyString(opts.projectDir ?? src.projectDir);
  if (!projectDir) {
    throw new SelfHealEngineError(
      'projectDir is required to roll back a Tier-1 merge',
      'MISSING_PROJECT_DIR',
    );
  }

  // Runtime-tree guardrail (A11) — reject before lock or any git mutation.
  assertNotRuntimeTree(projectDir, 'roll back Tier-1 self-heal merge');

  const targetBranch = normalizeNonEmptyString(opts.targetBranch ?? src.targetBranch) ?? 'main';
  if (!isSafeBranchRef(targetBranch)) {
    throw new SelfHealEngineError(
      `Invalid or unsafe targetBranch: ${JSON.stringify(targetBranch)}`,
      'INVALID_TARGET_BRANCH',
    );
  }

  const mergeShaCheck = parseCommitSha(opts.mergeCommitSha ?? src.mergeCommitSha);
  if (!mergeShaCheck.ok) {
    throw new SelfHealEngineError(
      'mergeCommitSha must be an exact 40-hex commit SHA for safe rollback (A10)',
      mergeShaCheck.code === 'MISSING' ? 'MISSING_MERGE_SHA' : 'INVALID_MERGE_SHA',
    );
  }
  const mergeCommitSha = mergeShaCheck.sha;

  const findingId = normalizeNonEmptyString(
    opts.findingId ?? src.findingId ?? src.finding?.findingId,
  );
  const projectId = normalizeNonEmptyString(
    opts.projectId ?? src.projectId ?? src.finding?.projectId,
  );
  const taskId = normalizeNonEmptyString(opts.taskId ?? src.taskId);
  const db = opts.db ?? src.db ?? null;
  const synapseDir = normalizeNonEmptyString(opts.synapseDir ?? src.synapseDir);
  const canary = opts.canary ?? src.canary ?? null;
  const cooldownHours = resolveCooldownHours(src, opts);
  const nowMs = resolveClockNowMs(opts.now ?? src.now ?? opts.clock ?? src.clock);
  const nowIso = new Date(nowMs).toISOString();
  const cooldownUntil = computeCooldownUntilIso(cooldownHours, nowMs);

  const gitArgsObserver = opts.gitArgsObserver ?? src.gitArgsObserver;
  const gitTimeoutMs = opts.gitTimeoutMs ?? src.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const gitOpts = {
    gitArgsObserver,
    timeoutMs: gitTimeoutMs,
    ...redactOpts,
  };

  return withRepoIntegrationLock(projectDir, async () => {
    assertNotRuntimeTree(projectDir, 'roll back Tier-1 self-heal merge');

    // Never overwrite uncommitted local changes — fail closed.
    const dirtyBefore = runSafeGit(projectDir, ['status', '--porcelain'], gitOpts);
    const targetHeadBefore = runSafeGit(
      projectDir,
      ['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`],
      gitOpts,
    ).toLowerCase();

    const revertBranch = buildRevertBranchName(findingId ?? 'unknown', mergeCommitSha);

    const ensureRevertBranchRetained = (baseSha) => {
      try {
        runSafeGit(projectDir, ['rev-parse', '--verify', `refs/heads/${revertBranch}`], gitOpts);
        return true;
      } catch {
        // Branch does not exist yet — create non-destructively (never -f).
      }
      try {
        runSafeGit(projectDir, ['branch', revertBranch, baseSha], gitOpts);
        return true;
      } catch {
        return false;
      }
    };

    if (dirtyBefore.length > 0) {
      const scrubbedError = scrubText(
        `Refusing automatic rollback on dirty working tree for target ${targetBranch}`,
        redactOpts,
        MAX_SNIPPET_LENGTH,
      );
      const revertBranchRetained = ensureRevertBranchRetained(targetHeadBefore);
      const pausedState = persistTargetConflictPause({
        projectDir,
        targetBranch,
        synapseDir,
        db,
        projectId,
        findingId,
        taskId,
        mergeCommitSha,
        targetHeadBefore,
        targetHeadAfter: targetHeadBefore,
        targetTreeClean: false,
        revertBranch,
        rollbackMethod: 'aborted_dirty_tree',
        scrubbedError,
        cooldownHours,
        cooldownUntil,
        canary,
        redactOpts,
        nowIso,
      });
      return redactAuditValue({
        ok: false,
        rolledBack: false,
        conflicted: true,
        paused: true,
        autoMergeHalted: true,
        selfHealEnabledPersistedFalse: pausedState.selfHealEnabledPersistedFalse,
        code: 'CANARY_ROLLBACK_CONFLICT_PAUSED',
        reason: scrubbedError,
        rollbackMethod: 'aborted_dirty_tree',
        mergeCommitSha,
        revertCommitSha: null,
        targetBranch,
        targetHeadBefore,
        targetHeadAfter: targetHeadBefore,
        targetTreeClean: false,
        revertBranch,
        revertBranchRetained,
        cooldownHours,
        cooldownUntil,
        incident: pausedState.incident,
        remediation: pausedState.remediation,
        canary,
        error: scrubbedError,
      }, redactOpts);
    }

    let rollbackMethod = 'checkout_target';
    let revertError = null;
    try {
      const currentBranch = runSafeGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD'], gitOpts);
      if (currentBranch !== targetBranch) {
        runSafeGit(projectDir, ['checkout', targetBranch], gitOpts);
      }

      if (targetHeadBefore === mergeCommitSha) {
        rollbackMethod = 'rollbackLastMerge';
        if (typeof gitArgsObserver === 'function') {
          gitArgsObserver(['revert', '-m', '1', 'HEAD', '--no-edit'], { cwd: projectDir, via: 'rollbackLastMerge' });
        }
        const rb = rollbackLastMerge(projectDir);
        if (!rb || rb.success !== true) {
          revertError = rb?.error || 'rollbackLastMerge failed';
        }
      } else {
        rollbackMethod = 'git_revert_commit';
        runSafeGit(projectDir, ['revert', '-m', '1', mergeCommitSha, '--no-edit'], gitOpts);
      }
    } catch (err) {
      revertError = err?.message || String(err);
    }

    if (revertError !== null) {
      tryAbortRevertCleanly(projectDir, gitOpts);
      let targetHeadAfter = targetHeadBefore;
      try {
        targetHeadAfter = runSafeGit(
          projectDir,
          ['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`],
          gitOpts,
        ).toLowerCase();
      } catch {
        targetHeadAfter = targetHeadBefore;
      }
      let targetTreeClean = false;
      try {
        const dirtyAfter = runSafeGit(projectDir, ['status', '--porcelain'], gitOpts);
        targetTreeClean = dirtyAfter.length === 0;
      } catch {
        targetTreeClean = false;
      }
      const revertBranchRetained = ensureRevertBranchRetained(targetHeadAfter);
      const scrubbedError = scrubText(revertError, redactOpts, MAX_SNIPPET_LENGTH);

      const pausedState = persistTargetConflictPause({
        projectDir,
        targetBranch,
        synapseDir,
        db,
        projectId,
        findingId,
        taskId,
        mergeCommitSha,
        targetHeadBefore,
        targetHeadAfter,
        targetTreeClean,
        revertBranch,
        rollbackMethod,
        scrubbedError,
        cooldownHours,
        cooldownUntil,
        canary,
        redactOpts,
        nowIso,
      });

      return redactAuditValue({
        ok: false,
        rolledBack: false,
        conflicted: true,
        paused: true,
        autoMergeHalted: true,
        selfHealEnabledPersistedFalse: pausedState.selfHealEnabledPersistedFalse,
        code: 'CANARY_ROLLBACK_CONFLICT_PAUSED',
        reason: `Canary rollback failed/conflicted for merge ${mergeCommitSha.slice(0, 12)} on ${targetBranch}; auto-merge halted and paused for operator review`,
        rollbackMethod,
        mergeCommitSha,
        revertCommitSha: null,
        targetBranch,
        targetHeadBefore,
        targetHeadAfter,
        targetTreeClean,
        revertBranch,
        revertBranchRetained,
        cooldownHours,
        cooldownUntil,
        incident: pausedState.incident,
        remediation: pausedState.remediation,
        canary,
        error: scrubbedError,
      }, redactOpts);
    }

    const revertCommitSha = runSafeGit(
      projectDir,
      ['rev-parse', '--verify', 'HEAD'],
      gitOpts,
    ).toLowerCase();

    const rollbackReason = canary?.reason
      ? `Canary failed (${scrubText(canary.reason, redactOpts, 300)}); reverted merge ${mergeCommitSha.slice(0, 12)} via ${rollbackMethod}`
      : `Reverted merge ${mergeCommitSha.slice(0, 12)} via ${rollbackMethod}`;

    let incident = null;
    let remediation = null;
    if (db && projectId) {
      ensureSelfHealEngineTables(db);
      remediation = transitionRemediationNeedsOperatorAttention(db, {
        projectId,
        findingId,
        cooldownUntil,
        lastError: rollbackReason,
        updatedAt: nowIso,
      });
      incident = recordIncident(db, {
        projectId,
        findingId: findingId ?? null,
        taskId: taskId ?? remediation?.taskId ?? null,
        eventType: 'canary_rollback_succeeded',
        severity: 'warn',
        message: rollbackReason,
        details: {
          projectDir: realpathOrResolve(projectDir),
          targetBranch,
          rollbackMethod,
          mergeCommitSha,
          revertCommitSha,
          targetHeadBefore,
          targetHeadAfter: revertCommitSha,
          cooldownHours,
          cooldownUntil,
          ...(canary ? { canary } : {}),
        },
        redactOptions: redactOpts,
        createdAt: nowIso,
      });
    }

    return redactAuditValue({
      ok: false,
      rolledBack: true,
      conflicted: false,
      paused: false,
      autoMergeHalted: false,
      selfHealEnabledPersistedFalse: false,
      code: 'CANARY_ROLLBACK_SUCCEEDED',
      reason: rollbackReason,
      rollbackMethod,
      mergeCommitSha,
      revertCommitSha,
      targetBranch,
      targetHeadBefore,
      targetHeadAfter: revertCommitSha,
      targetTreeClean: true,
      revertBranch: null,
      revertBranchRetained: false,
      cooldownHours,
      cooldownUntil,
      incident,
      remediation,
      canary,
    }, redactOpts);
  });
}

/**
 * Promote a Tier-1 finding with policy-bound auto-merge, 5-minute `/api/health`
 * canary monitoring, and automatic non-destructive rollback (with fail-closed
 * conflict recovery) if the canary fails inside the window.
 *
 * @param {Object} input
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
export async function promoteWithCanary(input, options = {}) {
  const src = isPlainObject(input) ? input : {};
  const opts = isPlainObject(options) ? options : {};
  const redactOpts = buildRedactOptions({ ...src, ...opts });

  const projectDir = normalizeNonEmptyString(opts.projectDir ?? src.projectDir);
  const targetBranch = normalizeNonEmptyString(opts.targetBranch ?? src.targetBranch) ?? 'main';

  if (projectDir && isTargetAutoMergePaused({
    projectDir,
    targetBranch,
    db: opts.db ?? src.db,
    projectId: opts.projectId ?? src.projectId,
  })) {
    throw new SelfHealEngineError(
      `Auto-merge is paused for target "${targetBranch}" pending operator review`,
      'TARGET_AUTO_MERGE_PAUSED',
      { projectDir: realpathOrResolve(projectDir), targetBranch },
    );
  }

  const mergeOutcome = await executeTier1AutoMerge(src, {
    ...opts,
    runCanary: opts.runCanary ?? src.runCanary ?? true,
  });

  if (mergeOutcome.canary && !mergeOutcome.canary.ok) {
    const rollback = await rollbackTier1Merge({
      projectDir: opts.projectDir ?? src.projectDir,
      targetBranch: mergeOutcome.targetBranch,
      mergeCommitSha: mergeOutcome.mergeCommitSha,
      findingId: opts.findingId ?? src.findingId ?? src.finding?.findingId,
      projectId: opts.projectId ?? src.projectId ?? src.finding?.projectId,
      taskId: opts.taskId ?? src.taskId,
      db: opts.db ?? src.db,
      synapseDir: opts.synapseDir ?? src.synapseDir,
      config: opts.config ?? src.config,
      cooldownHours: opts.cooldownHours ?? src.cooldownHours,
      now: opts.now ?? src.now ?? opts.clock ?? src.clock,
      canary: mergeOutcome.canary,
      gitArgsObserver: opts.gitArgsObserver ?? src.gitArgsObserver,
      gitTimeoutMs: opts.gitTimeoutMs ?? src.gitTimeoutMs,
      ...redactOpts,
    });

    return redactAuditValue({
      ...mergeOutcome,
      ok: false,
      healthy: false,
      rolledBack: rollback.rolledBack,
      conflicted: rollback.conflicted,
      paused: rollback.paused,
      autoMergeHalted: rollback.autoMergeHalted,
      selfHealEnabledPersistedFalse: rollback.selfHealEnabledPersistedFalse,
      code: rollback.code,
      reason: rollback.reason,
      rollbackMethod: rollback.rollbackMethod,
      revertCommitSha: rollback.revertCommitSha,
      revertBranch: rollback.revertBranch,
      revertBranchRetained: rollback.revertBranchRetained,
      cooldownHours: rollback.cooldownHours,
      cooldownUntil: rollback.cooldownUntil,
      incident: rollback.incident,
      remediation: rollback.remediation,
      rollback,
    }, redactOpts);
  }

  return redactAuditValue({
    ...mergeOutcome,
    rolledBack: false,
    conflicted: false,
    paused: false,
    autoMergeHalted: false,
    rollback: null,
  }, redactOpts);
}
