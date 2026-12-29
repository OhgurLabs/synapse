// pr-store.js — Pull Request persistence (BYOH PR workflow Phase 1).
//
// Per-project storage at .synapse/projects/<projectId>/prs/
//   <pr_id>.json   — one file per PR (atomic per-PR writes)
//   index.json     — lightweight manifest used for listings
//
// Design (converged via 2 rounds, 5 reviewers):
//
//   - One-file-per-PR (Gemini R1): avoids the tasks.json monolithic-JSON
//     scaling regression. Listing reads index.json only; detail/review/merge
//     reads+writes the individual PR file.
//
//   - Atomic writes via temp+rename (GLM R2): ext4/xfs `rename(2)` is atomic.
//     Mirrors the pattern in src/ssrf-config-store.js _atomicWrite.
//
//   - approvedSourceSha per review (Codex R2): each review records the git
//     HEAD sha it reviewed. Merge step verifies current source HEAD matches.
//     A new commit on the source branch invalidates prior approvals.
//
//   - requiresOperatorApproval flag (Grok R1): auto-set true when the
//     project is synapse OR the target is the live-deployment branch.
//     When true, merge ignores autoMergePolicy and requires operator action.
//
//   - PR exists BEFORE first agent write (Codex R2): callers create the PR
//     at subtask claim / chat-execute dispatch, not after task completion.

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { createLogger } from './logger.js';
import { assertSafeProjectId, assertSafeId } from './safe-id.js';
import { assertRegularProjectFile, withProjectLocalDb } from './persistence/project-local-db.js';
import { AUTO_APPROVAL_PRINCIPAL } from './auto-approval-policy.js';
import { validateReviewAuthorizationItems } from './orchestrator/lifecycle.js';

const AUTHORIZATION_REVIEWER_ROLES = new Set([
  'reviewer', 'verifier', 'auditor', 'architect', 'operator', 'admin', 'owner',
]);

/**
 * Validate and SHA-pin a review's authorizationRequirement (D06/A10/A13).
 * Prevents workers, the policy principal, or clearing payloads from setting or
 * removing operator promotion requirements.
 */
function normalizeAuthorizationRequirement(review, approvedSourceSha) {
  if (!Object.hasOwn(review, 'authorizationRequirement') || review.authorizationRequirement === undefined) {
    return null;
  }
  if (review.reviewer === AUTO_APPROVAL_PRINCIPAL) {
    throw new Error(`addReview: policy principal "${AUTO_APPROVAL_PRINCIPAL}" cannot set or clear authorizationRequirement`);
  }
  if (Object.hasOwn(review, 'reviewerRole') && review.reviewerRole !== undefined) {
    const role = typeof review.reviewerRole === 'string' ? review.reviewerRole.trim().toLowerCase() : '';
    if (!AUTHORIZATION_REVIEWER_ROLES.has(role)) {
      throw new Error(`addReview: non-reviewer role "${review.reviewerRole}" cannot set or clear authorizationRequirement`);
    }
  }
  const raw = review.authorizationRequirement;
  if (raw === null || raw === false || (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.required === false)) {
    throw new Error('addReview: cannot clear authorizationRequirement; operator promotion is required');
  }
  if (review.status !== 'approved') {
    throw new Error(`addReview: authorizationRequirement can only be recorded on approved reviews (got "${review.status}")`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.items)) {
    throw new Error('addReview: invalid authorizationRequirement (expected { approvedSourceSha?, items: [...] })');
  }
  if (raw.approvedSourceSha !== undefined && raw.approvedSourceSha !== null) {
    if (typeof raw.approvedSourceSha !== 'string' || raw.approvedSourceSha.trim() !== approvedSourceSha) {
      throw new Error(`addReview: authorizationRequirement.approvedSourceSha must match review approvedSourceSha "${approvedSourceSha}"`);
    }
  }
  const validation = validateReviewAuthorizationItems(raw.items);
  if (!validation.valid || validation.items.length === 0) {
    throw new Error(`addReview: invalid authorizationRequirement (${validation.errors.join(', ') || 'empty_items'})`);
  }
  const items = validation.items.map(item => ({
    file: item.file.trim(),
    authority: item.authority.trim(),
    ...(item.reason !== undefined && item.reason !== null ? { reason: item.reason } : {}),
  }));
  return { approvedSourceSha, items };
}

function mergeAuthorizationItems(existingItems, incomingItems) {
  const seen = new Set();
  const merged = [];
  for (const item of [...existingItems, ...incomingItems]) {
    const key = JSON.stringify([item.file, item.authority, item.reason ?? null]);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({ ...item });
  }
  return merged;
}

const log = createLogger('pr-store');

const TEMP_SUFFIX = '.tmp';

// PR status enum
export const PR_STATUSES = Object.freeze([
  'open',
  'changes-requested',
  'approved',
  'merged',
  'closed',
]);

// Per-review status enum
export const REVIEW_STATUSES = Object.freeze([
  'approved',
  'changes-requested',
  'commented',
]);

// Auto-merge policy enum (lives in project's repoConfig)
export const AUTO_MERGE_POLICIES = Object.freeze([
  'operator',         // operator merges manually via API (default for safety)
  'n-approvals:1',    // auto-merge after 1 reviewer approval + clean guardrails
  'n-approvals:2',    // auto-merge after 2 reviewer approvals
  'never',            // never auto-merge (operator-only, no shortcuts)
]);

// Automatic-review state for one PR revision (pr.reviewDispatch).
export const REVIEW_DISPATCH_STATES = Object.freeze(['waiting', 'claimed', 'exhausted', 'impossible']);

// Reason codes only: a raw provider error may contain a secret (A08). Each code
// needs a plain-language label in src/ui/public/js/prs.js; pr-store.test.js checks.
export const REVIEW_DISPATCH_REASONS = Object.freeze([
  // Temporary: the review can start once this clears.
  'project_held', 'draining', 'no_reviewer', 'quota_exhausted', 'pace_limited', 'reviewer_busy',
  'reviewer_cooldown', 'reviewer_paused', 'breaker_open', 'reviewers_backed_off', 'restart_reclaimed',
  // Real failures that used up the attempt limit.
  'timeout', 'send_failed', 'parse_failed', 'sha_resolution_failed', 'diff_failed', 'reviewers_exhausted',
  // No agent in the roster could ever qualify.
  'no_eligible_reviewer',
]);

// Automatic-merge durable wait/claim state for one PR revision (pr.mergeDispatch).
export const MERGE_DISPATCH_STATES = Object.freeze(['waiting', 'claimed', 'stale', 'blocked']);

// Secret-free reason codes only: raw errors, tokens, or provider text must
// never reach disk or API responses (A08).
export const MERGE_DISPATCH_REASONS = Object.freeze([
  // Policy / authority wait states (recoverable when a valid grant/policy arrives).
  'policy_operator', 'policy_external', 'policy_never', 'auto_merge_blocked',
  'requires_operator_approval', 'review_authorization_required', 'needs_more_approvals',
  'missing_grant', 'authorization_unavailable', 'grant_expired', 'grant_revoked',
  'grant_invalid', 'grant_binding_mismatch',
  // Policy / config / proof state.
  'policy_unknown', 'policy_changed', 'proof_missing', 'proof_invalid', 'proof_stale',
  // Drift / git integration outcomes.
  'not_approved', 'no_approved_source_sha', 'stale_approval', 'source_sha_missing',
  'source_moved', 'target_moved', 'conflict', 'merge_failed', 'mark_merged_failed',
  // Transient lock / runtime waits.
  'lock_busy', 'draining', 'project_held',
]);

const DISPATCH_SHA = /^[A-Za-z0-9]{1,64}$/;
const DISPATCH_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const MAX_DRAFT_BODY_BYTES = 64 * 1024;
const MAX_DRAFT_INLINE_BYTES = 64 * 1024;
const MAX_INLINE_COMMENTS = 100;
const DRAFT_DB = 'pr-review-drafts.sqlite';
const HEAD_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const DRAFT_KEY = 'operator_id = ? AND project_id = ? AND pr_id = ?';
const DRAFT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS pr_review_drafts (
    operator_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) <= 65536),
    inline_comments_json TEXT NOT NULL CHECK (
      length(CAST(inline_comments_json AS BLOB)) <= 65536
      AND json_valid(inline_comments_json)
      AND json_type(inline_comments_json) = 'array'
      AND json_array_length(inline_comments_json) <= 100
    ),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (operator_id, project_id, pr_id)
  )
`;

function draftKey(operatorId, projectId, prId) {
  if (typeof operatorId !== 'string' || !operatorId.trim() || Buffer.byteLength(operatorId) > 256) {
    throw new Error('Invalid draft operator');
  }
  return [operatorId, assertSafeProjectId(projectId), assertSafeId(prId, 'PR ID')];
}

function readDraft(db, key) {
  const row = db.prepare(`SELECT head_sha, body, inline_comments_json, updated_at
    FROM pr_review_drafts WHERE ${DRAFT_KEY}`).get(...key);
  return row ? {
    headSha: row.head_sha,
    body: row.body,
    inlineComments: JSON.parse(row.inline_comments_json),
    updatedAt: row.updated_at,
  } : null;
}

function dispatchCount(value, field, prefix = 'setReviewDispatch') {
  if (value == null) return 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${prefix}: invalid ${field}`);
  return value;
}

function dispatchTime(value, field, prefix = 'setReviewDispatch') {
  const ms = typeof value === 'string' || typeof value === 'number' ? new Date(value).getTime() : NaN;
  if (!Number.isFinite(ms)) throw new Error(`${prefix}: invalid ${field}`);
  return new Date(ms).toISOString();
}

function optionalDispatchField(value, pattern, field, prefix) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`${prefix}: invalid ${field}`);
  }
  return value;
}

/** Validate and copy known fields only, so nothing unexpected reaches disk. */
function normalizeMergeDispatch(input) {
  const prefix = 'setMergeDispatch';
  const {
    approvedSourceSha,
    targetBranch = null,
    targetSha = null,
    mergeTreeSha = null,
    policyDigest = null,
    proofDigest = null,
    grantId = null,
    idempotencyKey = null,
    state,
    reason = null,
    nextWakeAt = null,
    claim = null,
  } = input || {};
  if (typeof approvedSourceSha !== 'string' || !DISPATCH_SHA.test(approvedSourceSha)) {
    throw new Error(`${prefix}: approvedSourceSha is required`);
  }
  let normalizedTargetBranch = null;
  if (targetBranch !== null && targetBranch !== undefined) {
    try {
      normalizedTargetBranch = PrStore.assertValidBranchName(targetBranch, 'targetBranch');
    } catch {
      throw new Error(`${prefix}: invalid targetBranch`);
    }
  }
  if (!MERGE_DISPATCH_STATES.includes(state)) throw new Error(`${prefix}: invalid state`);
  // Never echo the rejected value: it may be a raw provider error or credential (A08).
  if (reason === null ? state !== 'claimed' : !MERGE_DISPATCH_REASONS.includes(reason)) {
    throw new Error(`${prefix}: a known reason code is required`);
  }
  if ((state === 'claimed') !== (claim !== null)) {
    throw new Error(`${prefix}: claim is required for, and only allowed in, the claimed state`);
  }
  let storedClaim = null;
  if (claim) {
    for (const field of ['token', 'bootId']) {
      if (typeof claim[field] !== 'string' || !claim[field]) {
        throw new Error(`${prefix}: invalid claim ${field}`);
      }
    }
    storedClaim = {
      token: claim.token,
      bootId: claim.bootId,
      startedAt: dispatchTime(claim.startedAt, 'claim startedAt', prefix),
    };
  }
  return {
    approvedSourceSha,
    targetBranch: normalizedTargetBranch,
    targetSha: optionalDispatchField(targetSha, DISPATCH_SHA, 'targetSha', prefix),
    mergeTreeSha: optionalDispatchField(mergeTreeSha, DISPATCH_SHA, 'mergeTreeSha', prefix),
    policyDigest: optionalDispatchField(policyDigest, DISPATCH_TOKEN, 'policyDigest', prefix),
    proofDigest: optionalDispatchField(proofDigest, DISPATCH_TOKEN, 'proofDigest', prefix),
    grantId: optionalDispatchField(grantId, DISPATCH_TOKEN, 'grantId', prefix),
    idempotencyKey: optionalDispatchField(idempotencyKey, DISPATCH_TOKEN, 'idempotencyKey', prefix),
    state,
    reason,
    nextWakeAt: nextWakeAt === null ? null : dispatchTime(nextWakeAt, 'nextWakeAt', prefix),
    waitCount: dispatchCount(input.waitCount, 'waitCount', prefix),
    claim: storedClaim,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * The part of pr.mergeDispatch that may leave the server or enter index.json.
 * Internal claim (token, bootId, startedAt), grantId, and idempotencyKey stay
 * in the PR file only (A08).
 */
export function publicMergeDispatch(record) {
  if (!record || !MERGE_DISPATCH_STATES.includes(record.state)) return null;
  return {
    approvedSourceSha: record.approvedSourceSha ?? null,
    targetBranch: record.targetBranch ?? null,
    targetSha: record.targetSha ?? null,
    mergeTreeSha: record.mergeTreeSha ?? null,
    policyDigest: record.policyDigest ?? null,
    proofDigest: record.proofDigest ?? null,
    state: record.state,
    reason: MERGE_DISPATCH_REASONS.includes(record.reason) ? record.reason : null,
    nextWakeAt: record.nextWakeAt ?? null,
    waitCount: record.waitCount ?? 0,
    updatedAt: record.updatedAt ?? null,
  };
}

/** Validate and copy known fields only, so nothing unexpected reaches disk. */
function normalizeReviewDispatch(input) {
  const {
    sourceSha, state, reason = null, nextWakeAt = null, failureBackoffUntil = null,
    claim = null, attemptsByReviewer, shaAttempts, eligibilityFingerprint = null, explicitReview = false,
  } = input || {};
  if (typeof sourceSha !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(sourceSha)) {
    throw new Error('setReviewDispatch: sourceSha is required');
  }
  if (!REVIEW_DISPATCH_STATES.includes(state)) throw new Error('setReviewDispatch: invalid state');
  // The rejected value is not echoed: it may be a raw provider error.
  if (reason === null ? state !== 'claimed' : !REVIEW_DISPATCH_REASONS.includes(reason)) {
    throw new Error('setReviewDispatch: a known reason code is required');
  }
  if ((state === 'claimed') !== (claim !== null)) {
    throw new Error('setReviewDispatch: claim is required for, and only allowed in, the claimed state');
  }
  let storedClaim = null;
  if (claim) {
    for (const field of ['token', 'bootId', 'reviewer']) {
      if (typeof claim[field] !== 'string' || !claim[field]) throw new Error(`setReviewDispatch: invalid claim ${field}`);
    }
    storedClaim = {
      token: claim.token, bootId: claim.bootId, reviewer: claim.reviewer,
      ...(typeof claim.sourceSha === 'string' && claim.sourceSha.trim() ? { sourceSha: claim.sourceSha.trim() } : {}),
      startedAt: dispatchTime(claim.startedAt, 'claim startedAt'),
    };
  }
  const normalizedShaAttempts = (shaAttempts === undefined || shaAttempts === null)
    ? 0
    : dispatchCount(shaAttempts, 'shaAttempts');
  if (eligibilityFingerprint !== null && (typeof eligibilityFingerprint !== 'string' || eligibilityFingerprint.length > 8192)) {
    throw new Error('setReviewDispatch: invalid eligibilityFingerprint');
  }
  if (typeof explicitReview !== 'boolean') throw new Error('setReviewDispatch: invalid explicitReview');
  return {
    sourceSha,
    state,
    reason,
    nextWakeAt: nextWakeAt === null ? null : dispatchTime(nextWakeAt, 'nextWakeAt'),
    ...(failureBackoffUntil !== null && failureBackoffUntil !== undefined
      ? { failureBackoffUntil: dispatchTime(failureBackoffUntil, 'failureBackoffUntil') }
      : {}),
    waitCount: dispatchCount(input.waitCount, 'waitCount'),
    reclaimCount: dispatchCount(input.reclaimCount, 'reclaimCount'),
    claim: storedClaim,
    attemptsByReviewer: Object.fromEntries(Object.entries(attemptsByReviewer || {})
      .map(([reviewer, count]) => [reviewer, dispatchCount(count, 'attemptsByReviewer')])),
    ...(normalizedShaAttempts > 0 ? { shaAttempts: normalizedShaAttempts } : {}),
    recoveryRounds: dispatchCount(input.recoveryRounds, 'recoveryRounds'),
    ...(eligibilityFingerprint ? { eligibilityFingerprint } : {}),
    // Private: the record exists because of an explicit new-review request, so later
    // wakes and a restart keep honoring it. Never projected (A08); absent means false.
    ...(explicitReview ? { explicitReview: true } : {}),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * The part of pr.reviewDispatch that may leave the server. The claim (token,
 * boot ID), per-reviewer attempts, and pre-review shaAttempts stay in the PR file (A08).
 */
export function publicReviewDispatch(record) {
  if (!record || !REVIEW_DISPATCH_STATES.includes(record.state)) return null;
  return {
    sourceSha: record.sourceSha,
    state: record.state,
    reason: REVIEW_DISPATCH_REASONS.includes(record.reason) ? record.reason : null,
    nextWakeAt: record.nextWakeAt ?? null,
    waitCount: record.waitCount ?? 0,
    updatedAt: record.updatedAt ?? null,
  };
}

/** Copy of a PR for an API response, with dispatch records reduced to their public parts. */
export function publicPr(pr) {
  if (!pr) return pr;
  const hasReview = Object.hasOwn(pr, 'reviewDispatch');
  const hasMerge = Object.hasOwn(pr, 'mergeDispatch');
  if (!hasReview && !hasMerge) return pr;
  const { reviewDispatch, mergeDispatch, ...rest } = pr;
  const out = { ...rest };
  if (hasReview) {
    const dispatch = publicReviewDispatch(reviewDispatch);
    if (dispatch) out.reviewDispatch = dispatch;
  }
  if (hasMerge) {
    const dispatch = publicMergeDispatch(mergeDispatch);
    if (dispatch) out.mergeDispatch = dispatch;
  }
  return out;
}

/** True for a risk result usable as-is. Tier 1 must name the exact commit it covers. */
function isValidRisk(risk) {
  if (!risk || !Array.isArray(risk.reasons) || !risk.reasons.every(r => typeof r === 'string')) return false;
  return risk.tier === 2 || (risk.tier === 1 && typeof risk.headSha === 'string' && HEAD_SHA.test(risk.headSha));
}

/** Tier 2 with a reason code only: resolver errors can contain git output (A08). */
function failedRisk(pr, reason) {
  return {
    tier: 2, reasons: [reason], tier2Paths: [], changedPathCount: null,
    headSha: pr.headSha || null, targetSha: null, mergeBaseSha: null,
    rulesSource: null, rulesSha: null, computedAt: new Date().toISOString(),
  };
}

/**
 * Cheap index.json projection. Shared by rebuildIndex and _upsertIndexEntry so
 * a later rebuild cannot strip fields an upsert wrote. index.json stays a hint;
 * the PR file remains the source of truth (A10). Reviews are not copied, and no
 * freshness string, GitHub pull number, or currentHeadSha is invented.
 * Optional file fields are copied only when present (null/undefined omitted).
 * headSha is copied only when it already matches HEAD_SHA.
 */
function indexEntryFromPr(pr) {
  const entry = {
    id: pr.id,
    status: pr.status,
    sourceBranch: pr.sourceBranch,
    targetBranch: pr.targetBranch,
    author: pr.author,
    requiresOperatorApproval: pr.requiresOperatorApproval === true,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
  };
  if (pr.title != null) entry.title = pr.title;
  if (typeof pr.headSha === 'string' && HEAD_SHA.test(pr.headSha)) entry.headSha = pr.headSha;
  const dispatch = publicReviewDispatch(pr.reviewDispatch);
  if (dispatch) entry.reviewDispatch = dispatch;
  const mergeDispatch = publicMergeDispatch(pr.mergeDispatch);
  if (mergeDispatch) entry.mergeDispatch = mergeDispatch;
  if (isValidRisk(pr.risk)) {
    entry.risk = { tier: pr.risk.tier, reasons: pr.risk.reasons, headSha: pr.risk.headSha ?? null };
  }
  if (pr.mergedAt != null) entry.mergedAt = pr.mergedAt;
  if (pr.mergeCommit != null) entry.mergeCommit = pr.mergeCommit;
  const reviews = Array.isArray(pr.reviews) ? pr.reviews : [];
  const latestApproved = [...reviews].reverse().find(r => r && r.status === 'approved' && r.approvedSourceSha) || null;
  const activeApprovedSha = pr.status === 'changes-requested'
    ? null
    : (pr.approvedSourceSha || (!latestApproved?.stale ? latestApproved?.approvedSourceSha : null) || null);
  if (activeApprovedSha != null) entry.approvedSourceSha = activeApprovedSha;
  const lastApprovedSha = pr.status === 'changes-requested'
    ? null
    : (pr.lastApprovedSourceSha ?? (!activeApprovedSha && latestApproved?.approvedSourceSha ? latestApproved.approvedSourceSha : null));
  if (lastApprovedSha != null) entry.lastApprovedSourceSha = lastApprovedSha;
  return entry;
}

function validateDraft({ headSha, body, inlineComments }) {
  if (typeof headSha !== 'string' || !HEAD_SHA.test(headSha) || typeof body !== 'string' || Buffer.byteLength(body) > MAX_DRAFT_BODY_BYTES ||
      !Array.isArray(inlineComments) || inlineComments.length > MAX_INLINE_COMMENTS) {
    throw new Error('Invalid draft HEAD, body size, or inline comment count');
  }
  const comments = inlineComments.map(comment => {
    const { path, line, body } = comment || {};
    if (typeof path !== 'string' || !path || Buffer.byteLength(path) > 512 || /^[a-z]:/i.test(path) ||
        /[\\\u0000-\u001f\u007f]/.test(path) || path.split('/').some(s => !s || s === '..' || s === '.') ||
        !Number.isSafeInteger(line) || line < 1 || typeof body !== 'string' || Buffer.byteLength(body) > MAX_DRAFT_INLINE_BYTES) {
      throw new Error('Inline comments require a relative path, positive line number, and bounded body');
    }
    return { path, line, body };
  });
  const serialized = JSON.stringify(comments);
  if (Buffer.byteLength(serialized) > MAX_DRAFT_INLINE_BYTES) throw new Error('Inline comments exceed size limit');
  return serialized;
}

export class PrStore {
  /**
   * @param {string} synapseDir  Absolute path to .synapse/ directory
   * @param {object} [opts]      Optional dependencies
   * @param {object} [opts.events]  EventBus instance for emitting pr:opened
   *                                etc. If null, events are silently no-oped
   *                                (keeps Phase 1 unit tests free of bus dep).
   * @param {(pr: object) => object} [opts.computeRisk]  Synchronous risk-tier
   *                                resolver (see orchestrator/pr-risk.js). If
   *                                null, PRs are stored without a risk tier.
   */
  constructor(synapseDir, opts = {}) {
    this.synapseDir = synapseDir;
    this.projectsDir = join(synapseDir, 'projects');
    this.events = opts.events || null;
    this.computeRisk = opts.computeRisk || null;
  }

  _emit(name, payload) {
    if (this.events?.emit) {
      try { this.events.emit(name, payload); }
      catch (err) { log.warn('event emit failed', { event: name, error: err.message }); }
    }
  }

  // ─── Risk tier ────────────────────────────────────────────────────────────

  /** Classify `pr` at pr.headSha. Never throws; any failure is Tier 2. */
  _classifyRisk(pr) {
    let reason = 'risk_result_invalid';
    try {
      const risk = this.computeRisk(pr);
      const coversHead = risk?.tier !== 1 || !pr.headSha || risk.headSha === pr.headSha;
      if (isValidRisk(risk) && coversHead) return risk;
    } catch {
      reason = 'risk_computation_failed';
    }
    log.warn('PR risk resolver failed; using Tier 2', { prId: pr.id, reason });
    return failedRisk(pr, reason);
  }

  /** Set pr.risk unless it already covers pr.headSha. Call before persisting a new head. */
  _refreshRisk(pr) {
    if (!this.computeRisk) return;
    if (pr.headSha && isValidRisk(pr.risk) && pr.risk.headSha === pr.headSha) return;
    pr.risk = this._classifyRisk(pr);
  }

  /**
   * Risk for the live branch heads, without writing. Returns the stored result
   * while it is still current, and null (not classified) if there is none and
   * no resolver. A merged PR keeps its stored result: its diff is now empty.
   */
  currentRisk(pr, { headSha = null, targetSha = null } = {}) {
    const stored = isValidRisk(pr.risk) ? pr.risk : null;
    if (pr.status === 'merged') return stored;
    // rulesSource is only set once classification finished, so failures are retried.
    if (stored?.rulesSource && stored.headSha === headSha && stored.targetSha === targetSha) return stored;
    return this.computeRisk ? this._classifyRisk({ ...pr, headSha }) : null;
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  _projectPrsDir(projectId) {
    assertSafeProjectId(projectId);
    return join(this.projectsDir, projectId, 'prs');
  }

  _ensureDir(projectId) {
    const dir = this._projectPrsDir(projectId);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Atomic temp+rename write — mirrors src/ssrf-config-store.js _atomicWrite.
   * ext4/xfs rename(2) is atomic; this avoids partial-write corruption when
   * two writers race. Returns true on success, false on failure (never throws).
   */
  _atomicWrite(filePath, data) {
    const tempPath = filePath + TEMP_SUFFIX + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    try {
      writeFileSync(tempPath, data, 'utf8');
      renameSync(tempPath, filePath);
      return true;
    } catch (err) {
      log.error('Atomic write failed', { path: filePath, error: err.message });
      try { if (existsSync(tempPath)) unlinkSync(tempPath); } catch (_) {}
      return false;
    }
  }

  _readJson(path, fallback) {
    if (!existsSync(path)) return fallback;
    try { return JSON.parse(readFileSync(path, 'utf8')); }
    catch (err) {
      log.warn('Failed to parse JSON', { path, error: err.message });
      return fallback;
    }
  }

  _indexPath(projectId) {
    return join(this._projectPrsDir(projectId), 'index.json');
  }

  _prPath(projectId, prId) {
    // prId is filename-joined; block traversal even if projectId already checked.
    assertSafeId(prId, 'PR ID');
    return join(this._projectPrsDir(projectId), `${prId}.json`);
  }

  /**
   * Generate a PR id. Pattern: pr_<ms>_<6hex>.
   * Same shape as tasks.js task ids for visual consistency.
   */
  _newPrId() {
    return `pr_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  }

  /**
   * Generate a review id within a PR.
   */
  _newReviewId() {
    return `rv_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  }

  /**
   * Rebuild index.json from the on-disk PR files. Used at startup and as a
   * recovery action if index.json gets out of sync (e.g., from a crash mid-update).
   * Uses indexEntryFromPr, the same projection as _upsertIndexEntry.
   */
  rebuildIndex(projectId) {
    const dir = this._ensureDir(projectId);
    const entries = [];
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('pr_') || !name.endsWith('.json')) continue;
      const path = join(dir, name);
      const pr = this._readJson(path, null);
      if (!pr || !pr.id) continue;
      entries.push(indexEntryFromPr(pr));
    }
    // Sort newest-first for default listing order
    entries.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    this._atomicWrite(this._indexPath(projectId), JSON.stringify({ prs: entries }, null, 2));
    return entries;
  }

  /**
   * Update or insert one entry in index.json. Read-modify-write with atomic
   * rename. NOT lock-protected — readers tolerate stale index (it's a hint,
   * the PR file is the source of truth). If two writers race, last-write-wins;
   * `rebuildIndex` recovers any miss. Both paths use indexEntryFromPr so a
   * rebuild cannot strip fields this upsert wrote. The entry moves to the front
   * unless keepPosition is set.
   */
  _upsertIndexEntry(projectId, pr, { keepPosition = false } = {}) {
    this._ensureDir(projectId);
    const idxPath = this._indexPath(projectId);
    const idx = this._readJson(idxPath, { prs: [] });
    const position = keepPosition ? (idx.prs || []).findIndex(e => e.id === pr.id) : 0;
    const existing = (idx.prs || []).filter(e => e.id !== pr.id);
    existing.splice(Math.max(position, 0), 0, indexEntryFromPr(pr));
    this._atomicWrite(idxPath, JSON.stringify({ prs: existing }, null, 2));
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * Determine whether this PR's target branch + project warrants requiring
   * operator approval at merge time (Grok R1 hard requirement).
   *
   * Auto-true when ANY of:
   *   - operator-pinned via explicit flag at open-time
   *   - repoConfig.requireOperatorApprovalAlways === true (per-project setting,
   *     replaces the prior hardcoded `projectId === 'synapse'` check —
   *     reviewer R1 catch, R2 Change 4)
   *   - target branch matches the project's repoConfig.liveDeploymentBranch
   *
   * NOTE: requireOperatorApprovalAlways is paired with repoConfig.blockAutoMerge
   * in the merge dispatcher as dual-control defense-in-depth. They live in
   * different code paths (evaluateMergePolicy vs computeRequiresOperatorApproval)
   * and a future editor should NOT "simplify" by removing one — they enforce
   * the same intent at two layers (reviewer R2 non-blocker).
   */
  static computeRequiresOperatorApproval({ projectId, targetBranch, repoConfig, operatorPinned }) {
    if (operatorPinned === true) return true;
    if (repoConfig?.requireOperatorApprovalAlways === true) return true;
    const liveBranch = repoConfig?.liveDeploymentBranch || repoConfig?.branch || 'main';
    if (targetBranch === liveBranch) return true;
    return false;
  }

  /**
   * Open a new PR. Returns the persisted PR object.
   *
   * @param {object} input
   * @param {string} input.projectId
   * @param {string} input.sourceBranch
   * @param {string} input.targetBranch
   * @param {string} input.author              agent id
   * @param {string} input.authorRole
   * @param {string[]} [input.taskIds]
   * @param {string} [input.campaignId]
   * @param {string} [input.title]
   * @param {string} [input.description]
   * @param {object} [input.repoConfig]        used for requiresOperatorApproval computation
   * @param {boolean} [input.operatorPinned]   force requiresOperatorApproval=true
   */
  openPR(input) {
    const {
      projectId, sourceBranch, targetBranch, author, authorRole,
      taskIds = [], campaignId = null,
      title = '(untitled PR)',
      description = '',
      repoConfig = null,
      operatorPinned = false,
      loopManaged = false,
      loopId = null,
      verificationProof = null,
      headSha = null,
      commits = null,
      filesChanged = 0,
    } = input;

    if (!projectId || !sourceBranch || !targetBranch || !author) {
      throw new Error('openPR: projectId, sourceBranch, targetBranch, author all required');
    }
    PrStore.assertValidBranchName(sourceBranch, 'sourceBranch');
    PrStore.assertValidBranchName(targetBranch, 'targetBranch');

    const now = new Date().toISOString();
    const pr = {
      id: this._newPrId(),
      projectId,
      taskIds: Array.isArray(taskIds) ? taskIds : [],
      campaignId,
      sourceBranch,
      targetBranch,
      author,
      authorRole: authorRole || null,
      title,
      description,
      status: 'open',
      requiresOperatorApproval: PrStore.computeRequiresOperatorApproval({
        projectId, targetBranch, repoConfig, operatorPinned,
      }),
      loopManaged: Boolean(loopManaged || loopId || verificationProof?.kind === 'loop-evidence-v1'),
      ...(loopId ? { loopId } : {}),
      reviewers: [],
      reviews: [],
      commits: Array.isArray(commits) ? [...commits] : [],
      filesChanged: Number.isFinite(filesChanged) ? filesChanged : 0,
      ...(headSha ? { headSha } : {}),
      guardrailResults: {
        commitGuard: 'not-run',
        runtimeGuardrails: 'not-run',
        ciTests: (verificationProof && (verificationProof.ran?.verify || verificationProof.ran?.tests || verificationProof.ran?.smokeImport))
          ? (verificationProof.overallPass === true ? 'passed' : 'failed')
          : 'not-run',
      },
      ...(verificationProof ? { verificationProof: { ...verificationProof, attachedAt: now } } : {}),
      operatorActions: [],
      createdAt: now,
      updatedAt: now,
      mergedAt: null,
      mergeCommit: null,
    };
    this._refreshRisk(pr);

    this._ensureDir(projectId);
    const ok = this._atomicWrite(this._prPath(projectId, pr.id), JSON.stringify(pr, null, 2));
    if (!ok) throw new Error(`openPR: atomic write failed for ${pr.id}`);
    this._upsertIndexEntry(projectId, pr);
    log.info('PR opened', { prId: pr.id, projectId, sourceBranch, targetBranch, author, requiresOperatorApproval: pr.requiresOperatorApproval });
    this._emit('pr:opened', pr);  // BYOH PR workflow Phase 2 — pr-review-dispatcher subscribes
    return pr;
  }

  /**
   * Accept a conservative subset of Git branch names. Besides preventing
   * option-like names, this rejects every metacharacter and ref ambiguity that
   * Git itself disallows. Merge commands also use execFileSync as a second
   * line of defence, so branch names never pass through a shell.
   */
  static assertValidBranchName(value, field = 'branch') {
    if (typeof value !== 'string' || value.length > 255 ||
        !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) ||
        value.endsWith('/') || value.endsWith('.') || value.includes('..') ||
        value.includes('//') || value.includes('@{') || value === '@' ||
        value.split('/').some(part => !part || part === '.' || part === '..' || part.endsWith('.lock'))) {
      throw new Error(`openPR: ${field} is not a valid branch name`);
    }
    return value;
  }

  /**
   * Read a single PR by id. Returns null if not found.
   */
  getPR(projectId, prId) {
    const path = this._prPath(projectId, prId);
    return this._readJson(path, null);
  }

  // ─── Automatic-review state ───────────────────────────────────────────────

  /** Full record, including the private claim. API responses use publicPr(). */
  getReviewDispatch(projectId, prId) {
    return this.getPR(projectId, prId)?.reviewDispatch ?? null;
  }

  /**
   * Replace the record for one source revision. Bookkeeping, not PR activity:
   * reviews, updatedAt and list order are unchanged and no event is emitted.
   */
  setReviewDispatch(projectId, prId, record) {
    const reviewDispatch = normalizeReviewDispatch(record);
    const pr = this.getPR(projectId, prId);
    if (!pr) throw new Error(`setReviewDispatch: PR ${prId} not found`);
    if (pr.status === 'merged' || pr.status === 'closed') {
      throw new Error(`setReviewDispatch: PR ${prId} is ${pr.status}`);
    }
    pr.reviewDispatch = reviewDispatch;
    this._writeReviewDispatch(projectId, pr);
    return reviewDispatch;
  }

  /** Remove the record. Returns false if there was none. */
  clearReviewDispatch(projectId, prId) {
    const pr = this.getPR(projectId, prId);
    if (!pr?.reviewDispatch) return false;
    delete pr.reviewDispatch;
    this._writeReviewDispatch(projectId, pr);
    return true;
  }

  _writeReviewDispatch(projectId, pr) {
    this._writeDispatch(projectId, pr, 'reviewDispatch');
  }

  _writeDispatch(projectId, pr, field) {
    const ok = this._atomicWrite(this._prPath(projectId, pr.id), JSON.stringify(pr, null, 2));
    if (!ok) throw new Error(`${field}: atomic write failed for ${pr.id}`);
    this._upsertIndexEntry(projectId, pr, { keepPosition: true });
  }

  // ─── Durable merge-wait state ─────────────────────────────────────────────

  /** Full record, including private claim/grantId/idempotencyKey. API responses use publicPr(). */
  getMergeDispatch(projectId, prId) {
    return this.getPR(projectId, prId)?.mergeDispatch ?? null;
  }

  /**
   * Replace the durable mergeDispatch record for one approved PR revision.
   * Bookkeeping only: reviews, status, updatedAt, and list order are unchanged
   * and no event is emitted (preserving valid review records when only a grant
   * is missing).
   */
  setMergeDispatch(projectId, prId, record) {
    const pr = this.getPR(projectId, prId);
    if (!pr) throw new Error(`setMergeDispatch: PR ${prId} not found`);
    if (pr.status === 'merged' || pr.status === 'closed') {
      throw new Error(`setMergeDispatch: PR ${prId} is ${pr.status}`);
    }
    const input = record && typeof record === 'object' && record.targetBranch === undefined
      ? { ...record, targetBranch: pr.targetBranch }
      : record;
    const mergeDispatch = normalizeMergeDispatch(input);
    pr.mergeDispatch = mergeDispatch;
    this._writeDispatch(projectId, pr, 'mergeDispatch');
    return mergeDispatch;
  }

  /** Remove the durable mergeDispatch record. Returns false if there was none. */
  clearMergeDispatch(projectId, prId) {
    const pr = this.getPR(projectId, prId);
    if (!pr?.mergeDispatch) return false;
    delete pr.mergeDispatch;
    this._writeDispatch(projectId, pr, 'mergeDispatch');
    return true;
  }

  /**
   * List full durable mergeDispatch records (including claim/grantId/idempotencyKey)
   * across one project or all projects when projectId is null/undefined.
   * Skips merged and closed PRs.
   */
  listMergeDispatches(projectId = null, { state = null, states = null } = {}) {
    let projectIds;
    if (projectId !== null && projectId !== undefined) {
      assertSafeProjectId(projectId);
      projectIds = [projectId];
    } else if (existsSync(this.projectsDir)) {
      projectIds = readdirSync(this.projectsDir).filter(name => {
        try {
          assertSafeProjectId(name);
          return existsSync(this._projectPrsDir(name));
        } catch {
          return false;
        }
      });
    } else {
      return [];
    }
    const allowedStates = Array.isArray(states)
      ? new Set(states)
      : (state ? new Set([state]) : null);
    const items = [];
    for (const pid of projectIds) {
      for (const entry of this.listPRs(pid)) {
        if (!entry.mergeDispatch) continue;
        if (entry.status === 'merged' || entry.status === 'closed') continue;
        if (allowedStates && !allowedStates.has(entry.mergeDispatch.state)) continue;
        const pr = this.getPR(pid, entry.id);
        if (!pr?.mergeDispatch || pr.status === 'merged' || pr.status === 'closed') continue;
        if (allowedStates && !allowedStates.has(pr.mergeDispatch.state)) continue;
        items.push({
          projectId: pid,
          prId: pr.id,
          status: pr.status,
          pr,
          mergeDispatch: pr.mergeDispatch,
        });
      }
    }
    items.sort((a, b) => {
      const aKey = a.mergeDispatch.nextWakeAt || a.mergeDispatch.updatedAt || '';
      const bKey = b.mergeDispatch.nextWakeAt || b.mergeDispatch.updatedAt || '';
      return aKey.localeCompare(bKey) || a.prId.localeCompare(b.prId);
    });
    return items;
  }

  // New draft routes refuse symlinks on the PR record before reading it.
  getDraftablePR(projectId, prId) {
    const path = resolve(this._prPath(projectId, prId));
    return assertRegularProjectFile(path) ? this._readJson(path, null) : null;
  }

  getDraft(operatorId, projectId, prId) {
    const key = draftKey(operatorId, projectId, prId);
    return withProjectLocalDb(this.synapseDir, projectId, DRAFT_DB, {}, db => readDraft(db, key));
  }

  saveDraft(operatorId, projectId, prId, { headSha, body = '', inlineComments = [] }) {
    const key = draftKey(operatorId, projectId, prId);
    const serialized = validateDraft({ headSha, body, inlineComments });
    return withProjectLocalDb(this.synapseDir, projectId, DRAFT_DB, { write: true }, db => {
      db.exec(DRAFT_SCHEMA);
      const result = db.prepare(`INSERT INTO pr_review_drafts
        (operator_id, project_id, pr_id, head_sha, body, inline_comments_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(operator_id, project_id, pr_id) DO UPDATE SET
          body = excluded.body, inline_comments_json = excluded.inline_comments_json, updated_at = excluded.updated_at
        WHERE pr_review_drafts.head_sha = excluded.head_sha`
      ).run(...key, headSha, body, serialized, new Date().toISOString());
      if (!result.changes) {
        throw Object.assign(new Error('Head moved. Explicitly re-anchor the draft first.'), { code: 'DRAFT_HEAD_MOVED', statusCode: 409 });
      }
      return readDraft(db, key);
    });
  }

  deleteDraft(operatorId, projectId, prId) {
    const key = draftKey(operatorId, projectId, prId);
    return withProjectLocalDb(this.synapseDir, projectId, DRAFT_DB, { write: true }, db => {
      db.exec(DRAFT_SCHEMA);
      return db.prepare(`DELETE FROM pr_review_drafts WHERE ${DRAFT_KEY}`).run(...key).changes > 0;
    });
  }

  reanchorDraft(operatorId, projectId, prId, headSha) {
    const key = draftKey(operatorId, projectId, prId);
    if (typeof headSha !== 'string' || !HEAD_SHA.test(headSha)) throw new Error('An explicit target headSha is required');
    return withProjectLocalDb(this.synapseDir, projectId, DRAFT_DB, { write: true }, db => {
      db.exec(DRAFT_SCHEMA);
      db.prepare(`UPDATE pr_review_drafts SET head_sha = ?, updated_at = ? WHERE ${DRAFT_KEY} AND head_sha != ?`
      ).run(headSha, new Date().toISOString(), ...key, headSha);
      return readDraft(db, key);
    });
  }

  /**
   * List PRs in this project. Reads index.json (cheap). Pass status='open' or
   * an array of statuses to filter. `risk` is null for a PR that was never
   * classified; readers must not treat that as Tier 1.
   */
  listPRs(projectId, { status = null } = {}) {
    const idx = this._readJson(this._indexPath(projectId), { prs: [] });
    let entries = idx.prs || [];

    // Self-heal a stale index.
    //
    // _upsertIndexEntry deliberately ignores a failed _atomicWrite, and
    // rebuildIndex's docstring says it is "used at startup and as a recovery
    // action". It was not: its ONLY caller was its own unit test. So the
    // justification for tolerating a failed index write — "rebuildIndex
    // recovers any miss" — was never true, and this method reads the index and
    // nothing else. A PR whose index write failed (ENOSPC, permissions, crash
    // mid-update) existed on disk but was invisible here FOREVER, and since
    // review and merge are driven by listings, that PR could never be actioned.
    //
    // Self-heal by comparing the SET of PR ids, not just counts.
    // Count-only heal missed the case "same number of files, different set"
    // (one PR lost from index, another orphan on disk) — still invisible forever.
    // readdir names only; rebuild (full file reads) runs only when sets disagree.
    try {
      const onDiskIds = readdirSync(this._ensureDir(projectId))
        .filter((n) => n.startsWith('pr_') && n.endsWith('.json'))
        .map((n) => n.slice(0, -'.json'.length));
      const indexedIds = (entries || []).map((e) => e.id).filter(Boolean);
      const diskKey = [...onDiskIds].sort().join('\0');
      const indexKey = [...indexedIds].sort().join('\0');
      if (diskKey !== indexKey) {
        log.warn('PR index out of sync with disk — rebuilding', {
          projectId,
          indexed: indexedIds.length,
          onDisk: onDiskIds.length,
        });
        entries = this.rebuildIndex(projectId);
      }
    } catch (err) {
      // Never let a repair attempt break a read. A stale list is still better
      // than a thrown listing.
      log.warn('PR index sync check failed; serving index as-is', { projectId, error: err.message });
    }
    if (status) {
      const allowed = Array.isArray(status) ? new Set(status) : new Set([status]);
      entries = entries.filter(e => allowed.has(e.status));
    }
    return entries.map(e => ({ ...e, risk: e.risk ?? null }));
  }

  /**
   * Add a review to a PR. Captures approvedSourceSha (Codex R2 hard requirement):
   * the SHA of the source branch HEAD at review time. Merge step compares
   * this to the current HEAD; if they diverge, approval is invalidated.
   *
   * Transitions PR.status based on review.status:
   *   approved          → 'approved'
   *   changes-requested → 'changes-requested'
   *   commented         → status unchanged
   */
  addReview(projectId, prId, review) {
    const pr = this.getPR(projectId, prId);
    if (!pr) throw new Error(`addReview: PR ${prId} not found`);
    if (pr.status === 'merged' || pr.status === 'closed') {
      throw new Error(`addReview: PR ${prId} is ${pr.status}; cannot add review`);
    }
    if (!REVIEW_STATUSES.includes(review.status)) {
      throw new Error(`addReview: invalid status "${review.status}"`);
    }
    if (review.reviewer === pr.author) {
      // Grok R1 invariant + recommended default: strict author≠reviewer
      throw new Error(`addReview: reviewer "${review.reviewer}" cannot equal author "${pr.author}"`);
    }
    if (review.status === 'approved' && review.reviewer === AUTO_APPROVAL_PRINCIPAL) {
      // Store invariant: the auto-approval policy verifies evidence, it is never human consent and can
      // never be an approving review (it would count toward a merge quorum).
      throw new Error(`addReview: policy principal "${AUTO_APPROVAL_PRINCIPAL}" cannot approve a PR`);
    }
    // P0-9 (A10): Approvals must be pinned to an explicit non-empty source SHA string.
    // Preserves short-SHA test fixtures ('sha1', 'abc123def456') while rejecting missing/empty/non-string values.
    let approvedSourceSha = null;
    if (review.status === 'approved') {
      if (typeof review.approvedSourceSha !== 'string' || !review.approvedSourceSha.trim()) {
        throw new Error('addReview: approvedSourceSha is required for approved reviews (A10)');
      }
      approvedSourceSha = review.approvedSourceSha.trim();
    } else if (typeof review.approvedSourceSha === 'string' && review.approvedSourceSha.trim()) {
      approvedSourceSha = review.approvedSourceSha.trim();
    }
    // reviewedSourceSha records the source revision the review actually covered.
    // Approvals default to approvedSourceSha; a non-approval keeps it only when
    // the caller observed a SHA — never guessed from the mutable PR head.
    let reviewedSourceSha = null;
    if (typeof review.reviewedSourceSha === 'string' && review.reviewedSourceSha.trim()) {
      reviewedSourceSha = review.reviewedSourceSha.trim();
    } else if (review.status === 'approved') {
      reviewedSourceSha = approvedSourceSha;
    }
    const DISPATCH_OUTCOMES = ['verdict', 'parse_failed', 'stale', 'unverified'];
    const dispatchOutcome = typeof review.dispatchOutcome === 'string' && DISPATCH_OUTCOMES.includes(review.dispatchOutcome)
      ? review.dispatchOutcome
      : null;

    const authorizationRequirement = normalizeAuthorizationRequirement(review, approvedSourceSha);

    const now = new Date().toISOString();
    const newReview = {
      id: this._newReviewId(),
      reviewer: review.reviewer,
      status: review.status,
      // Codex R2 / A10: approval is tied to a specific source SHA. Merge verifies.
      approvedSourceSha,
      findings: Array.isArray(review.findings) ? review.findings : [],
      summary: review.summary || '',
      ...(authorizationRequirement ? { authorizationRequirement } : {}),
      ...(reviewedSourceSha ? { reviewedSourceSha } : {}),
      ...(dispatchOutcome ? { dispatchOutcome } : {}),
      ...(Array.isArray(review.inlineComments) ? { inlineComments: review.inlineComments } : {}),
      ...(review.loopRunId ? { loopRunId: review.loopRunId } : {}),
      ...(review.evidencePacketSha256 ? { evidencePacketSha256: review.evidencePacketSha256 } : {}),
      ...(review.approvalEventId ? { approvalEventId: review.approvalEventId } : {}),
      ...(review.reviewSha256 ? { reviewSha256: review.reviewSha256 } : {}),
      createdAt: now,
    };

    pr.reviews.push(newReview);
    pr.updatedAt = now;

    if (authorizationRequirement) {
      if (pr.authorizationRequirement?.approvedSourceSha === approvedSourceSha && Array.isArray(pr.authorizationRequirement.items)) {
        pr.authorizationRequirement = {
          approvedSourceSha,
          items: mergeAuthorizationItems(pr.authorizationRequirement.items, authorizationRequirement.items),
        };
      } else {
        pr.authorizationRequirement = {
          approvedSourceSha,
          items: authorizationRequirement.items.map(item => ({ ...item })),
        };
      }
    } else if (
      review.status === 'approved'
      && pr.authorizationRequirement
      && pr.authorizationRequirement.approvedSourceSha !== approvedSourceSha
    ) {
      delete pr.authorizationRequirement;
    }

    // Status transition based on the most-recent review
    if (review.status === 'approved') {
      pr.status = 'approved';
      delete pr.reviewDispatch;
    } else if (review.status === 'changes-requested') {
      pr.status = 'changes-requested';
      delete pr.reviewDispatch;
    }
    // 'commented' leaves status and active reviewDispatch claims/waits unchanged

    const ok = this._atomicWrite(this._prPath(projectId, pr.id), JSON.stringify(pr, null, 2));
    if (!ok) throw new Error(`addReview: atomic write failed for ${pr.id}`);
    this._upsertIndexEntry(projectId, pr);
    log.info('PR review added', { prId, reviewer: review.reviewer, status: review.status, approvedSourceSha: newReview.approvedSourceSha });
    // Phase 3 event emission. Merge dispatcher subscribes to pr:approved.
    if (review.status === 'approved') this._emit('pr:approved', pr);
    else if (review.status === 'changes-requested') this._emit('pr:changes-requested', pr);
    return pr;
  }

  /**
   * Record a new commit on the source branch. Per Codex R2: invalidates prior
   * approvals — if PR was 'approved' or 'changes-requested', set back to 'open'
   * (the reviewer must re-review against the new HEAD).
   *
   * Adds the commit sha to PR.commits.
   */
  /**
   * Internal helper: invalidate any prior approved reviews / status when HEAD SHA changes.
   */
  _applyShaApprovalInvalidation(pr, newHeadSha) {
    if (!pr || !newHeadSha) return false;
    let invalidated = false;
    if (pr.reviewDispatch && pr.reviewDispatch.sourceSha !== newHeadSha) {
      delete pr.reviewDispatch;
      invalidated = true;
    }
    if (pr.mergeDispatch && pr.mergeDispatch.approvedSourceSha !== newHeadSha) {
      if (
        pr.mergeDispatch.state !== 'stale'
        || pr.mergeDispatch.reason !== 'stale_approval'
        || pr.mergeDispatch.claim !== null
        || pr.mergeDispatch.grantId !== null
        || pr.mergeDispatch.nextWakeAt !== null
      ) {
        pr.mergeDispatch = {
          ...pr.mergeDispatch,
          state: 'stale',
          reason: 'stale_approval',
          nextWakeAt: null,
          claim: null,
          grantId: null,
          updatedAt: new Date().toISOString(),
        };
        invalidated = true;
      }
    }
    if (Array.isArray(pr.reviews)) {
      for (const r of pr.reviews) {
        // Fail-closed (Finding #8): missing approvedSourceSha OR mismatched SHA is stale on HEAD change
        if (r && r.status === 'approved' && (!r.approvedSourceSha || r.approvedSourceSha !== newHeadSha)) {
          r.stale = true;
          r.supersededBySha = newHeadSha;
          invalidated = true;
        }
      }
    }
    if (pr.approvedSourceSha !== undefined && pr.approvedSourceSha !== newHeadSha) {
      pr.approvedSourceSha = null;
      invalidated = true;
    }
    if (pr.authorizationRequirement && pr.authorizationRequirement.approvedSourceSha !== newHeadSha) {
      delete pr.authorizationRequirement;
      invalidated = true;
    }
    // Phase 2A: Stale Loop-managed verificationProof and clear derived ciTests projection on SHA change
    if (pr.verificationProof && pr.verificationProof.kind === 'loop-evidence-v1') {
      const boundSha = pr.verificationProof.approvedSourceSha || pr.verificationProof.headSha || null;
      if (!boundSha || boundSha !== newHeadSha) {
        pr.verificationProof.stale = true;
        pr.verificationProof.supersededBySha = newHeadSha;
        if (pr.guardrailResults && pr.guardrailResults.ciTests === 'passed') {
          pr.guardrailResults.ciTests = 'stale';
        }
        invalidated = true;
      }
    }
    if (pr.status === 'approved' || pr.status === 'changes-requested') {
      const latestApproval = Array.isArray(pr.reviews)
        ? [...pr.reviews].reverse().find(r => r.status === 'approved' && !r.stale && Boolean(r.approvedSourceSha))
        : null;
      if (!latestApproval || latestApproval.approvedSourceSha !== newHeadSha) {
        log.info('PR new commit/headSha invalidates prior review state', {
          prId: pr.id, oldStatus: pr.status, newStatus: 'open', newHeadSha,
        });
        pr.status = 'open';
        invalidated = true;
      }
    }
    return invalidated;
  }

  /**
   * Phase 1A: Explicitly invalidate stale approval when worktree integration produces a new HEAD SHA.
   */
  invalidateApprovalOnShaChange(projectId, prId, newHeadSha) {
    const pr = this.getPR(projectId, prId);
    if (!pr) throw new Error(`invalidateApprovalOnShaChange: PR ${prId} not found`);
    if (pr.status === 'merged' || pr.status === 'closed') return pr;
    const prevHeadSha = pr.headSha || null;
    const nextHeadSha = newHeadSha || prevHeadSha;
    const headChanged = Boolean(nextHeadSha && nextHeadSha !== prevHeadSha);
    pr.headSha = nextHeadSha;
    const changed = this._applyShaApprovalInvalidation(pr, newHeadSha) || headChanged;
    if (changed) {
      this._refreshRisk(pr);
      pr.updatedAt = new Date().toISOString();
      const ok = this._atomicWrite(this._prPath(projectId, pr.id), JSON.stringify(pr, null, 2));
      if (!ok) throw new Error(`invalidateApprovalOnShaChange: atomic write failed for ${pr.id}`);
      this._upsertIndexEntry(projectId, pr);
      if (headChanged) {
        this._emit('pr:updated', { ...pr, prevHeadSha, newHeadSha: nextHeadSha, headChanged: true });
      }
    }
    return pr;
  }

  recordCommit(projectId, prId, commitSha, opts = {}) {
    const pr = this.getPR(projectId, prId);
    if (!pr) throw new Error(`recordCommit: PR ${prId} not found`);
    if (pr.status === 'merged' || pr.status === 'closed') return pr; // terminal — ignore

    const prevHeadSha = pr.headSha || null;
    pr.commits.push(commitSha);
    if (Number.isFinite(opts?.filesChanged)) {
      pr.filesChanged = opts?.exactFilesChanged
        ? opts.filesChanged
        : Math.max(Number(pr.filesChanged) || 0, opts.filesChanged);
    }
    if (opts?.taskId && Array.isArray(pr.taskIds) && !pr.taskIds.includes(opts.taskId)) {
      pr.taskIds.push(opts.taskId);
    }
    pr.updatedAt = new Date().toISOString();

    pr.headSha = commitSha;
    // Codex R2 + Phase 1A invariant: new commit / postIntegrationHeadSha invalidates prior approval
    this._applyShaApprovalInvalidation(pr, commitSha);
    this._refreshRisk(pr);

    const ok = this._atomicWrite(this._prPath(projectId, pr.id), JSON.stringify(pr, null, 2));
    if (!ok) throw new Error(`recordCommit: atomic write failed for ${pr.id}`);
    this._upsertIndexEntry(projectId, pr);
    const headChanged = Boolean(commitSha && commitSha !== prevHeadSha);
    this._emit('pr:updated', { ...pr, prevHeadSha, newHeadSha: commitSha, headChanged });
    return pr;
  }

  /**
   * Append an operator action to the audit log (approve/force-merge/close).
   * Operator actions can override the PR state machine — e.g., approve a PR
   * the reviewer rejected, or force-merge despite requiresOperatorApproval.
   */
  recordOperatorAction(projectId, prId, action, { note = null, by = 'operator', loopRunId = null, evidencePacketSha256 = null, approvalEventId = null } = {}) {
    const pr = this.getPR(projectId, prId);
    if (!pr) throw new Error(`recordOperatorAction: PR ${prId} not found`);
    if (action === 'approve' && by === AUTO_APPROVAL_PRINCIPAL) {
      throw new Error(`recordOperatorAction: policy principal "${AUTO_APPROVAL_PRINCIPAL}" cannot record an operator approval`);
    }
    pr.operatorActions.push({
      action,
      at: new Date().toISOString(),
      by,
      note,
      ...(loopRunId ? { loopRunId } : {}),
      ...(evidencePacketSha256 ? { evidencePacketSha256 } : {}),
      ...(approvalEventId ? { approvalEventId } : {}),
    });
    pr.updatedAt = new Date().toISOString();
    // Operator approve transitions PR to 'approved' regardless of reviewer state
    if (action === 'approve') pr.status = 'approved';
    const ok = this._atomicWrite(this._prPath(projectId, pr.id), JSON.stringify(pr, null, 2));
    if (!ok) throw new Error(`recordOperatorAction: atomic write failed for ${pr.id}`);
    this._upsertIndexEntry(projectId, pr);
    return pr;
  }

  /**
   * Mark a PR as merged. Records the merge commit sha.
   * Caller (lifecycle / api) is responsible for the actual `git merge` —
   * this just records the persistent state transition.
   *
   * Verifies that the latest 'approved' review's approvedSourceSha matches
   * the current source HEAD (Codex R2 hard requirement). Throws if it doesn't.
   * Caller passes the current source HEAD as `currentSourceSha`.
   */
  markMerged(projectId, prId, { mergeCommit, currentSourceSha, expectedTargetSha, mergeTreeSha, policyDigest }) {
    const pr = this.getPR(projectId, prId);
    if (!pr) throw new Error(`markMerged: PR ${prId} not found`);
    if (pr.status !== 'approved') throw new Error(`markMerged: PR ${prId} is ${pr.status}, not approved`);

    // Codex R2: verify the approved-sha invariant. Stale approvals do not count.
    // A live approval with a missing SHA fails closed instead of merging anyway.
    const latestApproval = [...(pr.reviews || [])].reverse().find(r => r && r.status === 'approved' && !r.stale);
    if (latestApproval && (!latestApproval.approvedSourceSha || !currentSourceSha || latestApproval.approvedSourceSha !== currentSourceSha)) {
      if (!latestApproval.approvedSourceSha || !currentSourceSha) {
        throw new Error(
          `markMerged: approved source SHA is required before merge ` +
          `(approved=${latestApproval.approvedSourceSha || 'none'}, current=${currentSourceSha || 'none'})`
        );
      }
      throw new Error(
        `markMerged: source HEAD ${currentSourceSha} does not match approved SHA ` +
        `${latestApproval.approvedSourceSha}. New commits after approval invalidate it.`
      );
    }

    // Optional binding verification: fail closed on malformed values or mismatch
    // against durable mergeDispatch bindings without echoing untrusted input (A08).
    const bindingChecks = [
      ['expectedTargetSha', expectedTargetSha, 'targetSha'],
      ['mergeTreeSha', mergeTreeSha, 'mergeTreeSha'],
      ['policyDigest', policyDigest, 'policyDigest'],
    ];
    for (const [optKey, expected, recordKey] of bindingChecks) {
      if (expected === undefined) continue;
      if (typeof expected !== 'string' || !expected.trim()) {
        throw new Error(`markMerged: invalid ${optKey} binding`);
      }
      const recorded = pr.mergeDispatch?.[recordKey];
      if (recorded !== undefined && recorded !== null && recorded !== expected.trim()) {
        throw new Error(`markMerged: ${optKey} binding mismatch`);
      }
    }

    pr.status = 'merged';
    delete pr.reviewDispatch;
    delete pr.mergeDispatch;
    pr.mergedAt = new Date().toISOString();
    pr.mergeCommit = mergeCommit || null;
    pr.updatedAt = pr.mergedAt;
    const ok = this._atomicWrite(this._prPath(projectId, pr.id), JSON.stringify(pr, null, 2));
    if (!ok) throw new Error(`markMerged: atomic write failed for ${pr.id}`);
    this._upsertIndexEntry(projectId, pr);
    log.info('PR merged', { prId, projectId, mergeCommit });
    this._emit('pr:merged', pr);  // Phase 3 event emission. Future subscribers.
    return pr;
  }

  /**
   * Close a PR without merging (cancelled, stale, superseded).
   */
  closePR(projectId, prId, { reason = null, by = 'operator' } = {}) {
    const pr = this.getPR(projectId, prId);
    if (!pr) throw new Error(`closePR: PR ${prId} not found`);
    if (pr.status === 'merged') throw new Error(`closePR: PR ${prId} already merged`);
    pr.status = 'closed';
    delete pr.reviewDispatch;
    delete pr.mergeDispatch;
    pr.updatedAt = new Date().toISOString();
    pr.operatorActions.push({ action: 'close', at: pr.updatedAt, by, note: reason });
    const ok = this._atomicWrite(this._prPath(projectId, pr.id), JSON.stringify(pr, null, 2));
    if (!ok) throw new Error(`closePR: atomic write failed for ${pr.id}`);
    this._upsertIndexEntry(projectId, pr);
    log.info('PR closed', { prId, projectId, reason });
    this._emit('pr:closed', pr);
    return pr;
  }

  /**
   * Attach deterministic verification proof (verifyCmd output, syntax/security/scope
   * report, self-modifying smoke import status, diff stats) onto a PR so peer
   * reviewers and operators see verified evidence in the merge-approval packet.
   */
  attachVerificationProof(projectId, prId, proof) {
    const existing = this.getPR(projectId, prId);
    if (!existing) throw new Error(`attachVerificationProof: PR ${prId} not found`);
    if (existing.status === 'merged' || existing.status === 'closed') {
      throw new Error(`attachVerificationProof: PR ${prId} is ${existing.status}`);
    }
    const now = new Date().toISOString();
    const pr = structuredClone(existing);
    const sanitized = {
      ...proof,
      verifyOutput: typeof proof?.verifyOutput === 'string' ? proof.verifyOutput.slice(0, 600) : '',
      attachedAt: now,
    };
    pr.verificationProof = sanitized;
    if (proof?.kind === 'loop-evidence-v1') {
      pr.loopManaged = true;
    }
    if (typeof proof?.filesChanged === 'number' && proof.filesChanged >= 0) {
      pr.filesChanged = proof.filesChanged;
    }
    // Only mark ciTests passed/failed when a test, verifyCmd, or smokeImport check ACTUALLY ran
    const checksRan = Boolean(
      proof?.ran?.verify || proof?.ran?.tests || proof?.ran?.smokeImport
      || (proof?.kind === 'loop-evidence-v1' && proof?.verifyPass === true && Boolean(proof?.approvedSourceSha) && Boolean(proof?.evidencePacketSha256))
    );
    if (checksRan && typeof proof?.overallPass === 'boolean') {
      pr.guardrailResults = {
        ...(pr.guardrailResults || {}),
        ciTests: proof.overallPass ? 'passed' : 'failed',
      };
    }
    const boundHeadSha = proof?.headSha || proof?.approvedSourceSha || null;
    if (boundHeadSha) {
      pr.headSha = boundHeadSha;
      this._applyShaApprovalInvalidation(pr, boundHeadSha);
      this._refreshRisk(pr);
    }
    pr.updatedAt = now;
    const ok = this._atomicWrite(this._prPath(projectId, pr.id), JSON.stringify(pr, null, 2));
    if (!ok) throw new Error(`attachVerificationProof: atomic write failed for ${prId}`);
    this._upsertIndexEntry(projectId, pr);
    log.info('PR verification proof attached', {
      prId: pr.id, projectId, overallPass: proof?.overallPass ?? null, headSha: proof?.headSha || null, checksRan,
    });
    this._emit('pr:verification-proof', pr);
    return pr;
  }

  /**
   * Look up the open PR (if any) for a given source branch. Used by the
   * lifecycle hook to decide whether a subtask's branch already has a PR
   * or one needs to be auto-opened.
   */
  /**
   * Phase 2A (Sol P1 #4): Mark an existing PR as durably Loop-managed at run adoption
   * so ordinary merge policy can never bypass Loop verification before proof attaches.
   */
  markLoopManaged(projectId, prId, { loopId = null } = {}) {
    const existing = this.getPR(projectId, prId);
    if (!existing) throw new Error(`markLoopManaged: PR ${prId} not found`);
    if (existing.loopManaged === true && (!loopId || existing.loopId === loopId)) return existing;
    const pr = structuredClone(existing);
    pr.loopManaged = true;
    if (loopId) pr.loopId = loopId;
    pr.updatedAt = new Date().toISOString();
    const ok = this._atomicWrite(this._prPath(projectId, pr.id), JSON.stringify(pr, null, 2));
    if (!ok) throw new Error(`markLoopManaged: atomic write failed for ${prId}`);
    this._upsertIndexEntry(projectId, pr);
    return pr;
  }

  findOpenPRForBranch(projectId, sourceBranch) {
    const entries = this.listPRs(projectId, { status: ['open', 'changes-requested', 'approved'] });
    const match = entries.find(e => e.sourceBranch === sourceBranch);
    if (!match) return null;
    return this.getPR(projectId, match.id);
  }
}

export function createPrStore(synapseDir, opts = {}) {
  return new PrStore(synapseDir, opts);
}
