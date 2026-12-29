// src/orchestrator/pr-merge-dispatcher.js
// ─────────────────────────────────────────────────────────────────────────────
// PR Workflow Phase 3 — Automated merge dispatch
//
// Listens for `pr:approved` events from PrStore. On each event:
//   1. Evaluate the merge policy — synapse-self block, requiresOperatorApproval,
//      autoMergePolicy ('operator' | 'n-approvals:N' | 'never'), stale-approval
//      check, then the risk tier of the approved SHA (Tier 2 waits).
//   2. If policy says merge: verify exact source/target SHAs, recompute live
//      risk, bind the merge tuple (source, target, merge tree, policy, proof,
//      grant), compute the merge tree + commit object without checking out
//      branches or touching the working tree, atomically advance the target ref
//      via `git update-ref` compare-and-swap, then call markMerged with bindings.
//   3. Optionally compare-and-delete the source branch at the approved SHA if
//      repoConfig.deleteBranchOnMerge is true.
//   4. Soft-fail at every step; conflicts and CAS mismatches leave the target
//      ref untouched and the PR in 'approved' for operator intervention.
//
// Self-modifying projects still get reviewed and require an operator merge.
// This lets the operator control when changes reach the running process.
//
// Per-repo merge mutex: shared `withRepoIntegrationLock(projectDir)` from
// git-branches.js serializes PR merges with campaign merges, subtask worktree
// integrations, and orphan worktree pruning.
// ─────────────────────────────────────────────────────────────────────────────

import { execFile, execFileSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { realpathSync } from 'fs';
import { resolve as pathResolve, sep as pathSep, dirname } from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { createLogger } from '../logger.js';

const execFileAsync = promisify(execFile);
import { AUTO_APPROVAL_PRINCIPAL } from '../auto-approval-policy.js';
import { MERGE_DISPATCH_REASONS } from '../pr-store.js';
import { isValidFullRef } from '../repo-precondition.js';
import { assertNotRuntimeTree, withRepoIntegrationLock } from './git-branches.js';
import { createPrRiskResolver } from './pr-risk.js';

const log = createLogger('pr-merge-dispatcher');

const DEFAULT_MERGE_COMMAND_TIMEOUT_MS = 60 * 1000;
const DEFAULT_MERGE_WAIT_RETRY_MS = 60 * 1000;
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DISPATCH_SHA_RE = /^[A-Za-z0-9]{1,64}$/;
const DISPATCH_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SANITIZED_MERGE_REASONS = new Set([
  'target_moved', 'conflict', 'source_sha_missing', 'merge_failed',
]);
export const NEVER_WEAKENABLE_REASONS = new Set([
  'policy_operator', 'policy_external', 'policy_never', 'auto_merge_blocked',
  'needs_more_approvals', 'not_approved', 'no_approved_source_sha',
  'policy_unknown', 'stale_approval',
]);
const STALE_DISPATCH_REASONS = new Set([
  'stale_approval', 'source_sha_missing', 'source_moved', 'target_moved', 'proof_stale',
]);
const BLOCKED_DISPATCH_REASONS = new Set([
  'grant_expired', 'grant_revoked', 'grant_invalid', 'grant_binding_mismatch',
  'policy_changed', 'policy_unknown', 'no_approved_source_sha',
  'proof_missing', 'proof_invalid', 'conflict', 'merge_failed', 'mark_merged_failed',
]);
export const GRANT_DISPATCH_REASONS = new Set([
  'missing_grant', 'authorization_unavailable', 'grant_expired', 'grant_revoked',
  'grant_invalid', 'grant_binding_mismatch', 'review_authorization_required',
]);
const AUTHORIZED_GRANT_ROLES = new Set([
  'operator', 'admin', 'owner', 'release-manager', 'authorization-service',
]);
const ACTIVE_GRANT_STATUSES = new Set(['active', 'granted', 'valid']);

// ─── Wait-reason decision table (R2 reviewer-requested explicitness) ─────────
// Maps wait reasons to whether the merge endpoint can satisfy them with a
// normal merge call vs requiring an explicit `force-merge` operator override.
// The merge endpoint re-evaluates policy before merging. It uses this
// table to decide which `wait` outcomes are recoverable by an authenticated
// operator/external call vs which demand explicit force.
//
// Allowed without `force`: reasons where the merge is INTENDED to be operator/
// external-driven — the endpoint is the canonical exit path.
//   - 'policy_operator'           — autoMergePolicy='operator' (default)
//   - 'policy_external'           — autoMergePolicy='external' (CI/external)
//   - 'requires_operator_approval' — per-PR flag (live deploy etc.) or Tier 2 risk
//   - 'needs_more_approvals'      — operator can force the count
//
// Requires explicit `force-merge`: reasons that signal an active safety
// gate that the endpoint should NOT bypass silently.
//   - 'auto_merge_blocked'        — operator/project explicitly killed auto-merge
//   - 'policy_never'              — explicit "no merges, ever, period"
//   - 'stale_approval'            — source SHA drifted past approval
//   - 'no_approved_source_sha'    — approval shape is broken
//   - 'policy_unknown'            — config corruption
//   - 'not_approved'              — defensive
export const MERGE_REASONS_ALLOWED_WITHOUT_FORCE = Object.freeze([
  'policy_operator', 'policy_external', 'requires_operator_approval', 'needs_more_approvals',
]);
export const MERGE_REASONS_REQUIRING_FORCE = Object.freeze([
  'auto_merge_blocked', 'policy_never', 'stale_approval',
  'no_approved_source_sha', 'policy_unknown', 'not_approved',
]);

// ─── Policy evaluation (pure function) ────────────────────────────────────────

/**
 * Decide what to do with an approved PR. Pure function — exported for unit
 * testing without git or process state.
 *
 * @param {object} pr             PR record (from PrStore)
 * @param {object} [repoConfig]   Per-project repoConfig
 *
 * Returns one of:
 *   { action: 'merge', mergeBy: 'auto' }
 *   { action: 'wait', reason: '<reason>' }
 *
 * Reasons:
 *   'not_approved'              — pr.status !== 'approved'
 *   'auto_merge_blocked'        — repoConfig.blockAutoMerge === true (defense-
 *                                 in-depth kill switch; replaces R1 hardcoded
 *                                 `projectId === 'synapse'` per R2 Change 1).
 *                                 Paired with requireOperatorApprovalAlways
 *                                 in pr-store.js for dual-control depth.
 *   'requires_operator_approval' — pr.requiresOperatorApproval is true,
 *                                 pr.risk is present and not Tier 1, or the
 *                                 approved review carries an authorization
 *                                 requirement (detail:
 *                                 'review_authorization_required')
 *   'policy_operator'           — autoMergePolicy === 'operator' (default)
 *   'policy_external'           — autoMergePolicy === 'external' (R2 Change 3)
 *   'policy_never'              — autoMergePolicy === 'never'
 *   'needs_more_approvals'      — n-approvals:N but only M<N distinct approvers
 *   'no_approved_source_sha'    — latest approval missing approvedSourceSha
 *   'policy_unknown'            — config corruption
 */
/**
 * Resolve whether auto-merge is blocked for a project. Computed default
 * (path-containment vs SYNAPSE_ROOT_DIR) + stored override (repoConfig
 * .blockAutoMerge), evaluated FRESH per dispatch.
 *
 * Returns { blocked: bool, detail: 'config_explicit' | 'self_modifying_inferred' | null }
 *
 * Rationale (R3 Claude Opus deliberation 2026-06-09, third corner):
 * The earlier `repoConfig.blockAutoMerge === true` check was pure stored
 * state. R1 wanted it computed correctly at write time; R2 wanted a
 * migration to backfill it; R3 observed both treat it as persisted, which
 * loses the "default-correct on first read" property. Computed default +
 * stored override evaluated per dispatch gives operator override, no
 * backfill migration burden, and symlink-resolved path containment.
 * The root comes from SYNAPSE_ROOT_DIR or this module's location.
 * Resolve both paths with fs.realpathSync before checking containment.
 *
 * Caller passes projectDir; if null/undefined, falls back to stored-state-
 * only (config_explicit OR nothing) — used by call sites that can't cheaply
 * look up the project dir (e.g. webhook handlers).
 */
export function resolveAutoMergeBlock(repoConfig, projectDir) {
  // Explicit self-modifying project is ALWAYS blocked from auto-merge (takes precedence over default blockAutoMerge: false).
  if (repoConfig?.selfModifying === true) return { blocked: true, detail: 'config_self_modifying' };
  // Explicit operator override wins (both directions).
  if (repoConfig?.blockAutoMerge === false) return { blocked: false, detail: null };
  if (repoConfig?.blockAutoMerge === true) return { blocked: true, detail: 'config_explicit' };
  // Stored-state-only fall-through if no projectDir to evaluate against.
  if (!projectDir) return { blocked: false, detail: null };
  // Computed default — is the project's projectDir inside the synapse root?
  try {
    const moduleRoot = pathResolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const root = realpathSync(process.env.SYNAPSE_ROOT_DIR || moduleRoot);
    const real = realpathSync(pathResolve(projectDir));
    if (real === root || real.startsWith(root + pathSep)) {
      return { blocked: true, detail: 'self_modifying_inferred' };
    }
  } catch (err) {
    // Path resolution failed (e.g. projectDir doesn't exist on disk).
    // Fall through to "not blocked" — operator can still set blockAutoMerge
    // explicitly. Logged at warn so operators can spot mis-configured
    // projects without it being noisy.
    log.warn('resolveAutoMergeBlock path resolution failed', {
      projectDir, error: err.message,
    });
  }
  return { blocked: false, detail: null };
}

/**
 * True unless the value explicitly says "none". Anything unrecognised counts as
 * a requirement, so a malformed record waits for the operator instead of merging.
 */
function isAuthorizationRequired(requirement) {
  if (requirement === undefined || requirement === null || requirement === false) return false;
  if (Array.isArray(requirement)) return requirement.length > 0;
  if (typeof requirement === 'object' && requirement.required === false) {
    return requirement.items !== undefined && isAuthorizationRequired(requirement.items);
  }
  return true;
}

/**
 * Does the approved code need operator authority to merge (D06/A13)?
 *
 * Reads `authorizationRequirement` on the PR and on every approval of the SHA
 * that would be merged. All approvals of that SHA count, not just the newest:
 * otherwise a second approval without the field would clear the requirement.
 * Only the operator merge endpoint satisfies it.
 */
function hasAuthorizationRequirement(pr) {
  if (isAuthorizationRequired(pr.authorizationRequirement)) return true;
  const approvals = (pr.reviews || []).filter(r => r?.status === 'approved' && r.reviewer !== AUTO_APPROVAL_PRINCIPAL);
  const latestSha = approvals.at(-1)?.approvedSourceSha;
  return approvals.some(r => r.approvedSourceSha === latestSha && isAuthorizationRequired(r.authorizationRequirement));
}

export function evaluateMergePolicy(pr, repoConfig = {}, projectDir = null) {
  const decision = evaluateRepoMergePolicy(pr, repoConfig, projectDir);
  // Keep force-only reasons: 'requires_operator_approval' needs no force, so
  // replacing them would let a reviewer weaken an active safety gate.
  if (MERGE_REASONS_REQUIRING_FORCE.includes(decision.reason)) return decision;
  if (!hasAuthorizationRequirement(pr)) return decision;
  return { action: 'wait', reason: 'requires_operator_approval', detail: 'review_authorization_required' };
}

function evaluateRepoMergePolicy(pr, repoConfig, projectDir) {
  if (!pr || pr.status !== 'approved') {
    return { action: 'wait', reason: 'not_approved' };
  }

  // Phase 2A (Sol P1 #4): Fail-closed Loop-managed PR gate.
  const isLoopManaged = Boolean(pr.loopManaged === true || pr.verificationProof?.kind === 'loop-evidence-v1');
  if (isLoopManaged) {
    const vp = pr.verificationProof;
    if (!vp || vp.kind !== 'loop-evidence-v1' || vp.overallPass !== true || vp.stale === true || !vp.approvedSourceSha) {
      return { action: 'wait', reason: 'stale_approval', detail: 'Loop-managed PR lacks current passing SHA-bound verificationProof' };
    }
    if (!projectDir || !pr.sourceBranch) {
      return { action: 'wait', reason: 'stale_approval', detail: 'Loop-managed PR requires projectDir and sourceBranch for live SHA verification' };
    }
    let liveSha = null;
    try {
      liveSha = gitRevParse(projectDir, pr.sourceBranch);
    } catch (refErr) {
      return { action: 'wait', reason: 'stale_approval', detail: `Live ref lookup failed for ${pr.sourceBranch}: ${refErr.message}` };
    }
    if (!liveSha || liveSha !== vp.approvedSourceSha) {
      return { action: 'wait', reason: 'stale_approval', detail: `Source ref ${liveSha} != proof ${vp.approvedSourceSha}` };
    }
  }

  // R3 Change: replace the static `blockAutoMerge === true` check with
  // resolveAutoMergeBlock. Computed default + stored override evaluated
  // fresh per dispatch — collapses R1's process.cwd() brittleness,
  // R2's missing migration story, and the second hardcode at pr-store.js
  // into one function. Preserves the existing `auto_merge_blocked` reason
  // for downstream consumers (MERGE_REASONS_*, chat-notice handler);
  // sub-detail surfaces in decision.detail for observability.
  if (repoConfig.blockAutoMerge === true || repoConfig.selfModifying === true || projectDir) {
    const block = resolveAutoMergeBlock(repoConfig, projectDir);
    if (block.blocked) {
      return { action: 'wait', reason: 'auto_merge_blocked', detail: block.detail };
    }
  }

  // Operator-approval flag overrides any auto policy
  if (pr.requiresOperatorApproval === true) {
    return { action: 'wait', reason: 'requires_operator_approval' };
  }

  const policy = repoConfig.autoMergePolicy || 'operator';
  if (policy === 'operator') return { action: 'wait', reason: 'policy_operator' };
  // 'external' policy: Synapse reviews internally; external system (CI bot,
  // GitHub Action, person) calls the merge endpoint after their own review.
  // Behaviorally identical to 'operator' for the auto-dispatcher; the
  // distinction surfaces in the chat notice + endpoint allow-without-force list.
  if (policy === 'external') return { action: 'wait', reason: 'policy_external' };
  if (policy === 'never') return { action: 'wait', reason: 'policy_never' };

  // n-approvals:N
  const m = /^n-approvals:(\d+)$/.exec(policy);
  if (!m) return { action: 'wait', reason: 'policy_unknown' };
  const required = parseInt(m[1], 10);

  // Distinct HUMAN approvers whose approvedSourceSha matches the LATEST approval's SHA. Stale approvals
  // (against an older source SHA) don't count, and neither does the auto-approval policy: its reviews only
  // record evidence verification, never operator consent.
  const approvals = (pr.reviews || []).filter(r => r.status === 'approved' && r.reviewer !== AUTO_APPROVAL_PRINCIPAL);
  if (approvals.length === 0) return { action: 'wait', reason: 'not_approved' };
  const latestSha = approvals[approvals.length - 1].approvedSourceSha;
  if (!latestSha) return { action: 'wait', reason: 'no_approved_source_sha' };
  const distinctApprovers = new Set(
    approvals
      .filter(r => r.approvedSourceSha === latestSha)
      .map(r => r.reviewer)
  );

  if (distinctApprovers.size < required) {
    return { action: 'wait', reason: 'needs_more_approvals', have: distinctApprovers.size, need: required };
  }

  // Last, so the tier can only turn a merge into a wait (D06/A13). Checked
  // earlier, it would replace policy_never and other reasons that need force.
  // dispatchMerge supplies a fresh pr.risk; a stored one may be out of date.
  if (pr.risk && pr.risk.tier !== 1) {
    return { action: 'wait', reason: 'requires_operator_approval' };
  }

  return { action: 'merge', mergeBy: 'auto', approvedSourceSha: latestSha };
}

// ─── Git helpers (impure, exported for integration tests) ────────────────────

function gitCmd(args, cwd, timeoutMs = DEFAULT_MERGE_COMMAND_TIMEOUT_MS) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024 * 4,
  });
}

export async function gitCmdAsync(args, cwd, timeoutMs = DEFAULT_MERGE_COMMAND_TIMEOUT_MS) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024 * 4,
  });
  return stdout;
}

export function gitRevParse(projectDir, ref) {
  try { return gitCmd(['rev-parse', '--verify', ref], projectDir).trim(); }
  catch (err) { log.warn('rev-parse failed', { ref, error: err.message }); return null; }
}

export async function gitRevParseAsync(projectDir, ref) {
  try { return (await gitCmdAsync(['rev-parse', '--verify', ref], projectDir)).trim(); }
  catch (err) { log.warn('rev-parse failed', { ref, error: err.message }); return null; }
}

export function gitCurrentBranch(projectDir) {
  try { return gitCmd(['rev-parse', '--abbrev-ref', 'HEAD'], projectDir).trim(); }
  catch (err) {
    log.debug('current branch lookup failed', { projectDir, error: err.message });
    return null;
  }
}

export async function gitCurrentBranchAsync(projectDir) {
  try { return (await gitCmdAsync(['rev-parse', '--abbrev-ref', 'HEAD'], projectDir)).trim(); }
  catch (err) {
    log.debug('current branch lookup failed', { projectDir, error: err.message });
    return null;
  }
}

/**
 * Attempt the merge. Returns:
 *   { ok: true, mergeCommit }
 *   { ok: false, reason: 'conflict' | 'checkout_failed' | 'merge_failed', error }
 *
 * On conflict: `git merge --abort` is run to leave the working tree clean.
 * The caller is responsible for restoring the original branch state if needed.
 */
export function performGitMerge(projectDir, sourceBranch, targetBranch, prTitle) {
  assertNotRuntimeTree(projectDir, 'performGitMerge');
  const originalBranch = gitCurrentBranch(projectDir);

  // Step 1: checkout target
  try {
    gitCmd(['checkout', targetBranch], projectDir);
  } catch (err) {
    log.warn('merge: checkout target failed', { targetBranch, error: err.message });
    return { ok: false, reason: 'checkout_failed', error: err.message };
  }

  // Step 2: attempt merge
  const mergeMsg = `Merge PR: ${String(prTitle || '').slice(0, 200)}`;
  try {
    gitCmd(['merge', '--no-ff', '-m', mergeMsg, '--', sourceBranch], projectDir);
  } catch (err) {
    // Conflict — abort cleanly
    try { gitCmd(['merge', '--abort'], projectDir); }
    catch (abortErr) { log.debug('merge abort was unnecessary or failed', { error: abortErr.message }); }
    // Try to restore original branch
    if (originalBranch && originalBranch !== targetBranch) {
      try { gitCmd(['checkout', originalBranch], projectDir); }
      catch (restoreErr) {
        log.warn('merge: failed to restore original branch', { originalBranch, error: restoreErr.message });
      }
    }
    log.warn('merge: conflict or merge_failed', { sourceBranch, targetBranch, error: err.message });
    return { ok: false, reason: 'merge_failed', error: err.message };
  }

  // Step 3: capture merge commit SHA
  const mergeCommit = gitRevParse(projectDir, 'HEAD');
  if (!mergeCommit) {
    log.error('merge: cannot read merge commit SHA', { sourceBranch, targetBranch });
    return { ok: false, reason: 'sha_read_failed' };
  }

  return { ok: true, mergeCommit };
}

export async function performGitMergeAsync(projectDir, sourceBranch, targetBranch, prTitle) {
  assertNotRuntimeTree(projectDir, 'performGitMerge');
  const originalBranch = await gitCurrentBranchAsync(projectDir);

  // Step 1: checkout target
  try {
    await gitCmdAsync(['checkout', targetBranch], projectDir);
  } catch (err) {
    log.warn('merge: checkout target failed', { targetBranch, error: err.message });
    return { ok: false, reason: 'checkout_failed', error: err.message };
  }

  // Step 2: attempt merge
  const mergeMsg = `Merge PR: ${String(prTitle || '').slice(0, 200)}`;
  try {
    await gitCmdAsync(['merge', '--no-ff', '-m', mergeMsg, '--', sourceBranch], projectDir);
  } catch (err) {
    // Conflict — abort cleanly
    try { await gitCmdAsync(['merge', '--abort'], projectDir); }
    catch (abortErr) { log.debug('merge abort was unnecessary or failed', { error: abortErr.message }); }
    // Try to restore original branch
    if (originalBranch && originalBranch !== targetBranch) {
      try { await gitCmdAsync(['checkout', originalBranch], projectDir); }
      catch (restoreErr) {
        log.warn('merge: failed to restore original branch', { originalBranch, error: restoreErr.message });
      }
    }
    log.warn('merge: conflict or merge_failed', { sourceBranch, targetBranch, error: err.message });
    return { ok: false, reason: 'merge_failed', error: err.message };
  }

  // Step 3: capture merge commit SHA
  const mergeCommit = await gitRevParseAsync(projectDir, 'HEAD');
  if (!mergeCommit) {
    log.error('merge: cannot read merge commit SHA', { sourceBranch, targetBranch });
    return { ok: false, reason: 'sha_read_failed' };
  }

  return { ok: true, mergeCommit };
}

export function deleteBranch(projectDir, branchName) {
  try {
    gitCmd(['branch', '-d', '--', branchName], projectDir);
    return true;
  } catch (err) {
    log.warn('branch delete failed (non-fatal)', { branchName, error: err.message });
    return false;
  }
}

export async function deleteBranchAsync(projectDir, branchName) {
  try {
    await gitCmdAsync(['branch', '-d', '--', branchName], projectDir);
    return true;
  } catch (err) {
    log.warn('branch delete failed (non-fatal)', { branchName, error: err.message });
    return false;
  }
}

// ─── Merge binding & immutable-object git helpers (D06/A08/A10/A11/A13) ──────

function canonicalValue(val) {
  if (val === undefined) return null;
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(canonicalValue);
  const sorted = {};
  for (const key of Object.keys(val).sort()) {
    sorted[key] = canonicalValue(val[key]);
  }
  return sorted;
}

function sha256Hex(value) {
  return createHash('sha256').update(JSON.stringify(canonicalValue(value))).digest('hex');
}

function normalizeGrantIdentity(grant) {
  if (!grant) return null;
  if (typeof grant === 'string') return { id: grant };
  if (typeof grant !== 'object') return null;
  // Identity fields only — never include tokens, credentials, or secrets (A08).
  return {
    id: grant.id ?? grant.grantId ?? null,
    action: grant.action ?? null,
    principal: grant.principal ?? grant.issuedBy ?? grant.by ?? null,
    subject: grant.subject ?? grant.prId ?? null,
    expiresAt: grant.expiresAt ?? null,
    revokedAt: grant.revokedAt ?? null,
    bindingDigest: grant.bindingDigest ?? null,
  };
}

/**
 * Deterministic SHA-256 digest of the trusted merge policy snapshot:
 * normalized repoConfig policy fields + selfModifying flag + live risk
 * (including target rulesSha, rulesSource, and diff metadata).
 */
export function computePolicyDigest({ repoConfig = {}, risk = null, selfModifying = false } = {}) {
  const rc = repoConfig && typeof repoConfig === 'object' ? repoConfig : {};
  const safeRepoConfig = {
    mode: rc.mode ?? 'local',
    branch: rc.branch ?? null,
    defaultBranch: rc.defaultBranch ?? null,
    liveDeploymentBranch: rc.liveDeploymentBranch ?? null,
    autoMergePolicy: rc.autoMergePolicy ?? 'operator',
    blockAutoMerge: rc.blockAutoMerge ?? null,
    requireOperatorApprovalAlways: rc.requireOperatorApprovalAlways ?? null,
    selfModifying: rc.selfModifying === true,
    deleteBranchOnMerge: rc.deleteBranchOnMerge === true,
    enforcePRForAllWrites: rc.enforcePRForAllWrites === true,
    autoInit: rc.autoInit ?? null,
    syncFromOrigin: rc.syncFromOrigin ?? null,
    protectedBranches: Array.isArray(rc.protectedBranches)
      ? [...rc.protectedBranches].sort()
      : null,
  };
  const safeRisk = risk && typeof risk === 'object' ? {
    tier: risk.tier ?? null,
    reasons: Array.isArray(risk.reasons) ? [...risk.reasons].sort() : [],
    tier2Paths: Array.isArray(risk.tier2Paths) ? [...risk.tier2Paths].sort() : [],
    rulesSource: risk.rulesSource ?? null,
    rulesSha: risk.rulesSha ?? null,
    targetSha: risk.targetSha ?? null,
    mergeBaseSha: risk.mergeBaseSha ?? null,
    headSha: risk.headSha ?? null,
    changedPathCount: risk.changedPathCount ?? null,
  } : null;
  return sha256Hex({
    v: 1,
    selfModifying: selfModifying === true,
    repoConfig: safeRepoConfig,
    risk: safeRisk,
  });
}

/** Deterministic SHA-256 digest of a PR's verification proof, or null if absent. */
export function computeProofDigest(pr) {
  if (!pr || !pr.verificationProof) return null;
  return sha256Hex({ v: 1, verificationProof: pr.verificationProof });
}

/**
 * Deterministic SHA-256 binding digest tying together the approved source SHA,
 * target branch and base SHA, computed merge tree SHA, trusted policy digest,
 * proof digest, and grant identity (secret-free per A08).
 */
export function computeMergeBinding({
  approvedSourceSha = null,
  targetBranch = null,
  targetSha = null,
  mergeTreeSha = null,
  policyDigest = null,
  proofDigest = null,
  grant = null,
} = {}) {
  return sha256Hex({
    v: 1,
    approvedSourceSha: approvedSourceSha ?? null,
    targetBranch: targetBranch ?? null,
    targetSha: targetSha ?? null,
    mergeTreeSha: mergeTreeSha ?? null,
    policyDigest: policyDigest ?? null,
    proofDigest: proofDigest ?? null,
    grant: normalizeGrantIdentity(grant),
  });
}

function sanitizedGitEnv() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  return {
    ...env,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  };
}

async function gitCleanAsync(args, cwd, timeoutMs = DEFAULT_MERGE_COMMAND_TIMEOUT_MS) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: sanitizedGitEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024 * 4,
  });
  return stdout;
}

function validateBranchRef(branchName) {
  if (typeof branchName !== 'string' || branchName.length === 0 || branchName.startsWith('-')) {
    return null;
  }
  const ref = `refs/heads/${branchName}`;
  return isValidFullRef(ref) ? ref : null;
}

async function lookupExactBranchShaAsync(projectDir, branchRef) {
  try {
    const out = await gitCleanAsync(['for-each-ref', '--format=%(refname) %(objectname)', branchRef], projectDir);
    const line = out.split('\n').find((entry) => entry.startsWith(`${branchRef} `));
    if (!line) return null;
    const sha = line.slice(branchRef.length + 1).trim();
    return FULL_SHA_RE.test(sha) ? sha : null;
  } catch (err) {
    log.warn('merge: exact ref lookup failed', { ref: branchRef, error: err?.code || 'git_error' });
    return null;
  }
}

async function verifyExactCommitShaAsync(projectDir, sha) {
  if (typeof sha !== 'string' || !FULL_SHA_RE.test(sha)) return false;
  try {
    const resolved = (await gitCleanAsync(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], projectDir)).trim();
    return resolved === sha;
  } catch {
    return false;
  }
}

function sanitizeMergeReason(reason) {
  return SANITIZED_MERGE_REASONS.has(reason) ? reason : 'merge_failed';
}

/**
 * Merge exact commit objects in isolation without checking out branches or
 * touching the index/working tree of `projectDir`, then advance the target ref
 * atomically via `git update-ref` compare-and-swap against `expectedTargetSha`.
 *
 * Returns:
 *   { ok: true, mergeCommit, mergeTreeSha, targetSha }
 *   { ok: false, reason: 'target_moved' | 'conflict' | 'source_sha_missing' | 'merge_failed' }
 *
 * Never includes raw git stderr/stdout in returned payloads (A08).
 */
export async function performImmutableMergeAsync(
  projectDir,
  { approvedSourceSha, targetBranch, expectedTargetSha, prTitle, beforeRefUpdate } = {},
) {
  assertNotRuntimeTree(projectDir, 'performImmutableMerge');

  if (typeof approvedSourceSha !== 'string' || !FULL_SHA_RE.test(approvedSourceSha)) {
    return { ok: false, reason: 'source_sha_missing' };
  }
  if (typeof expectedTargetSha !== 'string' || !FULL_SHA_RE.test(expectedTargetSha)) {
    return { ok: false, reason: 'merge_failed' };
  }
  const targetRef = validateBranchRef(targetBranch);
  if (!targetRef) {
    return { ok: false, reason: 'merge_failed' };
  }

  // Verify exact commit objects exist (rejects tags, trees, blobs, missing objects, branch names).
  if (!(await verifyExactCommitShaAsync(projectDir, approvedSourceSha))) {
    return { ok: false, reason: 'source_sha_missing' };
  }
  if (!(await verifyExactCommitShaAsync(projectDir, expectedTargetSha))) {
    return { ok: false, reason: 'merge_failed' };
  }

  // Pre-check target ref before creating merge objects.
  const preTargetSha = await lookupExactBranchShaAsync(projectDir, targetRef);
  if (!preTargetSha) {
    return { ok: false, reason: 'merge_failed' };
  }
  if (preTargetSha !== expectedTargetSha) {
    return { ok: false, reason: 'target_moved' };
  }

  // Compute merge tree purely in the object store — no checkout, no working-tree touch.
  let mergeTreeSha;
  try {
    const out = await gitCleanAsync(['merge-tree', '--write-tree', expectedTargetSha, approvedSourceSha], projectDir);
    mergeTreeSha = (out.split('\n')[0] || '').trim();
    if (!FULL_SHA_RE.test(mergeTreeSha)) {
      return { ok: false, reason: 'merge_failed' };
    }
  } catch (err) {
    const firstLine = typeof err?.stdout === 'string' ? (err.stdout.split('\n')[0] || '').trim() : '';
    if (err?.code === 1 && FULL_SHA_RE.test(firstLine)) {
      log.warn('merge: immutable merge-tree conflict', { targetBranch });
      return { ok: false, reason: 'conflict' };
    }
    log.warn('merge: immutable merge-tree failed', { targetBranch, code: err?.code ?? 'git_error' });
    return { ok: false, reason: 'merge_failed' };
  }

  // Create merge commit with pinned parents [expectedTargetSha, approvedSourceSha].
  const mergeMsg = `Merge PR: ${String(prTitle || '').slice(0, 200)}`;
  let mergeCommit;
  try {
    mergeCommit = (await gitCleanAsync(
      ['commit-tree', mergeTreeSha, '-p', expectedTargetSha, '-p', approvedSourceSha, '-m', mergeMsg],
      projectDir,
    )).trim();
    if (!FULL_SHA_RE.test(mergeCommit)) {
      return { ok: false, reason: 'merge_failed' };
    }
  } catch (err) {
    log.warn('merge: commit-tree failed', { targetBranch, code: err?.code ?? 'git_error' });
    return { ok: false, reason: 'merge_failed' };
  }

  // Inspect all worktrees (main checkout + linked worktrees) that currently have `targetRef`
  // checked out BEFORE invoking `beforeRefUpdate` (so dirty worktrees never write a durable claim).
  // Refuse if any checked-out target worktree has tracked modifications OR untracked files that
  // would collide with paths introduced by `mergeCommit`.
  let checkedOutTargetWorktrees = [];
  try {
    checkedOutTargetWorktrees = await findWorktreesCheckedOutOnRefAsync(projectDir, targetRef);
    if (checkedOutTargetWorktrees.length > 0) {
      const changedPathsOut = await gitCleanAsync(['diff-tree', '--no-commit-id', '--name-only', '-r', expectedTargetSha, mergeCommit], projectDir);
      const mergePaths = new Set(String(changedPathsOut || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean));
      for (const wtPath of checkedOutTargetWorktrees) {
        const dirty = await isWorktreeDirtyOrCollidingAsync(wtPath, mergePaths);
        if (dirty) {
          log.warn('merge: refusing ref update into dirty or colliding checked-out target worktree', { targetBranch, wtPath });
          return { ok: false, reason: 'merge_failed' };
        }
      }
    }
  } catch (err) {
    log.warn('merge: failed to inspect checked-out target worktrees', { targetBranch, code: err?.code ?? 'git_error' });
    return { ok: false, reason: 'merge_failed' };
  }

  // Optional final gate immediately before the atomic ref CAS update.
  if (typeof beforeRefUpdate === 'function') {
    try {
      const gate = await beforeRefUpdate({
        approvedSourceSha,
        targetBranch,
        targetRef,
        expectedTargetSha,
        mergeTreeSha,
        mergeCommit,
      });
      if (gate && gate.ok === false) {
        return { ok: false, reason: sanitizeMergeReason(gate.reason) };
      }
    } catch {
      return { ok: false, reason: 'merge_failed' };
    }
  }

  // Atomically advance target ref ONLY if it still equals expectedTargetSha.
  try {
    await gitCleanAsync(['update-ref', targetRef, mergeCommit, expectedTargetSha], projectDir);
  } catch (err) {
    const actualSha = await lookupExactBranchShaAsync(projectDir, targetRef);
    if (actualSha && actualSha !== expectedTargetSha) {
      log.warn('merge: target ref moved before CAS update', { targetBranch });
      return { ok: false, reason: 'target_moved' };
    }
    log.warn('merge: update-ref CAS failed', { targetBranch, code: err?.code ?? 'git_error' });
    return { ok: false, reason: 'merge_failed' };
  }

  // Synchronize clean checked-out worktrees non-destructively via `read-tree -m -u`
  // (unlike `reset --hard`, `read-tree -m -u` refuses to overwrite untracked or concurrently
  // modified files while updating index + working tree cleanly).
  for (const wtPath of checkedOutTargetWorktrees) {
    try {
      await gitCleanAsync(['read-tree', '-m', '-u', expectedTargetSha, mergeCommit], wtPath);
    } catch (syncErr) {
      log.warn('merge: failed to synchronize clean checked-out target worktree after ref update', {
        targetBranch, wtPath, code: syncErr?.code ?? 'git_error',
      });
    }
  }

  return { ok: true, mergeCommit, mergeTreeSha, targetSha: expectedTargetSha };
}

/**
 * List worktree paths (including the primary checkout and all linked worktrees)
 * that currently have `branchRef` (e.g. `refs/heads/main`) checked out.
 */
async function findWorktreesCheckedOutOnRefAsync(projectDir, branchRef) {
  const out = await gitCleanAsync(['worktree', 'list', '--porcelain'], projectDir);
  const matches = [];
  let currentPath = null;
  let currentBranch = null;
  const flush = () => {
    if (currentPath && currentBranch === branchRef) {
      matches.push(currentPath);
    }
    currentPath = null;
    currentBranch = null;
  };
  for (const rawLine of String(out || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) currentPath = line.slice('worktree '.length).trim();
    else if (line.startsWith('branch ')) currentBranch = line.slice('branch '.length).trim();
  }
  flush();
  return matches;
}

async function isWorktreeDirtyOrCollidingAsync(worktreePath, mergePaths = new Set()) {
  const statusOut = await gitCleanAsync(['status', '--porcelain', '--untracked-files=all'], worktreePath);
  for (const rawLine of String(statusOut || '').split(/\r?\n/)) {
    if (!rawLine) continue;
    const code = rawLine.slice(0, 2);
    const relPath = rawLine.slice(3).trim();
    if (code !== '??') return true; // any tracked staged/unstaged modification
    if (mergePaths.has(relPath)) return true; // untracked file collides with merged file
  }
  return false;
}

/**
 * Compare-and-delete a branch ref only when it still points to `expectedSha` AND is not
 * currently checked out in the primary repository or any linked worktree.
 */
export async function deleteBranchIfAtShaAsync(projectDir, branchName, expectedSha) {
  assertNotRuntimeTree(projectDir, 'deleteBranchIfAtSha');
  const branchRef = validateBranchRef(branchName);
  if (!branchRef || typeof expectedSha !== 'string' || !FULL_SHA_RE.test(expectedSha)) {
    return false;
  }
  try {
    const checkedOutIn = await findWorktreesCheckedOutOnRefAsync(projectDir, branchRef);
    if (checkedOutIn.length > 0) {
      log.warn('merge: preserving checked-out source branch (non-fatal)', {
        branchName, checkedOutCount: checkedOutIn.length,
      });
      return false;
    }
  } catch (inspectErr) {
    log.warn('merge: failed to verify source branch worktree usage — preserving branch', {
      branchName, code: inspectErr?.code ?? 'git_error',
    });
    return false;
  }
  try {
    await gitCleanAsync(['update-ref', '-d', branchRef, expectedSha], projectDir);
    return true;
  } catch (err) {
    log.warn('merge: compare-and-delete branch refused (non-fatal)', {
      branchName,
      code: err?.code ?? 'ref_mismatch',
    });
    return false;
  }
}

// ─── Durable wait, proof & authorization helpers (D03-06/A08/A10-13) ─────────

function sanitizeDispatchReason(reason, fallback = 'merge_failed') {
  return typeof reason === 'string' && MERGE_DISPATCH_REASONS.includes(reason) ? reason : fallback;
}

function classifyMergeDispatchState(reason) {
  if (STALE_DISPATCH_REASONS.has(reason)) return 'stale';
  if (BLOCKED_DISPATCH_REASONS.has(reason)) return 'blocked';
  return 'waiting';
}

export async function computeMergeTreeShaAsync(projectDir, { targetSha, sourceSha } = {}) {
  if (!projectDir || typeof targetSha !== 'string' || !FULL_SHA_RE.test(targetSha)
    || typeof sourceSha !== 'string' || !FULL_SHA_RE.test(sourceSha)) {
    return { ok: false, reason: 'merge_failed', mergeTreeSha: null };
  }
  try {
    const out = await gitCleanAsync(['merge-tree', '--write-tree', targetSha, sourceSha], projectDir);
    const mergeTreeSha = (out.split('\n')[0] || '').trim();
    if (!FULL_SHA_RE.test(mergeTreeSha)) {
      return { ok: false, reason: 'merge_failed', mergeTreeSha: null };
    }
    return { ok: true, mergeTreeSha };
  } catch (err) {
    const firstLine = typeof err?.stdout === 'string' ? (err.stdout.split('\n')[0] || '').trim() : '';
    if (err?.code === 1 && FULL_SHA_RE.test(firstLine)) {
      return { ok: false, reason: 'conflict', mergeTreeSha: null };
    }
    return { ok: false, reason: 'merge_failed', mergeTreeSha: null };
  }
}

export function latestApprovedSourceSha(pr) {
  const approvals = (pr?.reviews || []).filter(
    r => r && r.status === 'approved' && !r.stale && r.reviewer !== AUTO_APPROVAL_PRINCIPAL && r.approvedSourceSha,
  );
  return approvals.at(-1)?.approvedSourceSha || null;
}

function makeIdempotencyKey(projectId, prId, approvedSourceSha, targetBranch) {
  return `md_${sha256Hex({ v: 1, projectId, prId, approvedSourceSha, targetBranch: targetBranch ?? null }).slice(0, 32)}`;
}

/**
 * Does this PR need a verification proof before any route may merge it
 * (D06/A10/A13)? True when its record requires one (`requiresProof`), a Loop
 * adopted it (`loopManaged`, the predicate merge policy uses), or it names an
 * evidence packet directory. For such a PR an absent proof is a failure on
 * every merge route, never a pass.
 */
export function isProofRequired(pr) {
  return Boolean(pr?.requiresProof) || pr?.loopManaged === true || Boolean(pr?.evidencePacketDir);
}

/**
 * Check the proof of `approvedSourceSha`. Returns
 *   { ok: true, proofDigest }
 *   { ok: false, reason: 'proof_missing' | 'proof_invalid' | 'proof_stale', proofDigest }
 * A PR that requires proof fails closed when the proof is absent, and so does
 * a revision whose durable wait already bound a proof digest.
 */
export function checkProofIntegrity(pr, approvedSourceSha, existingDispatch = null) {
  const vp = pr?.verificationProof;
  if (!vp) {
    // If durable wait state previously bound a proofDigest for this revision,
    // omitting the proof must fail closed instead of silently dropping it.
    const boundToRevision = existingDispatch?.approvedSourceSha === approvedSourceSha && Boolean(existingDispatch?.proofDigest);
    if (isProofRequired(pr) || boundToRevision) {
      return { ok: false, reason: 'proof_missing', proofDigest: null };
    }
    return { ok: true, proofDigest: null };
  }
  if (typeof vp !== 'object' || Array.isArray(vp)) {
    return { ok: false, reason: 'proof_invalid', proofDigest: null };
  }
  const proofDigest = computeProofDigest(pr);
  if (vp.stale === true) {
    return { ok: false, reason: 'proof_stale', proofDigest };
  }
  if (vp.overallPass !== true) {
    return { ok: false, reason: 'proof_invalid', proofDigest };
  }
  if (vp.approvedSourceSha && vp.approvedSourceSha !== approvedSourceSha) {
    return { ok: false, reason: 'proof_stale', proofDigest };
  }
  if (vp.headSha && !vp.approvedSourceSha && vp.headSha !== approvedSourceSha) {
    return { ok: false, reason: 'proof_stale', proofDigest };
  }
  if (existingDispatch?.approvedSourceSha === approvedSourceSha && existingDispatch?.proofDigest && existingDispatch.proofDigest !== proofDigest) {
    return { ok: false, reason: 'proof_invalid', proofDigest };
  }
  return { ok: true, proofDigest };
}

export function validateGrantRecord(grant, {
  projectId,
  pr,
  action = 'merge',
  approvedSourceSha,
  targetBranch,
  targetSha,
  mergeTreeSha,
  policyDigest,
  proofDigest,
  expectedGrantId = null,
  nowMs = Date.now(),
}) {
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) {
    return { ok: false, reason: 'missing_grant', grant: null, grantId: null };
  }
  // An approval alone can never become or satisfy an authorization grant.
  if (grant.fromApproval === true || grant.source === 'approval' || grant.kind === 'approval') {
    return { ok: false, reason: 'grant_invalid', grant: null, grantId: null };
  }
  if (grant.revoked === true || Boolean(grant.revokedAt) || grant.status === 'revoked') {
    return { ok: false, reason: 'grant_revoked', grant: null, grantId: null };
  }
  if (grant.status === 'expired') {
    return { ok: false, reason: 'grant_expired', grant: null, grantId: null };
  }
  if (grant.status !== undefined && grant.status !== null && !ACTIVE_GRANT_STATUSES.has(grant.status)) {
    return { ok: false, reason: 'grant_invalid', grant: null, grantId: null };
  }
  const expiresMs = typeof grant.expiresAt === 'string' || typeof grant.expiresAt === 'number'
    ? new Date(grant.expiresAt).getTime()
    : NaN;
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    return { ok: false, reason: 'grant_expired', grant: null, grantId: null };
  }

  const grantId = grant.id ?? grant.grantId ?? null;
  if (typeof grantId !== 'string' || !DISPATCH_TOKEN_RE.test(grantId)) {
    return { ok: false, reason: 'grant_invalid', grant: null, grantId: null };
  }
  if (expectedGrantId && grantId !== expectedGrantId) {
    return { ok: false, reason: 'grant_binding_mismatch', grant: null, grantId: null };
  }

  const principal = grant.issuedBy ?? grant.principal ?? grant.by ?? null;
  if (typeof principal !== 'string' || !principal.trim() || principal === AUTO_APPROVAL_PRINCIPAL || principal === pr?.author) {
    return { ok: false, reason: 'grant_invalid', grant: null, grantId: null };
  }
  const role = grant.issuerRole ?? grant.authority ?? grant.role ?? null;
  if (role !== null && (typeof role !== 'string' || !AUTHORIZED_GRANT_ROLES.has(role.trim().toLowerCase()))) {
    return { ok: false, reason: 'grant_invalid', grant: null, grantId: null };
  }

  if (grant.action !== action) {
    return { ok: false, reason: 'grant_binding_mismatch', grant: null, grantId: null };
  }
  if (grant.projectId !== undefined && grant.projectId !== projectId) {
    return { ok: false, reason: 'grant_binding_mismatch', grant: null, grantId: null };
  }
  if ((grant.prId ?? grant.subject) !== pr?.id) {
    return { ok: false, reason: 'grant_binding_mismatch', grant: null, grantId: null };
  }
  if (grant.approvedSourceSha !== approvedSourceSha) {
    return { ok: false, reason: 'grant_binding_mismatch', grant: null, grantId: null };
  }
  if (grant.targetBranch !== targetBranch) {
    return { ok: false, reason: 'grant_binding_mismatch', grant: null, grantId: null };
  }
  if (grant.targetSha !== targetSha) {
    return { ok: false, reason: 'grant_binding_mismatch', grant: null, grantId: null };
  }
  if (mergeTreeSha !== null && mergeTreeSha !== undefined && grant.mergeTreeSha !== mergeTreeSha) {
    return { ok: false, reason: 'grant_binding_mismatch', grant: null, grantId: null };
  }
  if (grant.policyDigest !== policyDigest) {
    return { ok: false, reason: 'grant_binding_mismatch', grant: null, grantId: null };
  }
  const grantProof = grant.proofDigest ?? null;
  const liveProof = proofDigest ?? null;
  if (grantProof !== liveProof) {
    return {
      ok: false,
      reason: grantProof && !liveProof ? 'proof_missing' : 'grant_binding_mismatch',
      grant: null,
      grantId: null,
    };
  }
  return { ok: true, grant, grantId };
}

export async function verifyAuthorizationWithService(authorizationService, ctx) {
  if (!authorizationService || typeof authorizationService !== 'object') {
    return { ok: false, reason: 'authorization_unavailable', grant: null, grantId: null };
  }
  const verifyFn = typeof authorizationService.verifyMergeAuthorization === 'function'
    ? authorizationService.verifyMergeAuthorization.bind(authorizationService)
    : (typeof authorizationService.verifyGrant === 'function'
      ? authorizationService.verifyGrant.bind(authorizationService)
      : (typeof authorizationService.checkGrant === 'function'
        ? authorizationService.checkGrant.bind(authorizationService)
        : null));
  if (!verifyFn) {
    return { ok: false, reason: 'authorization_unavailable', grant: null, grantId: null };
  }
  const query = {
    projectId: ctx.projectId,
    prId: ctx.pr.id,
    action: 'merge',
    approvedSourceSha: ctx.approvedSourceSha,
    targetBranch: ctx.targetBranch,
    targetSha: ctx.targetSha,
    mergeTreeSha: ctx.mergeTreeSha,
    policyDigest: ctx.policyDigest,
    proofDigest: ctx.proofDigest,
    grantId: ctx.expectedGrantId || null,
  };
  let response;
  try {
    response = await verifyFn(query);
  } catch (err) {
    log.warn('authorizationService verification failed (failing closed)', {
      prId: ctx.pr?.id, code: err?.code || 'authorization_error',
    });
    return { ok: false, reason: 'authorization_unavailable', grant: null, grantId: null };
  }
  if (!response || typeof response !== 'object') {
    return { ok: false, reason: 'missing_grant', grant: null, grantId: null };
  }
  if (response.ok === false) {
    const reason = sanitizeDispatchReason(response.reason, 'grant_invalid');
    return { ok: false, reason, grant: null, grantId: null };
  }
  const grant = response.grant ?? ((response.id || response.grantId) ? response : null);
  return validateGrantRecord(grant, ctx);
}

// ─── Dispatcher factory ───────────────────────────────────────────────────────

export function createPrMergeDispatcher(deps) {
  const {
    prStore, events, stateManager, addMessage, PROJECT_DIR,
    authorizationService = null,
    bootId = randomUUID(),
  } = deps;
  const resolveRisk = createPrRiskResolver({ stateManager });
  const inFlight = new Map();
  const unsubscribers = [];

  /** Risk of the approved SHA against the target as it is now. Any failure is Tier 2. */
  function currentRisk(pr, approvedSourceSha) {
    try {
      return resolveRisk({ ...pr, headSha: approvedSourceSha });
    } catch {
      return { tier: 2, reasons: ['risk_computation_failed'] };
    }
  }

  /** Merge policy including the live risk tier and snapshot. Stored pr.risk is never trusted. */
  function decideMergeWithRisk(pr, repoConfig, projectDir) {
    const baseDecision = evaluateMergePolicy({ ...pr, risk: null }, repoConfig, projectDir);
    const project = stateManager?.getProject?.(pr.projectId);
    const selfModifying = !repoConfig || repoConfig.selfModifying === true || project?.selfModifying === true;
    if (baseDecision.action !== 'merge') {
      // Never let requiresOperatorApproval mask a stricter repo-level gate
      // (policy_operator, policy_external, policy_never, auto_merge_blocked,
      // needs_more_approvals, etc.) when an authorizationService grant exists.
      if (baseDecision.reason === 'requires_operator_approval') {
        const repoGate = evaluateRepoMergePolicy({ ...pr, requiresOperatorApproval: false }, repoConfig, projectDir);
        if (NEVER_WEAKENABLE_REASONS.has(repoGate.reason)) {
          return { decision: repoGate, risk: null, selfModifying };
        }
      }
      return { decision: baseDecision, risk: null, selfModifying };
    }
    const risk = currentRisk(pr, baseDecision.approvedSourceSha);
    log.info('merge risk', { prId: pr.id, tier: risk.tier, reasons: risk.reasons });
    const decision = evaluateMergePolicy({ ...pr, risk }, repoConfig, projectDir);
    return { decision, risk, selfModifying };
  }

  function decideMerge(pr, repoConfig, projectDir) {
    return decideMergeWithRisk(pr, repoConfig, projectDir).decision;
  }

  function persistMergeDispatch(pr, {
    approvedSourceSha = null,
    targetSha = null,
    mergeTreeSha = null,
    policyDigest = null,
    proofDigest = null,
    grantId = null,
    state,
    reason = null,
    nextWakeAt = null,
    claim = null,
  } = {}) {
    if (typeof prStore?.setMergeDispatch !== 'function') return null;
    if (!pr || pr.status !== 'approved') return null;
    const sha = approvedSourceSha || latestApprovedSourceSha(pr) || (DISPATCH_SHA_RE.test(pr.headSha || '') ? pr.headSha : null);
    if (!sha || !DISPATCH_SHA_RE.test(sha)) return null;
    const existing = (typeof prStore.getMergeDispatch === 'function'
      ? prStore.getMergeDispatch(pr.projectId, pr.id)
      : pr.mergeDispatch) || null;
    const sameRevision = existing?.approvedSourceSha === sha;
    const safeReason = state === 'claimed' ? null : sanitizeDispatchReason(reason, 'merge_failed');
    const prevCount = sameRevision ? (existing.waitCount || 0) : 0;
    const waitCount = state === 'waiting' ? prevCount + 1 : prevCount;
    const safeTargetSha = typeof targetSha === 'string' && DISPATCH_SHA_RE.test(targetSha) ? targetSha : null;
    const safeMergeTreeSha = typeof mergeTreeSha === 'string' && DISPATCH_SHA_RE.test(mergeTreeSha) ? mergeTreeSha : null;
    const safePolicyDigest = typeof policyDigest === 'string' && DISPATCH_TOKEN_RE.test(policyDigest) ? policyDigest : null;
    // The proof digest bound for a revision is write-once (D06/A10): a later
    // write for the same approvedSourceSha never replaces or drops it, so a
    // failed proof check, a hold, or a drift outcome cannot launder an omitted
    // or tampered proof into the value checkProofIntegrity compares against.
    // A new revision starts unbound.
    const safeProofDigest = (sameRevision && existing.proofDigest)
      || (typeof proofDigest === 'string' && DISPATCH_TOKEN_RE.test(proofDigest) ? proofDigest : null);
    const safeGrantId = typeof grantId === 'string' && DISPATCH_TOKEN_RE.test(grantId) ? grantId : null;
    const safeNextWakeAt = state === 'waiting'
      ? (nextWakeAt || new Date(Date.now() + DEFAULT_MERGE_WAIT_RETRY_MS).toISOString())
      : null;
    const idempotencyKey = makeIdempotencyKey(pr.projectId, pr.id, sha, pr.targetBranch);
    try {
      return prStore.setMergeDispatch(pr.projectId, pr.id, {
        approvedSourceSha: sha,
        targetBranch: pr.targetBranch,
        targetSha: safeTargetSha,
        mergeTreeSha: safeMergeTreeSha,
        policyDigest: safePolicyDigest,
        proofDigest: safeProofDigest,
        grantId: safeGrantId,
        idempotencyKey,
        state,
        reason: safeReason,
        nextWakeAt: safeNextWakeAt,
        waitCount,
        claim: state === 'claimed' ? claim : null,
      });
    } catch (err) {
      log.warn('merge: failed to persist mergeDispatch', {
        prId: pr.id, state, reason: safeReason, code: err?.code || 'store_error',
      });
      return null;
    }
  }

  /**
   * Core dispatch. Called from event subscribers and resumeWaiting.
   * Deduplicates concurrent in-flight runs per project/PR and enforces
   * durable claim tracking + authority rechecks under the repo lock.
   */
  async function dispatchMerge(pr, opts = {}) {
    if (!pr || !pr.projectId || !pr.id) {
      log.warn('dispatchMerge: invalid pr payload', { pr });
      return { ok: false, reason: 'invalid_pr' };
    }
    const projectId = pr.projectId;
    const key = `${projectId}:${pr.id}`;
    if (inFlight.has(key)) {
      return { ok: false, reason: 'lock_busy', deduplicated: true };
    }
    const run = dispatchMergeInner(pr, opts);
    inFlight.set(key, run);
    try {
      return await run;
    } finally {
      if (inFlight.get(key) === run) inFlight.delete(key);
    }
  }

  async function dispatchMergeInner(pr, opts = {}) {
    const projectId = pr.projectId;
    const initialPr = prStore?.getPR?.(projectId, pr.id) || pr;
    if (initialPr.status !== 'approved') {
      return {
        ok: false,
        reason: 'not_approved',
        ...(initialPr.status === 'merged' ? { deduplicated: true } : {}),
      };
    }
    if (initialPr.mergeDispatch?.state === 'claimed' && initialPr.mergeDispatch.claim?.bootId === bootId) {
      return { ok: false, reason: 'lock_busy', deduplicated: true };
    }

    const repoConfig = stateManager?.getProjectRepoConfig?.(projectId) || {};
    // Look up projectDir for resolveAutoMergeBlock's path-containment check.
    // Null-safe — evaluateMergePolicy falls back to stored-state-only when
    // projectDir is missing.
    const projectDir = stateManager?.getProject?.(projectId)?.projectDir || null;

    const evaluated = decideMergeWithRisk(initialPr, repoConfig, projectDir);
    const decision = evaluated.decision;
    log.info('merge decision', { prId: initialPr.id, projectId, decision, trigger: opts.trigger || null });

    if (decision.action !== 'merge') {
      // Never weaken operator/external/never/block/quorum/stale/broken gates.
      if (NEVER_WEAKENABLE_REASONS.has(decision.reason) || !authorizationService) {
        return holdMerge(initialPr, decision, {
          repoConfig,
          risk: evaluated.risk,
          selfModifying: evaluated.selfModifying,
        });
      }
      // requires_operator_approval with an authorizationService present:
      // proceed under lock to check whether a strictly bound grant exists.
    }

    // Serialize all merges on this repo via the shared integration mutex.
    return withRepoIntegrationLock(projectDir || PROJECT_DIR, () => {
      const current = prStore?.getPR?.(projectId, pr.id) || initialPr;
      if (current.status !== 'approved') {
        return {
          ok: false,
          reason: 'not_approved',
          ...(current.status === 'merged' ? { deduplicated: true } : {}),
        };
      }
      if (current.mergeDispatch?.state === 'claimed' && current.mergeDispatch.claim?.bootId === bootId) {
        return { ok: false, reason: 'lock_busy', deduplicated: true };
      }
      const liveRepoConfig = stateManager?.getProjectRepoConfig?.(projectId) || repoConfig;
      const liveProjectDir = stateManager?.getProject?.(projectId)?.projectDir || projectDir;
      const locked = decideMergeWithRisk(current, liveRepoConfig, liveProjectDir);
      if (locked.decision.action !== 'merge') {
        if (NEVER_WEAKENABLE_REASONS.has(locked.decision.reason) || !authorizationService) {
          return holdMerge(current, locked.decision, {
            repoConfig: liveRepoConfig,
            risk: locked.risk,
            selfModifying: locked.selfModifying,
          });
        }
      }
      return doMerge(current, liveRepoConfig, locked, opts);
    });
  }

  function holdMerge(pr, decision, context = {}) {
    const reasonCode = decision.detail === 'review_authorization_required'
      ? 'review_authorization_required'
      : sanitizeDispatchReason(decision.reason, 'merge_failed');
    const state = classifyMergeDispatchState(reasonCode);
    const approvedSourceSha = decision.approvedSourceSha || latestApprovedSourceSha(pr);
    const policyDigest = context.repoConfig
      ? computePolicyDigest({
        repoConfig: context.repoConfig,
        risk: context.risk ?? null,
        selfModifying: context.selfModifying === true,
      })
      : null;
    // The first wait binds the current proof digest; an already-bound digest for
    // this revision is kept by persistMergeDispatch.
    const proofDigest = computeProofDigest(pr);

    // Persist durable wait/stale/blocked state while leaving valid reviews untouched.
    persistMergeDispatch(pr, {
      approvedSourceSha,
      targetSha: context.targetSha ?? context.risk?.targetSha ?? null,
      policyDigest,
      proofDigest,
      grantId: null,
      state,
      reason: reasonCode,
    });

    // Post a friendly chat notice for the more-visible decisions.
    // (R2 Change 1: synapse_self_merge_blocked is gone, replaced by
    // auto_merge_blocked which is the per-project flag's reason.)
    const visibleReasons = [
      'auto_merge_blocked', 'requires_operator_approval',
      'needs_more_approvals', 'policy_external', 'missing_grant',
    ];
    if (visibleReasons.includes(decision.reason)) {
      try {
        let msg;
        switch (decision.reason) {
          case 'auto_merge_blocked':
            msg = `PR ${pr.id} approved — auto-merge is blocked on this project (blockAutoMerge=true). Operator merge required via API.`;
            break;
          case 'requires_operator_approval':
            msg = decision.detail === 'review_authorization_required'
              ? `PR ${pr.id} approved — code review passed; waiting for operator authorization to merge.`
              : `PR ${pr.id} approved — operator merge required.`;
            break;
          case 'missing_grant':
            msg = `PR ${pr.id} approved — valid review retained; waiting for an authorized merge grant.`;
            break;
          case 'policy_external':
            msg = `PR ${pr.id} approved — external approval required (autoMergePolicy=external). External system can merge via API.`;
            break;
          case 'needs_more_approvals':
            msg = `PR ${pr.id} approved by ${decision.have} of ${decision.need} required reviewers.`;
            break;
          default:
            msg = `PR ${pr.id}: ${decision.reason}`;
        }
        addMessage(pr.projectId, '#general', 'System', msg, 'system', {});
      } catch (messageErr) {
        log.debug('merge decision notification failed', { prId: pr.id, error: messageErr.message });
      }
    }
    return { ok: false, reason: decision.reason };
  }

  async function doMerge(pr, repoConfig, lockedState, opts = {}) {
    const projectId = pr.projectId;
    const projectDir = stateManager?.getProject?.(projectId)?.projectDir || PROJECT_DIR;
    const liveRepoConfig = stateManager?.getProjectRepoConfig?.(projectId) || repoConfig || {};
    const existingDispatch = (typeof prStore?.getMergeDispatch === 'function'
      ? prStore.getMergeDispatch(projectId, pr.id)
      : pr.mergeDispatch) || null;
    const decision = lockedState.decision;
    const approvedSourceSha = decision.approvedSourceSha || latestApprovedSourceSha(pr);
    if (!approvedSourceSha || !FULL_SHA_RE.test(approvedSourceSha)) {
      if (!approvedSourceSha) {
        return holdMerge(pr, { action: 'wait', reason: 'no_approved_source_sha' }, { repoConfig: liveRepoConfig, selfModifying: lockedState.selfModifying });
      }
      persistMergeDispatch(pr, {
        approvedSourceSha,
        state: 'stale',
        reason: 'source_sha_missing',
      });
      return { ok: false, reason: 'source_sha_missing' };
    }

    // Verify source branch ref still points to the approved SHA before computing the merge.
    const sourceRef = validateBranchRef(pr.sourceBranch);
    const currentSourceSha = sourceRef ? await lookupExactBranchShaAsync(projectDir, sourceRef) : null;
    if (!currentSourceSha) {
      log.warn('merge: cannot read source SHA', { prId: pr.id, sourceBranch: pr.sourceBranch });
      persistMergeDispatch(pr, { approvedSourceSha, state: 'stale', reason: 'source_sha_missing' });
      return { ok: false, reason: 'source_sha_missing' };
    }
    if (currentSourceSha !== approvedSourceSha) {
      log.warn('merge: source SHA drifted since approval', {
        prId: pr.id, currentSourceSha, approvedSourceSha,
      });
      persistMergeDispatch(pr, { approvedSourceSha, state: 'stale', reason: 'stale_approval' });
      try {
        addMessage(projectId, '#general', 'System',
          `PR ${pr.id} merge aborted: source branch advanced past approval. Re-review needed.`,
          'system', {});
      } catch (messageErr) {
        log.debug('stale approval notification failed', { prId: pr.id, error: messageErr.message });
      }
      return { ok: false, reason: 'stale_approval' };
    }

    // Pin the exact target base ref SHA before classifying live risk and merging.
    const targetRef = validateBranchRef(pr.targetBranch);
    const expectedTargetSha = targetRef ? await lookupExactBranchShaAsync(projectDir, targetRef) : null;
    if (!expectedTargetSha) {
      log.warn('merge: cannot read target SHA', { prId: pr.id, targetBranch: pr.targetBranch });
      persistMergeDispatch(pr, { approvedSourceSha, state: 'blocked', reason: 'merge_failed' });
      return { ok: false, reason: 'merge_failed' };
    }

    // Recompute live risk (never trusting stored pr.risk) and re-evaluate policy under lock.
    const riskState = lockedState.risk ? lockedState : decideMergeWithRisk(pr, liveRepoConfig, projectDir);
    const liveRisk = riskState.risk || currentRisk(pr, approvedSourceSha);
    if (NEVER_WEAKENABLE_REASONS.has(riskState.decision.reason) || (riskState.decision.action !== 'merge' && !authorizationService)) {
      log.info('merge decision changed under lock', { prId: pr.id, projectId, decision: riskState.decision });
      return holdMerge(pr, riskState.decision, {
        repoConfig: liveRepoConfig,
        risk: liveRisk,
        selfModifying: riskState.selfModifying,
        targetSha: expectedTargetSha,
      });
    }
    if (liveRisk?.targetSha && liveRisk.targetSha !== expectedTargetSha) {
      log.warn('merge: target SHA moved during risk evaluation', { prId: pr.id, targetBranch: pr.targetBranch });
      persistMergeDispatch(pr, {
        approvedSourceSha,
        targetSha: expectedTargetSha,
        state: 'stale',
        reason: 'target_moved',
      });
      return { ok: false, reason: 'target_moved' };
    }

    const proofCheck = checkProofIntegrity(pr, approvedSourceSha, existingDispatch);
    if (!proofCheck.ok) {
      // A failed check has no digest worth binding; the digest already bound
      // for this revision is retained by persistMergeDispatch.
      persistMergeDispatch(pr, {
        approvedSourceSha,
        targetSha: expectedTargetSha,
        policyDigest: computePolicyDigest({ repoConfig: liveRepoConfig, risk: liveRisk, selfModifying: riskState.selfModifying }),
        state: classifyMergeDispatchState(proofCheck.reason),
        reason: proofCheck.reason,
      });
      return { ok: false, reason: proofCheck.reason };
    }

    const policyDigest = computePolicyDigest({
      repoConfig: liveRepoConfig,
      risk: liveRisk,
      selfModifying: riskState.selfModifying,
    });
    const proofDigest = proofCheck.proofDigest;
    const requiresGrant = riskState.decision.action !== 'merge'
      || Boolean(opts.grantId)
      || Boolean(existingDispatch?.grantId)
      || hasAuthorizationRequirement(pr)
      || GRANT_DISPATCH_REASONS.has(existingDispatch?.reason);
    const expectedGrantId = opts.grantId || existingDispatch?.grantId || null;

    if (requiresGrant && !authorizationService) {
      persistMergeDispatch(pr, {
        approvedSourceSha,
        targetSha: expectedTargetSha,
        policyDigest,
        proofDigest,
        grantId: null,
        state: 'waiting',
        reason: 'authorization_unavailable',
      });
      return { ok: false, reason: 'authorization_unavailable' };
    }

    const claimToken = randomUUID();
    const claim = { token: claimToken, bootId, startedAt: new Date().toISOString() };

    // Recheck source, target, policy, live risk, proof, and authorizationService
    // authority immediately before the atomic target-tip CAS update.
    let mergeBinding = null;
    let authorizedGrant = null;
    let authorizedGrantId = null;
    let abortReason = null;
    let finalPolicyDigest = policyDigest;
    let finalProofDigest = proofDigest;
    const result = await performImmutableMergeAsync(projectDir, {
      approvedSourceSha,
      targetBranch: pr.targetBranch,
      expectedTargetSha,
      prTitle: pr.title,
      beforeRefUpdate: async ({ mergeTreeSha }) => {
        const latestPr = prStore?.getPR?.(projectId, pr.id) || pr;
        if (latestPr.status !== 'approved') {
          abortReason = 'not_approved';
          return { ok: false, reason: 'merge_failed' };
        }

        const latestRepoConfig = stateManager?.getProjectRepoConfig?.(projectId) || liveRepoConfig;
        const latestEval = decideMergeWithRisk(latestPr, latestRepoConfig, projectDir);
        const latestRisk = latestEval.risk || currentRisk(latestPr, approvedSourceSha);
        if (NEVER_WEAKENABLE_REASONS.has(latestEval.decision.reason) || (latestEval.decision.action !== 'merge' && !authorizationService)) {
          abortReason = sanitizeDispatchReason(latestEval.decision.reason, 'merge_failed');
          return { ok: false, reason: 'merge_failed' };
        }
        if (latestRisk?.targetSha && latestRisk.targetSha !== expectedTargetSha) {
          abortReason = 'target_moved';
          return { ok: false, reason: 'target_moved' };
        }

        // Verify source and target refs immediately before authority check and CAS commit.
        const latestSourceSha = await lookupExactBranchShaAsync(projectDir, sourceRef);
        if (!latestSourceSha) {
          abortReason = 'source_sha_missing';
          return { ok: false, reason: 'source_sha_missing' };
        }
        if (latestSourceSha !== approvedSourceSha) {
          abortReason = 'stale_approval';
          return { ok: false, reason: 'merge_failed' };
        }
        const latestTargetSha = await lookupExactBranchShaAsync(projectDir, targetRef);
        if (!latestTargetSha) {
          abortReason = 'merge_failed';
          return { ok: false, reason: 'merge_failed' };
        }
        if (latestTargetSha !== expectedTargetSha) {
          abortReason = 'target_moved';
          return { ok: false, reason: 'target_moved' };
        }

        const latestProof = checkProofIntegrity(latestPr, approvedSourceSha, existingDispatch);
        if (!latestProof.ok) {
          abortReason = latestProof.reason;
          return { ok: false, reason: 'merge_failed' };
        }
        finalProofDigest = latestProof.proofDigest;

        const latestPolicyDigest = computePolicyDigest({
          repoConfig: latestRepoConfig,
          risk: latestRisk,
          selfModifying: latestEval.selfModifying,
        });
        if (latestPolicyDigest !== policyDigest) {
          abortReason = 'policy_changed';
          return { ok: false, reason: 'merge_failed' };
        }
        finalPolicyDigest = latestPolicyDigest;

        const latestRequiresGrant = requiresGrant
          || latestEval.decision.action !== 'merge'
          || hasAuthorizationRequirement(latestPr)
          || Boolean(latestPr.mergeDispatch?.grantId)
          || GRANT_DISPATCH_REASONS.has(latestPr.mergeDispatch?.reason);
        if (latestRequiresGrant) {
          if (!authorizationService) {
            abortReason = 'authorization_unavailable';
            return { ok: false, reason: 'merge_failed' };
          }
          const authCheck = await verifyAuthorizationWithService(authorizationService, {
            projectId,
            pr: latestPr,
            action: 'merge',
            approvedSourceSha,
            targetBranch: latestPr.targetBranch,
            targetSha: expectedTargetSha,
            mergeTreeSha,
            policyDigest: finalPolicyDigest,
            proofDigest: finalProofDigest,
            expectedGrantId: opts.grantId || latestPr.mergeDispatch?.grantId || null,
          });
          if (!authCheck.ok) {
            abortReason = authCheck.reason;
            return { ok: false, reason: 'merge_failed' };
          }
          authorizedGrant = authCheck.grant;
          authorizedGrantId = authCheck.grantId;
        }

        mergeBinding = computeMergeBinding({
          approvedSourceSha,
          targetBranch: latestPr.targetBranch,
          targetSha: expectedTargetSha,
          mergeTreeSha,
          policyDigest: finalPolicyDigest,
          proofDigest: finalProofDigest,
          grant: authorizedGrant,
        });

        // Durable claim written with exact verified binding tuple right before CAS commit.
        // Fail closed when durable claim persistence is supported but fails, so we never
        // advance the target ref without a durable claim record.
        const persistedClaim = persistMergeDispatch(latestPr, {
          approvedSourceSha,
          targetSha: expectedTargetSha,
          mergeTreeSha,
          policyDigest: finalPolicyDigest,
          proofDigest: finalProofDigest,
          grantId: authorizedGrantId,
          state: 'claimed',
          reason: null,
          claim,
        });
        if (typeof prStore?.setMergeDispatch === 'function' && !persistedClaim) {
          abortReason = 'merge_failed';
          return { ok: false, reason: 'merge_failed' };
        }
        return { ok: true };
      },
    });
    if (!result.ok) {
      const reason = sanitizeDispatchReason(abortReason || result.reason, 'merge_failed');
      const state = classifyMergeDispatchState(reason);
      log.warn('merge: performImmutableMergeAsync failed', { prId: pr.id, reason, state });
      const latestPr = prStore?.getPR?.(projectId, pr.id) || pr;
      persistMergeDispatch(latestPr, {
        approvedSourceSha,
        targetSha: expectedTargetSha,
        policyDigest: finalPolicyDigest,
        proofDigest: finalProofDigest,
        grantId: null,
        state,
        reason,
      });
      try {
        const msg = reason === 'stale_approval'
          ? `PR ${pr.id} merge aborted: source branch advanced past approval. Re-review needed.`
          : reason === 'missing_grant'
            ? `PR ${pr.id} approved — valid review retained; waiting for an authorized merge grant.`
            : `PR ${pr.id} auto-merge failed (${reason}). PR remains approved; operator intervention required.`;
        addMessage(projectId, '#general', 'System', msg, 'system', {});
      } catch (messageErr) {
        log.debug('merge failure notification failed', { prId: pr.id, error: messageErr.message });
      }
      return { ok: false, reason };
    }

    // Record the merge with immutable binding fields. markMerged atomically clears mergeDispatch.
    try {
      prStore.markMerged(projectId, pr.id, {
        mergeCommit: result.mergeCommit,
        currentSourceSha: approvedSourceSha,
        expectedTargetSha,
        mergeTreeSha: result.mergeTreeSha,
        policyDigest: finalPolicyDigest,
        proofDigest: finalProofDigest,
        mergeBinding,
        ...(authorizedGrantId ? { grantId: authorizedGrantId } : {}),
      });
    } catch (err) {
      log.error('merge: markMerged failed (merge happened but record did not)', {
        prId: pr.id, mergeCommit: result.mergeCommit, error: err.message,
      });
      persistMergeDispatch(pr, {
        approvedSourceSha,
        targetSha: expectedTargetSha,
        mergeTreeSha: result.mergeTreeSha,
        policyDigest: finalPolicyDigest,
        proofDigest: finalProofDigest,
        grantId: authorizedGrantId,
        state: 'blocked',
        reason: 'mark_merged_failed',
      });
      return { ok: false, reason: 'markMerged_failed', error: err.message, mergeCommit: result.mergeCommit };
    }

    // Optionally compare-and-delete source branch ONLY if it still points to approvedSourceSha.
    let branchDeleted = false;
    if (liveRepoConfig.deleteBranchOnMerge) {
      branchDeleted = await deleteBranchIfAtShaAsync(projectDir, pr.sourceBranch, approvedSourceSha);
    }

    log.info('PR auto-merged', {
      prId: pr.id, projectId,
      sourceBranch: pr.sourceBranch, targetBranch: pr.targetBranch,
      mergeCommit: result.mergeCommit, mergeTreeSha: result.mergeTreeSha, branchDeleted,
    });
    try {
      addMessage(projectId, '#general', 'System',
        `PR ${pr.id} auto-merged: ${pr.sourceBranch} → ${pr.targetBranch} (${result.mergeCommit.slice(0, 8)})` +
        (branchDeleted ? ' — source branch deleted' : ''),
        'system', {});
    } catch (messageErr) {
      log.debug('merge success notification failed', { prId: pr.id, error: messageErr.message });
    }

    return {
      ok: true,
      mergeCommit: result.mergeCommit,
      mergeTreeSha: result.mergeTreeSha,
      targetSha: expectedTargetSha,
      policyDigest: finalPolicyDigest,
      proofDigest: finalProofDigest,
      mergeBinding,
      ...(authorizedGrantId ? { grantId: authorizedGrantId } : {}),
      branchDeleted,
    };
  }

  /**
   * Re-evaluate durable waiting (and stale-boot claimed) mergeDispatch records
   * across one project or all projects. Safe to call repeatedly and concurrently.
   */
  async function resumeWaiting({ projectId = null, trigger = 'manual' } = {}) {
    const summary = {
      trigger,
      checked: 0,
      attempted: 0,
      merged: 0,
      waiting: 0,
      blocked: 0,
      stale: 0,
      skipped: 0,
      results: [],
    };
    if (typeof prStore?.listMergeDispatches !== 'function') return summary;
    let items;
    try {
      items = prStore.listMergeDispatches(projectId, { states: ['waiting', 'claimed'] });
    } catch (err) {
      log.warn('resumeWaiting: failed to list merge dispatches', { projectId, trigger, code: err?.code || 'store_error' });
      return summary;
    }
    for (const item of items) {
      summary.checked += 1;
      const md = item.mergeDispatch;
      if (md?.state === 'claimed' && md.claim?.bootId === bootId) {
        summary.skipped += 1;
        continue;
      }
      summary.attempted += 1;
      const res = await dispatchMerge(item.pr, { trigger, recoveredFromBootId: md?.claim?.bootId || null });
      summary.results.push({ projectId: item.projectId, prId: item.prId, ...res });
      if (res.ok) {
        summary.merged += 1;
      } else if (res.deduplicated) {
        summary.skipped += 1;
      } else {
        const st = classifyMergeDispatchState(res.reason);
        if (st === 'stale') summary.stale += 1;
        else if (st === 'blocked') summary.blocked += 1;
        else summary.waiting += 1;
      }
    }
    return summary;
  }

  function subscribe(eventName, handler) {
    if (!events?.on) return;
    events.on(eventName, handler);
    unsubscribers.push(() => {
      if (typeof events.off === 'function') events.off(eventName, handler);
      else if (typeof events.removeListener === 'function') events.removeListener(eventName, handler);
    });
  }

  function handleScopedWake(eventName, payload) {
    const projectId = payload?.projectId || null;
    const prId = payload?.prId || payload?.id || null;
    if (projectId && prId) {
      const pr = prStore?.getPR?.(projectId, prId);
      if (pr) {
        dispatchMerge(pr, { trigger: eventName, grantId: payload?.grantId || null }).catch(err => {
          log.error('dispatchMerge async error', { eventName, prId, error: err.message });
        });
        return;
      }
    }
    resumeWaiting({ projectId, trigger: eventName }).catch(err => {
      log.error('resumeWaiting async error', { eventName, projectId, error: err.message });
    });
  }

  // Subscribe to approval, grant, authorization, and repo-config updates.
  if (events?.on) {
    subscribe('pr:approved', (pr) => {
      dispatchMerge(pr, { trigger: 'pr:approved' }).catch(err => {
        log.error('dispatchMerge async error', { prId: pr?.id, error: err.message });
      });
    });
    subscribe('pr:authorization-granted', (payload) => handleScopedWake('pr:authorization-granted', payload));
    subscribe('authorization:changed', (payload) => handleScopedWake('authorization:changed', payload));
    subscribe('project:repo-config-updated', (payload) => {
      resumeWaiting({ projectId: payload?.projectId || null, trigger: 'project:repo-config-updated' }).catch(err => {
        log.error('resumeWaiting async error', { eventName: 'project:repo-config-updated', error: err.message });
      });
    });
    log.info('PR merge dispatcher subscribed to pr:approved, pr:authorization-granted, authorization:changed, project:repo-config-updated');
  }

  return {
    dispatchMerge,
    resumeWaiting,
    bootId,
    unsubscribe: () => {
      while (unsubscribers.length > 0) {
        const fn = unsubscribers.pop();
        try { fn(); } catch { /* ignore */ }
      }
    },
  };
}
