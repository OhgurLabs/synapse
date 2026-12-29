/**
 * Task Lifecycle System — heartbeat, planning, execution, review.
 * Drives tasks through: queued → planning → executing → reviewing → done/failed.
 * Daemon tasks cycle: executing → reviewing → sleeping → executing.
 */

import { writeFileSync, renameSync, existsSync, readFileSync, statSync, lstatSync, readdirSync, unlinkSync } from 'fs';
import { execFile, execSync, execFileSync } from 'child_process';
import { join, basename, isAbsolute, relative, sep } from 'path';
import { homedir } from 'os';
import { recordAttributedSession, pruneAttributedSessions } from './session-pruner.js';
import { randomUUID, createHash } from 'crypto';
import { promisify } from 'util';
import { createLogger } from '../logger.js';
import { logHeartbeat } from './routine-log.js';
import { executeNativeDelegation } from './native-delegation.js';
import { getHarness } from '../harnesses/registry.js';
import { emitTelemetry } from '../telemetry.js';
import { startSpan, endSpan, addSpanEvent } from '../tracing.js';
import { isAgentEligibleNow, filterEligibleAgentEntries } from './agent-availability.js';
import { rankIndexOf, rankPickupDecision } from '../agent-priority.js';
import { parseStructuredJson } from './structured-json.js';
import { FAILED_DISPATCH_PREVIEW_MAX_CHARS } from './state-db.js';

const PRIORITY_ORDER = { critical: 0, high: 1, elevated: 2, normal: 3 };
import { setAgentThinking, setAgentIdle } from './health-aggregator.js';
import { extractDomainTags } from './domain-tags.js';
import { loadAllProjects, detectPatterns } from './pattern-detection.js';
import { generateScheduledReport } from './report-generator.js';
import { createAgentCookies } from './agent-cookies.js';
import { createProgressEvidence, createWorktreeActivityChecker, resolveRunBounds } from './activity-watchdog.js';
import { canDispatchReadOnlyConsult, dispatchRecordedConsult, classifyCbFailureReason, isModelNotFoundResponse, isRateLimitResponse, providerRouteAllowed, quotaBucketKey, quotaKeyForAgent, breakerKeyForAgent, breakerProviderForAgent, recordProviderTurn } from './agent-interaction.js';
import {
  AGENT_TIERS,
  extractConsultMarker,
  extractEscalateMarker,
  nextTier,
  selectConsultant,
  stripSynapseMarkers,
} from './consult-protocol.js';
import {
  applySignalFloor,
  captureInitialPlanSubtaskCount,
  clampTierToCeiling,
  createEscalationStore,
  evaluateGrowthSignals,
  evaluateP0,
  floorTier,
  meetsTierFloor,
  normalizeSubtaskEscalation,
  policyWithDefaults,
  resolvePolicy,
  subtaskTierForAgent,
  tierForAgent,
  tierRank,
} from './escalation-policy.js';
import { providerMetricsStore } from './provider-metrics-store.js';
import {
  classifyPermanentFailureReason,
  isTransientRetryableError,
  normalizeProviderAttempts,
  providerAttemptScore,
  providerYieldDecision,
} from './provider-attempts.js';
import {
  getAgentCostTier,
  CRASH_RESUME_CAP,
  RESTART_RESUME_CAP,
  RESTART_RESUME_WINDOW_CAP,
  RESTART_RESUME_WINDOW_MS,
  TERMINAL_TASK_STATUSES,
  OPERATOR_PROMOTION_HOLD_REASON,
  isReviewerSubtask,
} from '../tasks.js';
import { computeBackoffWithJitter } from '../utils/backoff.js';
import { rosterAllowsAgent, rosterAllowsAgentAnyRole, resolveRosterAgentIds, toRosterRoleKey } from '../roster.js';
import { backendKeyFor, concurrencyLimitsFor, isLocalInference } from '../provider-capabilities.js';
import { projectMayTakeSlot } from './slot-fairness.js';
import { orderProjectsForPickup } from './project-pickup-order.js';
import { checkoutBranch, isPathCommittedClean, isGitRepo, getCurrentBranch } from './git-branches.js';
import { isSafeBranchRef } from './git-remotes.js';
import {
  ExecutionContract,
  SharedPoolArbiter,
  resolveAgentPoolKey,
  reconcileOrphanedAttempts,
  classifyExitSignal,
  installSharedPoolBoundary,
} from './execution-contract.js';
import {
  createSubtaskWorktreeLocked,
  integrateSubtaskWorktree,
  preserveTimeoutWorktree,
  recordRetainedWorktree,
  discardSubtaskWorktreeLocked,
  pruneOrphanedWorktrees,
  describeWorktreeBranchDrift,
  buildAssignedWorktreeExecutionPrompt,
  prependAssignedWorktreeBranch,
  withRepoIntegrationLock,
  integratingAttemptIds,
  assertConfinedWorktreePath,
  listDirtyWorktreePaths,
  findProtectedVaultPaths,
  findUnsafeSalvagePaths,
} from './git-worktrees.js';
import {
  applySalvagedResume,
  buildResumedPromptSection,
  cleanupSubtaskSalvageRefs,
  pinSubtaskSalvageRef,
} from './worktree-resume.js';
import { SteeringStore } from './steering-store.js';
import {
  affectedTasks,
  excludeAndWriteSteeringFile,
  removeSteeringFile,
  executionAckMethod,
  inFlightSteeringTargets,
  loadSteeringContext,
  prependSteeringBlock,
  steeringRevFrom,
} from './steering-delivery.js';
import { isAgentPaused, serializeAgentsConfig, saveAgentsConfig } from './agents.js';
import { verifyPersonaIntegrity as _verifyPersonaIntegrity } from './permissions.js';
import { runRuntimeGuardrails } from './runtime-guardrails.js';
import { hasHadCrossProviderReview, getFirstReviewProvider, selectCrossProviderReviewer, createCrossProviderReviewSubtask } from './cross-provider-review.js';
import { runValidationPipeline } from './code-validation.js';
import { calculateTrustScore, formatApprovalRequest } from './trust-score.js';
import { reapEscapedDescendants } from '../containment.js';
import { stateDbExists } from './state-db.js';
import { resolveSettingsStateDir } from './settings-overrides-store.js';
import { scrubEnvAndSecrets } from './self-audit-harvester.js';
import {
  DEFAULT_SELF_HEAL_CONFIG,
  classifyBlastRadius,
  collectActiveSelfHealWorktreeTargets as _collectActiveSelfHealWorktreeTargets,
  openSelfHealEngineDb as _openSelfHealEngineDb,
  loadSelfHealConfig as _loadSelfHealConfig,
  recordRepairReviewOutcome as _recordRepairReviewOutcome,
  handleRepairTaskTerminal as _handleRepairTaskTerminal,
  reconcileSelfHealRemediations as _reconcileSelfHealRemediations,
} from './self-heal-engine.js';

const log = createLogger('lifecycle');

const WORKTREE_FAILURE_RETRY_CAP = CRASH_RESUME_CAP;
const WORKTREE_FAILURE_BASE_BACKOFF_MS = 2000;
const WORKTREE_FAILURE_MAX_BACKOFF_MS = 30000;

export { isReviewerSubtask };

const SHELL_ALLOW_TOOLS = new Set(['*', 'all', 'bash', 'sh', 'shell', 'exec', 'run_command', 'terminal']);
const SHELL_COMMAND_RE = /\b(?:npm\s+(?:test|run|exec|ci)|npx\s+\S+|node\s+(?:--test|test\.mjs|[^\s`]+\.m?js)|playwright\s+test|pytest|vitest|jest|mocha|cargo\s+test|go\s+test|git\s+(?:-C\s+\S+\s+)?(?:diff|status|log|merge-tree|check|rev-parse)|PLAYWRIGHT_NO_WEB_SERVER=\d+)\b/i;
const NO_FIX_VERIFICATION_RE = /\bdo not open (?:a|any|another)(?:\s+\w+)?\s+fix\s+round\b|\bdo not edit(?:\s+any)?\s+product\s+files\s*(?=[.;,\n)]|$)|\b(?:verification|audit)[- ]only\b[^.\n]*\b(?:do not|must not)\s+(?:edit|modify|fix)\b/i;

/**
 * Return true when an agent is restricted to read-only inspection (e.g.
 * denyActions includes 'code:execute', explicit readOnly flag, or a non-empty
 * harnessOptions.tools allowlist without any shell/exec tool).
 */
export function isReadOnlyAgent(agent) {
  if (!agent || typeof agent !== 'object') return false;
  if (agent.readOnly === true || agent.harnessOptions?.readOnly === true) return true;
  if (Array.isArray(agent.denyActions) && agent.denyActions.includes('code:execute')) return true;
  const rawTools = agent.harnessOptions?.tools;
  const toolList = Array.isArray(rawTools)
    ? rawTools.map(s => String(s || '').trim().toLowerCase()).filter(Boolean)
    : (typeof rawTools === 'string' && rawTools.trim().length > 0
      ? rawTools.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
      : null);
  if (toolList && toolList.length > 0 && !toolList.some(t => SHELL_ALLOW_TOOLS.has(t))) return true;
  return false;
}

/**
 * Return true when a subtask explicitly requires shell/CLI execution (tests,
 * git CLI, npm/npx/playwright scripts) and therefore cannot complete on a
 * read-only reviewer without shell tools. Audit subtasks opt out unless they
 * explicitly set meta.requiresShell.
 */
export function subtaskRequiresShell(subtask) {
  if (!subtask || typeof subtask !== 'object') return false;
  if (subtask.meta?.requiresShell === false || subtask.requiresShell === false) return false;
  if (subtask.meta?.requiresShell === true || subtask.requiresShell === true) return true;
  if (subtask.meta?.auditTask === true && subtask.meta?.requiresShell !== true) return false;
  return SHELL_COMMAND_RE.test(String(subtask.text || ''));
}

/**
 * Return true when a task/subtask explicitly forbids edits or fix rounds
 * (verification-only / read-only / no-fix tasks).
 */
export function isNoFixVerificationTask(task, subtask) {
  if (!task && !subtask) return false;
  if (
    task?.noFix === true ||
    task?.readOnly === true ||
    task?.meta?.noFix === true ||
    task?.meta?.readOnly === true ||
    subtask?.meta?.noFix === true ||
    subtask?.meta?.readOnly === true
  ) {
    return true;
  }
  const corpus = [
    task?.description,
    task?.doneCriteria,
  ].filter(Boolean).join('\n');
  return NO_FIX_VERIFICATION_RE.test(corpus);
}

/**
 * Return true when every active/eligible reviewer on a project's roster is
 * read-only (no shell/CLI execution). Used by planTask so test commands stay
 * inside implementer subtasks rather than deadlocking read-only reviewers.
 */
function effectiveProjectRoster(stateManager, projectId) {
  if (!projectId) return null;
  return stateManager?.getEffectiveProjectRoster?.(projectId)?.roster
    ?? stateManager?.getProject?.(projectId)?.agents
    ?? null;
}

export function hasOnlyReadOnlyReviewers({
  projectId,
  agents,
  stateManager,
} = {}) {
  const projRoster = effectiveProjectRoster(stateManager, projectId);
  const reviewDevFallback = Boolean(projectId && stateManager?.getProjectReviewDeveloperFallback?.(projectId) === true);
  const reviewers = Object.entries(agents || {}).filter(([id, agent]) => {
    if (!agent) return false;
    if ((agent._status && agent._status !== 'active') || agent._quarantined === true || isAgentPaused(id)) return false;
    if (!rosterAllowsAgent(projRoster, id, agent, 'reviewer')) return false;
    if (canRoleHandleSuggestedRole(agent.role, 'reviewer')) return true;
    if (reviewDevFallback && agent.role === 'developer') return true;
    return Boolean(projRoster && !Array.isArray(projRoster) && projRoster.roles?.reviewer && rosterAllowsAgent(projRoster, id, agent, 'reviewer'));
  });
  return reviewers.length > 0 && reviewers.every(([, agent]) => isReadOnlyAgent(agent));
}

export const SHELL_REVIEWER_HARD_STOP_REASON = 'no_shell_capable_reviewer_available';
export const PROVIDER_ATTEMPTS_EXHAUSTED_REASON = 'provider_attempts_exhausted';
export const MAX_AUTO_UNPARKS = 3;
export const AUTO_UNPARK_BASE_BACKOFF_MS = 60_000;

export const MAX_TRANSIENT_PLANNER_RETRIES = 4;
export const TRANSIENT_PLANNER_BASE_BACKOFF_MS = 15_000;
export const TRANSIENT_PLANNER_ERROR_RE = /\berror:\s*interrupted\b|\bECONNRESET\b|\bETIMEDOUT\b|\b(?:502|503|504)\b|\bbad gateway\b|\bservice unavailable\b|\bgateway time[- ]?out\b/i;

export function transientPlannerBackoffMs(attemptCount) {
  const n = Math.max(1, Math.floor(Number(attemptCount) || 1));
  return TRANSIENT_PLANNER_BASE_BACKOFF_MS * (2 ** (n - 1));
}

export function autoUnparkBackoffMs(unparkCount) {
  const n = Math.max(1, Math.floor(Number(unparkCount) || 1));
  return AUTO_UNPARK_BASE_BACKOFF_MS * (2 ** (n - 1));
}

export function collectTaskFailedProviders(task, { now = Date.now() } = {}) {
  const out = new Set();
  const add = (list) => {
    if (!Array.isArray(list)) return;
    for (const provider of list) if (provider) out.add(provider);
  };
  // Task-level failedProviders remain authoritative for explicit P0 exclusions.
  add(task?.failedProviders);
  add(task?.metadata?.failedProviders);
  // Subtask-level failures use structured providerAttempts / soft yield semantics
  // (Bug #24 / v0.2.1-A): never hard-exclude a provider from P0 once its yield
  // window expires, during temporary retry backoff, or when no alternate exists.
  for (const st of task?.subtasks || []) {
    const attempts = normalizeProviderAttempts(st);
    for (const [provider, entry] of Object.entries(attempts)) {
      if (!entry || (entry.count || 0) <= 0) continue;
      const decision = providerYieldDecision({
        subtask: st,
        provider,
        alternateEligible: false,
        now,
      });
      if (decision.yield && decision.reason !== 'retry_backoff') {
        out.add(provider);
      }
    }
  }
  return [...out];
}

function readShellReviewerAutoUnparkState(task) {
  const esc = task?.metadata?.escalation && typeof task.metadata.escalation === 'object' ? task.metadata.escalation : {};
  const hs = task?.metadata?.hardStop && typeof task.metadata.hardStop === 'object' ? task.metadata.hardStop : {};
  const escCount = Number.isFinite(esc.autoUnparkCount) ? Math.max(0, Math.floor(esc.autoUnparkCount)) : 0;
  const hsCount = Number.isFinite(hs.autoUnparkCount) ? Math.max(0, Math.floor(hs.autoUnparkCount)) : 0;
  const count = Math.max(escCount, hsCount);
  const lastAtRaw = esc.lastAutoUnparkAt || hs.lastAutoUnparkAt || null;
  const lastAtMs = lastAtRaw ? Date.parse(lastAtRaw) : NaN;
  const nextAtRaw = esc.nextAutoUnparkAt || hs.nextAutoUnparkAt || null;
  const nextAtMs = nextAtRaw ? Date.parse(nextAtRaw) : NaN;
  return {
    count,
    lastAtRaw,
    lastAtMs: Number.isFinite(lastAtMs) ? lastAtMs : null,
    nextAtRaw,
    nextAtMs: Number.isFinite(nextAtMs) ? nextAtMs : null,
  };
}

const SUBTASK_TIERS = new Set(['L1', 'L2', 'L3']);

/**
 * Role compatibility for one project: the global role matrix, then the
 * project's pull-model grants — the operator-ruled developer review opt-in
 * (2026-08-15) and an explicit roster roles entry as the capability grant for
 * that role (#103). Without an entry for the role the global matrix stands.
 */
export function canAgentHandleRoleForProject(agents, stateManager, agentId, neededRole, projectId) {
  if (canRoleHandleSuggestedRole(agents?.[agentId]?.role, neededRole)) return true;
  if (!projectId) return false;
  if (normalizeSuggestedRole(neededRole) === 'reviewer'
      && agents?.[agentId]?.role === 'developer'
      && stateManager?.getProjectReviewDeveloperFallback?.(projectId) === true) return true;
  const spec = effectiveProjectRoster(stateManager, projectId);
  if (!spec || Array.isArray(spec) || !spec.roles) return false;
  const normalized = toRosterRoleKey(normalizeSuggestedRole(neededRole) || neededRole);
  if (!normalized || !spec.roles[normalized]) return false;
  return rosterAllowsAgent(spec, agentId, agents[agentId], normalized);
}

/** The one subtask class Bug #23 covers: a reviewer subtask that needs shell/CLI execution. */
export function isShellReviewerSubtask(subtask) {
  return normalizeSuggestedRole(subtask?.suggestedRole) === 'reviewer' && subtaskRequiresShell(subtask);
}

/**
 * Agents that produced a task's non-review work — current assignee plus the
 * append-only worker history. An independent reviewer is nobody in here.
 */
function taskSiblingAuthors(task, subtask, agents) {
  const authors = new Set();
  for (const other of task?.subtasks || []) {
    if (!other || (subtask?.id != null && other.id === subtask.id) || isReviewerSubtask(other)) continue;
    const workers = Array.isArray(other.workerHistory) ? other.workerHistory : [];
    for (const id of [...workers, other.assignee]) {
      if (id && id !== 'system' && agents?.[id]) authors.add(id);
    }
  }
  return authors;
}

/**
 * Return normalized contributor agent IDs excluded from claiming this subtask.
 */
export function getExcludedContributors(subtask) {
  const raw = subtask?.meta?.excludeContributors;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  for (const id of raw) {
    if (typeof id === 'string' && id && id !== 'system' && !out.includes(id)) {
      out.push(id);
    }
  }
  return out;
}

function isCircuitAvailableForAgent(id, agent, circuitBreaker) {
  if (!circuitBreaker) return true;
  if (typeof circuitBreaker.canRequest === 'function' && circuitBreaker.canRequest(id) === false) return false;
  const provider = breakerProviderForAgent(agent);
  if (provider && typeof circuitBreaker.canRequestProvider === 'function') {
    if (circuitBreaker.canRequestProvider(provider) === false) return false;
    const bucketKey = breakerKeyForAgent(agent);
    if (bucketKey && bucketKey !== String(provider).toLowerCase() && circuitBreaker.canRequestProvider(bucketKey) === false) {
      return false;
    }
  }
  return true;
}

/**
 * True when at least one agent NOT in `excludeSet` is structurally eligible
 * on the active project roster for `subtask`.
 *
 * Deliberately ignores transient busyness (and pace/quota/pool caps) so a busy
 * independent reviewer still blocks contributor self-review. When `task` and at
 * least one of `isAgentCoolingDown` / `circuitBreaker` are supplied for a
 * non-author `agentId` (not in `taskSiblingAuthors`), non-excluded reviewers
 * that are currently cooling down or circuit-breaker open are ignored so a
 * stale `excludeContributors` entry cannot deadlock the milestone. Inactive,
 * paused, governor, off-roster, role-incompatible, read-only-for-shell,
 * code:review-denied (for reviewer subtasks), complexity-gated, and
 * tier-mismatched agents do NOT count.
 *
 * Prevents deadlocking 1-agent or small rosters when every active eligible
 * agent is in `excludeContributors`.
 */
export function hasStructurallyEligibleNonContributor({
  projectId = null,
  task = null,
  subtask = null,
  agents = null,
  stateManager = null,
  rosterSpec = null,
  escalationPolicy = null,
  hasPermission = null,
  complexityGate = null,
  excludeSet = null,
  includeShellReviewerFallback = false,
  isAgentCoolingDown = null,
  circuitBreaker = null,
  agentId = null,
} = {}) {
  const excluded = excludeSet instanceof Set
    ? excludeSet
    : new Set(getExcludedContributors(subtask));
  if (excluded.size === 0) return false;
  const hasAvailabilityCheck = Boolean(
    task && (typeof isAgentCoolingDown === 'function' || circuitBreaker)
  );
  const checkAvailability = hasAvailabilityCheck
    && (agentId == null || !taskSiblingAuthors(task, subtask, agents).has(agentId));
  const projRoster = rosterSpec ?? (projectId ? effectiveProjectRoster(stateManager, projectId) : null);
  const neededRole = subtask?.suggestedRole || null;
  const rosterRole = neededRole || 'developer';
  const isReview = isReviewerSubtask(subtask);
  const needsShell = Boolean(subtask && subtaskRequiresShell(subtask));
  const devFallback = includeShellReviewerFallback
    && Boolean(projectId && stateManager?.getProjectReviewDeveloperFallback?.(projectId) === true);
  const reqTier = typeof subtask?.meta?.requiredTier === 'string' && SUBTASK_TIERS.has(subtask.meta.requiredTier)
    ? subtask.meta.requiredTier
    : null;
  const policy = reqTier ? (escalationPolicy ?? (projectId ? loadEscalationPolicy(stateManager, projectId) : null)) : null;
  const COMPLEXITY_ORDER = { low: 1, medium: 2, high: 3 };

  for (const [id, agent] of Object.entries(agents || {})) {
    if (!agent || excluded.has(id)) continue;
    if (agent.role === 'governor') continue;
    if (agent._status && agent._status !== 'active') continue;
    if (isAgentPaused(id)) continue;
    if (checkAvailability) {
      if (typeof isAgentCoolingDown === 'function' && isAgentCoolingDown(id)) continue;
      if (circuitBreaker && !isCircuitAvailableForAgent(id, agent, circuitBreaker)) continue;
    }
    if (typeof hasPermission === 'function' && !hasPermission(id, 'task:execute')) continue;
    if (isReview && (agent._denyActions || []).includes('code:review')) continue;
    if (needsShell && isReadOnlyAgent(agent)) continue;
    if (reqTier && !meetsTierFloor(agent, reqTier, policy)) continue;
    if (complexityGate && subtask?.complexity) {
      const maxComp = complexityGate[agent.provider || id] ?? null;
      if (maxComp && (COMPLEXITY_ORDER[subtask.complexity] || 2) > (COMPLEXITY_ORDER[maxComp] || 2)) continue;
    }

    const onRoleRoster = rosterAllowsAgent(projRoster, id, agent, rosterRole)
      && canAgentHandleRoleForProject(agents, stateManager, id, neededRole, projectId);
    if (onRoleRoster) return true;

    if (includeShellReviewerFallback) {
      if (agent.role === 'architect' && rosterAllowsAgent(projRoster, id, agent, 'architect')) return true;
      if (devFallback && agent.role === 'developer' && rosterAllowsAgent(projRoster, id, agent, 'developer')) return true;
    }
  }
  return false;
}

/**
 * Enforce `subtask.meta.excludeContributors` for `agentId` ONLY when >= 1
 * structurally eligible non-contributor exists on the active roster (and, for
 * non-authors when `task` plus cooldown/breaker checks are supplied, is not
 * cooling down or circuit-breaker open).
 */
export function isAgentExcludedAsContributor(agentId, opts = {}) {
  const excluded = getExcludedContributors(opts.subtask);
  const excludeSet = new Set(excluded);
  if (opts.subtask?.meta?.postFixReviewOf && opts.task && opts.agents) {
    const soloId = opts.subtask.meta.soloReviewerId || null;
    for (const authorId of taskSiblingAuthors(opts.task, opts.subtask, opts.agents)) {
      if (soloId && authorId === soloId) continue;
      excludeSet.add(authorId);
    }
  }
  if (excludeSet.size === 0) return false;
  if (!excludeSet.has(agentId)) return false;
  return hasStructurallyEligibleNonContributor({ ...opts, excludeSet, agentId });
}

/** Why an agent `isAgentEligibleNow` rejected cannot run — label only, never a gate. */
function ineligibleReason(id, agent, { isAgentCoolingDown, circuitBreaker }) {
  const status = agent._status && agent._status !== 'active' ? agent._status : null;
  if (status === 'paused' || isAgentPaused(id)) return 'paused';
  if (status) return `status:${status}`;
  if (typeof isAgentCoolingDown === 'function' && isAgentCoolingDown(id)) return 'cooling_down';
  if (circuitBreaker && !circuitBreaker.canRequest(id)) return 'circuit_open';
  return 'ineligible';
}

/**
 * Bug #23. Who can execute one shell-requiring reviewer subtask for a project
 * right now.
 *
 * `roles.reviewer` REPLACES the top-level roster for review work (src/roster.js).
 * That is right while a listed shell-capable reviewer is eligible, but once every
 * listed one is paused, cooling, or breaker-open the subtask is unclaimable — with
 * a shell-capable project architect idle — and the task sat in `executing` forever
 * (observed 2026-12-24: 9.5h–12h, one warning line, no escalation).
 *
 * Candidates, in preference order:
 *   1. `inRole` — shell-capable agents `roles.reviewer` allows;
 *   2. only when (1) is empty, `fallback` — shell-capable project architects by
 *      the roster's own `architect` decision, then developers when the project
 *      opted into reviewDeveloperFallback. Non-authors of the task's sibling work
 *      come before authors (D10): an author reviews only when nobody independent
 *      is left.
 * The roster stays a hard boundary (nothing outside it is ever a candidate),
 * read-only agents are never candidates, and a busy agent counts as available
 * because it frees up. `unavailable` maps each roster candidate that cannot
 * claim right now to the reason.
 */
export function scanShellReviewerCandidates({
  projectId,
  task = null,
  subtask = null,
  agents,
  stateManager,
  isAgentCoolingDown,
  circuitBreaker,
  escalationPolicy = null,
  nowMs = Date.now(),
} = {}) {
  const roster = effectiveProjectRoster(stateManager, projectId);
  const developerFallback = Boolean(projectId && stateManager?.getProjectReviewDeveloperFallback?.(projectId) === true);
  const requiredTier = SUBTASK_TIERS.has(subtask?.meta?.requiredTier) ? subtask.meta.requiredTier : null;
  // Tiered subtasks are the only ones that consult the escalation policy.
  const policy = requiredTier ? (escalationPolicy ?? loadEscalationPolicy(stateManager, projectId)) : null;
  const taskExcludedProviders = new Set(collectTaskFailedProviders(task, { now: nowMs }));
  const excludedContributors = getExcludedContributors(subtask);
  const excludeSet = excludedContributors.length > 0 ? new Set(excludedContributors) : null;
  const authors = taskSiblingAuthors(task, subtask, agents);
  const excludeCache = new Map();
  const isExcludedForCandidate = (candidateId) => {
    if (!excludeSet?.has(candidateId)) return false;
    const isAuthor = authors.has(candidateId);
    if (!excludeCache.has(isAuthor)) {
      excludeCache.set(isAuthor, hasStructurallyEligibleNonContributor({
        projectId,
        task,
        subtask,
        agents,
        stateManager,
        rosterSpec: roster,
        escalationPolicy: policy,
        hasPermission: null,
        excludeSet,
        includeShellReviewerFallback: isShellReviewerSubtask(subtask),
        isAgentCoolingDown: isAuthor ? null : isAgentCoolingDown,
        circuitBreaker: isAuthor ? null : circuitBreaker,
      }));
    }
    return excludeCache.get(isAuthor);
  };
  const rawInRole = [];
  const rawArchitects = [];
  const rawDevelopers = [];
  const unavailable = {};
  for (const [id, agent] of Object.entries(agents || {})) {
    if (!agent || agent.role === 'governor') continue;
    let rawPool;
    if (rosterAllowsAgent(roster, id, agent, 'reviewer') && canAgentHandleRoleForProject(agents, stateManager, id, 'reviewer', projectId)) rawPool = rawInRole;
    else if (agent.role === 'architect' && rosterAllowsAgent(roster, id, agent, 'architect')) rawPool = rawArchitects;
    else if (developerFallback && agent.role === 'developer' && rosterAllowsAgent(roster, id, agent, 'developer')) rawPool = rawDevelopers;
    else continue;
    if (isExcludedForCandidate(id)) unavailable[id] = 'excluded_contributor';
    else if (isReadOnlyAgent(agent)) unavailable[id] = 'read_only';
    else if (!isAgentEligibleNow(agents, id, { isAgentCoolingDown, circuitBreaker })) {
      unavailable[id] = ineligibleReason(id, agent, { isAgentCoolingDown, circuitBreaker });
    } else if (!isCircuitAvailableForAgent(id, agent, circuitBreaker)) {
      unavailable[id] = 'circuit_open';
    } else if (requiredTier && !meetsTierFloor(agent, requiredTier, policy)) unavailable[id] = 'tier_mismatch';
    else if (taskExcludedProviders.has(agent.provider || id)) unavailable[id] = 'provider_failed';
    else rawPool.push({ id, provider: agent.provider || id });
  }
  const allEligible = [...rawInRole, ...rawArchitects, ...rawDevelopers];
  const inRoleIds = new Set(rawInRole.map(c => c.id));
  const filterByYield = (candidates, alternatePool) => {
    const out = [];
    for (const { id, provider } of candidates) {
      if (subtask) {
        const alternates = alternatePool
          .filter(other => other.provider !== provider)
          .map(other => ({ provider: other.provider, score: providerAttemptScore(subtask, other.provider) }));
        const decision = providerYieldDecision({
          subtask,
          provider,
          alternateEligible: alternates,
          now: nowMs,
        });
        if (decision.yield && decision.reason !== 'retry_backoff') {
          unavailable[id] = 'provider_failed';
          continue;
        }
      }
      out.push(id);
    }
    return out;
  };
  // D10: in-role reviewers only yield to other in-role reviewers or independent fallbacks, never to sibling authors.
  const inRoleAlternates = allEligible.filter(c => inRoleIds.has(c.id) || !authors.has(c.id));
  const inRole = filterByYield(rawInRole, inRoleAlternates);
  const architects = filterByYield(rawArchitects, allEligible);
  const developers = filterByYield(rawDevelopers, allEligible);
  let fallback = [];
  if (inRole.length === 0) {
    const independent = (ids) => ids.filter(id => !authors.has(id));
    const authored = (ids) => ids.filter(id => authors.has(id));
    fallback = [independent(architects), independent(developers), authored(architects), authored(developers)]
      .find(ids => ids.length > 0) || [];
  }
  return { inRole, fallback, unavailable };
}

/** Bug #23: does `roles.reviewer` still hold an agent that can run a shell-requiring review right now? */
export function hasShellCapableReviewerInRole({ projectId, agents, stateManager, isAgentCoolingDown, circuitBreaker } = {}) {
  return scanShellReviewerCandidates({ projectId, agents, stateManager, isAgentCoolingDown, circuitBreaker }).inRole.length > 0;
}

/**
 * Bug #23: the queued shell-requiring reviewer subtasks of a task that no
 * shell-capable roster agent may claim ({ subtaskIds, unavailable }), or null.
 * Operator holds, backoff timers, and intra-task ordering are waits rather than
 * strandings, and a task with a subtask still in flight is still moving; none of
 * those park a task. One claimable reviewer subtask means the task is not stranded.
 * Pass `ignoreSubtaskBackoff: true` from recovery checks so a transient subtask
 * `cooldownUntil`/`nextRetryAt` does not make an awaiting_operator task look recovered.
 */
export function findStrandedShellReviewerSubtask({
  projectId,
  task,
  agents,
  stateManager,
  isAgentCoolingDown,
  circuitBreaker,
  escalationPolicy = null,
  nowMs = Date.now(),
  ignoreSubtaskBackoff = false,
} = {}) {
  const subtasks = task?.subtasks || [];
  if (subtasks.some(st => st?.status === 'claimed' || st?.status === 'executing')) return null;
  const subtaskIds = [];
  const unavailable = {};
  for (const st of subtasks) {
    if (st.status !== 'queued' || !isShellReviewerSubtask(st)) continue;
    if (st.meta?.humanHold === true || st.meta?.requiredTier === 'human') continue;
    if (!ignoreSubtaskBackoff
        && ((st.cooldownUntil && new Date(st.cooldownUntil).getTime() > nowMs)
            || (st.nextRetryAt && new Date(st.nextRetryAt).getTime() > nowMs))) continue;
    if (isSubtaskBlockedByIntraTaskWork(task, st)) continue;
    const scan = scanShellReviewerCandidates({ projectId, task, subtask: st, agents, stateManager, isAgentCoolingDown, circuitBreaker, escalationPolicy, nowMs });
    if (scan.inRole.length > 0 || scan.fallback.length > 0) return null;
    subtaskIds.push(st.id);
    Object.assign(unavailable, scan.unavailable);
  }
  return subtaskIds.length > 0 ? { subtaskIds, unavailable } : null;
}

/** Strip raw LLM requiresShell opt-outs and split shell verification away from read-only reviewer gates. */
export function enforceReadOnlyReviewerPlan(subtasks, readOnlyReviewerRoster = false) {
  const list = Array.isArray(subtasks) ? subtasks : [];
  const out = [];
  const GLOBAL_SHELL_RE = new RegExp(SHELL_COMMAND_RE.source, 'gi');
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const cleanMeta = raw.meta && typeof raw.meta === 'object' ? { ...raw.meta } : null;
    if (cleanMeta && cleanMeta.requiresShell === false) delete cleanMeta.requiresShell;
    const st = {
      ...raw,
      ...(cleanMeta && Object.keys(cleanMeta).length > 0 ? { meta: cleanMeta } : {}),
    };
    if (!cleanMeta || Object.keys(cleanMeta).length === 0) delete st.meta;
    if (st.requiresShell === false) delete st.requiresShell;

    if (readOnlyReviewerRoster && normalizeSuggestedRole(st.role) === 'reviewer' && subtaskRequiresShell(st)) {
      const matches = String(st.text || '').match(GLOBAL_SHELL_RE) || [];
      const priorImplCorpus = out
        .filter(item => normalizeSuggestedRole(item.role) !== 'reviewer')
        .map(item => String(item.text || '').toLowerCase())
        .join('\n');
      const alreadyCovered = matches.length > 0 && matches.every(m => priorImplCorpus.includes(m.toLowerCase()));
      if (!alreadyCovered) {
        out.push({
          text: `Evidence run only (no unrelated edits): execute verification commands and record exact commands, exit codes, and output for the reviewer: ${st.text}`,
          role: 'implementer',
          complexity: st.complexity || 'low',
          meta: { requiresShell: true, verificationRun: true },
        });
      }
      out.push({
        ...st,
        role: 'reviewer',
        text: `STATIC READ-ONLY AUDIT ONLY (do not run shell commands; audit diff, code, and recorded test output): ${st.text}`,
        meta: { ...(st.meta || {}), requiresShell: false },
      });
      continue;
    }
    out.push(st);
  }
  return out;
}

const INTRA_TASK_TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'skipped']);

/**
 * Hold intra-task reviewer/verifier/auditor subtasks while any non-reviewer
 * sibling subtask in the same task is still non-terminal (unless that sibling
 * explicitly depends on the review subtask). Tasks with only reviewer subtasks
 * remain immediately eligible (no deadlock).
 */
export function isSubtaskBlockedByIntraTaskWork(task, subtask) {
  if (!subtask || !isReviewerSubtask(subtask)) return false;
  return (task?.subtasks || []).some(other =>
    other &&
    other.id !== subtask.id &&
    !isReviewerSubtask(other) &&
    !(Array.isArray(other.dependsOn) && other.dependsOn.includes(subtask.id)) &&
    !INTRA_TASK_TERMINAL_STATUSES.has(other.status)
  );
}

/**
 * Queued tasks wait until every dependency id is a done task. Used by the
 * heartbeat and by the reload test so the check cannot drift from persistence.
 */
export function taskDependenciesSatisfied(task, getTask) {
  if (!task?.dependencies || task.dependencies.length === 0) return true;
  return task.dependencies.every(depId => {
    const dep = typeof getTask === 'function' ? getTask(depId) : null;
    return Boolean(dep && dep.status === 'done');
  });
}

/**
 * Determine whether per-subtask git worktree isolation is active for a project.
 */
export function isWorktreeIsolationActiveForProject({ projectDir, repoConfig = null, worktreesConfig = null } = {}) {
  const wtCfg = worktreesConfig || { enabled: true };
  if (wtCfg.enabled === false) return false;
  if (repoConfig?.mode === 'none') return false;
  if (!projectDir) return false;
  return isGitRepo(projectDir);
}

const CONCRETE_PATH_UNSAFE_RE = /[*?[\]{}<>|]/;
const TEXT_REPO_PATH_RE = /(?:^|[^\w./-])((?:\.\/)?(?:[A-Za-z0-9_.@+-]+\/)+[A-Za-z0-9_.@+-]+(?:\.[A-Za-z0-9]+)*)/g;

/**
 * Normalize one explicit path token. Globs, URLs, and empty tokens are not
 * identifiable file scope — missing scope serializes rather than guessing.
 */
function normalizeConcretePath(raw) {
  if (typeof raw !== 'string') return null;
  let p = raw.trim().replace(/^[`'"]+|[`'"]+$/g, '');
  if (!p) return null;
  p = p.replace(/\\/g, '/');
  p = p.replace(/:\d+(?:[-:]\d+)*$/, '');
  p = p.replace(/[),:;]+$/g, '');
  p = p.replace(/\.+$/g, '');
  p = p.replace(/^(?:\.\/)+/, '');
  p = p.replace(/\/+$/g, '');
  if (!p || CONCRETE_PATH_UNSAFE_RE.test(p) || /^[a-z][a-z0-9+.-]*:\/\//i.test(p)) return null;
  // Absolute paths are not comparable to repo-relative scope without a known
  // project root; fail closed rather than guessing disjointness.
  if (p.startsWith('/')) return null;
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  if (parts.length === 0) return null;
  return parts.join('/');
}

/**
 * Collect normalized structured file tokens. Returns false if any non-empty
 * token fails normalization (glob, URL, unsafe characters, absolute path), so
 * the whole scope is ambiguous rather than silently narrowed to the tokens
 * that happened to resolve.
 */
function addStructuredFilePaths(set, value) {
  if (value == null) return true;
  if (Array.isArray(value)) {
    let ok = true;
    for (const item of value) {
      if (!addStructuredFilePaths(set, item)) ok = false;
    }
    return ok;
  }
  if (typeof value === 'object') {
    const raw = value.path ?? value.file ?? value.filename ?? null;
    if (raw != null) return addStructuredFilePaths(set, String(raw));
    return true;
  }
  if (typeof value !== 'string' && typeof value !== 'number') return true;
  for (const token of String(value).split(/[,\s]+/)) {
    if (!token) continue;
    const norm = normalizeConcretePath(token);
    if (!norm) return false;
    set.add(norm);
  }
  return true;
}

function addTextRepoPaths(set, text) {
  if (typeof text !== 'string' || text.length === 0) return;
  const normalized = text.replace(/\\/g, '/');
  TEXT_REPO_PATH_RE.lastIndex = 0;
  let match;
  while ((match = TEXT_REPO_PATH_RE.exec(normalized)) !== null) {
    const norm = normalizeConcretePath(match[1]);
    // Fail closed for prose: only a token whose final segment names a file
    // (carries an extension) is repo scope. Bare word/word tokens such as
    // "and/or", "N/A", "pass/fail", "L1/L2", or "12/24/2026" are not paths.
    if (norm && norm.includes('/') && !isDirectoryScope(norm)) set.add(norm);
  }
}

/**
 * Identifiable target paths for a subtask, or null when scope is ambiguous.
 * Collects subtask.files, subtask.targetFiles, subtask.meta.files, and
 * explicit repo paths parsed from subtask.text (for example src/foo.js).
 * A null scope must serialize — never treat "no paths" as disjoint.
 */
export function collectSubtaskFileScope(subtask) {
  if (!subtask || typeof subtask !== 'object') return null;
  const paths = new Set();
  if (!addStructuredFilePaths(paths, subtask.files)) return null;
  if (!addStructuredFilePaths(paths, subtask.targetFiles)) return null;
  if (!addStructuredFilePaths(paths, subtask.meta?.files)) return null;
  addTextRepoPaths(paths, subtask.text);
  return paths.size > 0 ? paths : null;
}

function isDirectoryScope(filePath) {
  const base = filePath.slice(filePath.lastIndexOf('/') + 1);
  return !base.includes('.');
}

function pathScopesOverlap(left, right) {
  if (left === right) return true;
  if (isDirectoryScope(left) && right.startsWith(`${left}/`)) return true;
  if (isDirectoryScope(right) && left.startsWith(`${right}/`)) return true;
  return false;
}

function fileScopesDisjoint(left, right) {
  if (!left || !right || left.size === 0 || right.size === 0) return false;
  for (const a of left) {
    for (const b of right) {
      if (pathScopesOverlap(a, b)) return false;
    }
  }
  return true;
}

function dependencyIdsOf(subtask) {
  const deps = subtask?.dependsOn ?? subtask?.meta?.dependsOn;
  if (deps == null || deps === '') return [];
  if (Array.isArray(deps)) return deps.filter(id => id != null && id !== '');
  if (typeof deps === 'string') return [deps];
  return null;
}

function subtaskDependsOnDone(task, subtask) {
  const deps = dependencyIdsOf(subtask);
  if (deps == null) return false;
  if (deps.length === 0) return true;
  const byId = new Map();
  for (const sibling of (task?.subtasks || [])) {
    if (sibling && sibling.id != null) byId.set(sibling.id, sibling);
  }
  return deps.every(id => byId.get(id)?.status === 'done');
}

function hasTerminalFailedDependency(task, subtask) {
  const deps = dependencyIdsOf(subtask);
  if (!deps || deps.length === 0) return false;
  const byId = new Map();
  for (const sibling of (task?.subtasks || [])) {
    if (sibling && sibling.id != null) byId.set(sibling.id, sibling);
  }
  return deps.some(id => {
    const dep = byId.get(id);
    return !dep || dep.status === 'failed' || dep.status === 'cancelled';
  });
}

/**
 * Same-task parallel claim under worktree isolation. Reviewers stay held,
 * unmet dependsOn stays held, and missing or overlapping file scope serializes.
 */
function canClaimAlongsideActiveSiblings(task, candidate, activeSiblings) {
  if (!candidate || !activeSiblings || activeSiblings.length === 0) return false;
  if (isReviewerSubtask(candidate)) return false;
  if (!subtaskDependsOnDone(task, candidate)) return false;
  const candidateScope = collectSubtaskFileScope(candidate);
  if (!candidateScope) return false;
  let compared = 0;
  for (const entry of activeSiblings) {
    const sibling = entry?.subtask || entry;
    if (!sibling || (sibling.id != null && sibling.id === candidate.id)) continue;
    compared += 1;
    const siblingScope = collectSubtaskFileScope(sibling);
    if (!fileScopesDisjoint(candidateScope, siblingScope)) return false;
  }
  return compared > 0;
}

/**
 * Allow parallel non-audit implementation subtasks when isolated per-subtask
 * git worktrees are active. Distinct tasks in the same campaign may run
 * concurrently. A queued non-reviewer sibling in the same parent task may also
 * be claimed beside active siblings only when every dependsOn id is done and
 * both sides have identifiable, completely disjoint file scopes (files,
 * targetFiles, meta.files, or explicit repo paths in text). Overlap or missing
 * scope serializes. Cross-campaign checkout races stay serialized, and
 * worktreeIsolationActive=false keeps strict 1-per-project serialization.
 *
 * Pass `subtask` to evaluate one candidate. Omit it to ask whether any queued
 * sibling in `task` is eligible — seekAndExecute uses that as the task gate,
 * then re-checks each candidate so an overlapping sibling is not claimed just
 * because a disjoint one is.
 */
export function canDispatchSubtaskInProject({ task, subtask = null, allTasks = [], worktreeIsolationActive = false } = {}) {
  const activeImplEntries = [];
  for (const t of (allTasks || [])) {
    if (t?.status !== 'executing') continue;
    for (const s of (t.subtasks || [])) {
      if ((s.status === 'executing' || s.status === 'claimed') && !s.meta?.auditTask) {
        activeImplEntries.push({ task: t, subtask: s });
      }
    }
  }
  if (activeImplEntries.length === 0) return true;
  if (!worktreeIsolationActive) return false;

  // Two campaigns must never race checkoutBranch on the shared project checkout,
  // even when same-task file scopes would otherwise be disjoint.
  const candidateCampaignId = task?.campaignId || null;
  if (activeImplEntries.some(entry => (entry.task.campaignId || null) !== candidateCampaignId)) {
    return false;
  }

  const sameTaskActive = activeImplEntries.filter(entry => entry.task?.id === task?.id);
  if (sameTaskActive.length === 0) return true;

  const candidates = subtask
    ? [subtask]
    : (task?.subtasks || []).filter(s => s && s.status === 'queued');
  return candidates.some(candidate => canClaimAlongsideActiveSiblings(task, candidate, sameTaskActive));
}

/**
 * Return true if `sourceBranch` has >= 1 commit ahead of `targetBranch`.
 * Soft-fails to false when git inspection is unavailable.
 */
export function hasCommitsAhead(projectDir, targetBranch, sourceBranch) {
  if (!projectDir || !targetBranch || !sourceBranch || targetBranch === sourceBranch) return false;
  try {
    const out = execFileSync(
      'git',
      ['rev-list', '--count', `${targetBranch}..${sourceBranch}`],
      { cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const count = Number(out);
    return Number.isSafeInteger(count) && count > 0;
  } catch {
    return false;
  }
}

/**
 * Open or update the campaign/branch PR only once real commits exist on `sourceBranch`.
 */
export function countChangedFilesBetween(projectDir, targetBranch, sourceBranch) {
  if (!projectDir || !targetBranch || !sourceBranch || targetBranch === sourceBranch) return null;
  try {
    const out = execFileSync(
      'git',
      ['diff', '--name-only', `${targetBranch}...${sourceBranch}`, '--'],
      { cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (!out) return 0;
    return out.split('\n').filter(line => line.trim().length > 0).length;
  } catch {
    return null;
  }
}

/**
 * Build options for Phase 4 post-review campaign validation (`runValidationPipeline`).
 * Resolves `targetBranch` using the same repo-config convention as
 * `syncBranchPrAfterCommit` and enables `includeLastCommit` so pre-committed
 * branch changes are never skipped.
 */
export function buildPhase4ValidationOptions({
  campaign = null,
  prRepoCfg = null,
  verifyCmd = null,
} = {}) {
  const targetBranch = prRepoCfg?.defaultBranch || prRepoCfg?.branch || 'main';
  return {
    branch: campaign?.branch || null,
    targetBranch,
    includeLastCommit: true,
    verifyCmd: (typeof verifyCmd === 'string' && verifyCmd.trim()) ? verifyCmd.trim() : null,
    runTests: false,
    runLint: false,
  };
}

export function syncBranchPrAfterCommit({
  prStore,
  prRepoCfg,
  projectId,
  taskId,
  campaignId = null,
  campaignTitle = null,
  taskTitle = null,
  agentId,
  agentRole = null,
  sourceBranch,
  workingDir,
  commitSha = null,
  filesChanged = null,
  addMessage = null,
  channelId = 'general',
  threadId = null,
} = {}) {
  if (!prStore || !sourceBranch) return null;
  const targetBranch = prRepoCfg?.defaultBranch || prRepoCfg?.branch || 'main';
  if (sourceBranch === targetBranch) return null;

  const isRealGitRepo = Boolean(workingDir && isGitRepo(workingDir));
  const cumulativeFiles = isRealGitRepo ? countChangedFilesBetween(workingDir, targetBranch, sourceBranch) : null;
  const effectiveFilesChanged = Number.isFinite(cumulativeFiles) ? cumulativeFiles : filesChanged;
  const exactFilesChanged = Number.isFinite(cumulativeFiles);

  // B3: Always record commits & invalidate prior approval on an existing open PR
  // even when enforcePRForAllWrites is false; gate ONLY auto-opening a new PR.
  const existing = prStore.findOpenPRForBranch(projectId, sourceBranch);
  if (existing) {
    if (commitSha) {
      const updated = prStore.recordCommit(projectId, existing.id, commitSha, {
        ...(Number.isFinite(effectiveFilesChanged) ? { filesChanged: effectiveFilesChanged, exactFilesChanged } : {}),
        taskId,
      });
      prStore.invalidateApprovalOnShaChange?.(projectId, existing.id, commitSha);
      return updated;
    }
    return existing;
  }

  if (prRepoCfg?.enforcePRForAllWrites !== true) return null;

  const ahead = hasCommitsAhead(workingDir, targetBranch, sourceBranch);
  if (isRealGitRepo ? !ahead : (!ahead && !commitSha)) return null;

  const rawTitle = campaignTitle
    ? `${campaignTitle}${taskTitle ? ` — ${taskTitle}` : ''}`
    : (taskTitle || `task ${taskId}`);
  const prTitle = String(rawTitle).slice(0, 120);
  const newPR = prStore.openPR({
    projectId,
    sourceBranch,
    targetBranch,
    author: agentId,
    authorRole: agentRole,
    taskIds: taskId ? [taskId] : [],
    campaignId,
    title: prTitle,
    description: `Auto-opened for ${sourceBranch} → ${targetBranch} after commit by @${agentId}.`,
    repoConfig: prRepoCfg,
    headSha: commitSha || null,
    commits: commitSha ? [commitSha] : [],
    filesChanged: Number.isFinite(effectiveFilesChanged) ? effectiveFilesChanged : 0,
  });
  log.info('Auto-opened PR after commit', {
    prId: newPR.id, projectId, sourceBranch, targetBranch,
    agentId, taskId, headSha: commitSha, requiresOperatorApproval: newPR.requiresOperatorApproval,
  });
  if (typeof addMessage === 'function') {
    addMessage(projectId, channelId, 'System',
      `PR opened by @${agentId}: ${sourceBranch} → ${targetBranch}` +
      (newPR.requiresOperatorApproval ? ' (requires operator approval to merge)' : ''),
      'system', { threadId });
  }
  return newPR;
}

const NOOP_FILE_KEYWORDS = ['fix', 'edit', 'change', 'update', 'implement', 'write', 'modify', 'add', 'remove', 'delete', 'create', 'make', 'set', 'replace'];

/**
 * Parse `git status -z --porcelain` NUL-delimited output into unique changed
 * file paths while skipping untracked (`??`) and ignored (`!!`) entries.
 * Never invokes a shell and preserves spaces, newlines, and metacharacters.
 */
export function parseGitStatusPorcelainZ(raw) {
  const tokens = String(raw || '').split('\0');
  const seen = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4 || entry[2] !== ' ') continue;
    const status = entry.slice(0, 2);
    const x = status[0];
    const y = status[1];
    const isRenameOrCopy = x === 'R' || x === 'C' || y === 'R' || y === 'C';
    const filePath = entry.slice(3);
    if (isRenameOrCopy) {
      // Porcelain v1 -z emits "XY new_path\0old_path\0" for renames/copies.
      i += 1;
    }
    if (status === '??' || status === '!!') continue;
    if (filePath.length > 0) seen.add(filePath);
  }
  return Array.from(seen);
}

/**
 * Worktree-aware no-op detection: inspects integrated worktree outcome when
 * worktree isolation is enabled, or checks both uncommitted working-tree edits
 * and committed HEAD advances vs `baselineHeadSha` in shared-checkout mode.
 */
const NON_CODING_SUBTASK_ROLES = new Set([
  'reviewer', 'verifier', 'auditor',
  'researcher', 'research', 'analyst',
  'planner', 'strategist', 'architect',
  'governor', 'council', 'checker',
  'documenter', 'writer',
]);

const CODING_SUBTASK_ROLES = new Set([
  'implementer', 'developer', 'coder', 'engineer', 'fixer',
]);

const NON_CODING_TASK_TYPES = new Set([
  'research', 'analysis', 'planning', 'audit', 'review', 'code-review', 'docs', 'documentation', 'report',
]);

// Whole-task read-only / no-edit / report-only directives only.
// Deliberately avoids matching filenames (e.g. bug23-readonly-reviewer-deadlock.test.js)
// or scoped guardrail boilerplate (e.g. "do not edit the production checkout", "do not change canMerge").
const READONLY_OR_REPORT_EXPLICIT_RE = new RegExp(
  [
    '(?<![\\w./-])(?:report|docs?|documentation|plan|analysis|research|audit|inspect|verify)[- ]?only(?![\\w./-])',
    '(?<![\\w./-])read[- ]?only\\s+(?:task|subtask|check|audit|review|inspection|verification|pass|mode)(?![\\w./-])',
    '\\bno\\s+code\\s+changes?\\b',
    '\\bdo\\s+not\\s+(?:edit|modify|change|delete|fix|commit|write)(?:(?:,\\s*|\\s+(?:or|and)\\s+)(?:edit|modify|change|delete|fix|commit|write))*\\s+(?:any\\s+)?(?:(?:test|source|product)\\s+(?:or\\s+(?:test|source|product)\\s+)?)?(?:files?|code|source|repo|repository)(?:\\s*[.,;)]|\\s*$)',
    '\\bwithout\\s+(?:modifying|editing|changing)\\s+(?:any\\s+)?(?:(?:test|source|product)\\s+)?(?:files?|code|source|repo|repository)(?:\\s*[.,;)]|\\s*$)',
  ].join('|'),
  'i',
);

// Non-coding tag prefixes like "[Research]", "[Docs]", "Docs:", "Read-only:", "Audit:"
const NON_CODING_TAG_PREFIX_RE = /^\s*(?:\[(?:research|docs?|documentation|audit|review|plan|planning|analysis|report|read[- ]?only|verify|verification)\]|(?:docs?|documentation|research|audit|review|plan|planning|analysis|report|notes?|read[- ]?only|verify|verification)\s*:)/i;

// Generic list/tag prefixes to strip before inspecting the leading imperative verb
const GENERIC_LEADING_PREFIX_RE = /^(?:\s*(?:\[[^\]]{1,40}\]|\([^)]{1,40}\)|(?:step|phase|part|task|item)\s*\d+[a-z]?\s*[:.)-]|\d+[a-z]?\s*[.):-]))+\s*/i;

const READONLY_LEADING_VERB_RE = /^(?:review|audit|research|analy[sz]e|investigate|inspect|explore|plan|design|propose|summarize|summarise|explain|describe|list|identify|evaluate|assess|compare|check|verify|validate|diagnose|triage|document|report|(?:create|draft|write|produce|prepare|generate|update)(?:\s+(?:a|an|the|our|two|three|\d+))?(?:\s+[a-z-]+){0,3}\s+(?:reports?|summar(?:y|ies)|plans?|rfcs?|proposals?|analys(?:is|es)|docs?|documentation|readme|notes?|changelog|vault|outlines?|checklists?|inventor(?:y|ies)|matri(?:x|ces)|tables?|briefs?))\b/i;

// Implementer verification/test-run subtasks (e.g. when hasOnlyReadOnlyReviewers is active)
const VERIFICATION_RUN_LEADING_RE = /^(?:run|re-?run|execute)\s+(?:the\s+)?(?:[\w./-]+\s+){0,4}(?:tests?|test\s+suite|unit\s+tests?|integration\s+tests?|regression\s+tests?|playwright|lint|linter|typecheck|check|checks|smoke|benchmark|verification|npm\s+test|node\s+--test|git\s+(?:diff|status|log)|`[^`]+`)/i;

const CONJUNCTIVE_CODE_EDIT_RE = /\b(?:and|then)\s+(?:implement|fix|patch|edit|modify|update|refactor|add|create|write|remove|delete|replace)\b/i;

const NON_CODE_CREATE_TARGET_RE = /\b(?:and|then)\s+(?:create|draft|write|add|update|produce|prepare|generate|file|open|post|log)\s+(?:(?:a|an|the|our|one|two|new|follow[- ]?up)\s+)*(?:[\w-]+\s+){0,4}(?:reports?|summar(?:y|ies)|plans?|rfcs?|proposals?|analys(?:is|es)|docs?|documentation|readme|notes?|findings?|changelog|vault|outlines?|checklists?|inventor(?:y|ies)|matri(?:x|ces)|tables?|briefs?|tickets?|issues?|comments?|memos?|messages?|posts?|backlog|specs?|designs?|overviews?|walkthroughs?)\b/i;

// Strip noun uses of edit words ("the fix", "the recent patch", "this update") so
// verification/review prose like "Verify the fix in src/app.js" is not treated as an edit imperative.
const NOUN_USE_OF_EDIT_WORD_RE = /\b(?:the|this|that|these|those|a|an|our|their|its|any|each|every|recent|existing|prior|previous|latest|current|proposed|candidate|applied|landed|merged|pending|failed|broken|original|same|above|following)\s+(?:[\w-]+\s+)?(?:fix|fixes|patch|patches|refactor|refactors|update|updates|change|changes|edit|edits)\b/gi;

const STRONG_CODE_EDIT_VERB_RE = /\b(?:implement|refactor|patch)\b/i;

const CODE_EDIT_VERB_RE = /\b(?:implement|fix|patch|refactor|edit|modify|update|rewrite|create|add|write|wire|integrate|migrate|remove|delete|replace|extract|port|harden|guard|enforce)\b/i;

const CODE_FILE_PATH_RE = /(?:^|[\s`"'(])(?:[\w./-]+\/)?[\w.-]+\.(?:m?js|cjs|tsx?|jsx?|py|rb|go|rs|java|kt|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|sql|css|scss|html?|vue|svelte|json|ya?ml|toml|ini|conf|dockerfile|mk)\b/i;

const REPO_CODE_DIR_RE = /(?:^|[\s`"'(])(?:src|lib|app|bin|scripts|test|tests|pkg|cmd|internal|server|client|ui|public)\/[\w./-]+/i;

const CODE_ARTIFACT_RE = /\b(?:code|codebase|file|files|module|function|method|class|component|endpoint|route|handler|middleware|controller|service|helper|guard|validator|parser|hook|script|test|tests|unit test|regression test|integration test|bug|defect|regression|feature|migration|schema|query|config|cli|api|ui|modal|button|widget|css|style|styles|worktree|lifecycle|orchestrator|scheduler|worker|store|database|sqlite)\b/i;

/**
 * Determine whether a subtask that ran inside an active isolated git worktree
 * with zero commits and zero file changes must be rejected by the no-op coding
 * guard instead of silently completing `done`.
 *
 * Fail-safe: never false-positives on reviewers/auditors, researchers,
 * architects/planners, read-only/no-fix tasks, analysis/docs/report-only
 * subtasks, verification-only test runs, or non-git/non-worktree projects.
 */
export function evaluateNoOpCodingGuard({
  task = null,
  subtask = null,
  worktreeInfo = null,
  wtIntegration = null,
} = {}) {
  if (!worktreeInfo?.enabled) {
    return { enforce: false, kind: null, reason: 'no_worktree' };
  }
  if (!wtIntegration || wtIntegration.ok !== true) {
    return { enforce: false, kind: null, reason: 'integration_not_ok' };
  }
  const changedCount = Array.isArray(wtIntegration.changedFiles) ? wtIntegration.changedFiles.length : 0;
  const isEmptyWorktreeOutcome = wtIntegration.noChanges === true
    || (wtIntegration.merged !== true && wtIntegration.committed !== true && changedCount === 0);
  if (!isEmptyWorktreeOutcome) {
    return { enforce: false, kind: null, reason: 'has_git_changes' };
  }

  // Always exempt reviewer / audit / verification / explicit opt-out subtasks
  if (
    isReviewerSubtask(subtask)
    || Boolean(subtask?.meta?.postFixReviewOf)
    || Boolean(subtask?.meta?.rereviewOf)
    || Boolean(subtask?.meta?.missingVerdictRereview)
  ) {
    return { enforce: false, kind: null, reason: 'reviewer_subtask' };
  }
  if (isNoFixVerificationTask(task, subtask)) {
    return { enforce: false, kind: null, reason: 'readonly_or_nofix_task' };
  }
  if (
    subtask?.meta?.allowNoOp === true
    || subtask?.meta?.noCodeChanges === true
    || task?.meta?.allowNoOp === true
    || task?.metadata?.allowNoOp === true
  ) {
    return { enforce: false, kind: null, reason: 'explicit_noop_allowed' };
  }

  // Category 1: Review-fix subtasks (created from a rejecting review) MUST produce git edits
  if (subtask?.meta?.reviewOf || subtask?.meta?.reviewFinding) {
    return {
      enforce: true,
      kind: 'review_fix',
      reason: 'review-fix subtask produced zero commits and zero file changes in assigned worktree',
    };
  }

  // Exempt non-coding roles and explicitly non-coding task types
  const role = normalizeSuggestedRole(subtask?.suggestedRole || subtask?.role);
  if (role && NON_CODING_SUBTASK_ROLES.has(role)) {
    return { enforce: false, kind: null, reason: `non_coding_role:${role}` };
  }
  if (role && !CODING_SUBTASK_ROLES.has(role)) {
    return { enforce: false, kind: null, reason: `unrecognized_role:${role}` };
  }
  const taskType = String(task?.type || '').trim().toLowerCase();
  if (taskType && NON_CODING_TASK_TYPES.has(taskType)) {
    return { enforce: false, kind: null, reason: `non_coding_task_type:${taskType}` };
  }

  // Explicit opt-in metadata
  if (subtask?.meta?.requiresCodeChanges === true) {
    return {
      enforce: true,
      kind: 'coding_subtask',
      reason: 'coding subtask marked requiresCodeChanges produced zero commits and zero file changes in assigned worktree',
    };
  }

  // Category 2: Implementation subtask that explicitly requires code/file edits
  const text = String(subtask?.text || '').trim();
  if (!text) {
    return { enforce: false, kind: null, reason: 'empty_text' };
  }
  if (READONLY_OR_REPORT_EXPLICIT_RE.test(text)) {
    return { enforce: false, kind: null, reason: 'readonly_or_report_text' };
  }

  const strippedText = text.replace(GENERIC_LEADING_PREFIX_RE, '').trim();
  const textWithoutEditNouns = strippedText.replace(NOUN_USE_OF_EDIT_WORD_RE, ' ');
  const isNonCodingPrefixedOrLeading = NON_CODING_TAG_PREFIX_RE.test(text)
    || READONLY_LEADING_VERB_RE.test(strippedText)
    || VERIFICATION_RUN_LEADING_RE.test(strippedText);
  if (isNonCodingPrefixedOrLeading) {
    const hasChainedCodeEdit = CONJUNCTIVE_CODE_EDIT_RE.test(textWithoutEditNouns)
      && !NON_CODE_CREATE_TARGET_RE.test(strippedText)
      && (CODE_FILE_PATH_RE.test(text) || REPO_CODE_DIR_RE.test(text) || CODE_ARTIFACT_RE.test(text));
    if (!hasChainedCodeEdit) {
      return { enforce: false, kind: null, reason: 'readonly_or_report_text' };
    }
  }

  const hasExplicitCodeEdit = STRONG_CODE_EDIT_VERB_RE.test(textWithoutEditNouns)
    || (CODE_EDIT_VERB_RE.test(textWithoutEditNouns) && (
      CODE_FILE_PATH_RE.test(text)
      || REPO_CODE_DIR_RE.test(text)
      || CODE_ARTIFACT_RE.test(text)
    ));
  if (!hasExplicitCodeEdit) {
    return { enforce: false, kind: null, reason: 'no_explicit_code_edit_intent' };
  }

  return {
    enforce: true,
    kind: 'coding_subtask',
    reason: 'coding subtask requiring code/file edits produced zero commits and zero file changes in assigned worktree',
  };
}

export function buildNoOpCodingGuardError({ guard = null, worktreeInfo = null, subtask = null } = {}) {
  const branchLabel = worktreeInfo?.subtaskBranch || subtask?.meta?.subtaskBranch || 'the assigned worktree branch';
  const detail = guard?.reason || 'subtask produced zero commits and zero file changes in assigned worktree';
  return `No-op coding guard: ${detail} (prior attempt branch "${branchLabel}" had no changes). On retry, edit files and commit directly on the assigned worktree branch (do NOT create a /tmp worktree, switch to a separate branch, or leave the assigned worktree unchanged).`;
}

/**
 * Branch-neutral diagnostic persisted in subtask.meta.noOpGuardDiagnostic so
 * retries never receive an old deleted attempt's ephemeral branch name as an
 * imperative checkout/commit target.
 */
export function buildNoOpRetryDiagnostic({ guard = null } = {}) {
  const detail = guard?.reason || 'subtask produced zero commits and zero file changes in assigned worktree';
  return `Previous attempt failed the no-op coding guard: ${detail} (the prior attempt worktree had 0 commits and 0 file changes).`;
}

export function buildNoOpRetryPromptSection(diagnostic, worktreeInfo = null) {
  const branchLabel = worktreeInfo?.subtaskBranch || 'your assigned worktree branch';
  const worktreePath = worktreeInfo?.worktreePath || null;
  const lines = [
    '=== PREVIOUS ATTEMPT FAILED: NO-OP CODING GUARD ===',
    String(diagnostic || '').trim(),
    `REQUIRED ON THIS RETRY: Edit files directly inside your assigned worktree${worktreePath ? ` (${worktreePath})` : ''} and commit directly on branch "${branchLabel}".`,
    'Do NOT create a separate branch, do NOT create a /tmp worktree, and do NOT finish without verifiable git file changes in this worktree.',
    '=== END NO-OP CODING GUARD ===',
  ];
  return lines.join('\n');
}

export function detectSubtaskNoOp({
  subtaskText = '',
  subtask = null,
  task = null,
  contextDir = null,
  worktreeInfo = null,
  wtIntegration = null,
  baselineHeadSha = null,
} = {}) {
  if (subtask) {
    if (isReviewerSubtask(subtask) || isNoFixVerificationTask(task, subtask)) return null;
    const role = normalizeSuggestedRole(subtask.suggestedRole || subtask.role);
    if (role && NON_CODING_SUBTASK_ROLES.has(role) && !subtask.meta?.reviewOf) return null;
  }
  const lower = String(subtaskText || '').toLowerCase();
  if (!NOOP_FILE_KEYWORDS.some(kw => lower.includes(kw))) return null;

  if (worktreeInfo?.enabled) {
    const hasFiles = (wtIntegration?.changedFiles?.length ?? 0) > 0;
    if (wtIntegration?.noChanges === false && hasFiles) {
      return null;
    }
    if ((wtIntegration?.merged || wtIntegration?.committed) && hasFiles) {
      return null;
    }
    return 'No file changes detected via git. Task mentioned file operations but repository state unchanged.';
  }

  if (!contextDir) return null;
  try {
    const statusRaw = execFileSync('git', ['status', '-z', '--porcelain'], {
      cwd: contextDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const changedFiles = parseGitStatusPorcelainZ(statusRaw);
    const modifiedFiles = execFileSync('git', ['diff', '--name-only'], {
      cwd: contextDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split('\n').filter(f => f.trim().length > 0);
    let committedFiles = [];
    if (baselineHeadSha) {
      try {
        committedFiles = execFileSync(
          'git',
          ['diff', '--name-only', `${baselineHeadSha}..HEAD`],
          { cwd: contextDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
        ).trim().split('\n').filter(f => f.trim().length > 0);
      } catch { /* ignore */ }
    }
    if (changedFiles.length === 0 && modifiedFiles.length === 0 && committedFiles.length === 0) {
      return 'No file changes detected via git. Task mentioned file operations but repository state unchanged.';
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Capture attempt + fence ownership, THEN cancel the timed-out attempt (a
 * post-cancel fence check always looks stale). Nothing is persisted: the row
 * stays `executing`, so it cannot be claimed while the child is still exiting.
 */
export function beginOwnedExecutionTimeout({
  executionContract, taskManager, projectId, taskId, subtaskId, attemptId, fenceToken, agentId, reason,
} = {}) {
  const freshTask = taskManager.getTask(projectId, taskId);
  const freshSt = freshTask?.subtasks?.find(s => s.id === subtaskId) || null;
  const ownsPersisted = executionContract.verifyPersistedSubtaskRecord(
    { task: freshTask, subtask: freshSt },
    { attemptId, fenceToken, agentId },
  );
  const ownsInMemory = executionContract.isFenceValid(
    { projectId, taskId, subtaskId },
    attemptId,
    fenceToken,
  );
  const owned = Boolean(ownsPersisted && ownsInMemory);
  const attempt = executionContract.getAttempt(attemptId);
  if (owned ? attempt : attempt?.processRunning) {
    executionContract.cancelAttempt(attemptId, reason || (owned ? 'execution_timeout' : 'stale_timeout'));
  }
  return { owned, ownsPersisted, ownsInMemory };
}

/**
 * Settle retry, escalation, park, or terminal failure for a timeout that
 * beginOwnedExecutionTimeout captured, in one versioned write that rechecks the
 * persisted fence. A successor that already owns the subtask is not
 * overwritten. Never calls escalateSubtask or a system updateSubtask after a
 * separate check.
 */
export function settleOwnedExecutionTimeout(begun, {
  taskManager, projectId, taskId, subtaskId, reason, deferProviderPenalty = false, ...spec
} = {}) {
  const { ownsPersisted, ownsInMemory } = begun;
  if (!begun.owned) return { action: 'discard', outcome: 'stale', ownsPersisted, ownsInMemory };
  const settled = taskManager.settleOwnedTimeout(projectId, taskId, subtaskId, {
    ...spec, reason, recordProviderFailure: !deferProviderPenalty,
  });
  if (!settled || settled.outcome === 'stale') {
    return { action: 'discard', outcome: 'stale', ownsPersisted: true, ownsInMemory: true, requeued: 'stale' };
  }
  if (settled.outcome === 'retry') return { action: 'retried', outcome: 'retry', reason };
  if (settled.outcome === 'parked') return { action: 'parked', outcome: 'parked', cause: settled.cause };
  if (settled.outcome === 'escalate') {
    return { action: 'exhausted', outcome: 'escalate', escalated: true, ownsPersisted: true, ownsInMemory: true, requeued: 'exhausted' };
  }
  return {
    action: 'exhausted',
    outcome: 'fail',
    escalated: false,
    failed: settled.failed !== false,
    error: settled.error,
    exhaustionReason: settled.exhaustionReason || PROVIDER_ATTEMPTS_EXHAUSTED_REASON,
    noAlternateProvider: Boolean(settled.noAlternateProvider),
    ownsPersisted: true,
    ownsInMemory: true,
    requeued: 'exhausted',
  };
}

/** Begin and settle in one step, for callers with no child or worktree to wait for. */
export function handleOwnedExecutionTimeout({ executionContract, ...spec } = {}) {
  return settleOwnedExecutionTimeout(beginOwnedExecutionTimeout({ executionContract, ...spec }), spec);
}

export const ASSIGNED_WORKTREE_PLAN_RULE = 'GIT: if this work runs in an assigned task worktree, commit directly on that assigned branch. Do NOT create a separate feature branch inside the worktree, and do not tell implementers to.';

/** Initial dispatch and consult resume share this so the assigned-branch rule is not dropped. */
export function consultResumeExecutionPrompt(taskContext, worktreeInfo, { verbatim = false, advice = '' } = {}) {
  const base = verbatim
    ? prependAssignedWorktreeBranch(taskContext, worktreeInfo)
    : buildAssignedWorktreeExecutionPrompt(taskContext, worktreeInfo);
  return advice ? `${base}${advice}` : base;
}

function getTraceId(span) {
  const traceId = span?.spanContext?.().traceId;
  if (!traceId || /^0+$/.test(traceId)) return null;
  return traceId;
}

function normalizeSuggestedRole(role) {
  if (!role) return null;
  const normalized = String(role).trim().toLowerCase();
  if (normalized === 'executor') return 'implementer';
  return normalized;
}

/**
 * Returns true if an agent with agentRole can handle a subtask with the given
 * suggestedRole. Governs the pull model's work eligibility check in
 * seekAndExecute, and the role-pause tracker's notion of "an agent capable of
 * this role" (orchestrator.js) — module-scope + exported so both consumers
 * share ONE compatibility matrix instead of drifting copies.
 *
 * developer  → implementer / developer / researcher subtasks
 * reviewer   → reviewer ONLY (an architect restricted to review — operator ruling 2026-08-15)
 * architect  → architect / strategist / reviewer / researcher + implementer fallback
 * governor   → never picks up regular work
 * no role    → generalist: handles ANY suggested role. Roles are opt-in
 *              specialization — a fresh wizard-seeded roster has no roles
 *              at all, and restricting role-less agents to implementer
 *              work silently deadlocked every first-run campaign the
 *              moment the planner emitted a reviewer or architect subtask.
 */
export function canRoleHandleSuggestedRole(agentRole, neededRole) {
  neededRole = normalizeSuggestedRole(neededRole);
  if (agentRole === 'governor') return false;
  if (!neededRole) return true;
  switch (agentRole) {
    case 'developer':
      return ['implementer', 'developer', 'researcher'].includes(neededRole);
    case 'reviewer':
      return neededRole === 'reviewer';
    case 'architect':
      return ['architect', 'strategist', 'reviewer', 'researcher', 'implementer', 'developer'].includes(neededRole);
    default:
      // Explicit unknown role strings still restrict to implementer-class
      // work; a truly role-less agent is a generalist.
      return agentRole
        ? ['implementer', 'developer', 'researcher'].includes(neededRole)
        : true;
  }
}

const execFileAsync = promisify(execFile);

/**
 * Run deterministic functional checks after a task commits.
 * Detects broken links, unreachable endpoints, and syntax errors based on changed files.
 * Returns an array of failure objects: { file, issue, severity }.
 * Called before the LLM reviewer — failures are pre-seeded into the audit prompt.
 */
export async function runFunctionalChecks(diffStat, projectDir, port) {
  const failures = [];

  const changedFiles = (diffStat || '').split('\n')
    .map(line => line.trim().split('|')[0]?.trim())
    .filter(Boolean);

  if (!changedFiles.length) return failures;

  const base = `http://localhost:${port}`;

  // ── HTML linked resource check ──────────────────────────────
  // For any modified HTML file, verify every <link href> and <script src> returns HTTP 200.
  const htmlFiles = changedFiles.filter(f => f.endsWith('.html'));
  for (const htmlFile of htmlFiles) {
    const fullPath = join(projectDir, htmlFile);
    if (!existsSync(fullPath)) continue;
    try {
      const html = readFileSync(fullPath, 'utf-8');
      const refs = [
        ...html.matchAll(/href="(css\/[^"?#]+)"/g),
        ...html.matchAll(/src="(js\/[^"?#]+)"/g),
      ].map(m => m[1]);
      for (const ref of refs) {
        // A stray `const preDispatchSnapshot = taskManager.snapshotTaskState(
        // projectId, taskId);` used to stand here. None of taskManager,
        // projectId or taskId exist in runFunctionalChecks -- it is a paste
        // from the dispatch path, where the real one lives (guarded, ~line
        // 2236) -- and the const was never read.
        //
        // It threw ReferenceError on the FIRST iteration, and the enclosing
        // `catch { /* unreadable */ }` swallowed it as an unreadable file. So
        // this check performed zero fetches and reported zero failures for
        // every modified HTML file: a UI shipping broken css/ or js/ links
        // passed validation clean. Verified with a structural repro before
        // removing it.
        try {
          const r = await fetch(`${base}/${ref}`, { signal: AbortSignal.timeout(5000) });
          if (!r.ok) {
            failures.push({ file: htmlFile, issue: `Linked resource /${ref} returns HTTP ${r.status} — file missing or server not serving it`, severity: 'critical' });
          }
        } catch (e) {
          failures.push({ file: htmlFile, issue: `Linked resource /${ref} unreachable: ${e.message}`, severity: 'critical' });
        }
      }
    } catch { /* unreadable */ }
  }

  // ── API health check ────────────────────────────────────────
  // If api.js or server files changed, verify /api/health responds.
  const touchedServer = changedFiles.some(f => /api\.js|server\.js|orchestrator\.js/.test(f));
  if (touchedServer) {
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) {
        failures.push({ file: 'api.js', issue: `/api/health returned HTTP ${r.status} after changes`, severity: 'critical' });
      }
    } catch (e) {
      failures.push({ file: 'api.js', issue: `/api/health unreachable after changes: ${e.message}`, severity: 'critical' });
    }
  }

  // ── JS syntax check ─────────────────────────────────────────
  // node --check is fast and catches parse errors the diff might miss.
  const jsFiles = changedFiles.filter(f => f.endsWith('.js') && existsSync(join(projectDir, f)));
  const syntaxResults = await Promise.all(jsFiles.map(async (jsFile) => {
    try {
      await execFileAsync('node', ['--check', join(projectDir, jsFile)], { encoding: 'utf8' });
      return null;
    } catch (e) {
      const msg = (e.stderr?.toString() || e.message || '').split('\n')[0];
      return { file: jsFile, issue: `Syntax error: ${msg}`, severity: 'critical' };
    }
  }));
  for (const failure of syntaxResults) {
    if (failure) failures.push(failure);
  }

  return failures;
}

/**
 * True when a failed subtask row represents historical terminalization noise
 * rather than an unresolved failure: either auto-terminalized when its parent
 * task moved to a terminal status (`src/tasks.js` writes `Auto-terminalized:
 * parent task marked ...`), or explicitly marked superseded by a replan.
 */
export function isSupersededOrAutoTerminalized(st) {
  if (!st || st.status !== 'failed') return false;
  if (typeof st.error === 'string' && st.error.trimStart().startsWith('Auto-terminalized:')) {
    return true;
  }
  return Boolean(st.superseded || st.supersededBy || st.meta?.superseded || st.meta?.supersededBy);
}

/**
 * Done-criteria completeness gate (#79). Deterministic proxies for "the work
 * this task promised did not actually happen", applied on the NON-audited
 * promote path (audited tasks get the LLM reviewer + functional pre-checks).
 *
 * Measured motivation: 55.7% of completed tasks (63% of the most recent 200)
 * did not satisfy their own doneCriteria — and no check existed anywhere.
 * This gate cannot judge criteria semantically; it blocks the two shapes
 * that are never legitimate for a criteria-bearing task:
 *   - zero of its subtasks succeeded (0/M), or
 *   - it fell short of its own plan by 3+ subtasks (a chopped run).
 *
 * Audit subtasks and historical auto-terminalized / pre-replan superseded
 * failed rows are excluded from `total - done`.
 *
 * Returns { block: boolean, reason: string|null }. Pure — exported for tests.
 */
export function evaluateDoneCriteriaGate(task) {
  if (!task?.doneCriteria || typeof task.doneCriteria !== 'string' || !task.doneCriteria.trim()) {
    return { block: false, reason: null };
  }
  const subtasks = (task.subtasks || []).filter(
    st => !st?.meta?.auditTask && !isSupersededOrAutoTerminalized(st)
  );
  const total = subtasks.length;
  if (total === 0) return { block: false, reason: null };
  const done = subtasks.filter(st => st.status === 'done').length;
  if (done === 0) {
    return { block: true, reason: `done-criteria-gate: 0/${total} subtasks succeeded` };
  }
  if (total - done >= 3) {
    return { block: true, reason: `done-criteria-gate: only ${done}/${total} subtasks succeeded (short by ${total - done})` };
  }
  return { block: false, reason: null };
}

/**
 * Extract top-level balanced {...} or [...] blocks from mixed prose+JSON
 * text in a single linear pass (string-aware, escape-aware). Replaces the
 * previous lazy-regex extraction, whose stacked [\s\S]*? groups backtracked
 * super-linearly on adversarial reviewer output.
 */
export function extractBalancedBlocks(text, open, close, maxBlocks = 8) {
  const blocks = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length && blocks.length < maxBlocks; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { if (depth > 0) inStr = true; continue; }
    if (ch === open) { if (depth === 0) start = i; depth++; }
    else if (ch === close && depth > 0 && --depth === 0) blocks.push(text.slice(start, i + 1));
  }
  return blocks;
}

/** Verdict statuses a reviewer or audit subtask can record. */
export const REVIEW_VERDICT_STATUSES = Object.freeze(['approved', 'rejected', 'commented']);
const REVIEW_STATUS_RE = /"(?:status|verdict)"\s*:\s*"(approved|pass|passed|rejected|fail|failed|commented)"/i;

function normalizeReviewVerdictToken(token) {
  if (typeof token !== 'string') return null;
  const lower = token.trim().toLowerCase();
  if (lower === 'approved' || lower === 'pass' || lower === 'passed') return 'approved';
  if (lower === 'rejected' || lower === 'fail' || lower === 'failed') return 'rejected';
  if (lower === 'commented') return 'commented';
  return null;
}

function normalizeReviewFinding(f) {
  if (!f || typeof f !== 'object') return null;
  return {
    severity: f.severity || 'moderate',
    file: f.file || null,
    line: f.line || null,
    issue: f.issue || f.description || String(f),
    fix: f.fix || f.suggestion || null,
  };
}

// Tier 2 categories that mean "could not classify", not "is a control path".
const UNCLASSIFIED_PATH_CATEGORIES = new Set(['invalid_path', 'ambiguous_path', 'unmapped_path']);
const OPERATOR_AUTHORITY_RE = /^(?:(?:an|the|explicit)\s+)?operator(?:[\s_-]+(?:approval|authori[sz]ation|authority|promotion|merge|sign-?off))?(?:\s+required)?$/i;
const AUTHORIZATION_ITEM_FIELDS = new Set(['file', 'authority', 'reason']);
const FINDING_FIELDS = new Set(['severity', 'line', 'issue', 'description', 'fix', 'suggestion']);
// Wording that says there is NO defect; removed before looking for one.
const NON_DEFECT_TEXT_RE = new RegExp([
  String.raw`\b(?:no|zero|without)\s+(?:(?:any|known|open|code|quality|functional|remaining)\s+)*(?:bugs?|defects?|errors?|failures?|regressions?|issues?|problems?)\b(?=\s*(?:$|[.,;:)]|and\b|remain|(?:were\s+|was\s+)?found\b))`,
  String.raw`\bbug[\s-]?fix(?:es)?\b`,
  String.raw`\bregression[\s-]tests?\b`,
  String.raw`\bfail(?:s|ed|ing)?[\s-]+closed\b`,
].join('|'), 'gi');
const DEFECT_TEXT_RE = new RegExp([
  String.raw`\b(?:bugs?|buggy|defects?|defective|broken|breaks|incorrect(?:ly)?|wrong(?:ly)?|incomplete|regress(?:es|ed|ions?)|crash(?:es|ed|ing)?|leaks?|vulnerab\w*|insecure|errors?|issues?|problems?|throws|fail(?:s|ed|ing|ures?)?|race condition|off[\s-]by[\s-]one)\b`,
  String.raw`\b(?:does|do|did|is|are|will)(?:\s+not|n['\u2019]t)\s+(?:work|handle|check|validate|reject|return|cover)`,
  String.raw`\b(?:must|needs?\s+to|should|has\s+to)\s+be\s+(?:fixed|corrected|changed|rewritten|repaired)\b`,
  String.raw`\b(?:needs?|requires?)\s+(?:a\s+)?(?:fix|fixing|repair|rework|correction)\b`,
  String.raw`\bshould\s+(?:not\s+)?(?:return|check|use|handle|reject|validate|call|throw)\b`,
  String.raw`\b(?:no|missing|lacks?|without)\s+(?:\w+\s+){0,3}(?:tests?|coverage|validation)\b`,
].join('|'), 'i');

function describesDefect(text) {
  // Checked before stripping too: "no regression test" is a gap, not a denial.
  return /\b(?:no|missing|lacks?|without)\s+(?:\w+\s+){0,3}regression[\s-]tests?\b/i.test(text)
    || DEFECT_TEXT_RE.test(text.replace(NON_DEFECT_TEXT_RE, ' '));
}

/**
 * Validate the authorization items of a review: permissions the approved code
 * still needs before it can merge, kept apart from quality findings (D06/A13).
 *
 * An item is `{ file, authority, reason? }`. `file` must be a repo-relative
 * protected control path under the shared blast-radius classifier (a path it
 * merely cannot map does not count), and `authority` must name the operator.
 * Finding-shaped fields and defect wording are refused, so a defect has to be
 * reported as a finding. The wording check is a heuristic: a paraphrase can
 * pass it, which is why the item keeps its reason for the operator to read.
 *
 * Any error invalidates the whole list. Pure.
 *
 * @param {unknown} items
 * @returns {{ valid: boolean, items: Array, errors: string[] }}
 */
export function validateReviewAuthorizationItems(items) {
  if (!Array.isArray(items)) return { valid: false, items: [], errors: ['authorization_items_not_array'] };
  const errors = [];
  items.forEach((item, i) => {
    const fail = code => errors.push(`${code}[${i}]`);
    if (!item || typeof item !== 'object' || Array.isArray(item)) { fail('malformed_authorization_item'); return; }
    const { file, authority, reason } = item;
    if (typeof file !== 'string' || !file.trim()) {
      fail('missing_file');
    } else {
      const [path] = classifyBlastRadius([file]).pathResults;
      if (path.tier !== 2 || UNCLASSIFIED_PATH_CATEGORIES.has(path.category)) fail('not_protected_control_path');
    }
    if (typeof authority !== 'string' || !authority.trim()) fail('missing_operator_authority');
    else if (!OPERATOR_AUTHORITY_RE.test(authority.trim())) fail('authority_not_operator');
    if (reason !== undefined && reason !== null && typeof reason !== 'string') fail('malformed_reason');
    const extraFields = Object.keys(item).filter(key => !AUTHORIZATION_ITEM_FIELDS.has(key));
    if (extraFields.some(key => FINDING_FIELDS.has(key))
        || [authority, reason].some(text => typeof text === 'string' && describesDefect(text))) {
      fail('defect_disguised_as_authorization');
    } else if (extraFields.length > 0) {
      fail('unexpected_field');
    }
  });
  return { valid: errors.length === 0, items, errors };
}

/**
 * Authorization fields for parsed feedback; empty when the review has none, so
 * an ordinary review keeps its shape. Items are returned even when invalid:
 * a caller must check authorizationErrors, never infer "nothing required".
 */
function authorizationFeedback(values, extraErrors = []) {
  const present = values.filter(value => value !== undefined && value !== null);
  if (present.length === 0 && extraErrors.length === 0) return {};
  const results = present.map(validateReviewAuthorizationItems);
  return {
    authorizationItems: results.flatMap(result => result.items),
    authorizationErrors: [...results.flatMap(result => result.errors), ...extraErrors],
  };
}

/**
 * Recover the authorization list from a review cut by the result cap. `rest`
 * is the text without the list, so its items are not read as findings. A list
 * that was itself cut is an error: the lost part may be what mattered.
 */
function recoverTruncatedAuthorization(response) {
  const key = /"authorization(?:Items)?"\s*:\s*/.exec(response);
  if (!key) return { fields: {}, rest: response, cutAt: response.length };
  const valueAt = key.index + key[0].length;
  const [list] = response[valueAt] === '['
    ? extractBalancedBlocks(response.slice(valueAt), '[', ']', 1) : [];
  if (list) {
    try {
      return {
        fields: authorizationFeedback([JSON.parse(list)]),
        rest: response.slice(0, key.index) + response.slice(valueAt + list.length),
        cutAt: key.index,
      };
    } catch { /* not a readable list — treated as cut */ }
  }
  return {
    fields: authorizationFeedback([], ['authorization_items_truncated']),
    rest: response.slice(0, key.index),
    cutAt: key.index,
  };
}

/**
 * Parse structured ReviewFeedback from a reviewer's response.
 * Expected format: { status|verdict: 'approved'|'pass'|'passed'|'rejected'|'fail'|'failed'|'commented', findings: [...], summary: '...' }
 * Returns null if no structured feedback is found.
 *
 * An optional `authorizationItems` (alias `authorization`) list is returned as
 * authorizationItems plus authorizationErrors, never mixed into findings; see
 * validateReviewAuthorizationItems.
 *
 * Uses string- and escape-aware brace balancing so literal braces and escaped
 * quotes inside finding/summary strings never corrupt JSON.parse. Also tolerant
 * to truncation: subtask results are stored capped, so the top-level object is
 * often cut mid-findings. When the balanced object no longer parses, the status
 * still comes from the (early) status/verdict field and every finding that is
 * itself a complete object survives.
 */
export function parseReviewFeedback(response) {
  if (!response || typeof response !== 'string') return null;

  const statusMatch = response.match(REVIEW_STATUS_RE);
  if (!statusMatch) return null;

  const start = response.lastIndexOf('{', statusMatch.index);
  if (start === -1) return null;

  // Balance braces (string- and escape-aware) to find the complete JSON object.
  // Walking enclosing '{' positions and keeping the outermost valid verdict
  // object lets valid objects where "findings" appears before "status"/"verdict"
  // parse intact while never letting a nested finding block override the outer
  // verdict field.
  let outerVerdict = null;
  for (let pos = start, attempts = 0; pos !== -1 && attempts < 64; pos = pos === 0 ? -1 : response.lastIndexOf('{', pos - 1), attempts++) {
    const [balanced] = extractBalancedBlocks(response.slice(pos), '{', '}', 1);
    if (!balanced) continue;
    if (pos + balanced.length <= statusMatch.index) continue;
    try {
      const parsed = JSON.parse(balanced);
      const status = normalizeReviewVerdictToken(parsed.status) || normalizeReviewVerdictToken(parsed.verdict);
      if (status) {
        outerVerdict = {
          status,
          findings: Array.isArray(parsed.findings) ? parsed.findings.map(normalizeReviewFinding).filter(Boolean) : [],
          summary: parsed.summary || '',
          ...(parsed.verification ? { verification: parsed.verification } : {}),
          ...authorizationFeedback([parsed.authorizationItems, parsed.authorization]),
        };
      }
    } catch { /* fall through to enclosing block or the tolerant path */ }
  }
  if (outerVerdict) return outerVerdict;

  // Truncated top-level object: recover status, summary and whole findings.
  // Scan INSIDE the findings array: started at the outer '{' the scan never
  // reaches depth 0 (the cut object never closes) and recovers nothing. Each
  // finding is a top-level block of the array slice, so every complete
  // finding before the cut survives and only the cut one is dropped.
  const authorization = recoverTruncatedAuthorization(response);
  // The removed list may precede `start`, which would shift it past the findings.
  const scanFrom = Math.min(start, authorization.cutAt);
  const findingsKey = authorization.rest.indexOf('"findings"', scanFrom);
  const findingsOpen = findingsKey === -1 ? -1 : authorization.rest.indexOf('[', findingsKey);
  const findings = [];
  for (const block of extractBalancedBlocks(authorization.rest.slice(findingsOpen === -1 ? scanFrom : findingsOpen + 1), '{', '}', 100)) {
    if (!block.includes('"issue"') && !block.includes('"description"')) continue;
    try {
      const finding = normalizeReviewFinding(JSON.parse(block));
      if (finding) findings.push(finding);
    } catch { /* incomplete finding — cut by the same truncation */ }
  }
  const summaryMatch = response.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  let summary = summaryMatch ? summaryMatch[1] : '';
  try { summary = JSON.parse(`"${summary}"`); } catch { /* keep the raw capture */ }
  const status = normalizeReviewVerdictToken(statusMatch[1]);
  return status ? { status, findings, summary, ...authorization.fields } : null;
}

/**
 * Test whether a reviewer-cited path exists and return the path a fix
 * subtask should name.
 *
 * The roots (base project checkout plus each task worktree) are used ONLY to
 * test existence: a fix agent runs in its own isolated worktree, so the
 * finding keeps its repo-relative path. A relative path is kept verbatim; an
 * absolute path inside a root is converted back to that root's relative path
 * (a reviewer citing its worktree copy); an absolute path outside every root
 * is kept as cited and only found when it exists as given.
 *
 * @returns {{ path: string|null, found: boolean }}
 */
export function resolveReviewFindingPath(file, searchRoots = []) {
  if (!file || typeof file !== 'string') return { path: null, found: false };
  const trimmed = file.trim();
  if (!trimmed) return { path: null, found: false };
  if (!isAbsolute(trimmed)) {
    return { path: trimmed, found: searchRoots.some(root => existsSync(join(root, trimmed))) };
  }
  if (existsSync(trimmed)) {
    // Longest matching root: a worktree nested under the checkout wins.
    const root = searchRoots
      .filter(r => trimmed === r || trimmed.startsWith(r.endsWith('/') ? r : `${r}/`))
      .sort((a, b) => b.length - a.length)[0];
    return { path: root ? relative(root, trimmed).split(sep).join('/') : trimmed, found: true };
  }
  return { path: trimmed, found: false };
}

/**
 * Decide which findings of a REJECTED review are actionable. Pure and
 * exported for direct testing (same pattern as evaluateRecoveryPromotion).
 *
 * - blocker findings pass through untouched (external dependency escalation);
 * - a finding whose file resolves under no search root is discarded as a
 *   reviewer hallucination; a finding that resolves keeps a repo-relative
 *   file (see resolveReviewFindingPath), so cycle-over-cycle deduplication
 *   compares like with like and the fix agent is never pointed at the shared
 *   checkout or another attempt's worktree;
 * - a finding identical to one from an earlier fix cycle is discarded;
 * - a rejected verdict NEVER collapses to zero findings: when everything was
 *   discarded, one critical finding carrying the reviewer's summary and the
 *   discarded paths is synthesized, so the rejection still creates fix work.
 *
 * @param {Array<Object>} findings - raw findings from the structured feedback
 * @param {Object} [opts]
 * @param {string[]} [opts.searchRoots] - directories a finding path may live in
 * @param {Array<Object>} [opts.previousFindings] - findings from earlier fix cycles
 * @param {string} [opts.summary] - reviewer summary
 * @returns {{ valid: Object[], discarded: Object[], synthesized: boolean }}
 */
/**
 * Canonical finding identity key: normalized repo-relative file path + full SHA-256
 * hash of normalized issue text (no 100-char prefix truncation collisions).
 */
export function findingCanonicalKey(finding) {
  const normFile = typeof finding?.file === 'string'
    ? finding.file.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    : '';
  const normIssue = typeof finding?.issue === 'string'
    ? finding.issue.trim().replace(/\s+/g, ' ')
    : '';
  const issueHash = createHash('sha256').update(normIssue).digest('hex');
  return `${normFile}\u0000${issueHash}`;
}

export function resolveRejectedReviewFindings(findings, { searchRoots = [], previousFindings = [], summary = '' } = {}) {
  const valid = [];
  const discarded = [];
  const seenInCurrentReview = new Set();
  for (const finding of Array.isArray(findings) ? findings : []) {
    if (!finding || typeof finding !== 'object') continue;
    if (finding.severity === 'blocker') {
      const key = findingCanonicalKey(finding);
      if (seenInCurrentReview.has(key)) { discarded.push({ ...finding }); continue; }
      seenInCurrentReview.add(key);
      valid.push({ ...finding });
      continue;
    }
    let resolved = { ...finding };
    if (finding.file) {
      const hit = resolveReviewFindingPath(finding.file, searchRoots);
      if (!hit.found) { discarded.push({ ...finding }); continue; }
      if (hit.path !== finding.file) resolved = { ...resolved, file: hit.path };
    }
    // Deduplicate ONLY within the same single review payload; recurring unresolved findings
    // across cycles MUST survive so the ledger tracks recurrence and escalates them.
    const key = findingCanonicalKey(resolved);
    if (seenInCurrentReview.has(key)) { discarded.push(resolved); continue; }
    seenInCurrentReview.add(key);
    valid.push(resolved);
  }
  let synthesized = false;
  if (valid.length === 0) {
    synthesized = true;
    const dropped = discarded
      .map(f => `${f.file || '(no file)'} — ${(f.issue || '').substring(0, 100)}`)
      .slice(0, 5);
    valid.push({
      severity: 'critical',
      file: null,
      line: null,
      issue: [
        summary || 'Reviewer rejected the work without an actionable finding.',
        dropped.length > 0 ? `Unresolved finding path(s): ${dropped.join(' | ')}` : '',
      ].filter(Boolean).join(' '),
      fix: 'Address the reviewer summary. Re-run the required verification from the task worktree and publish its evidence where the done criteria name it.',
    });
  }
  return { valid, discarded, synthesized };
}

/**
 * Reconcile an incoming rejected review's findings against the task-scoped finding ledger.
 * Pure, immutable (never mutates input findings or existing ledger rows), and idempotent
 * on `reviewSubtaskId`.
 */
export function reconcileFindingLedgerOnRejection(existingLedger, validFindings, {
  reviewSubtaskId,
  cycle = 1,
  timestamp = new Date().toISOString(),
  hasVerification = false,
} = {}) {
  const prevEntries = Array.isArray(existingLedger) ? existingLedger.map(e => ({
    ...e,
    addressedBySubtaskIds: Array.isArray(e.addressedBySubtaskIds) ? [...e.addressedBySubtaskIds] : [],
    seenReviewSubtaskIds: Array.isArray(e.seenReviewSubtaskIds) ? [...e.seenReviewSubtaskIds] : [],
  })) : [];

  // Idempotency guard: if this exact reviewSubtaskId was already applied, return existing state
  // with stamped finding clones pointing to their recorded ledgerIds.
  if (reviewSubtaskId && prevEntries.some(e => e.seenReviewSubtaskIds.includes(reviewSubtaskId))) {
    const byKey = new Map(prevEntries.map(e => [e.key, e]));
    const stamped = (validFindings || []).map((f, idx) => {
      const match = byKey.get(findingCanonicalKey(f));
      return {
        ...f,
        ...(match ? { ledgerId: match.ledgerId, recurrenceCount: match.recurrenceCount } : {}),
        findingId: `${reviewSubtaskId}:f${idx + 1}`,
      };
    });
    return { ledger: prevEntries, stampedFindings: stamped, idempotent: true };
  }

  let maxNum = 0;
  for (const e of prevEntries) {
    const m = /^L(\d+)$/.exec(String(e.ledgerId || ''));
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  const byKey = new Map(prevEntries.map(e => [e.key, e]));
  const seenLedgerIds = new Set();
  const stampedFindings = [];

  (validFindings || []).forEach((finding, index) => {
    const key = findingCanonicalKey(finding);
    const occurrenceId = `${reviewSubtaskId || `cycle_${cycle}`}:f${index + 1}`;
    const existing = byKey.get(key);
    let ledgerEntry;
    if (existing) {
      existing.status = (existing.status === 'resolved' || existing.status === 'pending_verification') ? 'reopened' : 'open';
      existing.recurrenceCount = (existing.recurrenceCount || 1) + 1;
      existing.lastSeenCycle = cycle;
      existing.lastReviewSubtaskId = reviewSubtaskId || existing.lastReviewSubtaskId || null;
      existing.lastOccurrenceId = occurrenceId;
      existing.carriedForward = false;
      existing.severity = finding.severity || existing.severity;
      if (finding.line != null) existing.line = finding.line;
      if (finding.fix || finding.suggestion) existing.fix = finding.fix || finding.suggestion;
      if (finding.issue) existing.issue = finding.issue;
      existing.updatedAt = timestamp;
      if (reviewSubtaskId && !existing.seenReviewSubtaskIds.includes(reviewSubtaskId)) {
        existing.seenReviewSubtaskIds.push(reviewSubtaskId);
      }
      ledgerEntry = existing;
    } else {
      maxNum += 1;
      ledgerEntry = {
        ledgerId: `L${maxNum}`,
        key,
        status: 'open',
        recurrenceCount: 1,
        firstSeenCycle: cycle,
        lastSeenCycle: cycle,
        lastReviewSubtaskId: reviewSubtaskId || null,
        lastOccurrenceId: occurrenceId,
        carriedForward: false,
        severity: finding.severity || 'moderate',
        file: finding.file ?? null,
        line: finding.line ?? null,
        issue: finding.issue || '',
        fix: finding.fix || finding.suggestion || '',
        addressedBySubtaskIds: [],
        seenReviewSubtaskIds: reviewSubtaskId ? [reviewSubtaskId] : [],
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      prevEntries.push(ledgerEntry);
      byKey.set(key, ledgerEntry);
    }
    seenLedgerIds.add(ledgerEntry.ledgerId);
    stampedFindings.push({
      ...finding,
      ledgerId: ledgerEntry.ledgerId,
      findingId: occurrenceId,
      recurrenceCount: ledgerEntry.recurrenceCount,
    });
  });

  // Explicit state transitions for previously tracked entries omitted from this rejection:
  // - pending_verification -> resolved ONLY if this review carried valid verification evidence;
  // - unaddressed open/reopened -> stay open with carriedForward: true.
  for (const entry of prevEntries) {
    if (seenLedgerIds.has(entry.ledgerId)) continue;
    if (entry.status === 'pending_verification' && hasVerification) {
      entry.status = 'resolved';
      entry.resolvedByReviewId = reviewSubtaskId || null;
      entry.resolvedAt = timestamp;
      entry.updatedAt = timestamp;
    } else if (entry.status === 'open' || entry.status === 'reopened') {
      entry.carriedForward = true;
    }
  }

  return { ledger: prevEntries, stampedFindings, idempotent: false };
}

/**
 * Transition ledger entries addressed by a completed fix/implementer subtask
 * from `open`/`reopened` -> `pending_verification`.
 */
export function markFindingLedgerPendingVerification(existingLedger, completedSubtask, timestamp = new Date().toISOString()) {
  if (!Array.isArray(existingLedger) || existingLedger.length === 0 || !completedSubtask) return existingLedger;
  const addressedLedgerIds = new Set();
  const addressedOccurrenceIds = new Set();
  if (Array.isArray(completedSubtask.meta?.addressedFindingIds)) {
    for (const id of completedSubtask.meta.addressedFindingIds) {
      if (typeof id === 'string' && id.trim()) addressedLedgerIds.add(id.trim());
    }
  }
  const rf = completedSubtask.meta?.reviewFinding;
  if (rf?.ledgerId) addressedLedgerIds.add(String(rf.ledgerId));
  if (rf?.findingId) addressedOccurrenceIds.add(String(rf.findingId));
  if (addressedLedgerIds.size === 0 && addressedOccurrenceIds.size === 0) return existingLedger;

  let changed = false;
  const next = existingLedger.map((entry) => {
    const hit = addressedLedgerIds.has(entry.ledgerId)
      || (entry.lastOccurrenceId && addressedOccurrenceIds.has(entry.lastOccurrenceId));
    if (!hit) return entry;
    const addressedBy = Array.isArray(entry.addressedBySubtaskIds) ? [...entry.addressedBySubtaskIds] : [];
    if (completedSubtask.id && !addressedBy.includes(completedSubtask.id)) addressedBy.push(completedSubtask.id);
    if (entry.status === 'open' || entry.status === 'reopened') {
      changed = true;
      return {
        ...entry,
        status: 'pending_verification',
        carriedForward: false,
        addressedBySubtaskIds: addressedBy,
        updatedAt: timestamp,
      };
    }
    if (addressedBy.length !== (entry.addressedBySubtaskIds?.length || 0)) {
      changed = true;
      return { ...entry, addressedBySubtaskIds: addressedBy, updatedAt: timestamp };
    }
    return entry;
  });
  return changed ? next : existingLedger;
}

/**
 * Resolve pending_verification (and on verified approval, open/reopened) entries when
 * a qualifying independent review passes with valid verification evidence.
 */
export function reconcileFindingLedgerOnApproval(existingLedger, {
  reviewSubtaskId,
  hasVerification = false,
  timestamp = new Date().toISOString(),
} = {}) {
  if (!Array.isArray(existingLedger) || existingLedger.length === 0 || !hasVerification) return existingLedger;
  let changed = false;
  const next = existingLedger.map((entry) => {
    if (entry.status === 'resolved') return entry;
    changed = true;
    return {
      ...entry,
      status: 'resolved',
      carriedForward: false,
      resolvedByReviewId: reviewSubtaskId || null,
      resolvedAt: timestamp,
      updatedAt: timestamp,
    };
  });
  return changed ? next : existingLedger;
}

/**
 * Bound a structured reviewFeedbackHistory entry to <= 32 KiB UTF-8 bytes with an
 * explicit `truncated: boolean` marker instead of silently slicing raw JSON mid-object.
 */
const MAX_VERDICT_HISTORY_BYTES = 32 * 1024;
export function boundReviewFeedbackEntry(entry) {
  const base = { ...entry, truncated: false };
  if (Buffer.byteLength(JSON.stringify(base), 'utf8') <= MAX_VERDICT_HISTORY_BYTES) {
    return base;
  }
  const findings = Array.isArray(base.findings) ? base.findings.map(f => ({ ...f })) : [];
  const bounded = {
    ...base,
    summary: typeof base.summary === 'string' ? base.summary.slice(0, 2000) : '',
    findings,
    truncated: true,
  };
  // Trim individual finding verbose fields first, then drop tail findings only if still > 32 KiB.
  for (const f of bounded.findings) {
    if (typeof f.issue === 'string' && f.issue.length > 600) f.issue = f.issue.slice(0, 600) + '…';
    if (typeof f.fix === 'string' && f.fix.length > 600) f.fix = f.fix.slice(0, 600) + '…';
    if (typeof f.suggestion === 'string' && f.suggestion.length > 600) f.suggestion = f.suggestion.slice(0, 600) + '…';
  }
  while (bounded.findings.length > 1 && Buffer.byteLength(JSON.stringify(bounded), 'utf8') > MAX_VERDICT_HISTORY_BYTES) {
    bounded.findings.pop();
  }
  if (Buffer.byteLength(JSON.stringify(bounded), 'utf8') > MAX_VERDICT_HISTORY_BYTES && typeof bounded.summary === 'string') {
    bounded.summary = bounded.summary.slice(0, 500) + '…';
  }
  return bounded;
}

/**
 * Build a clean human-readable result summary for parsed review rows so `st.result`
 * is never broken mid-JSON at char 1000 while full findings live in `reviewFeedbackHistory`.
 */
export function formatParsedReviewResultSummary(status, reviewFeedback, stampedFindings = []) {
  const verdictLabel = String(status || reviewFeedback?.status || 'commented').toUpperCase();
  const findings = stampedFindings.length > 0
    ? stampedFindings
    : (Array.isArray(reviewFeedback?.findings) ? reviewFeedback.findings : []);
  const summary = typeof reviewFeedback?.summary === 'string' ? reviewFeedback.summary.trim() : '';
  if (findings.length === 0) {
    const ver = reviewFeedback?.verification;
    const verText = ver?.check ? ` [verified: ${String(ver.check).slice(0, 140)}]` : '';
    const line = `Verdict: ${verdictLabel}${verText}${summary ? ` — ${summary}` : ''}`;
    return line.length > 980 ? line.slice(0, 977) + '...' : line;
  }
  const counts = {};
  for (const f of findings) {
    const sev = String(f?.severity || 'moderate').toLowerCase();
    counts[sev] = (counts[sev] || 0) + 1;
  }
  const sevBreakdown = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ');
  const ids = findings.map(f => f?.ledgerId || f?.findingId).filter(Boolean);
  const idPart = ids.length > 0 ? ` — ${ids.slice(0, 8).join(', ')}${ids.length > 8 ? ` (+${ids.length - 8} more)` : ''}` : '';
  const line = `Verdict: ${verdictLabel} (${findings.length} finding${findings.length === 1 ? '' : 's'}: ${sevBreakdown})${idPart}${summary ? ` — ${summary}` : ''}`;
  return line.length > 980 ? line.slice(0, 977) + '...' : line;
}

const NON_VERDICT_FAIL_RE = new RegExp([
  // Negations: "no FAIL", "no remaining FAIL", "without any FAIL", "zero FAIL"
  String.raw`\b(?:no|zero|without)\s+(?:any\s+|further\s+|remaining\s+|new\s+|more\s+)?fail(?:ed|s|ures?)?\b`,
  // Remediated/resolved references: "fixed the FAIL cycle", "resolved FAIL", "addressed the previous FAIL"
  String.raw`\b(?:fix(?:ed|es|ing)?|resolv(?:ed|es|ing)?|address(?:ed|es|ing)?|clear(?:ed|s|ing)?|eliminat(?:ed|es|ing)?|remediat(?:ed|es|ing)?|recover(?:ed|s|ing)?\s+from)\s+(?:(?:the|a|an|all|any|that|this|prior|previous|earlier|old|last)\s+){0,3}fail(?:ed|s|ures?)?(?:\s+cycle)?\b`,
  // Passive remediations: "the FAIL cycle is now fixed", "FAIL was resolved"
  String.raw`\bfail(?:ed|s|ures?)?(?:\s+cycle)?\s+(?:is|was|has\s+been|are|were)\s+(?:now\s+)?(?:fixed|resolved|addressed|cleared|eliminated|remediated|closed|gone)\b`,
  // Historical references: "previous FAIL", "prior FAIL", "earlier FAIL"
  String.raw`\b(?:prior|previous|earlier|old|former|original|initial)\s+fail(?:ed|s|ures?)?(?:\s+cycle)?\b`,
].join('|'), 'gi');

const EXPLICIT_VERDICT_WORD_RE = /(?:^|\n)\s*(?:[*_#>`-]+\s*)*(?:verdict|status|review|result)(?:[*_`]+)?\s*[:=\u2014\u2013-]\s*(?:[*_`]+)?(approved|pass|passed|rejected|fail|failed|commented)(?:[*_`]+)?\b/i;
const STANDALONE_FAIL_RE = /(?:^|\n)\s*(?:[*_#>`-]+\s*)*(?:[*_`]+)?(?:FAIL(?:[*_`]+)?(?:\s*[:\u2014\u2013.,;!?()-]|\s|$)|fail(?:[*_`]+)?(?:\s*[:\u2014\u2013]|\s*(?:\n|$)))/;
const STANDALONE_PASS_RE = /(?:^|\n)\s*(?:[*_#>`-]+\s*)*(?:[*_`]+)?(?:PASS(?:[*_`]+)?(?:\s*[:\u2014\u2013.,;!?()-]|\s|$)|pass(?:[*_`]+)?(?:\s*[:\u2014\u2013]|\s*(?:\n|$)))/;

/**
 * Shared prose fallback for reviewer/audit outputs that omit structured JSON.
 *
 * Returns 'approved' | 'rejected' | 'commented' | null. Tightens FAIL/PASS
 * matching so approving prose mentioning remediated or negated failures
 * (e.g. "fixed the FAIL cycle", "resolved FAIL", "no FAIL") does not flip to
 * 'rejected', while standalone FAIL/PASS verdicts still resolve.
 */
export function parseReviewVerdictProse(text) {
  if (!text || typeof text !== 'string') return null;

  const explicitMatch = text.match(EXPLICIT_VERDICT_WORD_RE);
  if (explicitMatch) {
    const normalized = normalizeReviewVerdictToken(explicitMatch[1]);
    if (normalized) return normalized;
  }

  const hasStandaloneFail = STANDALONE_FAIL_RE.test(text);
  const hasStandalonePass = STANDALONE_PASS_RE.test(text);
  if (hasStandaloneFail && !hasStandalonePass) return 'rejected';
  if (hasStandalonePass && !hasStandaloneFail) return 'approved';

  const cleaned = text.replace(NON_VERDICT_FAIL_RE, ' ');
  const hasFail = /\bFAIL\b/i.test(cleaned);
  const hasPass = /\bPASS\b/i.test(cleaned.replace(/\b[Pp]ass\s+\d+\b/g, ' '));
  if (hasFail && !hasPass) return 'rejected';
  if (hasPass) return 'approved';
  return null;
}

/**
 * Settle a review that carries authorization items, before it is recorded.
 * Findings, and defects worded as authorization items, make it a rejection
 * whose findings are the only fix work. An approval whose items are otherwise
 * unusable is the reviewer's mistake, which no worker can fix, so it counts as
 * a missing verdict and is reviewed again. Reviews without items are unchanged.
 *
 * `authorizationRequirement` is stored on the row because the stored result
 * text is capped and can lose the list.
 */
function settleReviewAuthorization(feedback, status) {
  const items = feedback?.authorizationItems || [];
  const errors = feedback?.authorizationErrors || [];
  if (items.length === 0 && errors.length === 0) return { feedback, status };
  const disguised = items.filter(item => validateReviewAuthorizationItems([item]).errors
    .some(error => error.startsWith('defect_disguised_as_authorization')));
  const findings = [...feedback.findings, ...disguised.map(item => normalizeReviewFinding({
    ...item, issue: item.issue || item.description || item.reason || item.authority,
  }))];
  const problem = authorizationProblem(errors, findings);
  let settled = status;
  if (problem && isPassingReviewVerdict(status)) settled = findings.length > 0 ? 'rejected' : null;
  return {
    feedback: { ...feedback, findings },
    status: settled,
    authorizationRequirement: { items: validAuthorizationItems(items), problem },
  };
}

function validAuthorizationItems(items) {
  return items.filter(item => validateReviewAuthorizationItems([item]).valid);
}

function authorizationProblem(errors, findings) {
  if (errors.length > 0) return `authorization requirement invalid (${errors.join(', ')})`;
  return findings.length > 0 ? 'quality findings reported beside authorization items' : null;
}

/**
 * Authorization a finished review row asks for, or null when it asks for none.
 * `problem` is set when the row cannot count as an approval: its items are
 * invalid, or it lists quality findings beside them. Only review rows are
 * read, so a worker's output cannot set a requirement.
 */
function reviewAuthorization(st) {
  if (!st || st.status !== 'done' || !isReviewerSubtask(st)) return null;
  if (st.authorizationRequirement) return st.authorizationRequirement;
  const text = typeof st.result === 'string' ? st.result : (st.result?.text ?? '');
  if (typeof text !== 'string' || !text.includes('"authorization')) return null;
  const feedback = parseReviewFeedback(text);
  const items = feedback?.authorizationItems || [];
  const errors = feedback?.authorizationErrors || [];
  if (items.length === 0 && errors.length === 0) return null;
  return { items: validAuthorizationItems(items), problem: authorizationProblem(errors, feedback.findings) };
}

/**
 * Verdict a finished reviewer/audit subtask carries, or null when the subtask
 * is not a review. The verdict recorded at completion wins; older rows fall
 * back to parsing the (possibly capped) result text with the same prose
 * fallback the completion path uses. Returns 'unparseable' for a review whose
 * result carries no verdict at all. An approval or comment with an
 * authorization problem (see reviewAuthorization) counts as 'rejected', so it
 * cannot pass, retract another rejection, or supersede one.
 */
export function subtaskReviewVerdict(st, task = null) {
  if (!st || typeof st !== 'object') return null;
  const isReview = isReviewerSubtask(st);
  if (!isReview) return null;
  const verdict = statedReviewVerdict(st, task);
  return isPassingReviewVerdict(verdict) && reviewAuthorization(st)?.problem ? 'rejected' : verdict;
}

function statedReviewVerdict(st, task = null) {
  if (REVIEW_VERDICT_STATUSES.includes(st.verdict)) return st.verdict;
  // Recorded as unusable by settleReviewAuthorization; the text still says "approved".
  if (st.verdict === 'unparseable' && st.authorizationRequirement?.problem) return 'unparseable';
  if (task && Array.isArray(task.reviewFeedbackHistory) && st.id) {
    const hist = [...task.reviewFeedbackHistory].reverse().find(h => h && h.reviewSubtaskId === st.id);
    if (hist && REVIEW_VERDICT_STATUSES.includes(hist.status)) return hist.status;
  }
  const text = typeof st.result === 'string' ? st.result : (st.result?.text ?? '');
  const feedback = parseReviewFeedback(text);
  if (feedback?.status) return feedback.status;
  return parseReviewVerdictProse(text) || 'unparseable';
}

/**
 * Whether subtask `a` finished after subtask `b`. Completion timestamps
 * decide (the storage layer stamps every terminal row); storage position only
 * breaks a tie between rows that finished in the same millisecond.
 */
function finishedAfter(a, b, indexA, indexB) {
  const timeA = Date.parse(a.completedAt || '');
  const timeB = Date.parse(b.completedAt || '');
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) return timeA > timeB;
  return indexA > indexB;
}

// Capture the reviewer's check and observation before the stored result is
// truncated. A status word or a summary repeating the worker is not evidence.
function repairVerification(feedback) {
  if (feedback?.status !== 'approved' || feedback.findings.length) return null;
  const { check, observed } = feedback.verification || {};
  if (typeof check !== 'string' || !check.trim() || typeof observed !== 'string' || !observed.trim()) return null;
  return { check: check.trim().slice(0, 1000), observed: observed.trim().slice(0, 2000) };
}

/**
 * Whether a rejecting review row's own fix round is complete.
 *
 * Fix rows are tied to the rejection by meta.reviewOf and to their finding by
 * meta.reviewFinding.findingId. A review row that records
 * meta.expectedFindingIds (every rejection since finding identity was added)
 * is only answered when EVERY expected id has a done fix row — a missing row
 * counts against the round exactly like a failed one, so a finding whose fix
 * was never created cannot slip through on the strength of its siblings. Rows
 * without expectedFindingIds predate that and keep the earlier rule: all of
 * the tied rows that exist are done, and there is at least one.
 */
function fixRoundComplete(subtasks, review) {
  const expected = Array.isArray(review.meta?.expectedFindingIds) ? review.meta.expectedFindingIds : null;
  const fixes = subtasks.filter(fix => fix.meta?.reviewOf === review.id);
  if (expected && expected.length > 0) {
    const doneIds = new Set(fixes.filter(fix => fix.status === 'done').map(fix => fix.meta?.reviewFinding?.findingId));
    return expected.every(id => doneIds.has(id));
  }
  return fixes.length > 0 && fixes.every(fix => fix.status === 'done');
}

/**
 * Whether a review verdict counts as passing (non-blocking).
 */
function isPassingReviewVerdict(verdict) {
  return verdict === 'approved' || verdict === 'commented';
}

/**
 * Whether a later task-level audit (`later`, at index `laterIndex`) with a
 * passing verdict ran after rework/commits completed subsequent to rejection
 * `st` (at index `rejectIndex`).
 *
 * Tied fix rows (`meta.reviewOf === st.id`) are excluded from "subsequent
 * rework": when a fix round has a failed, incomplete, or missing expected row,
 * surviving done siblings from that same incomplete round must not let another
 * reviewer's approval slip through (B2 / D05 / D10).
 *
 * Accepted rework/commit evidence between `st` and `later`:
 * - A done non-reviewer work subtask not tied to `st`'s own fix round
 *   (`!isReviewerSubtask(work) && work.meta?.reviewOf !== st.id`) that
 *   finished strictly after `st` (and after every failed fix row tied to
 *   `st`) and before `later`.
 * - When `st` has no failed/incomplete/missing tied fix round, a distinct
 *   non-empty `meta.baseSha` on `later` vs `st` indicating commits landed
 *   between the rejection and the later audit.
 */
function hasReworkOrCommitAfterRejection(subtasks, st, rejectIndex, later, laterIndex) {
  const expected = Array.isArray(st.meta?.expectedFindingIds) && st.meta.expectedFindingIds.length > 0
    ? st.meta.expectedFindingIds
    : null;
  const tiedFixes = [];
  for (let k = 0; k < subtasks.length; k++) {
    const row = subtasks[k];
    if (row && row.meta?.reviewOf === st.id) tiedFixes.push({ row, index: k });
  }
  const failedTiedFixes = tiedFixes.filter(({ row }) => row.status === 'failed');
  const hasIncompleteTiedFix = tiedFixes.some(({ row }) => row.status !== 'done');
  const doneIds = new Set(
    tiedFixes
      .filter(({ row }) => row.status === 'done')
      .map(({ row }) => row.meta?.reviewFinding?.findingId)
  );
  const hasMissingExpectedFix = Boolean(expected && expected.some(id => !doneIds.has(id)));
  const hasBrokenFixRound = hasIncompleteTiedFix || hasMissingExpectedFix;

  const reworkCompletedBetween = subtasks.some((work, k) => {
    if (!work || work.status !== 'done') return false;
    if (isReviewerSubtask(work)) return false;
    if (work.meta?.reviewOf === st.id) return false;
    if (!finishedAfter(work, st, k, rejectIndex)) return false;
    if (!finishedAfter(later, work, laterIndex, k)) return false;
    return failedTiedFixes.every(({ row, index }) => finishedAfter(work, row, k, index));
  });
  if (reworkCompletedBetween) return true;

  if (!hasBrokenFixRound) {
    const rejectSha = typeof st.meta?.baseSha === 'string' && st.meta.baseSha.trim() ? st.meta.baseSha.trim() : null;
    const laterSha = typeof later.meta?.baseSha === 'string' && later.meta.baseSha.trim() ? later.meta.baseSha.trim() : null;
    if (rejectSha && laterSha && rejectSha !== laterSha) return true;
  }

  return false;
}

function canAnswerAuditMiss(miss, later, authors) {
  return !authors.has(later.assignee) || Boolean(
    miss.meta?.postFixReviewOf && miss.meta.postFixReviewOf === later.meta?.postFixReviewOf &&
    miss.meta.soloReviewerId === later.assignee && later.meta.soloReviewerId === later.assignee);
}

/**
 * Whether a finished review without a verdict blocks until it is answered: any
 * audit, and any review whose authorization items were unusable. The second
 * said "approved", so passing it would skip the operator (D06/A13).
 */
function isBlockingReviewMiss(st) {
  return subtaskReviewVerdict(st) === 'unparseable'
    && (st.meta?.auditTask === true || Boolean(reviewAuthorization(st)?.problem));
}

/**
 * Whether a later finished review with a real verdict, by an identifiable
 * non-author, answers `miss`. Only another audit answers an audit.
 */
function isReviewMissAnswered(subtasks, miss, missIndex, authors) {
  return subtasks.some((later, j) =>
    later !== miss
    && later?.status === 'done'
    && (later.meta?.auditTask === true || miss.meta?.auditTask !== true)
    && Boolean(later.assignee)
    && canAnswerAuditMiss(miss, later, authors)
    && REVIEW_VERDICT_STATUSES.includes(subtaskReviewVerdict(later))
    && finishedAfter(later, miss, j, missIndex));
}

/**
 * Review-verdict gate for a task whose audit work is complete. Pure and
 * exported for direct testing.
 *
 * A completed repair round requires a separate validation pass. Neither
 * the worker reporting success nor a comment is approval. For a rejection
 * without a completed round, the existing retraction rules still apply:
 * - the SAME reviewer retracted it: a LATER review row by that reviewer that
 *   SUCCEEDED (status done) and returned a passing verdict ('approved' or
 *   'commented'). A failed row is no retraction even when its recorded verdict
 *   says approved or commented — the attempt did not finish;
 * - a cross-provider task-level audit superseded it: a LATER task-level audit
 *   (meta.auditTask === true) with status done, an identifiable assignee, and
 *   a passing verdict ('approved' or 'commented') that ran after rework/commits
 *   completed subsequent to the rejection (and after any failed fix rows tied
 *   to it). Surviving done siblings of an incomplete tied fix round never
 *   count as subsequent rework, and a changed meta.baseSha alone only counts
 *   when the rejection has no failed/incomplete/missing tied fix round, so
 *   B2/D05/D10 remain strictly enforced.
 * A non-audit sibling reviewer's approval or comment never clears another
 * reviewer's rejection, nor does an audit that ran without subsequent rework
 * or commits.
 * An audit subtask (meta.auditTask) whose result carries no verdict is also a
 * block — an unparseable audit is not an approval. It stops blocking on its own
 * account only when a LATER audit row (meta.auditTask, status done, an
 * identifiable assignee who is not an implementation author) carries a real
 * parsed verdict; a queued, failed, unparseable, earlier or non-audit row
 * answers nothing, and a later rejection still blocks through the rejection
 * rules above. A non-audit review whose authorization items were unusable
 * blocks the same way, except that any later review can answer it.
 *
 * A non-blocking result carries `authorizationRequirement` when any finished
 * review asked for operator authority. It is the union over all review rows:
 * a later review that omits it does not clear it (A13). The gate only reports
 * the requirement; the caller must hold the merge for the operator.
 *
 * @returns {{ block: boolean, reason: string|null, authorizationRequirement?: Array }}
 */
export function evaluateReviewVerdictGate(task) {
  const subtasks = task?.subtasks || [];
  const authors = implementationWorkerIds(task);
  const rejectedBy = [];
  const authorizationProblems = [];
  let pendingRepair = null;
  const unparseable = [];
  subtasks.forEach((st, i) => {
    const verdict = subtaskReviewVerdict(st);
    if (verdict === null || isPassingReviewVerdict(verdict)) return;
    if (verdict === 'unparseable') {
      if (isBlockingReviewMiss(st) && !isReviewMissAnswered(subtasks, st, i, authors)) {
        const problem = reviewAuthorization(st)?.problem;
        unparseable.push(`@${st.assignee || st.id}${problem ? ` (${problem})` : ''}`);
      }
      return;
    }
    const reviewer = st.assignee || st.id;
    if (fixRoundComplete(subtasks, st)) {
      // Include both explicit reviewOf fix subtasks AND any replanned implementer subtasks
      // created after this rejection that address findings or modify the candidate.
      const fixes = subtasks.filter((row, idx) =>
        row.meta?.reviewOf === st.id
        || (!isReviewerSubtask(row) && Array.isArray(row.meta?.addressedFindingIds)
            && row.meta.addressedFindingIds.length > 0 && idx > i)
      );
      const currentCandidateSha = task?.meta?.candidateHeadSha || null;
      const approved = subtasks.some((audit, j) => {
        if (audit.status !== 'done' || audit.meta?.auditTask !== true ||
            !audit.assignee || audit.assignee === 'system' ||
            (authors.has(audit.assignee) && !(audit.meta.postFixReviewOf && audit.meta.soloReviewerId === audit.assignee)) ||
            subtaskReviewVerdict(audit, task) !== 'approved' || !finishedAfter(audit, st, j, i)) return false;
        const evidence = audit.meta?.verification;
        if (!evidence?.check?.trim?.() || !evidence?.observed?.trim?.()) return false;
        // Candidate SHA binding: if both task candidateHeadSha and audit reviewedCandidateSha are
        // recorded, an older review against an earlier SHA cannot approve newer commits (closes
        // the R1@A -> F1@B -> R2@B -> F2@C stale-approval bypass).
        if (currentCandidateSha && audit.meta?.reviewedCandidateSha && audit.meta.reviewedCandidateSha !== currentCandidateSha) {
          return false;
        }
        // A review already running when the last repair landed saw stale work, and any subsequent
        // non-review fix/implementer work or rejection invalidates the approval.
        const start = Date.parse(audit.startedAt || audit.claimedAt || '');
        const allFixesCovered = fixes.every(fix => fix.status === 'done' &&
          finishedAfter(audit, fix, j, subtasks.indexOf(fix)) &&
          !(start < Date.parse(fix.completedAt || '')));
        if (!allFixesCovered) return false;
        const auditCompletedMs = Date.parse(audit.completedAt || '');
        const fixSet = new Set(fixes);
        const invalidatedLater = subtasks.some((later, k) => {
          if (later === audit || later === st || fixSet.has(later)) return false;
          const isActiveNonReview = !isReviewerSubtask(later) && (later.status === 'queued' || later.status === 'executing' || later.status === 'claimed');
          if (isActiveNonReview) return true;
          if (later.status !== 'done') return false;
          const laterCompletedMs = Date.parse(later.completedAt || '');
          // Only a row with a strictly later completion timestamp (or later index when neither has
          // a timestamp) counts as invalidating work after `audit`.
          const strictlyAfterAudit = (Number.isFinite(laterCompletedMs) && Number.isFinite(auditCompletedMs))
            ? laterCompletedMs > auditCompletedMs
            : (!Number.isFinite(auditCompletedMs) && k > j);
          if (!strictlyAfterAudit) return false;
          if (!isReviewerSubtask(later)) return true;
          if (subtaskReviewVerdict(later, task) === 'rejected') return true;
          return false;
        });
        return !invalidatedLater;
      });
      if (!approved && (!pendingRepair || finishedAfter(st, pendingRepair, i, subtasks.indexOf(pendingRepair)))) {
        pendingRepair = st;
      }
      return;
    }
    const retracted = Boolean(st.assignee) && subtasks.some((later, j) =>
      later !== st
      && later.status === 'done'
      && later.assignee === reviewer
      && isPassingReviewVerdict(subtaskReviewVerdict(later))
      && finishedAfter(later, st, j, i));
    const supersededByAudit = subtasks.some((later, j) =>
      later !== st
      && later.status === 'done'
      && later.meta?.auditTask === true
      && Boolean(later.assignee)
      && later.assignee !== reviewer
      && isPassingReviewVerdict(subtaskReviewVerdict(later))
      && finishedAfter(later, st, j, i)
      && hasReworkOrCommitAfterRejection(subtasks, st, i, later, j));
    if (retracted || supersededByAudit) return;
    if (statedReviewVerdict(st) === 'rejected') rejectedBy.push(reviewer);
    else authorizationProblems.push(`@${reviewer}: ${reviewAuthorization(st).problem}`);
  });
  if (rejectedBy.length > 0) {
    return { block: true, reason: `review rejected by ${[...new Set(rejectedBy)].map(a => `@${a}`).join(', ')} — no same-reviewer retraction or superseding audit answered it` };
  }
  if (authorizationProblems.length > 0) {
    return { block: true, reason: `review approval not accepted — ${authorizationProblems.join('; ')}` };
  }
  if (unparseable.length > 0) {
    // shouldHoldReviewForMissingVerdict matches this wording to re-review instead of failing.
    return { block: true, reason: `audit verdict missing or unparseable from ${[...new Set(unparseable)].join(', ')}` };
  }
  if (pendingRepair) {
    return { block: true, postFixReviewOf: pendingRepair.id,
      reason: `repairs for ${pendingRepair.id} require a fresh verification pass` };
  }
  const requirement = new Map();
  for (const st of subtasks) {
    for (const item of reviewAuthorization(st)?.items || []) {
      requirement.set(JSON.stringify([item.file, item.authority]), item);
    }
  }
  return {
    block: false, reason: null,
    ...(requirement.size > 0 ? { authorizationRequirement: [...requirement.values()] } : {}),
  };
}

/**
 * Publish one post-dispatch `context_channel_used` record: ingest it into the
 * in-memory timeline and emit the `context:channel_used` bus event that
 * `bindTimelineIngest` persists to SQLite (the same pair context.js and
 * mcp-server.js publish). Best-effort; never blocks the dispatch path.
 *
 * @param {{ timelineStore?: object, eventBus?: object }} deps
 * @param {{ channel: string, projectId?: string, agentId?: string, taskId?: string, subtaskId?: string, sessionId?: string|null, timestamp: string }} record
 * @param {{ projectId?: string, taskId?: string, agentId?: string, campaignId?: string|null }} [correlation]
 */
export function publishContextChannelUsed(deps, record, correlation = {}) {
  const { timelineStore, eventBus } = deps || {};
  if (timelineStore?.ingest) {
    try { timelineStore.ingest('context_channel_used', record, correlation); } catch {}
  }
  if (eventBus?.emit) {
    // The persisted row reads taskId/subtaskId/agentId off the record and
    // campaignId off the correlation, so the bus event carries both.
    const event = { ...record, campaignId: correlation.campaignId ?? null };
    try { eventBus.emit('context:channel_used', event)?.catch?.(() => {}); } catch {}
  }
}

/** Snapshot `git status --porcelain` for baseline diffing. Returns null if not a git repo. */
async function captureGitBaseline(dir) {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: dir });
    return stdout.trim();
  } catch {
    return null; // not a git repo, skip
  }
}

/** Capture `git diff --stat` (staged + unstaged) for audit context. */
async function captureGitDiffStat(dir) {
  try {
    const [unstaged, staged] = await Promise.all([
      execFileAsync('git', ['diff', '--stat'], { cwd: dir }).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['diff', '--cached', '--stat'], { cwd: dir }).catch(() => ({ stdout: '' })),
    ]);
    const parts = [unstaged.stdout.trim(), staged.stdout.trim()].filter(Boolean);
    return parts.join('\n') || '(no changes)';
  } catch {
    return '(git diff --stat unavailable)';
  }
}

/** Capture truncated `git diff` (staged + unstaged) for audit context. */
async function captureGitDiff(dir, maxChars = 3000) {
  try {
    const [unstaged, staged] = await Promise.all([
      execFileAsync('git', ['diff'], { cwd: dir, maxBuffer: maxChars * 2 }).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['diff', '--cached'], { cwd: dir, maxBuffer: maxChars * 2 }).catch(() => ({ stdout: '' })),
    ]);
    let combined = [unstaged.stdout, staged.stdout].filter(Boolean).join('\n');
    if (combined.length > maxChars) {
      combined = combined.substring(0, maxChars) + '\n... (truncated)';
    }
    return combined || '(no diff)';
  } catch {
    return '(git diff unavailable)';
  }
}

/** Capture `git diff --stat HEAD~1 HEAD` — shows what the most recent commit changed. */
async function captureLastCommitDiffStat(dir) {
  try {
    const { stdout } = await execFileAsync('git', ['diff', '--stat', 'HEAD~1', 'HEAD'], { cwd: dir });
    return stdout.trim() || '(no committed changes)';
  } catch {
    return '(git diff stat unavailable)';
  }
}

/** Capture truncated `git diff HEAD~1 HEAD` — shows what the most recent commit changed. */
async function captureLastCommitDiff(dir, maxChars = 3000) {
  try {
    const { stdout } = await execFileAsync('git', ['diff', 'HEAD~1', 'HEAD'], { cwd: dir, maxBuffer: maxChars * 2 });
    let content = stdout;
    if (content.length > maxChars) content = content.substring(0, maxChars) + '\n... (truncated)';
    return content || '(no diff)';
  } catch {
    return '(git diff unavailable)';
  }
}

/**
 * Check for destructive changes — files with large net deletions.
 * Returns array of {file, insertions, deletions} for files exceeding threshold.
 * Threshold: >50 lines deleted AND deletions > 3x insertions.
 */
async function checkDestructiveChanges(dir) {
  try {
    const [unstaged, staged] = await Promise.all([
      execFileAsync('git', ['diff', '--numstat'], { cwd: dir }).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['diff', '--cached', '--numstat'], { cwd: dir }).catch(() => ({ stdout: '' })),
    ]);
    const combined = [unstaged.stdout.trim(), staged.stdout.trim()].filter(Boolean).join('\n');
    if (!combined) return [];

    // Aggregate per file (a file may appear in both staged and unstaged)
    const fileStats = new Map();
    for (const line of combined.split('\n')) {
      if (!line.trim()) continue;
      const [ins, del, file] = line.split('\t');
      if (!file || ins === '-' || del === '-') continue; // binary files
      const insertions = parseInt(ins, 10) || 0;
      const deletions = parseInt(del, 10) || 0;
      const existing = fileStats.get(file) || { file, insertions: 0, deletions: 0 };
      existing.insertions += insertions;
      existing.deletions += deletions;
      fileStats.set(file, existing);
    }

    // Flag files with destructive changes: >50 lines deleted AND deletions > 3x insertions
    const destructive = [];
    for (const stat of fileStats.values()) {
      if (stat.deletions > 50 && stat.deletions > stat.insertions * 3) {
        destructive.push(stat);
      }
    }
    return destructive;
  } catch {
    return [];
  }
}

// Runtime-state artifacts that must never be committed, regardless of any
// configurable pattern: SQLite stores and their WAL/SHM siblings, error dumps,
// and the test-db fixture directory. Structural, not operator-tunable — these
// are what fueled the commit-guard snowball (08-10/08-12 soaks).
const FORBIDDEN_COMMIT_RE = /(^|\/)test-db\/|\.(db|db-shm|db-wal|sqlite|sqlite-shm|sqlite-wal|err)$/;

export async function runCommitGuard(files, projectDir, guardConfig) {
  const guard = guardConfig;
  if (!guard.enabled) return { ok: true };

  const errors = [];

  // Zone 3 — forbidden: hard reject, independent of counts.
  const forbidden = files.filter(f => FORBIDDEN_COMMIT_RE.test(f));
  if (forbidden.length > 0) {
    errors.push(`Runtime-state artifacts must not be committed: ${forbidden.slice(0, 5).join(', ')}${forbidden.length > 5 ? ` (+${forbidden.length - 5} more)` : ''}`);
  }

  // Zone 2 — artifact paths (evidence bundles): exempt from the file-count
  // cap (bundles are born atomic; count proxies risk only for source), but
  // bounded by bytes. Oversized bundles warn first, then block.
  const artifactPaths = guard.artifactPaths || [];
  const isArtifact = (f) => artifactPaths.some(p => f.startsWith(p));
  const artifactFiles = files.filter(f => isArtifact(f) && !FORBIDDEN_COMMIT_RE.test(f));
  if (artifactFiles.length > 0 && (guard.artifactMaxBytes || guard.artifactWarnBytes)) {
    let artifactBytes = 0;
    for (const f of artifactFiles) {
      try { artifactBytes += statSync(join(projectDir, f)).size; } catch { /* deleted file — 0 bytes */ }
    }
    if (guard.artifactMaxBytes && artifactBytes > guard.artifactMaxBytes) {
      errors.push(`Artifact bundle is ${Math.round(artifactBytes / 1024)}KB (max ${Math.round(guard.artifactMaxBytes / 1024)}KB) — split the bundle or prune captures`);
    } else if (guard.artifactWarnBytes && artifactBytes > guard.artifactWarnBytes) {
      log.warn('Large artifact bundle in commit (allowed, flagging for visibility)', {
        files: artifactFiles.length, bytes: artifactBytes,
      });
    }
  }

  // Zone 1 — source: the count cap applies to everything else.
  const sourceFiles = files.filter(f => !isArtifact(f));
  if (sourceFiles.length > guard.maxFiles) {
    errors.push(`Commit touches ${sourceFiles.length} source files (max ${guard.maxFiles}; ${artifactFiles.length} artifact files exempt) — flag for human review`);
  }

  for (const pattern of guard.blockedPatterns) {
    const blocked = files.filter(f => f.toLowerCase().includes(pattern.toLowerCase()));
    if (blocked.length > 0) {
      errors.push(`Blocked files matching "${pattern}": ${blocked.join(', ')}`);
    }
  }

  if (guard.syntaxCheck) {
    const jsFiles = files.filter(f => f.endsWith('.js') || f.endsWith('.mjs'));
    for (const f of jsFiles) {
      try {
        execFileSync('node', ['--check', f], { cwd: projectDir, stdio: 'pipe' });
      } catch (e) {
        errors.push(`Syntax error in ${f}: ${e.stderr?.toString().trim() || e.message}`);
      }
    }
  }

  if (guard.auditLogDir) {
    try {
      const auditDir = join(projectDir, guard.auditLogDir);
      if (!existsSync(auditDir)) {
        const { mkdirSync } = await import('fs');
        mkdirSync(auditDir, { recursive: true });
      }
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const { stdout: diffOutput } = await execFileAsync(
        'git', ['diff', '--cached', '--stat'], { cwd: projectDir }
      );
      writeFileSync(join(auditDir, `commit-${ts}.log`), [
        `Time: ${new Date().toISOString()}`,
        `Files: ${files.join(', ')}`,
        `Count: ${files.length}`,
        diffOutput,
        '---',
      ].join('\n'));
    } catch { /* audit logging is best-effort */ }
  }

  if (errors.length > 0) {
    log.warn('Commit guard rejected commit', { errors, fileCount: files.length });
    return { ok: false, errors };
  }
  return { ok: true };
}

/** Detect files changed since baseline and commit them to the project repo. */
async function detectAndCommitProjectChanges(projectDir, projectId, task, commitConfig) {
  if (!projectDir) return [];
  // Review auto-commit writes the shared campaign checkout. Serialize it with
  // worktree integration so two finishes cannot interleave index/HEAD updates.
  return withRepoIntegrationLock(projectDir, () => commitDetectedProjectChanges(projectDir, projectId, task, commitConfig));
}

async function commitDetectedProjectChanges(projectDir, projectId, task, commitConfig) {
  try {
    const { stdout: currentStatus } = await execFileAsync(
      'git', ['status', '--porcelain'], { cwd: projectDir }
    );

    const baseline = new Set(
      (task.gitBaseline || '').split('\n').filter(Boolean)
    );

    // Strip only the trailing newline — git porcelain v1 format is `XY file`
    // where X (index status) is a space when the file is only modified in the
    // working tree (e.g. ' M filename'). A buffer-level `.trim()` would eat
    // that leading space, then per-line `.slice(3)` below chops the first
    // character of the filename ('logging_audit.jsonl' → 'ogging_audit.jsonl').
    // Operator-visible as "fatal: pathspec '...' did not match any files".
    const current = currentStatus.replace(/\n+$/, '').split('\n').filter(Boolean);
    const newChanges = current.filter(line => !baseline.has(line));

    if (newChanges.length === 0) return [];

    const files = newChanges.map(line => {
      let path = line.slice(3).trim();
      if (path.includes(' -> ')) path = path.split(' -> ').pop();
      return path;
    }).filter(f => f && !f.startsWith('.synapse/') && !f.startsWith('.synapse\\')
      && !f.match(/^\.?synapse\/projects\//));

    if (files.length === 0) return [];

    const guardResult = await runCommitGuard(files, projectDir, commitConfig?.commitGuard);
    if (!guardResult.ok) {
      log.error('Commit guard blocked agent commit', { projectId, errors: guardResult.errors });
      return [];
    }

    await execFileAsync('git', ['add', ...files], { cwd: projectDir });

    const agents = [...new Set(task.subtasks.map(s => s.assignee).filter(Boolean))];
    const msg = [
      `[task] ${task.title}`,
      '',
      task.campaignId ? `Campaign: ${task.campaignId}` : null,
      task.milestoneId ? `Milestone: ${task.milestoneId}` : null,
      `Task: ${task.id}`,
      `Agents: ${agents.join(', ')}`,
      `Subtasks: ${task.subtasks.filter(s => s.status === 'done').length}/${task.subtasks.length} complete`,
      '',
      `Files: ${files.join(', ')}`,
    ].filter(Boolean).join('\n');

    await execFileAsync('git', ['commit', '-m', msg], { cwd: projectDir });

    return files;
  } catch (err) {
    log.error('Project commit failed', { projectId, error: err.message });
    return [];
  }
}

/** Commit .synapse/ state files to the platform repo. */
async function commitSynapseState(synapseDir, projectId, task) {
  try {
    // Stage .synapse/ state files for this project
    const stateGlob = `.synapse/projects/${projectId}/*`;
    await execFileAsync('git', ['add', stateGlob], { cwd: synapseDir });

    // Also stage TASKS.md variants if they exist
    await execFileAsync(
      'git', ['add', '--ignore-errors', 'TASKS.md', 'CAMPAIGNS.md', `.synapse/projects/${projectId}/TASKS.md`],
      { cwd: synapseDir }
    ).catch(err => log.warn('Git add optional files failed (non-critical)', { error: err.message }));

    // Check if anything was actually staged
    const { stdout: diff } = await execFileAsync(
      'git', ['diff', '--cached', '--name-only'], { cwd: synapseDir }
    );
    if (!diff.trim()) return; // nothing staged

    const msg = `[state] ${task.title} → done (${projectId})`;
    await execFileAsync('git', ['commit', '-m', msg], { cwd: synapseDir });
  } catch (err) {
    log.error('State commit failed', { error: err.message });
  }
}

/**
 * Decide whether a dispatch may resume the prior harness session.
 *
 * Pure and exported ON PURPOSE: this is the gate that protects verbatim A/B
 * runs, and a gate that cannot be tested directly is a gate nobody has checked.
 * Inline, the only way to exercise it was to boot the whole lifecycle.
 *
 * Every failure returns false, which means "mint a fresh id and start cold" --
 * today's behaviour. There is no path here that makes things worse than not
 * resuming at all.
 *
 * @param {object}  a
 * @param {boolean} a.resumeEnabled  contextConfig.resume.enabled for the project
 * @param {boolean} a.isVerbatim     subtask.meta.verbatim
 * @param {object}  a.priorDispatch  subtask.meta.lastDispatch, or null
 * @param {string}  a.model          the model about to run
 * @returns {boolean}
 */
export function shouldResumeSession({
  resumeEnabled,
  isVerbatim,
  priorDispatch,
  model,
  maxAgeHours,
  projectId = null,
  agentId = null,
  workspace = null,
  permissions = null,
  executionMode = null,
  role = null,
  isChecker = false,
  isGovernor = false,
  now = Date.now(),
}) {
  // Opt-in per project. Absent config means off.
  if (resumeEnabled !== true) return false;
  // NEVER resume a verbatim campaign. Its whole purpose is a clean one-shot
  // prompt for 1:1 A/B parity; prior context would silently invalidate the
  // comparison and the numbers would still look plausible.
  if (isVerbatim) return false;
  // Checker, reviewer, governor, and Council work requires fresh context.
  const roleName = typeof role === 'string' ? role.trim().toLowerCase() : null;
  if (isChecker || isGovernor || ['checker', 'reviewer', 'governor', 'council'].includes(roleName)) return false;
  // Nothing to resume: first dispatch of the series.
  if (!priorDispatch || !priorDispatch.sessionId) return false;
  // Phase 1B.2 strict 6-field isolation key:
  // (projectId, agentId, model, workspace, permissions, executionMode)
  // Fail closed whenever ANY field is missing on either side or mismatched.
  // Exact string equality (NO .trim() — paths differing by whitespace are distinct!).
  const isolationPairs = [
    [projectId, priorDispatch.projectId],
    [agentId, priorDispatch.agentId],
    [model, priorDispatch.model],
    [workspace, priorDispatch.workspace],
    [permissions, priorDispatch.permissions],
    [executionMode, priorDispatch.executionMode],
  ];
  for (const [current, previous] of isolationPairs) {
    if (typeof current !== 'string' || !current || current !== previous) return false;
  }
  // AGE CEILING. Harness session stores grow without bound and are never pruned
  // -- measured on this host: ~/.claude/projects 730MB/336 files,
  // ~/.codex/sessions 347MB/923 files retained since 2025-12, single sessions up
  // to 227MB. Resuming reloads that transcript, so an old session costs both
  // latency and tokens, and its recorded file state is likely stale anyway.
  // Uses lastDispatch.at, already recorded, so no filesystem access and no
  // per-harness path knowledge is required.
  // An unparseable or missing timestamp is treated as TOO OLD rather than
  // fresh: the failure direction has to be "start cold", never "resume
  // something we cannot date".
  if (Number.isFinite(maxAgeHours)) {
    if (maxAgeHours === 0) return false;
    const at = Date.parse(priorDispatch.at ?? '');
    if (!Number.isFinite(at)) return false;
    if (now - at > maxAgeHours * 3600_000) return false;
  }
  return true;
}

/**
 * Best-effort lookup of a Synapse-created harness session transcript file on disk
 * for attributable-only session pruning (Phase 1B.2). Never traverses symlinks.
 */
export function resolveHarnessSessionFile(harness, sessionId, { homeDir = homedir(), sessionFilePath = null } = {}) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  const safeId = sessionId.trim();
  if (!safeId || safeId.includes('/') || safeId.includes('\\') || safeId.includes('..') || /[\u0000-\u001F\u007F]/.test(safeId)) return null;

  // Only accept a response-supplied sessionFilePath if its basename proves ownership of THIS exact sessionId.
  if (sessionFilePath && typeof sessionFilePath === 'string') {
    const leaf = basename(sessionFilePath);
    if (leaf === `${safeId}.jsonl` || leaf.endsWith(`-${safeId}.jsonl`)) {
      try {
        const lst = lstatSync(sessionFilePath);
        if (lst.isFile() && !lst.isSymbolicLink()) return sessionFilePath;
      } catch {}
    }
  }

  const h = String(harness || '').toLowerCase();
  if (!h || h.includes('claude')) {
    const claudeRoot = join(homeDir, '.claude', 'projects');
    try {
      if (existsSync(claudeRoot) && !lstatSync(claudeRoot).isSymbolicLink()) {
        for (const entry of readdirSync(claudeRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          const candidate = join(claudeRoot, entry.name, `${safeId}.jsonl`);
          try {
            const lst = lstatSync(candidate);
            if (lst.isFile() && !lst.isSymbolicLink()) return candidate;
          } catch {}
        }
      }
    } catch {}
  }
  if (!h || h.includes('codex')) {
    const codexRoot = join(homeDir, '.codex', 'sessions');
    try {
      if (existsSync(codexRoot) && !lstatSync(codexRoot).isSymbolicLink()) {
        const stack = [{ dir: codexRoot, depth: 0 }];
        while (stack.length > 0) {
          const { dir, depth } = stack.pop();
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.isSymbolicLink()) continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory() && depth < 3) {
              stack.push({ dir: full, depth: depth + 1 });
            } else if (entry.isFile() && (entry.name === `${safeId}.jsonl` || entry.name.endsWith(`-${safeId}.jsonl`))) {
              return full;
            }
          }
        }
      }
    } catch {}
  }
  return null;
}

/**
 * Order planner candidates by preference. Pure and exported for direct testing
 * (same pattern as evaluateDoneCriteriaGate).
 *
 * Ladder: claude architect → gemini architect → codex architect → any gemini →
 * any codex → local-inference architect → any architect → any claude → any non-local →
 * remaining non-local non-architect. Non-architect local inference agents are normally
 * excluded (too slow/low-capacity for large-context planning) — EXCEPT as the
 * final rung: a roster consisting solely of non-architect local agents used to
 * produce an empty ladder here, so planning deferred forever while the notice
 * promised it would start automatically (#15). Slow planning beats no planning,
 * but only when nothing else exists.
 *
 * @param {Array<[string, Object]>} plannerPool - [agentId, agent] entries,
 *   already filtered for availability/roster/permissions.
 * @returns {Array<[string, Object]>} ordered candidate entries
 */
/**
 * Decide the promotion for a task stuck in 'reviewing' whose audit work is
 * complete (heartbeat recovery sweep). Pure and exported for direct testing.
 *
 * Mirrors the normal promote path's guards: all-empty results are an infra
 * failure, and the #79 done-criteria gate applies HERE too — this sweep used
 * to promote 0/M-failed criteria-bearing tasks to done ("failures are final")
 * when the null-reviewer branch stranded them, the exact shape the gate marks
 * failed on the normal path (#102).
 *
 * The review-verdict gate (evaluateReviewVerdictGate) applies here too: a
 * task whose reviewer/audit subtasks rejected — or never produced a verdict —
 * is never promoted to done. This sweep used to count finished audit
 * subtasks and log "all passed" for a rejected audit (task 71e4d4bb,
 * 2026-12-21).
 *
 * Work that would be done but needs operator authority gets
 * 'awaiting_operator' instead (see holdForOperatorPromotion).
 *
 * @param {Object} task - task with subtasks[] and optional doneCriteria
 * @returns {{newStatus: string, reason: string, extras: Object|null}}
 */
export function evaluateRecoveryPromotion(task) {
  if (hasPendingAuditWork(task)) {
    return { newStatus: 'reviewing', reason: 'Recovery: pending audit work', extras: null };
  }
  const subtasks = task.subtasks || [];
  const failedCount = subtasks.filter(st => st && st.status === 'failed' && !isSupersededOrAutoTerminalized(st)).length;
  const doneCount = subtasks.filter(st => st && st.status === 'done').length;
  const allEmpty = subtasks.length > 0 && subtasks.every(st =>
    !st.result || (typeof st.result === 'string' && st.result.trim().length === 0) ||
    (typeof st.result === 'object' && (!st.result.text || st.result.text.trim().length === 0))
  );
  if (allEmpty) {
    return { newStatus: 'failed', reason: 'Recovery: audit complete, all subtasks empty', extras: null };
  }
  const verdictGate = evaluateReviewVerdictGate(task);
  if (verdictGate.block) {
    return { newStatus: verdictGate.postFixReviewOf ? 'reviewing' : 'failed', reason: `Recovery: ${verdictGate.reason}`, extras: null };
  }
  const criteriaGate = evaluateDoneCriteriaGate(task);
  if (criteriaGate.block) {
    return { newStatus: 'failed', reason: `Recovery: ${criteriaGate.reason}`, extras: null };
  }
  const newStatus = verdictGate.authorizationRequirement ? 'awaiting_operator' : 'done';
  if (failedCount > 0) {
    return {
      newStatus,
      reason: 'Recovery: audit complete, partial failure',
      extras: { partialFailure: true, failedSubtaskCount: failedCount, doneSubtaskCount: doneCount },
    };
  }
  return { newStatus, reason: 'Recovery: audit complete, all passed', extras: null };
}

const PENDING_AUDIT_STATUSES = new Set(['queued', 'claimed', 'executing']);

/**
 * True while a task-level audit subtask (meta.auditTask) is queued, claimed,
 * or executing, or while that task's review is in flight. Callers must not
 * promote the task or clear its subtasks wholesale. Startup requeue/dedup
 * excludes the audit rows themselves; sibling claimed/executing rows are
 * still recovered.
 */
export function hasPendingAuditWork(task, auditTasksInFlight = null) {
  if (!task) return false;
  if (task.id && auditTasksInFlight && typeof auditTasksInFlight.has === 'function'
    && auditTasksInFlight.has(task.id)) {
    return true;
  }
  return (task.subtasks || []).some(st =>
    st && st.meta && st.meta.auditTask && PENDING_AUDIT_STATUSES.has(st.status)
    && !(st.status === 'queued' && hasTerminalFailedDependency(task, st))
  );
}

/** Crash, timeout, or a malformed artifact. These stay reviewing → failed. */
const HARD_REVIEW_ERROR_RE = /\b(?:crash(?:ed)?|timeout|timed out|malformed artifact)\b/i;

export function isHardReviewErrorText(text) {
  return HARD_REVIEW_ERROR_RE.test(String(text || ''));
}

function reviewResultText(subtask) {
  if (!subtask) return '';
  const result = typeof subtask.result === 'string'
    ? subtask.result
    : (subtask.result?.text || '');
  return `${subtask.error || ''} ${result}`;
}

/**
 * A finished audit whose text carries no verdict. A failed row is a hard
 * error, not a miss — recovery still promotes that to failed.
 */
export function isMissingAuditVerdict(subtask) {
  if (subtask?.status === 'cancelled') return false;
  if (!subtask || subtask.status !== 'done') return false;
  if (subtask.meta?.auditTask !== true && !isReviewerSubtask(subtask)) return false;
  if (isHardReviewErrorText(reviewResultText(subtask))) return false;
  if (subtask.verdict === 'unparseable') return true;
  return subtaskReviewVerdict(subtask) === 'unparseable';
}

function reviewAuthorIds(task) {
  const ids = [];
  for (const st of task?.subtasks || []) {
    if (!st?.assignee || st.assignee === 'system') continue;
    if (st.meta?.auditTask === true || st.suggestedRole === 'reviewer') continue;
    ids.push(st.assignee);
  }
  return ids;
}

function asReviewerEntries(agents) {
  if (!agents) return [];
  if (Array.isArray(agents)) return agents.filter(Boolean);
  if (agents instanceof Map) {
    return [...agents.entries()].map(([id, agent]) => ({ ...agent, id: agent?.id || id }));
  }
  return Object.entries(agents).map(([id, agent]) => ({ ...agent, id: agent?.id || id }));
}

/**
 * Next reviewer at or above `tier`, never the author and never a reviewer
 * already excluded (the one who just missed). Governors do not pick up work.
 * Paused, pace-capped, and failed-provider agents are skipped, not awaited.
 */
export function selectDifferentReviewer(agents, { tier = 'L2', excludeIds = [], failedProviders = [] } = {}) {
  const required = tier === 'L3' ? 'L3' : 'L2';
  const min = required === 'L3' ? 3 : 2;
  const excluded = new Set(excludeIds.filter(id => id && id !== 'system'));
  const failed = new Set(Array.isArray(failedProviders) ? failedProviders.filter(Boolean) : []);
  const rank = (agent) => {
    const agentTier = subtaskTierForAgent(agent);
    return agentTier === 'L1' ? 1 : agentTier === 'L2' ? 2 : agentTier === 'L3' ? 3 : 0;
  };
  const eligible = asReviewerEntries(agents).filter(agent => {
    if (!agent?.id || excluded.has(agent.id)) return false;
    if (agent.role === 'governor') return false;
    if (agent.paused === true || agent.status === 'paused' || agent._status === 'paused' || isAgentPaused(agent.id)) return false;
    if (agent._status && agent._status !== 'active') return false;
    if (agent.paceCapped === true) return false;
    if (agent.provider && failed.has(agent.provider)) return false;
    if (!canRoleHandleSuggestedRole(agent.role, 'reviewer')) return false;
    return rank(agent) >= min;
  });
  eligible.sort((a, b) => rank(a) - rank(b) || String(a.id).localeCompare(String(b.id)));
  return eligible[0]?.id || null;
}

/**
 * P2: a missing or unparseable audit verdict steps one tier and names a
 * different reviewer. The second miss floors L3. Counters are the values to
 * persist; the task status stays reviewing.
 */
export function planMissingVerdictRereview(task, agents, { excludeIds = [], failedProviders = [], thresholds = null } = {}) {
  const record = normalizeSubtaskEscalation(task?.metadata?.escalation);
  const reviewCycle = Math.max(record.reviewCycle, Number.isFinite(task?.reviewCycle) ? Math.floor(task.reviewCycle) : 0) + 1;
  const missingVerdictCycles = record.missingVerdictCycles + 1;
  const counters = {
    totalSubtasks: Array.isArray(task?.subtasks) ? task.subtasks.length : 0,
    initialPlanSubtaskCount: record.initialPlanSubtaskCount,
    reviewCycle,
    missingVerdictCycles,
    replanCount: record.replanCount,
  };
  const signals = evaluateGrowthSignals(counters, thresholds ?? undefined);
  // This path is the miss. Step even when a raised threshold has not fired S3.
  signals.S3 = true;
  const tierFloor = applySignalFloor(record.tierFloor, signals, counters, thresholds ?? undefined);
  const exclude = new Set([
    ...excludeIds,
    ...reviewAuthorIds(task),
    ...(task?.subtasks || []).filter(st => st?.meta?.auditTask && st.assignee).map(st => st.assignee),
  ]);
  const reviewerId = selectDifferentReviewer(agents, {
    tier: tierFloor,
    excludeIds: [...exclude],
    failedProviders,
  });
  return {
    action: 'rereview',
    status: 'reviewing',
    reviewCycle,
    missingVerdictCycles,
    tier: tierFloor,
    tierFloor,
    reviewerId,
    signals,
    counters,
  };
}

/** reviewAuthorIds plus everyone who worked on an implementation row earlier. */
function implementationWorkerIds(task) {
  const ids = new Set(reviewAuthorIds(task));
  for (const st of task?.subtasks || []) {
    if (!st || isReviewerSubtask(st) || !Array.isArray(st.workerHistory)) continue;
    for (const id of st.workerHistory) if (id && id !== 'system') ids.add(id);
  }
  return ids;
}

const CLOSED_AUDIT_STATUSES = new Set(['done', 'failed', 'cancelled']);

/**
 * The latest review without a verdict that still blocks the task (see
 * isBlockingReviewMiss), when that miss was already counted and no audit row
 * is still open. Null otherwise. An uncounted miss belongs to the counting
 * path (applyMissingVerdictRereview).
 */
export function findCountedUnansweredMiss(task) {
  const rows = task?.subtasks || [];
  if (rows.some(st => st?.meta?.auditTask === true && !CLOSED_AUDIT_STATUSES.has(st.status))) return null;
  const authors = implementationWorkerIds(task);
  let latest = -1;
  rows.forEach((st, i) => {
    if (!isMissingAuditVerdict(st) || !isBlockingReviewMiss(st) || isReviewMissAnswered(rows, st, i, authors)) return;
    if (latest < 0 || finishedAfter(st, rows[latest], i, latest)) latest = i;
  });
  const miss = rows[latest];
  return miss?.meta?.missingVerdictCounted === true ? miss : null;
}

/**
 * The counted miss a reviewer wait still owes a re-review: the blocking one
 * above, or else the row the park itself names (hardStop.rereviewOf). A
 * planned reviewer row is not an audit, so it does not block the verdict gate,
 * but its miss was counted and gets a replacement all the same.
 */
function findOwedReviewMiss(task, parkedSourceId = null) {
  const blocking = findCountedUnansweredMiss(task);
  if (blocking || !parkedSourceId) return blocking;
  const rows = task?.subtasks || [];
  if (rows.some(st => st?.meta?.auditTask === true && !CLOSED_AUDIT_STATUSES.has(st.status))) return null;
  const index = rows.findIndex(st => st?.id === parkedSourceId);
  const miss = rows[index];
  if (!isMissingAuditVerdict(miss) || miss.meta?.missingVerdictCounted !== true) return null;
  return isReviewMissAnswered(rows, miss, index, implementationWorkerIds(task)) ? null : miss;
}

/**
 * Recovery must not promote reviewing → failed for a missing verdict (D2).
 * Hard errors (failed row, crash, timeout, malformed artifact, all-empty)
 * stay on the existing promotion path.
 */
export function shouldHoldReviewForMissingVerdict(task) {
  const subtasks = task?.subtasks || [];
  if (subtasks.length === 0) return false;
  // Only a failed review row is a hard review error. A failed implementation
  // row is not: the missing audit verdict must still re-review, never fail.
  if (subtasks.some(st => isReviewerSubtask(st) && st?.status === 'failed')) return false;
  if (subtasks.some(st => isReviewerSubtask(st) && isHardReviewErrorText(reviewResultText(st)))) return false;
  const allEmpty = subtasks.every(st =>
    !st?.result || (typeof st.result === 'string' && st.result.trim().length === 0) ||
    (typeof st.result === 'object' && (!st.result.text || st.result.text.trim().length === 0))
  );
  if (allEmpty) return false;
  const gate = evaluateReviewVerdictGate(task);
  return Boolean(gate.block && /audit verdict missing or unparseable/.test(gate.reason || ''));
}

/**
 * Counters written by a miss survive failed → queued → planning. Returns null
 * when the task has no escalation record and no review cycle to keep.
 */
export function preservedEscalationAcrossHop(task) {
  const raw = task?.metadata?.escalation;
  const hasRecord = raw && typeof raw === 'object' && !Array.isArray(raw);
  const top = Number.isFinite(task?.reviewCycle) && task.reviewCycle > 0 ? Math.floor(task.reviewCycle) : 0;
  if (!hasRecord && top === 0) return null;
  const record = normalizeSubtaskEscalation(raw);
  return { ...record, reviewCycle: Math.max(record.reviewCycle, top) };
}

export function orderPlannerCandidates(plannerPool, priority = null) {
  // Declarative planner ordering (ORCH-08):
  //   1. Active project/global agentPriority ranks (within role-eligible sets)
  //   2. Role: architects first, governors always excluded
  //   3. Locality: non-local before local (local models plan only when opted in
  //      via the architect role — or solo-local last resort when nothing else exists)
  // No hardcoded provider waterfalls.
  const rankIdx = rankIndexOf(priority);
  const rankOf = (entry) => {
    if (!rankIdx) return Number.POSITIVE_INFINITY;
    const r = rankIdx.get(entry[0]);
    return r === undefined ? Number.POSITIVE_INFINITY : r;
  };
  const compareEntries = (x, y) => {
    if (rankIdx) {
      const rDiff = rankOf(x) - rankOf(y);
      if (rDiff !== 0) return rDiff;
    }
    const lx = isLocalInference(x[1]) ? 1 : 0;
    const ly = isLocalInference(y[1]) ? 1 : 0;
    if (lx !== ly) return lx - ly;
    return 0;
  };

  const architects = plannerPool
    .filter(([, a]) => a && a.role === 'architect')
    .sort(compareEntries);
  const others = plannerPool
    .filter(([, a]) => a && a.role !== 'architect' && a.role !== 'governor' && !isLocalInference(a))
    .sort(compareEntries);
  const ranked = [...architects, ...others];

  if (rankIdx && priority?.strict === true) {
    const top = ranked.find(e => rankIdx.has(e[0]));
    return top ? [top] : [];
  }
  if (ranked.length > 0) return ranked;

  // Solo-local last resort: only reachable when the pool contains nothing but
  // non-architect local agents (governors stay excluded).
  return plannerPool.filter(([, a]) => a && a.role !== 'governor');
}

/**
 * Pure ordering helper for reflection candidate selection (ORCH-08).
 * Order: active agentPriority ranks -> role (architect first, excluding
 * governor) -> !isLocalInference(a) (local opt-in via explicit rank or
 * architect role).
 */
export function orderReflectionCandidates(entries, priority = null) {
  const rankIdx = rankIndexOf(priority);
  const eligible = (Array.isArray(entries) ? entries : []).filter(([, a]) => a && a.role !== 'governor');
  const tierOf = ([id, a]) => {
    const isArch = a.role === 'architect';
    const isRanked = Boolean(rankIdx && rankIdx.has(id));
    const local = isLocalInference(a);
    if (isArch && isRanked) return 0;
    if (isArch && !local) return 1;
    if (isArch && local) return 2;
    if (!isArch && isRanked) return 3;
    if (!isArch && !local) return 4;
    return 5;
  };
  const rankOf = ([id]) => (rankIdx && rankIdx.has(id) ? rankIdx.get(id) : Number.POSITIVE_INFINITY);
  return eligible.slice().sort((a, b) => {
    const tDiff = tierOf(a) - tierOf(b);
    if (tDiff !== 0) return tDiff;
    const rDiff = rankOf(a) - rankOf(b);
    if (rDiff !== 0) return rDiff;
    return 0;
  });
}

function planTextOf(subtask) {
  if (typeof subtask === 'string') return subtask;
  return subtask?.text ?? '';
}

/** Case- and whitespace-insensitive title for delta identity. */
export function normalizePlanTitle(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function planRoleOf(subtask) {
  if (!subtask || typeof subtask !== 'object') return null;
  const role = subtask.role || subtask.suggestedRole || null;
  if (!role) return null;
  const normalized = String(role).trim().toLowerCase();
  return normalized === 'executor' ? 'implementer' : normalized;
}

function planComplexityOf(subtask) {
  if (!subtask || typeof subtask !== 'object' || !subtask.complexity) return 'medium';
  return String(subtask.complexity);
}

/** Identity for a planned subtask: normalized title plus a spec hash. */
export function planDeltaKey(subtask) {
  const title = normalizePlanTitle(planTextOf(subtask));
  const hasReviewTarget = Boolean(
    subtask?.meta?.reviewFinding
    || (Array.isArray(subtask?.meta?.addressedFindingIds) && subtask.meta.addressedFindingIds.length > 0)
  );
  const cycleTag = hasReviewTarget
    ? String(subtask?.meta?.reviewOf || subtask?.meta?.replanCycle || '')
    : '';
  const spec = JSON.stringify({
    text: title,
    role: planRoleOf(subtask),
    complexity: planComplexityOf(subtask),
    ...(cycleTag ? { cycleTag } : {}),
  });
  const hash = createHash('sha256').update(spec).digest('hex');
  return `${title}\u0000${hash}`;
}

/**
 * Candidates minus existing work. Completed rows are never re-added.
 * Key is normalized title + spec hash, so a whitespace/case retitle of the
 * same role and complexity is the same subtask.
 */
export function selectPlanDelta(candidates, existing) {
  const seen = new Set((existing || []).map(planDeltaKey));
  const delta = [];
  for (const candidate of candidates || []) {
    const key = planDeltaKey(candidate);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    delta.push(candidate);
  }
  return delta;
}

/**
 * Findings still open: not marked resolved, and no completed fix subtask
 * carries the same finding id. Empty reviewFindings is zero.
 */
export function openValidFindingsCount(task) {
  const doneFixIds = new Set();
  const doneLedgerIds = new Set();
  for (const st of task?.subtasks || []) {
    if (st?.status !== 'done') continue;
    const finding = st?.meta?.reviewFinding;
    const id = finding?.findingId || finding?.id;
    if (id) doneFixIds.add(String(id));
    if (finding?.ledgerId) doneLedgerIds.add(String(finding.ledgerId));
    if (Array.isArray(st?.meta?.addressedFindingIds)) {
      for (const lid of st.meta.addressedFindingIds) {
        if (typeof lid === 'string' && lid.trim()) doneLedgerIds.add(lid.trim());
      }
    }
  }
  const ledger = Array.isArray(task?.metadata?.findingLedger) ? task.metadata.findingLedger : null;
  if (ledger && ledger.length > 0) {
    let open = 0;
    for (const entry of ledger) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.status === 'resolved' || entry.status === 'pending_verification') continue;
      if (entry.lastOccurrenceId && doneFixIds.has(String(entry.lastOccurrenceId))) continue;
      open += 1;
    }
    return open;
  }
  const findings = Array.isArray(task?.reviewFindings) ? task.reviewFindings : [];
  if (findings.length === 0) return 0;
  let open = 0;
  for (const finding of findings) {
    if (!finding || typeof finding !== 'object') continue;
    if (finding.resolved === true || finding.status === 'resolved' || finding.status === 'done') continue;
    const id = finding.findingId || finding.id;
    if (id && doneFixIds.has(String(id))) continue;
    open += 1;
  }
  return open;
}

/**
 * Planner tier for the next planTask. Stored floor is monotonic. S1 or S2
 * already visible in the current subtask count raises it to L2. S4
 * (replanCount >= 2) floors further re-plans at L3 (P3). S3 stays on the
 * review path.
 */
export function requiredPlanTier(task, thresholds = null) {
  const record = normalizeSubtaskEscalation(task?.metadata?.escalation);
  const signals = evaluateGrowthSignals({
    totalSubtasks: Array.isArray(task?.subtasks) ? task.subtasks.length : 0,
    initialPlanSubtaskCount: record.initialPlanSubtaskCount,
    reviewCycle: record.reviewCycle,
    missingVerdictCycles: record.missingVerdictCycles,
    replanCount: record.replanCount,
  }, thresholds ?? undefined);
  return applySignalFloor(record.tierFloor, { S1: signals.S1, S2: signals.S2, S4: signals.S4 }, record, thresholds ?? undefined);
}

function agentMeetsPlanFloor(agent, floor) {
  if (!floor || floor === 'L1') return true;
  const agentTier = subtaskTierForAgent(agent);
  if (!agentTier) return false;
  return floorTier(floor, agentTier) === agentTier;
}

/** A review subtask after a plan requires new work or open findings (D1). */
export function shouldSpawnPlanReview(subtasksAdded, openValidFindings) {
  return subtasksAdded > 0 || openValidFindings > 0;
}

/**
 * Global policy from `.synapse/escalation-policy.json`, with the project
 * override winning per field. Missing files and unreadable stores fall
 * back to the role defaults (reviewer → L2, architect → L3).
 */
export function loadEscalationPolicy(stateManager, projectId = null) {
  let globalPolicy = {};
  const dir = stateManager?.baseDir || stateManager?.synapseDir || null;
  if (dir) {
    try { globalPolicy = createEscalationStore(dir).getPolicy(); } catch { globalPolicy = {}; }
  }
  let override = null;
  try {
    override = projectId ? stateManager?.getProjectEscalationPolicy?.(projectId) ?? null : null;
  } catch {
    override = null;
  }
  try {
    return resolvePolicy(globalPolicy, override);
  } catch {
    return policyWithDefaults(globalPolicy);
  }
}

function rememberEscalationRecord(stateManager, projectId, taskId, record) {
  if (!record) return;
  const dir = stateManager?.baseDir || stateManager?.synapseDir;
  if (!dir) return;
  try {
    createEscalationStore(dir).addRecord({
      ...record,
      projectId: record.projectId || projectId,
      taskId: record.taskId || taskId,
    });
  } catch (err) {
    log.warn('Escalation record was not stored', { projectId, taskId, error: err.message });
  }
}

function pickMarkerConsultant(ctx, toTier) {
  if (!toTier || toTier === 'human') return { consultant: null, watchOuts: [] };
  return selectConsultant({
    agents: ctx.agents,
    fromAgent: ctx.agentId,
    fromProvider: ctx.agent?.provider || null,
    toTier,
    preferCrossProvider: ctx.policy?.preferCrossProvider !== false,
    tierOf: candidate => tierForAgent(candidate, ctx.policy),
    providerRouteAllowed: ctx.providerRouteAllowed,
    isPaceAllowed: ctx.isPaceAllowed,
    isPaused: ctx.isPaused,
    isCoolingDown: ctx.isCoolingDown,
    isCircuitOpen: ctx.isCircuitOpen,
  });
}

/**
 * If agent output contains a consult or escalate marker, run the same
 * recordConsult / transferOwnership path the REST handlers use. Text with
 * no marker is returned untouched. A marker that fails validation is left
 * in place and does not change the task.
 */
export function applyAgentOutputMarkers(ctx = {}) {
  const text = String(ctx.text ?? '');
  const untouched = { text, handled: false, consulted: false, escalated: false, toTier: null, summary: null };
  if (!text.includes('SYNAPSE_CONSULT') && !text.includes('SYNAPSE_ESCALATE')) return untouched;
  const policy = ctx.policy || loadEscalationPolicy(ctx.stateManager, ctx.projectId);
  if (policy?.enabled === false) return untouched;
  const scope = { ...ctx, policy };
  const consult = extractConsultMarker(text);
  const escalate = extractEscalateMarker(text);
  let nextText = text;
  let consulted = false;
  let recordedConsult = null;
  let escalated = false;
  let toTier = null;
  let summary = null;
  const fresh = typeof ctx.taskManager?.getTask === 'function'
    ? ctx.taskManager.getTask(ctx.projectId, ctx.taskId)
    : null;
  const freshSub = fresh?.subtasks?.find(item => item.id === ctx.subtask?.id) || ctx.subtask || null;

  if (consult?.fields && typeof ctx.taskManager?.recordConsult === 'function') {
    try {
      const fromTier = tierForAgent(ctx.agent || {}, policy);
      const targetTier = AGENT_TIERS.includes(consult.fields.toTier) ? consult.fields.toTier : nextTier(fromTier);
      const packet = {
        taskId: ctx.taskId,
        attemptId: freshSub?.meta?.attemptId || `att_${ctx.taskId}`,
        fromAgent: ctx.agentId,
        fromTier,
        toTier: targetTier,
        blockerCategory: consult.fields.blockerCategory || 'explicit_help',
        summary: consult.fields.summary,
        exactErrorOrDiff: consult.fields.exactErrorOrDiff ?? '',
        filesChecked: Array.isArray(consult.fields.filesChecked) ? consult.fields.filesChecked : [],
        triedFixes: Array.isArray(consult.fields.triedFixes) ? consult.fields.triedFixes : [],
        specificQuestion: consult.fields.specificQuestion || consult.fields.summary,
      };
      if (consult.fields.vaultReadReceipts !== undefined) packet.vaultReadReceipts = consult.fields.vaultReadReceipts;
      if (consult.fields.truncated === true) packet.truncated = true;
      const picked = pickMarkerConsultant(scope, packet.toTier);
      const recorded = ctx.taskManager.recordConsult(ctx.projectId, ctx.taskId, {
        packet,
        consultantId: picked.consultant?.id || null,
        watchOuts: picked.watchOuts || [],
        policy,
        subtaskId: freshSub?.id || ctx.subtask?.id || null,
        failedRun: ctx.failedRun,
        park: ctx.park,
        continuationLeaseMs: ctx.continuationLeaseMs,
      });
      if (recorded?.outcome === 'ok') {
        consulted = true;
        recordedConsult = recorded;
        summary = packet.summary;
        rememberEscalationRecord(ctx.stateManager, ctx.projectId, ctx.taskId, recorded.record);
        nextText = nextText.replace(consult.raw, '');
      }
    } catch (err) {
      log.warn('Consult marker was not applied', { projectId: ctx.projectId, taskId: ctx.taskId, error: err.message });
    }
  }

  if (escalate?.fields && typeof ctx.taskManager?.transferOwnership === 'function') {
    try {
      const fromTier = AGENT_TIERS.includes(escalate.fields.fromTier)
        ? escalate.fields.fromTier
        : tierForAgent(ctx.agent || {}, policy);
      const targetTier = escalate.fields.toTier || nextTier(fromTier);
      const picked = pickMarkerConsultant(scope, targetTier);
      const transferred = ctx.taskManager.transferOwnership(ctx.projectId, ctx.taskId, {
        fromTier,
        toTier: targetTier,
        fromProvider: ctx.agent?.provider || escalate.fields.fromProvider || null,
        preferredAgentId: escalate.fields.targetAgent || picked.consultant?.id || null,
        reason: escalate.fields.reason || escalate.fields.summary || null,
        policy,
        blockerCategory: escalate.fields.blockerCategory || 'explicit_help',
        subtaskId: freshSub?.id || ctx.subtask?.id || null,
        failedRun: ctx.failedRun || (freshSub?.claimedAt ? { agentId: ctx.agentId, claimedAt: freshSub.claimedAt } : null),
      });
      if (transferred?.outcome === 'ok') {
        escalated = true;
        toTier = targetTier;
        summary = escalate.fields.reason || escalate.fields.summary || summary;
        rememberEscalationRecord(ctx.stateManager, ctx.projectId, ctx.taskId, transferred.record);
        nextText = nextText.replace(escalate.raw, '');
      }
    } catch (err) {
      log.warn('Escalate marker was not applied', { projectId: ctx.projectId, taskId: ctx.taskId, error: err.message });
    }
  }

  if (!consulted && !escalated) return untouched;
  return { text: nextText.trim(), handled: true, consulted, escalated, toTier, summary, recordedConsult };
}

/**
 * A standalone consult marker is a blocked attempt. Keep its claim during the
 * consult, then continue the attempt with advice or move ownership upward.
 */
export async function handleConsultOnlyOutput(ctx) {
  if (extractEscalateMarker(ctx.text)) return null;
  const markerOnly = String(ctx.text || '').includes('SYNAPSE_CONSULT') && !stripSynapseMarkers(ctx.text);
  if (!markerOnly) return null;
  if (!extractConsultMarker(ctx.text)) return { action: 'retry', reason: 'Consult marker was not valid' };
  const { projectId, taskId, taskManager, stateManager, failedRun } = ctx;
  const policy = ctx.policy || loadEscalationPolicy(stateManager, projectId);
  const canRoute = ctx.providerRouteAllowed;
  const consultScope = {
    ...ctx, policy, park: true,
    providerRouteAllowed: agent => canDispatchReadOnlyConsult(agent) && canRoute?.(agent) !== false,
  };
  const marked = applyAgentOutputMarkers(consultScope);
  const recorded = marked.recordedConsult;
  if (marked.escalated) return { action: 'escalated', toTier: marked.toTier };
  const toTier = recorded?.packet.toTier ?? nextTier(tierForAgent(ctx.agent, policy));
  const fromTier = recorded?.packet.fromTier ?? tierForAgent(ctx.agent, policy);
  let reason = 'Consult request could not be recorded';
  if (recorded) {
    const dir = stateManager?.baseDir || stateManager?.synapseDir;
    const result = await dispatchRecordedConsult({
      projectId, stateManager, taskManager, store: dir ? createEscalationStore(dir) : null,
      recorded, policy, signal: ctx.signal,
      pickConsultant: () => pickMarkerConsultant(consultScope, toTier),
    });
    if (result.outcome !== 'ok') return { action: 'stale' };
    if (result.response && !result.response.shouldEscalate) return { action: 'resume', response: result.response };
    reason = result.error || 'Consultant requested escalation';
  }

  if (ctx.signal?.aborted) return { action: 'stale' };
  try {
    const transferred = taskManager.transferOwnership(projectId, taskId, {
      subtaskId: ctx.subtask.id, failedRun, policy, fromTier, toTier,
      fromProvider: ctx.agent.provider, reason, blockerCategory: 'explicit_help',
      preferredAgentId: pickMarkerConsultant({ ...ctx, policy }, toTier).consultant?.id || null,
    });
    if (transferred?.outcome === 'ok') {
      rememberEscalationRecord(stateManager, projectId, taskId, transferred.record);
      return { action: 'escalated', toTier, reason };
    }
    if (transferred?.outcome === 'stale') return { action: 'stale' };
  } catch (error) {
    log.warn('Blocked consult could not move ownership', { projectId, taskId, error: error.message });
  }
  return { action: 'retry', reason };
}

/**
 * Attempt ids whose worktrees the heartbeat must keep. Active Loop attempts
 * stay protected even before `_worktreePath` is persisted.
 */
export function collectActiveLoopWorktreeAttemptIds(loopStore) {
  const ids = new Set();
  if (!loopStore || typeof loopStore.listLoops !== 'function' || typeof loopStore.listActiveRuns !== 'function') {
    return ids;
  }
  let loops = [];
  try { loops = loopStore.listLoops() || []; } catch { return ids; }
  for (const loop of loops) {
    const loopId = loop?.loopId || loop?.id;
    if (!loopId) continue;
    let runs = [];
    try { runs = loopStore.listActiveRuns(loopId) || []; } catch { continue; }
    for (const run of runs) {
      const attempts = run?.nodeAttempts;
      if (!attempts || typeof attempts !== 'object') continue;
      for (const list of Object.values(attempts)) {
        for (const attempt of (Array.isArray(list) ? list : [])) {
          if (!attempt || attempt.terminalStatus != null || !attempt.attemptId) continue;
          ids.add(attempt.attemptId);
        }
      }
    }
  }
  return ids;
}

const TERMINAL_WORKTREE_TASK_STATUSES = new Set(['done', 'failed', 'cancelled', 'completed', 'archived']);
const TERMINAL_WORKTREE_SUBTASK_STATUSES = new Set(['done', 'failed', 'cancelled', 'skipped']);

/**
 * Collect worktree paths and branches still referenced by non-terminal tasks
 * and subtasks (including requeued-pending subtasks whose attemptId was cleared)
 * and non-terminal self-heal remediations (`queued`, `healing`, `promoting`,
 * `awaiting_operator_approval`) so heartbeat orphan pruning never deletes them.
 */
export function collectReferencedWorktreeTargets(tasks = [], selfHealTargets = null) {
  const referencedWorktreePaths = new Set();
  const referencedBranches = new Set();
  const addPath = (p) => {
    if (typeof p === 'string' && p.trim()) referencedWorktreePaths.add(p.trim());
  };
  const addBranch = (b) => {
    if (typeof b !== 'string') return;
    const trimmed = b.trim().replace(/^refs\/heads\//, '');
    if (trimmed) referencedBranches.add(trimmed);
  };

  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task || TERMINAL_WORKTREE_TASK_STATUSES.has(task.status)) continue;
    const isReviewingTask = task.status === 'reviewing';
    addPath(task.metadata?.worktreePath);
    addBranch(task.metadata?.subtaskBranch);
    addBranch(task.metadata?.sourceBranch);
    for (const st of Array.isArray(task.subtasks) ? task.subtasks : []) {
      if (!st) continue;
      const stTerminal = TERMINAL_WORKTREE_SUBTASK_STATUSES.has(st.status);
      if (stTerminal && !isReviewingTask) continue;
      addPath(st.meta?.worktreePath);
      addBranch(st.meta?.subtaskBranch);
      addBranch(st.meta?.resumeBranch);
      addBranch(st.meta?.sourceBranch);
    }
  }
  if (selfHealTargets && typeof selfHealTargets === 'object') {
    if (selfHealTargets.referencedWorktreePaths && typeof selfHealTargets.referencedWorktreePaths[Symbol.iterator] === 'function') {
      for (const p of selfHealTargets.referencedWorktreePaths) addPath(p);
    }
    if (selfHealTargets.referencedBranches && typeof selfHealTargets.referencedBranches[Symbol.iterator] === 'function') {
      for (const b of selfHealTargets.referencedBranches) addBranch(b);
    }
  }
  return { referencedWorktreePaths, referencedBranches };
}

/**
 * Union of live execution-contract attempts, non-terminal Loop attempts,
 * in-flight integrations, and non-terminal self-heal repair worktree attempts.
 * Closed (`resolved`/`dismissed`) self-heal attempt IDs are released unless a
 * process is still running or actively integrating.
 */
export function activeWorktreeAttemptIds(executionContract, loopStore, selfHealTargets = null) {
  const ids = new Set();
  try {
    const active = executionContract?.getActiveAttemptIds?.();
    if (active && typeof active[Symbol.iterator] === 'function') {
      for (const id of active) if (id) ids.add(id);
    }
  } catch { /* Loop attempts still protect their worktrees. */ }
  for (const id of collectActiveLoopWorktreeAttemptIds(loopStore)) ids.add(id);
  for (const id of integratingAttemptIds) if (id) ids.add(id);
  if (selfHealTargets && typeof selfHealTargets === 'object') {
    if (selfHealTargets.attemptIds && typeof selfHealTargets.attemptIds[Symbol.iterator] === 'function') {
      for (const id of selfHealTargets.attemptIds) {
        if (typeof id === 'string' && id.trim()) ids.add(id.trim());
      }
    }
    if (selfHealTargets.prunableAttemptIds && typeof selfHealTargets.prunableAttemptIds[Symbol.iterator] === 'function') {
      for (const id of selfHealTargets.prunableAttemptIds) {
        if (typeof id !== 'string' || !id.trim()) continue;
        const trimmed = id.trim();
        if (integratingAttemptIds.has(trimmed)) continue;
        if (executionContract?.getAttempt?.(trimmed)?.processRunning === true) continue;
        ids.delete(trimmed);
      }
    }
  }
  return ids;
}

export function createLifecycleSystem(deps) {
  const {
    taskManager,
    stateManager,
    campaignManager,
    agents,
    addMessage,
    broadcastToChannel,
    withTimeout,
    config,
    routeSubtask,
    getAgentResponse,
    isAgentCoolingDown,
    setAgentCooldown,
    agentCooldowns,
    RATE_LIMIT_RE,
    MODEL_NOT_FOUND_RE,
    thinkingAgents,
    PROJECT_DIR,
    canBypassPermissions,
    filterByPermission,
    hasPermission,
    auditDispatch,
    lockGovernanceFiles,
    unlockGovernanceFiles,
    hashGovernanceFiles,
    verifyGovernanceIntegrity,
    lockSourceFiles,
    unlockSourceFiles,
    dispatchLog,
    operatorAuditStore,
  } = deps;

  const registerPersonaHash = deps.registerPersonaHash || null;
  const verifyPersonaIntegrity = deps.verifyPersonaIntegrity || _verifyPersonaIntegrity;
  const isRolePaused = deps.isRolePaused || null;
  // BYOH PR workflow Phase 1.3 — auto-open PR on subtask claim when the
  // project enforces the universal PR gate. Optional dep: when prStore is
  // not injected (older orchestrator wiring), the hook silently no-ops.
  const prStore = deps.prStore || null;
  const loopStore = deps.loopStore || null;
  const drainController = deps.drainController || null;
  let shuttingDown = false;
  let shutdownReason = null;
  function beginShutdown(reason = 'shutdown') {
    if (shuttingDown) return { shuttingDown: true, reason: shutdownReason };
    shuttingDown = true;
    shutdownReason = String(reason || 'shutdown');
    idleLoopsActive = false;
    lifecycleGeneration++;
    clearWakeTimers();
    log.info('Lifecycle entering shutdown — suppressing worktree discards and punitive writes', {
      reason: shutdownReason,
    });
    return { shuttingDown: true, reason: shutdownReason };
  }
  const isShuttingDown = () => shuttingDown;
  const isDraining = () => shuttingDown || drainController?.isDraining?.() === true;
  const councilService = deps.councilService || null;
  const harnessRegistry = deps.harnessRegistry || { getHarness };
  const resolveVerifiedRuntime = deps.resolveVerifiedRuntime || null;
  const spawnNativeProcess = deps.spawnNativeProcess || null;
  const getPausedRoles = deps.getPausedRoles || null;
  const markRolePaused = deps.markRolePaused || null;
  const markRoleResumed = deps.markRoleResumed || null;
  const eventBus = deps.eventBus || null;
  const scoreboard = deps.scoreboard || null;
  const circuitBreaker = deps.circuitBreaker || null;
  const learningsManager = deps.learningsManager || null;
  const checkpointManager = deps.checkpointManager || null;
  const vaultWriter = deps.vaultWriter || null;
  const vaultQuery = deps.vaultQuery || null;
  const agentMemoryStore = deps.agentMemoryStore || null;
  const scheduledReportStore = deps.scheduledReportStore || null;
  const timelineStore = deps.timelineStore || null;
  const performanceStore = deps.performanceStore || null;
  const sandbox = deps.sandbox || null;
  const reapEscaped = deps.reapEscapedDescendants || reapEscapedDescendants;
  const createSubtaskWorktreeFn = typeof deps.createSubtaskWorktree === 'function' ? deps.createSubtaskWorktree : createSubtaskWorktreeLocked;
  const preserveTimeoutWorktreeFn = typeof deps.preserveTimeoutWorktree === 'function' ? deps.preserveTimeoutWorktree : preserveTimeoutWorktree;
  const recoveryBaseDir = deps.baseDir || stateManager?.baseDir || PROJECT_DIR || null;
  const readRestartHandoffDep = typeof deps.readRestartHandoff === 'function' ? deps.readRestartHandoff : null;
  const clearRestartHandoffDep = typeof deps.clearRestartHandoff === 'function' ? deps.clearRestartHandoff : null;
  const openSelfHealEngineDb = deps.openSelfHealEngineDb || _openSelfHealEngineDb;
  const loadSelfHealConfig = deps.loadSelfHealConfig || _loadSelfHealConfig;
  const collectActiveSelfHealWorktreeTargets = deps.collectActiveSelfHealWorktreeTargets || _collectActiveSelfHealWorktreeTargets;
  const recordRepairReviewOutcome = deps.recordRepairReviewOutcome || _recordRepairReviewOutcome;
  const handleRepairTaskTerminal = deps.handleRepairTaskTerminal || _handleRepairTaskTerminal;
  const reconcileSelfHealRemediations = deps.reconcileSelfHealRemediations || _reconcileSelfHealRemediations;
  const isSelfHealPauseAllActive = typeof deps.isPauseAllActive === 'function'
    ? deps.isPauseAllActive
    : (typeof deps.isSelfHealPauseAllActive === 'function' ? deps.isSelfHealPauseAllActive : null);
  const getSelfHealDb = typeof deps.getSelfHealDb === 'function' ? deps.getSelfHealDb : null;
  const selfHealCanaryOptions = deps.selfHealCanaryOptions && typeof deps.selfHealCanaryOptions === 'object'
    ? deps.selfHealCanaryOptions
    : null;

  function resolveProjectSelfHealDbForLifecycle(projectId, { readonly = false } = {}) {
    const project = typeof stateManager?.getProject === 'function'
      ? stateManager.getProject(projectId)
      : null;
    if (getSelfHealDb) {
      const injected = getSelfHealDb(projectId, { readonly, project });
      return { db: injected || null, owned: false, project };
    }
    if (!stateManager) return { db: null, owned: false, project };
    const candidates = [];
    if (typeof stateManager.projectsDir === 'string' && stateManager.projectsDir) {
      candidates.push(join(stateManager.projectsDir, projectId));
    }
    if (project?.projectDir) {
      candidates.push(join(project.projectDir, '.synapse'));
    }
    for (const dir of candidates) {
      if (stateDbExists(dir)) {
        const db = openSelfHealEngineDb(join(dir, 'state.sqlite'), { readonly });
        return { db, owned: true, project };
      }
    }
    return { db: null, owned: false, project };
  }

  function closeOwnedSelfHealDbForLifecycle(handle) {
    if (handle?.owned && handle.db && typeof handle.db.close === 'function') {
      try { handle.db.close(); } catch { /* ignore close error */ }
    }
  }

  function hasSelfHealRemediationTable(db) {
    if (!db || typeof db.prepare !== 'function') return true;
    try {
      return Boolean(db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'self_heal_remediations'",
      ).get());
    } catch {
      return false;
    }
  }

  function readLiveSelfHealConfigForLifecycle() {
    const dir = resolveSettingsStateDir(stateManager)
      || (PROJECT_DIR ? join(PROJECT_DIR, '.synapse') : null);
    if (dir && typeof loadSelfHealConfig === 'function') {
      try {
        return loadSelfHealConfig(dir);
      } catch (cfgErr) {
        log.warn('Failed to load live self-heal config; failing closed to defaults', {
          error: scrubEnvAndSecrets(cfgErr?.message || String(cfgErr)),
        });
      }
    }
    return undefined;
  }

  function extractSelfHealFindingId(taskObj, subtaskObj) {
    const fromSubtask = typeof subtaskObj?.meta?.findingId === 'string'
      ? subtaskObj.meta.findingId.trim()
      : '';
    if (fromSubtask) return fromSubtask;
    const fromTask = typeof taskObj?.metadata?.findingId === 'string'
      ? taskObj.metadata.findingId.trim()
      : '';
    if (fromTask && (taskObj?.metadata?.selfHeal === true || taskObj?.taskCategory === 'self-heal')) {
      return fromTask;
    }
    return null;
  }

  function deriveRepairAgentFromTask(taskObj) {
    const subtasks = Array.isArray(taskObj?.subtasks) ? taskObj.subtasks : [];
    const nonAuditWithAssignee = subtasks.filter(s => (
      s && !isReviewerSubtask(s) && typeof s.assignee === 'string' && s.assignee.trim().length > 0
    ));
    const latestDone = [...nonAuditWithAssignee].reverse().find(s => s.status === 'done');
    if (latestDone) return latestDone.assignee.trim();
    if (nonAuditWithAssignee.length > 0) return nonAuditWithAssignee[nonAuditWithAssignee.length - 1].assignee.trim();
    const taskAssignee = typeof taskObj?.assignee === 'string' ? taskObj.assignee.trim() : '';
    if (taskAssignee && taskAssignee !== 'system' && taskAssignee !== 'operator') return taskAssignee;
    return null;
  }

  const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
  const SELF_HEAL_SECRET_PATH_RE = /(?:^|\/)(\.env(?:\.[^/]+)?|auth\.json|\.?credentials[^/]*|.*\.(?:pem|key|p12|pfx))$/i;

  function finalizeSelfHealWorktreeOnBranch({
    projectDir,
    worktreePath,
    subtaskBranch,
    baseSha = null,
    commitMessage = 'fix(self-heal): repair commit',
  }) {
    if (!worktreePath || !existsSync(worktreePath) || !isGitRepo(worktreePath)) {
      return {
        ok: false,
        retained: false,
        error: 'Self-heal repair worktree is missing or not a git repository',
      };
    }
    const actualBranch = getCurrentBranch(worktreePath);
    if (actualBranch !== subtaskBranch) {
      return {
        ok: false,
        branchDrift: true,
        retained: true,
        actualBranch,
        expectedBranch: subtaskBranch,
        error: `Self-heal repair worktree drifted from ${subtaskBranch} to ${actualBranch || '(detached)'}`,
      };
    }
    const dirtyPaths = listDirtyWorktreePaths(worktreePath);
    const blockedPaths = dirtyPaths.filter((p) => SELF_HEAL_SECRET_PATH_RE.test(p));
    if (blockedPaths.length > 0) {
      return {
        ok: false,
        secretBlocked: true,
        retained: true,
        blockedPaths,
        error: `Self-heal repair worktree contains blocked secret path(s): ${blockedPaths.join(', ')}`,
      };
    }
    const blockedVaultPaths = findProtectedVaultPaths(dirtyPaths);
    if (blockedVaultPaths.length > 0) {
      return {
        ok: false,
        vaultGuardBlocked: true,
        retained: true,
        blockedPaths: blockedVaultPaths,
        error: `Refusing to commit protected vault path(s) in self-heal repair worktree: ${blockedVaultPaths.join(', ')}`,
      };
    }
    let committed = false;
    if (dirtyPaths.length > 0) {
      try {
        execFileSync('git', ['add', '-A'], {
          cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
        execFileSync('git', [
          '-c', 'core.hooksPath=/dev/null',
          '-c', 'user.name=Synapse Self-Heal',
          '-c', 'user.email=self-heal@synapse.local',
          'commit', '-q', '--no-verify', '-m', commitMessage,
        ], {
          cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
        committed = true;
      } catch (err) {
        return {
          ok: false,
          retained: true,
          error: `Failed to commit self-heal repair changes on ${subtaskBranch}: ${err.message}`,
        };
      }
    }
    let headSha = null;
    try {
      const rev = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
        cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim().toLowerCase();
      if (FULL_COMMIT_SHA_RE.test(rev)) headSha = rev;
    } catch { headSha = null; }
    if (!headSha) {
      return {
        ok: false,
        retained: true,
        error: `Could not resolve HEAD commit SHA in self-heal worktree on ${subtaskBranch}`,
      };
    }
    let changedFiles = [];
    if (baseSha && FULL_COMMIT_SHA_RE.test(String(baseSha).trim())) {
      try {
        changedFiles = execFileSync('git', ['diff', '--name-only', `${baseSha}..${headSha}`], {
          cwd: projectDir || worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        }).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      } catch { changedFiles = []; }
    }
    return {
      ok: true,
      merged: false,
      committed,
      noChanges: !committed && changedFiles.length === 0,
      headSha,
      changedFiles,
    };
  }

  function resolveSelfHealSourceBranch(taskObj, subtaskObj, remediation = null) {
    const candidates = [
      subtaskObj?.meta?.sourceBranch,
      taskObj?.metadata?.subtaskBranch,
      remediation?.subtaskBranch,
    ];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) {
        return c.trim();
      }
    }
    return null;
  }

  function resolvePinnedSelfHealReviewedSha(taskObj, subtaskObj) {
    const candidates = [
      subtaskObj?.meta?.reviewedSha,
      taskObj?.metadata?.reviewedSha,
    ];
    for (const c of candidates) {
      if (typeof c === 'string' && FULL_COMMIT_SHA_RE.test(c.trim())) {
        return c.trim().toLowerCase();
      }
    }
    return null;
  }

  function pinSelfHealReviewedShaBeforeReview({
    projectId,
    taskId,
    subtask,
    taskObj,
    workingDir = null,
  }) {
    const findingId = extractSelfHealFindingId(taskObj, subtask);
    if (!findingId) return null;
    if (resolvePinnedSelfHealReviewedSha(taskObj, subtask)) return null;

    let sourceBranch = resolveSelfHealSourceBranch(taskObj, subtask);
    let handle = null;
    try {
      if (!sourceBranch) {
        handle = resolveProjectSelfHealDbForLifecycle(projectId);
        if (handle?.db && hasSelfHealRemediationTable(handle.db)) {
          const remRow = handle.db.prepare(
            'SELECT subtask_branch FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
          ).get(projectId, findingId);
          if (typeof remRow?.subtask_branch === 'string' && remRow.subtask_branch.trim()) {
            sourceBranch = remRow.subtask_branch.trim();
          }
        }
      }
    } catch (dbErr) {
      log.warn('Failed to resolve self-heal source branch from remediation DB (non-fatal)', {
        projectId, taskId, subtaskId: subtask?.id, findingId,
        error: scrubEnvAndSecrets(dbErr?.message || String(dbErr)),
      });
    } finally {
      closeOwnedSelfHealDbForLifecycle(handle);
    }

    if (!sourceBranch || !isSafeBranchRef(sourceBranch)) {
      return null;
    }
    const repoDir = workingDir
      || (typeof stateManager?.getProject === 'function' ? stateManager.getProject(projectId)?.projectDir : null)
      || PROJECT_DIR
      || null;
    if (!repoDir || !isGitRepo(repoDir)) {
      return null;
    }

    try {
      const resolvedSha = execFileSync(
        'git',
        ['rev-parse', '--verify', `refs/heads/${sourceBranch}^{commit}`],
        { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim().toLowerCase();
      if (!FULL_COMMIT_SHA_RE.test(resolvedSha)) {
        return null;
      }
      subtask.meta = {
        ...(subtask.meta || {}),
        sourceBranch,
        reviewedSha: resolvedSha,
      };
      taskManager.updateSubtask(projectId, taskId, subtask.id, { meta: subtask.meta }, 'system');
      log.info('Pinned pre-review self-heal repair commit SHA (A10)', {
        projectId, taskId, subtaskId: subtask.id, findingId, sourceBranch, reviewedSha: resolvedSha,
      });
      return resolvedSha;
    } catch (pinErr) {
      log.warn('Could not pin pre-review self-heal repair commit SHA; review will fail closed if Tier-1 auto-merge is enabled', {
        projectId, taskId, subtaskId: subtask?.id, findingId, sourceBranch,
        error: scrubEnvAndSecrets(pinErr?.message || String(pinErr)),
      });
      return null;
    }
  }

  async function maybeRecordSelfHealReviewOutcome({
    projectId,
    taskId,
    channelId,
    subtask,
    taskObj,
    reviewAgentId,
    verdict,
    summary = null,
    findings = null,
    workingDir = null,
  }) {
    const findingId = extractSelfHealFindingId(taskObj, subtask);
    if (!findingId) return null;

    // A05/D10: Derive reviewer identity and provider strictly from persisted
    // orchestrator/agent records — never from payload or subtask metadata.
    const reviewAgent = agents?.[reviewAgentId] || null;
    const reviewProvider = typeof reviewAgent?.provider === 'string' && reviewAgent.provider.trim()
      ? reviewAgent.provider.trim()
      : null;
    if (!reviewProvider) {
      log.warn('Skipping self-heal review outcome: reviewer agent provider unavailable (fail-closed)', {
        projectId, taskId, subtaskId: subtask?.id, findingId, reviewAgentId,
      });
      return null;
    }

    const repairAgentId = deriveRepairAgentFromTask(taskObj);
    const repairAgent = repairAgentId ? (agents?.[repairAgentId] || null) : null;
    const repairProviderFromAgent = typeof repairAgent?.provider === 'string' && repairAgent.provider.trim()
      ? repairAgent.provider.trim()
      : null;

    // D10: Reject same-agent or same-provider review even if DB remediation row
    // holds a stale repair_provider from hunt dispatch time.
    if (repairAgentId && reviewAgentId && repairAgentId.toLowerCase() === reviewAgentId.toLowerCase()) {
      log.warn('Rejected self-heal self-review (D10): reviewAgentId matches repairAgentId', {
        projectId, taskId, subtaskId: subtask?.id, findingId, reviewAgentId, repairAgentId,
      });
      return null;
    }
    if (repairProviderFromAgent && repairProviderFromAgent.toLowerCase() === reviewProvider.toLowerCase()) {
      log.warn('Rejected self-heal same-provider review (D10)', {
        projectId, taskId, subtaskId: subtask?.id, findingId,
        repairAgentId, reviewAgentId, repairProvider: repairProviderFromAgent, reviewProvider,
      });
      return null;
    }

    let handle = null;
    try {
      handle = resolveProjectSelfHealDbForLifecycle(projectId);
      if (!handle?.db || !hasSelfHealRemediationTable(handle.db)) {
        return null;
      }

      const project = handle.project || null;
      const projectDir = project?.projectDir || workingDir || PROJECT_DIR || null;
      const targetBranch = project?.defaultBranch || project?.branch || 'main';
      const liveConfig = readLiveSelfHealConfigForLifecycle();

      const rawSourceBranch = resolveSelfHealSourceBranch(taskObj, subtask);
      // Never fall back to the reviewer subtask's own wtIntegration.postIntegrationHeadSha,
      // which tracks the reviewer worktree on the campaign base branch, not the repair commit.
      const reviewedSha = resolvePinnedSelfHealReviewedSha(taskObj, subtask);
      const hasPinnedRepairCommit = Boolean(
        rawSourceBranch && isSafeBranchRef(rawSourceBranch) && reviewedSha,
      );

      // Fail closed if Tier-1 auto-merge is enabled without a valid pinned
      // repair commit (sourceBranch + 40-hex reviewedSha): disable auto-merge
      // for this call so recordRepairReviewOutcome transitions cleanly to
      // awaiting_operator_approval instead of throwing MISSING_REVIEWED_SHA or
      // resolving without merging/canary and leaving state='healing'.
      if (verdict === 'PASS' && liveConfig?.tier1AutoMergeEnabled === true && !hasPinnedRepairCommit) {
        log.warn('Self-heal Tier-1 auto-merge failed closed to awaiting_operator_approval: missing valid pinned reviewedSha/sourceBranch (A10)', {
          projectId, taskId, subtaskId: subtask?.id, findingId,
          sourceBranch: rawSourceBranch,
          hasReviewedSha: Boolean(reviewedSha),
        });
      }
      const effectiveConfig = hasPinnedRepairCommit
        ? liveConfig
        : { ...DEFAULT_SELF_HEAL_CONFIG, ...(liveConfig || {}), tier1AutoMergeEnabled: false };

      const changedPaths = Array.isArray(taskObj?.metadata?.changedPaths)
        && taskObj.metadata.changedPaths.length > 0
        ? taskObj.metadata.changedPaths.filter(p => typeof p === 'string' && p.trim().length > 0)
        : undefined;

      const outcome = await recordRepairReviewOutcome(handle.db, {
        projectId,
        findingId,
        verdict,
        actor: reviewAgentId,
        reviewAgentId,
        reviewProvider,
        ...(repairAgentId ? { repairAgentId } : {}),
        ...(repairProviderFromAgent ? { repairProvider: repairProviderFromAgent } : {}),
        ...(effectiveConfig ? { config: effectiveConfig } : {}),
        ...(projectDir ? { projectDir, baseDir: projectDir } : {}),
        targetBranch,
        ...(hasPinnedRepairCommit ? { sourceBranch: rawSourceBranch, reviewedSha } : {}),
        ...(changedPaths ? { changedPaths } : {}),
        ...(hasPinnedRepairCommit && selfHealCanaryOptions ? { canary: selfHealCanaryOptions } : {}),
        ...(summary ? { summary } : {}),
        ...(Array.isArray(findings) && findings.length > 0 ? { findings } : {}),
        isPauseAllActive: () => {
          if (!isSelfHealPauseAllActive) return false;
          try { return Boolean(isSelfHealPauseAllActive()); } catch { return true; }
        },
      });

      const nextState = outcome?.remediation?.state || 'unknown';
      log.info('Recorded self-heal repair review outcome', {
        projectId, taskId, subtaskId: subtask?.id, findingId, verdict,
        outcome: outcome?.outcome || null,
        state: nextState,
        requiresOperatorApproval: Boolean(outcome?.requiresOperatorApproval),
        rolledBack: Boolean(outcome?.rolledBack),
      });

      if (outcome?.outcome) {
        addMessage(projectId, channelId, 'System',
          `Self-heal finding ${findingId} review ${verdict} (@${reviewAgentId}) -> ${nextState} (${outcome.outcome})`,
          'system');
      }

      return outcome;
    } catch (shErr) {
      log.warn('Failed to record self-heal repair review outcome (non-fatal)', {
        projectId, taskId, subtaskId: subtask?.id, findingId, verdict,
        code: shErr?.code || null,
        error: scrubEnvAndSecrets(shErr?.message || String(shErr)),
      });
      return null;
    } finally {
      closeOwnedSelfHealDbForLifecycle(handle);
    }
  }

  let strategistEvaluate = deps.strategistEvaluate || null; // injected later for circular dep
  let heartbeatRunning = false;

  // Agent cookies — punch-in/punch-out tracking. Replaces busyAgents Set.
  // Source of truth = subtask state (tasks.json), cache reconciled every heartbeat.
  // A released agent may free a reviewer, so the orchestrator hooks check-in to
  // the PR review eligibility wake.
  const agentCookies = createAgentCookies({
    taskManager, stateManager, sandbox, agents, config,
    onCheckin: deps.onAgentCheckin || null,
  });
  // Compatibility alias: callers that used busyAgents.has() work unchanged with agentCookies.has()
  const busyAgents = agentCookies;

  // Phase 1A: Shared-Pool K-Slot Arbiter & Single Authoritative Execution Contract
  const poolArbiter = deps.poolArbiter || new SharedPoolArbiter({
    maxConcurrentPoolSessions: config.executionContract?.maxConcurrentPoolSessions ?? 4,
    poolLimits: config.executionContract?.poolLimits,
    evictionCooldownMs: config.executionContract?.evictionCooldownMs ?? 600_000,
  });
  const executionContractStatePath = deps.executionContractStatePath !== undefined
    ? deps.executionContractStatePath
    : (PROJECT_DIR ? join(PROJECT_DIR, '.synapse/execution-contract-state.json') : null);
  const executionContract = deps.executionContract || new ExecutionContract({
    poolArbiter,
    leaseMs: config.executionContract?.leaseMs ?? 720_000,
    statePath: executionContractStatePath,
  });

  // Helper: collect all currently live attempt IDs across executionContract,
  // loopStore, agentCookies (including persisted subtask attemptId), and sandbox.
  function collectLiveAttemptIds({ excludeAttemptId = null } = {}) {
    const ids = activeWorktreeAttemptIds(executionContract, loopStore);
    try {
      if (typeof agentCookies?.entries === 'function') {
        for (const [, cookie] of agentCookies.entries()) {
          if (!cookie) continue;
          if (typeof cookie.attemptId === 'string' && cookie.attemptId.trim()) {
            ids.add(cookie.attemptId.trim());
          }
          if (cookie.projectId && cookie.taskId && cookie.subtaskId && taskManager?.getTask) {
            try {
              const t = taskManager.getTask(cookie.projectId, cookie.taskId);
              const st = t?.subtasks?.find(s => s.id === cookie.subtaskId);
              const attId = st?.meta?.attemptId;
              if (typeof attId === 'string' && attId.trim()) {
                ids.add(attId.trim());
              }
            } catch { /* fail-soft */ }
          }
        }
      }
    } catch { /* fail-soft */ }
    try {
      if (typeof sandbox?.getActiveProcesses === 'function') {
        for (const proc of sandbox.getActiveProcesses()) {
          if (proc && typeof proc.attemptId === 'string' && proc.attemptId.trim()) {
            ids.add(proc.attemptId.trim());
          }
        }
      }
    } catch { /* fail-soft */ }
    if (excludeAttemptId) ids.delete(excludeAttemptId);
    return ids;
  }

  // Fail-soft containment reaper helper: never throws, logs only counts (A08).
  async function reapAttemptProcessesSafely({
    attemptId = null,
    worktreePath = null,
    phase = 'teardown',
    excludeAttemptId = null,
    graceMs = 250,
  } = {}) {
    if (!attemptId && !worktreePath) return { reaped: 0 };
    try {
      const result = await reapEscaped({
        attemptId: attemptId || null,
        worktreePath: worktreePath || null,
        activeAttemptIds: collectLiveAttemptIds({ excludeAttemptId }),
        graceMs,
      });
      const reaped = Number(result?.reaped || 0);
      if (reaped > 0) {
        log.info('Reaped escaped descendant processes around worktree teardown', {
          phase,
          attemptId: attemptId || null,
          reaped,
        });
      }
      return result || { reaped };
    } catch (err) {
      log.warn('Fail-soft escaped process reap failed', {
        phase,
        attemptId: attemptId || null,
        error: err?.code || err?.message || String(err),
      });
      return { reaped: 0, error: true };
    }
  }

  function triggerAttemptProcessReap(opts) {
    try {
      Promise.resolve(reapAttemptProcessesSafely(opts)).catch(() => {});
    } catch { /* strictly fail-soft */ }
  }

  // Finding #2: Install shared pool boundary across all agents so non-subtask dispatches
  // (strategist, planTask, reviewTask, PR review, chat execution, etc.) enforce K-slots & eviction.
  installSharedPoolBoundary(agents, poolArbiter, { executionContract });

  const cleanupSalvageRefsSafely = (projectId, taskId, subtaskId, reason) => {
    if (!projectId || !taskId || !subtaskId) return;
    try {
      const projDir = stateManager?.getProject?.(projectId)?.projectDir || null;
      if (!projDir || !isGitRepo(projDir)) return;
      cleanupSubtaskSalvageRefs({ projectDir: projDir, taskId, subtaskId });
    } catch (err) {
      log.warn('Failed to clean up subtask salvage refs (non-fatal)', {
        projectId, taskId, subtaskId, reason, error: err.message,
      });
    }
  };

  function isLikelySelfHealRepairTask(taskObj) {
    if (!taskObj || typeof taskObj !== 'object') return false;
    return Boolean(
      taskObj.metadata?.selfHeal === true
      || taskObj.taskCategory === 'self-heal'
      || (typeof taskObj.metadata?.findingId === 'string' && taskObj.metadata.findingId.trim())
    );
  }

  const SELF_HEAL_REPAIR_TERMINAL_STATUSES = new Set(['failed', 'cancelled', 'done', 'archived']);

  function maybeHandleSelfHealRepairTaskTerminal({
    projectId,
    taskId,
    status,
    reason = null,
    actor = 'system',
  } = {}) {
    if (!projectId || !taskId) return null;
    const normalizedStatus = typeof status === 'string' ? status.trim().toLowerCase() : '';
    if (!SELF_HEAL_REPAIR_TERMINAL_STATUSES.has(normalizedStatus)) return null;

    let taskObj = null;
    try {
      taskObj = typeof taskManager?.getTaskReadOnly === 'function'
        ? taskManager.getTaskReadOnly(projectId, taskId)
        : (typeof taskManager?.getTask === 'function' ? taskManager.getTask(projectId, taskId) : null);
    } catch { /* proceed best-effort */ }

    if (taskObj && !isLikelySelfHealRepairTask(taskObj)) return null;

    const effectiveReason = (typeof reason === 'string' && reason.trim())
      ? reason.trim()
      : (typeof taskObj?.failureReason === 'string' && taskObj.failureReason.trim()
          ? taskObj.failureReason.trim()
          : (typeof taskObj?.error === 'string' && taskObj.error.trim()
              ? taskObj.error.trim()
              : null));

    let shHandle = null;
    try {
      shHandle = resolveProjectSelfHealDbForLifecycle(projectId, { readonly: false });
      if (!shHandle?.db || !hasSelfHealRemediationTable(shHandle.db)) return null;
      const result = handleRepairTaskTerminal(shHandle.db, {
        projectId,
        taskId,
        status: normalizedStatus,
        reason: effectiveReason,
        actor: actor || 'system',
        source: 'task_terminal_hook',
        config: readLiveSelfHealConfigForLifecycle(),
      });
      if (result?.transitioned) {
        log.info('Exited self-heal remediation(s) from healing after repair task terminal state', {
          projectId,
          taskId,
          status: normalizedStatus,
          transitionedCount: result.transitionedCount,
          findingIds: result.updated.map((u) => u.findingId),
        });
      }
      return result;
    } catch (err) {
      log.warn('Failed to handle self-heal repair task terminal transition (non-fatal)', {
        projectId,
        taskId,
        status: normalizedStatus,
        error: scrubEnvAndSecrets(err?.message || String(err)),
      });
      return null;
    } finally {
      closeOwnedSelfHealDbForLifecycle(shHandle);
    }
  }

  function maybeReconcileSelfHealRemediations(projectId) {
    if (!projectId) return null;
    let readHandle = null;
    let needsWrite = false;
    try {
      readHandle = resolveProjectSelfHealDbForLifecycle(projectId, { readonly: true });
      if (!readHandle?.db || !hasSelfHealRemediationTable(readHandle.db)) return null;
      const healingRows = readHandle.db.prepare(`
        SELECT finding_id, task_id
        FROM self_heal_remediations
        WHERE project_id = ? AND state = 'healing' AND task_id IS NOT NULL
      `).all(projectId);
      if (healingRows.length === 0) return null;
      for (const row of healingRows) {
        const task = typeof taskManager?.getTaskReadOnly === 'function'
          ? taskManager.getTaskReadOnly(projectId, row.task_id)
          : (typeof taskManager?.getTask === 'function' ? taskManager.getTask(projectId, row.task_id) : null);
        const status = typeof task?.status === 'string' ? task.status.trim().toLowerCase() : '';
        if (SELF_HEAL_REPAIR_TERMINAL_STATUSES.has(status)) {
          needsWrite = true;
          break;
        }
      }
    } catch (err) {
      log.warn('Skipping self-heal remediation reconcile check (non-fatal)', {
        projectId,
        error: scrubEnvAndSecrets(err?.message || String(err)),
      });
      return null;
    } finally {
      closeOwnedSelfHealDbForLifecycle(readHandle);
    }

    if (!needsWrite) return null;

    let writeHandle = null;
    try {
      writeHandle = resolveProjectSelfHealDbForLifecycle(projectId, { readonly: false });
      if (!writeHandle?.db || !hasSelfHealRemediationTable(writeHandle.db)) return null;
      const result = reconcileSelfHealRemediations(writeHandle.db, {
        projectId,
        taskManager,
        config: readLiveSelfHealConfigForLifecycle(),
        actor: 'system',
      });
      if (result?.transitionedCount > 0) {
        log.info('Reconciled stuck healing self-heal remediation(s) from terminal repair task(s)', {
          projectId,
          checkedCount: result.checkedCount,
          transitionedCount: result.transitionedCount,
          findingIds: result.transitioned.map((u) => u.findingId),
        });
      }
      return result;
    } catch (err) {
      log.warn('Failed to reconcile self-heal remediations during heartbeat (non-fatal)', {
        projectId,
        error: scrubEnvAndSecrets(err?.message || String(err)),
      });
      return null;
    } finally {
      closeOwnedSelfHealDbForLifecycle(writeHandle);
    }
  }

  // Finding #1: Wire persisted claim expiry, requeue, and operator task/subtask cancellation
  // directly into ExecutionContract cancellation so stale workers are immediately fenced & aborted.
  // Also delete refs/synapse/salvage/<taskId>/<subtaskId>/* on terminal cancelled task/subtask paths
  // (never on retry/requeue/re-interruption).
  if (typeof taskManager?.onSubtaskInvalidated === 'function') {
    taskManager.onSubtaskInvalidated((evt) => {
      if (!evt) return;
      if (evt.type === 'task_cancelled') {
        executionContract.cancelTaskAttempts(evt.projectId, evt.taskId, evt.reason || 'task_cancelled');
        maybeHandleSelfHealRepairTaskTerminal({
          projectId: evt.projectId,
          taskId: evt.taskId,
          status: 'cancelled',
          reason: evt.reason || 'task_cancelled',
          actor: evt.agent || 'system',
        });
        try {
          const cancelledTask = taskManager.getTask?.(evt.projectId, evt.taskId);
          for (const st of (cancelledTask?.subtasks || [])) {
            if (st?.id) cleanupSalvageRefsSafely(evt.projectId, evt.taskId, st.id, 'task_cancelled');
          }
        } catch (err) {
          log.warn('Failed to enumerate cancelled task subtasks for salvage ref cleanup', {
            projectId: evt.projectId, taskId: evt.taskId, error: err.message,
          });
        }
      } else if (evt.subtaskId) {
        executionContract.cancelSubtaskAttempts(
          { projectId: evt.projectId, taskId: evt.taskId, subtaskId: evt.subtaskId },
          evt.reason || evt.type || 'subtask_invalidated'
        );
        if (evt.type === 'subtask_cancelled') {
          cleanupSalvageRefsSafely(evt.projectId, evt.taskId, evt.subtaskId, 'subtask_cancelled');
        }
      }
    });
  }

  // Opus P1-4: Exit healing -> needs_operator_attention immediately when a
  // linked self-heal repair task transitions to a terminal status (failed,
  // cancelled, done, or archived) without a recorded review outcome.
  if (typeof eventBus?.on === 'function') {
    eventBus.on('task:status_changed', (evt) => {
      if (!evt) return;
      const st = typeof evt.status === 'string' ? evt.status.trim().toLowerCase() : '';
      if (!SELF_HEAL_REPAIR_TERMINAL_STATUSES.has(st)) return;
      maybeHandleSelfHealRepairTaskTerminal({
        projectId: evt.projectId,
        taskId: evt.taskId,
        status: st,
        reason: evt.reason || null,
        actor: evt.agent || 'system',
      });
    });
  }

  // Cross-project pattern scan state
  let lastPatternScanAt = 0;
  let lastSessionPruneAt = 0;
  const SESSION_PRUNE_COOLDOWN_MS = 60 * 60 * 1000;
  const PATTERN_SCAN_COOLDOWN_MS = 4 * 60 * 60 * 1000; // 4 hours

  // Provider dispatch rate log — persisted multi-window sliding log (1h / 24h / 7d)
  // Map<paceKey, number[]> — timestamps of dispatches retained up to weeklyWindowMs
  const providerDispatchLog = new Map();
  // Map<paceKey, { maxPerWindow?: number, maxPerDay?: number, maxPerWeek?: number }>
  const paceOverrides = new Map();
  const paceLogPath = deps.paceLogPath !== undefined
    ? deps.paceLogPath
    : (PROJECT_DIR ? join(PROJECT_DIR, '.synapse', 'pace-log.json') : null);

  function _paceRetentionMs() {
    return Math.max(
      config.pace?.windowMs ?? 3_600_000,
      config.pace?.dailyWindowMs ?? 86_400_000,
      config.pace?.weeklyWindowMs ?? 7 * 86_400_000
    );
  }

  function _loadPaceLog() {
    if (!paceLogPath || !existsSync(paceLogPath)) return;
    try {
      const raw = JSON.parse(readFileSync(paceLogPath, 'utf8'));
      const cutoff = Date.now() - _paceRetentionMs();
      for (const [k, arr] of Object.entries(raw?.entries || {})) {
        if (!Array.isArray(arr)) continue;
        const valid = arr.filter(t => typeof t === 'number' && Number.isFinite(t) && t > cutoff).sort((a, b) => a - b);
        if (valid.length > 0) providerDispatchLog.set(k, valid);
      }
    } catch (err) {
      log.warn('Pace log load failed (starting empty)', { error: err.message });
    }
  }

  function _persistPaceLog() {
    if (!paceLogPath) return;
    try {
      const now = Date.now();
      const cutoff = now - _paceRetentionMs();
      const maxFuture = now + 60_000;
      const entries = {};
      for (const [k, arr] of providerDispatchLog.entries()) {
        const active = arr.filter(t => t > cutoff && t <= maxFuture);
        if (active.length > 0) entries[k] = active;
      }
      const tmp = `${paceLogPath}.${process.pid}.${now}.tmp`;
      writeFileSync(tmp, JSON.stringify({ updatedAt: new Date(now).toISOString(), entries }, null, 2));
      renameSync(tmp, paceLogPath);
    } catch { /* non-fatal in ephemeral test dirs */ }
  }

  _loadPaceLog();

  function _resolvePaceCaps(paceKey, provider, model = null) {
    const ov = paceOverrides.get(paceKey);
    const provOv = paceKey !== provider ? paceOverrides.get(provider) : null;
    const subKey = model || (paceKey.includes(':') ? paceKey.slice(paceKey.indexOf(':') + 1) : null);
    const fallback = config.pace.bucketFallbacks;
    // Exact bucket/model override & exact bucket/model defaults (including internal bucketFallbacks)
    // MUST win over a coarse provider-level override.
    const maxPerWindow = ov?.maxPerWindow
      ?? (subKey ? config.pace.maxPerModel?.[subKey] : undefined)
      ?? config.pace.maxPerProvider?.[paceKey]
      ?? fallback?.maxPerProvider?.[paceKey]
      ?? provOv?.maxPerWindow
      ?? config.pace.maxPerProvider?.[provider]
      ?? fallback?.maxPerProvider?.[provider];
    const maxPerDay = ov?.maxPerDay
      ?? config.pace.maxPerDay?.[paceKey]
      ?? fallback?.maxPerDay?.[paceKey]
      ?? provOv?.maxPerDay
      ?? config.pace.maxPerDay?.[provider]
      ?? fallback?.maxPerDay?.[provider];
    const maxPerWeek = ov?.maxPerWeek
      ?? config.pace.maxPerWeek?.[paceKey]
      ?? fallback?.maxPerWeek?.[paceKey]
      ?? provOv?.maxPerWeek
      ?? config.pace.maxPerWeek?.[provider]
      ?? fallback?.maxPerWeek?.[provider];
    return { maxPerWindow, maxPerDay, maxPerWeek };
  }

  function _evalWindow(stamps, windowMs, cap, now) {
    const maxFuture = now + 60_000;
    const active = stamps.filter(t => t > now - windowMs && t <= maxFuture);
    const used = active.length;
    const blocked = cap !== undefined && cap !== null && used >= cap;
    let nextFreeSec = 0;
    if (blocked) {
      if (cap <= 0) {
        nextFreeSec = Math.max(1, Math.round(windowMs / 1000));
      } else {
        const idx = Math.max(0, used - cap);
        const pivot = active[idx] ?? active[0] ?? now;
        nextFreeSec = Math.max(1, Math.round(Math.max(0, pivot + windowMs - now) / 1000));
      }
    }
    return { used, max: cap ?? null, blocked, nextFreeSec };
  }

  /**
   * Check if a dispatch is allowed by the multi-window pace gate (1h / 24h / 7d).
   * Returns { allowed, used, max, nextFreeSec, blockedWindow, daily, weekly }
   * Does NOT consume a slot — call recordPaceDispatch() after a successful claim/dispatch.
   */
  function countByBackend(targetBackendKey) {
    if (!targetBackendKey || typeof agentCookies?.keys !== 'function') return 0;
    let count = 0;
    for (const busyId of agentCookies.keys()) {
      const busyAgent = agents?.[busyId];
      if (!busyAgent) continue;
      if (backendKeyFor(busyAgent) === targetBackendKey) count++;
    }
    return count;
  }

  function isConcurrencyCapBlocked(agent, agentProvider) {
    const { providerCap, backendKey, backendCap } = concurrencyLimitsFor(agent, config);
    if (typeof providerCap === 'number' && providerCap > 0) {
      if (agentCookies.countByProvider(agentProvider) >= providerCap) return true;
    }
    if (backendKey && typeof backendCap === 'number' && backendCap > 0) {
      if (countByBackend(backendKey) >= backendCap) return true;
    }
    return false;
  }

  function isPaceAllowed(provider, model = null, options = {}) {
    const agent = options.agent ?? { provider, model };
    const quota = stateManager.providerQuotas;
    const key = quotaKeyForAgent(agent);
    if (key && quota && !isLocalInference(agent)) {
      const { providerCap, backendCap } = concurrencyLimitsFor(agent, config);
      const current = quota.telemetry(key, {
        intent: options.intent ?? 'autonomous',
        inFlight: options.inFlight ?? agentCookies.countByProvider(provider),
        concurrencyCap: options.concurrencyCap ?? providerCap ?? backendCap ?? Infinity,
      });
      if (!current.allowed || current.metering === 'electricity' || !quota.read(key).budget.pacingEnabled ||
          current.windows.some(window => window.remaining !== null)) {
        const window = current.windows.find(window => window.id === current.windowId);
        return { ...current, used: window?.used ?? 0, max: window?.ceiling ?? Infinity,
          nextFreeSec: Math.ceil(current.waitMs / 1000), blockedWindow: current.windowId ?? null };
      }
    }
    if (!config.pace?.enabled) return { allowed: true, used: 0, max: Infinity, nextFreeSec: 0 };
    // Local providers run on-premise hardware — no cloud quotas, never pace-gated.
    if (config.pace.localProviders?.has(provider) || isLocalInference(agent)) {
      return { allowed: true, used: 0, max: Infinity, nextFreeSec: 0 };
    }

    const paceKey = quotaBucketKey(provider, model) || provider;
    const { maxPerWindow, maxPerDay, maxPerWeek } = _resolvePaceCaps(paceKey, provider, model);
    if (maxPerWindow === undefined && maxPerDay === undefined && maxPerWeek === undefined) {
      return { allowed: true, used: 0, max: Infinity, nextFreeSec: 0 };
    }

    const now = Date.now();
    const retentionCutoff = now - _paceRetentionMs();
    const maxFuture = now + 60_000;
    const stamps = (providerDispatchLog.get(paceKey) ?? []).filter(t => t > retentionCutoff && t <= maxFuture);
    providerDispatchLog.set(paceKey, stamps);

    const hourly = _evalWindow(stamps, config.pace.windowMs ?? 3_600_000, maxPerWindow, now);
    const daily = _evalWindow(stamps, config.pace.dailyWindowMs ?? 86_400_000, maxPerDay, now);
    const weekly = _evalWindow(stamps, config.pace.weeklyWindowMs ?? 7 * 86_400_000, maxPerWeek, now);

    if (hourly.blocked || daily.blocked || weekly.blocked) {
      // Align with getPaceGateStatus: report the LONGEST blocking window & wait so
      // callers/schedulers/UI never see contradictory recovery estimates.
      const blocking = [
        weekly.blocked ? { w: '7d', info: weekly } : null,
        daily.blocked ? { w: '24h', info: daily } : null,
        hourly.blocked ? { w: '1h', info: hourly } : null,
      ].filter(Boolean).sort((a, b) => b.info.nextFreeSec - a.info.nextFreeSec)[0];
      return {
        allowed: false,
        used: blocking.info.used,
        max: blocking.info.max,
        nextFreeSec: blocking.info.nextFreeSec,
        blockedWindow: blocking.w,
        daily,
        weekly,
      };
    }
    return { allowed: true, used: hourly.used, max: hourly.max ?? Infinity, nextFreeSec: 0, blockedWindow: null, daily, weekly };
  }

  /**
   * Providers this installation dispatches through: every configured cloud
   * agent's provider, plus any provider an operator override, an explicit
   * SYNAPSE_PACE_MAX* env value, or a within-retention dispatch has touched.
   */
  function paceProvidersInUse() {
    const inUse = new Set();
    for (const agent of Object.values(agents || {})) {
      if (!agent || typeof agent !== 'object') continue;
      const provider = String(agent.provider || '').trim().toLowerCase();
      if (!provider || config.pace?.localProviders?.has(provider) || isLocalInference(agent)) continue;
      inUse.add(provider);
    }
    const now = Date.now();
    const retentionCutoff = now - _paceRetentionMs();
    const maxFuture = now + 60_000;
    for (const key of paceOverrides.keys()) {
      const provider = String(key).trim().toLowerCase().split(':')[0];
      if (provider) inUse.add(provider);
    }
    for (const key of (config.pace?.explicitEnvKeys || [])) {
      const provider = String(key).trim().toLowerCase().split(':')[0];
      if (provider) inUse.add(provider);
    }
    for (const [key, stamps] of providerDispatchLog.entries()) {
      if ((stamps || []).some(t => t > retentionCutoff && t <= maxFuture)) {
        const provider = String(key).trim().toLowerCase().split(':')[0];
        if (provider) inUse.add(provider);
      }
    }
    return inUse;
  }

  /**
   * Whether the settings read model lists a statically configured pace bucket.
   * Provider-level defaults (claude, codex, …) are listed from maxPer*;
   * sub-bucket defaults (antigravity:argon) are only listed while their
   * provider is in use so a clean install never emits phantom rows (U11, A02).
   * Listing never affects enforcement: isPaceAllowed resolves the bucket from
   * the dispatch itself (including config.pace.bucketFallbacks).
   */
  function isPaceBucketListed(paceKey, inUse = paceProvidersInUse()) {
    const key = String(paceKey);
    if (!key.includes(':')) return true;
    return inUse.has(key.split(':')[0].toLowerCase());
  }

  /** Read current pace gate state for active providers/buckets — used by health & settings endpoints. */
  function getPaceGateStatus() {
    if (!config.pace?.enabled) return {};
    const now = Date.now();
    const windowMs = config.pace.windowMs ?? 3_600_000;
    const dailyWindowMs = config.pace.dailyWindowMs ?? 86_400_000;
    const weeklyWindowMs = config.pace.weeklyWindowMs ?? 7 * 86_400_000;
    const retentionCutoff = now - _paceRetentionMs();
    const maxFuture = now + 60_000;
    const activeProviders = new Set();
    const activeBuckets = new Set();
    const fallback = config.pace.bucketFallbacks;
    const allKeys = new Set([
      ...Object.keys(config.pace.maxPerProvider || {}),
      ...Object.keys(config.pace.maxPerDay || {}),
      ...Object.keys(config.pace.maxPerWeek || {}),
      ...paceOverrides.keys(),
      ...providerDispatchLog.keys(),
    ]);
    for (const agent of Object.values(agents || {})) {
      if (!agent || typeof agent !== 'object') continue;
      const provider = String(agent.provider || '').trim().toLowerCase();
      if (!provider) continue;
      if (config.pace.localProviders?.has(provider) || isLocalInference(agent)) continue;
      activeProviders.add(provider);
      const bucket = quotaBucketKey(provider, agent.model);
      if (bucket) activeBuckets.add(bucket);
      if (fallback) {
        const key = bucket || provider;
        if (key in (fallback.maxPerProvider || {}) || key in (fallback.maxPerDay || {}) || key in (fallback.maxPerWeek || {})) {
          allKeys.add(key);
        }
      }
    }
    const explicitEnvKeys = new Set(config.pace.explicitEnvKeys || []);
    const result = {};
    for (const paceKey of allKeys) {
      const stamps = (providerDispatchLog.get(paceKey) ?? []).filter(t => t > retentionCutoff && t <= maxFuture);
      const isActive = paceOverrides.has(paceKey)
        || explicitEnvKeys.has(paceKey)
        || stamps.length > 0
        || activeBuckets.has(paceKey)
        || activeProviders.has(paceKey);
      if (!isActive) continue;
      const provider = paceKey.includes(':') ? paceKey.split(':')[0] : paceKey;
      const subKey = paceKey.includes(':') ? paceKey.slice(paceKey.indexOf(':') + 1) : null;
      const { maxPerWindow, maxPerDay, maxPerWeek } = _resolvePaceCaps(paceKey, provider, subKey);
      const hourly = _evalWindow(stamps, windowMs, maxPerWindow, now);
      const daily = _evalWindow(stamps, dailyWindowMs, maxPerDay, now);
      const weekly = _evalWindow(stamps, weeklyWindowMs, maxPerWeek, now);
      const blocked = hourly.blocked || daily.blocked || weekly.blocked;
      const nextFreeSec = Math.max(hourly.nextFreeSec, daily.nextFreeSec, weekly.nextFreeSec);
      result[paceKey] = {
        used: hourly.used,
        max: hourly.max,
        dailyUsed: daily.used,
        dailyMax: daily.max,
        dailyBlocked: daily.blocked,
        weeklyUsed: weekly.used,
        weeklyMax: weekly.max,
        weeklyBlocked: weekly.blocked,
        blocked,
        blockedWindow: hourly.blocked ? '1h' : (daily.blocked ? '24h' : (weekly.blocked ? '7d' : null)),
        nextFreeSec,
      };
    }
    return result;
  }

  function setPaceOverride(providerOrModel, maxPerWindowOrConfig) {
    if (!config.pace) return false;
    if (maxPerWindowOrConfig === null || maxPerWindowOrConfig === undefined) {
      paceOverrides.delete(providerOrModel);
      return true;
    }
    if (typeof maxPerWindowOrConfig === 'number') {
      const prev = paceOverrides.get(providerOrModel) || {};
      paceOverrides.set(providerOrModel, { ...prev, maxPerWindow: maxPerWindowOrConfig });
      return true;
    }
    if (typeof maxPerWindowOrConfig === 'object') {
      const next = { ...(paceOverrides.get(providerOrModel) || {}) };
      for (const field of ['maxPerWindow', 'maxPerDay', 'maxPerWeek']) {
        if (field in maxPerWindowOrConfig) {
          if (maxPerWindowOrConfig[field] === null || maxPerWindowOrConfig[field] === undefined) {
            delete next[field];
          } else if (typeof maxPerWindowOrConfig[field] === 'number' && maxPerWindowOrConfig[field] >= 0) {
            next[field] = maxPerWindowOrConfig[field];
          }
        }
      }
      if (Object.keys(next).length === 0) paceOverrides.delete(providerOrModel);
      else paceOverrides.set(providerOrModel, next);
      return true;
    }
    return false;
  }

  /** Record a successful dispatch — called AFTER CAS claim or dispatch starts (not on check). */
  function recordPaceDispatch(provider, model = null, agent = { provider, model }) {
    if (isLocalInference(agent)) return;
    const quotaKey = quotaKeyForAgent(agent);
    const quota = stateManager.providerQuotas;
    if (quotaKey && quota) {
      if (quota.read(quotaKey).budget.metering === 'electricity') return;
      quota.recordDispatch(quotaKey);
    }
    if (!config.pace?.enabled) return;
    if (config.pace.localProviders?.has(provider) || isLocalInference({ provider, model })) return;
    const paceKey = quotaBucketKey(provider, model) || provider;
    const now = Date.now();
    const cutoff = now - _paceRetentionMs();
    const stamps = (providerDispatchLog.get(paceKey) ?? []).filter(t => t > cutoff);
    stamps.push(now);
    providerDispatchLog.set(paceKey, stamps);
    _persistPaceLog();
  }
  const pendingDispatch = new Set(); // taskIds scheduled for daemon wakeup (prevents double-scheduling)
  const lastNoAgentReport = new Map(); // taskId → { time, nextAvailable } — suppresses repeated messages
  const plannerProviderInFlight = new Map(); // provider -> count (task planning only)

  // ─── Pull model state ─────────────────────────────────────────
  // activePickups kept for backward compat with health endpoint but no longer
  // used as a concurrency guard — agentCookies + CAS subtask claim handle mutual exclusion.
  let activePickups = 0;
  let idleLoopsActive = false;
  let lifecycleGeneration = 0;
  const idleLoopTimers = new Map(); // agentId → current timer (initial AND rescheduled polls — every pending timer must be cancellable on stop)
  const inFlightIdlePolls = new Set(); // agentIds currently executing seekAndExecute via idle poll
  const pendingWake = new Set(); // agentIds with a coalesced wake requested while in-flight
  const agentWakeTimers = new Map(); // agentId → debounced event-driven wake timer
  const lastAgentWakeAt = new Map(); // agentId → epoch ms of last fired event-driven wake
  let planningWakeTimer = null;
  let planningWakePending = false;
  let planningWakeAll = false;
  const planningWakeProjectIds = new Set();
  const WAKE_COALESCE_MS = Number.isFinite(config.tasks?.wakeCoalesceMs) ? Math.max(0, config.tasks.wakeCoalesceMs) : 150;
  const WAKE_JITTER_MS = Number.isFinite(config.tasks?.wakeJitterMs) ? Math.max(0, config.tasks.wakeJitterMs) : 250;
  const WAKE_AGENT_COOLDOWN_MS = Number.isFinite(config.tasks?.wakeAgentCooldownMs) ? Math.max(0, config.tasks.wakeAgentCooldownMs) : 1000;
  const wakeRandom = typeof deps.wakeRandom === 'function' ? deps.wakeRandom : Math.random;

  function computeWakeDelayMs() {
    if (WAKE_JITTER_MS <= 0) return WAKE_COALESCE_MS;
    const r = Math.max(0, Math.min(0.999999, Number(wakeRandom()) || 0));
    return WAKE_COALESCE_MS + Math.floor(r * (WAKE_JITTER_MS + 1));
  }

  function clearWakeTimers() {
    for (const t of agentWakeTimers.values()) clearTimeout(t);
    agentWakeTimers.clear();
    pendingWake.clear();
    if (planningWakeTimer) {
      clearTimeout(planningWakeTimer);
      planningWakeTimer = null;
    }
    planningWakePending = false;
    planningWakeAll = false;
    planningWakeProjectIds.clear();
  }

  // ─── Heartbeat state ──────────────────────────────────────────
  let lastHeartbeatCompleted = Date.now(); // updated at end of each successful heartbeatTick
  const HEARTBEAT_STALL_MS = config.tasks.heartbeatStallMs || 300000;

  function plannerProviderConcurrencyCap(providerOrAgent) {
    const limits = concurrencyLimitsFor(providerOrAgent, config);
    const cap = limits.providerCap ?? limits.backendCap;
    return Number.isFinite(cap) && cap > 0 ? cap : Number.POSITIVE_INFINITY;
  }

  function tryAcquirePlannerProviderSlot(provider, agent = null) {
    const cap = plannerProviderConcurrencyCap(agent || provider);
    if (!Number.isFinite(cap)) return true;
    const current = plannerProviderInFlight.get(provider) || 0;
    if (current >= cap) return false;
    plannerProviderInFlight.set(provider, current + 1);
    return true;
  }

  function releasePlannerProviderSlot(provider, agent = null) {
    const cap = plannerProviderConcurrencyCap(agent || provider);
    if (!Number.isFinite(cap)) return;
    const current = plannerProviderInFlight.get(provider) || 0;
    if (current <= 1) plannerProviderInFlight.delete(provider);
    else plannerProviderInFlight.set(provider, current - 1);
  }

  function isAgentPlanningNow(agentId) {
    if (!thinkingAgents || thinkingAgents.size === 0) return false;
    const suffix = `#${agentId}`;
    for (const key of thinkingAgents) {
      if (typeof key === 'string' && key.endsWith(suffix)) return true;
    }
    return false;
  }

  const TRANSIENT_POOL_EVICTION_RE = /pool_eviction_tripped|in eviction cooldown/i;
  const TRANSIENT_POOL_BUSY_RE = /pool_capacity_exhausted|duplicate[_ ]spawn|already has an active process|per-agent exclusivity/i;

  function classifyTransientPoolError(err) {
    const code = String(err?.code || '');
    const msg = String(err?.message || err || '');
    if (TRANSIENT_POOL_EVICTION_RE.test(code) || TRANSIENT_POOL_EVICTION_RE.test(msg)) {
      return 'eviction_cooldown';
    }
    if (TRANSIENT_POOL_BUSY_RE.test(code) || TRANSIENT_POOL_BUSY_RE.test(msg)) {
      return 'pool_busy';
    }
    return null;
  }

  function readLastTaskStatusReason(projectId, taskId) {
    if (!taskManager?._eventsPath || !taskId) return '';
    try {
      const eventsPath = taskManager._eventsPath(projectId);
      if (!existsSync(eventsPath)) return '';
      const raw = readFileSync(eventsPath, 'utf8');
      const lines = raw.trim().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || !line.includes(taskId)) continue;
        try {
          const evt = JSON.parse(line);
          if (evt?.taskId === taskId && evt?.action === 'task_status_changed' && evt?.reason) {
            return String(evt.reason);
          }
        } catch { /* skip malformed line */ }
      }
    } catch { /* non-fatal */ }
    return '';
  }

  function isTaskEvictionCooldownFailure(projectId, task) {
    const candidates = [
      task?.error,
      task?.deferReason,
      task?.metadata?.lastError,
      task?.metadata?.failureReason,
      ...(Array.isArray(task?.subtasks) ? task.subtasks.map(s => s?.error) : []),
    ];
    for (const c of candidates) {
      if (c && TRANSIENT_POOL_EVICTION_RE.test(String(c))) return true;
    }
    const lastReason = readLastTaskStatusReason(projectId, task?.id);
    if (lastReason && TRANSIENT_POOL_EVICTION_RE.test(lastReason)) return true;
    return false;
  }

  function areAllEligibleAgentsPoolEvicted() {
    if (!poolArbiter || typeof poolArbiter.isEvicted !== 'function') return false;
    const eligible = Object.keys(agents).filter(a =>
      isAgentEligibleNow(agents, a, { isAgentCoolingDown, circuitBreaker })
    );
    return eligible.length > 0 && eligible.every(a => Boolean(poolArbiter.isEvicted(resolveAgentPoolKey(agents[a]))));
  }

  function deferTaskForCooldown(projectId, channelId, taskId, taskTitle, agentId, mins, reasonPrefix = 'Planning deferred') {
    const cooldown = agentCooldowns?.get?.(agentId);
    const candidateTs = cooldown?.until ?? cooldown;
    const untilMs = (Number.isFinite(candidateTs) && candidateTs > 0)
      ? candidateTs
      : (Date.now() + mins * 60_000);
    const untilIso = new Date(untilMs).toISOString();
    taskManager.deferTask(projectId, taskId, untilIso, 'system', `${reasonPrefix}: ${agentId} rate limited (${mins}m cooldown)`);
    addMessage(projectId, channelId, 'System',
      `${reasonPrefix} — @${agentId} hit rate limit (${mins}m cooldown). Retry scheduled for ${new Date(untilMs).toLocaleTimeString()}.`,
      'system');
  }

  /**
   * Parse structured review findings from a reviewer's audit response.
   * Handles JSON responses and falls back to prose.
   */
  function parseReviewFindings(auditResult) {
    if (!auditResult || typeof auditResult !== 'string') return [];

    // Try to extract a JSON object with a findings array
    for (const block of extractBalancedBlocks(auditResult, '{', '}')) {
      if (!block.includes('"findings"')) continue;
      try {
        const parsed = JSON.parse(block);
        if (Array.isArray(parsed.findings)) {
          if (parsed.findings.length > 0) {
            return parsed.findings.map(f => ({
              severity: f.severity || 'moderate',
              file: f.file || null,
              line: f.line || null,
              issue: f.issue || f.description || String(f),
              fix: f.fix || f.suggestion || null,
            }));
          }
          // Empty findings array: synthesize from summary on FAIL, or treat as PASS
          if (parsed.verdict === 'FAIL' || parsed.verdict === 'fail') {
            const summary = parsed.summary || parsed.reason || 'Reviewer indicated failure without specific findings.';
            return [{ severity: 'moderate', file: null, line: null, issue: summary, fix: null }];
          }
          return []; // PASS with empty findings — clean run
        }
      } catch { /* fall through to next parser */ }
    }

    // Try bare JSON array of finding objects
    for (const arrBlock of extractBalancedBlocks(auditResult, '[', ']')) {
      try {
        const parsed = JSON.parse(arrBlock);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].issue) {
          return parsed.map(f => ({
            severity: f.severity || 'unknown',
            file: f.file || null,
            line: f.line || null,
            issue: f.issue || String(f),
            fix: f.fix || null,
          }));
        }
      } catch { /* fall through to prose fallback */ }
    }

    // Prose fallback — single finding from full text
    return [{ severity: 'unknown', file: null, line: null, issue: auditResult.substring(0, 2000), fix: null }];
  }

  /**
   * One fix subtask per actionable finding, tied to the rejecting
   * review row (`meta.reviewOf`) so the review-verdict gate can require the
   * ENTIRE fix set of THAT rejection to succeed — subtask rows come back from
   * storage in no defined order, so position can never carry that meaning.
   *
   * Each finding also gets a stable identity (`findingId`, its position in
   * this rejection, scoped to the review row) copied onto meta.reviewFinding
   * of its fix subtask. tasks.js dedups inserted rows by that identity instead
   * of by text, and records the whole set as the review row's
   * meta.expectedFindingIds, which the review-verdict gate checks in full.
   * The finding objects are the caller's (they are persisted on the task as
   * reviewFindings), so the id is stamped on them, not on copies.
   *
   * @param {Array<Object>} findings
   * @param {string} reviewSubtaskId - the rejecting reviewer's subtask row
   */
  function recordTaskCandidateCommit(projectId, taskId, commitSha) {
    if (!commitSha || !/^[0-9a-f]{40}$/i.test(String(commitSha))) return;
    try {
      taskManager._saveWithRetry(projectId, (d) => {
        const t = d.tasks.find(x => x.id === taskId);
        if (!t) return d;
        const meta = (t.meta && typeof t.meta === 'object' && !Array.isArray(t.meta)) ? { ...t.meta } : {};
        const prevShas = Array.isArray(meta.integratedCommitShas) ? [...meta.integratedCommitShas] : [];
        if (!prevShas.includes(commitSha)) prevShas.push(commitSha);
        meta.candidateHeadSha = commitSha;
        meta.candidateGeneration = (meta.candidateGeneration || 0) + 1;
        meta.integratedCommitShas = prevShas;
        t.meta = meta;
        return d;
      });
    } catch (err) {
      log.warn('Failed to record task candidate commit SHA (non-fatal)', { projectId, taskId, commitSha, error: err.message });
    }
  }

  function computeImplementerRosterEscalation(projectId, escalationPolicy, desiredTier = null) {
    const projRoster = stateManager.getProject?.(projectId)?.agents ?? null;
    const complexityGate = config.tasks?.complexityGate || null;
    const COMPLEXITY_ORDER = { low: 1, medium: 2, high: 3 };
    let maxStructuralTier = null;
    let allowHighComplexityForSerious = false;
    for (const [id, agent] of Object.entries(agents || {})) {
      if (!agent || agent.role === 'governor') continue;
      if (projRoster && !rosterAllowsAgent(projRoster, id, agent, 'developer')) continue;
      if (!_canAgentHandleRoleForProject(id, 'implementer', projectId)) continue;
      const t = tierForAgent(agent, escalationPolicy);
      if (!maxStructuralTier || tierRank(t) > tierRank(maxStructuralTier)) {
        maxStructuralTier = t;
      }
      const maxComp = complexityGate?.[agent.provider || id] ?? null;
      if (!maxComp || (COMPLEXITY_ORDER[maxComp] || 2) >= COMPLEXITY_ORDER.high) {
        allowHighComplexityForSerious = true;
      }
    }
    const clamped = desiredTier ? clampTierToCeiling(desiredTier, maxStructuralTier) : null;
    // On L1-only rosters, leave requiredTier unset so normal L1 implementer routing runs without deadlock.
    const requiredTier = clamped && tierRank(clamped) >= 2 ? clamped : null;
    return { maxStructuralTier, requiredTier, allowHighComplexityForSerious };
  }

  function createFixSubtasks(findings, reviewSubtaskId, { requiredTier = null, allowHighComplexityForSerious = false } = {}) {
    const subtasks = [];
    (findings || []).forEach((rawFinding, index) => {
      // Never mutate input finding objects — clone before stamping cycle-local findingId.
      const finding = {
        ...rawFinding,
        findingId: rawFinding.findingId || `${reviewSubtaskId}:f${index + 1}`,
      };
      const addressedFindingIds = finding.ledgerId ? [finding.ledgerId] : [];
      const baseMeta = {
        reviewFinding: finding,
        reviewOf: reviewSubtaskId,
        ...(addressedFindingIds.length > 0 ? { addressedFindingIds } : {}),
        ...(requiredTier ? { requiredTier } : {}),
      };
      if (finding.severity === 'unknown' && findings.length === 1) {
        subtasks.push({
          text: `Fix review issues: ${(finding.issue || '').substring(0, 200)}`,
          role: 'implementer',
          complexity: 'high',
          meta: baseMeta,
        });
      } else {
        const fileRef = finding.file ? ` in ${finding.file}${finding.line ? ':' + finding.line : ''}` : '';
        const isHighSev = finding.severity === 'critical' || finding.severity === 'blocker'
          || (finding.severity === 'serious' && allowHighComplexityForSerious);
        subtasks.push({
          text: `Fix ${finding.severity}${fileRef}: ${(finding.issue || '').substring(0, 150)}`,
          role: 'implementer',
          complexity: isHighSev ? 'high' : 'medium',
          meta: baseMeta,
        });
      }
    });
    return subtasks;
  }
  /**
   * Validate review findings and return only the actionable ones.
   *
   * Paths resolve against the project checkout AND every task worktree, so a
   * reviewer that cited its worktree copy is not read as hallucinating. A
   * finding whose path exists nowhere is still discarded, but a REJECTED
   * verdict is never discarded with it: resolveRejectedReviewFindings keeps
   * one critical finding carrying the summary and the dropped paths.
   *
   * @param {boolean} [opts.rejected] - the review verdict was a rejection
   */
  function validateFindings(findings, projectDir, task, { summary = '', rejected = false } = {}) {
    if ((!findings || findings.length === 0) && !rejected) return [];
    const searchRoots = [projectDir];
    for (const st of task.subtasks || []) {
      const wt = st?.meta?.worktreePath;
      if (wt && !searchRoots.includes(wt) && existsSync(wt)) searchRoots.push(wt);
    }
    const { valid, discarded, synthesized } = resolveRejectedReviewFindings(findings, {
      searchRoots,
      previousFindings: task.reviewFindings || [],
      summary,
    });
    if (!rejected && synthesized) {
      // Nothing actionable and no verdict to preserve — keep the old empty result.
      return [];
    }
    const hallucinated = new Set(discarded.filter(f => f.file && !resolveReviewFindingPath(f.file, searchRoots).found));
    for (const finding of hallucinated) {
      log.warn('Review finding references non-existent file — discarding', {
        taskId: task.id, file: finding.file, issue: (finding.issue || '').substring(0, 100),
      });
      if (learningsManager) {
        learningsManager.add(task.project, {
          category: 'review_hallucination',
          pattern: `Reviewer referenced non-existent file: ${finding.file}`,
          why: `Finding "${(finding.issue || '').substring(0, 150)}" references ${finding.file} which does not exist.`,
          correction: 'Finding auto-discarded. Reviewer hallucinated a file path.',
          severity: 'important',
          source: { taskId: task.id, campaignId: task.campaignId, milestoneId: task.milestoneId },
          tags: ['pattern:phantom-file', `file:${finding.file}`],
        });
      }
    }
    for (const finding of discarded) {
      if (hallucinated.has(finding)) continue;
      log.warn('Review finding is duplicate from previous fix cycle — discarding', {
        taskId: task.id, file: finding.file, issue: (finding.issue || '').substring(0, 100),
      });
    }
    if (synthesized) {
      log.warn('Reviewer rejected but no finding was actionable — preserving the rejection', {
        taskId: task.id, discarded: discarded.length,
      });
    }
    if (discarded.length > 0) {
      log.info('Review findings filtered', {
        taskId: task.id, original: findings?.length || 0, validated: valid.length,
        discarded: discarded.length,
      });
    }
    return valid;
  }

  let heartbeatInterval = null;
  const HEARTBEAT_INTERVAL_MS = config.tasks.heartbeatIntervalMs;
  const planningTasksInFlight = new Set();
  const auditTasksInFlight = new Set(); // prevents double review dispatch (heartbeat + completion chain)
  const taskSpans = new Map(); // taskId -> OTel Span (side-table so non-cloneable Spans never attach to task objects)
  function deleteTaskSpanIfMatches(taskId, span = null) {
    if (!taskId) return;
    if (!span || taskSpans.get(taskId) === span) {
      taskSpans.delete(taskId);
    }
  }
  function endTaskSpan(taskId, span, options = {}) {
    if (!span) return;
    endSpan(span, options);
    deleteTaskSpanIfMatches(taskId, span);
  }
  // Dedupe the one-time diagnostic for a shell subtask a read-only agent skips when no
  // shell-capable role match is eligible (roles outside the Bug #23 park)
  const readOnlyShellSkippedNotified = new Set();
  const deferralNotified = new Set(); // U6: dedupe the "planning queued" notice so it posts once per deferral, not every retry tick
  const planningEmptyDefers = new Map(); // #110: taskId → consecutive empty-planner-output deferrals (fail after 3)
  const planningTransientDefers = new Map(); // taskId → consecutive transient planning error deferrals (fail after 4)
  const idleStrategistKickAt = new Map(); // projectId -> timestamp ms
  const IDLE_STRATEGIST_KICK_THROTTLE_MS = Math.max(30_000, HEARTBEAT_INTERVAL_MS * 2);

  // Tasks P0 has parked. The 30s heartbeat must not call planTask on these
  // even if a stale in-memory snapshot still says planning.
  const planningRetryDropped = new Set();

  function readRequeueCount(task) {
    const top = Number.isFinite(task?.requeueCount) ? Math.max(0, Math.floor(task.requeueCount)) : 0;
    const nested = Number.isFinite(task?.metadata?.escalation?.requeueCount)
      ? Math.max(0, Math.floor(task.metadata.escalation.requeueCount))
      : 0;
    return Math.max(top, nested);
  }

  function escalationCountersFor(task) {
    const record = normalizeSubtaskEscalation(task?.metadata?.escalation);
    return {
      totalSubtasks: Array.isArray(task?.subtasks) ? task.subtasks.length : 0,
      initialPlanSubtaskCount: record.initialPlanSubtaskCount,
      reviewCycle: Math.max(record.reviewCycle, Number.isFinite(task?.reviewCycle) ? Math.floor(task.reviewCycle) : 0),
      missingVerdictCycles: record.missingVerdictCycles,
      replanCount: record.replanCount,
    };
  }

  /** Resolved global-plus-project escalation policy for growth thresholds. */
  function escalationPolicyForProject(projectId) {
    if (!projectId || !stateManager) return policyWithDefaults({});
    return loadEscalationPolicy(stateManager, projectId);
  }

  function annotateAgentForP0(id, agent) {
    let paceCapped = agent?.paceCapped === true;
    if (!paceCapped && agent) {
      try {
        paceCapped = isPaceAllowed(agent.provider, agent.model, { agent })?.allowed === false;
      } catch {
        paceCapped = false;
      }
    }
    const agentId = agent?.id || id;
    return {
      ...agent,
      id: agentId,
      paused: agent?.paused === true
        || agent?.status === 'paused'
        || agent?._status === 'paused'
        || isAgentPaused(id),
      paceCapped,
      coolingDown: typeof isAgentCoolingDown === 'function' && Boolean(isAgentCoolingDown(agentId)),
      circuitOpen: Boolean(circuitBreaker && !isCircuitAvailableForAgent(agentId, agent, circuitBreaker)),
      busy: Boolean(busyAgents && typeof busyAgents.has === 'function' && busyAgents.has(agentId)),
    };
  }

  function planningEligibilityGate(task, policy = null) {
    const projectId = task?.project || task?.projectId;
    // recoverTasks loads a snapshot and mutates it. A store without getTask
    // (the exclusion-recovery fixture) must use that snapshot; calling a
    // missing getTask aborted recovery before stale exclusions could clear.
    const live = projectId && task?.id && typeof taskManager.getTask === 'function'
      ? (taskManager.getTask(projectId, task.id) || task)
      : task;
    const resolved = policy || escalationPolicyForProject(projectId);
    const roster = Object.entries(agents || {})
      .filter(([, agent]) => agent && agent.role !== 'governor')
      .map(([id, agent]) => annotateAgentForP0(id, agent));
    return evaluateP0({
      agents: roster,
      tier: requiredPlanTier(live, resolved),
      failedProviders: collectTaskFailedProviders(live),
      counters: escalationCountersFor(live),
      hardStopOnNoEligibleTier: resolved.hardStopOnNoEligibleTier !== false,
    });
  }

  /**
   * P3: requeueCount is a hard limit. Keep the higher of the top-level field
   * and metadata.escalation.requeueCount so failed → queued → planning cannot
   * drop the brake. S4 floors further re-plans at L3.
   */
  function restoreRequeueBrake(taskObj, thresholds = null) {
    const count = readRequeueCount(taskObj);
    if (count > 0) taskObj.requeueCount = count;
    const meta = taskObj.metadata && typeof taskObj.metadata === 'object' && !Array.isArray(taskObj.metadata)
      ? { ...taskObj.metadata }
      : {};
    const prior = meta.escalation && typeof meta.escalation === 'object' ? meta.escalation : {};
    const record = { ...normalizeSubtaskEscalation(prior), ...prior, requeueCount: count };
    const signals = evaluateGrowthSignals({
      totalSubtasks: Array.isArray(taskObj.subtasks) ? taskObj.subtasks.length : 0,
      initialPlanSubtaskCount: record.initialPlanSubtaskCount,
      reviewCycle: Math.max(record.reviewCycle, Number.isFinite(taskObj.reviewCycle) ? Math.floor(taskObj.reviewCycle) : 0),
      missingVerdictCycles: record.missingVerdictCycles,
      replanCount: record.replanCount,
    }, thresholds ?? undefined);
    if (signals.S4) {
      record.tierFloor = floorTier(record.tierFloor, 'L3');
      record.tier = floorTier(record.tier, record.tierFloor);
    }
    meta.escalation = record;
    taskObj.metadata = meta;
    return count;
  }

  /**
   * P0 zero eligible: park the task. Status is written directly: TASK_TRANSITIONS
   * models the exits from awaiting_operator, not an entry into it. The heartbeat
   * planning branch keys off status === 'planning',
   * so this drop is what ends the 30-second retry. failedProviders are not
   * cleared — clearing them is how the spin re-enters.
   */
  function applyAwaitingOperatorHardStop(projectId, taskId, hardStop, channelId, title) {
    planningTasksInFlight.delete(taskId);
    planningRetryDropped.add(taskId);
    planningEmptyDefers.delete(taskId);
    planningTransientDefers.delete(taskId);
    deferralNotified.delete(taskId);
    const thresholds = escalationPolicyForProject(projectId);
    taskManager._saveWithRetry(projectId, (d) => {
      const t = d.tasks.find(x => x.id === taskId);
      if (!t) return d;
      t.status = 'awaiting_operator';
      t.updatedAt = new Date().toISOString();
      t.completedAt = null;
      restoreRequeueBrake(t, thresholds);
      const meta = t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata)
        ? { ...t.metadata }
        : {};
      meta.hardStop = hardStop;
      t.metadata = meta;
      return d;
    });
    let noticeText;
    if (hardStop?.autoResume === true && hardStop?.autoUnparkExhausted === true) {
      noticeText = `Task "${title || taskId}" needs an operator decision (${hardStop?.reason || 'no_eligible_agent'}) — `
        + `auto-resume limit reached (${hardStop.autoUnparkCount}/${MAX_AUTO_UNPARKS}) while waiting for eligible ${hardStop.tierFloor || hardStop.tier} reviewer. `
        + 'Automatic work is stopped.';
    } else if (hardStop?.autoResume === true && hardStop?.waitingFor && Object.keys(hardStop.waitingFor).length > 0) {
      const waitSummary = Object.entries(hardStop.waitingFor)
        .map(([id, reasons]) => `${id}: ${Array.isArray(reasons) ? reasons.join(', ') : reasons}`)
        .join('; ');
      noticeText = `Task "${title || taskId}" needs an operator decision (${hardStop?.reason || 'no_eligible_agent'}) — `
        + `waiting for eligible ${hardStop.tierFloor || hardStop.tier} reviewer (${waitSummary}). `
        + 'Automatic re-review will resume once a qualifying reviewer is available.';
    } else if (hardStop?.autoResume === false && hardStop?.rosterProblem) {
      noticeText = `Task "${title || taskId}" needs an operator decision (${hardStop?.reason || 'no_eligible_agent'}) — `
        + `impossible reviewer roster: ${hardStop.rosterProblem} Automatic work is stopped.`;
    } else {
      noticeText = `Task "${title || taskId}" needs an operator decision (${hardStop?.reason || 'no_eligible_agent'}). Automatic work is stopped.`;
    }
    addMessage(projectId, channelId || 'general', 'System', noticeText, 'system');
    log.warn('P0 hard stop: no eligible agent — awaiting_operator', {
      projectId, taskId, reason: hardStop?.reason, tier: hardStop?.tier,
      ...(typeof hardStop?.autoResume === 'boolean' ? { autoResume: hardStop.autoResume } : {}),
    });
    return false;
  }

  /**
   * Hold finished, approved work that needs operator authority to merge.
   * Returns true when the task needs it, so the caller must not complete the
   * task. The hold itself starts once no subtask is left to run.
   *
   * It waits in awaiting_operator, not reviewing, so it takes no WIP slot and
   * unrelated tasks continue. Tasks that depend on it stay blocked, because
   * dependencies require `done`: the approved code is not on the target branch,
   * and building on it would carry unpromoted code forward without operator
   * authority (D05/A13). Only TaskManager.reconcileTask with an operator and
   * the promoted commit completes it. No retry or review budget is spent.
   */
  function holdForOperatorPromotion(projectId, taskId, channelId) {
    let requirement = null;
    let held = false;
    taskManager._saveWithRetry(projectId, (d) => {
      requirement = null;
      held = false;
      const t = d.tasks.find(x => x.id === taskId);
      if (!t || TERMINAL_TASK_STATUSES.has(t.status)) return d;
      const gate = evaluateReviewVerdictGate(t);
      if (gate.block || !gate.authorizationRequirement) return d;
      requirement = gate.authorizationRequirement;
      if (t.status === 'awaiting_operator'
        || (t.subtasks || []).some(st => !CLOSED_AUDIT_STATUSES.has(st.status))) return d;
      const now = new Date().toISOString();
      t.metadata = {
        ...(t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata) ? t.metadata : {}),
        hardStop: {
          reason: OPERATOR_PROMOTION_HOLD_REASON, fromStatus: t.status, authorizationRequirement: requirement, heldAt: now,
        },
      };
      t.status = 'awaiting_operator';
      t.reworkInProgress = false;
      t.completedAt = null;
      t.updatedAt = now;
      held = true;
      return d;
    });
    if (!held) return Boolean(requirement);
    const files = [...new Set(requirement.map(item => item.file))].join(', ');
    addMessage(projectId, channelId || 'general', 'System',
      `Review approved. Task ${taskId} is waiting for operator promotion (${files}). Tasks that depend on it stay blocked; other work continues.`,
      'system');
    log.info('Approved work held for operator promotion', { projectId, taskId, files });
    eventBus?.emit?.('task:status_changed', { projectId, taskId, status: 'awaiting_operator', agent: 'system' })
      ?.catch?.(err => log.warn('EventBus emission failed', { event: 'task:status_changed', error: err.message }));
    return true;
  }

  function hardStopPlanningIfNoEligible(projectId, task, channelId) {
    if (!task) return false;
    if (task.status === 'awaiting_operator' || planningRetryDropped.has(task.id)) return true;
    const gate = planningEligibilityGate(task);
    if (gate.action !== 'hard_stop') return false;
    applyAwaitingOperatorHardStop(projectId, task.id, gate.hardStop, channelId || task.channel, task.title);
    return true;
  }

  /**
   * Park a task in `awaiting_operator` when a subtask exhausts its bounded
   * attempt budget and no higher-tier or alternate eligible provider remains.
   * Preserves the subtask error and structured attempt history so the task is
   * never left queued forever and operator requeue can resume it cleanly.
   */
  function parkTaskProviderAttemptsExhausted({
    projectId,
    taskId,
    subtaskId,
    channelId,
    title,
    agentProvider,
    errorMessage,
    failureReason = null,
    targets = null,
  }) {
    const freshTask = taskManager.getTask(projectId, taskId);
    if (!freshTask || freshTask.status === 'done' || freshTask.status === 'cancelled') return null;
    const freshSt = freshTask.subtasks?.find(s => s.id === subtaskId) || null;
    const preservedError = errorMessage || freshSt?.error || 'Provider attempts exhausted';
    const resolvedFailureReason = failureReason || freshSt?.failureReason || null;
    const hardStop = {
      reason: PROVIDER_ATTEMPTS_EXHAUSTED_REASON,
      fromStatus: freshTask.status,
      subtaskId,
      subtaskError: preservedError,
      ...(resolvedFailureReason ? { failureReason: resolvedFailureReason } : {}),
      provider: agentProvider || null,
      providerAttempts: normalizeProviderAttempts(freshSt),
      failedProviders: Array.isArray(freshSt?.failedProviders) ? [...freshSt.failedProviders] : [],
      retryAttempts: freshSt?.retryAttempts || 0,
      retryCount: freshSt?.retryCount || 0,
      escalationCount: freshSt?.escalationCount || 0,
      complexity: freshSt?.complexity || 'medium',
      exhaustedAt: new Date().toISOString(),
      excluded: {
        alternateEligible: targets?.alternateEligible?.map(a => a.provider).filter(Boolean) || [],
        higherTierEligible: targets?.higherTierEligible?.map(a => a.agentId).filter(Boolean) || [],
      },
    };
    applyAwaitingOperatorHardStop(
      projectId,
      taskId,
      hardStop,
      channelId || freshTask.channel,
      title || freshTask.title,
    );
    return hardStop;
  }

  /**
   * Bug #23: park a task whose queued shell-requiring reviewer subtasks no
   * shell-capable roster agent may claim. The same park as the planning P0 hard
   * stop (status + metadata.hardStop, one System notice, one warn) so heartbeat
   * and pickup treat it identically. The row is re-validated on save: a claim
   * that landed after the scan is never clobbered, and a task another poll
   * already parked is left alone. Returns true when the caller must skip the task.
   */
  function hardStopIfShellReviewersExhausted(projectId, task, channelId, escalationPolicy = null) {
    const stranded = findStrandedShellReviewerSubtask({
      projectId, task, agents, stateManager, isAgentCoolingDown, circuitBreaker, escalationPolicy,
    });
    if (!stranded) return false;
    const { subtaskIds, unavailable } = stranded;
    const prevAutoUnpark = readShellReviewerAutoUnparkState(task);
    const hardStop = {
      reason: SHELL_REVIEWER_HARD_STOP_REASON,
      fromStatus: task.status,
      subtaskIds,
      unavailable,
      ...(prevAutoUnpark.count > 0 ? {
        autoUnparkCount: prevAutoUnpark.count,
        lastAutoUnparkAt: prevAutoUnpark.lastAtRaw,
        nextAutoUnparkAt: prevAutoUnpark.nextAtRaw,
      } : {}),
      ...(prevAutoUnpark.count >= MAX_AUTO_UNPARKS ? { autoUnparkExhausted: true } : {}),
    };
    let parked = false;
    taskManager._saveWithRetry(projectId, (d) => {
      const t = d.tasks.find(x => x.id === task.id);
      if (!t) return d;
      if (t.status === 'awaiting_operator') { parked = true; return d; }
      const stillQueued = subtaskIds.every(id => t.subtasks?.some(st => st.id === id && st.status === 'queued'));
      if (t.status !== hardStop.fromStatus || !stillQueued) return d;
      t.status = 'awaiting_operator';
      t.updatedAt = new Date().toISOString();
      t.completedAt = null;
      const meta = t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata)
        ? { ...t.metadata }
        : {};
      meta.hardStop = hardStop;
      t.metadata = meta;
      parked = true;
      return d;
    });
    if (!parked) return false;
    const why = Object.entries(unavailable).map(([id, reason]) => `${id}: ${reason}`).join(', ')
      || 'no shell-capable reviewer or architect on the project roster';
    addMessage(projectId, channelId || 'general', 'System',
      `Task "${task.title || task.id}" needs an operator decision (${SHELL_REVIEWER_HARD_STOP_REASON}): `
      + `subtask ${subtaskIds.join(', ')} requires shell execution and no eligible shell-capable reviewer `
      + `or project architect can claim it (${why}). Subtask pickup is stopped.`,
      'system');
    log.warn('Shell-reviewer hard stop: no shell-capable agent can claim — awaiting_operator', {
      projectId, taskId: task.id, subtaskIds, unavailable,
    });
    return true;
  }

  /**
   * Bug #23 follow-up: the shell-reviewer park is a wait, not a verdict. Once a
   * shell-capable reviewer or fallback architect is eligible again (cooldown
   * expired, agent resumed, roster updated) the task goes back to the status it
   * was parked from and the pull model claims the subtask. Only this park reason
   * is touched — a planning hard stop still waits for the operator. The row is
   * re-validated on save: a resume or cancel that landed after the scan is never
   * clobbered. Returns true when the task was resumed.
   */
  function unparkIfShellReviewerRecovered(projectId, task, channelId, escalationPolicy = null, { nowMs = Date.now() } = {}) {
    if (task?.status !== 'awaiting_operator' || task.metadata?.hardStop?.reason !== SHELL_REVIEWER_HARD_STOP_REASON) return false;
    const unparkState = readShellReviewerAutoUnparkState(task);
    if (unparkState.count >= MAX_AUTO_UNPARKS) {
      log.debug('Shell-reviewer auto-unpark cap reached — waiting for operator', {
        projectId, taskId: task.id, autoUnparkCount: unparkState.count, maxAutoUnparks: MAX_AUTO_UNPARKS,
      });
      return false;
    }
    if (unparkState.count > 0) {
      const requiredBackoffMs = autoUnparkBackoffMs(unparkState.count);
      const readyAtMs = unparkState.nextAtMs != null
        ? unparkState.nextAtMs
        : (unparkState.lastAtMs != null ? unparkState.lastAtMs + requiredBackoffMs : null);
      if (readyAtMs != null && nowMs < readyAtMs) {
        log.debug('Shell-reviewer auto-unpark deferred by exponential backoff', {
          projectId,
          taskId: task.id,
          autoUnparkCount: unparkState.count,
          retryAfterMs: readyAtMs - nowMs,
          nextAutoUnparkAt: new Date(readyAtMs).toISOString(),
        });
        return false;
      }
    }
    const stranded = findStrandedShellReviewerSubtask({
      projectId, task, agents, stateManager, isAgentCoolingDown, circuitBreaker, escalationPolicy, nowMs, ignoreSubtaskBackoff: true,
    });
    if (stranded) return false;
    let restoredStatus = null;
    let nextCount = 0;
    let nextAutoUnparkAt = null;
    taskManager._saveWithRetry(projectId, (d) => {
      const t = d.tasks.find(x => x.id === task.id);
      if (t?.status !== 'awaiting_operator' || t.metadata?.hardStop?.reason !== SHELL_REVIEWER_HARD_STOP_REASON) return d;
      const liveState = readShellReviewerAutoUnparkState(t);
      if (liveState.count >= MAX_AUTO_UNPARKS) return d;
      if (liveState.count > 0) {
        const requiredBackoffMs = autoUnparkBackoffMs(liveState.count);
        const readyAtMs = liveState.nextAtMs != null
          ? liveState.nextAtMs
          : (liveState.lastAtMs != null ? liveState.lastAtMs + requiredBackoffMs : null);
        if (readyAtMs != null && nowMs < readyAtMs) return d;
      }
      nextCount = liveState.count + 1;
      const backoffMs = autoUnparkBackoffMs(nextCount);
      const nowIso = new Date(nowMs).toISOString();
      nextAutoUnparkAt = new Date(nowMs + backoffMs).toISOString();
      restoredStatus = t.metadata.hardStop.fromStatus || 'executing';
      t.status = restoredStatus;
      t.updatedAt = nowIso;
      const meta = { ...t.metadata };
      delete meta.hardStop;
      const priorEsc = meta.escalation && typeof meta.escalation === 'object' ? meta.escalation : {};
      meta.escalation = {
        ...normalizeSubtaskEscalation(priorEsc),
        ...priorEsc,
        autoUnparkCount: nextCount,
        lastAutoUnparkAt: nowIso,
        nextAutoUnparkAt,
      };
      t.metadata = meta;
      return d;
    });
    if (!restoredStatus) return false;
    planningRetryDropped.delete(task.id);
    log.info('Shell-reviewer hard stop cleared — resuming task', {
      projectId, taskId: task.id, restoredStatus, autoUnparkCount: nextCount, maxAutoUnparks: MAX_AUTO_UNPARKS, nextAutoUnparkAt,
    });
    addMessage(projectId, channelId || 'general', 'System',
      `Shell-reviewer hard stop cleared — resuming task "${task.title || task.id}" (${restoredStatus}, auto-unpark ${nextCount}/${MAX_AUTO_UNPARKS}): `
      + 'a shell-capable reviewer or project architect is eligible again.', 'system');
    return true;
  }

  function isRecoverableMissingVerdictWait(task) {
    const hs = task?.metadata?.hardStop;
    return task?.status === 'awaiting_operator'
      && Boolean(hs && typeof hs === 'object')
      && hs.autoResume === true
      && Boolean(hs.rereviewOf)
      && (hs.reason === 'no_eligible_agent' || hs.reason === 'no_eligible_reviewer');
  }

  /**
   * A reviewer park stored before parks recorded autoResume/rereviewOf.
   * Planning hard stops share the reason, so the task itself must show the owed
   * re-review: the verdict gate blocks on a counted miss and no row is open.
   * The stored floor must cover the parked tier, so recovery cannot go below it.
   */
  function isUnmarkedMissingVerdictPark(task) {
    const hs = task?.metadata?.hardStop;
    if (task?.status !== 'awaiting_operator' || !hs || typeof hs !== 'object') return false;
    if (hs.reason !== 'no_eligible_agent' && hs.reason !== 'no_eligible_reviewer') return false;
    if (typeof hs.autoResume === 'boolean' || hs.rereviewOf) return false;
    if (hs.tier !== 'L2' && hs.tier !== 'L3') return false;
    const floor = floorTier(normalizeSubtaskEscalation(task.metadata.escalation).tierFloor, 'L2');
    return floorTier(floor, hs.tier) === floor
      && (task.subtasks || []).every(st => CLOSED_AUDIT_STATUSES.has(st?.status))
      && shouldHoldReviewForMissingVerdict(task)
      && Boolean(findCountedUnansweredMiss(task));
  }

  /**
   * Give an unmarked park the marker a new one gets, once: a wait, or a roster
   * problem that stays parked. When a reviewer is already eligible only the
   * marker is stored, and the caller resumes the task under the normal bounds.
   */
  function markMissingVerdictPark(projectId, taskId, channelId) {
    const live = taskManager.getTask(projectId, taskId);
    if (!isUnmarkedMissingVerdictPark(live)) return live;
    const source = findCountedUnansweredMiss(live);
    const policy = escalationPolicyForProject(projectId);
    const failedProviders = collectTaskFailedProviders(live);
    const tierFloor = floorTier(normalizeSubtaskEscalation(live.metadata.escalation).tierFloor, 'L2');
    const { reviewerPool, workers, priorReviewers, reviewerId } = selectMissingVerdictRecoveryReviewer(
      projectId, live, source, { policy, tierFloor, failedProviders },
    );
    if (!reviewerId) {
      parkForReviewerCapacity(projectId, live, source, {
        reviewerPool, workers, priorReviewers, policy, tierFloor, failedProviders,
        counters: escalationCountersFor(live), channelId,
      });
    } else {
      const exhausted = readShellReviewerAutoUnparkState(live).count >= MAX_AUTO_UNPARKS;
      taskManager._saveWithRetry(projectId, (d) => {
        const t = d.tasks.find(x => x.id === taskId);
        if (!isUnmarkedMissingVerdictPark(t) || findCountedUnansweredMiss(t).id !== source.id) return d;
        t.metadata = {
          ...t.metadata,
          hardStop: {
            ...t.metadata.hardStop,
            autoResume: true,
            tierFloor,
            rereviewOf: source.id,
            ...(exhausted ? { autoUnparkExhausted: true } : {}),
          },
        };
        return d;
      });
    }
    return taskManager.getTask(projectId, taskId);
  }

  /**
   * M7: a missing-verdict reviewer-capacity park (autoResume: true) is a wait,
   * not a roster error. Once a qualifying rostered reviewer satisfies every live
   * runtime gate (isAgentEligibleNow, pace/rate limits, failedProviders, roster,
   * tier floor, authorship, code:review deny, prior reviewers, same-reviewer
   * retry cap), atomically clear hardStop, move awaiting_operator -> reviewing
   * with persisted bounded retry/backoff, and invoke recoverCountedMissingVerdict
   * so repeated heartbeats and restarts create exactly one replacement audit row.
   */
  function unparkIfMissingVerdictReviewerRecovered(projectId, task, channelId, escalationPolicy = null, { nowMs = Date.now() } = {}) {
    if (isUnmarkedMissingVerdictPark(task)) task = markMissingVerdictPark(projectId, task.id, channelId);
    if (!isRecoverableMissingVerdictWait(task)) return false;
    const unparkState = readShellReviewerAutoUnparkState(task);
    if (unparkState.count >= MAX_AUTO_UNPARKS) {
      log.debug('Missing-verdict reviewer auto-unpark cap reached — waiting for operator', {
        projectId, taskId: task.id, autoUnparkCount: unparkState.count, maxAutoUnparks: MAX_AUTO_UNPARKS,
      });
      return false;
    }
    if (unparkState.count > 0) {
      const requiredBackoffMs = autoUnparkBackoffMs(unparkState.count);
      const readyAtMs = unparkState.nextAtMs != null
        ? unparkState.nextAtMs
        : (unparkState.lastAtMs != null ? unparkState.lastAtMs + requiredBackoffMs : null);
      if (readyAtMs != null && nowMs < readyAtMs) {
        log.debug('Missing-verdict reviewer auto-unpark deferred by exponential backoff', {
          projectId,
          taskId: task.id,
          autoUnparkCount: unparkState.count,
          retryAfterMs: readyAtMs - nowMs,
          nextAutoUnparkAt: new Date(readyAtMs).toISOString(),
        });
        return false;
      }
    }
    const live = taskManager.getTask(projectId, task.id);
    if (!isRecoverableMissingVerdictWait(live)) return false;
    const source = findOwedReviewMiss(live, live.metadata.hardStop.rereviewOf);
    if (!source) return false;
    const policy = escalationPolicy || escalationPolicyForProject(projectId);
    const failedProviders = collectTaskFailedProviders(live);
    const tierFloor = floorTier(
      normalizeSubtaskEscalation(live.metadata?.escalation).tierFloor,
      live.metadata?.hardStop?.tierFloor === 'L3' ? 'L3' : 'L2',
    );
    const initialSelection = selectMissingVerdictRecoveryReviewer(projectId, live, source, {
      policy, tierFloor, failedProviders,
    });
    if (!initialSelection.reviewerId) return false;

    let resumed = false;
    let resumedReviewerId = null;
    let nextCount = 0;
    let nextAutoUnparkAt = null;
    taskManager._saveWithRetry(projectId, (d) => {
      const t = d.tasks.find(x => x.id === task.id);
      if (!isRecoverableMissingVerdictWait(t)) return d;
      const liveSource = findOwedReviewMiss(t, t.metadata.hardStop.rereviewOf);
      if (!liveSource || liveSource.id !== source.id) return d;
      const liveState = readShellReviewerAutoUnparkState(t);
      if (liveState.count >= MAX_AUTO_UNPARKS) return d;
      if (liveState.count > 0) {
        const requiredBackoffMs = autoUnparkBackoffMs(liveState.count);
        const readyAtMs = liveState.nextAtMs != null
          ? liveState.nextAtMs
          : (liveState.lastAtMs != null ? liveState.lastAtMs + requiredBackoffMs : null);
        if (readyAtMs != null && nowMs < readyAtMs) return d;
      }
      const liveTierFloor = floorTier(
        normalizeSubtaskEscalation(t.metadata?.escalation).tierFloor,
        t.metadata?.hardStop?.tierFloor === 'L3' ? 'L3' : 'L2',
      );
      const liveSelection = selectMissingVerdictRecoveryReviewer(projectId, t, liveSource, {
        policy,
        tierFloor: liveTierFloor,
        failedProviders: collectTaskFailedProviders(t),
      });
      if (!liveSelection.reviewerId) return d;
      nextCount = liveState.count + 1;
      const backoffMs = autoUnparkBackoffMs(nextCount);
      const nowIso = new Date(nowMs).toISOString();
      nextAutoUnparkAt = new Date(nowMs + backoffMs).toISOString();
      resumedReviewerId = liveSelection.reviewerId;
      t.status = 'reviewing';
      t.updatedAt = nowIso;
      const meta = { ...t.metadata };
      delete meta.hardStop;
      const priorEsc = meta.escalation && typeof meta.escalation === 'object' ? meta.escalation : {};
      meta.escalation = {
        ...normalizeSubtaskEscalation(priorEsc),
        ...priorEsc,
        autoUnparkCount: nextCount,
        lastAutoUnparkAt: nowIso,
        nextAutoUnparkAt,
      };
      t.metadata = meta;
      resumed = true;
      return d;
    });
    if (!resumed) return false;
    planningRetryDropped.delete(task.id);
    const targetChannel = channelId || live.channel || 'general';
    log.info('Missing-verdict reviewer wait cleared — resuming task', {
      projectId, taskId: task.id, reviewerId: resumedReviewerId, tierFloor, autoUnparkCount: nextCount, maxAutoUnparks: MAX_AUTO_UNPARKS, nextAutoUnparkAt,
    });
    addMessage(projectId, targetChannel, 'System',
      `Reviewer capacity returned — resuming task "${task.title || task.id}" (reviewing, auto-unpark ${nextCount}/${MAX_AUTO_UNPARKS}) for @${resumedReviewerId}.`,
      'system');
    recoverCountedMissingVerdict(projectId, task.id, { channelId: targetChannel, sourceId: source.id });
    return true;
  }

  /**
   * Bug #23 parks shell-requiring REVIEWER subtasks nobody can claim. A shell
   * subtask of any other role is outside that fix and keeps the one-time
   * diagnostic it had before: a read-only roster must not stall silently.
   */
  function noteUnclaimableShellSubtask(task, st, agentId, neededRole, projRosterSpec, channelId) {
    const { project: projectId } = task;
    const rosterRole = neededRole || 'developer';
    const hasShellCapablePeer = Object.entries(agents || {}).some(([id, peer]) =>
      peer && !isReadOnlyAgent(peer)
      && isAgentEligibleNow(agents, id, { isAgentCoolingDown, circuitBreaker, busyAgents: new Set() })
      && rosterAllowsAgent(projRosterSpec, id, peer, rosterRole)
      && _canAgentHandleRoleForProject(id, neededRole, projectId)
    );
    if (hasShellCapablePeer) return;
    const diagKey = `${task.id}:${st.id}:${agentId}`;
    if (readOnlyShellSkippedNotified.has(diagKey)) return;
    readOnlyShellSkippedNotified.add(diagKey);
    log.warn('seekAndExecute: shell-requiring subtask cannot run on read-only agent and no shell-capable role match is eligible', {
      agentId, projectId, taskId: task.id, subtaskId: st.id, role: neededRole,
    });
    addMessage(projectId, channelId, 'System',
      `Subtask "${st.id}" requires shell execution and cannot run on read-only agent @${agentId} (no eligible shell-capable ${neededRole || 'agent'}).`,
      'system');
  }

  /** Pick the best available non-governor agent for a reflection call (architects first). */
  function selectArchitectForReflection(projectId) {
    const candidates = Object.entries(agents).filter(([id, a]) => {
      if (a.status === 'inactive') return false;
      if (busyAgents.has(id)) return false;
      if (isAgentCoolingDown(id)) return false;
      if (circuitBreaker && !circuitBreaker.canRequest(id)) return false;
      if (a.role === 'governor') return false;
      if (stateManager.isProjectAdmittedForAutonomousWork?.(projectId, Date.now(), quotaKeyForAgent(a)) === false) return false;
      if (!isPaceAllowed(a.provider, a.model, { agent: a }).allowed) return false;
      return true;
    });
    const priority = stateManager.getEffectiveAgentPriority?.(projectId) ?? null;
    const ordered = orderReflectionCandidates(candidates, priority);
    return ordered[0] || null; // [agentId, agentObj]
  }

  /**
   * Ask an architect to diagnose a terminally-failed subtask and optionally reformulate it.
   * Guards against re-entry via subtask.meta.reflectionAttempted.
   * Returns { correction, newText, architectId } or null.
   */
  async function reflectOnTerminalSubtask(projectId, taskId, subtask, failureError) {
    if (subtask.meta?.reflectionAttempted) return null;

    // Mark attempted BEFORE the call to prevent re-entry on crash recovery
    taskManager.updateSubtask(projectId, taskId, subtask.id,
      { meta: { reflectionAttempted: true } }, 'system');

    const candidate = selectArchitectForReflection(projectId);
    if (!candidate) return null;
    const [architectId, architectAgent] = candidate;

    const allFailed = subtask.failedProviders || [];
    const prompt = [
      'DIAGNOSTIC REQUEST: A subtask has exhausted all AI providers without success.',
      '',
      `SUBTASK: ${subtask.text}`,
      `FAILED PROVIDERS: ${allFailed.join(', ') || 'unknown'}`,
      `FAILURE EVIDENCE: ${(failureError || 'Empty response').substring(0, 400)}`,
      '',
      'In 3-5 sentences:',
      '1. What is the most likely root cause of these failures?',
      '2. Is there a fundamentally different approach that would succeed?',
      '   If yes — give the corrected subtask description (one actionable sentence).',
      '   If no — explain why this cannot be automated.',
      '',
      'FORMAT your response as:',
      'ROOT CAUSE: <diagnosis>',
      'APPROACH: <corrected subtask text OR "Cannot be automated — <reason>">',
    ].join('\n');

    try {
      const result = await Promise.race([
        getAgentResponse(architectId, architectAgent, projectId, null, prompt, null, null,
          { silent: true, maxTurns: 1, intent: 'autonomous' }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('reflection_timeout')), 30_000)),
      ]);

      if (!result?.trim()) return null;

      const rootCauseMatch = result.match(/ROOT CAUSE:\s*(.+?)(?=APPROACH:|$)/si);
      const approachMatch  = result.match(/APPROACH:\s*(.+)/si);
      const correction = rootCauseMatch?.[1]?.trim() || String(result).substring(0, 300);
      const approach   = approachMatch?.[1]?.trim() || null;
      const cannotAutomate = approach && /cannot be automated/i.test(approach);
      const newText = (approach && !cannotAutomate && approach.length > 20 && approach.length < 500)
        ? approach : null;

      log.info('Reflection completed', { subtaskId: subtask.id, architectId, hasNewApproach: !!newText });
      return { correction, newText, architectId };
    } catch (err) {
      log.warn('Reflection failed or timed out', { subtaskId: subtask.id, error: err.message });
      return null;
    }
  }

  /** Plan a task: use architect agent to decompose into subtasks. */
  async function planTask(task, taskSpan = null) {
    const { project: projectId, channel: channelId, id: taskId } = task;
    if (stateManager.isProjectAdmittedForAutonomousWork?.(projectId) === false) return false;
    if (isDraining()) {
      log.info('Drain mode: skipping task planning', { taskId, projectId });
      return false;
    }
    if (planningTasksInFlight.has(taskId)) {
      log.info('Task planning already in flight, skipping duplicate plan attempt', { taskId, projectId });
      return false;
    }
    planningTasksInFlight.add(taskId);
    try {
      const abortIfTaskMissingOrTerminal = (stage = 'planTask') => {
        const current = taskManager.getTask(projectId, taskId);
        if (current && !TERMINAL_TASK_STATUSES.has(current.status)) return false;
        log.info('planTask: task is missing or terminal — skipping mutation', {
          projectId, taskId, stage, status: current?.status || 'missing',
        });
        if (taskSpan) {
          addSpanEvent(taskSpan, 'task_planning_aborted_terminal', { stage, status: current?.status || 'missing' });
          endTaskSpan(taskId, taskSpan, { success: false });
        }
        return true;
      };
      if (abortIfTaskMissingOrTerminal('entry')) return false;
      // OTel: Add planning start event
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_planning_start', { status: 'planning' });
      }

    // Verbatim one-shot tasks are pre-planned by construction (the single
    // subtask IS the vision text). Never send them through an LLM planner —
    // that would rewrite the prompt and break A/B parity.
    const anyVerbatimSubtask = task.subtasks?.some(s => s.meta?.verbatim === true);
    const hasActiveVerbatimSubtask = task.subtasks?.some(s =>
      s.meta?.verbatim === true &&
      (s.status === 'queued' || s.status === 'claimed' || s.status === 'executing')
    );
    if (hasActiveVerbatimSubtask) {
      taskManager.updateTaskStatus(projectId, taskId, 'executing', 'system', 'Verbatim one-shot: subtask pre-planned, skipping planner');
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'executing' });
        endTaskSpan(taskId, taskSpan, { success: true });
      }
      return false;
    }
    if (anyVerbatimSubtask) {
      const allDone = task.subtasks.every(s => s.status === 'done');
      const nextStatus = allDone ? 'done' : 'failed';
      taskManager.updateTaskStatus(projectId, taskId, nextStatus, 'system',
        allDone ? 'Verbatim one-shot completed' : 'Verbatim one-shot retry-once-then-flag exhausted — never re-plan on failure');
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: nextStatus });
        endTaskSpan(taskId, taskSpan, { success: allDone });
      }
      return false;
    }

    // Phase 3 Pillar 1 (P1 #1): Opt-in research-auto Council enqueue (strictly excludes oneshot/verbatim!)
    if (councilService?.maybeEnqueueResearchAuto && !anyVerbatimSubtask && task.isVerbatim !== true && task.type !== 'oneshot') {
      try {
        councilService.maybeEnqueueResearchAuto({ projectId, task, revision: task.revision || 1 });
      } catch (cErr) {
        log.warn('Research-auto Council enqueue skipped in planTask', { projectId, taskId, error: cErr.message });
      }
    }

    // Skip if task already has actionable subtasks (prevents duplicate decomposition)
    const hasActionableSubtasks = task.subtasks?.some(s => s.status === 'queued' || s.status === 'executing' || s.status === 'claimed');
    if (hasActionableSubtasks) {
      log.info('Task already has subtasks, skipping re-plan', { taskId: task.id, count: task.subtasks.length });
      taskManager.updateTaskStatus(projectId, taskId, 'executing', 'system', 'Already has subtasks');
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'executing' });
        endTaskSpan(taskId, taskSpan, { success: true });
      }
      return false;
    }

    addMessage(projectId, channelId, 'System',
      `Planning task: **${task.title}**\nDecomposing into subtasks...`, 'system');

    const isDaemon = task.type === 'daemon';
    const cycleNum = isDaemon ? (task.daemon?.cycleCount || 0) + 1 : 0;

    // Build enriched context — matching the pattern from strategist.js milestone decomposition
    const vision = stateManager.getProjectVision ? stateManager.getProjectVision(projectId) : null;
    const campaignCtx = (task.campaignId && campaignManager)
      ? campaignManager.formatCampaignContext(projectId, task.campaignId)
      : null;
    const learningsCtx = learningsManager
      ? learningsManager.buildDecompositionContext(projectId)
      : '';

    const readOnlyReviewerRoster = hasOnlyReadOnlyReviewers({
      projectId,
      agents,
      stateManager,
      isAgentCoolingDown,
      circuitBreaker,
    });

    const openLedgerForPlan = (Array.isArray(task.metadata?.findingLedger) && task.metadata.findingLedger.length > 0)
      ? task.metadata.findingLedger.filter(e => e && (e.status === 'open' || e.status === 'reopened'))
      : (Array.isArray(task.reviewFindings)
        ? task.reviewFindings.filter(f => f && !f.resolved && f.status !== 'resolved').map((f, idx) => ({
            ledgerId: f.ledgerId || `F${idx + 1}`,
            severity: f.severity || 'moderate',
            recurrenceCount: f.recurrenceCount || 1,
            file: f.file ?? null,
            line: f.line ?? null,
            issue: f.issue || '',
            fix: f.fix || f.suggestion || '',
            lastReviewSubtaskId: null,
          }))
        : []);
    const replanCountBefore = task.metadata?.escalation?.replanCount || 0;
    const unresolvedFindingsBlock = (openLedgerForPlan.length > 0 || replanCountBefore > 0)
      ? [
          '=== UNRESOLVED REVIEW FINDINGS (MUST ADDRESS) ===',
          ...(task.failureReason ? [`Last failure reason: ${task.failureReason}`] : []),
          ...openLedgerForPlan.map(e => {
            const loc = e.file ? `${e.file}${e.line != null ? ':' + e.line : ''}` : '(general)';
            return `- [${e.ledgerId} | ${e.severity} | seen ${e.recurrenceCount || 1}x] ${loc} — ${e.issue}${e.fix ? ` | Fix: ${e.fix}` : ''}`;
          }),
          'For every implementer subtask that repairs one or more findings above, include `"addressedFindingIds": ["L1", ...]` referencing the exact open ledger IDs it fixes.',
          '=== END UNRESOLVED REVIEW FINDINGS ===',
          '',
        ].join('\n')
      : '';

    const planPrompt = [
      'You are a task planner. Before decomposing, read the relevant source files in the working',
      'directory to understand what already exists. Then decompose into concrete, actionable subtasks.',
      '',
      'Each subtask should reference specific files/modules where the work happens.',
      'Each subtask should be completable by a single agent in one session.',
      isDaemon ? `This is a DAEMON (recurring) task — cycle ${cycleNum}. Design subtasks for ONE cycle.` : '',
      isDaemon && cycleNum > 1 ? `Previous cycles have run ${cycleNum - 1} times. Adapt if needed.` : '',
      '',
      // Inject enriched context
      vision ? `=== PROJECT VISION ===\n${vision}\n` : '',
      campaignCtx ? `=== CAMPAIGN CONTEXT ===\n${campaignCtx}\n` : '',
      learningsCtx || '',
      // Verbatim one-shots returned above and never reach this prompt.
      loadSteeringContext(
        stateManager.getProject(projectId)?.projectDir,
        projectId,
        { campaignId: task.campaignId || null, taskId },
      ).block,
      unresolvedFindingsBlock,
      '=== TASK ===',
      `Title: ${task.title}`,
      task.description !== task.title ? `Description: ${task.description}` : '',
      task.doneCriteria ? `Done criteria: ${task.doneCriteria}` : '',
      task.context ? `Context: ${task.context}` : '',
      isDaemon && task.plan ? `Previous plan (for reference): ${task.plan}` : '',
      '',
      'RESPOND WITH ONLY a JSON array of subtask objects. Each object has:',
      '- "text": what to do (concrete action, naming the exact file path(s) it touches — a subtask',
      '  without a concrete path sends its agent searching the tree instead of working)',
      `- "role": who should do it — "implementer" (write/create/extract/wire code and run builds/tests), "reviewer" (${readOnlyReviewerRoster ? 'READ-ONLY static code/diff/evidence audit ONLY — NEVER assign shell/test/git commands to reviewer' : 'code/evidence audit or verification — shell-capable reviewers/architects run test/CLI checks while read-only reviewers handle static audits'}), "architect" (design/plan complex systems), "researcher" (investigate/compare/explore)`,
      '- "complexity": how hard — "low" (straightforward, mechanical), "medium" (requires judgment), "high" (requires deep expertise or multi-file reasoning)',
      '',
      'PLANNING STANDARDS (vertical tracer-bullet slices):',
      '- Slice VERTICALLY, not horizontally: each implementer subtask must wire a complete thin behavior AND its test/verification together (never defer all tests to a separate final subtask).',
      '- Every subtask must include its concrete verification command or assertion.',
      '- Do not create separate "audit" or "write design doc" subtasks unless the task explicitly asks for documentation.',
      readOnlyReviewerRoster ? '- REVIEWER SHELL GUARD: Every active reviewer on this project roster is read-only (no shell execution). Keep ALL node --test, npm test, npx playwright, git diff, and CLI test runs inside "implementer" subtasks; any "reviewer" subtask MUST perform a static read-only diff/spec/evidence audit only.' : '',
      `- ${ASSIGNED_WORKTREE_PLAN_RULE}`,
      '',
      'Example (vertical slices):',
      '[{"text": "Extract date helpers from src/report/generator.js into src/utils/dates.js, update imports in src/report/generator.js, and add unit tests in test/utils-dates.test.js verifying UTC formatting", "role": "implementer", "complexity": "low"},',
      ' {"text": "Add GET /api/export route in src/api/routes.js wired to src/utils/dates.js and verify with integration test in test/export-route.test.js", "role": "implementer", "complexity": "medium"}]',
      '',
      'Route implementer work as low/medium unless it truly requires deep reasoning.',
      'Keep subtasks concrete, self-verifying, and ordered. 2-6 vertical slices typical.',
    ].filter(Boolean).join('\n');

    // Pick planner via the role/provider preference ladder (see orderPlannerCandidates).
    // Use shared availability semantics: active + not cooling down + circuit breaker closed + not busy.
    // busyAgents must be included — without it, multiple concurrent planning attempts all select the
    // same preferred architect, spawning N processes simultaneously → SIGTERM.
    const availableAll = filterEligibleAgentEntries(agents, { isAgentCoolingDown, circuitBreaker, busyAgents });
    // Roster is enforced at EVERY dispatch stage, planning included — the
    // pickup and review paths already filter, but the planner ladder chose
    // from the global pool and let an off-roster agent plan a pinned
    // project (settings-pass finding F10: codex planned a claude-only
    // project). An empty rostered pool defers planning (requeue below),
    // same as no-agents-available.
    const projectRosterSpec = stateManager.getProject(projectId)?.agents;
    // Governors never plan (same rule as pickup/reflection) — the ladder
    // let a governor check out planning cookies (F10b: warden planned
    // conc-b twice). Applies even when the governor is on the roster.
    const available = availableAll.filter(([id, a]) =>
      a.role !== 'governor' && rosterAllowsAgentAnyRole(projectRosterSpec, id, a));
    const anyRosterAgentCanPlan = hasPermission
      ? Object.entries(agents).some(([id, a]) =>
          a && a.role !== 'governor' && (!a._status || a._status === 'active') &&
          rosterAllowsAgentAnyRole(projectRosterSpec, id, a) && hasPermission(id, 'task:plan'))
      : false;
    const eligible = hasPermission
      ? available.filter(([id]) => hasPermission(id, 'task:plan'))
      : available;
    const plannerPool = (eligible.length > 0 || anyRosterAgentCanPlan) ? eligible : available;
    // P1: a task already at S1/S2, or whose stored floor was raised on a
    // previous re-plan exit, must not be planned by an L1 agent. Higher
    // tiers stay eligible. An empty tiered pool falls through to the
    // existing no-agent deferral; the hard stop is a separate path.
    const escalationPolicy = escalationPolicyForProject(projectId);
    const storedForFloor = taskManager.getTask(projectId, taskId) || task;
    const planFloor = requiredPlanTier(storedForFloor, escalationPolicy);
    // P0 before any planner send. Zero eligible (paused, pace-capped, or
    // failedProviders) at this tier or higher hard-stops. Busy or cooling
    // agents are still eligible — those keep the existing deferral.
    const admissionGate = planningEligibilityGate(storedForFloor, escalationPolicy);
    if (admissionGate.action === 'hard_stop') {
      if (abortIfTaskMissingOrTerminal('admission_hard_stop')) return false;
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'awaiting_operator' });
        endTaskSpan(taskId, taskSpan, { success: false });
      }
      return applyAwaitingOperatorHardStop(projectId, taskId, admissionGate.hardStop, channelId, task.title);
    }
    const tieredPlannerPool = planFloor === 'L1'
      ? plannerPool
      : plannerPool.filter(([, agent]) => agentMeetsPlanFloor(agent, planFloor));
    if (planFloor !== 'L1') {
      log.info('Planning tier floor applied', {
        taskId, planFloor, before: plannerPool.length, after: tieredPlannerPool.length,
      });
    }
    const orderedPlannerCandidates = orderPlannerCandidates(
      tieredPlannerPool,
      stateManager.getEffectiveAgentPriority?.(projectId) ?? null,
    );
    if (orderedPlannerCandidates.length === 0) {
      const emptyGate = planningEligibilityGate(storedForFloor, escalationPolicy);
      if (emptyGate.action === 'hard_stop') {
        if (abortIfTaskMissingOrTerminal('empty_pool_hard_stop')) return false;
        if (taskSpan) {
          addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'awaiting_operator' });
          endTaskSpan(taskId, taskSpan, { success: false });
        }
        return applyAwaitingOperatorHardStop(projectId, taskId, emptyGate.hardStop, channelId, task.title);
      }
      // Don't fail — revert to queued so retry isn't burned. P0 already
      // passed, so this is a temporary empty pool (busy / cooling), not a spin.
      taskManager.updateTaskStatus(projectId, taskId, 'queued', 'system', 'Planning deferred: no agents available');
      // U6: post the notice once per deferral, not on every retry tick.
      if (!deferralNotified.has(taskId)) {
        deferralNotified.add(taskId);
        addMessage(projectId, channelId, 'System', `Planning “${task.title}” is queued — waiting for an available agent. It will start automatically.`, 'system');
      }
      return;
    }
    // Planning is proceeding — allow a fresh notice if it ever defers again.
    deferralNotified.delete(taskId);

    const workingDir = stateManager.getProject(projectId)?.projectDir || PROJECT_DIR;
    // Live read: a /api/settings/tasks PATCH applies to the next planTask
    // without a restart. Do not capture these at process start.
    const planTimeout = config.tasks.planningTimeoutMs;
    const planMaxTurns = config.tasks.planningMaxTurns;
    const planningThinking = config.tasks.planningThinking || 'low';
    let lastPlannerFailure = null;
    const modelNotFoundFailures = [];
    let planningTimedOut = false;
    let cooldownDefer = null; // soonest retry among rate-limited planners if all fallbacks are exhausted
    let transientPoolDefer = null; // transient pool eviction cooldown or pool busy / duplicate spawn
    let transientPlannerDefer = null; // exit-1 interrupted / ECONNRESET / ETIMEDOUT / 502-504 bounded deferral

    for (let i = 0; i < orderedPlannerCandidates.length; i++) {
      const [plannerId, planner] = orderedPlannerCandidates[i];
      if (isAgentPlanningNow(plannerId)) {
        const hasNonThinkingAlternative = orderedPlannerCandidates.some(([otherId, otherAgent]) =>
          otherId !== plannerId && !isAgentPlanningNow(otherId) &&
          (planner.role !== 'architect' || otherAgent?.role === 'architect')
        );
        if (hasNonThinkingAlternative) {
          log.info('Planner is already thinking on another task; trying non-thinking fallback', {
            taskId, plannerId, attempt: i + 1,
          });
          continue;
        }
      }
      const canBypass = canBypassPermissions ? canBypassPermissions(plannerId) : true;
      const plannerProvider = planner.provider || plannerId;
      if (stateManager.isProjectAdmittedForAutonomousWork?.(projectId, Date.now(), quotaKeyForAgent(planner)) === false) continue;
      const plannerPace = isPaceAllowed(plannerProvider, planner.model, { agent: planner,
        inFlight: plannerProviderInFlight.get(plannerProvider) ?? 0, concurrencyCap: plannerProviderConcurrencyCap(planner) });
      if (!plannerPace.allowed) {
        log.info('Planner pace cap reached; trying fallback', {
          taskId, plannerId, provider: plannerProvider, model: planner.model,
          used: plannerPace.used, max: plannerPace.max, window: plannerPace.blockedWindow,
          nextFreeSec: plannerPace.nextFreeSec, attempt: i + 1,
        });
        continue;
      }
      let acquiredPlannerSlot = false;
      if (!tryAcquirePlannerProviderSlot(plannerProvider, planner)) {
        log.info('Planner provider concurrency cap reached; trying fallback', {
          taskId, plannerId, provider: plannerProvider, attempt: i + 1,
        });
        continue;
      }
      acquiredPlannerSlot = true;
      recordPaceDispatch(plannerProvider, planner.model, planner);
      const plannerCookieToken = agentCookies.checkout(plannerId, { type: 'planning', projectId, taskId });
      const thinkingKey = `${projectId}#${channelId}#${plannerId}`;
      setAgentThinking(thinkingAgents, thinkingKey);
      broadcastToChannel(projectId, channelId, { type: 'status', speaker: plannerId, status: 'thinking' });
      try {
        // Bound the child itself: timeoutMs/maxLifetimeMs kill via the runner
        // and sandbox, maxTime is omp --max-time in seconds so an xhigh 60m
        // harness budget cannot leak into JSON decomposition, and the
        // withTimeout cancel aborts the send (and the signal the pool wrapper
        // forwards) so expiry does not wait out that inherited budget.
        const planAbort = new AbortController();
        const sendPromise = planner.send(planPrompt, workingDir, {
          maxTurns: planMaxTurns,
          bypassPermissions: canBypass,
          timeoutMs: planTimeout,
          maxLifetimeMs: planTimeout,
          planningDispatch: true,
          thinking: planningThinking,
          maxTime: planTimeout / 1000,
          signal: planAbort.signal,
        });
        const response = await withTimeout(
          sendPromise,
          planTimeout,
          planner.name,
          () => {
            try { sendPromise.abort?.(); }
            catch (abortError) {
              log.warn('Could not abort timed-out planner', { taskId, plannerId, error: abortError.message });
            }
            try { planAbort.abort(); }
            catch { /* already aborted */ }
          },
        );
        if (shuttingDown) {
          log.info('Shutdown in progress — suppressing planner failure handling', { taskId, plannerId, attempt: i + 1 });
          return false;
        }
        if (response && MODEL_NOT_FOUND_RE && isModelNotFoundResponse(response, { modelNotFoundRe: MODEL_NOT_FOUND_RE })) {
          log.error('Planner model not found — config error', { taskId, plannerId, attempt: i + 1 });
          // plannerProvider, not plannerId: a bare string key is PROVIDER scope in
          // the breaker, so the agent id minted a phantom provider entry that
          // gated nothing (canRequest resolves agents to agent scope + real
          // provider) and polluted status/persisted state. Provider scoping
          // matches the execution-path sites for the same failure classes.
          if (circuitBreaker) circuitBreaker.recordFailure(breakerProviderForAgent(planner, plannerProvider), null, 'auth_error');
          modelNotFoundFailures.push({ plannerId, message: String(response).trim().slice(0, 120) });
          continue;
        }
        if (response && isRateLimitResponse(response, { rateLimitRe: RATE_LIMIT_RE })) {
          const mins = setAgentCooldown(plannerId, response);
          if (circuitBreaker) circuitBreaker.recordFailure(breakerKeyForAgent(planner, plannerProvider), null, 'rate_limit');
          if (!cooldownDefer || mins < cooldownDefer.mins) cooldownDefer = { plannerId, mins };
          log.warn('Planner rate limited; trying fallback', { taskId, plannerId, mins, attempt: i + 1 });
          continue;
        }

        recordProviderTurn(stateManager, planner, response);
        const parsed = parseStructuredJson(response, 'array');
        if (!parsed.ok && parsed.reason === 'not_found') {
          if (response && TRANSIENT_PLANNER_ERROR_RE.test(response)) {
            if (!transientPlannerDefer) {
              transientPlannerDefer = {
                plannerId,
                message: String(response).trim().slice(0, 300),
                error: new Error(String(response).trim().slice(0, 300)),
              };
            }
            log.warn('Planner returned transient error text; trying fallback without burning maxRequeues', {
              taskId, plannerId, attempt: i + 1,
            });
            continue;
          }
          lastPlannerFailure = { kind: 'no_structured_output', plannerId, response };
          log.warn('Planner returned no structured output; trying fallback', { taskId, plannerId, attempt: i + 1 });
          continue;
        }

        if (!parsed.ok) {
          lastPlannerFailure = { kind: 'invalid_json', plannerId, response };
          log.warn('Planner returned invalid JSON; trying fallback', { taskId, plannerId, attempt: i + 1 });
          continue;
        }
        let subtasks = parsed.value;

        if (!Array.isArray(subtasks) || subtasks.length === 0) {
          lastPlannerFailure = { kind: 'empty_subtask_list', plannerId, response };
          log.warn('Planner returned empty subtask list; trying fallback', { taskId, plannerId, attempt: i + 1 });
          continue;
        }

        // Normalize: support both string arrays (legacy) and object arrays (new structured format),
        // validating `addressedFindingIds` against real open ledger IDs (rejecting fabricated IDs).
        const validOpenLedgerIds = new Set(openLedgerForPlan.map(e => e.ledgerId).filter(Boolean));
        const nextReplanCycleTag = `replan_${replanCountBefore + 1}`;
        subtasks = subtasks.map(s => {
          if (typeof s === 'string') return { text: s, role: null, complexity: 'medium' };
          const rawIds = Array.isArray(s.addressedFindingIds)
            ? s.addressedFindingIds
            : (Array.isArray(s.meta?.addressedFindingIds) ? s.meta.addressedFindingIds : []);
          const validatedIds = [...new Set(rawIds
            .map(id => (typeof id === 'string' ? id.trim() : ''))
            .filter(id => id && validOpenLedgerIds.has(id)))];
          const meta = (s.meta || validatedIds.length > 0)
            ? {
                ...(s.meta || {}),
                ...(validatedIds.length > 0 ? { addressedFindingIds: validatedIds, replanCycle: nextReplanCycleTag } : {}),
              }
            : null;
          return {
            text: s.text || String(s),
            role: s.role || null,
            complexity: s.complexity || 'medium',
            ...(meta ? { meta } : {}),
          };
        });
        subtasks = enforceReadOnlyReviewerPlan(subtasks, readOnlyReviewerRoster);

        if (stateManager.isProjectAdmittedForAutonomousWork?.(projectId, Date.now(), quotaKeyForAgent(planner)) === false) {
          if (!stateManager.projectLifecycle?.isReadOnly(projectId) && !abortIfTaskMissingOrTerminal('project_hold')) {
            taskManager.updateTaskStatus(projectId, taskId, 'queued', 'system', 'Project execution hold');
          }
          return false;
        }

        const planText = subtasks.map((s, idx) => {
          const tag = s.role ? ` [${s.role}/${s.complexity}]` : '';
          return `${idx + 1}. ${s.text}${tag}`;
        }).join('\n');

        // Live rows, not the caller's snapshot: a re-plan of already-done
        // work must not append those titles again.
        if (abortIfTaskMissingOrTerminal('before_plan_commit')) return false;
        const live = taskManager.getTask(projectId, taskId) || task;
        const existing = Array.isArray(live.subtasks) ? live.subtasks : [];
        let delta = selectPlanDelta(subtasks, existing);
        // Post-selectPlanDelta deterministic coverage guard: every open blocker/critical/serious
        // ledger finding must be covered by an actionable implementer subtask in `delta`.
        const liveOpenLedger = (Array.isArray(live.metadata?.findingLedger) && live.metadata.findingLedger.length > 0)
          ? live.metadata.findingLedger.filter(e => e && (e.status === 'open' || e.status === 'reopened'))
          : [];
        if (liveOpenLedger.length > 0) {
          const coveredLedgerIds = new Set();
          for (const st of delta) {
            const roleNorm = String(st.role || 'implementer').toLowerCase();
            if (roleNorm === 'reviewer') continue;
            for (const lid of (st.meta?.addressedFindingIds || [])) coveredLedgerIds.add(lid);
            if (st.meta?.reviewFinding?.ledgerId) coveredLedgerIds.add(st.meta.reviewFinding.ledgerId);
          }
          const uncoveredSevere = liveOpenLedger.filter(e =>
            !coveredLedgerIds.has(e.ledgerId)
            && ['blocker', 'critical', 'serious', 'major'].includes(String(e.severity || '').toLowerCase())
          );
          if (uncoveredSevere.length > 0) {
            const desiredEscTier = live.metadata?.escalation?.tierFloor
              || (uncoveredSevere.some(e => (e.recurrenceCount || 1) >= 2) ? 'L2' : null);
            const rosterEsc = computeImplementerRosterEscalation(projectId, escalationPolicy, desiredEscTier);
            const synthesizedRepairs = uncoveredSevere.map(e => {
              const loc = e.file ? ` in ${e.file}${e.line != null ? ':' + e.line : ''}` : '';
              const sevLower = String(e.severity || '').toLowerCase();
              return {
                text: `Fix [${e.ledgerId}] ${e.severity}${loc}: ${(e.issue || '').substring(0, 150)}`,
                role: 'implementer',
                complexity: (sevLower === 'critical' || sevLower === 'blocker' || ((sevLower === 'serious' || sevLower === 'major') && rosterEsc.allowHighComplexityForSerious)) ? 'high' : 'medium',
                meta: {
                  reviewFinding: {
                    ledgerId: e.ledgerId,
                    findingId: `${nextReplanCycleTag}:${e.ledgerId}`,
                    severity: e.severity,
                    file: e.file ?? null,
                    line: e.line ?? null,
                    issue: e.issue,
                    fix: e.fix,
                    recurrenceCount: e.recurrenceCount || 1,
                  },
                  addressedFindingIds: [e.ledgerId],
                  replanCycle: nextReplanCycleTag,
                  ...(e.lastReviewSubtaskId ? { reviewOf: e.lastReviewSubtaskId } : {}),
                  ...(rosterEsc.requiredTier ? { requiredTier: rosterEsc.requiredTier } : {}),
                },
              };
            });
            // Insert missing repairs BEFORE any trailing reviewer/verification subtask in delta.
            const firstReviewerIdx = delta.findIndex(st => String(st.role || '').toLowerCase() === 'reviewer');
            if (firstReviewerIdx >= 0) {
              delta = [...delta.slice(0, firstReviewerIdx), ...synthesizedRepairs, ...delta.slice(firstReviewerIdx)];
            } else {
              delta = [...delta, ...synthesizedRepairs];
            }
          }
        }
        const subtasksAdded = delta.length;
        const isReplan = existing.length > 0;
        const priorRaw = live.metadata && typeof live.metadata === 'object' && !Array.isArray(live.metadata)
          ? live.metadata.escalation
          : null;
        const baseline = existing.length > 0 ? existing.length : subtasksAdded;
        const captured = captureInitialPlanSubtaskCount(priorRaw, baseline);
        // The review path increments task.reviewCycle; keep the higher of it
        // and the stored escalation counter so a re-plan never regresses it.
        const liveReviewCycle = Math.max(
          captured.reviewCycle,
          Number.isFinite(live.reviewCycle) ? Math.max(0, Math.floor(live.reviewCycle)) : 0,
        );
        const counters = { ...captured, reviewCycle: liveReviewCycle };
        const totalAfter = existing.length + subtasksAdded;
        const signals = evaluateGrowthSignals({
          totalSubtasks: totalAfter,
          initialPlanSubtaskCount: captured.initialPlanSubtaskCount,
          reviewCycle: liveReviewCycle,
          missingVerdictCycles: captured.missingVerdictCycles,
          replanCount: captured.replanCount,
        }, escalationPolicy);
        // S1 or S2 at re-plan exit floors the next planner at L2 and forces
        // the delta already computed above. First plan captures the baseline
        // and does not floor, even if the first batch is large.
        let escalation = {
          ...(priorRaw && typeof priorRaw === 'object' ? priorRaw : {}),
          ...captured,
          reviewCycle: liveReviewCycle,
        };
        // Count this re-plan after the floor decision so the next plan sees
        // it. S4 (>= 2) then forces L3. The 9x growth test's third call still
        // sees replanCount 1 and stays at the L2 reviewer.
        if (isReplan) escalation.replanCount = captured.replanCount + 1;
        escalation.requeueCount = readRequeueCount(live);
        const floorSignals = { S1: signals.S1, S2: signals.S2, S4: signals.S4 };
        if (isReplan && (floorSignals.S1 || floorSignals.S2 || floorSignals.S4)) {
          const floored = applySignalFloor(captured.tierFloor, floorSignals, counters, escalationPolicy);
          const tierFloor = floorTier(captured.tierFloor, floored);
          escalation = {
            ...escalation,
            tier: floorTier(captured.tier, tierFloor),
            tierFloor,
            deltaPlan: true,
          };
          log.info('Re-plan growth floored planner tier', {
            taskId, tierFloor, totalSubtasks: totalAfter,
            initialPlanSubtaskCount: captured.initialPlanSubtaskCount,
            S1: signals.S1, S2: signals.S2, S4: signals.S4,
          });
        }

        const openFindings = openValidFindingsCount(live);
        const allDone = existing.length > 0 && existing.every(s => s.status === 'done');
        // planning → done/reviewing is not a direct transition. Hop the
        // legal chain so the terminal status is the one the RFC requires.
        const advancePlannedStatus = (targetStatus, reason) => {
          const current = () => taskManager.getTask(projectId, taskId)?.status;
          const liveStatus = current();
          if (!liveStatus || TERMINAL_TASK_STATUSES.has(liveStatus)) return;
          const step = (to) => {
            const st = current();
            if (!st || TERMINAL_TASK_STATUSES.has(st) || st === to) return;
            taskManager.updateTaskStatus(projectId, taskId, to, 'system', reason);
          };
          if (targetStatus === 'executing') {
            step('executing');
            return;
          }
          if (current() === 'queued' || current() === 'planning') step('executing');
          if (current() === 'executing') step('reviewing');
          if (targetStatus === 'done' && current() === 'reviewing'
              && !holdForOperatorPromotion(projectId, taskId, channelId)) step('done');
        };

        let outcome = 'executing';
        let outcomeReason = 'Planning complete';
        if (subtasksAdded === 0 && allDone && openFindings === 0) {
          // Finished repair rows close their findings but do not answer the
          // rejection. Same gate as the review and recovery paths; from
          // reviewing, the heartbeat issues the validation it still owes.
          const verdictGate = evaluateReviewVerdictGate(live);
          outcome = verdictGate.block ? 'reviewing' : 'done';
          outcomeReason = verdictGate.block
            ? `Planning delta empty: ${verdictGate.reason}`
            : 'Planning delta empty: all subtasks done, no open findings';
        } else if (subtasksAdded === 0) {
          outcome = 'reviewing';
          outcomeReason = 'Planning delta empty: no new subtasks';
        }

        // TaskManager doesn't expose `_save` — only `_saveWithRetry`. Earlier
        // code referenced the wrong method name and silently failed planning.
        taskManager._saveWithRetry(projectId, (d) => {
          const taskObj = d.tasks.find(t => t.id === taskId);
          if (!taskObj || TERMINAL_TASK_STATUSES.has(taskObj.status)) return d;
          taskObj.plan = planText;
          const meta = taskObj.metadata && typeof taskObj.metadata === 'object' && !Array.isArray(taskObj.metadata)
            ? { ...taskObj.metadata }
            : {};
          meta.escalation = escalation;
          delete meta.planningTransientAttempts;
          delete meta.planningTransientBackoffUntil;
          delete meta.planningConfigError;
          taskObj.metadata = meta;
          taskObj.updatedAt = new Date().toISOString();
          return d;
        });

        if (abortIfTaskMissingOrTerminal('before_add_subtasks')) return false;
        planningEmptyDefers.delete(taskId); // planning succeeded — reset the empty-output deferral count
        planningTransientDefers.delete(taskId); // planning succeeded — reset transient error deferral count
        if (subtasksAdded > 0) {
          taskManager.addSubtasks(projectId, taskId, delta, planner.name);
        }
        // D1: a zero-delta plan must not create a review subtask unless
        // open findings still need one. New implementation rows are not a
        // review — they execute first.
        const spawnReview = subtasksAdded === 0
          && shouldSpawnPlanReview(subtasksAdded, openFindings)
          && !existing.some(s => s?.meta?.auditTask === true && !['done', 'failed', 'cancelled'].includes(s.status));
        if (spawnReview) {
          if (abortIfTaskMissingOrTerminal('before_add_review_subtask')) return false;
          taskManager.addSubtasks(projectId, taskId, [{
            // The re-plan number keeps a fresh review row from colliding with
            // an earlier completed audit row in addSubtasks' text dedupe.
            text: `Review open findings for task ${taskId} (${openFindings} open, re-plan ${escalation.replanCount})`,
            role: 'reviewer',
            complexity: 'high',
            meta: { auditTask: true, parentTaskId: taskId, openFindings },
          }], 'system');
        }
        if (abortIfTaskMissingOrTerminal('before_advance_status')) return false;
        advancePlannedStatus(outcome, outcomeReason);
        if (outcome === 'done' && taskManager.getTask(projectId, taskId)?.status === 'awaiting_operator') outcome = 'awaiting_operator';

        // Positive transitions only: wake eligible workers immediately after
        // plan completion / review enqueue / task completion freeing a WIP slot.
        if (outcome === 'executing' && subtasksAdded > 0) {
          const roles = delta.some(s => !s.role)
            ? null
            : [...new Set(delta.map(s => s.role).filter(Boolean))];
          wakeIdleAgents({ projectId, ...(roles ? { roles } : {}) });
        } else if (spawnReview) {
          wakeIdleAgents({ projectId, roles: ['reviewer'] });
        } else if (outcome === 'done' || outcome === 'awaiting_operator') {
          triggerPlanningPass(projectId);
        }

        if (outcome === 'executing') {
          const deltaText = delta.map((s, idx) => {
            const tag = s.role ? ` [${s.role}/${s.complexity}]` : '';
            return `${idx + 1}. ${s.text}${tag}`;
          }).join('\n');
          addMessage(projectId, channelId, 'System',
            `Task planned with ${subtasksAdded} new subtask(s) (${existing.length} already present):\n${deltaText}\n\nExecution starting...`, 'system');
        } else if (outcome === 'done') {
          addMessage(projectId, channelId, 'System',
            `Re-plan of "${task.title}" added no new subtasks and all work is done. Marked done.`, 'system');
        } else if (outcome !== 'awaiting_operator') { // the hold posts its own notice
          addMessage(projectId, channelId, 'System',
            `Re-plan of "${task.title}" added no new subtasks. Moved to review.`, 'system');
        }
        if (taskSpan) {
          addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: outcome });
          endTaskSpan(taskId, taskSpan, { success: true });
        }
        return true;
      } catch (err) {
        const isPlanningTimeout = err?.code === 'AGENT_TIMEOUT'
          || /timed out after/i.test(String(err?.message || ''));
        if (isPlanningTimeout) {
          // One hung planner already burned the planning budget. Do not walk
          // the rest of the candidate ladder, and do not mark failed — a
          // failed transition is what heartbeat counts against maxRequeues.
          log.warn('Planner timed out; requeueing without burning maxRequeues', {
            taskId, plannerId, timeoutMs: planTimeout, attempt: i + 1,
          });
          planningTimedOut = true;
          break;
        }
        if (shuttingDown) {
          log.info('Shutdown in progress — suppressing planner error handling', { taskId, plannerId, attempt: i + 1, error: err?.message || String(err) });
          return false;
        }
        if (MODEL_NOT_FOUND_RE && MODEL_NOT_FOUND_RE.test(err.message)) {
          log.error('Planner model not found — config error', { taskId, plannerId, error: err.message.slice(0, 200), attempt: i + 1 });
          // plannerProvider, not plannerId: a bare string key is PROVIDER scope in
          // the breaker, so the agent id minted a phantom provider entry that
          // gated nothing (canRequest resolves agents to agent scope + real
          // provider) and polluted status/persisted state. Provider scoping
          // matches the execution-path sites for the same failure classes.
          if (circuitBreaker) circuitBreaker.recordFailure(breakerProviderForAgent(planner, plannerProvider), null, 'auth_error');
          modelNotFoundFailures.push({ plannerId, message: String(err.message || err).trim().slice(0, 120) });
          continue;
        }
        if (RATE_LIMIT_RE.test(err.message)) {
          const mins = setAgentCooldown(plannerId, err.message);
          if (circuitBreaker) circuitBreaker.recordFailure(breakerKeyForAgent(planner, plannerProvider), null, 'rate_limit');
          if (!cooldownDefer || mins < cooldownDefer.mins) cooldownDefer = { plannerId, mins };
          log.warn('Planner error matched rate limit; trying fallback', { taskId, plannerId, mins, attempt: i + 1 });
          continue;
        }
        const transientPoolKind = classifyTransientPoolError(err);
        if (transientPoolKind === 'eviction_cooldown') {
          if (!transientPoolDefer || transientPoolDefer.kind !== 'eviction_cooldown') {
            transientPoolDefer = {
              kind: 'eviction_cooldown',
              plannerId,
              poolKey: err?.poolKey || null,
              cooldownUntil: Number.isFinite(err?.cooldownUntil) ? err.cooldownUntil : null,
              message: String(err?.message || err || 'pool_eviction_tripped'),
            };
          }
          log.warn('Planner pool is in eviction cooldown; trying fallback without failing task', {
            taskId, plannerId, poolKey: err?.poolKey || null, attempt: i + 1,
          });
          continue;
        }
        if (transientPoolKind === 'pool_busy') {
          if (!transientPoolDefer) {
            transientPoolDefer = {
              kind: 'pool_busy',
              plannerId,
              poolKey: err?.poolKey || null,
              cooldownUntil: null,
              message: String(err?.message || err || 'pool_capacity_exhausted'),
            };
          }
          log.info('Planner pool or agent is busy; trying fallback without failing task', {
            taskId, plannerId, code: err?.code || null, attempt: i + 1,
          });
          continue;
        }
        const errText = `${err?.code || ''} ${err?.message || String(err || '')}`.trim();
        if (TRANSIENT_PLANNER_ERROR_RE.test(errText)) {
          if (!transientPlannerDefer) {
            transientPlannerDefer = { plannerId, message: errText, error: err };
          }
          log.warn('Planner hit transient error; trying fallback without burning maxRequeues', {
            taskId, plannerId, error: errText.slice(0, 200), attempt: i + 1,
          });
          continue;
        }
        lastPlannerFailure = { kind: 'planner_error', plannerId, error: err };
        log.warn('Planner failed; trying fallback', { taskId, plannerId, error: err.message, attempt: i + 1 });
      } finally {
        agentCookies.checkin(plannerId, plannerCookieToken);
        setAgentIdle(thinkingAgents, thinkingKey);
        if (acquiredPlannerSlot) releasePlannerProviderSlot(plannerProvider, planner);
      }
    }

    if (shuttingDown) {
      log.info('Shutdown in progress — leaving planning task intact for handoff recovery', { taskId, projectId });
      return false;
    }

    if (abortIfTaskMissingOrTerminal('post_loop')) return false;

    if (!lastPlannerFailure && !cooldownDefer && !transientPlannerDefer && !transientPoolDefer && !planningTimedOut && modelNotFoundFailures.length > 0) {
      const summary = modelNotFoundFailures.map(f => `${f.plannerId}: ${f.message}`).join('; ');
      lastPlannerFailure = {
        kind: 'planner_config_error',
        plannerId: modelNotFoundFailures[modelNotFoundFailures.length - 1].plannerId,
        error: new Error(`Planner model not found — ${summary}`),
        failures: modelNotFoundFailures,
      };
    }

    if (planningTimedOut) {
      // planning → queued is a real transition (D03). updateTaskStatus does
      // not increment requeueCount; only the failed-task heartbeat path does.
      const reason = `Planning timed out after ${planTimeout / 1000}s; requeued`;
      try {
        taskManager.updateTaskStatus(projectId, taskId, 'queued', 'system', reason);
      } catch (statusErr) {
        log.warn('Planning timeout requeue did not apply', { taskId, projectId, error: statusErr.message });
      }
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_planning_timeout', { timeoutMs: planTimeout });
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'queued' });
        endTaskSpan(taskId, taskSpan, { success: false });
      }
      return;
    }

    if (cooldownDefer && !lastPlannerFailure) {
      deferTaskForCooldown(projectId, channelId, taskId, task.title, cooldownDefer.plannerId, cooldownDefer.mins, 'Task planning deferred');
      return;
    }

    if (transientPlannerDefer && !lastPlannerFailure) {
      const liveForTransient = taskManager.getTask(projectId, taskId) || task;
      const persistedAttempts = Number(liveForTransient?.metadata?.planningTransientAttempts) || 0;
      const attemptNum = Math.max(planningTransientDefers.get(taskId) || 0, persistedAttempts) + 1;
      if (attemptNum <= MAX_TRANSIENT_PLANNER_RETRIES) {
        planningTransientDefers.set(taskId, attemptNum);
        const backoffMs = transientPlannerBackoffMs(attemptNum);
        const backoffUntilIso = new Date(Date.now() + backoffMs).toISOString();
        taskManager._saveWithRetry(projectId, (d) => {
          const t = d.tasks.find(x => x.id === taskId);
          if (!t || TERMINAL_TASK_STATUSES.has(t.status)) return d;
          const meta = t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata)
            ? { ...t.metadata }
            : {};
          meta.planningTransientAttempts = attemptNum;
          meta.planningTransientBackoffUntil = backoffUntilIso;
          t.metadata = meta;
          t.updatedAt = new Date().toISOString();
          return d;
        });
        const reason = `Planning deferred: transient planner error (retry ${attemptNum}/${MAX_TRANSIENT_PLANNER_RETRIES}, backoff ${Math.round(backoffMs / 1000)}s): ${transientPlannerDefer.message.slice(0, 120)}`;
        try {
          taskManager.updateTaskStatus(projectId, taskId, 'queued', 'system', reason);
        } catch (statusErr) {
          log.warn('Planning transient error requeue did not apply', { taskId, projectId, error: statusErr.message });
        }
        addMessage(projectId, channelId, 'System',
          `Temporary planning error for “${task.title}” — retrying in ${Math.round(backoffMs / 1000)}s (${attemptNum}/${MAX_TRANSIENT_PLANNER_RETRIES}).`, 'system');
        if (taskSpan) {
          addSpanEvent(taskSpan, 'task_planning_deferred', {
            reason: 'transient_planner_error',
            attempt: attemptNum,
            backoffMs,
          });
          addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'queued' });
          endSpan(taskSpan, { success: false });
        }
        log.warn('Planning deferred due to transient planner error without burning maxRequeues', {
          taskId, projectId, attempt: attemptNum, maxRetries: MAX_TRANSIENT_PLANNER_RETRIES, backoffMs,
        });
        return false;
      }
      planningTransientDefers.delete(taskId);
      taskManager._saveWithRetry(projectId, (d) => {
        const t = d.tasks.find(x => x.id === taskId);
        if (!t || TERMINAL_TASK_STATUSES.has(t.status)) return d;
        const meta = t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata)
          ? { ...t.metadata }
          : {};
        delete meta.planningTransientAttempts;
        delete meta.planningTransientBackoffUntil;
        t.metadata = meta;
        t.updatedAt = new Date().toISOString();
        return d;
      });
      const failReason = `Planning error after ${MAX_TRANSIENT_PLANNER_RETRIES} transient retries: ${transientPlannerDefer.message}`;
      taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system', failReason);
      addMessage(projectId, channelId, 'System', `Task planning error: ${failReason}`, 'system');
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'failed' });
        addSpanEvent(taskSpan, 'task_planning_failed', { reason: 'transient_planner_error_exhausted', error: failReason });
        endSpan(taskSpan, { success: false, error: transientPlannerDefer.error });
      }
      return false;
    }

    if (lastPlannerFailure?.kind === 'no_structured_output') {
      // Transient-empty deferral (#110): empty planner output is usually
      // contention, not capability — observed 2026-08-12 when a post-restart
      // planning burst exhausted every candidate in 219ms and FAILED tasks
      // that a retry minutes later planned fine. Defer (the treatment the
      // no-planner and rate-limit cases already get) up to 3 times before
      // the terminal fail, so persistent planner breakage still surfaces.
      const emptyCount = (planningEmptyDefers.get(taskId) || 0) + 1;
      if (emptyCount <= 3) {
        planningEmptyDefers.set(taskId, emptyCount);
        const untilIso = new Date(Date.now() + 2 * 60_000).toISOString();
        taskManager.deferTask(projectId, taskId, untilIso, 'system',
          `Planning deferred: planners returned no plan (attempt ${emptyCount}/3, retrying in 2m)`);
        addMessage(projectId, channelId, 'System',
          `Couldn’t break “${task.title}” into steps just yet — retrying in 2 minutes (${emptyCount}/3).`, 'system');
        if (taskSpan) {
          addSpanEvent(taskSpan, 'task_planning_deferred', { reason: 'no_structured_output', attempt: emptyCount });
          endTaskSpan(taskId, taskSpan, { success: false });
        }
        return false;
      }
      planningEmptyDefers.delete(taskId);
      taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system', 'Planning failed: no structured output');
      addMessage(projectId, channelId, 'System',
        `Couldn’t break “${task.title}” into steps just yet — it will be retried automatically.`, 'system');
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'failed' });
        addSpanEvent(taskSpan, 'task_planning_failed', { reason: 'no_structured_output' });
        endTaskSpan(taskId, taskSpan, { success: false, error: new Error('No structured output') });
      }
      return false;
    }
    if (lastPlannerFailure?.kind === 'invalid_json') {
      taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system', 'Planning failed: invalid JSON');
      addMessage(projectId, channelId, 'System', `Couldn’t break “${task.title}” into steps just yet — it will be retried automatically.`, 'system');
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'failed' });
        addSpanEvent(taskSpan, 'task_planning_failed', { reason: 'invalid_json' });
        endTaskSpan(taskId, taskSpan, { success: false, error: new Error('Invalid JSON') });
      }
      return false;
    }
    if (lastPlannerFailure?.kind === 'empty_subtask_list') {
      taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system', 'Planning failed: empty subtask list');
      addMessage(projectId, channelId, 'System', `Couldn’t break “${task.title}” into steps just yet — it will be retried automatically.`, 'system');
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'failed' });
        addSpanEvent(taskSpan, 'task_planning_failed', { reason: 'empty_subtask_list' });
        endTaskSpan(taskId, taskSpan, { success: false, error: new Error('Empty subtask list') });
      }
      return false;
    }
    if (lastPlannerFailure?.kind === 'planner_config_error') {
      const failReason = `Planning config error (model not found): ${lastPlannerFailure.error.message}`;
      planningEmptyDefers.delete(taskId);
      planningTransientDefers.delete(taskId);
      taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system', failReason);
      taskManager._saveWithRetry(projectId, (d) => {
        const t = d.tasks.find(x => x.id === taskId);
        if (!t || t.status !== 'failed') return d;
        t.requeueExhausted = true;
        t.requeueCount = readRequeueCount(t);
        const meta = t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata)
          ? { ...t.metadata }
          : {};
        meta.planningConfigError = {
          reason: 'model_not_found',
          message: lastPlannerFailure.error.message,
          planners: lastPlannerFailure.failures.map(f => f.plannerId),
          at: new Date().toISOString(),
        };
        t.metadata = meta;
        t.updatedAt = new Date().toISOString();
        return d;
      });
      addMessage(projectId, channelId, 'System',
        `Task planning stopped — ${failReason}. Update the planner model configuration and re-queue manually.`, 'system');
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'failed' });
        addSpanEvent(taskSpan, 'task_planning_failed', { reason: 'planner_config_error', error: failReason });
        endTaskSpan(taskId, taskSpan, { success: false, error: lastPlannerFailure.error });
      }
      return false;
    }
    if (lastPlannerFailure?.kind === 'planner_error') {
      taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system', `Planning error: ${lastPlannerFailure.error.message}`);
      addMessage(projectId, channelId, 'System', `Task planning error: ${lastPlannerFailure.error.message}`, 'system');
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'failed' });
        addSpanEvent(taskSpan, 'task_planning_failed', { reason: 'planner_error', error: lastPlannerFailure.error.message });
        endTaskSpan(taskId, taskSpan, { success: false, error: lastPlannerFailure.error });
      }
      return false;
    }

    const exhaustedGate = planningEligibilityGate(taskManager.getTask(projectId, taskId) || task, escalationPolicy);
    if (exhaustedGate.action === 'hard_stop') {
      log.info('Planning attempt exhausted with no eligible planner — hard stop, not a 30s retry', {
        taskId, projectId,
      });
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'awaiting_operator' });
        endTaskSpan(taskId, taskSpan, { success: false });
      }
      return applyAwaitingOperatorHardStop(projectId, taskId, exhaustedGate.hardStop, channelId, task.title);
    }

    if (transientPoolDefer && !lastPlannerFailure) {
      const reason = transientPoolDefer.kind === 'eviction_cooldown'
        ? 'Planning deferred: pool in eviction cooldown'
        : 'Planning deferred: pool busy';
      try {
        taskManager.updateTaskStatus(projectId, taskId, 'queued', 'system', reason);
      } catch (statusErr) {
        log.warn('Planning transient pool deferral did not apply', { taskId, projectId, error: statusErr.message });
      }
      if (!deferralNotified.has(taskId)) {
        deferralNotified.add(taskId);
        addMessage(projectId, channelId, 'System',
          `${reason} — “${task.title}” remains queued and will retry automatically.`, 'system');
      }
      if (taskSpan) {
        addSpanEvent(taskSpan, 'task_planning_deferred', {
          reason: transientPoolDefer.kind,
          poolKey: transientPoolDefer.poolKey,
        });
        addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'queued' });
        endTaskSpan(taskId, taskSpan, { success: false });
      }
      return false;
    }
    const reason = 'Planning deferred: all eligible planners transiently unavailable';
    try {
      taskManager.updateTaskStatus(projectId, taskId, 'queued', 'system', reason);
    } catch (statusErr) {
      log.warn('Planning transient exhaustion requeue did not apply', { taskId, projectId, error: statusErr.message });
    }
    if (!deferralNotified.has(taskId)) {
      deferralNotified.add(taskId);
      addMessage(projectId, channelId, 'System',
        `${reason} — “${task.title}” remains queued and will retry automatically.`, 'system');
    }
    if (taskSpan) {
      addSpanEvent(taskSpan, 'task_planning_deferred', { reason: 'transient_exhaustion' });
      addSpanEvent(taskSpan, 'task_status_change', { from: 'planning', to: 'queued' });
      endTaskSpan(taskId, taskSpan, { success: false });
    }
    log.info('Planning attempt exhausted transiently; reverted planning->queued without burning maxRequeues', {
      taskId, projectId,
    });
    return false;
    } finally {
      planningTasksInFlight.delete(taskId);
    }
  }


  function shouldClearFailedProvidersExclusion(subtask, projectId = null) {
    if (!subtask || subtask.status !== 'queued') return false;
    const failedProviders = Array.isArray(subtask.failedProviders)
      ? subtask.failedProviders.filter(Boolean)
      : [];
    if (failedProviders.length === 0) return false;

    const proj = projectId ? stateManager.getProject?.(projectId) : null;
    const rosterSpec = proj?.agents ?? null;
    const policy = projectId ? loadEscalationPolicy(stateManager, projectId) : null;
    const complexityGate = config.tasks?.complexityGate || null;
    const COMPLEXITY_ORDER = { low: 1, medium: 2, high: 3 };
    const reqTier = typeof subtask.meta?.requiredTier === 'string'
      && ['L1', 'L2', 'L3'].includes(subtask.meta.requiredTier)
      ? subtask.meta.requiredTier
      : null;

    // Use "eligible right now" semantics (cooldowns + circuit breaker + project roster +
    // complexityGate + requiredTier aware) so we never deadlock when all actually eligible
    // providers for (projectId, subtask) are already excluded.
    const eligibleProviders = new Set();
    for (const [id, agent] of Object.entries(agents || {})) {
      if (!agent) continue;
      if (!isAgentEligibleNow(agents, id, { isAgentCoolingDown, circuitBreaker })) continue;
      if (rosterSpec && !rosterAllowsAgent(rosterSpec, id, agent, subtask.suggestedRole || 'developer')) continue;
      if (complexityGate && subtask.complexity) {
        const maxComp = complexityGate[agent.provider || id] ?? null;
        if (maxComp && (COMPLEXITY_ORDER[subtask.complexity] || 2) > (COMPLEXITY_ORDER[maxComp] || 2)) continue;
      }
      if (subtaskRequiresShell(subtask) && isReadOnlyAgent(agent)) continue;
      if (reqTier && !meetsTierFloor(agent, reqTier, policy)) continue;
      if (!_canAgentHandleRoleForProject(id, subtask.suggestedRole || null, projectId)) {
        continue;
      }
      eligibleProviders.add(agent.provider || id);
    }
    if (eligibleProviders.size === 0) return false;

    const failedSet = new Set(failedProviders);
    return [...eligibleProviders].every(provider => failedSet.has(provider));
  }

  function _canAgentHandleRole(agentId, neededRole) {
    const agentRole = agents[agentId]?.role;
    return canRoleHandleSuggestedRole(agentRole, neededRole);
  }

  function _canAgentHandleRoleForProject(agentId, neededRole, projectId) {
    return canAgentHandleRoleForProject(agents, stateManager, agentId, neededRole, projectId);
  }

  // Failover follows the operator's priority ranks:
  //   1. ROSTER IS A HARD BOUNDARY: fallback never leaves the project's
  //      configured agents. A one-agent project has NO fallback — the work
  //      waits for the breaker (operator's stated trade).
  //   2. LOCALS REQUIRE EXPLICIT RANKING: a local-inference agent is
  //      fallback-eligible only when present in the effective ranks —
  //      ranking a local IS the GPU opt-in. Unranked cloud roster agents
  //      stay eligible (roster = configured).
  //   3. Rank-ordering/strict semantics ride routeSubtask (#105): strict
  //      with the top-ranked agent's provider blocked ⇒ null ⇒ defer.
  function selectCircuitBreakerFallback(subtask, blockedProvider, projectId = null) {
    if (!routeSubtask) return null;

    const failedProviders = Array.isArray(subtask?.failedProviders)
      ? subtask.failedProviders.filter(Boolean)
      : [];
    const providerAttempts = normalizeProviderAttempts(subtask);
    const priority = stateManager.getEffectiveAgentPriority?.(projectId) ?? null;
    const rankedIds = new Set(priority?.ranks || []);
    const rosterSpec = effectiveProjectRoster(stateManager, projectId);
    const fallbackRole = subtask?.suggestedRole || 'developer';

    // Only the circuit-broken provider is excluded from the fallback pool.
    // Prior capability failures are passed as structured providerAttempts so
    // routeSubtask soft-deprioritizes them without hard-banning the sole
    // remaining eligible roster provider.
    const pool = Object.entries(agents || {})
      .filter(([id, agent]) =>
        agent
        && (agent.provider || id) !== blockedProvider
        && (!rosterSpec || rosterAllowsAgent(rosterSpec, id, agent, fallbackRole))
        && (!isLocalInference(agent) || rankedIds.has(id))
        && (!subtaskRequiresShell(subtask) || !isReadOnlyAgent(agent))
        && isAgentEligibleNow(agents, id, { isAgentCoolingDown, circuitBreaker, busyAgents })
      )
      .map(([id]) => id);
    if (pool.length === 0) return null;

    const eligible = filterByPermission
      ? filterByPermission(pool, 'task:execute', agents)
      : pool;
    if (eligible.length === 0) return null;

    const roleMatchedAgents = eligible.filter(id =>
      _canAgentHandleRoleForProject(id, subtask.suggestedRole || null, projectId)
    );
    const candidatePool = roleMatchedAgents.length > 0 ? roleMatchedAgents : eligible;
    const fallbackAgentId = routeSubtask(
      subtask.text,
      candidatePool,
      agents,
      {
        complexity: subtask.complexity || 'medium',
        suggestedRole: subtask.suggestedRole || null,
        failedProviders: Array.from(new Set([blockedProvider, ...failedProviders].filter(Boolean))),
        providerAttempts,
        requiredTier: subtask.meta?.requiredTier || null,
        humanHold: subtask.meta?.humanHold === true,
        preferredAgentId: subtask.meta?.preferredAgentId || null,
        escalationPolicy: loadEscalationPolicy(stateManager, projectId),
      },
      filterByPermission,
      config.tasks,
      scoreboard,
      [],
      null,
      isAgentCoolingDown,
      circuitBreaker,
      busyAgents,
      priority,
    );
    if (!fallbackAgentId) return null;
    return {
      agentId: fallbackAgentId,
      provider: agents[fallbackAgentId]?.provider ?? fallbackAgentId,
      chain: priority?.ranks ?? [], // informational: the rank order consulted
      roleMatched: roleMatchedAgents.includes(fallbackAgentId),
    };
  }

  function resolveFallbackExecution(agentId, subtask, projectId = null) {
    if (!subtask?.assignee || subtask.assignee === agentId || !circuitBreaker) return null;
    const blockedProvider = agents[subtask.assignee]?.provider || subtask.assignee;
    if (!blockedProvider || circuitBreaker.canRequestProvider(breakerProviderForAgent(agents[subtask.assignee], blockedProvider))) return null;
    const fallback = selectCircuitBreakerFallback(subtask, blockedProvider, projectId);
    if (!fallback || fallback.agentId !== agentId) return null;
    return { ...fallback, blockedProvider };
  }

  // Local-slot share. Slots are in-flight planning or executing cookies held
  // by local-inference agents; the pool is active non-governor local-inference
  // agents. Allocation 0 and sealed projects are not demand (D03). This does
  // not replace cost-tier pickup, rank-at-pickup, or the weighted-random draw
  // among projects still under the cap (D07, D08). planTask's send path is
  // not involved.
  function localInferenceSlotAccounting() {
    const slotsByProject = new Map();
    let totalSlots = 0;
    const roster = agents && typeof agents === 'object' ? Object.values(agents) : [];
    for (const agent of roster) {
      if (!agent || agent.role === 'governor') continue;
      if (agent._status && agent._status !== 'active') continue;
      if (!isLocalInference(agent)) continue;
      totalSlots += 1;
    }
    if (typeof agentCookies?.entries === 'function') {
      for (const [agentId, cookie] of agentCookies.entries()) {
        const holder = agents?.[agentId];
        if (!holder || !isLocalInference(holder)) continue;
        if (cookie?.type !== 'planning' && cookie?.type !== 'executing') continue;
        if (!cookie.projectId) continue;
        slotsByProject.set(cookie.projectId, (slotsByProject.get(cookie.projectId) || 0) + 1);
      }
    }
    return { totalSlots, slotsByProject };
  }

  function campaignBlocksSlotDemand(projectId, task, terminalBlocks, cache) {
    if (!task?.campaignId) return false;
    const readCampaign = typeof campaignManager?.getCampaignReadOnly === 'function'
      ? (pid, cid) => campaignManager.getCampaignReadOnly(pid, cid)
      : (typeof campaignManager?.getCampaign === 'function'
        ? (pid, cid) => campaignManager.getCampaign(pid, cid)
        : null);
    if (!readCampaign) return false;
    if (!cache.has(task.campaignId)) {
      cache.set(task.campaignId, readCampaign(projectId, task.campaignId) ?? null);
    }
    const camp = cache.get(task.campaignId);
    // Deleted campaigns are not runnable demand and must not reserve a slot.
    if (!camp) return true;
    if (camp.status === 'paused' || camp.status === 'awaiting_approval') return true;
    if (terminalBlocks && (camp.status === 'retired' || camp.status === 'failed' || camp.status === 'completed')) return true;
    if (task.milestoneId) {
      const ms = camp.milestones?.find(milestone => milestone.id === task.milestoneId);
      if (ms?.requireApproval === true && ms.status !== 'active') return true;
    }
    return false;
  }

  function agentCircuitAllows(agentId, agent) {
    if (!circuitBreaker) return true;
    const provider = breakerProviderForAgent(agent);
    if (provider && typeof circuitBreaker.canRequestProvider === 'function') {
      if (!circuitBreaker.canRequestProvider(provider)) return false;
      const bucketKey = breakerKeyForAgent(agent);
      if (bucketKey && bucketKey !== String(provider).toLowerCase() && !circuitBreaker.canRequestProvider(bucketKey)) return false;
      return true;
    }
    if (typeof circuitBreaker.canRequest === 'function' && !circuitBreaker.canRequest(agentId)) return false;
    return true;
  }

  function slotDemandAgentEligible(agentId, agent) {
    if (!agent || agent.role === 'governor') return false;
    if (agent._status && agent._status !== 'active') return false;
    if (typeof isAgentPaused === 'function' && isAgentPaused(agentId)) return false;
    if (typeof isAgentCoolingDown === 'function' && isAgentCoolingDown(agentId)) return false;
    if (!agentCircuitAllows(agentId, agent)) return false;
    return true;
  }

  /**
   * Collect other eligible roster providers (with their capability-failure
   * scores) for a subtask so providerYieldDecision can yield within the 15s
   * window only when a strictly better alternate can actually claim right now.
   */
  function collectAlternateEligibleProviders({
    projectId,
    subtask,
    agentId,
    agentProvider,
    rosterSpec = null,
    escalationPolicy = null,
    shellReviewerScans = null,
    includeBusy = true,
    requireExecutePermission = true,
    nowMs = Date.now(),
  }) {
    const alternateEligible = [];
    const projRosterSpec = rosterSpec ?? effectiveProjectRoster(stateManager, projectId);
    const COMPLEXITY_ORDER = { low: 1, medium: 2, high: 3 };
    const complexityGate = config.tasks?.complexityGate || null;
    const neededRole = subtask?.suggestedRole || null;
    const rosterRole = neededRole || 'developer';
    const reqTier = typeof subtask?.meta?.requiredTier === 'string' && SUBTASK_TIERS.has(subtask.meta.requiredTier)
      ? subtask.meta.requiredTier
      : null;
    const policy = reqTier ? (escalationPolicy ?? escalationPolicyForProject(projectId)) : escalationPolicy;
    for (const [otherId, otherAgent] of Object.entries(agents || {})) {
      if (!otherAgent || otherId === agentId) continue;
      const otherProvider = otherAgent.provider || otherId;
      if (otherProvider === agentProvider) continue;
      if (!isAgentEligibleNow(agents, otherId, {
        isAgentCoolingDown,
        circuitBreaker,
        busyAgents: includeBusy ? busyAgents : undefined,
      })) continue;
      if (circuitBreaker && typeof circuitBreaker.canRequestProvider === 'function' && !circuitBreaker.canRequestProvider(breakerProviderForAgent(otherAgent, otherProvider))) continue;
      if (requireExecutePermission && typeof hasPermission === 'function' && !hasPermission(otherId, 'task:execute')) continue;
      const otherOnRoster = rosterAllowsAgent(projRosterSpec, otherId, otherAgent, rosterRole);
      const otherReviewerFallback = !otherOnRoster
        && isShellReviewerSubtask(subtask)
        && Boolean(shellReviewerScans?.get(subtask.id)?.fallback?.includes(otherId));
      if (!otherOnRoster && !otherReviewerFallback) continue;
      if (subtaskRequiresShell(subtask) && isReadOnlyAgent(otherAgent)) continue;
      if (complexityGate && subtask?.complexity) {
        const maxComp = complexityGate[otherProvider] ?? null;
        if (maxComp && (COMPLEXITY_ORDER[subtask.complexity] || 2) > (COMPLEXITY_ORDER[maxComp] || 2)) continue;
      }
      if (reqTier && !meetsTierFloor(otherAgent, reqTier, policy)) continue;
      if (!otherReviewerFallback && !_canAgentHandleRoleForProject(otherId, neededRole, projectId)) {
        continue;
      }
      if (includeBusy) {
        if (projectId && stateManager?.isProjectAdmittedForAutonomousWork?.(projectId, nowMs, quotaKeyForAgent(otherAgent)) === false) continue;
        let otherPaceAllowed = true;
        try {
          otherPaceAllowed = isPaceAllowed(otherProvider, otherAgent.model || null, { agent: otherAgent }).allowed !== false;
        } catch {
          otherPaceAllowed = true;
        }
        if (!otherPaceAllowed) continue;
        if (poolArbiter && typeof poolArbiter.canReserve === 'function') {
          if (!poolArbiter.canReserve(resolveAgentPoolKey(otherAgent), 1)) continue;
        }
      }
      alternateEligible.push({
        provider: otherProvider,
        score: providerAttemptScore(subtask, otherProvider),
      });
    }
    return alternateEligible;
  }

  const SAME_PROVIDER_PEER_YIELD_MS = 15000;

  /**
   * Decide whether the agent that last failed this subtask (`lastFailedAgentId`)
   * should briefly yield to an alternate idle, eligible peer on the same
   * provider once `nextRetryAt` has elapsed. Bounded by a short yield window
   * anchored at `nextRetryAt` (falling back to last failure / last retry time)
   * so a stalled peer can never deadlock pickup.
   */
  function findSameProviderPeerRotationTarget({
    projectId,
    task = null,
    subtask,
    agentId,
    agentProvider,
    rosterSpec = null,
    escalationPolicy = null,
    shellReviewerScans = null,
    nowMs = Date.now(),
    yieldMs = config.tasks?.sameProviderPeerYieldMs ?? SAME_PROVIDER_PEER_YIELD_MS,
  }) {
    if (!subtask || !agentId || subtask.lastFailedAgentId !== agentId) return null;
    // Respect explicit assignment (D25): never rotate away from a pinned assignee.
    if (subtask.assignee) return null;

    const windowMs = Number.isFinite(Number(yieldMs)) && Number(yieldMs) >= 0
      ? Number(yieldMs)
      : SAME_PROVIDER_PEER_YIELD_MS;

    const nextRetryRaw = subtask.nextRetryAt;
    const nextRetryMs = nextRetryRaw ? Date.parse(nextRetryRaw) : NaN;
    let anchorMs = NaN;
    if (Number.isFinite(nextRetryMs)) {
      if (nowMs < nextRetryMs) return null;
      anchorMs = nextRetryMs;
    } else {
      const attempts = subtask.meta?.providerAttempts;
      const lastFailRaw = attempts?.[agentProvider]?.lastFailureAt || subtask.lastRetryAt || null;
      anchorMs = lastFailRaw ? Date.parse(lastFailRaw) : NaN;
    }
    if (!Number.isFinite(anchorMs) || nowMs < anchorMs || (nowMs - anchorMs) >= windowMs) {
      return null;
    }

    const projRosterSpec = rosterSpec ?? (projectId ? effectiveProjectRoster(stateManager, projectId) : null);
    const rankPriority = projectId ? (stateManager?.getEffectiveAgentPriority?.(projectId) ?? null) : null;
    const rankMap = rankIndexOf(rankPriority);
    const strictRank = Boolean(rankPriority?.strict && rankMap);
    const peers = [];
    for (const [otherId, otherAgent] of Object.entries(agents || {})) {
      if (!otherAgent || otherId === agentId || otherAgent.role === 'governor') continue;
      if ((otherAgent.provider || otherId) !== agentProvider) continue;
      if (strictRank && !rankMap.has(otherId)) continue;
      if (canAgentClaimSubtaskNow(otherId, {
        projectId,
        task,
        subtask,
        rosterSpec: projRosterSpec,
        escalationPolicy,
        shellReviewerScans,
        nowMs,
        checkPeerRotation: false,
      })) {
        peers.push(otherId);
      }
    }
    if (peers.length === 0) return null;
    if (peers.length > 1 && rankMap) {
      peers.sort((a, b) => {
        const ra = rankMap.has(a) ? rankMap.get(a) : Number.POSITIVE_INFINITY;
        const rb = rankMap.has(b) ? rankMap.get(b) : Number.POSITIVE_INFINITY;
        return ra - rb;
      });
    }
    return { peerId: peers[0], anchorMs, windowMs };
  }

  /**
   * Decide whether `agentId` can actually claim `subtask` right now.
   * Shared by rankPickupDecision contender filtering so pace-blocked,
   * quota-held, pool/provider-capped, complexity-gated, read-only-for-shell,
   * and soft-yielded higher-rank agents never hold the rank gate and stall
   * eligible lower-rank peers.
   */
  function canAgentClaimSubtaskNow(agentId, {
    projectId = null,
    task = null,
    subtask = null,
    rosterSpec = null,
    escalationPolicy = null,
    shellReviewerScans = null,
    nowMs = Date.now(),
    checkPeerRotation = true,
  } = {}) {
    const agent = agents?.[agentId];
    if (!agent || agent.role === 'governor') return false;
    if (!isAgentEligibleNow(agents, agentId, { isAgentCoolingDown, circuitBreaker, busyAgents })) return false;
    if (!agentCircuitAllows(agentId, agent)) return false;
    if (typeof hasPermission === 'function' && !hasPermission(agentId, 'task:execute')) return false;

    if (subtask) {
      if (subtask.meta?.humanHold === true || subtask.meta?.requiredTier === 'human') return false;
      if (subtask.cooldownUntil && new Date(subtask.cooldownUntil).getTime() > nowMs) return false;
    }

    const projRosterSpec = rosterSpec ?? (projectId ? effectiveProjectRoster(stateManager, projectId) : null);
    const neededRole = subtask?.suggestedRole || null;
    const rosterRole = neededRole || 'developer';
    const onRoleRoster = rosterAllowsAgent(projRosterSpec, agentId, agent, rosterRole);
    const reviewerFallback = !onRoleRoster
      && Boolean(subtask)
      && isShellReviewerSubtask(subtask)
      && Boolean(shellReviewerScans?.get(subtask.id)?.fallback?.includes(agentId));
    if (!onRoleRoster && !reviewerFallback) return false;
    if (!reviewerFallback && !_canAgentHandleRoleForProject(agentId, neededRole, projectId)) return false;

    if (subtask && subtaskRequiresShell(subtask) && isReadOnlyAgent(agent)) return false;

    const agentProvider = agent.provider || agentId;
    const COMPLEXITY_ORDER = { low: 1, medium: 2, high: 3 };
    const complexityGate = config.tasks?.complexityGate || null;
    if (complexityGate && subtask?.complexity) {
      const maxComp = complexityGate[agentProvider] ?? null;
      if (maxComp && (COMPLEXITY_ORDER[subtask.complexity] || 2) > (COMPLEXITY_ORDER[maxComp] || 2)) return false;
    }

    const reqTier = typeof subtask?.meta?.requiredTier === 'string' && SUBTASK_TIERS.has(subtask.meta.requiredTier)
      ? subtask.meta.requiredTier
      : null;
    if (reqTier) {
      const policy = escalationPolicy ?? (projectId ? loadEscalationPolicy(stateManager, projectId) : null);
      if (!meetsTierFloor(agent, reqTier, policy)) return false;
    }

    if (subtask && isAgentExcludedAsContributor(agentId, {
      projectId,
      task,
      subtask,
      agents,
      stateManager,
      rosterSpec: projRosterSpec,
      escalationPolicy,
      hasPermission,
      complexityGate,
      includeShellReviewerFallback: isShellReviewerSubtask(subtask),
      isAgentCoolingDown,
      circuitBreaker,
    })) return false;

    if (projectId && stateManager?.isProjectAdmittedForAutonomousWork?.(projectId, nowMs, quotaKeyForAgent(agent)) === false) {
      return false;
    }

    let paceAllowed = true;
    try {
      paceAllowed = isPaceAllowed(agentProvider, agent.model || null, { agent }).allowed !== false;
    } catch {
      paceAllowed = true;
    }
    if (!paceAllowed) return false;

    if (isConcurrencyCapBlocked(agent, agentProvider)) return false;
    if (poolArbiter && typeof poolArbiter.canReserve === 'function') {
      if (!poolArbiter.canReserve(resolveAgentPoolKey(agent), 1)) return false;
    }

    if (subtask) {
      const myProviderScore = providerAttemptScore(subtask, agentProvider);
      const alternateEligible = myProviderScore > 0
        ? collectAlternateEligibleProviders({
            projectId,
            subtask,
            agentId,
            agentProvider,
            rosterSpec: projRosterSpec,
            escalationPolicy,
            shellReviewerScans,
            nowMs,
          })
        : [];
      const yieldDecision = providerYieldDecision({
        subtask,
        provider: agentProvider,
        alternateEligible,
        now: nowMs,
      });
      if (yieldDecision.yield) return false;
      if (checkPeerRotation && findSameProviderPeerRotationTarget({
        projectId,
        task,
        subtask,
        agentId,
        agentProvider,
        rosterSpec: projRosterSpec,
        escalationPolicy,
        shellReviewerScans,
        nowMs,
      })) {
        return false;
      }
    }

    return true;
  }

  // Non-reentrant preferred-agent wake hook point. Always dispatches
  // asynchronously so yielding inside seekAndExecute cannot trigger
  // synchronous re-entrant recursion.
  function notifyPreferredAgentWake(preferredAgentId, {
    projectId = null,
    taskId = null,
    subtaskId = null,
    reason = null,
  } = {}) {
    if (!preferredAgentId) return false;
    const hook = deps.onPreferredWake;
    if (typeof hook === 'function') {
      const timer = setTimeout(() => {
        try {
          hook({ agentIds: [preferredAgentId], projectId, taskId, subtaskId, reason });
        } catch (err) {
          log.warn('Preferred-agent wake hook failed', {
            preferredAgentId, projectId, taskId, subtaskId, error: err.message,
          });
        }
      }, 0);
      if (typeof timer?.unref === 'function') timer.unref();
      return true;
    }
    const res = wakeIdleAgents({ agentIds: [preferredAgentId], projectId });
    return Boolean(res?.scheduled);
  }

  /**
   * Determine whether an exhausted subtask still has an eligible alternate
   * provider or a strictly higher-tier eligible agent on the project roster
   * that can handle its next complexity tier. Busy agents still count because
   * they free up; paused, cooling-down, circuit-open, off-roster, and
   * complexity-gated agents do not.
   */
  function findEscalationTargets(projectId, subtask, agentId, agentProvider) {
    const ESCALATION = ['low', 'medium', 'high'];
    const priorComplexity = subtask?.complexity || 'medium';
    const currentIdx = ESCALATION.indexOf(priorComplexity);
    const nextComplexity = currentIdx < ESCALATION.length - 1 ? ESCALATION[currentIdx + 1] : priorComplexity;
    const candidateSubtask = nextComplexity !== priorComplexity
      ? { ...subtask, complexity: nextComplexity }
      : subtask;
    const alternateEligible = collectAlternateEligibleProviders({
      projectId,
      subtask: candidateSubtask,
      agentId,
      agentProvider,
      includeBusy: false,
      requireExecutePermission: true,
    });
    const policy = escalationPolicyForProject(projectId);
    const TIER_RANK = { L1: 1, L2: 2, L3: 3 };
    const currentTier = TIER_RANK[tierForAgent(agents?.[agentId], policy)] || 1;
    const projRosterSpec = effectiveProjectRoster(stateManager, projectId);
    const neededRole = subtask?.suggestedRole || null;
    const rosterRole = neededRole || 'developer';
    const complexityGate = config.tasks?.complexityGate || null;
    const COMPLEXITY_ORDER = { low: 1, medium: 2, high: 3 };
    const higherTierEligible = [];
    for (const [otherId, otherAgent] of Object.entries(agents || {})) {
      if (!otherAgent || otherId === agentId) continue;
      const otherTier = tierForAgent(otherAgent, policy);
      const otherTierRank = TIER_RANK[otherTier] || 1;
      if (otherTierRank <= currentTier) continue;
      const otherProvider = otherAgent.provider || otherId;
      if (!isAgentEligibleNow(agents, otherId, { isAgentCoolingDown, circuitBreaker, busyAgents: undefined })) continue;
      if (circuitBreaker && typeof circuitBreaker.canRequestProvider === 'function' && !circuitBreaker.canRequestProvider(breakerProviderForAgent(otherAgent, otherProvider))) continue;
      if (typeof hasPermission === 'function' && !hasPermission(otherId, 'task:execute')) continue;
      if (!rosterAllowsAgent(projRosterSpec, otherId, otherAgent, rosterRole)) continue;
      if (subtaskRequiresShell(subtask) && isReadOnlyAgent(otherAgent)) continue;
      if (complexityGate && candidateSubtask?.complexity) {
        const maxComp = complexityGate[otherProvider] ?? null;
        if (maxComp && (COMPLEXITY_ORDER[candidateSubtask.complexity] || 2) > (COMPLEXITY_ORDER[maxComp] || 2)) continue;
      }
      if (!_canAgentHandleRoleForProject(otherId, neededRole, projectId)) continue;
      higherTierEligible.push({ agentId: otherId, provider: otherProvider, tier: otherTier });
    }
    return {
      alternateEligible,
      higherTierEligible,
      hasTarget: alternateEligible.length > 0 || higherTierEligible.length > 0,
      nextComplexity,
      priorComplexity,
    };
  }

  /**
   * A queued subtask is real slot demand only when a local-inference agent on
   * the project roster can actually claim it right now: role/shell/tier match,
   * allowed by providerYieldDecision (respecting nextRetryAt and 15s yield to
   * a strictly better eligible alternate), not cooling down or circuit-open,
   * and not held by dependencies or intra-task ordering. A wedged peer must
   * never reserve a phantom local slot and starve active siblings.
   */
  function subtaskClaimableByLocalAgent(projectId, task, subtask, rosterSpec) {
    if (!subtask || subtask.status !== 'queued') return false;
    if (subtask.meta?.humanHold === true || subtask.meta?.requiredTier === 'human') return false;
    const nowMs = Date.now();
    if (subtask.cooldownUntil && new Date(subtask.cooldownUntil).getTime() > nowMs) return false;
    if (subtask.nextRetryAt && new Date(subtask.nextRetryAt).getTime() > nowMs) return false;
    if (isSubtaskBlockedByIntraTaskWork(task, subtask)) return false;
    if (!subtaskDependsOnDone(task, subtask)) return false;
    const neededRole = subtask.suggestedRole || null;
    const rosterRole = neededRole || 'developer';
    const requiresShell = subtaskRequiresShell(subtask);
    const requiredTier = typeof subtask.meta?.requiredTier === 'string' && SUBTASK_TIERS.has(subtask.meta.requiredTier)
      ? subtask.meta.requiredTier
      : null;
    let escalationPolicy = null;
    for (const [agentId, agent] of Object.entries(agents || {})) {
      if (!agent || !isLocalInference(agent)) continue;
      if (!slotDemandAgentEligible(agentId, agent)) continue;
      if (!rosterAllowsAgentAnyRole(rosterSpec, agentId, agent)) continue;
      if (!rosterAllowsAgent(rosterSpec, agentId, agent, rosterRole)) continue;
      if (requiresShell && isReadOnlyAgent(agent)) continue;
      if (!_canAgentHandleRoleForProject(agentId, neededRole, projectId)) continue;
      if (requiredTier) {
        if (!escalationPolicy) escalationPolicy = escalationPolicyForProject(projectId);
        if (!meetsTierFloor(agent, requiredTier, escalationPolicy)) continue;
      }
      const provider = agent.provider || agentId;
      const myScore = providerAttemptScore(subtask, provider);
      const alternateEligible = myScore > 0
        ? collectAlternateEligibleProviders({
            projectId,
            subtask,
            agentId,
            agentProvider: provider,
            rosterSpec,
            escalationPolicy,
          })
        : [];
      const yieldDecision = providerYieldDecision({
        subtask,
        provider,
        alternateEligible,
        now: nowMs,
      });
      if (yieldDecision.yield) continue;
      return true;
    }
    return false;
  }

  function projectHasEligibleLocalAgent(projectId, rosterSpec = effectiveProjectRoster(stateManager, projectId)) {
    for (const [agentId, agent] of Object.entries(agents || {})) {
      if (!agent || !isLocalInference(agent)) continue;
      if (!slotDemandAgentEligible(agentId, agent)) continue;
      if (!rosterAllowsAgentAnyRole(rosterSpec, agentId, agent)) continue;
      return true;
    }
    return false;
  }

  /**
   * Count currently idle, eligible planners for `projectId`.
   * Excludes governors and honors roster membership, `task:plan` permission,
   * active/unpaused/not-cooling/CB-closed/not-busy state, project admission,
   * provider pace gate, and shared pool slot availability (`poolArbiter.canReserve`).
   */
  function countIdleEligiblePlanners(projectId) {
    if (!projectId || !agents) return 0;
    const nowMs = Date.now();
    const rosterSpec = effectiveProjectRoster(stateManager, projectId);
    let count = 0;
    for (const [agentId, agent] of Object.entries(agents)) {
      if (!agent || agent.role === 'governor') continue;
      if (!rosterAllowsAgentAnyRole(rosterSpec, agentId, agent)) continue;
      if (typeof hasPermission === 'function' && !hasPermission(agentId, 'task:plan')) continue;
      if (!isAgentEligibleNow(agents, agentId, { isAgentCoolingDown, circuitBreaker, busyAgents })) continue;
      if (!agentCircuitAllows(agentId, agent)) continue;
      if (stateManager?.isProjectAdmittedForAutonomousWork?.(projectId, nowMs, quotaKeyForAgent(agent)) === false) continue;
      const provider = agent.provider || agentId;
      const model = agent.model || null;
      let paceAllowed = true;
      try {
        paceAllowed = isPaceAllowed(provider, model, {
          agent,
          inFlight: plannerProviderInFlight.get(provider) ?? 0,
          concurrencyCap: plannerProviderConcurrencyCap(agent),
        }).allowed !== false;
      } catch {
        paceAllowed = true;
      }
      if (!paceAllowed) continue;
      if (poolArbiter && typeof poolArbiter.canReserve === 'function') {
        if (!poolArbiter.canReserve(resolveAgentPoolKey(agent), 1)) continue;
      }
      count += 1;
    }
    return count;
  }

  /**
   * True when a non-local (cloud) planner/executor is eligible on this project
   * right now. Local-slot fairness only gates local-inference slot consumption:
   * a cloud-capable project must never be deferred on local-slot share.
   */
  function projectHasEligibleNonLocalPlanner(projectId) {
    if (!projectId || !agents) return false;
    if (stateManager?.isProjectAdmittedForAutonomousWork?.(projectId) === false) return false;
    const rosterSpec = effectiveProjectRoster(stateManager, projectId);
    for (const [agentId, agent] of Object.entries(agents)) {
      if (!agent || agent.role === 'governor') continue;
      if (isLocalInference(agent)) continue;
      if (agent._status && agent._status !== 'active') continue;
      if (typeof isAgentPaused === 'function' && isAgentPaused(agentId)) continue;
      if (typeof isAgentCoolingDown === 'function' && isAgentCoolingDown(agentId)) continue;
      if (!agentCircuitAllows(agentId, agent)) continue;
      if (busyAgents && typeof busyAgents.has === 'function' && busyAgents.has(agentId)) continue;
      if (!rosterAllowsAgentAnyRole(rosterSpec, agentId, agent)) continue;
      if (typeof hasPermission === 'function' && !hasPermission(agentId, 'task:plan')) continue;
      let paceAllowed = true;
      try {
        paceAllowed = isPaceAllowed(agent.provider || agentId, agent.model || null, { agent }).allowed !== false;
      } catch {
        paceAllowed = true;
      }
      if (!paceAllowed) continue;
      return true;
    }
    return false;
  }

  function projectHasSlotDemand(proj) {
    if (!proj || proj.sealed === true || (proj.allocation ?? 100) <= 0) return false;
    const tasks = typeof taskManager?.listTasksReadOnly === 'function'
      ? taskManager.listTasksReadOnly(proj.id)
      : (typeof taskManager?.listTasks === 'function' ? taskManager.listTasks(proj.id) : []);
    const cache = new Map();
    const rosterSpec = effectiveProjectRoster(stateManager, proj.id);
    const getTask = typeof taskManager?.getTaskReadOnly === 'function'
      ? (depId) => taskManager.getTaskReadOnly(proj.id, depId)
      : (typeof taskManager?.getTask === 'function'
          ? (depId) => taskManager.getTask(proj.id, depId)
          : null);
    for (const task of tasks) {
      if (!task) continue;
      if (task.status === 'queued' && !campaignBlocksSlotDemand(proj.id, task, true, cache)) {
        if (!taskDependenciesSatisfied(task, getTask)) continue;
        const subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
        if (subtasks.length === 0) {
          // Not planned yet: a local slot is real demand only when an eligible
          // local agent on the roster can still take the work.
          if (projectHasEligibleLocalAgent(proj.id, rosterSpec)) return true;
        } else if (subtasks.some(sub => subtaskClaimableByLocalAgent(proj.id, task, sub, rosterSpec))) {
          return true;
        }
        continue;
      }
      if (task.status === 'executing'
          && !campaignBlocksSlotDemand(proj.id, task, false, cache)
          && taskDependenciesSatisfied(task, getTask)
          && (task.subtasks || []).some(sub => subtaskClaimableByLocalAgent(proj.id, task, sub, rosterSpec))) {
        return true;
      }
    }
    return false;
  }

  // Match seekAndExecute's campaign hold, not the slot-demand helper: a missing
  // campaign is not runnable, and terminal campaigns block new queued demand
  // but not already-executing children.
  function campaignBlocksPickup(projectId, task, terminalBlocks) {
    if (!task?.campaignId) return false;
    const camp = typeof campaignManager?.getCampaignReadOnly === 'function'
      ? campaignManager.getCampaignReadOnly(projectId, task.campaignId)
      : (typeof campaignManager?.getCampaign === 'function'
        ? campaignManager.getCampaign(projectId, task.campaignId)
        : undefined);
    if (!camp || camp.status === 'paused' || camp.status === 'awaiting_approval') return true;
    if (terminalBlocks && (camp.status === 'retired' || camp.status === 'failed' || camp.status === 'completed')) return true;
    if (task.milestoneId) {
      const ms = camp.milestones?.find(milestone => milestone.id === task.milestoneId);
      if (ms?.requireApproval === true && ms.status !== 'active') return true;
    }
    return false;
  }

  function noteQueuedWait(record, now, state) {
    state.hasQueuedWork = true;
    const parsed = Date.parse(record?.updatedAt || record?.createdAt || '');
    const at = Number.isFinite(parsed) ? parsed : now;
    if (at < state.oldestAt) state.oldestAt = at;
  }

  /**
   * Open work this pickup could take, plus how long the oldest unassigned
   * queued item has waited. Assigned subtasks are not pickup demand.
   * Paused, gate-held, missing, and (for not-yet-started tasks) terminal
   * campaigns are not demand — a pause is not starvation (D03).
   */
  function projectPickupDemand(proj, now = Date.now()) {
    if (!proj || proj.sealed === true || (proj.allocation ?? 100) <= 0) {
      return { hasQueuedWork: false, stagnantMs: 0 };
    }
    const tasks = typeof taskManager?.listTasksReadOnly === 'function'
      ? taskManager.listTasksReadOnly(proj.id)
      : (typeof taskManager?.listTasks === 'function' ? taskManager.listTasks(proj.id) : []);
    const state = { hasQueuedWork: false, oldestAt: now };
    for (const task of tasks) {
      if (!task) continue;
      const queuedTask = task.status === 'queued' && !campaignBlocksPickup(proj.id, task, true);
      const openExecution = (task.status === 'executing' || task.status === 'reviewing')
        && !campaignBlocksPickup(proj.id, task, false);
      if (!queuedTask && !openExecution) continue;
      const openSubs = (task.subtasks || []).filter(sub => sub && sub.status === 'queued' && !sub.assignee);
      if (openSubs.length > 0) {
        for (const sub of openSubs) noteQueuedWait(sub, now, state);
      } else if (queuedTask) {
        noteQueuedWait(task, now, state);
      }
    }
    if (!state.hasQueuedWork) return { hasQueuedWork: false, stagnantMs: 0 };
    return { hasQueuedWork: true, stagnantMs: Math.max(0, now - state.oldestAt) };
  }

  function projectAllowsLocalInference(projectId) {
    const roster = agents && typeof agents === 'object' ? Object.entries(agents) : [];
    const projRoster = effectiveProjectRoster(stateManager, projectId);
    for (const [id, agent] of roster) {
      if (!agent || agent.role === 'governor') continue;
      if (agent._status && agent._status !== 'active') continue;
      if (isAgentPaused?.(id)) continue;
      if (!isLocalInference(agent)) continue;
      if (rosterAllowsAgentAnyRole(projRoster, id, agent)) return true;
    }
    return false;
  }

  function buildSlotDemandRoster() {
    const listed = typeof stateManager?.listProjects === 'function' ? stateManager.listProjects() : [];
    return listed
      .filter(proj => projectAllowsLocalInference(proj.id))
      .map(proj => ({
        id: proj.id,
        allocation: proj.allocation ?? 100,
        hasQueuedWork: projectHasSlotDemand(proj),
        sealed: proj.sealed === true,
      }));
  }

  function projectWithinLocalSlotShare(projectId, demandRoster) {
    const { totalSlots, slotsByProject } = localInferenceSlotAccounting();
    if (totalSlots < 1) return true;
    // Work-conserving: a cloud planner/executor eligible on this project never
    // consumes a local slot, so local-slot share must not defer its planning.
    if (projectHasEligibleNonLocalPlanner(projectId)) return true;
    // Work-conserving: while any local GPU slot sits idle (busy < pool), do
    // not leave the pool idle waiting for a peer's floor. Fairness applies
    // only once every local slot is actually held.
    let busyLocalSlots = 0;
    for (const held of slotsByProject.values()) busyLocalSlots += held;
    if (busyLocalSlots < totalSlots) return true;
    const base = typeof demandRoster === 'function' ? demandRoster() : demandRoster;
    const fairnessProjects = (base || []).map(proj => ({
      ...proj,
      slotsHeld: slotsByProject.get(proj.id) || 0,
    }));
    return projectMayTakeSlot({
      projectId,
      slotsHeld: slotsByProject.get(projectId) || 0,
      totalSlots,
      projects: fairnessProjects,
    });
  }

  /**
   * Agent self-pickup: the agent scans all executing tasks across all projects, finds the
   * first subtask it is eligible to handle, atomically claims it, and executes it.
   *
   * This replaces the dispatcher model (orchestrator picks agent and pushes work).
   * In the pull model agents drive themselves — no burst, no thundering herd.
   *
   * Priority order within each project:
   *   1. Tasks with failed/retried queued subtasks first ("finish before starting new")
   *   2. Oldest startedAt first (pressure focus — longer-running tasks take priority)
   *
   * Ollama is hard-capped at 1 concurrent process (single GPU slot).
   * All other providers are uncapped — the agent's own busy state is the throttle.
   */
  const paceWakeAt = new Map();
  // Last project the allocation draw returned. Shared across agents so a
  // dominant project cannot be selected on consecutive polls while a peer
  // with queued work is past the stagnation threshold.
  let lastProjectPickupId = null;
  async function seekAndExecute(agentId) {
    paceWakeAt.delete(agentId);
    if (isDraining()) {
      log.debug('seekAndExecute: drain mode active, skipping subtask pickup', { agentId });
      return false;
    }
    const agent = agents[agentId];
    if (!agent) {
      log.debug('seekAndExecute: agent not found', { agentId });
      return false;
    }

    // Don't seek if already busy or ineligible (cooling, circuit open, inactive)
    if (busyAgents.has(agentId)) {
      log.debug('seekAndExecute: agent already busy', { agentId });
      return false;
    }
    const isEligible = isAgentEligibleNow(agents, agentId, { isAgentCoolingDown, circuitBreaker, busyAgents });
    if (!isEligible) {
      log.debug('seekAndExecute: agent not eligible', { agentId, isAgentCoolingDown: isAgentCoolingDown(agentId), canRequest: circuitBreaker ? circuitBreaker.canRequest(agentId) : null });
      return false;
    }

    // Pickup slot check: limit concurrent work-seeking to prevent thundering herd
    // Governors excluded (special handling), cost-tier priority (cheapest first)
    log.debug('About to call tryAcquirePickupSlot', { agentId, busyAgents: !!busyAgents, hasTryAcquire: typeof busyAgents.tryAcquirePickupSlot === 'function' });
    const slotAcquired = busyAgents.tryAcquirePickupSlot(agentId);
    if (!slotAcquired) {
      log.debug('seekAndExecute: no pickup slot available', {
        agentId,
        slotsInUse: busyAgents.getPickupSlotStats().total - busyAgents.getPickupSlotStats().available,
        maxSlots: 3,
      });
      return false;
    }

    // debug, not info: this fires for every eligible agent on every poll tick
    // and was drowning the journal under multi-project load (#15).
    log.debug('seekAndExecute: agent eligible, seeking work', { agentId, provider: agent.provider || agentId, role: agent.role });

    const agentProvider = agent.provider || agentId;
    const agentBreakerProvider = breakerProviderForAgent(agent, agentProvider);

    // Helper to release slot on early exit
    const earlyExit = () => {
      if (agentCookies.hasPickupSlot(agentId)) {
        agentCookies.releasePickupSlot(agentId);
      }
      return false;
    };

    // Every path after slot acquisition must either release the pickup slot or
    // convert it into a regular execution cookie. Individual return sites are
    // deliberately not responsible for cleanup: recovery, circuit-breaker,
    // and exception paths have historically leaked slots and eventually
    // exhausted the global pickup pool.
    try {

    // Concurrency gate driven by capabilitiesFor/backendKeyFor/sandbox caps
    // (CORE-21 / ORCH-19): replaces raw local `?? 2` and hardcoded `claude` branch.
    if (isConcurrencyCapBlocked(agent, agentProvider)) return earlyExit();

    // Shared pool capacity/eviction pre-claim gate: exit before scanning projects
    // or writing to SQLite if this agent's pool has no available slot.
    const agentPoolKey = resolveAgentPoolKey(agent);
    if (poolArbiter && typeof poolArbiter.canReserve === 'function' && !poolArbiter.canReserve(agentPoolKey, 1)) {
      log.debug('seekAndExecute: pool capped or evicted — skipping seek', {
        agentId, agentProvider, poolKey: agentPoolKey,
      });
      return earlyExit();
    }

    // Pace gate: dispatch rate limiter per provider/model (separate from concurrency gate)
    const agentModel = agent.model || null;
    const paceCheck = isPaceAllowed(agentProvider, agentModel, { agent });
    if (!paceCheck.allowed) {
      const waitMs = paceCheck.waitMs ?? paceCheck.nextFreeSec * 1000;
      if (waitMs > 0) paceWakeAt.set(agentId, Date.now() + waitMs);
      log.debug('seekAndExecute: pace gate blocking', {
        agentId, agentProvider, agentModel,
        used: paceCheck.used, max: paceCheck.max, nextFreeSec: paceCheck.nextFreeSec,
      });
      return earlyExit();
    }

    // Allocation-weighted project order, then an anti-monopoly cap.
    // Per-project agent rosters (RosterSpec: explicit ids, model-tier classes,
    // role matrix — see src/roster.js) gate which projects this agent may
    // work. Any-role check here: a role entry can widen beyond the top-level
    // spec, and the per-subtask role check below does the precise gating.
    // While another admitted project has queued work past the stagnation
    // threshold, orderProjectsForPickup will not repeat the previous pickup.
    // When no peer is starved, the weighted draw may still prefer a dominant
    // allocation (D08).
    const allProjects = stateManager.listProjects()
      .filter(p => (p.allocation ?? 100) > 0)
      .filter(p => stateManager.isProjectAdmittedForAutonomousWork?.(p.id, Date.now(), quotaKeyForAgent(agent)) !== false)
      .filter(p => rosterAllowsAgentAnyRole(effectiveProjectRoster(stateManager, p.id), agentId, agents[agentId]));
    if (allProjects.length === 0) return earlyExit();
    const pickupNow = Date.now();
    const pickupCandidates = allProjects.map(proj => {
      const demand = projectPickupDemand(proj, pickupNow);
      return {
        ...proj,
        hasQueuedWork: demand.hasQueuedWork,
        stagnantMs: demand.stagnantMs,
        // Only a project actually claimed this process reports a recent
        // pickup; a skipped ordered primary must not look recently picked.
        newPickups: lastProjectPickupId != null && proj.id === lastProjectPickupId ? 1 : 0,
      };
    });
    const orderedPickup = orderProjectsForPickup({
      projects: pickupCandidates,
      previousPickupId: lastProjectPickupId,
      random: Math.random,
    });
    if (!orderedPickup.primary) return earlyExit();
    if (orderedPickup.monopolyBlocked) {
      log.debug('seekAndExecute: anti-monopoly redirected project pickup', {
        agentId,
        previousPickupId: lastProjectPickupId,
        primaryProjectId: orderedPickup.primary.id,
      });
    }
    const projects = orderedPickup.projects;

    // Skip an over-cap project after the allocation/roster filters so this
    // pickup is used on an under-share project with queued work. Slot share
    // still applies to the anti-monopoly order above.
    const slotAccounting = isLocalInference(agent) ? localInferenceSlotAccounting() : null;
    const slotFairnessProjects = slotAccounting && slotAccounting.totalSlots > 0
      ? buildSlotDemandRoster().map(proj => ({
          ...proj,
          slotsHeld: slotAccounting.slotsByProject.get(proj.id) || 0,
        }))
      : null;

    for (const proj of projects) {
      if (slotFairnessProjects && !projectMayTakeSlot({
        projectId: proj.id,
        slotsHeld: slotAccounting.slotsByProject.get(proj.id) || 0,
        totalSlots: slotAccounting.totalSlots,
        projects: slotFairnessProjects,
      })) {
        log.debug('seekAndExecute: project over local-slot share, leaving pickup for under-share peer', {
          agentId,
          projectId: proj.id,
          slotsHeld: slotAccounting.slotsByProject.get(proj.id) || 0,
          totalSlots: slotAccounting.totalSlots,
        });
        continue;
      }
      const escalationPolicy = loadEscalationPolicy(stateManager, proj.id);
      const allTasks = typeof taskManager?.listTasksReadOnly === 'function'
        ? taskManager.listTasksReadOnly(proj.id)
        : (typeof taskManager?.listTasks === 'function' ? taskManager.listTasks(proj.id) : []);
      // Paused campaigns must actually PAUSE: agents kept claiming subtasks
      // of paused campaigns (pause only stopped milestone promotion), which
      // made the operator's pause lever a no-op for in-flight work — and
      // starved every other project of agents.
      const readCampaign = (campaignId) => (
        typeof campaignManager?.getCampaignReadOnly === 'function'
          ? campaignManager.getCampaignReadOnly(proj.id, campaignId)
          : (typeof campaignManager?.getCampaign === 'function' ? campaignManager.getCampaign(proj.id, campaignId) : undefined)
      );
      const _pausedCache = new Map();
      const _taskCampaignPaused = (t) => {
        if (!t.campaignId) return false;
        if (!_pausedCache.has(t.campaignId)) {
          const c = readCampaign(t.campaignId);
          // Paused blocks — and so does `awaiting_approval`, the status the approval
          // auto-pause sets to halt further task processing (campaigns.js); it was never
          // enforced here. So does a MISSING campaign — deleting a campaign
          // orphaned its tasks and agents kept executing them (the orphans
          // sailed straight past the paused check).
          _pausedCache.set(t.campaignId, !c || c.status === 'paused' || c.status === 'awaiting_approval');
        }
        return _pausedCache.get(t.campaignId);
      };
      // A TERMINAL campaign must not have fresh work claimed under it. Retiring or
      // completing a campaign cascade-cancels its children, but the strategist
      // decomposes asynchronously, so a decomposition already in flight can persist
      // new queued tasks AFTER the cascade ran. Observed live 2026-08-20: a campaign
      // was retired at 20:18:29 and three queued tasks appeared under it at 20:18:38.
      //
      // Scoped to QUEUED work ONLY. The executing/reviewing filter below deliberately
      // does not consult this: subtasks already in flight are left to land their
      // output, which is exactly the rule the retirement cascade follows (executing
      // children are spared). Blocking them here would strand work mid-execution.
      const _terminalCache = new Map();
      const _taskCampaignTerminal = (t) => {
        if (!t.campaignId) return false;
        if (!_terminalCache.has(t.campaignId)) {
          const c = readCampaign(t.campaignId);
          const isTerminal = c != null
            && (c.status === 'retired' || c.status === 'failed' || c.status === 'completed');
          _terminalCache.set(t.campaignId, isTerminal);
        }
        return _terminalCache.get(t.campaignId);
      };
      // A task linked to an approval gate runs only while that gate is `active`. A before-work
      // gate's work is dispatched after its approval; an after-work gate's work is dispatched
      // while the gate runs and never again once it waits for (or was rejected at) its decision.
      const _gateHeldCache = new Map();
      const _taskGateHeld = (t) => {
        if (!t.campaignId || !t.milestoneId) return false;
        const key = `${t.campaignId}\u0000${t.milestoneId}`;
        if (!_gateHeldCache.has(key)) {
          const ms = readCampaign(t.campaignId)?.milestones?.find(m => m.id === t.milestoneId);
          _gateHeldCache.set(key, ms?.requireApproval === true && ms.status !== 'active');
        }
        return _gateHeldCache.get(key);
      };
      const executingTasks = allTasks.filter(t => (t.status === 'executing' || t.status === 'reviewing') && !_taskCampaignPaused(t) && !_taskGateHeld(t));
      const queuedTasks = allTasks.filter(t => t.status === 'queued' && !_taskCampaignPaused(t) && !_taskCampaignTerminal(t) && !_taskGateHeld(t));
      log.debug('seekAndExecute: project task counts', { projectId: proj.id, executing: executingTasks.length, queued: queuedTasks.length });
      // Build a campaign-age cache for this project so the sort doesn't hit campaignManager repeatedly.
      // Campaign 1 (oldest createdAt) always has priority over Campaign 2.
      // When Campaign 1's tasks have no queued subtasks (time-gated), agents naturally skip them
      // and fall through to Campaign 2 — no special logic needed, the sort handles it.
      const campaignAgeCache = new Map();
      const campaignPriorityCache = new Map();
      const getCampaignAge = (task) => {
        if (!task.campaignId) return Infinity;
        if (!campaignAgeCache.has(task.campaignId)) {
          const c = readCampaign(task.campaignId);
          const ageTs = (c?.type === 'evergreen') && c?.cycleHistory?.length > 0
            ? new Date(c.cycleHistory.at(-1).completedAt).getTime()
            : c?.createdAt ? new Date(c.createdAt).getTime() : Infinity;
          campaignAgeCache.set(task.campaignId, ageTs);
        }
        return campaignAgeCache.get(task.campaignId);
      };
      const getCampaignPriority = (task) => {
        if (!task.campaignId) return 3;
        if (!campaignPriorityCache.has(task.campaignId)) {
          const c = readCampaign(task.campaignId);
          campaignPriorityCache.set(task.campaignId, PRIORITY_ORDER[c?.priority] ?? 3);
        }
        return campaignPriorityCache.get(task.campaignId);
      };
      const getMilestonePriority = (task) => {
        if (!task.campaignId || !task.milestoneId) return 3;
        const c = readCampaign(task.campaignId);
        const ms = c?.milestones?.find(m => m.id === task.milestoneId);
        return (ms?.priority && PRIORITY_ORDER[ms.priority] !== undefined) ? PRIORITY_ORDER[ms.priority] : 3;
      };

      const tasks = [...executingTasks].sort((a, b) => {
        const mpA = Math.min(getCampaignPriority(a), getMilestonePriority(a));
        const mpB = Math.min(getCampaignPriority(b), getMilestonePriority(b));
        if (mpA !== mpB) return mpA - mpB;
        const ageA = getCampaignAge(a);
        const ageB = getCampaignAge(b);
        if (ageA !== ageB) return ageA - ageB;
        const aFail = a.subtasks?.some(s => s.status === 'queued' && (s.error || (s.retryCount ?? 0) > 0)) ? 0 : 1;
        const bFail = b.subtasks?.some(s => s.status === 'queued' && (s.error || (s.retryCount ?? 0) > 0)) ? 0 : 1;
        if (aFail !== bFail) return aFail - bFail;
        const ta = a.startedAt ? new Date(a.startedAt).getTime() : (a.createdAt ? new Date(a.createdAt).getTime() : 0);
        const tb = b.startedAt ? new Date(b.startedAt).getTime() : (b.createdAt ? new Date(b.createdAt).getTime() : 0);
        return ta - tb;
      });

      // Sequential working-tree lane per project when shared checkout is used.
      // When isolated per-subtask git worktrees are active, distinct tasks in
      // the same campaign may run concurrently in their own .synapse-worktrees,
      // and same-task non-reviewer siblings may run concurrently only when
      // dependsOn is done and file scopes are identifiable and disjoint.
      const projWorkingDir = stateManager.getProject(proj.id)?.projectDir || PROJECT_DIR;
      const projRepoCfg = stateManager?.getProjectRepoConfig?.(proj.id);
      const worktreeIsolationActive = isWorktreeIsolationActiveForProject({
        projectDir: projWorkingDir,
        repoConfig: projRepoCfg,
        worktreesConfig: config.worktrees,
      });

      for (const task of tasks) {
        const { project: projectId, channel: channelId, id: taskId } = task;
        // Bug #23: a queued shell-requiring reviewer subtask nobody shell-capable may claim is
        // never pulled. Park it here rather than inside the predicate — getNextSubtask
        // swallows predicate errors, and a park that failed to write must not be silent.
        if (hardStopIfShellReviewersExhausted(projectId, task, channelId, escalationPolicy)) continue;
        const canDispatchImpl = canDispatchSubtaskInProject({ task, allTasks, worktreeIsolationActive });
        if (!canDispatchImpl && !(task.subtasks || []).some(s => s.status === 'queued' && s.meta?.auditTask)) {
          log.debug('seekAndExecute: project working tree already has an active implementation subtask', { taskId, projectId, worktreeIsolationActive });
          continue;
        }
        // Pass agentProvider + eligibility predicate so getNextSubtask skips subtasks
        // this provider already failed on OR that require a different role / active cooldown,
        // preventing head-of-line blocking when queued[0] is architect-only and a local dev polls.
        const nowMsForEligible = Date.now();
        const projRosterSpec = effectiveProjectRoster(stateManager, projectId);
        // Bug #23 scans for this poll, by subtask id: the predicate re-asks for every poller
        // outside roles.reviewer (see scanShellReviewerCandidates).
        let shellReviewerScans = null;
        const claimsAsShellReviewerFallback = (st) => {
          if (!isShellReviewerSubtask(st)) return false;
          if (!shellReviewerScans) shellReviewerScans = new Map();
          if (!shellReviewerScans.has(st.id)) {
            shellReviewerScans.set(st.id, scanShellReviewerCandidates({
              projectId, task, subtask: st, agents, stateManager, isAgentCoolingDown, circuitBreaker, escalationPolicy,
            }));
          }
          return shellReviewerScans.get(st.id).fallback.includes(agentId);
        };
        const subtaskPredicate = (st) => {
          // Task-level canDispatchImpl is true when ANY queued sibling is
          // disjoint-eligible, so re-check this candidate. Audit subtasks keep
          // the existing project-lane bypass; isSubtaskBlockedByIntraTaskWork
          // still holds reviewers until sibling implementers finish.
          if (!st.meta?.auditTask && !canDispatchSubtaskInProject({
            task,
            subtask: st,
            allTasks,
            worktreeIsolationActive,
          })) return false;
          if (isSubtaskBlockedByIntraTaskWork(task, st)) return false;
          if (!subtaskDependsOnDone(task, st)) return false;
          if (st.cooldownUntil && new Date(st.cooldownUntil).getTime() > nowMsForEligible) return false;
          if (st.meta?.humanHold === true || st.meta?.requiredTier === 'human') return false;
          const neededRole = st.suggestedRole || null;
          const rosterRole = neededRole || 'developer';
          const onRoleRoster = rosterAllowsAgent(projRosterSpec, agentId, agents[agentId], rosterRole);
          // Bug #23: roles.reviewer has no eligible shell-capable member, so a project
          // architect (or an opted-in developer) on the roster may claim this one.
          const reviewerFallback = !onRoleRoster && claimsAsShellReviewerFallback(st);
          if (!onRoleRoster && !reviewerFallback) return false;
          if (isAgentExcludedAsContributor(agentId, {
            projectId,
            task,
            subtask: st,
            agents,
            stateManager,
            rosterSpec: projRosterSpec,
            escalationPolicy,
            hasPermission,
            complexityGate: config.tasks?.complexityGate || null,
            includeShellReviewerFallback: isShellReviewerSubtask(st),
            isAgentCoolingDown,
            circuitBreaker,
          })) return false;
          if (subtaskRequiresShell(st) && isReadOnlyAgent(agents[agentId])) {
            if (!isShellReviewerSubtask(st)) noteUnclaimableShellSubtask(task, st, agentId, neededRole, projRosterSpec, channelId);
            return false;
          }
          if (typeof st.meta?.requiredTier === 'string' && ['L1', 'L2', 'L3'].includes(st.meta.requiredTier)) {
            if (!meetsTierFloor(agents[agentId], st.meta.requiredTier, escalationPolicy)) return false;
            const preferred = st.meta.preferredAgentId;
            if (preferred && preferred !== agentId && isAgentEligibleNow(agents, preferred, { isAgentCoolingDown, circuitBreaker, busyAgents })) {
              return false;
            }
            // Fall through to D10 role/roster eligibility checks: meeting a tier floor
            // must never bypass role ownership (e.g., an L2 reviewer claiming an implementer fix).
          }
          if (reviewerFallback) return true;
          if (_canAgentHandleRoleForProject(agentId, neededRole, projectId) && onRoleRoster) {
            return true;
          }
          return Boolean(resolveFallbackExecution(agentId, st, projectId));
        };
        let subtask = taskManager.getNextSubtask(projectId, taskId, agentProvider, subtaskPredicate);
        if (!subtask) {
          log.debug('seekAndExecute: no queued subtasks', { taskId, projectId });
          continue;
        }
        log.info('seekAndExecute: found queued subtask', {
          taskId,
          projectId,
          subtaskId: subtask.id,
          subtaskStatus: subtask.status,
          suggestedRole: subtask.suggestedRole,
          assignee: subtask.assignee,
        });

        // Bug #23: this poller is outside roles.reviewer and the predicate admitted it as the
        // architect fallback for a shell-requiring reviewer subtask.
        const reviewerFallbackClaim = !rosterAllowsAgent(projRosterSpec, agentId, agents[agentId], subtask.suggestedRole || 'developer')
          && claimsAsShellReviewerFallback(subtask);

        // Role eligibility: can this agent handle this subtask's required role (and shell needs)?
        const shellBlocked = subtaskRequiresShell(subtask) && isReadOnlyAgent(agents[agentId]);
        const canHandleRole = !shellBlocked && _canAgentHandleRoleForProject(agentId, subtask.suggestedRole || null, projectId);
        const fallbackExecution = (canHandleRole || shellBlocked) ? null : resolveFallbackExecution(agentId, subtask, projectId);
        if (!canHandleRole && !fallbackExecution) {
          log.debug('seekAndExecute: agent cannot handle role', { agentId, role: subtask.suggestedRole });
          continue;
        }
        if (fallbackExecution) {
          log.info('seekAndExecute: allowing circuit breaker fallback execution', {
            agentId,
            subtaskId: subtask.id,
            blockedProvider: fallbackExecution.blockedProvider,
            fallbackProvider: fallbackExecution.provider,
            roleMatched: fallbackExecution.roleMatched,
          });
        }

        // Cooldown check: skip if this agent is on cooldown for this subtask
        if (subtask.cooldownUntil && new Date(subtask.cooldownUntil).getTime() > Date.now()) {
          log.debug('seekAndExecute: agent on cooldown for subtask', {
            agentId,
            subtaskId: subtask.id,
            cooldownExpires: subtask.cooldownUntil
          });
          continue;
        }

        // Soft provider-attempt yield (Bug #24 / v0.2.1-A): replace binary
        // failedProviders hard-exclusion with a brief 15s yield window so any
        // other eligible roster provider with fewer capability failures claims
        // first. Once nextRetryAt has passed, never permanently lock out the
        // sole eligible provider on a single-provider project.
        const myProviderScore = providerAttemptScore(subtask, agentProvider);
        const nowForYield = Date.now();
        const alternateEligible = myProviderScore > 0
          ? collectAlternateEligibleProviders({
              projectId,
              subtask,
              agentId,
              agentProvider,
              rosterSpec: projRosterSpec,
              escalationPolicy,
              shellReviewerScans,
            })
          : [];
        const yieldDecision = providerYieldDecision({
          subtask,
          provider: agentProvider,
          alternateEligible,
          now: nowForYield,
        });
        if (yieldDecision.yield) {
          log.debug('seekAndExecute: yielding subtask under soft provider-attempt window', {
            projectId,
            taskId,
            subtaskId: subtask.id,
            agentId,
            provider: agentProvider,
            reason: yieldDecision.reason,
            alternateProvider: yieldDecision.alternateProvider,
            providerScore: yieldDecision.providerScore,
            alternateScore: yieldDecision.alternateScore,
          });
          continue;
        }

        // Same-provider peer rotation (v0.2.1-OPT3C st_3): after a transient
        // failure and elapsed nextRetryAt, briefly yield to another idle,
        // eligible peer on the same provider so a single flapping agent does
        // not monopolize retries. Bounded yield window prevents deadlock if
        // the woken peer stalls; sole eligible agent claims immediately.
        const peerRotation = findSameProviderPeerRotationTarget({
          projectId,
          task,
          subtask,
          agentId,
          agentProvider,
          rosterSpec: projRosterSpec,
          escalationPolicy,
          shellReviewerScans,
          nowMs: nowForYield,
        });
        if (peerRotation) {
          log.debug('seekAndExecute: yielding subtask to alternate same-provider peer', {
            projectId,
            taskId,
            subtaskId: subtask.id,
            agentId,
            provider: agentProvider,
            preferredPeer: peerRotation.peerId,
            reason: 'same_provider_peer_rotation',
          });
          notifyPreferredAgentWake(peerRotation.peerId, {
            projectId,
            taskId,
            subtaskId: subtask.id,
            reason: 'same_provider_peer_rotation',
          });
          continue;
        }

        // GRANDMA PICKS THE ORDER, NOT THE KIDS (operator ruling 2026-08-20).
        // The cookie jar stays a pull model, but the ORDER of pickup is the
        // operator's rank list: project rank overrides global rank, resolved by
        // getEffectiveAgentPriority. Before this, the claim path never consulted
        // ranks at all - they reached only the chat, reviewer and failover paths -
        // so pickup was first-poller-wins and the operator's ladder had no effect
        // on who executed campaign work.
        //
        // Claim behavior depends on strict mode:
        //   strict: false -> rank order, with a bounded grace window after which
        //           any eligible agent may claim, so a stalled top rank can never
        //           starve the queue.
        //   strict: true  -> queue for the top-ranked eligible agent with no
        //           escape (the operator's explicitly accepted risk).
        //   no ranks      -> no gate whatsoever (current behaviour exactly).
        //
        // Eligibility already accounts for paused / cooling down / circuit-broken /
        // busy, so a blocked top rank cannot hold the gate. An explicit assignee
        // outranks the ladder and is handled just below.
        const rankPriority = stateManager.getEffectiveAgentPriority?.(projectId) ?? null;
        if (rankIndexOf(rankPriority) && !subtask.assignee) {
          // Measure the wait from when this subtask last ENTERED the queue, not from
          // `updatedAt`: that field bumps on every mutation - including the
          // failedProviders clearing a few lines above - which would keep resetting
          // the grace clock and let non-strict mode defer forever. Caught by audit
          // before this shipped (2026-08-20).
          const queuedSinceRaw = subtask.lastRetryAt || subtask.createdAt || null;
          const queuedSince = queuedSinceRaw ? new Date(queuedSinceRaw).getTime() : NaN;
          const nowForRank = Date.now();
          const rosterSpecForRank = effectiveProjectRoster(stateManager, projectId);
          const contenders = Object.keys(agents || {}).filter(id =>
            canAgentClaimSubtaskNow(id, {
              projectId,
              task,
              subtask,
              rosterSpec: rosterSpecForRank,
              escalationPolicy,
              shellReviewerScans,
              nowMs: nowForRank,
            }));
          // Bug #23: every agent the architect fallback admits is a claimant too, or the rank
          // gate would make an unranked fallback yield to nobody (forever, once grace is off).
          if (reviewerFallbackClaim) {
            for (const id of shellReviewerScans.get(subtask.id).fallback) {
              if (!contenders.includes(id) && canAgentClaimSubtaskNow(id, {
                projectId,
                task,
                subtask,
                rosterSpec: rosterSpecForRank,
                escalationPolicy,
                shellReviewerScans,
                nowMs: nowForRank,
              })) {
                contenders.push(id);
              }
            }
          }
          const decision = rankPickupDecision({
            agentId,
            contenders,
            priority: rankPriority,
            queuedSinceMs: Number.isFinite(queuedSince) ? queuedSince : null,
            nowMs: nowForRank,
            graceMs: config.tasks.rankGraceMs,
            fallbackActive: Boolean(fallbackExecution),
          });
          if (decision.yield) {
            // A strict project with no ranked contender is WEDGED until the operator
            // acts (unpause a ranked agent, widen the ranks, or drop strict). That is
            // the documented accepted risk of strict mode, but it must be visible -
            // debug-level logging would hide it, since the service runs at info.
            if (decision.reason === 'strict-no-ranked-contender') {
              log.warn('seekAndExecute: strict rank mode has no eligible ranked agent - work is queued until one returns', {
                projectId, subtaskId: subtask.id, agentId,
                ranks: rankPriority.ranks, contenders,
              });
            } else {
              log.debug('seekAndExecute: yielding by operator rank', {
                agentId, subtaskId: subtask.id, projectId,
                reason: decision.reason, preferred: decision.preferred || null,
              });
              if (decision.preferred) {
                notifyPreferredAgentWake(decision.preferred, {
                  projectId,
                  taskId,
                  subtaskId: subtask.id,
                  reason: decision.reason,
                });
              }
            }
            continue;
          }
        }

        // Assignee preference: if another eligible agent is explicitly assigned, yield to them.
        // Watchdog first: if the pinned assignee is role-incompatible with this subtask's
        // suggestedRole, clear the assignment — leaving it pinned to a wrong-role agent
        // produces a silent deadlock (no one can claim it, no error surfaces). This catches
        // the case where the cross-provider review selector runs out of reviewer-role agents
        // and pins a developer to a reviewer subtask.
        if (subtask.assignee && subtask.assignee !== agentId) {
          const assigneeRoleOk = _canAgentHandleRole(subtask.assignee, subtask.suggestedRole || null);
          const assigneeExcludedAsContributor = isAgentExcludedAsContributor(subtask.assignee, {
            projectId,
            task,
            subtask,
            agents,
            stateManager,
            rosterSpec: effectiveProjectRoster(stateManager, projectId),
            escalationPolicy,
            hasPermission,
            complexityGate: config.tasks?.complexityGate || null,
            includeShellReviewerFallback: isShellReviewerSubtask(subtask),
            isAgentCoolingDown,
            circuitBreaker,
          });
          if (!assigneeRoleOk || assigneeExcludedAsContributor) {
            log.warn('seekAndExecute: clearing ineligible assignee', {
              taskId,
              subtaskId: subtask.id,
              suggestedRole: subtask.suggestedRole,
              clearedAssignee: subtask.assignee,
              clearedRole: agents[subtask.assignee]?.role || null,
              reason: !assigneeRoleOk ? 'role_incompatible' : 'excluded_contributor',
            });
            try {
              taskManager.updateSubtask(projectId, taskId, subtask.id, { assignee: null }, 'system');
              subtask.assignee = null; // keep local view in sync so the role check below proceeds
            } catch {
              continue; // CAS race — next heartbeat will retry the clearance
            }
          } else if (isAgentEligibleNow(agents, subtask.assignee, { isAgentCoolingDown, circuitBreaker, busyAgents })) {
            continue;
          }
        }

        // Role-scoped roster gating: the project-level filter is any-role;
        // THIS subtask's role decides precise membership ("opus only
        // reviews" must not let opus claim developer subtasks). The Bug #23
        // architect fallback is the one off-roster claim the predicate admits.
        if (!rosterAllowsAgent(effectiveProjectRoster(stateManager, projectId), agentId, agent, subtask.suggestedRole || 'developer')
            && !reviewerFallbackClaim) {
          continue;
        }

        // Atomic claim via CAS — claimSubtask throws if another agent already claimed it
        // Verbatim one-shot subtasks (A/B parity mode) run effectively uncapped:
        // the outside one-shot has no timeout, so the inside half can't either.
        const isVerbatim = subtask.meta?.verbatim === true;
        // Complexity-scaled window (#110): the flat per-provider timeout kept
        // killing legitimate heavy subtasks (2026-08-10 soak: repeated 600s
        // glm timeouts on test-authoring work). Escalation bumps complexity,
        // so retries of timed-out work automatically earn a longer window.
        const complexityScale = { low: 1, medium: 1.5, high: 2 }[subtask.complexity] || 1;
        const agentConfiguredTimeout = (Number.isFinite(Number(agent._timeout)) && Number(agent._timeout) > 0)
          ? Number(agent._timeout)
          : null;
        const isLocal = isLocalInference(agent);
        const localOverride = isLocal ? config.tasks.localExecutionTimeoutMs : null;
        const baseExecTimeout = localOverride ?? config.tasks.executionTimeouts?.[agentProvider]
          ?? config.tasks.globalExecutionTimeoutMs
          ?? 600000;
        const configuredHardCeiling = (Number.isFinite(Number(config.tasks?.hardCeilingMs)) && Number(config.tasks.hardCeilingMs) > 0)
          ? Number(config.tasks.hardCeilingMs)
          : null;
        const scaledTimeout = Math.round(baseExecTimeout * complexityScale);
        // Cap complexity-scaled local execution timeouts so ollama/llama 40m * high (2x) = 80m
        // cannot blow past the default 60m hardCeilingMs (while preserving an explicit base > ceiling).
        const localCapMs = (isLocal && configuredHardCeiling)
          ? Math.max(configuredHardCeiling, baseExecTimeout)
          : null;
        const timeout = isVerbatim
          ? config.tasks.oneshotTimeoutMs
          : (agentConfiguredTimeout ?? (localCapMs ? Math.min(scaledTimeout, localCapMs) : scaledTimeout));
        const hardCeilingExplicit = config.tasks?.hardCeilingConfigured === true;
        const providerTimeoutExplicit = Boolean(agentConfiguredTimeout != null || localOverride != null || config.tasks?.explicitExecutionTimeouts?.[agentProvider]);
        const hardCeilingMs = isVerbatim
          ? timeout
          : ((!hardCeilingExplicit && providerTimeoutExplicit)
            ? timeout
            : (configuredHardCeiling ? Math.max(configuredHardCeiling, timeout) : timeout));
        // hardCeilingMs is the ordinary limit. A renewable run may pass it on
        // fresh progress, up to runBounds.boundMs.
        const runBounds = resolveRunBounds({
          ceilingMs: hardCeilingMs,
          tasks: config.tasks,
          sandbox: config.sandbox,
          isVerbatim,
          agentTimeoutExplicit: agentConfiguredTimeout != null,
          providerTimeoutExplicit,
        });
        const rawInactivity = isLocalInference(agent)
          ? config.tasks?.localInactivityTimeoutMs
          : config.tasks?.inactivityTimeoutMs;
        const inactivityTimeoutMs = isVerbatim
          ? null
          : ((Number.isFinite(Number(rawInactivity)) && Number(rawInactivity) > 0)
            ? Math.min(hardCeilingMs, Number(rawInactivity))
            : Math.min(hardCeilingMs, timeout));
        const effectiveMaxLifetimeMs = isVerbatim
          ? timeout
          : Math.max(config.sandbox?.maxProcessLifetimeMs || 0, runBounds.boundMs + 300_000, timeout + 60_000);
        // The claim lease stays at the ordinary limit and rolls forward with
        // activity and checkpoint renewals, so a dead worker is still reclaimed.
        const leaseTimeoutMs = Math.max(timeout, hardCeilingMs) + 120_000;
        const poolKey = resolveAgentPoolKey(agent);
        let activeClaimToken = null;
        try {
          if (stateManager.isProjectAdmittedForAutonomousWork?.(projectId, Date.now(), quotaKeyForAgent(agent)) === false ||
              !isPaceAllowed(agentProvider, agentModel, { agent }).allowed) return earlyExit();
          if (poolArbiter && typeof poolArbiter.canReserve === 'function' && !poolArbiter.canReserve(poolKey, 1)) {
            log.debug('seekAndExecute: pool capped or evicted pre-claim — exiting without SQLite write', {
              agentId, projectId, taskId, subtaskId: subtask.id, poolKey,
            });
            return earlyExit();
          }
          if (isAgentExcludedAsContributor(agentId, {
            projectId,
            task,
            subtask,
            agents,
            stateManager,
            rosterSpec: effectiveProjectRoster(stateManager, projectId),
            escalationPolicy,
            hasPermission,
            complexityGate: config.tasks?.complexityGate || null,
            includeShellReviewerFallback: isShellReviewerSubtask(subtask),
            isAgentCoolingDown,
            circuitBreaker,
          })) {
            log.debug('seekAndExecute: blocking contributor claim — structurally eligible non-contributor exists', {
              agentId, projectId, taskId, subtaskId: subtask.id,
            });
            continue;
          }
          if (task.campaignId && campaignManager?.getCampaign) {
            const freshCampaign = campaignManager.getCampaign(projectId, task.campaignId);
            if (freshCampaign && (
              freshCampaign.status === 'paused' || freshCampaign.status === 'awaiting_approval'
            )) continue;
            if (task.milestoneId) {
              const freshMs = freshCampaign?.milestones?.find(m => m.id === task.milestoneId);
              if (freshMs?.requireApproval === true && freshMs.status !== 'active') continue;
            }
          }
          const claimedTask = taskManager.claimSubtask(projectId, taskId, subtask.id, agentId, leaseTimeoutMs);
          activeClaimToken = claimedTask?.subtasks?.find(s => s.id === subtask.id)?.claimToken ?? null;
          // Record the pickup only once a subtask is actually claimed. A roster
          // or slot skip of the ordered primary must not clear it from the
          // next starved-peer filter while new_pickups stays 0.
          lastProjectPickupId = projectId;
        } catch {
          continue; // race lost — try next task
        }

        // Circuit breaker check (provider-level) — requeue if provider is OPEN
        const agentBucketKey = breakerKeyForAgent(agent, agentProvider);
        if (circuitBreaker && (!circuitBreaker.canRequestProvider(agentBreakerProvider) || (agentBucketKey && agentBucketKey !== agentBreakerProvider && !circuitBreaker.canRequestProvider(agentBucketKey)))) {
          const priorFailures = Array.isArray(subtask.failedProviders) ? subtask.failedProviders : [];
          const failedProviders = Array.from(new Set([...priorFailures, agentProvider]));
          const fallback = selectCircuitBreakerFallback(subtask, agentProvider, projectId);
          // No chain suggestion when the rank-walk found nobody: fallback is
          // roster-bounded now, and naming an off-roster provider in the
          // message would promise a retarget that can never happen.
          const nextProvider = fallback?.provider ?? null;
          const reason = fallback
            ? `Circuit breaker open for ${agentProvider}; requeued to try @${fallback.agentId} on ${fallback.provider}`
            : `Circuit breaker open for ${agentProvider}; waiting for provider recovery (no roster fallback)`;
          const retryBackoffMs = 2000 + Math.floor(Math.random() * 3001); // 2-5s backoff
          const nextRetryAt = new Date(Date.now() + retryBackoffMs).toISOString();

          taskManager.updateSubtask(projectId, taskId, subtask.id,
            {
              status: 'queued',
              failedProviders,
              assignee: fallback?.agentId ?? null,
              error: reason,
              nextRetryAt,
              meta: {
                circuitBreakerFallback: {
                  blockedProvider: agentProvider,
                  nextProvider: nextProvider || null,
                  nextAgentId: fallback?.agentId || null,
                  attemptedAt: new Date().toISOString(),
                },
              },
            }, 'system');
          addMessage(projectId, channelId, 'System',
            `Subtask requeued: "${subtask.text}" — ${reason}`, 'system');
          return true;
        }

        // Phase 1A: Reserve shared-pool slot and mint authoritative attemptId + fenceToken
        const attempt = executionContract.createAttempt({
          projectId,
          taskId,
          subtaskId: subtask.id,
          agentId,
          poolKey,
          slots: 1,
          reservePool: true,
        });
        if (!attempt.ok) {
          const retryBackoffMs = 2000 + Math.floor(Math.random() * 3001); // 2-5s backoff
          const nextRetryAt = new Date(Date.now() + retryBackoffMs).toISOString();
          log.info('Shared pool capacity/eviction blocked dispatch — requeuing subtask', {
            agentId, taskId, subtaskId: subtask.id, poolKey, reason: attempt.reason, retryBackoffMs,
          });
          taskManager.updateSubtask(projectId, taskId, subtask.id, {
            status: 'queued',
            error: `Deferred: ${attempt.reason} (${poolKey})`,
            nextRetryAt,
          }, 'system');
          return true;
        }

        // Claimed. Record pace dispatch + mark executing + add to busy set.
        recordPaceDispatch(agentProvider, agentModel, agent);
        if (eventBus) {
          emitTelemetry(eventBus, 'subtask_claimed', {
            agentId, taskId, projectId, phase: 'subtask_lifecycle',
            payload: { subtaskId: subtask.id, subtaskText: subtask.text, complexity: subtask.complexity || 'medium', status: 'claimed', attemptId: attempt.attemptId, fenceToken: attempt.fenceToken },
          });
        }
        subtask.meta = {
          ...(subtask.meta || {}),
          attemptId: attempt.attemptId,
          fenceToken: attempt.fenceToken,
          poolKey,
        };
        taskManager.updateSubtask(projectId, taskId, subtask.id, { status: 'executing', meta: subtask.meta }, agentId);
        if (eventBus) {
          emitTelemetry(eventBus, 'subtask_executing', {
            agentId, taskId, projectId, phase: 'subtask_lifecycle',
            payload: { subtaskId: subtask.id, subtaskText: subtask.text, complexity: subtask.complexity || 'medium', status: 'executing' },
          });
        }
        // Release pickup slot - agent now has a regular cookie
        if (agentCookies.hasPickupSlot(agentId)) {
          agentCookies.releasePickupSlot(agentId);
        }
        const cookieToken = agentCookies.checkout(agentId, { type: 'executing', projectId, taskId, subtaskId: subtask.id });
        // Neon P1-1: Hoist all cleanup state above try/finally and open the try block
        // immediately after createAttempt + cookie checkout so every early exit
        // (!guardResult.ok, campaign branch checkout throw, worktree failure,
        // executeNativeDelegation return/throw, pre-send throws) releases the cookie
        // once, finishes the attempt with a terminal status, and cleans up any created
        // non-retained worktree without swallowing original errors.
        let workingDir = PROJECT_DIR;
        let worktreeInfo = {
          enabled: false,
          workdir: workingDir,
          worktreePath: null,
          subtaskBranch: null,
          baseBranch: null,
          dirName: config.worktrees?.dirName || '.synapse-worktrees',
        };
        let reusedSteeringWorktree = false;
        let reusedSelfHealWorktree = false;
        let govLocked = [];
        let govHashes = null;
        let activeRawSendPromise = null;
        let retainWorktreeOnExit = false;
        let retainSubtaskBranchOnExit = false;
        let seekFlight = null;
        const handoverKey = {
          attemptId: attempt.attemptId, projectId, taskId, subtaskId: subtask.id,
        };
        const armSteeringHandover = () => {
          retainWorktreeOnExit = true;
          retainSubtaskBranchOnExit = true;
        };
        let attemptFinished = false;
        let cookieCheckedIn = false;
        let enteredExecutionLoop = false;
        const finishAttemptOnce = (outcome) => {
          if (attemptFinished) return false;
          attemptFinished = true;
          return outcome !== undefined
            ? executionContract.finishAttempt(attempt.attemptId, outcome)
            : executionContract.finishAttempt(attempt.attemptId);
        };
        const checkinCookieOnce = () => {
          if (cookieCheckedIn) return false;
          cookieCheckedIn = true;
          return agentCookies.checkin(agentId, cookieToken);
        };
        try {
        let lastLeaseRenewAt = Date.now();
        const LEASE_RENEW_THROTTLE_MS = 60_000;
        const renewActiveLease = ({ force = false, extendMs = leaseTimeoutMs } = {}) => {
          if (typeof taskManager?.renewSubtaskLease !== 'function') return false;
          const now = Date.now();
          if (!force && (now - lastLeaseRenewAt) < LEASE_RENEW_THROTTLE_MS) return false;
          try {
            const renewed = taskManager.renewSubtaskLease(projectId, taskId, subtask.id, {
              agentId,
              claimToken: activeClaimToken,
              extendMs,
            });
            if (renewed) {
              lastLeaseRenewAt = now;
              executionContract.renewAttempt?.(attempt.attemptId, attempt.fenceToken);
            }
            return renewed;
          } catch {
            return false;
          }
        };
        lastNoAgentReport.delete(taskId);

        addMessage(projectId, channelId, 'System',
          `Subtask started: "${subtask.text}" \u2192 @${agentId}`, 'system');

        // ── Execution body ─────────────────────────────────────────────────────────
        const agentRole = subtask.suggestedRole || 'developer';
        // Verbatim one-shot (A/B parity): the agent sees the vision text EXACTLY
        // as an outside `claude -p` run would — no campaign context, no role
        // framing, no vault injection. The prompt is the whole method.
        const taskContextMeta = { memoryInjected: false };
        const taskContext = isVerbatim
          ? subtask.text
          : taskManager.formatForAgentContext(projectId, taskId, subtask.id, campaignManager, learningsManager, vaultQuery, agentRole, agentProvider, agentId, agentMemoryStore, taskContextMeta, agent);
        workingDir = stateManager.getProject(projectId)?.projectDir || PROJECT_DIR;

        // Checkout campaign branch if one exists (Phase 1: project lifecycle).
        // When isolated per-subtask worktrees are active and the campaign branch
        // already exists, skip locking/switching the shared checkout because
        // createSubtaskWorktree branches directly from campaign.branch.
        if (task.campaignId && campaignManager) {
          try {
            const campaign = campaignManager.getCampaign(projectId, task.campaignId);
            if (campaign?.branch) {
              if (!worktreeIsolationActive) {
                const doCheckout = async () => {
                  if (getCurrentBranch(workingDir) === campaign.branch) return true;
                  return checkoutBranch(workingDir, campaign.branch);
                };
                const checkedOut = isGitRepo(workingDir)
                  ? await withRepoIntegrationLock(workingDir, doCheckout)
                  : await doCheckout();
                if (!checkedOut) {
                  throw new Error(`Campaign branch checkout failed: ${campaign.branch}`);
                }
              }
              agentCookies.touchPreparing?.(agentId);
            } else if (campaign) {
              const { createCampaignBranch } = await import('./git-branches.js');
              const taskRepoConfig = stateManager?.getProjectRepoConfig?.(projectId);
              const ensureCampaignBranch = async () => {
                const latestCampaign = campaignManager.getCampaign(projectId, task.campaignId);
                if (latestCampaign?.branch) {
                  return getCurrentBranch(workingDir) === latestCampaign.branch
                    ? latestCampaign.branch
                    : (checkoutBranch(workingDir, latestCampaign.branch) ? latestCampaign.branch : null);
                }
                const created = createCampaignBranch(workingDir, task.campaignId, taskRepoConfig);
                if (created) {
                  campaignManager.patchCampaign(projectId, task.campaignId, { branch: created });
                  log.info('Created missing campaign branch at execution time', {
                    campaignId: task.campaignId, branch: created,
                  });
                }
                return created;
              };
              const newBranch = isGitRepo(workingDir)
                ? await withRepoIntegrationLock(workingDir, ensureCampaignBranch)
                : await ensureCampaignBranch();
              if (!newBranch && taskRepoConfig?.mode !== 'none') {
                throw new Error(`Campaign branch creation failed for ${task.campaignId}`);
              }
            }
          } catch (err) {
            log.error('Blocking subtask because campaign branch is unavailable', {
              campaignId: task.campaignId, error: err.message,
            });
            throw err;
          }
        }

        // BYOH PR workflow Phase 1.3 — auto-open PR on subtask claim.
        // Codex R2 hard requirement: branch + PR exist BEFORE first agent
        // write, not after task completion. Runs after claim succeeds and
        // BEFORE the runtime-guardrails branch check below so that:
        //   1. We can detect "current branch is the protected branch" and
        //      surface a clearer error than the guardrail's generic message.
        //   2. We open the PR while we still know the claiming agent +
        //      task context; deferring this to after dispatch would create
        //      the unreviewed-mutation window R2 flagged.
        // Conservative form (Phase 1.3a): synapse does NOT auto-create the
        // feature branch yet — operator pre-checkouts a non-protected branch
        // for the project. synapse auto-opens the PR for the current branch
        // if enforcePRForAllWrites is true and no open PR exists. Auto-
        // branch-creation lands in Phase 1.5+ along with branch lifecycle.
        try {
          const prRepoCfg = stateManager?.getProjectRepoConfig?.(projectId);
          if (prStore && prRepoCfg?.enforcePRForAllWrites === true) {
            // C2: Prefer the task's assigned campaign branch over an unlocked HEAD read
            const activeCampForPr = (task.campaignId && campaignManager)
              ? campaignManager.getCampaign(projectId, task.campaignId) : null;
            let currentBranch = activeCampForPr?.branch || null;
            if (!currentBranch) {
              try {
                const { execSync } = await import('child_process');
                currentBranch = execSync('git rev-parse --abbrev-ref HEAD', {
                  cwd: workingDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
                }).trim();
              } catch (_) {
                // not a git repo or git unavailable — runtime-guardrails will
                // produce a clearer error below. Don't block here on git lookup.
              }
            }
            if (currentBranch) {
              // Check existing PR for this branch
              const existing = prStore.findOpenPRForBranch(projectId, currentBranch);
              if (!existing) {
                const targetBranch = prRepoCfg.defaultBranch || prRepoCfg.branch || 'main';
                if (currentBranch !== targetBranch) {
                  if (hasCommitsAhead(workingDir, targetBranch, currentBranch)) {
                    try {
                      const activeCamp = (task.campaignId && campaignManager)
                        ? campaignManager.getCampaign(projectId, task.campaignId) : null;
                      syncBranchPrAfterCommit({
                        prStore,
                        prRepoCfg,
                        projectId,
                        taskId,
                        campaignId: task.campaignId || null,
                        campaignTitle: activeCamp?.title || null,
                        taskTitle: task.title || null,
                        agentId,
                        agentRole: agent.role || null,
                        sourceBranch: currentBranch,
                        workingDir,
                        addMessage,
                        channelId,
                        threadId: task.threadId,
                      });
                      agentCookies.touchPreparing?.(agentId);
                    } catch (prErr) {
                      log.error('Failed to auto-open PR on subtask claim', {
                        projectId, sourceBranch: currentBranch, targetBranch,
                        taskId, subtaskId: subtask.id, error: prErr.message,
                      });
                    }
                  } else {
                    log.info('Deferring PR auto-open on claim — branch has 0 commits ahead of target', {
                      projectId, sourceBranch: currentBranch, targetBranch, taskId, subtaskId: subtask.id,
                    });
                  }
                }
              }
            }
          }
        } catch (err) {
          log.warn('PR auto-open hook errored (non-blocking)', {
            projectId, taskId, subtaskId: subtask.id, error: err.message,
          });
        }

        // Runtime guardrails: block execution on protected branches. Honors
        // the project's repoConfig.mode — when 'none', the guardrail no-ops
        // because the operator has explicitly opted out of git ops.
        try {
          const guardRepoCfg = stateManager?.getProjectRepoConfig?.(projectId);
          const guardCampaignBranch = (task.campaignId && campaignManager)
            ? campaignManager.getCampaign(projectId, task.campaignId)?.branch || null
            : null;
          const skipSharedCheckoutBranchGuard = Boolean(
            worktreeIsolationActive
            && guardCampaignBranch
            && guardCampaignBranch !== 'main'
            && guardCampaignBranch !== 'master'
          );
          const guardResult = runRuntimeGuardrails({
            projectDir: workingDir,
            options: {
              requireNonProtectedBranch: !skipSharedCheckoutBranchGuard,
              repoMode: guardRepoCfg?.mode || 'local',
            },
          });
          if (!guardResult.ok) {
            log.error('Runtime guardrail blocked agent execution', {
              agentId, taskId, subtaskId: subtask.id,
              errors: guardResult.errors, branch: guardResult.state?.branch,
            });
            finishAttemptOnce('guardrail_blocked');
            taskManager.updateSubtask(projectId, taskId, subtask.id, {
              status: 'queued',
              error: `Guardrail: ${guardResult.errors.join('; ')}`,
            }, agentId);
            continue;
          }
          if (guardResult.warnings?.length > 0) {
            log.warn('Runtime guardrail warnings', {
              agentId, taskId, warnings: guardResult.warnings,
            });
          }
        } catch (err) {
          log.warn('Runtime guardrail check failed (non-blocking)', {
            error: err.message,
          });
        }

        // Phase 1A: Optional per-subtask isolated git worktree.
        // An interrupt redispatch reuses the salvaged worktree and branch
        // instead of minting a new attempt directory.
        // Restart salvage pickup ALWAYS creates the worktree from current
        // campaignBranch B_now (never passing resumeHeadSha/resumeBranch as
        // baseBranch/campaignBranch), then applies the salvaged commit via
        // applySalvagedResume() (Case A hard reset / Case B 3-way merge).
        worktreeInfo = {
          enabled: false,
          workdir: workingDir,
          worktreePath: null,
          subtaskBranch: null,
          baseBranch: null,
          dirName: config.worktrees?.dirName || '.synapse-worktrees',
        };
        let resumeResult = null;
        reusedSteeringWorktree = false;
        reusedSelfHealWorktree = false;
        const origBaseSha = subtask.meta?.resumeOrigBaseSha || subtask.meta?.baseSha || null;
        const hasRestartResumeMarker = Boolean(subtask.meta?.resumeBranch || subtask.meta?.resumeHeadSha);
        try {
          const redisp = subtask.meta?.steeringRedispatch;
          const selfHealFindingIdForWt = !isReviewerSubtask(subtask)
            ? extractSelfHealFindingId(task, subtask)
            : null;
          const healWtCandidate = typeof subtask.meta?.worktreePath === 'string'
            ? subtask.meta.worktreePath.trim()
            : '';
          const healBranchCandidate = typeof subtask.meta?.subtaskBranch === 'string'
            ? subtask.meta.subtaskBranch.trim()
            : '';
          const taskHealBranch = typeof task.metadata?.subtaskBranch === 'string'
            ? task.metadata.subtaskBranch.trim()
            : '';
          let validSelfHealWt = null;
          if (
            !redisp?.worktreePath
            && selfHealFindingIdForWt
            && healWtCandidate
            && existsSync(healWtCandidate)
            && healBranchCandidate
            && isSafeBranchRef(healBranchCandidate)
            && (!taskHealBranch || taskHealBranch === healBranchCandidate)
          ) {
            const healDirName = subtask.meta?.worktreeDirName
              || config.worktrees?.dirName
              || '.synapse-worktrees';
            try {
              const confined = assertConfinedWorktreePath(workingDir, healWtCandidate, healDirName);
              if (getCurrentBranch(confined) === healBranchCandidate) {
                validSelfHealWt = { worktreePath: confined, subtaskBranch: healBranchCandidate, dirName: healDirName };
              }
            } catch (confineErr) {
              log.warn('Refusing to reuse unconfined self-heal repair worktree (A11)', {
                projectId, taskId, subtaskId: subtask.id, findingId: selfHealFindingIdForWt,
                error: confineErr.message,
              });
            }
          }
          if (redisp?.worktreePath && existsSync(redisp.worktreePath)) {
            reusedSteeringWorktree = true;
            const steeringDirName = redisp.worktreeDirName
              || redisp.dirName
              || subtask.meta?.worktreeDirName
              || config.worktrees?.dirName
              || '.synapse-worktrees';
            worktreeInfo = {
              enabled: true,
              workdir: redisp.worktreePath,
              worktreePath: redisp.worktreePath,
              subtaskBranch: redisp.branch || subtask.meta?.subtaskBranch || null,
              baseBranch: redisp.baseBranch || subtask.meta?.baseBranch || null,
              baseSha: redisp.baseSha || subtask.meta?.baseSha || null,
              dirName: steeringDirName,
              reason: 'steering_redispatch',
            };
          } else if (validSelfHealWt) {
            reusedSelfHealWorktree = true;
            retainWorktreeOnExit = true;
            retainSubtaskBranchOnExit = true;
            const activeCampaign = (task.campaignId && campaignManager)
              ? campaignManager.getCampaign(projectId, task.campaignId)
              : null;
            worktreeInfo = {
              enabled: true,
              workdir: validSelfHealWt.worktreePath,
              worktreePath: validSelfHealWt.worktreePath,
              subtaskBranch: validSelfHealWt.subtaskBranch,
              baseBranch: task.metadata?.baseBranch || subtask.meta?.baseBranch || activeCampaign?.branch || null,
              baseSha: subtask.meta?.baseSha || task.metadata?.baseSha || null,
              dirName: validSelfHealWt.dirName,
              reason: 'self_heal_repair',
            };
          } else {
            const wtRepoCfg = stateManager?.getProjectRepoConfig?.(projectId);
            const activeCampaign = (task.campaignId && campaignManager)
              ? campaignManager.getCampaign(projectId, task.campaignId)
              : null;
            let pinnedBaseSha = null;
            if (isReviewerSubtask(subtask)) {
              let candidateSha = task.meta?.candidateHeadSha || task.meta?.verificationSnapshotSha || null;
              if (!candidateSha && workingDir && isGitRepo(workingDir)) {
                try {
                  const snapSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workingDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
                  if (/^[0-9a-f]{40}$/i.test(snapSha)) {
                    candidateSha = snapSha;
                    taskManager._saveWithRetry(projectId, (d) => {
                      const t = d.tasks.find(x => x.id === taskId);
                      if (t && !t.meta?.verificationSnapshotSha) {
                        t.meta = { ...(t.meta || {}), verificationSnapshotSha: snapSha };
                      }
                      return d;
                    });
                  }
                } catch { /* non-fatal */ }
              }
              if (candidateSha && workingDir) {
                try {
                  execFileSync('git', ['cat-file', '-e', `${candidateSha}^{commit}`], { cwd: workingDir, stdio: 'ignore' });
                  pinnedBaseSha = candidateSha;
                } catch {
                  pinnedBaseSha = null;
                }
              }
            }
            worktreeInfo = await createSubtaskWorktreeFn({
              projectDir: workingDir,
              campaignBranch: activeCampaign?.branch || null,
              ...(pinnedBaseSha ? { baseSha: pinnedBaseSha } : {}),
              subtaskId: subtask.id,
              attemptId: attempt.attemptId,
              repoConfig: wtRepoCfg,
              worktreesConfig: config.worktrees,
            });
            if (worktreeInfo.enabled && hasRestartResumeMarker) {
              const resumeDirName = worktreeInfo.dirName
                || config.worktrees?.dirName
                || subtask.meta?.worktreeDirName
                || '.synapse-worktrees';
              resumeResult = applySalvagedResume({
                projectDir: workingDir,
                worktreePath: worktreeInfo.worktreePath,
                subtaskBranch: worktreeInfo.subtaskBranch,
                campaignBranch: worktreeInfo.baseBranch,
                resumeBranch: subtask.meta?.resumeBranch || null,
                resumeHeadSha: subtask.meta?.resumeHeadSha || null,
                origBaseSha,
                dirName: resumeDirName,
              });
            }
          }
          if (worktreeInfo.enabled) {
            const resolvedWtDirName = worktreeInfo.dirName
              || (reusedSteeringWorktree ? subtask.meta?.worktreeDirName : null)
              || config.worktrees?.dirName
              || subtask.meta?.worktreeDirName
              || '.synapse-worktrees';
            worktreeInfo.dirName = resolvedWtDirName;
            executionContract.updateAttemptWorktree(attempt.attemptId, {
              worktreePath: worktreeInfo.worktreePath,
              branchName: worktreeInfo.subtaskBranch,
              worktreeDirName: resolvedWtDirName,
            });
            const nextMeta = {
              ...(subtask.meta || {}),
              worktreePath: worktreeInfo.worktreePath,
              worktreeDirName: resolvedWtDirName,
              subtaskBranch: worktreeInfo.subtaskBranch,
              baseSha: worktreeInfo.baseSha || subtask.meta?.baseSha || null,
              baseBranch: worktreeInfo.baseBranch || subtask.meta?.baseBranch || null,
            };
            if (hasRestartResumeMarker && !nextMeta.resumeOrigBaseSha && origBaseSha) {
              nextMeta.resumeOrigBaseSha = origBaseSha;
            }
            if (resumeResult) {
              // Retain resumeBranch/resumeHeadSha/resumeChangedFiles across dispatch
              // so a second interruption preserves them.
              nextMeta[subtask.meta?.resumeCause === 'timeout' ? 'resumedFromTimeout' : 'resumedFromRestart'] = true;
              if (resumeResult.conflict) {
                nextMeta.resumeConflict = {
                  salvageRef: resumeResult.salvageRef,
                  conflictFiles: resumeResult.conflictFiles,
                  diffCommand: resumeResult.diffCommand,
                  baseSha: resumeResult.baseSha,
                  targetSha: resumeResult.targetSha,
                  error: resumeResult.error,
                };
              } else {
                // updateSubtask merges meta, so a deleted key would survive on disk.
                if (nextMeta.resumeConflict) nextMeta.resumeConflict = null;
              }
            }
            if (nextMeta.steeringRedispatch && nextMeta.steeringRedispatch.interruptedAttemptId !== attempt.attemptId) {
              delete nextMeta.steeringRedispatch;
            }
            subtask.meta = nextMeta;
            taskManager.updateSubtask(projectId, taskId, subtask.id, { meta: subtask.meta }, 'system');
          } else if (subtask.meta?.steeringRedispatch && subtask.meta.steeringRedispatch.interruptedAttemptId !== attempt.attemptId) {
            const nextMeta = { ...(subtask.meta || {}) };
            delete nextMeta.steeringRedispatch;
            subtask.meta = nextMeta;
            taskManager.updateSubtask(projectId, taskId, subtask.id, { meta: subtask.meta }, 'system');
          }
        } catch (wtErr) {
          // Finding #5: Never silently fall back to executing in the shared checkout when
          // enabled worktree isolation fails (git lock, branch error, runtime-tree refusal).
          // P0-5: Discard any freshly created worktree (never a pre-existing steeringRedispatch
          // worktree), apply bounded retry backoff or park awaiting_operator at cap, and clear
          // unresolvable salvage markers while retaining diagnostic history so polling cannot livelock.
          const shouldDiscardWorktree = Boolean(
            worktreeInfo?.enabled
            && worktreeInfo.worktreePath
            && !reusedSteeringWorktree
            && !reusedSelfHealWorktree
            && worktreeInfo.reason !== 'steering_redispatch'
            && worktreeInfo.reason !== 'self_heal_repair'
          );
          if (shouldDiscardWorktree) {
            try {
              await discardSubtaskWorktreeLocked({
                projectDir: workingDir,
                worktreePath: worktreeInfo.worktreePath,
                subtaskBranch: worktreeInfo.subtaskBranch,
                dirName: worktreeInfo.dirName || subtask.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
              });
            } catch (discardErr) {
              log.warn('Best-effort discard of failed worktree threw', {
                projectId,
                taskId,
                subtaskId: subtask.id,
                attemptId: attempt.attemptId,
                worktreePath: worktreeInfo.worktreePath,
                subtaskBranch: worktreeInfo.subtaskBranch,
                error: discardErr.message,
              });
            }
          }

          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const persistedTask = typeof taskManager.getTaskReadOnly === 'function'
            ? taskManager.getTaskReadOnly(projectId, taskId)
            : (typeof taskManager.getTask === 'function' ? taskManager.getTask(projectId, taskId) : null);
          const persistedSubtask = persistedTask?.subtasks?.find(s => s.id === subtask.id) || null;
          const prevMeta = (persistedSubtask?.meta && typeof persistedSubtask.meta === 'object')
            ? persistedSubtask.meta
            : (subtask.meta && typeof subtask.meta === 'object' ? subtask.meta : {});
          const prevFailureCount = Number.isInteger(prevMeta.worktreeFailureCount) && prevMeta.worktreeFailureCount >= 0
            ? prevMeta.worktreeFailureCount
            : 0;
          const shouldPark = prevFailureCount >= WORKTREE_FAILURE_RETRY_CAP;
          const nextFailureCount = shouldPark ? prevFailureCount : prevFailureCount + 1;
          const isUnresolvableSalvage = wtErr?.code === 'SALVAGE_UNRESOLVABLE';

          const nextMeta = {
            ...prevMeta,
            attemptId: null,
            fenceToken: null,
            worktreeFailureCount: nextFailureCount,
            lastWorktreeFailureAt: nowIso,
            lastWorktreeFailureError: wtErr.message,
            lastWorktreeFailureCode: wtErr?.code || null,
          };
          if (isUnresolvableSalvage) {
            nextMeta.lastFailedSalvage = {
              resumeBranch: prevMeta.resumeBranch ?? subtask.meta?.resumeBranch ?? null,
              resumeHeadSha: prevMeta.resumeHeadSha ?? subtask.meta?.resumeHeadSha ?? null,
              resumeOrigBaseSha: prevMeta.resumeOrigBaseSha ?? origBaseSha ?? null,
              code: wtErr.code,
              error: wtErr.message,
              failedAt: nowIso,
            };
            nextMeta.resumeBranch = null;
            nextMeta.resumeHeadSha = null;
            nextMeta.resumeOrigBaseSha = null;
            nextMeta.resumeConflict = null;
          }

          log.error('Worktree isolation failed — aborting subtask dispatch (fail-closed, no shared checkout fallback)', {
            projectId,
            taskId,
            subtaskId: subtask.id,
            agentId,
            error: wtErr.message,
            code: wtErr?.code || null,
            worktreeFailureCount: nextFailureCount,
            parked: shouldPark,
            salvageCleared: isUnresolvableSalvage,
            discardedFreshWorktree: shouldDiscardWorktree,
          });
          if (!shouldDiscardWorktree && (reusedSteeringWorktree || reusedSelfHealWorktree || worktreeInfo?.reason === 'steering_redispatch' || worktreeInfo?.reason === 'self_heal_repair')) {
            retainWorktreeOnExit = true;
            retainSubtaskBranchOnExit = true;
          }
          finishAttemptOnce('worktree_failed');
          checkinCookieOnce();

          if (shouldPark) {
            const parkReason = 'worktree_failure_cap_exceeded';
            nextMeta.parkReason = parkReason;
            const parkError = `Worktree isolation failed: ${wtErr.message} (parked in awaiting_operator: worktree failure cap (${WORKTREE_FAILURE_RETRY_CAP}) exceeded)`;
            if (typeof taskManager._saveWithRetry === 'function') {
              taskManager._saveWithRetry(projectId, (d) => {
                const t = d.tasks.find(x => x.id === taskId);
                if (!t || TERMINAL_TASK_STATUSES.has(t.status)) return d;
                const st = (t.subtasks || []).find(s => s.id === subtask.id);
                if (!st || (st.status !== 'executing' && st.status !== 'claimed')) return d;
                const priorTaskStatus = t.status;
                st.assignee = null;
                st.claimedUntil = null;
                st.completedAt = null;
                st.nextRetryAt = null;
                st.backoffMs = null;
                delete st.claimedAt;
                delete st.claimedBy;
                st.status = 'awaiting_operator';
                st.error = parkError;
                st.meta = nextMeta;
                st.updatedAt = nowIso;
                t.status = 'awaiting_operator';
                t.completedAt = null;
                t.updatedAt = nowIso;
                t.metadata = {
                  ...(t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata) ? t.metadata : {}),
                  hardStop: {
                    reason: parkReason,
                    fromStatus: priorTaskStatus,
                    subtaskId: subtask.id,
                    worktreeFailureCount: nextFailureCount,
                    error: wtErr.message,
                    parkedAt: nowIso,
                  },
                };
                return d;
              });
            } else {
              taskManager.updateSubtask(projectId, taskId, subtask.id, {
                status: 'queued',
                assignee: null,
                error: parkError,
                nextRetryAt: null,
                backoffMs: null,
                meta: nextMeta,
              }, 'system');
            }
            addMessage(projectId, channelId, 'System',
              `Subtask deferred: "${subtask.text}" — worktree isolation failed (${wtErr.message}); parked in awaiting_operator after ${WORKTREE_FAILURE_RETRY_CAP} retries`, 'system');
          } else {
            const backoffMs = computeBackoffWithJitter(
              nextFailureCount - 1,
              WORKTREE_FAILURE_BASE_BACKOFF_MS,
              WORKTREE_FAILURE_MAX_BACKOFF_MS,
            );
            const nextRetryAt = new Date(nowMs + backoffMs).toISOString();
            taskManager.updateSubtask(projectId, taskId, subtask.id, {
              status: 'queued',
              assignee: null,
              error: `Worktree isolation failed: ${wtErr.message}`,
              nextRetryAt,
              backoffMs,
              meta: nextMeta,
            }, 'system');
            addMessage(projectId, channelId, 'System',
              `Subtask deferred: "${subtask.text}" — worktree isolation failed (${wtErr.message})`, 'system');
          }
          return true;
        }
        const execWorkingDir = worktreeInfo.enabled ? worktreeInfo.workdir : workingDir;
        let baselineHeadSha = null;
        if (!worktreeInfo.enabled && execWorkingDir && isGitRepo(execWorkingDir)) {
          try {
            baselineHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], {
              cwd: execWorkingDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
            }).trim() || null;
          } catch { baselineHeadSha = null; }
        }

        // Pin the repair branch's 40-hex commit SHA before a self-heal reviewer
        // subtask executes so A10 detects post-review branch drift and Tier-1
        // promotion never confuses the reviewer's own worktree integration SHA
        // with the repair commit.
        if (isReviewerSubtask(subtask) && extractSelfHealFindingId(task, subtask)) {
          pinSelfHealReviewedShaBeforeReview({
            projectId,
            taskId,
            subtask,
            taskObj: task,
            workingDir,
          });
        }

        // Phase 3 Pillar 2 (P1 #1): Declarative BYOH Native Delegation Gate (explicit option only — NEVER from prompt text!)
        const nativeReq = subtask.meta?.nativeDelegation && typeof subtask.meta.nativeDelegation === 'object'
          ? subtask.meta.nativeDelegation
          : null;
        // P1 #7: Require the REAL attempt-bound AbortSignal from executionContract (never a disconnected AbortController!)
        const nativeSignal = attempt?.abortController?.signal || attempt?.signal || null;
        if (nativeReq && typeof spawnNativeProcess === 'function' && nativeSignal) {
          const effectiveRoster = stateManager?.getEffectiveProjectRoster?.(projectId)?.roster ?? null;
          const activeCamp = (task.campaignId && campaignManager)
            ? campaignManager.getCampaign(projectId, task.campaignId)
            : null;
          const nativeProjCfg = stateManager?.getProject?.(projectId) || null;
          const nativeRes = await executeNativeDelegation(
            {
              request: {
                mode: nativeReq.mode,
                maxWorkers: nativeReq.maxWorkers,
                prompt: subtask.text || '',
                subtaskId: subtask.id,
                projectId,
              },
              attempt: { attemptId: attempt.attemptId, subtaskId: subtask.id, agentId, projectId },
              signal: nativeSignal,
            },
            {
              poolArbiter: deps.poolArbiter || null,
              spawnNativeProcess,
              projectDir: workingDir,
              campaignBranch: activeCamp?.branch || null,
              integrate: Boolean(worktreeInfo.enabled),
              // P1 #7: Fail closed (false) if active-attempt fence check is unavailable!
              checkFence: () => {
                if (typeof executionContract?.isAttemptActive === 'function') {
                  return executionContract.isAttemptActive(attempt.attemptId);
                }
                if (typeof executionContract?.getAttempt === 'function') {
                  return executionContract.getAttempt(attempt.attemptId)?.status === 'active';
                }
                return false;
              },
              resolveAgent: (id) => (agents[id] ? { id, ...agents[id] } : null),
              harnessRegistry,
              resolveVerifiedRuntime,
              projectRoster: effectiveRoster,
              // P1 #6: Forward authoritative project policy veto into native delegation gate!
              projectPolicy: nativeProjCfg
                ? { allowNativeDelegation: nativeProjCfg.allowNativeDelegation !== false }
                : { allowNativeDelegation: false },
              runContext: {
                runKind: isVerbatim ? 'verbatim' : (task.type === 'oneshot' ? 'oneshot' : 'subtask'),
                isLeaf: !Array.isArray(subtask.subtasks) || subtask.subtasks.length === 0,
                inCampaign: Boolean(task.campaignId),
                executableNodeCount: Array.isArray(task.subtasks) ? task.subtasks.length : 1,
                delegationDepth: Number(subtask.meta?.delegationDepth ?? 0),
                fromPromptText: false,
                gitWriteSubtree: stateManager?.getProjectSubtree?.(projectId) || null,
              },
            }
          );
          if (nativeRes.kind === 'succeeded') {
            const integratedSha = nativeRes.integratedHeadSha || null;
            const sourceBranch = activeCamp?.branch || (workingDir && isGitRepo(workingDir) ? getCurrentBranch(workingDir) : null);
            if (prStore && integratedSha && sourceBranch) {
              try {
                const prRepoCfg = stateManager?.getProjectRepoConfig?.(projectId);
                syncBranchPrAfterCommit({
                  prStore,
                  prRepoCfg,
                  projectId,
                  taskId,
                  campaignId: task.campaignId || null,
                  campaignTitle: activeCamp?.title || null,
                  taskTitle: task.title || null,
                  agentId,
                  agentRole: agent.role || null,
                  sourceBranch,
                  workingDir,
                  commitSha: integratedSha,
                  addMessage,
                  channelId,
                  threadId: task.threadId,
                });
              } catch (nativePrErr) {
                log.warn('Failed to sync PR after native delegation integration (non-fatal)', {
                  projectId, taskId, error: nativePrErr.message,
                });
              }
            }
            finishAttemptOnce('succeeded');
            checkinCookieOnce();
            taskManager.updateSubtask(projectId, taskId, subtask.id, {
              status: 'done',
              result: `Native delegation (${nativeReq.mode}) succeeded at ${nativeRes.nativeHeadSha}`,
              meta: { ...subtask.meta, nativeDelegationResult: nativeRes },
            }, agentId);
            return true;
          }
          if (nativeRes.kind === 'stopped') {
            finishAttemptOnce('failed');
            checkinCookieOnce();
            taskManager.updateSubtask(projectId, taskId, subtask.id, {
              status: 'failed',
              error: `Native delegation stopped (${nativeRes.code})`,
              meta: { ...subtask.meta, nativeDelegationResult: nativeRes },
            }, agentId);
            return true;
          }
          // kind === 'fallback' falls through cleanly to standard Synapse subtask execution
        }

        // Tag subtask with vault attribution for pass/fail analysis
        if (taskContext && taskContext.includes('=== VAULT CONTEXT')) {
          const vaultMatch = taskContext.match(/=== VAULT CONTEXT[\s\S]*?=== END VAULT ===/);
          const vaultChars = vaultMatch ? vaultMatch[0].length : 0;
          try {
            taskManager.updateSubtask(projectId, taskId, subtask.id, {
              meta: { ...subtask.meta, vaultInjected: true, vaultChars },
            }, 'system');
          } catch { /* non-blocking */ }
        }

        const thinkingKey = `${projectId}#${channelId}#${agentId}`;
        setAgentThinking(thinkingAgents, thinkingKey);
        broadcastToChannel(projectId, channelId, { type: 'status', speaker: agentId, status: 'thinking' });
        // Verbatim one-shot: no --max-turns flag at all (cli-runner omits the
        // flag when maxTurns is null), matching the outside one-shot method.
        const maxTurns = isVerbatim ? null : config.tasks.executionMaxTurns;

        const canBypass = canBypassPermissions ? canBypassPermissions(agentId) : true;
        if (config.permissions.auditLog && auditDispatch) {
          auditDispatch(stateManager.projectsDir, projectId, {
            action: 'task_execution', agent: agentId, subtask: subtask.id, bypass: canBypass,
          });
        }

        // ─── Governance file locking ─────────────────────────────────
        govLocked = [];
        govHashes = null;
        if (lockGovernanceFiles) {
          govLocked = lockGovernanceFiles(PROJECT_DIR);
          govHashes = hashGovernanceFiles ? hashGovernanceFiles(PROJECT_DIR) : null;
        }

        const dispatchStartTime = Date.now();
        let dispatchSpan = null;
        const activeTaskSpan = taskSpans.get(task.id);
        if (activeTaskSpan) {
          dispatchSpan = startSpan('dispatch.agent', {
            agentId,
            provider: agent.provider || 'unknown',
            model: agent.model || 'unknown',
            taskId: task.id,
            subtaskId: subtask.id,
            taskCategory: 'subtask',
            success: false,
            durationMs: 0,
          }, activeTaskSpan.spanContext());
        }

        const dispatchTraceId = getTraceId(dispatchSpan);
        if (dispatchLog?.append) {
          await dispatchLog.append({
            taskCategory: 'subtask',
            campaignId: task.campaignId || null,
            milestoneId: task.milestoneId || null,
            taskId: task.id || null,
            subtaskId: subtask.id || null,
            selectedAgent: agentId,
            selectionReason: subtask.assignee === agentId ? 'explicit_assignment' : 'agent_self_pickup',
            candidates: [{ agentId, provider: agent.provider || null, successRate: null, decayedRate: null }],
            constraintsApplied: [],
            weights: [],
            roll: null,
            traceId: dispatchTraceId,
          });
        }

        // Snapshot task state before dispatch — used to rollback on provider errors
        const preDispatchSnapshot = taskManager.snapshotTaskState?.(projectId, taskId) || null;

        // ── Session continuation, per (agent, task, model) ──────────────
        //
        // Decide here, render in buildArgs. A harness whose continuation
        // strategy is not 'session-id-provided' ignores both fields entirely,
        // so this is inert for every harness that has not been wired.
        //
        // GATES, in the order they can disqualify a resume:
        //  1. contextConfig.resume must be enabled for this project (opt-in).
        //  2. NEVER for a verbatim campaign. Verbatim exists to give a clean
        //     one-shot prompt for 1:1 A/B parity; carrying prior context in
        //     would silently invalidate the comparison while leaving the
        //     numbers looking plausible. Highest-consequence gate here.
        //  3. The prior session's RESOLVED MODEL must match the model about to
        //     run. Replaying one model's history on another is not a resume.
        //  4. A prior session id must exist. Absent means first dispatch of the
        //     series -- mint a fresh one.
        // Any failure falls back to a NEW id, i.e. a cold prompt, which is
        // exactly today's behaviour. The fallback is safe by construction.
        const resumeCfg = stateManager.getProjectContextConfig?.(projectId)?.resume;
        const priorDispatch = subtask.meta?.lastDispatch || null;
        const dispatchPermissionsKey = canBypass ? 'bypass' : 'standard';
        const dispatchExecMode = isVerbatim ? 'verbatim' : (worktreeInfo.enabled ? 'worktree' : 'shared');
        const suggestedRole = typeof subtask.suggestedRole === 'string' ? subtask.suggestedRole.trim().toLowerCase() : null;
        const isCheckerSubtask = Boolean(
          subtask.meta?.auditTask
          || suggestedRole === 'checker'
          || suggestedRole === 'reviewer'
        );
        const canResumeSession = shouldResumeSession({
          resumeEnabled: resumeCfg?.enabled,
          isVerbatim,
          priorDispatch,
          model: agent.model,
          maxAgeHours: resumeCfg?.maxAgeHours,
          projectId,
          agentId,
          workspace: execWorkingDir,
          permissions: dispatchPermissionsKey,
          executionMode: dispatchExecMode,
          role: suggestedRole === 'council' ? 'council' : agent.role || suggestedRole || null,
          isChecker: isCheckerSubtask,
        });
        const sessionId = canResumeSession ? priorDispatch.sessionId : randomUUID();

        const checkOwnedFence = () => executionContract.verifyPersistedOwnership({
          taskManager, projectId, taskId, subtaskId: subtask.id,
          attemptId: attempt.attemptId, fenceToken: attempt.fenceToken, agentId,
        });
        const currentClaim = taskManager.getTask(projectId, taskId)?.subtasks?.find(item => item.id === subtask.id);
        const failedRun = { agentId, claimedAt: currentClaim?.claimedAt, claimToken: currentClaim?.claimToken };
        const markerContext = {
          taskManager, stateManager, projectId, taskId, subtask, agentId, agent, agents,
          failedRun, signal: attempt.signal, continuationLeaseMs: leaseTimeoutMs,
          policy: loadEscalationPolicy(stateManager, projectId),
          providerRouteAllowed: candidate =>
            rosterAllowsAgentAnyRole(stateManager.getProject(projectId)?.agents, candidate.id, candidate) &&
            providerRouteAllowed(stateManager, projectId, candidate, 'autonomous'),
          isPaused: isAgentPaused,
          isPaceAllowed: candidate => {
            if (isLocalInference(candidate)) return true;
            const pace = isPaceAllowed(candidate.provider, candidate.model, { agent: candidate, intent: 'autonomous' });
            return typeof pace === 'boolean' ? pace : pace?.allowed !== false;
          },
          isCoolingDown: candidate => Boolean(isAgentCoolingDown?.(candidate.id)),
          isCircuitOpen: candidate => Boolean(circuitBreaker?.peekProviderWait?.(breakerKeyForAgent(candidate))
            || circuitBreaker?.peekProviderWait?.(breakerProviderForAgent(candidate))
            || circuitBreaker?.canAgentRequest?.(candidate.id) === false),
        };
        const resumeAdvice = advice => `\n\n=== Read-only consultant advice ===\n${JSON.stringify(advice)}\nEvaluate this advice and continue your assigned subtask.`;
        const loadedSteering = isVerbatim
          ? null
          : loadSteeringContext(workingDir, projectId, {
              campaignId: task.campaignId || null,
              taskId,
            });
        const steering = {
          block: typeof loadedSteering?.block === 'string' ? loadedSteering.block : '',
          rev: steeringRevFrom(loadedSteering) ?? 0,
          directives: Array.isArray(loadedSteering?.directives) ? loadedSteering.directives : [],
          store: loadedSteering?.store ?? null,
        };
        const steeringRedispatch = !isVerbatim && Boolean(subtask.meta?.steeringRedispatch);
        let steeringFileWritten = false;
        if (!isVerbatim && steering.block && worktreeInfo.enabled && worktreeInfo.worktreePath && existsSync(worktreeInfo.worktreePath)) {
          try {
            excludeAndWriteSteeringFile({
              projectDir: workingDir,
              worktreePath: worktreeInfo.worktreePath,
              block: steering.block,
            });
            steeringFileWritten = true;
          } catch (err) {
            log.warn('Failed to write .synapse-steering.md', {
              projectId, taskId, subtaskId: subtask.id, error: err.message,
            });
          }
        }
        if (!isVerbatim) agent.steeringRev = steeringRevFrom(steering);
        const withSteering = (prompt) => (isVerbatim ? prompt : prependSteeringBlock(prompt, steering.block));
        let executionPrompt = withSteering(consultResumeExecutionPrompt(taskContext, worktreeInfo, { verbatim: isVerbatim }));
        if (!isVerbatim && subtask.meta?.pendingConsult?.response) {
          executionPrompt = withSteering(consultResumeExecutionPrompt(taskContext, worktreeInfo, {
            verbatim: isVerbatim,
            advice: resumeAdvice(subtask.meta.pendingConsult.response),
          }));
        }
        const acknowledgePromptSteering = () => {
          if (isVerbatim || !steering.store || steering.directives.length === 0) return;
          const method = executionAckMethod({
            redispatch: steeringRedispatch,
            fileWritten: steeringFileWritten,
          });
          try {
            for (const directive of steering.directives) {
              const had = steeringReceiptExists(directive, agentId, subtask.id, directive.rev);
              const updated = steering.store.acknowledge({
                projectId,
                id: directive.id,
                agentId,
                subtaskId: subtask.id,
                rev: directive.rev,
                method,
              });
              if (had || !steeringReceiptExists(updated, agentId, subtask.id, directive.rev)) continue;
              auditSteeringAction({
                status: 'acknowledged',
                directive: updated || directive,
                agentId,
                subtaskId: subtask.id,
                taskId,
                campaignId: task.campaignId || null,
                method,
              });
            }
          } catch (err) {
            log.warn('Steering acknowledgement failed', {
              projectId, taskId, subtaskId: subtask.id, error: err.message,
            });
          }
        };
        if (!isVerbatim && hasRestartResumeMarker) {
          const resumeApplied = resumeResult
            ? resumeResult.applied === true
            : Boolean(
              worktreeInfo.enabled
              && worktreeInfo.reason === 'steering_redispatch'
              && (subtask.meta?.resumedFromRestart || subtask.meta?.resumedFromTimeout)
              && !subtask.meta?.resumeConflict
            );
          const resumedSection = buildResumedPromptSection({
            resumeBranch: subtask.meta?.resumeBranch || null,
            resumeHeadSha: subtask.meta?.resumeHeadSha || null,
            resumeChangedFiles: Array.isArray(subtask.meta?.resumeChangedFiles) ? subtask.meta.resumeChangedFiles : [],
            conflict: resumeResult?.conflict ? resumeResult : (subtask.meta?.resumeConflict || null),
            mode: resumeResult?.mode || null,
            diffCommand: resumeResult?.diffCommand || subtask.meta?.resumeConflict?.diffCommand || null,
            applied: resumeApplied,
            cause: subtask.meta?.resumeCause || null,
            priorConflict: subtask.meta?.priorResumeConflict || null,
          });
          executionPrompt = `${resumedSection}\n\n${executionPrompt}`;
        }
        if (!isVerbatim && typeof subtask.meta?.lastPreservationBranch === 'string') {
          const branch = subtask.meta.lastPreservationBranch.trim();
          let branchExists = false;
          if (/^synapse\/preserved-[0-9a-f]{7,64}$/.test(branch) && workingDir) {
            try {
              execFileSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], {
                cwd: workingDir, stdio: 'ignore',
              });
              branchExists = true;
            } catch { branchExists = false; }
          }
          if (branchExists) {
            const preservedFilesList = Array.isArray(subtask.meta.lastPreservedFiles) && subtask.meta.lastPreservedFiles.length
              ? ' (modified files: ' + subtask.meta.lastPreservedFiles.slice(0, 12).map(f => JSON.stringify(String(f))).join(', ') + ')'
              : '';
            if (subtask.meta?.mergeConflict === true) {
              executionPrompt += '\n\n=== Merge Conflict Recovery ===\nA previous attempt finished committing work onto branch ' + branch + preservedFilesList + ', but integrating it into the target branch hit a merge conflict. Inspect `git log -n 3 ' + branch + '` and `git diff HEAD...' + branch + '`, then rebase or merge the finished commit from ' + branch + ' (`git cherry-pick ' + branch + '` or `git merge ' + branch + '`), resolve any merge conflicts, verify your changes, and do NOT rewrite the work from scratch.';
            } else {
              executionPrompt += '\n\n=== Salvaged Partial Work ===\nA previous attempt timed out after writing partial edits and salvaged them onto branch ' + branch + preservedFilesList + '. Inspect `git log -n 3 ' + branch + '` and `git diff HEAD...' + branch + '` and build on that progress instead of rewriting from scratch.'
                + (resumeResult?.applied ? ' Those edits are already applied in this checkout; do not merge or cherry-pick that branch again.' : '');
            }
          }
        }
        if (!isVerbatim && typeof subtask.meta?.noOpGuardDiagnostic === 'string' && subtask.meta.noOpGuardDiagnostic.trim()) {
          executionPrompt += `\n\n${buildNoOpRetryPromptSection(subtask.meta.noOpGuardDiagnostic, worktreeInfo)}`;
        }
        let resumedAfterConsult = false;
        let rawResponse;
        let response;
        activeRawSendPromise = null;
        retainWorktreeOnExit = reusedSelfHealWorktree;
        retainSubtaskBranchOnExit = reusedSelfHealWorktree;
        let sendReleased = false;
        let releaseSend;
        seekFlight = {
          attemptId: attempt.attemptId,
          cookieToken,
          pending: null,
          committed: false,
          deferredCommit: false,
          settled: false,
          result: null,
          interruptOwnsCommit: false,
          sendPromise: null,
          exitedWithoutChild: false,
          sendStarted: new Promise(resolve => { releaseSend = resolve; }),
          releaseSend: (promise) => {
            if (sendReleased) return;
            sendReleased = true;
            if (promise) seekFlight.sendPromise = promise;
            // Resolve a plain flag. Resolving with the send promise would make
            // sendStarted adopt its rejection and surface an unhandled abort.
            releaseSend(promise ? 'started' : 'none');
          },
        };
        seekFlights.set(attempt.attemptId, seekFlight);
        const awaitSendSettled = async () => {
          if (!activeRawSendPromise) return true;
          const STILL_RUNNING = Symbol('still_running');
          const res = await Promise.race([
            activeRawSendPromise.then(() => 'settled', () => 'settled'),
            new Promise(resolve => setTimeout(() => resolve(STILL_RUNNING), 5500)),
          ]);
          return res !== STILL_RUNNING;
        };
        const discardFencedWorktreeWithSalvage = async (phaseLabel) => {
          if (!worktreeInfo.enabled) return;
          await reapAttemptProcessesSafely({
            attemptId: attempt.attemptId,
            worktreePath: worktreeInfo.worktreePath,
            phase: 'pre_fence_discard',
            excludeAttemptId: attempt.attemptId,
          });
          let salvage = null;
          const wtState = inspectWorktreeChanges(workingDir, worktreeInfo.worktreePath, worktreeInfo.baseSha);
          if (wtState.hasCommitsAhead || wtState.isDirty || wtState.checkFailed) {
            try {
              salvage = preserveTimeoutWorktree({
                projectDir: workingDir,
                worktreePath: worktreeInfo.worktreePath,
                subtaskBranch: worktreeInfo.subtaskBranch,
                baseSha: wtState.effectiveBaseSha || worktreeInfo.baseSha,
                subtaskId: subtask.id,
                dirName: worktreeInfo.dirName || subtask.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
              });
              retainWorktreeOnExit = reusedSelfHealWorktree || Boolean(salvage?.mustRetainWorktree);
              retainSubtaskBranchOnExit = reusedSelfHealWorktree || Boolean(salvage?.mustRetainBranch);
              if (salvage?.preserved) {
                log.warn('Preserved worktree edits/commits before fence-loss discard', {
                  projectId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId, agentId,
                  phase: phaseLabel,
                  preservationBranch: salvage.preservationBranch,
                  headSha: salvage.headSha,
                  salvagedUncommitted: salvage.salvagedUncommitted,
                });
              } else if (salvage?.mustRetainWorktree || salvage?.mustRetainBranch) {
                log.warn('Retaining fence-loss worktree/branch fail-closed after incomplete salvage', {
                  projectId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId, agentId,
                  phase: phaseLabel,
                  mustRetainWorktree: salvage.mustRetainWorktree,
                  mustRetainBranch: salvage.mustRetainBranch,
                  blockedPaths: salvage.blockedPaths || [],
                });
              }
            } catch (salvErr) {
              retainWorktreeOnExit = true;
              retainSubtaskBranchOnExit = true;
              recordRetainedWorktree({
                projectDir: workingDir,
                worktreePath: worktreeInfo.worktreePath,
                assignedBranch: worktreeInfo.subtaskBranch,
                reason: 'fence_loss_salvage_exception',
              });
              log.warn('Failed to salvage worktree on fence loss — retaining fail-closed', {
                projectId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId,
                phase: phaseLabel, error: salvErr.message,
              });
            }
          }
          if (!retainWorktreeOnExit && !salvage?.mustRetainWorktree) {
            try {
              await discardSubtaskWorktreeLocked({
                projectDir: workingDir,
                worktreePath: worktreeInfo.worktreePath,
                subtaskBranch: retainSubtaskBranchOnExit ? null : worktreeInfo.subtaskBranch,
                dirName: worktreeInfo.dirName || subtask.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
              });
            } catch { /* best-effort */ }
            await reapAttemptProcessesSafely({
              attemptId: attempt.attemptId,
              worktreePath: worktreeInfo.worktreePath,
              phase: 'post_fence_discard',
              excludeAttemptId: attempt.attemptId,
            });
          }
        };
        enteredExecutionLoop = true;
        const firstDispatchAt = Date.now();
        try {
          for (let turn = 0; ; turn++) {
            seekFlight.integrating = false;
            // Keep the attempt and its worktree alive across a read-only consult.
            agentCookies.touchPreparing?.(agentId);
            agentCookies.markDispatchStarted(agentId, { timeoutMs: isVerbatim ? timeout : effectiveMaxLifetimeMs });
            executionContract.markProcessRunning(attempt.attemptId);
            let activeWatchdog = null;
            const useWatchdog = !isVerbatim && (Boolean(configuredHardCeiling) || (Number.isFinite(Number(rawInactivity)) && Number(rawInactivity) > 0));
            const outerCheckWorktree = (useWatchdog && worktreeInfo.enabled)
              ? createWorktreeActivityChecker(execWorkingDir)
              : null;
            const innerCheckWorktree = (useWatchdog && worktreeInfo.enabled)
              ? createWorktreeActivityChecker(execWorkingDir)
              : null;
            // The emergency bound covers the whole attempt, not each consult turn.
            const turnBoundMs = runBounds.renewable
              ? Math.max(60_000, runBounds.boundMs - (Date.now() - firstDispatchAt))
              : hardCeilingMs;
            const renewable = useWatchdog && runBounds.renewable && hardCeilingMs < turnBoundMs;
            const progress = renewable
              ? createProgressEvidence({
                worktreePath: worktreeInfo.enabled ? execWorkingDir : null,
                windowMs: runBounds.windowMs,
              })
              : null;
            const watchdogOpts = useWatchdog ? {
              inactivityTimeoutMs,
              hardCeilingMs: turnBoundMs,
              checkpointMs: renewable ? hardCeilingMs : null,
              checkpointWindowMs: runBounds.windowMs,
              progress,
              onCheckpoint: (decision) => {
                if (decision.renew) renewActiveLease({ force: true });
                // Reason codes and counts only: never output, paths or prompts.
                const record = {
                  subtaskId: subtask.id, attemptId: attempt.attemptId,
                  decision: decision.renew ? 'renewed' : 'stopped', reason: decision.reason,
                  elapsedMs: decision.elapsedMs, renewals: decision.renewals, emergencyMs: decision.emergencyMs,
                };
                log.info('Execution progress checkpoint', { projectId, taskId, agentId, ...record });
                if (eventBus) {
                  emitTelemetry(eventBus, 'subtask_progress_checkpoint', {
                    agentId, taskId, projectId, phase: 'subtask_lifecycle', payload: record,
                  });
                }
              },
              checkActivity: outerCheckWorktree,
              onProgress: () => renewActiveLease(),
              onWatchdog: (wd) => { activeWatchdog = wd; },
            } : null;
            const sendAbort = new AbortController();
            const onAttemptAbort = () => {
              try { sendAbort.abort(attempt.signal.reason); } catch { /* already aborted */ }
            };
            if (attempt.signal) {
              if (attempt.signal.aborted) {
                onAttemptAbort();
              } else {
                attempt.signal.addEventListener('abort', onAttemptAbort, { once: true });
              }
            }
            const sendMaxTimeSec = isVerbatim
              ? null
              : Math.max(1, Math.ceil((useWatchdog ? turnBoundMs : timeout) / 1000));
            let innerSendPromise = null;
            let rawSendPromise;
            try {
              innerSendPromise = agent.send(executionPrompt, execWorkingDir, {
                maxTurns,
                bypassPermissions: canBypass,
                maxLifetimeMs: effectiveMaxLifetimeMs,
                sessionId: resumedAfterConsult ? null : sessionId,
                resumeSession: !resumedAfterConsult && canResumeSession,
                signal: sendAbort.signal,
                attemptId: attempt.attemptId,
                timeoutMs: isVerbatim ? null : (agentConfiguredTimeout || timeout),
                inactivityTimeoutMs: useWatchdog ? inactivityTimeoutMs : null,
                hardCeilingMs: useWatchdog ? turnBoundMs : null,
                renewable,
                maxTime: sendMaxTimeSec,
                checkActivity: innerCheckWorktree,
                onActivity: useWatchdog ? (bytes, chunk, stream) => { activeWatchdog?.touch?.(bytes); progress?.observeOutput(chunk, stream); renewActiveLease(); } : () => renewActiveLease(),
                isVerbatim,
                sandboxLimits: agent._sandboxLimits || null,
              });
              rawSendPromise = Promise.resolve(innerSendPromise);
            } catch (syncErr) {
              rawSendPromise = Promise.reject(syncErr);
            }
            let abortFired = false;
            const cancelInFlightSend = (reason = 'timeout', cancelErr = null) => {
              if (abortFired) return;
              abortFired = true;
              const abortReason = typeof reason === 'string' ? reason : 'timeout';
              const signalReason = cancelErr ?? (reason instanceof Error ? reason : abortReason);
              try { innerSendPromise?.abort?.(abortReason); }
              catch (abortError) {
                log.warn('Could not abort timed-out agent send', {
                  projectId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId, agentId, error: abortError.message,
                });
              }
              try { sendAbort.abort(signalReason); }
              catch { /* already aborted */ }
            };
            rawSendPromise = rawSendPromise.finally(() => {
              if (attempt.signal) {
                try { attempt.signal.removeEventListener('abort', onAttemptAbort); } catch { /* ignore */ }
              }
              progress?.stop();
              executionContract.markProcessExited(attempt.attemptId);
              agentCookies.markFinalizing?.(agentId, { expectedToken: cookieToken });
              renewActiveLease({ force: true });
              if (attemptSendPromises.get(attempt.attemptId) === rawSendPromise) {
                attemptSendPromises.delete(attempt.attemptId);
              }
            });
            rawSendPromise.abort = (reason = 'abort') => cancelInFlightSend(reason);
            activeRawSendPromise = rawSendPromise;
            attemptSendPromises.set(attempt.attemptId, rawSendPromise);
            seekFlight.sendPromise = rawSendPromise;
            seekFlight.releaseSend(rawSendPromise);
            rawResponse = await withTimeout(
              rawSendPromise,
              useWatchdog ? turnBoundMs : timeout,
              agent.name,
              (timeoutErr) => cancelInFlightSend('timeout', timeoutErr),
              watchdogOpts
            );
            setAgentIdle(thinkingAgents, thinkingKey);

            if (shuttingDown) {
              retainWorktreeOnExit = true;
              retainSubtaskBranchOnExit = true;
              log.info('Shutdown in progress — suppressing post-response mutation and worktree discard', {
                agentId, projectId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId,
              });
              return true;
            }

            if (steeringInterruptOwnsWorktree(handoverKey)) {
              // Abort landed before this turn's outcome. Keep the worktree
              // for the teardown handover; do not treat the reply as success.
              armSteeringHandover();
              return true;
            }

            if (!checkOwnedFence()) {
              log.warn('Fenced stale attempt after agent.send — checking worktree before discard', {
                projectId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId, agentId,
              });
              await discardFencedWorktreeWithSalvage('post_send_fence_loss');
              return true;
            }
            seekFlight.integrating = true;
            acknowledgePromptSteering();
            response = typeof rawResponse === 'string' ? rawResponse
              : (rawResponse?.text != null ? String(rawResponse.text) : String(rawResponse ?? ''));
            if (response.trim() && !isRateLimitResponse(response, { rateLimitRe: RATE_LIMIT_RE })) {
              recordProviderTurn(stateManager, agent, rawResponse, turn ? `${attempt.attemptId}:consult:${turn}` : attempt.attemptId);
            }

            const consultTimeoutMs = (Number(markerContext.policy?.consultTimeoutSec) > 0
              ? Number(markerContext.policy.consultTimeoutSec) * 1000
              : 90_000) + 15_000;
            agentCookies.markConsulting?.(agentId, { timeoutMs: consultTimeoutMs, expectedToken: cookieToken });
            renewActiveLease({ force: true, extendMs: Math.max(leaseTimeoutMs, consultTimeoutMs + 60_000) });
            const consult = await handleConsultOnlyOutput({ ...markerContext, text: response });
            if (!consult) {
              agentCookies.markFinalizing?.(agentId, { expectedToken: cookieToken });
              renewActiveLease({ force: true });
              break;
            }
            if (consult.action === 'stale') return true;
            if (consult.action === 'escalated') {
              addMessage(projectId, channelId, 'System',
                `Subtask escalated after consult to ${consult.toTier}.`, 'system');
              if (dispatchSpan) endSpan(dispatchSpan, { success: false });
              return true;
            }
            if (!checkOwnedFence()) return true;
            if (consult.action === 'resume' && !isAgentPaused(agentId) &&
                markerContext.providerRouteAllowed({ ...agent, id: agentId }) && !isAgentCoolingDown?.(agentId)) {
              executionPrompt = withSteering(consultResumeExecutionPrompt(taskContext, worktreeInfo, {
                verbatim: isVerbatim,
                advice: resumeAdvice(consult.response),
              }));
              resumedAfterConsult = true;
              continue;
            }

            const reason = consult.reason || 'Owner unavailable after consult';
            const retried = taskManager.retrySubtask(projectId, taskId, subtask.id, failedRun);
            if (retried === false && checkOwnedFence()) {
              taskManager.updateSubtask(projectId, taskId, subtask.id, { status: 'failed', error: reason }, 'system');
              parkTaskProviderAttemptsExhausted({
                projectId, taskId, subtaskId: subtask.id, channelId, title: task.title,
                agentProvider, errorMessage: reason,
                targets: findEscalationTargets(projectId, subtask, agentId, agentProvider),
              });
            }
            addMessage(projectId, channelId, 'System', `Consult blocked: ${reason}.`, 'system');
            if (dispatchSpan) endSpan(dispatchSpan, { success: false });
            return true;
          }

          // Persist a dispatch preview on the subtask so an operator can see
          // WHAT the agent was asked and answered when a subtask later fails
          // (previously only a terse error string survived). Truncated: this
          // is a debugging breadcrumb, not an archive.
          try {
            const stStatus = subtask?.status;
            const stripPreviews = stStatus === 'done' || stStatus === 'cancelled';
            const previewCap = stStatus === 'failed' ? FAILED_DISPATCH_PREVIEW_MAX_CHARS : 4000;
            taskManager.updateSubtask(projectId, taskId, subtask.id, {
              meta: {
                lastDispatch: {
                  agentId,
                  at: new Date().toISOString(),
                  ...(stripPreviews ? {} : {
                    promptPreview: String(executionPrompt || '').slice(0, previewCap),
                    responsePreview: String(response || '').slice(0, previewCap),
                  }),
                  // Harness session identifier and the model that produced it.
                  //
                  // Recorded so a later dispatch in the same task series can
                  // resume that session instead of starting cold (#82 step 2).
                  // Storing them HERE rather than in a new store because this
                  // write already runs on every successful task dispatch and is
                  // already located by (projectId, taskId, subtask.id) and
                  // stamped with agentId -- which is the whole key. taskId is
                  // not in scope in agent-interaction.js at all, so this is the
                  // only dispatch path where the key actually exists.
                  //
                  // The model is the RESOLVED one reported by the harness, not
                  // the configured name, and it is stored because resuming a
                  // session whose history was produced by a different model is
                  // not a resume -- step 3 must invalidate on a mismatch.
                  //
                  // rawResponse is a plain string for some agents (normalised
                  // two lines above), hence the optional access rather than a
                  // destructure. Null simply means "no session to resume",
                  // which every harness with continuation:'none' will report.
                  // Prefer what the harness reported; fall back to the id WE
                  // supplied. For 'session-id-provided' harnesses the harness
                  // prints nothing parseable, so without this fallback the id
                  // we just minted would be lost and every dispatch would look
                  // like a first dispatch -- resume would never fire.
                  sessionId: (typeof rawResponse === 'object' && rawResponse && rawResponse.sessionId)
                    ? rawResponse.sessionId
                    : (resumedAfterConsult ? null : sessionId),
                  model: (typeof rawResponse === 'object' && rawResponse) ? (rawResponse.model ?? null) : (agent?.model ?? null),
                  projectId,
                  workspace: execWorkingDir,
                  permissions: dispatchPermissionsKey,
                  executionMode: dispatchExecMode,
                },
              },
            }, 'system');
            const returnedSid = (typeof rawResponse === 'object' && rawResponse && rawResponse.sessionId)
              ? rawResponse.sessionId
              : null;
            const recordedSid = returnedSid || (resumedAfterConsult ? null : sessionId);
            // Phase 1B.2: Emit ONE post-dispatch context_channel_used event reflecting confirmed outcome:
            // 'resume' only when resume was requested AND the harness did not mint a different sessionId;
            // otherwise 'memory' if agent memory was injected into taskContext, else 'cold'.
            const actuallyResumed = Boolean(!resumedAfterConsult && canResumeSession && priorDispatch?.sessionId && (!returnedSid || returnedSid === priorDispatch.sessionId));
            const memoryWasInjected = Boolean(taskContextMeta.memoryInjected);
            const confirmedChannel = actuallyResumed ? 'resume' : (memoryWasInjected ? 'memory' : 'cold');
            publishContextChannelUsed({ timelineStore, eventBus }, {
              channel: confirmedChannel,
              projectId,
              agentId,
              taskId,
              subtaskId: subtask.id,
              sessionId: actuallyResumed ? recordedSid : null,
              timestamp: new Date().toISOString(),
            }, { projectId, taskId, agentId, campaignId: task.campaignId || null });
            if (PROJECT_DIR && recordedSid) {
              const sessFile = resolveHarnessSessionFile(agent.harness || agent.provider, recordedSid, {
                sessionFilePath: (typeof rawResponse === 'object' && rawResponse) ? rawResponse.sessionFilePath : null,
              });
              if (sessFile) {
                recordAttributedSession({
                  ledgerPath: join(PROJECT_DIR, '.synapse', 'session-ledger.jsonl'),
                  sessionId: recordedSid,
                  harness: agent.harness || agent.provider || 'unknown',
                  absPath: sessFile,
                  projectId,
                });
              }
            }
          } catch { /* preview & session attribution are best-effort; never block the dispatch path */ }

          if (dispatchSpan) {
            const durationMs = Date.now() - dispatchStartTime;
            dispatchSpan.setAttribute('durationMs', durationMs);
            dispatchSpan.setAttribute('success', true);
            endSpan(dispatchSpan, { success: true });

            // Record provider latency for scorecard integration
            providerMetricsStore.recordProviderLatency({
              provider: agentProvider,
              latencyMs: durationMs,
              dispatchId: dispatchTraceId || subtask.id,
              agentId,
              campaignId: task.campaignId || null,
              cbState: circuitBreaker?.getState?.(agentBreakerProvider) || 'UNKNOWN',
              success: true,
            });
          }

          if (response && response.trim()) {
            // Model-not-found is a config error, not a rate limit.
            // Before failing/requeueing a non-reviewer subtask on an exit-0 text
            // classifier match, check whether the worktree already has commits
            // ahead of baseSha — committed work proves the model worked.
            const modelNotFoundMatch = Boolean(MODEL_NOT_FOUND_RE && isModelNotFoundResponse(response, { modelNotFoundRe: MODEL_NOT_FOUND_RE }));
            const rateLimitMatch = !modelNotFoundMatch && isRateLimitResponse(response, { rateLimitRe: RATE_LIMIT_RE });
            let bypassClassifierFailure = false;
            if ((modelNotFoundMatch || rateLimitMatch) && !isReviewerSubtask(subtask) && worktreeInfo.enabled) {
              const wtCheck = inspectWorktreeChanges(workingDir, worktreeInfo.worktreePath, worktreeInfo.baseSha);
              if (wtCheck?.hasCommitsAhead) {
                bypassClassifierFailure = true;
                log.warn('Bypassing exit-0 classifier failure — worktree already has committed work ahead of baseSha', {
                  projectId,
                  taskId,
                  subtaskId: subtask.id,
                  agentId,
                  classifier: modelNotFoundMatch ? 'model_not_found' : 'rate_limit',
                  headSha: wtCheck.headSha,
                  baseSha: wtCheck.effectiveBaseSha,
                  checkFailed: wtCheck.checkFailed,
                });
              }
            }

            // Model-not-found is a config error, not a rate limit
            if (modelNotFoundMatch && !bypassClassifierFailure) {
              log.error('Agent model not found during execution — config error', { taskId, agentId });
              if (circuitBreaker) circuitBreaker.recordFailure(agentBreakerProvider, null, 'auth_error');
              if (dispatchSpan) {
                const durationMs = Date.now() - dispatchStartTime;
                dispatchSpan.setAttribute('durationMs', durationMs);
                dispatchSpan.setAttribute('success', false);
                dispatchSpan.setAttribute('errorCategory', 'model_not_found');
                endSpan(dispatchSpan, { success: false });

                // Record provider latency for failed dispatch
                providerMetricsStore.recordProviderLatency({
                  provider: agentProvider,
                  latencyMs: durationMs,
                  dispatchId: dispatchTraceId || subtask.id,
                  agentId,
                  campaignId: task.campaignId || null,
                  cbState: circuitBreaker?.getState?.(agentBreakerProvider) || 'UNKNOWN',
                  success: false,
                });
              }
              taskManager.updateSubtask(projectId, taskId, subtask.id,
                { status: 'failed', error: `Model not found (${agentId} — check agent config)` }, agentId);
              return true;
            }

            // Rate limit detection (exit-0 stdout guarded against prose false positives)
            if (rateLimitMatch && !bypassClassifierFailure) {
              const mins = setAgentCooldown(agentId, response);
              if (circuitBreaker) circuitBreaker.recordFailure(breakerKeyForAgent(agent, agentProvider), null, 'rate_limit');
              // Record infra failure (rate_limit is infrastructure, not quality)
              if (performanceStore) {
                const durationMs = Date.now() - dispatchStartTime;
                performanceStore.updateAgentPerformance(agentId, subtask.suggestedRole || 'implementer', false, durationMs, task.campaignId || null, 'rate_limit');
              }
              if (dispatchSpan) {
                const durationMs = Date.now() - dispatchStartTime;
                dispatchSpan.setAttribute('durationMs', durationMs);
                dispatchSpan.setAttribute('success', false);
                dispatchSpan.setAttribute('errorCategory', 'rate_limit');
                dispatchSpan.setAttribute('cooldownMinutes', mins);
                endSpan(dispatchSpan, { success: false });

                // Record provider latency for rate-limited dispatch
                providerMetricsStore.recordProviderLatency({
                  provider: agentProvider,
                  latencyMs: durationMs,
                  dispatchId: dispatchTraceId || subtask.id,
                  agentId,
                  campaignId: task.campaignId || null,
                  cbState: circuitBreaker?.getState?.(agentBreakerProvider) || 'UNKNOWN',
                  success: false,
                });
              }
              taskManager.updateSubtask(projectId, taskId, subtask.id,
                { status: 'failed', error: `Rate limited (${agentId}, ${mins}m cooldown)` }, agentId);
              if (eventBus) {
                emitTelemetry(eventBus, 'subtask_failed', {
                  agentId, taskId, projectId, phase: 'subtask_lifecycle',
                  payload: { subtaskId: subtask.id, subtaskText: subtask.text, complexity: subtask.complexity || 'medium', status: 'failed', error: `Rate limited (${mins}m cooldown)`, requeued: true },
                });
              }
              taskManager.updateSubtask(projectId, taskId, subtask.id,
                { status: 'queued', error: `Requeued after ${agentId} rate limit` }, 'system');
              addMessage(projectId, channelId, 'System',
                `Subtask requeued: "${subtask.text}" \u2014 @${agentId} hit rate limit (${mins}m cooldown)`, 'system');
              return true;
            }

            if (response.includes('SYNAPSE_CONSULT') || response.includes('SYNAPSE_ESCALATE')) {
              const marked = applyAgentOutputMarkers({ ...markerContext, text: response });
              if (marked.handled) response = marked.text;
              if (marked.escalated) {
                addMessage(projectId, channelId, 'System',
                  `Subtask escalated by @${agentId} to ${marked.toTier || 'the next tier'}`, 'system');
                return true;
              }
            }

            // Record the agent's response (coerce to string — ResponseObject causes [object Object] in UI)
            addMessage(projectId, channelId, agent.name, String(response), 'message', { model: agent.model });

            // Phase 1A (Finding #1): Verify BOTH in-memory fence AND persisted ownership before integrating or completing
            if (!checkOwnedFence()) {
              // Steering interrupt already cancelled this fence. The worktree
              // is being handed to the redispatch — do not discard it here.
              if (shuttingDown || steeringInterruptOwnsWorktree({
                attemptId: attempt.attemptId, projectId, taskId, subtaskId: subtask.id,
              })) {
                retainWorktreeOnExit = true;
                retainSubtaskBranchOnExit = true;
              } else {
                await discardFencedWorktreeWithSalvage('pre_integration_fence_loss');
              }
              return true;
            }
            let wtIntegration = null;
            if (worktreeInfo.enabled && reusedSelfHealWorktree) {
              // Self-heal repair worktree stays isolated on remediation.subtaskBranch
              // until independent cross-provider review + canary/operator approval (A10/A11/D06).
              retainWorktreeOnExit = true;
              retainSubtaskBranchOnExit = true;
              wtIntegration = finalizeSelfHealWorktreeOnBranch({
                projectDir: workingDir,
                worktreePath: worktreeInfo.worktreePath,
                subtaskBranch: worktreeInfo.subtaskBranch,
                baseSha: worktreeInfo.baseSha,
                commitMessage: `fix(${projectId}): self-heal subtask ${subtask.id} by @${agentId}`,
              });
              if (!wtIntegration.ok) {
                const recoveryMeta = {
                  worktreePath: worktreeInfo.worktreePath,
                  subtaskBranch: worktreeInfo.subtaskBranch,
                  transitionReason: `worktree_failed: ${wtIntegration.error}`,
                  worktreeFailureReason: wtIntegration.error || 'worktree_failed',
                };
                log.warn('Self-heal repair worktree finalization failed — retaining worktree for inspection', {
                  projectId, taskId, subtaskId: subtask.id, agentId,
                  branchDrift: Boolean(wtIntegration.branchDrift),
                  secretBlocked: Boolean(wtIntegration.secretBlocked),
                  vaultGuardBlocked: Boolean(wtIntegration.vaultGuardBlocked),
                  error: wtIntegration.error,
                });
                addMessage(projectId, channelId, 'System',
                  `Self-heal repair worktree finalization failed: ${wtIntegration.error}`, 'system');
                const stillOwned = checkOwnedFence();
                finishAttemptOnce('worktree_failed');
                if (!stillOwned) return true;
                const requeueOutcome = applyNonPunitiveSubtaskRequeue(projectId, taskId, subtask.id, subtask, {
                  ...recoveryMeta,
                  kind: 'crash',
                  interruptedByShutdown: false,
                  expectedAttemptId: attempt.attemptId,
                  expectedFenceToken: attempt.fenceToken,
                });
                if (requeueOutcome?.outcome === 'stale' || requeueOutcome?.outcome === 'terminal' || requeueOutcome?.outcome === 'missing') {
                  return true;
                }
                try {
                  taskManager.updateSubtask(projectId, taskId, subtask.id, {
                    meta: recoveryMeta,
                    ...(requeueOutcome?.parked ? {} : { error: recoveryMeta.transitionReason }),
                  }, 'system');
                } catch { /* non-blocking metadata persistence */ }
                return true;
              }
            } else if (worktreeInfo.enabled) {
              wtIntegration = await integrateSubtaskWorktree({
                projectDir: workingDir,
                worktreePath: worktreeInfo.worktreePath,
                subtaskBranch: worktreeInfo.subtaskBranch,
                campaignBranch: worktreeInfo.baseBranch,
                attemptId: attempt.attemptId,
                checkFence: checkOwnedFence,
                commitMessage: `feat(${projectId}): subtask ${subtask.id} by @${agentId}`,
                repoConfig: stateManager?.getProjectRepoConfig?.(projectId),
                dirName: worktreeInfo.dirName || subtask.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
              });
              if (!wtIntegration.ok) {
                if (wtIntegration.fenced) {
                  if (!wtIntegration.preserved) {
                    retainWorktreeOnExit = true;
                    retainSubtaskBranchOnExit = true;
                  }
                  return true;
                }
                if (wtIntegration.conflict || wtIntegration.branchDrift) {
                  const outcome = handleNonPunitiveIntegrationBlock({
                    projectId,
                    taskId,
                    subtask,
                    agentId,
                    channelId,
                    attemptId: attempt.attemptId,
                    wtIntegration,
                  });
                  if (outcome.retainWorktree) retainWorktreeOnExit = true;
                  if (outcome.retainSubtaskBranch) retainSubtaskBranchOnExit = true;
                  return true;
                }
                const preserved = wtIntegration.preserved === true;
                const retainOnFailure = !preserved;
                const shouldRecordRetainedPaths = retainOnFailure && wtIntegration.retained !== false;
                if (retainOnFailure) {
                  retainWorktreeOnExit = true;
                  retainSubtaskBranchOnExit = true;
                }
                const preservationBranch = wtIntegration.preservationBranch || null;
                const preservationSha = wtIntegration.preparedCommitSha || wtIntegration.headSha || null;
                const preservedFiles = !wtIntegration.deletionBlocked
                  && !wtIntegration.vaultGuardBlocked
                  && Array.isArray(wtIntegration.changedFiles)
                  && wtIntegration.changedFiles.length
                  ? wtIntegration.changedFiles.slice(0, 50)
                  : null;
                const transitionReason = wtIntegration.error
                  ? `worktree_failed: ${wtIntegration.error}`
                  : 'worktree_failed';
                const recoveryMeta = {
                  ...(preservationBranch ? { lastPreservationBranch: preservationBranch } : {}),
                  ...(preservationSha ? { lastPreservationSha: preservationSha } : {}),
                  ...(preservedFiles ? { lastPreservedFiles: preservedFiles } : {}),
                  ...(shouldRecordRetainedPaths && (subtask.meta?.worktreePath || worktreeInfo.worktreePath)
                    ? { worktreePath: subtask.meta?.worktreePath ?? worktreeInfo.worktreePath }
                    : {}),
                  ...(shouldRecordRetainedPaths && (subtask.meta?.subtaskBranch || worktreeInfo.subtaskBranch)
                    ? { subtaskBranch: subtask.meta?.subtaskBranch ?? worktreeInfo.subtaskBranch }
                    : {}),
                  transitionReason,
                  worktreeFailureReason: wtIntegration.error || 'worktree_failed',
                };
                log.warn('Worktree integration failed — preserving/retaining work instead of discarding', {
                  projectId,
                  taskId,
                  subtaskId: subtask.id,
                  agentId,
                  preserved,
                  retained: wtIntegration.retained ?? retainOnFailure,
                  preservationBranch,
                  preservationSha,
                  error: wtIntegration.error,
                  transitionReason,
                });
                addMessage(projectId, channelId, 'System',
                  `Subtask worktree integration failed: ${wtIntegration.error || 'Subtask worktree integration failed'}`, 'system');
                const stillOwned = checkOwnedFence();
                finishAttemptOnce('worktree_failed');
                if (!stillOwned) {
                  log.warn('Skipping worktree_failed requeue — attempt fence lost', {
                    projectId,
                    taskId,
                    subtaskId: subtask.id,
                    attemptId: attempt.attemptId,
                    agentId,
                  });
                  return true;
                }
                const requeueOutcome = applyNonPunitiveSubtaskRequeue(projectId, taskId, subtask.id, subtask, {
                  ...recoveryMeta,
                  kind: 'crash',
                  interruptedByShutdown: false,
                  expectedAttemptId: attempt.attemptId,
                  expectedFenceToken: attempt.fenceToken,
                });
                if (requeueOutcome?.outcome === 'stale' || requeueOutcome?.outcome === 'terminal' || requeueOutcome?.outcome === 'missing') {
                  log.warn('Skipping worktree_failed metadata write — subtask no longer owned or task terminal', {
                    projectId,
                    taskId,
                    subtaskId: subtask.id,
                    attemptId: attempt.attemptId,
                    agentId,
                    outcome: requeueOutcome.outcome,
                  });
                  return true;
                }
                if (requeueOutcome?.parked) {
                  log.warn('Non-conflict worktree_failed hit crash resume cap — parked in awaiting_operator', {
                    projectId,
                    taskId,
                    subtaskId: subtask.id,
                    attemptId: attempt.attemptId,
                    agentId,
                    reason: requeueOutcome.reason,
                    crashResumeCount: requeueOutcome.crashResumeCount,
                  });
                }
                try {
                  taskManager.updateSubtask(projectId, taskId, subtask.id, {
                    meta: recoveryMeta,
                    ...(requeueOutcome?.parked ? {} : { error: transitionReason }),
                  }, 'system');
                } catch { /* non-blocking metadata persistence */ }
                return true;
              }
              if (!isReviewerSubtask(subtask) && wtIntegration.merged && wtIntegration.postIntegrationHeadSha) {
                recordTaskCandidateCommit(projectId, taskId, wtIntegration.postIntegrationHeadSha);
              }
              if (wtIntegration.merged && wtIntegration.postIntegrationHeadSha && prStore && worktreeInfo.baseBranch) {
                agentCookies.touchFinalizing?.(agentId, { expectedToken: cookieToken });
                renewActiveLease({ force: true });
                try {
                  const prRepoCfg = stateManager?.getProjectRepoConfig?.(projectId);
                  const activeCamp = (task.campaignId && campaignManager)
                    ? campaignManager.getCampaign(projectId, task.campaignId) : null;
                  syncBranchPrAfterCommit({
                    prStore,
                    prRepoCfg,
                    projectId,
                    taskId,
                    campaignId: task.campaignId || null,
                    campaignTitle: activeCamp?.title || null,
                    taskTitle: task.title || null,
                    agentId,
                    agentRole: agent.role || null,
                    sourceBranch: worktreeInfo.baseBranch,
                    workingDir,
                    commitSha: wtIntegration.postIntegrationHeadSha,
                    filesChanged: wtIntegration.changedFiles?.length ?? 0,
                    addMessage,
                    channelId,
                    threadId: task.threadId,
                  });
                } catch (prCommitErr) {
                  log.warn('Failed to open/update PR after worktree integration (non-fatal)', {
                    projectId, branch: worktreeInfo.baseBranch, error: prCommitErr.message,
                  });
                }
              }
            } else if (prStore && baselineHeadSha && execWorkingDir && isGitRepo(execWorkingDir)) {
              try {
                const postHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], {
                  cwd: execWorkingDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
                }).trim() || null;
                const curBranch = getCurrentBranch(execWorkingDir);
                const prRepoCfg = stateManager?.getProjectRepoConfig?.(projectId);
                if (postHeadSha && postHeadSha !== baselineHeadSha && curBranch) {
                  const activeCamp = (task.campaignId && campaignManager)
                    ? campaignManager.getCampaign(projectId, task.campaignId) : null;
                  syncBranchPrAfterCommit({
                    prStore,
                    prRepoCfg,
                    projectId,
                    taskId,
                    campaignId: task.campaignId || null,
                    campaignTitle: activeCamp?.title || null,
                    taskTitle: task.title || null,
                    agentId,
                    agentRole: agent.role || null,
                    sourceBranch: curBranch,
                    workingDir: execWorkingDir,
                    commitSha: postHeadSha,
                    addMessage,
                    channelId,
                    threadId: task.threadId,
                  });
                }
              } catch (nonWtPrErr) {
                log.warn('Failed to sync PR after non-worktree commit (non-fatal)', { error: nonWtPrErr.message });
              }
            }

            // R1 #1: Re-verify persisted + in-memory ownership after awaiting integration before marking done
            if (!checkOwnedFence()) {
              log.warn('Fenced stale attempt after worktree integration — skipping done transition', {
                projectId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId, agentId,
              });
              return true;
            }

            // A consult marker with no remaining work is a blocked attempt, not a finish.
            if (String(response ?? '').includes('SYNAPSE_CONSULT') && !stripSynapseMarkers(response)) {
              addMessage(projectId, channelId, 'System',
                `Consult-only output from @${agentId} did not finish the subtask.`, 'system');
              if (dispatchSpan) endSpan(dispatchSpan, { success: false });
              return true;
            }

            // No-op coding / review-fix guard: refuse to mark a coding or review-fix
            // subtask done when its isolated git worktree produced zero commits and
            // zero file changes, so an unchanged branch is never sent to reviewers.
            const noOpGuard = evaluateNoOpCodingGuard({ task, subtask, worktreeInfo, wtIntegration });
            if (noOpGuard.enforce) {
              const noOpGuardError = buildNoOpCodingGuardError({ guard: noOpGuard, worktreeInfo, subtask });
              const noOpRetryDiagnostic = buildNoOpRetryDiagnostic({ guard: noOpGuard });
              const nextNoOpCount = (Number(subtask.meta?.noOpGuardRetries) || 0) + 1;
              const nowIso = new Date().toISOString();
              const durationMs = Date.now() - dispatchStartTime;

              log.warn('No-op coding guard rejected empty worktree completion', {
                projectId,
                taskId,
                subtaskId: subtask.id,
                agentId,
                kind: noOpGuard.kind,
                reason: noOpGuard.reason,
                subtaskBranch: worktreeInfo?.subtaskBranch || null,
                reviewOf: subtask.meta?.reviewOf || null,
                noOpGuardRetries: nextNoOpCount,
              });

              if (dispatchSpan) {
                dispatchSpan.setAttribute('durationMs', durationMs);
                dispatchSpan.setAttribute('success', false);
                dispatchSpan.setAttribute('errorCategory', 'noop_coding_guard');
                endSpan(dispatchSpan, { success: false });
              }
              if (performanceStore) {
                performanceStore.updateAgentPerformance(
                  agentId,
                  subtask.suggestedRole || 'implementer',
                  false,
                  durationMs,
                  task.campaignId || null,
                  'noop_coding_guard',
                );
              }
              if (scoreboard) {
                const elapsed = Date.now() - (subtask.claimedAt ? new Date(subtask.claimedAt).getTime() : Date.now());
                scoreboard.record(agentId, {
                  success: false,
                  durationMs: elapsed,
                  complexity: subtask.complexity || 'medium',
                  provider: agentProvider,
                });
              }

              finishAttemptOnce('noop_coding_guard');

              const annotateQueuedNoOpRetry = () => {
                if (typeof taskManager._saveWithRetry === 'function') {
                  taskManager._saveWithRetry(projectId, (d) => {
                    const t = d.tasks.find(x => x.id === taskId);
                    const st = t?.subtasks?.find(s => s.id === subtask.id);
                    if (!st || st.status !== 'queued') return d;
                    st.error = noOpGuardError;
                    st.failureReason = 'noop_coding_guard';
                    st.meta = {
                      ...(st.meta || {}),
                      noOpGuardDiagnostic: noOpRetryDiagnostic,
                      noOpGuardRetries: nextNoOpCount,
                      lastNoOpGuardAt: nowIso,
                    };
                    st.updatedAt = nowIso;
                    if (t) t.updatedAt = nowIso;
                    return d;
                  });
                } else {
                  try {
                    taskManager.updateSubtask(projectId, taskId, subtask.id, {
                      error: noOpGuardError,
                      failureReason: 'noop_coding_guard',
                      meta: {
                        noOpGuardDiagnostic: noOpRetryDiagnostic,
                        noOpGuardRetries: nextNoOpCount,
                        lastNoOpGuardAt: nowIso,
                      },
                    }, 'system');
                  } catch { /* non-blocking */ }
                }
              };

              const targets = findEscalationTargets(projectId, subtask, agentId, agentProvider);
              const retried = taskManager.retrySubtask(projectId, taskId, subtask.id, {
                agentId,
                claimedAt: subtask.claimedAt,
                claimToken: activeClaimToken ?? subtask.claimToken,
                attemptId: attempt.attemptId,
                provider: agentProvider,
                error: noOpGuardError,
                reason: 'noop_coding_guard',
              });
              if (retried === 'stale') return true;
              if (retried) {
                annotateQueuedNoOpRetry();
                const subtaskAfterRetry = taskManager.getTask(projectId, taskId)?.subtasks.find(s => s.id === subtask.id);
                const backoffMs = subtaskAfterRetry?.backoffMs || 0;
                const retryAttempts = subtaskAfterRetry?.retryAttempts || 1;
                const maxRetryAttempts = isVerbatim ? 1 : 3;
                addMessage(projectId, channelId, 'System',
                  `Subtask requeued by no-op coding guard (@${agentId}, attempt ${retryAttempts}/${maxRetryAttempts}): ${noOpGuardError}`, 'system');
                if (eventBus) {
                  emitTelemetry(eventBus, 'subtask_retried', {
                    agentId, taskId, projectId, phase: 'subtask_lifecycle',
                    payload: {
                      subtaskId: subtask.id,
                      subtaskText: subtask.text,
                      complexity: subtask.complexity || 'medium',
                      reason: 'noop_coding_guard',
                      kind: noOpGuard.kind,
                      error: noOpGuardError,
                      provider: agentProvider,
                      retryAttempts,
                      backoffMs,
                    },
                  });
                }
                return true;
              }

              const escalated = taskManager.escalateSubtask(projectId, taskId, subtask.id, agentProvider, {
                agentId,
                claimedAt: subtask.claimedAt,
                claimToken: activeClaimToken ?? subtask.claimToken,
                attemptId: attempt.attemptId,
                provider: agentProvider,
                error: noOpGuardError,
                reason: 'noop_coding_guard',
                failureReason: 'noop_coding_guard',
                allowEscalation: targets.hasTarget,
              });
              if (escalated === 'stale') return true;
              if (escalated) {
                annotateQueuedNoOpRetry();
                addMessage(projectId, channelId, 'System',
                  `Subtask escalated by no-op coding guard (@${agentId}): ${noOpGuardError}`, 'system');
                if (eventBus) {
                  emitTelemetry(eventBus, 'subtask_escalated', {
                    agentId, taskId, projectId, phase: 'subtask_lifecycle',
                    payload: {
                      subtaskId: subtask.id,
                      subtaskText: subtask.text,
                      complexity: subtask.complexity || 'medium',
                      reason: 'noop_coding_guard',
                      kind: noOpGuard.kind,
                      error: noOpGuardError,
                      provider: agentProvider,
                    },
                  });
                }
                return true;
              }

              const finalError = `${noOpGuardError} — retry budget exhausted`;
              taskManager.updateSubtask(projectId, taskId, subtask.id, {
                status: 'failed',
                error: finalError,
                failureReason: 'noop_coding_guard',
                meta: {
                  noOpGuardDiagnostic: noOpRetryDiagnostic,
                  noOpGuardRetries: nextNoOpCount,
                  lastNoOpGuardAt: nowIso,
                },
              }, agentId);
              parkTaskProviderAttemptsExhausted({
                projectId,
                taskId,
                subtaskId: subtask.id,
                channelId,
                title: task.title,
                agentProvider,
                errorMessage: finalError,
                failureReason: 'noop_coding_guard',
                targets,
              });
              addMessage(projectId, channelId, 'System',
                `Subtask failed (no-op coding guard exhausted): "${subtask.text}" by @${agentId} — ${finalError}`, 'system');
              if (eventBus) {
                emitTelemetry(eventBus, 'subtask_failed', {
                  agentId, taskId, projectId, phase: 'subtask_lifecycle',
                  payload: {
                    subtaskId: subtask.id,
                    subtaskText: subtask.text,
                    complexity: subtask.complexity || 'medium',
                    status: 'failed',
                    reason: 'noop_coding_guard',
                    kind: noOpGuard.kind,
                    error: finalError,
                  },
                });
              }
              return true;
            }

            // Worktree-aware no-op detection (advisory warning for non-guarded completions)
            const contextDir = execWorkingDir || workingDir || PROJECT_DIR;
            const noOpWarning = detectSubtaskNoOp({
              subtaskText: subtask.text,
              subtask,
              task,
              contextDir,
              worktreeInfo,
              wtIntegration,
              baselineHeadSha,
            });
            if (noOpWarning) {
              log.warn('No-op detection', { projectId, taskId, subtaskId: subtask.id, agentId, warning: noOpWarning });
            }

            // Parse structured ReviewFeedback if this is a review row of any role.
            const isReviewRow = isReviewerSubtask(subtask);
            let reviewFeedback = null;
            if (isReviewRow) {
              reviewFeedback = parseReviewFeedback(response);
            }

            // Determine reviewer verdict: use structured feedback if available, else fall back to prose verdict parser
            const settledReview = settleReviewAuthorization(reviewFeedback,
              reviewFeedback?.status || parseReviewVerdictProse(typeof response === 'string' ? response : String(response ?? '')));
            reviewFeedback = settledReview.feedback;
            const feedbackStatus = settledReview.status;

            // Mark subtask done — coerce response to string (agents may return objects).
            // A reviewer's verdict is recorded on the row: the capped result text can
            // lose the status field, and recovery must still see the real outcome.
            const responseStr = typeof response === 'string' ? response : String(response ?? '');
            // For parsed review rows, write a clean human-readable summary instead of slicing raw
            // JSON mid-object at char 1000; full structured verdicts live in reviewFeedbackHistory.
            const resultSummary = (isReviewRow && reviewFeedback && !noOpWarning)
              ? formatParsedReviewResultSummary(feedbackStatus, reviewFeedback)
              : (noOpWarning
                ? responseStr.substring(0, 900) + '...\n\u26a0 ' + noOpWarning
                : (responseStr.length > 1000 ? responseStr.substring(0, 1000) + '...' : responseStr));
            // Clean up salvage refs only after integrateSubtaskWorktree succeeded and fence held.
            if (workingDir && (hasRestartResumeMarker || subtask.meta?.resumedFromRestart)) {
              try {
                cleanupSubtaskSalvageRefs({ projectDir: workingDir, taskId, subtaskId: subtask.id });
              } catch (cleanupErr) {
                log.warn('Failed to clean up subtask salvage refs after completion (non-fatal)', {
                  projectId, taskId, subtaskId: subtask.id, error: cleanupErr.message,
                });
              }
            }

            // Persist verification evidence on ALL review/audit rows (not only postFixReviewOf)
            // so a qualifying approved audit (e.g. st_44) satisfies prior rejections without
            // spawning redundant post-fix reviews.
            const verification = isReviewRow ? repairVerification(reviewFeedback) : null;
            const reviewedCandidateSha = isReviewRow
              ? (worktreeInfo?.baseSha || subtask.meta?.reviewedCandidateSha || task.meta?.candidateHeadSha || task.meta?.verificationSnapshotSha || null)
              : null;
            taskManager.updateSubtask(projectId, taskId, subtask.id,
              {
                status: 'done', result: resultSummary,
                meta: {
                  ...(verification ? { verification } : {}),
                  ...(reviewedCandidateSha ? { reviewedCandidateSha } : {}),
                  lastPreservationBranch: null,
                  lastPreservationSha: null,
                  lastPreservedFiles: null,
                  mergeConflict: null,
                  consecutiveUnsalvagedTimeouts: 0,
                  resumeBranch: null,
                  resumeHeadSha: null,
                  resumeChangedFiles: null,
                  interruptedByShutdown: null,
                  resumeConflict: null,
                  resumeCause: null,
                  priorResumeConflict: null,
                  noOpGuardDiagnostic: null,
                  noOpGuardRetries: 0,
                  lastNoOpGuardAt: null,
                },
                ...(isReviewRow ? { verdict: feedbackStatus || 'unparseable' } : {}),
                ...(settledReview.authorizationRequirement ? { authorizationRequirement: settledReview.authorizationRequirement } : {}),
              }, agentId);

            // Update findingLedger on non-review fix completion (open/reopened -> pending_verification)
            // and on qualifying verified approval (pending_verification/open -> resolved).
            if (!isReviewRow) {
              taskManager._saveWithRetry(projectId, (d) => {
                const taskObj = d.tasks.find(x => x.id === taskId);
                if (taskObj?.metadata?.findingLedger?.length) {
                  const doneRow = taskObj.subtasks?.find(s => s.id === subtask.id) || subtask;
                  const nextLedger = markFindingLedgerPendingVerification(taskObj.metadata.findingLedger, doneRow);
                  if (nextLedger !== taskObj.metadata.findingLedger) {
                    taskObj.metadata = { ...taskObj.metadata, findingLedger: nextLedger };
                  }
                }
                return d;
              });
            } else if (feedbackStatus === 'approved') {
              const hasVerif = Boolean(verification?.check?.trim?.() && verification?.observed?.trim?.());
              if (hasVerif && subtask.meta?.auditTask === true) {
                taskManager._saveWithRetry(projectId, (d) => {
                  const taskObj = d.tasks.find(x => x.id === taskId);
                  if (!taskObj?.metadata?.findingLedger?.length) return d;
                  const authors = implementationWorkerIds(taskObj);
                  const isIndependent = !authors.has(agentId)
                    || Boolean(subtask.meta?.postFixReviewOf && subtask.meta?.soloReviewerId === agentId);
                  const candidateSha = taskObj.meta?.candidateHeadSha || null;
                  const shaMatches = !candidateSha || !reviewedCandidateSha || reviewedCandidateSha === candidateSha;
                  const hasActiveWork = (taskObj.subtasks || []).some(s =>
                    s && s.id !== subtask.id && !isReviewerSubtask(s)
                    && (s.status === 'queued' || s.status === 'claimed' || s.status === 'executing')
                  );
                  if (!isIndependent || !shaMatches || hasActiveWork) return d;
                  const nextLedger = reconcileFindingLedgerOnApproval(taskObj.metadata.findingLedger, {
                    reviewSubtaskId: subtask.id,
                    hasVerification: true,
                  });
                  if (nextLedger !== taskObj.metadata.findingLedger) {
                    taskObj.metadata = { ...taskObj.metadata, findingLedger: nextLedger };
                  }
                  return d;
                });
              }
            }

            // Record successful outcome in performance store (pull model path)
            if (performanceStore) {
              const durationMs = Date.now() - dispatchStartTime;
              const category = subtask.suggestedRole || 'implementer';
              const campaignId = task.campaignId || null;
              performanceStore.updateAgentPerformance(agentId, category, true, durationMs, campaignId);
            }

            // Review-and-Revise: Check if this is a review-and-revise workflow
            const taskForReview = taskManager.getTask(projectId, taskId);
            const isReviewAndReviseSubtask = Boolean(
              subtask.meta?.auditTask && (subtask.meta?.reviewAndRevise || taskForReview?.reviewAndRevise?.enabled)
            );
            const deliberationSessionId = null;
            const currentIteration = Math.max(
              taskForReview?.reviewIterationCount ?? 0,
              taskForReview?.reviewIterations ?? 0,
              taskForReview?.reviewAndRevise?.currentIteration ?? 0
            );
            const maxIterations = taskForReview?.maxReviewIterations
              || taskForReview?.reviewAndRevise?.maxIterations
              || config.tasks?.reviewAndRevise?.maxIterations
              || 3;

            // Reviewer-subtask rejection path: create revision subtasks
            if (isReviewRow && feedbackStatus === 'rejected') {
              const subtaskProjectDir = stateManager.getProject(projectId)?.projectDir || PROJECT_DIR;
              // Use findings from structured feedback if available, else parse from response text.
              // Never re-read a review with authorization items as prose: they are not fix work.
              const rawFindings = reviewFeedback?.findings?.length > 0 || settledReview.authorizationRequirement
                ? reviewFeedback.findings
                : parseReviewFindings(response);
              const validFindings = validateFindings(rawFindings, subtaskProjectDir, taskForReview, {
                summary: reviewFeedback?.summary || '',
                rejected: true,
              });
              const feedbackSummary = reviewFeedback?.summary || `${validFindings.length} issues found. Revision required.`;

              // Review-and-Revise: Emit feedback-received event
              if (isReviewAndReviseSubtask && eventBus) {
                emitTelemetry(eventBus, 'feedback_received', {
                  projectId,
                  taskId,
                  agentId,
                  phase: 'review_and_revise',
                  payload: {
                    sessionId: deliberationSessionId,
                    reviewerId: agentId,
                    status: 'rejected',
                    findingsCount: validFindings.length,
                    iterationCount: currentIteration,
                    feedbackSummary: validFindings.slice(0, 3).map(f => f.issue?.substring(0, 100)).join('; '),
                    feedbackContent: validFindings.slice(0, 5).map(f => ({
                      severity: f.severity,
                      file: f.file,
                      line: f.line,
                      issue: f.issue?.substring(0, 150),
                    })),
                  },
                });
              }

              if (validFindings.length > 0) {
                const nextCycleNum = (taskForReview?.reviewCycle || 0) + 1;
                const ledgerUpdate = reconcileFindingLedgerOnRejection(
                  taskForReview?.metadata?.findingLedger || [],
                  validFindings,
                  {
                    reviewSubtaskId: subtask.id,
                    cycle: nextCycleNum,
                    hasVerification: Boolean(verification?.check?.trim?.() && verification?.observed?.trim?.()),
                  },
                );
                const stampedFindings = ledgerUpdate.stampedFindings;
                // Refresh st.result with stamped ledgerIds/findingIds when review was structured.
                if (reviewFeedback && !noOpWarning) {
                  try {
                    taskManager.updateSubtask(projectId, taskId, subtask.id, {
                      result: formatParsedReviewResultSummary(feedbackStatus, reviewFeedback, stampedFindings),
                    }, agentId);
                  } catch { /* non-fatal */ }
                }
                const historyEntry = boundReviewFeedbackEntry({
                  reviewSubtaskId: subtask.id,
                  iteration: currentIteration + 1,
                  reviewerId: agentId,
                  status: 'rejected',
                  summary: feedbackSummary,
                  findings: stampedFindings,
                  ...(verification ? { verification } : {}),
                  ...(reviewedCandidateSha ? { reviewedCandidateSha } : {}),
                  timestamp: new Date().toISOString(),
                });

                if (isNoFixVerificationTask(taskForReview, subtask)) {
                  const nextIteration = currentIteration + 1;
                  taskManager._saveWithRetry(projectId, (d) => {
                    const taskObj = d.tasks.find(x => x.id === taskId);
                    if (taskObj) {
                      taskObj.reviewFindings = stampedFindings;
                      taskObj.reviewCycle = nextCycleNum;
                      if (!Array.isArray(taskObj.reviewFeedbackHistory)) taskObj.reviewFeedbackHistory = [];
                      if (!taskObj.reviewFeedbackHistory.some(h => h && h.reviewSubtaskId === subtask.id)) {
                        taskObj.reviewFeedbackHistory.push(historyEntry);
                      }
                      taskObj.reworkInProgress = false;
                      taskObj.requeueExhausted = true;
                      taskObj.metadata = {
                        ...(taskObj.metadata || {}),
                        findingLedger: ledgerUpdate.ledger,
                        reviewBudgetExhausted: true,
                        retryDisposition: 'operator_only',
                      };
                      taskObj.meta = { ...(taskObj.meta || {}), haltedByNoFixRejection: true };
                      taskObj.updatedAt = new Date().toISOString();
                    }
                    return d;
                  });
                  log.warn('Reviewer subtask FAIL on no-fix/read-only task — skipping fix subtask creation', {
                    agentId, taskId, projectId, subtaskId: subtask.id, findingsCount: stampedFindings.length,
                  });
                  addMessage(projectId, channelId, 'System',
                    `Verification halted — ${stampedFindings.length} issue(s) found by @${agentId} on no-fix/read-only task; no fix subtasks created.`,
                    'system');
                  taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system',
                    `Verification rejected by @${agentId} with ${stampedFindings.length} finding(s) on no-fix/read-only task — no fix subtasks created`);
                } else {
                const escalationPolicyForReview = escalationPolicyForProject(projectId);
                const hasRecurrence = stampedFindings.some(f => (f.recurrenceCount || 1) >= 2) || nextCycleNum >= 2;
                const maxRecurrence = stampedFindings.reduce((m, f) => Math.max(m, f.recurrenceCount || 1), 1);
                const desiredFixTier = maxRecurrence >= 3
                  ? 'L3'
                  : floorTier(taskForReview?.metadata?.escalation?.tierFloor || null, hasRecurrence ? 'L2' : null);
                const rosterEsc = computeImplementerRosterEscalation(projectId, escalationPolicyForReview, desiredFixTier);
                const fixSubtasks = createFixSubtasks(stampedFindings, subtask.id, {
                  requiredTier: rosterEsc.requiredTier,
                  allowHighComplexityForSerious: rosterEsc.allowHighComplexityForSerious,
                });
                if (fixSubtasks.length > 0) {
                  // Check if max iterations reached BEFORE spawning new fix subtasks
                  const nextIteration = currentIteration + 1;
                  const maxIterationsReached = nextIteration >= maxIterations;
                  const budgetSpent = isReviewAndReviseSubtask ? maxIterationsReached
                    : nextCycleNum >= (taskForReview.maxReviewCycles ?? 3);

                  taskManager._saveWithRetry(projectId, (d) => {
                    const taskObj = d.tasks.find(x => x.id === taskId);
                    if (taskObj) {
                      taskObj.reviewFindings = stampedFindings;
                      taskObj.reviewCycle = nextCycleNum;
                      if (!Array.isArray(taskObj.reviewFeedbackHistory)) taskObj.reviewFeedbackHistory = [];
                      if (!taskObj.reviewFeedbackHistory.some(h => h && h.reviewSubtaskId === subtask.id)) {
                        taskObj.reviewFeedbackHistory.push(historyEntry);
                      }
                      const nextMeta = { ...(taskObj.metadata || {}), findingLedger: ledgerUpdate.ledger };
                      if (budgetSpent) {
                        taskObj.requeueExhausted = true;
                        nextMeta.reviewBudgetExhausted = true;
                        nextMeta.retryDisposition = 'operator_only';
                      }
                      taskObj.metadata = nextMeta;
                      if (isReviewAndReviseSubtask) {
                        taskObj.reviewIterationCount = nextIteration;
                        taskObj.reviewIterations = nextIteration;
                        taskObj.maxReviewIterations = maxIterations;
                        if (taskObj.reviewAndRevise) taskObj.reviewAndRevise.currentIteration = nextIteration;
                        if (!maxIterationsReached) taskObj.reworkInProgress = true;
                      }
                      taskObj.updatedAt = new Date().toISOString();
                    }
                    return d;
                  });

                  if (budgetSpent) {
                    log.warn('Review budget exhausted with findings', {
                      taskId, projectId, currentIteration: nextIteration, maxIterations,
                      unresolvedFindings: stampedFindings.length,
                    });
                    addMessage(projectId, channelId, 'System',
                      `Review budget exhausted. Task failed with ${stampedFindings.length} unresolved finding(s).`,
                      'system');

                    // Emit max-iterations-reached event
                    if (eventBus) {
                      emitTelemetry(eventBus, 'max_iterations_reached', {
                        projectId,
                        taskId,
                        agentId,
                        phase: 'review_and_revise',
                        payload: {
                          sessionId: deliberationSessionId,
                          reviewerId: agentId,
                          iterationCount: nextIteration,
                          maxIterations,
                          unresolvedFindings: stampedFindings.length,
                          findingsSummary: stampedFindings.map(f => ({
                            ledgerId: f.ledgerId,
                            severity: f.severity,
                            file: f.file,
                            issue: f.issue?.substring(0, 100),
                          })),
                        },
                      });
                    }

                    taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system',
                      `Review budget exhausted with ${stampedFindings.length} unresolved finding(s) from ${subtask.id}`);
                    taskManager._saveWithRetry(projectId, (d) => {
                      const taskObj = d.tasks.find(x => x.id === taskId);
                      if (taskObj) {
                        taskObj.reworkInProgress = false;
                        taskObj.requeueExhausted = true;
                        taskObj.metadata = {
                          ...(taskObj.metadata || {}),
                          reviewBudgetExhausted: true,
                          retryDisposition: 'operator_only',
                        };
                        taskObj.updatedAt = new Date().toISOString();
                      }
                      return d;
                    });
                  } else {
                    // Normal path: create fix subtasks, unpinning primaryAgentId when 2-strike
                    // recurrence or tier escalation requires a higher-tier / alternate implementer.
                    let fixSubtasksToAdd = fixSubtasks;
                    if (isReviewAndReviseSubtask) {
                      const primaryAgentId = (taskForReview?.subtasks || [])
                        .filter(s => s.status === 'done' && !s.meta?.auditTask && s.assignee)
                        .map(s => s.assignee)
                        .find(id => id) || taskForReview?.assignee || null;
                      const primaryMeetsFloor = primaryAgentId && agents?.[primaryAgentId]
                        && (!rosterEsc.requiredTier || meetsTierFloor(agents[primaryAgentId], rosterEsc.requiredTier, escalationPolicyForReview));
                      const pinPrimary = Boolean(primaryAgentId && primaryMeetsFloor && !hasRecurrence);
                      fixSubtasksToAdd = fixSubtasks.map(fs => ({
                        ...fs,
                        ...(pinPrimary ? { assignee: primaryAgentId } : {}),
                        meta: { ...(fs.meta || {}), reviewAndRevise: true, reviewIteration: nextIteration },
                      }));
                    }
                    const preFixIds = new Set((taskManager.getTask(projectId, taskId)?.subtasks || []).map(st => st.id));
                    taskManager.addSubtasks(projectId, taskId, fixSubtasksToAdd, 'system');
                    const afterFixesTask = taskManager.getTask(projectId, taskId);
                    const roundFixIds = (afterFixesTask?.subtasks || [])
                      .filter(st => st && st.meta?.reviewOf === subtask.id && (!preFixIds.has(st.id) || st.status !== 'done'))
                      .map(st => st.id);
                    const hasQueuedPostFixReview = (afterFixesTask?.subtasks || []).some(st =>
                      st && st.meta?.auditTask === true && st.meta?.postFixReviewOf === subtask.id
                      && PENDING_AUDIT_STATUSES.has(st.status)
                    );
                    let trailingReviewInserted = null;
                    if (!isReviewAndReviseSubtask && roundFixIds.length > 0 && !hasQueuedPostFixReview) {
                      const contributorIds = implementationWorkerIds(afterFixesTask);
                      const projRosterSpec = effectiveProjectRoster(stateManager, projectId);
                      const rosterReviewerIds = projRosterSpec
                        ? resolveRosterAgentIds(projRosterSpec, agents, 'reviewer')
                        : Object.keys(agents);
                      const tier = afterFixesTask?.metadata?.escalation?.tierFloor;
                      const soloId = soloRepairReviewer(projectId, rosterReviewerIds, contributorIds);
                      const trailingAssignee = soloId || null;
                      trailingReviewInserted = enqueueAuditSubtask(projectId, taskId, {
                        text: `Review fixes for ${subtask.id} on task: ${afterFixesTask?.title || taskId}`,
                        role: 'reviewer',
                        complexity: 'high',
                        assignee: trailingAssignee,
                        meta: {
                          auditTask: true,
                          parentTaskId: taskId,
                          postFixReviewOf: subtask.id,
                          dependsOn: roundFixIds,
                          reviewAndRevise: isReviewAndReviseSubtask,
                          deliberationSessionId,
                          excludeContributors: [...contributorIds].filter(id => id !== soloId),
                          ...(tier === 'L3' ? { requiredTier: tier } : {}),
                          ...(soloId ? { soloReviewerId: soloId } : {}),
                        },
                      }, { reason: 'post-fix review chain row', context: { reviewOf: subtask.id, dependsOn: roundFixIds } });
                    }
                    if (isReviewAndReviseSubtask) {
                      const cur = taskManager.getTask(projectId, taskId);
                      if (cur && cur.status === 'reviewing') {
                        taskManager.updateTaskStatus(projectId, taskId, 'executing', 'system',
                          `Revision iteration ${nextIteration}/${maxIterations} queued after reviewer rejection`);
                      }
                    }
                    log.info('Reviewer subtask FAIL — fix subtasks created', {
                      agentId, taskId, projectId, subtaskId: subtask.id,
                      findingsCount: validFindings.length, fixSubtasksCount: fixSubtasks.length,
                      trailingReviewSubtaskId: trailingReviewInserted?.id || null,
                    });
                    addMessage(projectId, channelId, 'System',
                      trailingReviewInserted
                        ? `Reviewer subtask FAIL — ${validFindings.length} issue(s) found by @${agentId}. Fix subtasks and trailing review (${trailingReviewInserted.id}) added.`
                        : `Reviewer subtask FAIL — ${validFindings.length} issue(s) found by @${agentId}. Fix subtasks added.`,
                      'system');

                    // Review-and-Revise: Emit revision-started event
                    if (isReviewAndReviseSubtask && eventBus) {
                      emitTelemetry(eventBus, 'revision_started', {
                        projectId,
                        taskId,
                        agentId,
                        phase: 'review_and_revise',
                        payload: {
                          sessionId: deliberationSessionId,
                          reviewerId: agentId,
                          iterationCount: nextIteration,
                          findingsCount: validFindings.length,
                          fixSubtasksCount: fixSubtasks.length,
                          feedbackContent: validFindings.slice(0, 5).map(f => ({
                            severity: f.severity,
                            file: f.file,
                            line: f.line,
                            issue: f.issue?.substring(0, 150),
                          })),
                        },
                      });
                    }

                    // Ingest DELIBERATION_REVISION event to timeline (revision starts)
                    if (timelineStore && deliberationSessionId) {
                      try {
                        const primaryAgentId = (taskForReview?.subtasks || [])
                          .filter(s => s.status === 'done' && !s.meta?.auditTask && s.assignee)
                          .map(s => s.assignee)
                          .find(id => id) || taskForReview?.assignee || null;

                        if (primaryAgentId) {
                          timelineStore.ingest(
                            'deliberation_revision',
                            {
                              sessionId: deliberationSessionId,
                              executorId: primaryAgentId,
                              revisionText: `Revisions requested: ${validFindings.length} finding(s)`,
                              feedbackContent: validFindings.slice(0, 5).map(f => ({
                                severity: f.severity,
                                file: f.file,
                                line: f.line,
                                issue: f.issue?.substring(0, 150),
                              })),
                              timestamp: new Date().toISOString(),
                            },
                            {
                              campaignId: task.campaign || null,
                              taskId,
                              agentId: primaryAgentId,
                            }
                          );
                        }
                      } catch (err) {
                        log.warn('Failed to ingest DELIBERATION_REVISION to timeline', {
                          sessionId: deliberationSessionId,
                          error: err.message,
                        });
                      }
                    }
                  }

                  // Vault: create incident note from review findings
                  if (vaultWriter) {
                    try {
                      vaultWriter.onReviewFindings({
                        projectId, taskId, subtaskId: subtask.id, agentId,
                        findings: validFindings,
                      });
                    } catch (vaultErr) {
                      log.warn('Vault incident write failed (non-blocking)', { projectId, taskId, error: vaultErr.message });
                    }
                  }
                }
                }
              }

              await maybeRecordSelfHealReviewOutcome({
                projectId,
                taskId,
                channelId,
                subtask,
                taskObj: taskManager.getTask(projectId, taskId) || taskForReview,
                reviewAgentId: agentId,
                verdict: 'FAIL',
                summary: feedbackSummary,
                findings: validFindings,
                workingDir,
                wtIntegration,
              });
            } else if (isReviewRow && feedbackStatus === 'approved') {
              // Reviewer-subtask approval path
              const feedbackSummary = reviewFeedback?.summary || 'Changes approved';
              log.info('Reviewer subtask approved', { agentId, taskId, projectId, subtaskId: subtask.id });
              addMessage(projectId, channelId, 'System',
                `Review approved — ${feedbackSummary} (@${agentId})`, 'system');

              // D06/A13: a recorded PASS can auto-merge a Tier-1 repair, so only the
              // engine's own reviewer rows may record one. Without it the task
              // stays held (selfHealBlocksDone below).
              const selfHealReviewResult = subtask.suggestedRole !== 'reviewer' ? null
                : await maybeRecordSelfHealReviewOutcome({
                projectId,
                taskId,
                channelId,
                subtask,
                taskObj: taskManager.getTask(projectId, taskId) || taskForReview,
                reviewAgentId: agentId,
                verdict: 'PASS',
                summary: feedbackSummary,
                findings: reviewFeedback?.findings || [],
                workingDir,
                wtIntegration,
              });

              // Review-and-Revise: Emit revision-accepted event
              if (isReviewAndReviseSubtask && eventBus) {
                emitTelemetry(eventBus, 'revision_accepted', {
                  projectId,
                  taskId,
                  agentId,
                  phase: 'review_and_revise',
                  payload: {
                    sessionId: deliberationSessionId,
                    reviewerId: agentId,
                    iterationCount: currentIteration,
                    feedbackContent: response.substring(0, 500),
                  },
                });
              }

              // Review-and-Revise: Emit feedback-received event for approval
              if (isReviewAndReviseSubtask && eventBus) {
                emitTelemetry(eventBus, 'feedback_received', {
                  projectId,
                  taskId,
                  agentId,
                  phase: 'review_and_revise',
                  payload: {
                    sessionId: deliberationSessionId,
                    reviewerId: agentId,
                    status: 'approved',
                    findingsCount: reviewFeedback?.findings?.length || 0,
                    iterationCount: currentIteration,
                    feedbackSummary,
                  },
                });
              }

              // Review-and-Revise: promote task to DONE on approval — unless an
              // earlier rejection is still unresolved. This is the SAME gate the
              // recovery sweep applies: a reviewer's approval only says the work
              // is acceptable now; it does not retire another reviewer's (or
              // their own earlier) rejection whose fix round failed.
              // D06/A13: fail closed on self-heal repair tasks — never promote
              // via review-and-revise unless self-heal explicitly cleared
              // operator approval.
              const selfHealBlocksDone = Boolean(extractSelfHealFindingId(taskForReview, subtask))
                && selfHealReviewResult?.requiresOperatorApproval !== false;
              if (isReviewAndReviseSubtask && !selfHealBlocksDone) {
                const verdictGate = evaluateReviewVerdictGate(taskManager.getTask(projectId, taskId));
                if (verdictGate.block) {
                  log.warn('Review-and-revise: approval did not promote to done — rejection still unresolved', {
                    taskId, projectId, agentId, reason: verdictGate.reason,
                  });
                  addMessage(projectId, channelId, 'System',
                    `Review approved by @${agentId}, but the task is not marked done: ${verdictGate.reason}.`, 'system');
                } else if (!holdForOperatorPromotion(projectId, taskId, channelId)) {
                  const preDoneTask = taskManager.getTask(projectId, taskId);
                  if (preDoneTask?.status === 'executing') {
                    taskManager.updateTaskStatus(projectId, taskId, 'reviewing', 'system', `Review completed by @${agentId}`);
                  }
                  taskManager.updateTaskStatus(projectId, taskId, 'done', 'system', `Review approved by @${agentId}: ${feedbackSummary}`);
                  taskManager._saveWithRetry(projectId, (d) => {
                    const taskObj = d.tasks.find(x => x.id === taskId);
                    if (taskObj) {
                      taskObj.reworkInProgress = false;
                      taskObj.updatedAt = new Date().toISOString();
                    }
                    return d;
                  });
                  addMessage(projectId, channelId, 'System',
                    `Task completed successfully!\n${taskManager.formatTaskDetail(projectId, taskId)}`, 'system');
                  log.info('Review-and-revise: task promoted to DONE on reviewer approval', {
                    taskId, projectId, agentId, sessionId: deliberationSessionId, feedbackSummary,
                  });
                }
              }
            } else if (isReviewRow && feedbackStatus === 'commented') {
              // Reviewer-subtask commented path: non-blocking feedback
              const feedbackSummary = reviewFeedback?.summary || 'Comments provided';
              const findings = reviewFeedback?.findings || [];
              log.info('Reviewer provided non-blocking comments', {
                agentId, taskId, projectId, subtaskId: subtask.id, commentsCount: findings.length,
              });
              addMessage(projectId, channelId, 'System',
                `Review comments from @${agentId}: ${feedbackSummary}${findings.length > 0 ? ` (${findings.length} suggestion(s))` : ''}`, 'system');

              // Emit feedback-received event for comments
              if (isReviewAndReviseSubtask && eventBus) {
                emitTelemetry(eventBus, 'feedback_received', {
                  projectId,
                  taskId,
                  agentId,
                  phase: 'review_and_revise',
                  payload: {
                    sessionId: deliberationSessionId,
                    reviewerId: agentId,
                    status: 'commented',
                    findingsCount: findings.length,
                    iterationCount: currentIteration,
                    feedbackSummary,
                  },
                });
              }

              // Comments don't block task completion — allow normal flow to continue
            }

            // D2/D3: a missing or unparseable audit verdict is a soft miss.
            // Increment the review brake and re-dispatch at tier+1. Do not
            // promote reviewing → failed; that transition is for hard errors.
            // A plain verifier/auditor row may be a report nobody asked a verdict of, so
            // it counts only when its approval was refused over its authorization items.
            const owesVerdict = subtask.suggestedRole === 'reviewer' || subtask.meta?.auditTask === true
              || Boolean(settledReview.authorizationRequirement?.problem);
            const missingAuditVerdict = isReviewRow && owesVerdict
              && (feedbackStatus == null || !REVIEW_VERDICT_STATUSES.includes(feedbackStatus))
              && !isHardReviewErrorText(`${response || ''} ${subtask.error || ''}`);
            if (missingAuditVerdict) {
              applyMissingVerdictRereview(projectId, taskId, {
                missedBy: agentId,
                channelId,
                subtaskId: subtask.id,
              });
            }

            if (eventBus) {
              emitTelemetry(eventBus, 'subtask_done', {
                agentId, taskId, projectId, phase: 'subtask_lifecycle',
                payload: { subtaskId: subtask.id, subtaskText: subtask.text, complexity: subtask.complexity || 'medium', status: 'done', result: resultSummary.substring(0, 500), noOpWarning: noOpWarning || null },
              });
            }

            // Fire-and-forget checkpoint creation for campaign subtasks
            if (checkpointManager) {
              try {
                const campaign = campaignManager.findCampaignByTask(projectId, taskId);
                if (campaign) {
                  checkpointManager.createCheckpoint({
                    projectId, campaignId: campaign.id, taskId, subtaskId: subtask.id,
                  });
                  log.info('Checkpoint created', { projectId, campaignId: campaign.id, taskId, subtaskId: subtask.id });
                }
              } catch (checkpointErr) {
                log.warn('Checkpoint creation failed (non-blocking)', {
                  projectId, taskId, subtaskId: subtask.id, error: checkpointErr.message,
                });
              }
            }

            // Fire-and-forget vault note creation from git diff
            if (vaultWriter) {
              agentCookies.touchFinalizing?.(agentId, { expectedToken: cookieToken });
              renewActiveLease({ force: true });
              try {
                const subtaskProjectDir = stateManager.getProject(projectId)?.projectDir || PROJECT_DIR;
                const subtaskChangedFiles = vaultWriter._getChangedFiles(subtaskProjectDir);
                vaultWriter.onSubtaskComplete({
                  projectId, taskId, subtaskId: subtask.id, agentId,
                  result: resultSummary, workingDir: subtaskProjectDir,
                  changedFiles: subtaskChangedFiles,
                });
                // Bump lastVerified on related module notes
                if (subtaskChangedFiles.length > 0) {
                  vaultWriter.bumpVerified(projectId, subtaskChangedFiles);
                }
              } catch (vaultErr) {
                log.warn('Vault write failed on subtask complete (non-blocking)', {
                  projectId, taskId, subtaskId: subtask.id, error: vaultErr.message,
                });
              }
            }

            if (noOpWarning) {
              addMessage(projectId, channelId, 'System',
                `\u26a0 No-op warning: "${subtask.text}" completed by @${agentId} but no file changes detected.`, 'system');
            }

            addMessage(projectId, channelId, 'System',
              `Subtask completed: "${subtask.text}" by @${agentId}`, 'system');

            // Review-and-Revise: when all fix subtasks for this revision complete, hand off to a fresh review
            if (subtask.meta?.reviewFinding && (subtask.meta?.reviewAndRevise || taskForReview?.reviewAndRevise?.enabled)) {
              const freshAfterFix = taskManager.getTask(projectId, taskId);
              const allFixSubtasks = (freshAfterFix?.subtasks || []).filter(s => s.meta?.reviewFinding);
              const allFixesDone = allFixSubtasks.length > 0 && allFixSubtasks.every(s => s.status === 'done');
              // The surviving fix rows are not the whole round: a rejection is
              // only cleared for re-review when every finding it expected has a
              // completed fix (fixRoundComplete), not when the rows that happen
              // to exist are done.
              const everyExpectedFixDone = (freshAfterFix?.subtasks || [])
                .filter(s => subtaskReviewVerdict(s) === 'rejected')
                .every(s => fixRoundComplete(freshAfterFix.subtasks, s));
              const allSubtasksDone = taskManager.isTaskComplete(projectId, taskId);
              const iterCount = Math.max(
                freshAfterFix?.reviewIterationCount ?? 0,
                freshAfterFix?.reviewIterations ?? 0,
                freshAfterFix?.reviewAndRevise?.currentIteration ?? 0
              );
              const iterLimit = freshAfterFix?.maxReviewIterations
                || freshAfterFix?.reviewAndRevise?.maxIterations
                || config.tasks?.reviewAndRevise?.maxIterations
                || 3;
              if (allFixesDone && everyExpectedFixDone && allSubtasksDone && iterCount < iterLimit && !auditTasksInFlight.has(taskId)) {
                const preAuditCount = (freshAfterFix.subtasks || []).filter(s => s.meta?.auditTask).length;
                const movedToReviewing = freshAfterFix.status === 'executing';
                const rollbackFailedReReview = (reason) => {
                  try {
                    const cur = taskManager.getTask(projectId, taskId);
                    const curAuditCount = (cur?.subtasks || []).filter(s => s.meta?.auditTask).length;
                    if (cur && cur.status === 'reviewing' && curAuditCount <= preAuditCount) {
                      taskManager.updateTaskStatus(projectId, taskId, 'executing', 'system',
                        `Re-review dispatch did not queue a reviewer (${reason}); returning to executing for heartbeat retry`);
                      taskManager._saveWithRetry(projectId, (d) => {
                        const tObj = d.tasks.find(x => x.id === taskId);
                        if (tObj) { tObj.reworkInProgress = true; tObj.updatedAt = new Date().toISOString(); }
                        return d;
                      });
                    }
                  } catch (rbErr) {
                    log.warn('Re-review rollback write failed (non-fatal, caught to prevent unhandled rejection)', {
                      taskId, projectId, reason, error: rbErr?.message || String(rbErr),
                    });
                  }
                };
                if (movedToReviewing) {
                  taskManager.updateTaskStatus(projectId, taskId, 'reviewing', 'system',
                    `All ${allFixSubtasks.length} fix subtask(s) completed — requesting re-review (iteration ${iterCount}/${iterLimit})`);
                }
                addMessage(projectId, channelId, 'System',
                  `All ${allFixSubtasks.length} fix subtask(s) completed by @${agentId}. Requesting fresh review.`, 'system');
                const taskForReReview = taskManager.getTask(projectId, taskId);
                Promise.resolve()
                  .then(() => reviewTask(taskForReReview))
                  .then(
                    () => {
                      const post = taskManager.getTask(projectId, taskId);
                      const postAuditCount = (post?.subtasks || []).filter(s => s.meta?.auditTask).length;
                      if (post && post.status === 'reviewing' && postAuditCount <= preAuditCount) {
                        log.warn('Re-review dispatch queued no reviewer subtask — reverting task from reviewing to executing', {
                          taskId, projectId, preAuditCount, postAuditCount,
                        });
                        rollbackFailedReReview('no reviewer queued');
                      } else if (post) {
                        try {
                          taskManager._saveWithRetry(projectId, (d) => {
                            const tObj = d.tasks.find(x => x.id === taskId);
                            if (tObj) { tObj.reworkInProgress = false; tObj.updatedAt = new Date().toISOString(); }
                            return d;
                          });
                        } catch (saveErr) {
                          log.warn('Failed to clear reworkInProgress after re-review was already queued (non-fatal, not rolling back)', {
                            taskId, projectId, error: saveErr.message,
                          });
                        }
                      }
                    },
                    (err) => {
                      log.error('Re-review dispatch after fix completion failed — checking whether rollback is needed', {
                        taskId, projectId, error: err?.message || String(err),
                      });
                      rollbackFailedReReview(err?.message || 'dispatch error');
                    }
                  )
                  .catch((unhandledErr) => {
                    log.warn('Unexpected error in re-review handoff chain (caught to prevent unhandled rejection)', {
                      taskId, projectId, error: unhandledErr?.message || String(unhandledErr),
                    });
                  });
              }
            }

            // Record success for adaptive routing
            if (scoreboard) {
              const elapsed = Date.now() - (subtask.claimedAt ? new Date(subtask.claimedAt).getTime() : Date.now());
              scoreboard.record(agentId, { success: true, durationMs: elapsed, complexity: subtask.complexity || 'medium', provider: agentProvider });
            }
            if (circuitBreaker) {
              circuitBreaker.recordSuccess(agentBreakerProvider);
              const succBucket = breakerKeyForAgent(agent, agentProvider);
              if (succBucket && succBucket !== agentBreakerProvider) circuitBreaker.recordSuccessProvider?.(succBucket);
            }
          } else {
            // P0-4: Commit-aware recovery before empty_response failure/escalation.
            // If a non-reviewer subtask exited 0 with empty stdout but already
            // committed work ahead of baseSha in its isolated worktree, synthesize
            // a bounded summary from git log --stat, integrate, and mark done.
            if (subtask.suggestedRole !== 'reviewer' && !isReviewerSubtask(subtask) && worktreeInfo.enabled) {
              const emptyWtCheck = inspectWorktreeChanges(workingDir, worktreeInfo.worktreePath, worktreeInfo.baseSha);
              if (emptyWtCheck?.hasCommitsAhead) {
                let statOutput = '';
                try {
                  const logArgs = (emptyWtCheck.effectiveBaseSha && emptyWtCheck.headSha)
                    ? ['log', '--stat', `${emptyWtCheck.effectiveBaseSha}..${emptyWtCheck.headSha}`]
                    : ['log', '-n', '1', '--stat'];
                  statOutput = execFileSync('git', logArgs, {
                    cwd: worktreeInfo.worktreePath,
                    encoding: 'utf8',
                    stdio: ['ignore', 'pipe', 'ignore'],
                  }).trim();
                } catch {
                  statOutput = '';
                }
                const header = `[Recovered from committed work after empty response${emptyWtCheck.headSha ? ` (${emptyWtCheck.headSha.slice(0, 9)})` : ''}]`;
                const maxStatLen = Math.max(0, 980 - header.length - 1);
                const boundedStat = statOutput.length > maxStatLen
                  ? `${statOutput.slice(0, Math.max(0, maxStatLen - 3))}...`
                  : statOutput;
                const recoveredSummary = boundedStat ? `${header}\n${boundedStat}` : header;

                if (!checkOwnedFence()) {
                  retainWorktreeOnExit = true;
                  retainSubtaskBranchOnExit = true;
                  log.warn('Fenced stale attempt before commit-aware empty-response integration — retaining committed worktree', {
                    projectId,
                    taskId,
                    subtaskId: subtask.id,
                    attemptId: attempt.attemptId,
                    agentId,
                    headSha: emptyWtCheck.headSha,
                    baseSha: emptyWtCheck.effectiveBaseSha,
                  });
                  return true;
                }

                log.warn('Empty response from non-reviewer subtask with commits ahead — recovering committed work', {
                  projectId,
                  taskId,
                  subtaskId: subtask.id,
                  agentId,
                  headSha: emptyWtCheck.headSha,
                  baseSha: emptyWtCheck.effectiveBaseSha,
                  checkFailed: emptyWtCheck.checkFailed,
                });
                const wtIntegration = reusedSelfHealWorktree
                  ? finalizeSelfHealWorktreeOnBranch({
                    projectDir: workingDir,
                    worktreePath: worktreeInfo.worktreePath,
                    subtaskBranch: worktreeInfo.subtaskBranch,
                    baseSha: worktreeInfo.baseSha,
                    commitMessage: `fix(${projectId}): self-heal subtask ${subtask.id} by @${agentId}`,
                  })
                  : await integrateSubtaskWorktree({
                    projectDir: workingDir,
                    worktreePath: worktreeInfo.worktreePath,
                    subtaskBranch: worktreeInfo.subtaskBranch,
                    campaignBranch: worktreeInfo.baseBranch,
                    attemptId: attempt.attemptId,
                    checkFence: checkOwnedFence,
                    commitMessage: `feat(${projectId}): subtask ${subtask.id} by @${agentId}`,
                    repoConfig: stateManager?.getProjectRepoConfig?.(projectId),
                    dirName: worktreeInfo.dirName || subtask.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
                  });

                if (!wtIntegration.ok) {
                  if (wtIntegration.fenced) {
                    if (!wtIntegration.preserved) {
                      retainWorktreeOnExit = true;
                      retainSubtaskBranchOnExit = true;
                    }
                    log.warn('Commit-aware empty-response integration fenced — skipping done transition and empty_response penalty', {
                      projectId,
                      taskId,
                      subtaskId: subtask.id,
                      attemptId: attempt.attemptId,
                      agentId,
                      preserved: wtIntegration.preserved === true,
                      preservationBranch: wtIntegration.preservationBranch || null,
                    });
                    return true;
                  }
                  if (wtIntegration.conflict || wtIntegration.branchDrift) {
                    const outcome = handleNonPunitiveIntegrationBlock({
                      projectId,
                      taskId,
                      subtask,
                      agentId,
                      channelId,
                      attemptId: attempt.attemptId,
                      wtIntegration,
                      contextLabel: 'after empty-response commit recovery',
                    });
                    if (outcome.retainWorktree) retainWorktreeOnExit = true;
                    if (outcome.retainSubtaskBranch) retainSubtaskBranchOnExit = true;
                    return true;
                  }
                  const preserved = wtIntegration.preserved === true;
                  if (!preserved) {
                    retainWorktreeOnExit = true;
                    retainSubtaskBranchOnExit = true;
                  }
                  const preservationBranch = wtIntegration.preservationBranch || null;
                  const preservationSha = wtIntegration.preparedCommitSha || wtIntegration.headSha || null;
                  const preservedFiles = Array.isArray(wtIntegration.changedFiles) && wtIntegration.changedFiles.length
                    ? wtIntegration.changedFiles.slice(0, 50)
                    : null;
                  const transitionReason = wtIntegration.error
                    ? `worktree_failed_after_empty_response: ${wtIntegration.error}`
                    : 'worktree_failed_after_empty_response';
                  const recoveryMeta = {
                    ...(preservationBranch ? { lastPreservationBranch: preservationBranch } : {}),
                    ...(preservationSha ? { lastPreservationSha: preservationSha } : {}),
                    ...(preservedFiles ? { lastPreservedFiles: preservedFiles } : {}),
                    ...(!preserved && (subtask.meta?.worktreePath || worktreeInfo.worktreePath)
                      ? { worktreePath: subtask.meta?.worktreePath ?? worktreeInfo.worktreePath }
                      : {}),
                    ...(!preserved && (subtask.meta?.subtaskBranch || worktreeInfo.subtaskBranch)
                      ? { subtaskBranch: subtask.meta?.subtaskBranch ?? worktreeInfo.subtaskBranch }
                      : {}),
                    transitionReason,
                    worktreeFailureReason: wtIntegration.error || 'worktree_failed',
                  };
                  log.warn('Commit-aware empty-response integration failed — preserving work without empty_response penalty', {
                    projectId,
                    taskId,
                    subtaskId: subtask.id,
                    agentId,
                    preserved,
                    preservationBranch,
                    error: wtIntegration.error,
                    transitionReason,
                  });
                  addMessage(projectId, channelId, 'System',
                    `Subtask integration failed after empty-response commit recovery: ${wtIntegration.error}`, 'system');
                  const stillOwned = checkOwnedFence();
                  executionContract.finishAttempt(attempt.attemptId, 'worktree_failed');
                  if (!stillOwned) {
                    log.warn('Skipping worktree_failed requeue after empty-response commit recovery — attempt fence lost', {
                      projectId,
                      taskId,
                      subtaskId: subtask.id,
                      attemptId: attempt.attemptId,
                      agentId,
                    });
                    return true;
                  }
                  const requeueOutcome = applyNonPunitiveSubtaskRequeue(projectId, taskId, subtask.id, subtask, {
                    ...recoveryMeta,
                    kind: 'crash',
                    interruptedByShutdown: false,
                    expectedAttemptId: attempt.attemptId,
                    expectedFenceToken: attempt.fenceToken,
                  });
                  if (requeueOutcome?.outcome === 'stale' || requeueOutcome?.outcome === 'terminal' || requeueOutcome?.outcome === 'missing') {
                    log.warn('Skipping worktree_failed metadata write after empty-response commit recovery — subtask no longer owned or task terminal', {
                      projectId,
                      taskId,
                      subtaskId: subtask.id,
                      attemptId: attempt.attemptId,
                      agentId,
                      outcome: requeueOutcome.outcome,
                    });
                    return true;
                  }
                  if (requeueOutcome?.parked) {
                    log.warn('Non-conflict worktree_failed hit crash resume cap — parked in awaiting_operator', {
                      projectId,
                      taskId,
                      subtaskId: subtask.id,
                      attemptId: attempt.attemptId,
                      agentId,
                      reason: requeueOutcome.reason,
                      crashResumeCount: requeueOutcome.crashResumeCount,
                    });
                  }
                  try {
                    // Persist recovery metadata after requeue/park so stale or terminal outcomes never
                    // overwrite ownership; preserve the park error message when parked.
                    taskManager.updateSubtask(projectId, taskId, subtask.id, {
                      meta: recoveryMeta,
                      ...(requeueOutcome?.parked ? {} : { error: transitionReason }),
                    }, 'system');
                  } catch { /* non-blocking metadata persistence */ }
                  return true;
                }

                if (!wtIntegration.noChanges) {
                  if (!isReviewerSubtask(subtask) && wtIntegration.merged && wtIntegration.postIntegrationHeadSha) {
                    recordTaskCandidateCommit(projectId, taskId, wtIntegration.postIntegrationHeadSha);
                  }
                  if (wtIntegration.merged && wtIntegration.postIntegrationHeadSha && prStore && worktreeInfo.baseBranch) {
                    agentCookies.touchFinalizing?.(agentId, { expectedToken: cookieToken });
                    renewActiveLease({ force: true });
                    try {
                      const prRepoCfg = stateManager?.getProjectRepoConfig?.(projectId);
                      const activeCamp = (task.campaignId && campaignManager)
                        ? campaignManager.getCampaign(projectId, task.campaignId) : null;
                      syncBranchPrAfterCommit({
                        prStore,
                        prRepoCfg,
                        projectId,
                        taskId,
                        campaignId: task.campaignId || null,
                        campaignTitle: activeCamp?.title || null,
                        taskTitle: task.title || null,
                        agentId,
                        agentRole: agent.role || null,
                        sourceBranch: worktreeInfo.baseBranch,
                        workingDir,
                        commitSha: wtIntegration.postIntegrationHeadSha,
                        filesChanged: wtIntegration.changedFiles?.length ?? 0,
                        addMessage,
                        channelId,
                        threadId: task.threadId,
                      });
                    } catch (prCommitErr) {
                      log.warn('Failed to open/update PR after empty-response commit recovery (non-fatal)', {
                        projectId, branch: worktreeInfo.baseBranch, error: prCommitErr.message,
                      });
                    }
                  }

                  if (!checkOwnedFence()) {
                    log.warn('Fenced stale attempt after commit-aware empty-response integration — skipping done transition', {
                      projectId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId, agentId,
                    });
                    return true;
                  }

                  if (workingDir && (hasRestartResumeMarker || subtask.meta?.resumedFromRestart)) {
                    try {
                      cleanupSubtaskSalvageRefs({ projectDir: workingDir, taskId, subtaskId: subtask.id });
                    } catch (cleanupErr) {
                      log.warn('Failed to clean up subtask salvage refs after recovered completion (non-fatal)', {
                        projectId, taskId, subtaskId: subtask.id, error: cleanupErr.message,
                      });
                    }
                  }

                  taskManager.updateSubtask(projectId, taskId, subtask.id, {
                    status: 'done',
                    result: recoveredSummary,
                    meta: {
                      lastPreservationBranch: null,
                      lastPreservationSha: null,
                      lastPreservedFiles: null,
                      mergeConflict: null,
                      consecutiveUnsalvagedTimeouts: 0,
                      resumeBranch: null,
                      resumeHeadSha: null,
                      resumeChangedFiles: null,
                      interruptedByShutdown: null,
                      resumeConflict: null,
                      resumeCause: null,
                      priorResumeConflict: null,
                    },
                  }, agentId);

                  if (performanceStore) {
                    const durationMs = Date.now() - dispatchStartTime;
                    const category = subtask.suggestedRole || 'implementer';
                    performanceStore.updateAgentPerformance(agentId, category, true, durationMs, task.campaignId || null);
                  }
                  if (eventBus) {
                    emitTelemetry(eventBus, 'subtask_done', {
                      agentId, taskId, projectId, phase: 'subtask_lifecycle',
                      payload: {
                        subtaskId: subtask.id,
                        subtaskText: subtask.text,
                        complexity: subtask.complexity || 'medium',
                        status: 'done',
                        result: recoveredSummary.substring(0, 500),
                        recoveredFromEmptyResponse: true,
                      },
                    });
                  }
                  if (checkpointManager) {
                    try {
                      const campaign = campaignManager.findCampaignByTask(projectId, taskId);
                      if (campaign) {
                        checkpointManager.createCheckpoint({
                          projectId, campaignId: campaign.id, taskId, subtaskId: subtask.id,
                        });
                      }
                    } catch (checkpointErr) {
                      log.warn('Checkpoint creation failed after recovered completion (non-blocking)', {
                        projectId, taskId, subtaskId: subtask.id, error: checkpointErr.message,
                      });
                    }
                  }
                  if (vaultWriter) {
                    agentCookies.touchFinalizing?.(agentId, { expectedToken: cookieToken });
                    renewActiveLease({ force: true });
                    try {
                      const subtaskProjectDir = stateManager.getProject(projectId)?.projectDir || PROJECT_DIR;
                      const subtaskChangedFiles = vaultWriter._getChangedFiles(subtaskProjectDir);
                      vaultWriter.onSubtaskComplete({
                        projectId, taskId, subtaskId: subtask.id, agentId,
                        result: recoveredSummary, workingDir: subtaskProjectDir,
                        changedFiles: subtaskChangedFiles,
                      });
                      if (subtaskChangedFiles.length > 0) {
                        vaultWriter.bumpVerified(projectId, subtaskChangedFiles);
                      }
                    } catch (vaultErr) {
                      log.warn('Vault write failed on recovered subtask complete (non-blocking)', {
                        projectId, taskId, subtaskId: subtask.id, error: vaultErr.message,
                      });
                    }
                  }
                  addMessage(projectId, channelId, 'System',
                    `Subtask completed (recovered from committed work after empty response): "${subtask.text}" by @${agentId}`, 'system');
                  if (scoreboard) {
                    const elapsed = Date.now() - (subtask.claimedAt ? new Date(subtask.claimedAt).getTime() : Date.now());
                    scoreboard.record(agentId, { success: true, durationMs: elapsed, complexity: subtask.complexity || 'medium', provider: agentProvider });
                  }
                  if (circuitBreaker) {
                    circuitBreaker.recordSuccess(agentBreakerProvider);
                    const succBucket = breakerKeyForAgent(agent, agentProvider);
                    if (succBucket && succBucket !== agentBreakerProvider) circuitBreaker.recordSuccessProvider?.(succBucket);
                  }
                  return true;
                }
              }
            }

            // Empty response — escalate to higher-tier agent
            if (circuitBreaker) circuitBreaker.recordFailure(agentBreakerProvider, null, 'empty_response');
            // Record infra failure in performance store (empty_response is infrastructure, not quality)
            if (performanceStore) {
              const durationMs = Date.now() - dispatchStartTime;
              const category = subtask.suggestedRole || 'implementer';
              performanceStore.updateAgentPerformance(agentId, category, false, durationMs, task.campaignId || null, 'empty_response');
            }
            const targets = findEscalationTargets(projectId, subtask, agentId, agentProvider);
            if (!targets.hasTarget && typeof taskManager.retrySameProviderSubtask === 'function') {
              const sameMaxRetries = Number.isInteger(config.tasks?.sameProviderMaxRetries) && config.tasks.sameProviderMaxRetries >= 0
                ? config.tasks.sameProviderMaxRetries
                : 2;
              const retriedSame = taskManager.retrySameProviderSubtask(projectId, taskId, subtask.id, {
                agentId,
                claimedAt: subtask.claimedAt,
                provider: agentProvider,
                error: 'Empty response',
                reason: 'empty_response',
                failureReason: 'empty_response',
                maxRetries: sameMaxRetries,
                backoffMsList: config.tasks?.sameProviderBackoffMs,
              });
              if (retriedSame === 'stale') return true;
              if (retriedSame) {
                const afterRetry = taskManager.getTask(projectId, taskId)?.subtasks.find(s => s.id === subtask.id);
                const retryCount = afterRetry?.meta?.sameProviderRetries || 1;
                const backoffMs = afterRetry?.backoffMs || 0;
                const nextRetryAt = afterRetry?.nextRetryAt || null;
                addMessage(projectId, channelId, 'System',
                  `Subtask returned empty response by @${agentId} \u2014 retrying same provider (attempt ${retryCount}/${sameMaxRetries}, backoff ${backoffMs}ms)`, 'system');
                if (eventBus) {
                  emitTelemetry(eventBus, 'subtask_retried', {
                    agentId, taskId, projectId, phase: 'subtask_lifecycle',
                    payload: {
                      subtaskId: subtask.id, subtaskText: subtask.text,
                      complexity: subtask.complexity || 'medium',
                      reason: 'empty_response', provider: agentProvider,
                      sameProviderRetries: retryCount, backoffMs, nextRetryAt,
                      lastFailedAgentId: afterRetry?.lastFailedAgentId || agentId,
                    },
                  });
                }
                return true;
              }
            }
            const escalated = taskManager.escalateSubtask(projectId, taskId, subtask.id, agentProvider, {
              agentId, claimedAt: subtask.claimedAt, provider: agentProvider, error: 'Empty response', reason: 'empty_response',
              failureReason: 'empty_response',
              allowEscalation: targets.hasTarget,
            });
            let reflection = null; // populated in terminal else; used by pattern_detected learning below
            if (escalated === 'stale') return true; // claim changed hands — outcome already superseded
            if (escalated) {
              addMessage(projectId, channelId, 'System',
                `Subtask failed (empty response) by @${agentId} \u2014 auto-escalating to higher-tier agent`, 'system');
              if (eventBus) {
                emitTelemetry(eventBus, 'subtask_escalated', {
                  agentId, taskId, projectId, phase: 'subtask_lifecycle',
                  payload: { subtaskId: subtask.id, subtaskText: subtask.text, complexity: subtask.complexity || 'medium', reason: 'empty_response', provider: agentProvider },
                });
              }
            } else {
              const finalError = 'Empty response \u2014 all providers exhausted';
              if (targets.hasTarget && !subtask.meta?.reflectionAttempted) {
                reflection = await reflectOnTerminalSubtask(projectId, taskId, subtask, finalError);
              }
              if (reflection?.newText) {
                taskManager.updateSubtask(projectId, taskId, subtask.id, {
                  status: 'queued', text: reflection.newText,
                  failedProviders: [], retryCount: 0,
                  error: `Reformulated after reflection (prior: ${(subtask.failedProviders||[]).join(', ')})`,
                  meta: { reflectionAttempted: true, originalText: subtask.text },
                }, 'system');
                addMessage(projectId, channelId, 'System',
                  `Subtask reformulated by @${reflection.architectId}: "${reflection.newText.substring(0, 120)}"`, 'system');
              } else {
                taskManager.updateSubtask(projectId, taskId, subtask.id,
                  { status: 'failed', error: finalError, failureReason: 'empty_response' }, agentId);
                parkTaskProviderAttemptsExhausted({
                  projectId, taskId, subtaskId: subtask.id, channelId, title: task.title,
                  agentProvider, errorMessage: finalError, failureReason: 'empty_response', targets,
                });
                addMessage(projectId, channelId, 'System',
                  `Subtask failed (empty response): "${subtask.text}" by @${agentId} \u2014 all providers exhausted`, 'system');
                if (eventBus) {
                  emitTelemetry(eventBus, 'subtask_failed', {
                    agentId, taskId, projectId, phase: 'subtask_lifecycle',
                    payload: { subtaskId: subtask.id, subtaskText: subtask.text, complexity: subtask.complexity || 'medium', status: 'failed', error: finalError },
                  });
                }
              }
            }
            // Capture escalation as learning
            if (learningsManager) {
              learningsManager.add(projectId, {
                category: 'escalation_failure',
                pattern: `Empty response from ${agentProvider} on subtask: ${(subtask.text || '').substring(0, 200)}`,
                why: `Provider ${agentProvider} returned empty response. Complexity: ${subtask.complexity || 'medium'}.`,
                correction: `Escalated from ${subtask.complexity || 'medium'}. Provider ${agentProvider} failed, excluding from future routing.`,
                severity: 'important',
                source: { taskId, subtaskId: subtask.id, agentId, campaignId: task.campaignId, milestoneId: task.milestoneId },
                tags: [`provider:${agentProvider}`, `complexity:${subtask.complexity || 'medium'}`],
              });
              const priorFailures = subtask.failedProviders || [];
              if (priorFailures.length >= 1) {
                const allFailed = [...priorFailures, agentProvider];
                learningsManager.add(projectId, {
                  category: 'pattern_detected',
                  pattern: `Subtask failed across ${allFailed.length} providers: ${(subtask.text || '').substring(0, 200)}`,
                  why: `Providers [${allFailed.join(', ')}] all failed. ${escalated ? 'Escalation continuing.' : 'All providers exhausted.'}`,
                  correction: reflection?.correction
                    || (escalated ? 'Subtask requires higher-tier agent or manual intervention.'
                                 : 'Requires manual intervention \u2014 all providers exhausted.'),
                  severity: allFailed.length >= 3 ? 'critical' : 'important',
                  source: { taskId, subtaskId: subtask.id, agentId, campaignId: task.campaignId, milestoneId: task.milestoneId },
                  tags: [...allFailed.map(p => `provider:${p}`), 'pattern:repeated-failure',
                         ...extractDomainTags(subtask.text || '')],
                });
              }
            }
          }

        } catch (err) {
          if (shuttingDown) {
            retainWorktreeOnExit = true;
            retainSubtaskBranchOnExit = true;
            setAgentIdle(thinkingAgents, thinkingKey);
            log.info('Shutdown in progress — suppressing punitive failure handling and worktree discard', {
              agentId, projectId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId,
              error: String(err?.message || err).slice(0, 200),
            });
            return true;
          }
          if (steeringInterruptOwnsWorktree(handoverKey)) {
            // The aborted attempt still owns the worktree. Do not discard it
            // and do not mutate the subtask — interrupt redispatch requeues
            // after the child exits (RFC §2.3 steps 2-3).
            armSteeringHandover();
            setAgentIdle(thinkingAgents, thinkingKey);
            const childSettled = await awaitSendSettled();
            if (!childSettled) {
              recordRetainedWorktree({
                projectDir: workingDir,
                worktreePath: worktreeInfo.worktreePath,
                assignedBranch: worktreeInfo.subtaskBranch,
                reason: 'steering_interrupt_child_exit_timeout',
              });
              if (!seekFlight.interruptOwnsCommit && seekFlight.pending && !seekFlight.committed && !seekFlight.deferredCommit && activeRawSendPromise) {
                seekFlight.deferredCommit = true;
                activeRawSendPromise.finally(() => {
                  completeSteeringHandover(seekFlight, { schedule: true });
                });
              }
              log.warn('Steering interrupt child did not settle within 5500ms — retaining worktree fail-closed', {
                projectId, taskId, subtaskId: subtask.id, agentId, worktreePath: worktreeInfo.worktreePath,
              });
            }
            return true;
          }
          const isTimeout = err?.code === 'AGENT_TIMEOUT'
            || /timed out after \d+(?:\.\d+)?s|stalled \(no activity|hit hard ceiling/i.test(String(err?.message || ''));
          const errExitInfo = classifyExitSignal(err);
          const isLifetimeOrSignalKill = /max_lifetime_exceeded/i.test(String(err?.message || ''))
            || attempt?.cancelReason === 'max_lifetime_exceeded'
            || errExitInfo.isExitNull;

          // P2-B2: Fail closed immediately when timeout/signal-kill happens in a worktree;
          // only clear retention flags after an explicit clean salvage or stale-non-drifted verdict.
          if (worktreeInfo.enabled && (isTimeout || isLifetimeOrSignalKill)) {
            retainWorktreeOnExit = true;
            retainSubtaskBranchOnExit = true;
          }

          let childSettled = true;
          const awaitChildExit = async () => {
            if (!activeRawSendPromise) return true;
            const STILL_RUNNING = Symbol('still_running');
            const res = await Promise.race([
              activeRawSendPromise.then(() => 'settled', () => 'settled'),
              new Promise(resolve => setTimeout(() => resolve(STILL_RUNNING), 5500)),
            ]);
            return res !== STILL_RUNNING;
          };

          let settledTimeout = null;
          let timeoutTargets = null;
          let begunTimeout = null;
          let timeoutPark = null;
          let timeoutResume = null;
          let salvagedTimeout = false;
          let salvageHeadSha = null;
          const timeoutOwner = {
            executionContract, taskManager, projectId, taskId, subtaskId: subtask.id,
            attemptId: attempt.attemptId, fenceToken: attempt.fenceToken, agentId, reason: err.message,
          };
          // A verbatim retry must repeat the original run, a reviewer must judge
          // the candidate rather than a predecessor's edits, and a self-heal
          // repair already continues in its own retained worktree.
          const timeoutResumable = !isVerbatim && !isReviewerSubtask(subtask) && !reusedSelfHealWorktree;
          const parkUnsafeTimeout = (cause, evidence = {}) => {
            if (!isTimeout || (!timeoutResumable && cause !== 'child_exit_unconfirmed')) return;
            timeoutPark = {
              cause, worktreePath: worktreeInfo.worktreePath, subtaskBranch: worktreeInfo.subtaskBranch,
              baseSha: worktreeInfo.baseSha || null, ...evidence,
            };
          };
          // One fenced write publishes the requeue, the saved commit and the
          // provider outcome together. Called with no await after the salvage.
          const settleTimeoutOnce = () => {
            if (!isTimeout || settledTimeout) return;
            const priorUnsalvaged = Number(subtask.meta?.consecutiveUnsalvagedTimeouts || 0);
            settledTimeout = settleOwnedExecutionTimeout(begunTimeout, {
              ...timeoutOwner,
              provider: agentProvider,
              error: err,
              exitInfo: errExitInfo,
              salvaged: salvagedTimeout,
              lastPreservationSha: salvagedTimeout ? salvageHeadSha : null,
              allowEscalation: timeoutTargets.hasTarget,
              resumeMeta: { ...(timeoutResume || {}), consecutiveUnsalvagedTimeouts: salvagedTimeout ? 0 : priorUnsalvaged + 1 },
              park: timeoutPark,
            });
          };
          if (isTimeout) {
            timeoutTargets = findEscalationTargets(projectId, subtask, agentId, agentProvider);
            begunTimeout = beginOwnedExecutionTimeout(timeoutOwner);
            childSettled = await awaitChildExit();
          } else if (isLifetimeOrSignalKill) {
            if (executionContract.getAttempt(attempt.attemptId)?.processRunning) {
              executionContract.cancelAttempt(attempt.attemptId, err?.message || 'lifetime_or_signal_kill');
            }
            childSettled = await awaitChildExit();
          }
          // The row stays `executing` during the waits here, so an operator
          // interrupt or a shutdown can still take over. They own the salvage then.
          const timeoutHandedOver = () => {
            if (!isTimeout || (!shuttingDown && !steeringInterruptOwnsWorktree(handoverKey))) return false;
            armSteeringHandover();
            setAgentIdle(thinkingAgents, thinkingKey);
            return true;
          };
          if (timeoutHandedOver()) return true;
          if (!childSettled) parkUnsafeTimeout('child_exit_unconfirmed');

          let preservedDrift = null;
          if (worktreeInfo.enabled) {
            if ((isTimeout || isLifetimeOrSignalKill) && !childSettled) {
              retainWorktreeOnExit = true;
              retainSubtaskBranchOnExit = true;
              recordRetainedWorktree({
                projectDir: workingDir,
                worktreePath: worktreeInfo.worktreePath,
                assignedBranch: worktreeInfo.subtaskBranch,
                reason: 'child_exit_timeout',
              });
              log.warn('Timed-out/killed child did not settle within 5500ms — retaining worktree fail-closed', {
                projectId, taskId, subtaskId: subtask.id, agentId, worktreePath: worktreeInfo.worktreePath,
              });
            } else {
              try {
                preservedDrift = describeWorktreeBranchDrift({
                  projectDir: workingDir,
                  worktreePath: worktreeInfo.worktreePath,
                  subtaskBranch: worktreeInfo.subtaskBranch,
                });
              } catch (driftErr) {
                preservedDrift = { drifted: false };
                if (isTimeout || isLifetimeOrSignalKill) {
                  retainWorktreeOnExit = true;
                  retainSubtaskBranchOnExit = true;
                  recordRetainedWorktree({
                    projectDir: workingDir,
                    worktreePath: worktreeInfo.worktreePath,
                    assignedBranch: worktreeInfo.subtaskBranch,
                    reason: 'drift_check_exception',
                  });
                  parkUnsafeTimeout('drift_check_failed');
                  log.warn('Drift inspection threw during timeout cleanup — retaining worktree fail-closed', {
                    projectId, taskId, subtaskId: subtask.id, error: driftErr.message,
                  });
                }
              }

              if (preservedDrift.drifted) {
                retainWorktreeOnExit = true;
                retainSubtaskBranchOnExit = true;
                recordRetainedWorktree({
                  projectDir: workingDir,
                  worktreePath: worktreeInfo.worktreePath,
                  assignedBranch: worktreeInfo.subtaskBranch,
                  actualBranch: preservedDrift.actualBranch,
                  reason: 'drifted_worktree',
                });
                parkUnsafeTimeout('worktree_branch_drift', {
                  actualBranch: preservedDrift.actualBranch || null, headSha: preservedDrift.headSha || null,
                });
                log.error('Preserving drifted worktree commits after execution error', {
                  projectId, taskId, subtaskId: subtask.id, agentId,
                  message: preservedDrift.message,
                  headSha: preservedDrift.headSha,
                  actualBranch: preservedDrift.actualBranch,
                  expectedBranch: preservedDrift.expectedBranch,
                });
                addMessage(projectId, channelId, 'System', preservedDrift.message, 'system');
              } else {
                if (isTimeout && !begunTimeout.owned && reusedSelfHealWorktree) {
                  retainWorktreeOnExit = true;
                  retainSubtaskBranchOnExit = true;
                } else if (isTimeout || isLifetimeOrSignalKill) {
                  // A stale attempt is salvaged too: its edits stay pinned as
                  // evidence, and the fenced settlement publishes nothing.
                  await reapAttemptProcessesSafely({
                    attemptId: attempt.attemptId,
                    worktreePath: worktreeInfo.worktreePath,
                    phase: 'pre_timeout_preserve',
                    excludeAttemptId: attempt.attemptId,
                  });
                  if (timeoutHandedOver()) return true;
                  try {
                    const salvage = preserveTimeoutWorktree({
                      projectDir: workingDir,
                      worktreePath: worktreeInfo.worktreePath,
                      subtaskBranch: worktreeInfo.subtaskBranch,
                      baseSha: worktreeInfo.baseSha,
                      subtaskId: subtask.id,
                      dirName: worktreeInfo.dirName || subtask.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
                    });
                    retainWorktreeOnExit = reusedSelfHealWorktree || Boolean(salvage?.mustRetainWorktree);
                    retainSubtaskBranchOnExit = reusedSelfHealWorktree || Boolean(salvage?.mustRetainBranch);
                    if (salvage?.preserved) {
                      salvageHeadSha = salvage.headSha || null;
                      // A resumed attempt that added nothing saved no new work.
                      salvagedTimeout = salvageHeadSha !== resumeResult?.headSha;
                      let changedFiles = null;
                      try {
                        changedFiles = execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', `${worktreeInfo.baseSha}..${salvage.headSha}`], {
                          cwd: workingDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
                        }).split('\0').filter(Boolean);
                      } catch { changedFiles = null; }
                      if (isTimeout) {
                        const evidenceRef = pinSubtaskSalvageRef({
                          projectDir: workingDir, taskId, subtaskId: subtask.id,
                          attemptId: attempt.attemptId, headSha: salvage.headSha,
                        });
                        const blockedPaths = findUnsafeSalvagePaths(changedFiles || []);
                        const evidence = { evidenceRef: evidenceRef || salvage.preservationBranch, headSha: salvage.headSha };
                        if (!evidenceRef) parkUnsafeTimeout('salvage_ref_unpinned', evidence);
                        else if (!changedFiles) parkUnsafeTimeout('changed_paths_unverified', evidence);
                        else if (blockedPaths.length > 0) parkUnsafeTimeout('protected_paths', { ...evidence, blockedPaths });
                        const publish = timeoutResumable && !timeoutPark;
                        const priorConflict = subtask.meta?.resumeConflict;
                        timeoutResume = {
                          ...(publish ? buildSalvageResumeMeta(
                            subtask,
                            { ...salvage, preservationBranch: evidenceRef, changedFiles: changedFiles.slice(0, 50) },
                            {
                              resumeOrigBaseSha: worktreeInfo.baseSha, resumeCause: 'timeout',
                              interruptedAt: new Date().toISOString(), interruptedByShutdown: false,
                            },
                          ) : {}),
                          ...(publish && priorConflict ? { priorResumeConflict: priorConflict, resumeConflict: null } : {}),
                          // A pending merge-conflict hint names a different commit; keep it.
                          ...(publish && subtask.meta?.mergeConflict === true ? {} : {
                            lastPreservationBranch: salvage.preservationBranch,
                            lastPreservationSha: salvage.headSha,
                            lastPreservedFiles: (changedFiles || []).slice(0, 50),
                          }),
                        };
                      }
                      log.warn('Preserved timeout/killed worktree edits before discard', {
                        projectId, taskId, subtaskId: subtask.id, agentId,
                        preservationBranch: salvage.preservationBranch,
                        headSha: salvage.headSha,
                        salvagedUncommitted: salvage.salvagedUncommitted,
                      });
                      addMessage(projectId, channelId, 'System',
                        `Preserved partial work from timed-out @${agentId} on ${salvage.preservationBranch} (${salvage.headSha.slice(0, 9)}).`,
                        'system');
                    } else if (salvage?.mustRetainWorktree || salvage?.mustRetainBranch) {
                      parkUnsafeTimeout(salvage.blockedPaths?.length ? 'protected_paths' : 'salvage_incomplete', {
                        headSha: salvage.headSha || null, blockedPaths: salvage.blockedPaths || [],
                      });
                      log.warn('Retaining timeout/killed worktree/branch fail-closed after incomplete salvage', {
                        projectId, taskId, subtaskId: subtask.id, agentId,
                        mustRetainWorktree: salvage.mustRetainWorktree,
                        mustRetainBranch: salvage.mustRetainBranch,
                        blockedPaths: salvage.blockedPaths || [],
                      });
                    }
                  } catch (salvErr) {
                    retainWorktreeOnExit = true;
                    retainSubtaskBranchOnExit = true;
                    recordRetainedWorktree({
                      projectDir: workingDir,
                      worktreePath: worktreeInfo.worktreePath,
                      assignedBranch: worktreeInfo.subtaskBranch,
                      reason: 'salvage_exception',
                    });
                    parkUnsafeTimeout('salvage_failed');
                    log.warn('Failed to salvage timeout worktree — retaining fail-closed', {
                      projectId, taskId, subtaskId: subtask.id, error: salvErr.message,
                    });
                  }
                }
                settleTimeoutOnce();
                if (!retainWorktreeOnExit && !reusedSelfHealWorktree) {
                  await reapAttemptProcessesSafely({
                    attemptId: attempt.attemptId,
                    worktreePath: worktreeInfo.worktreePath,
                    phase: 'pre_error_discard',
                    excludeAttemptId: attempt.attemptId,
                  });
                  try {
                    await discardSubtaskWorktreeLocked({
                      projectDir: workingDir,
                      worktreePath: worktreeInfo.worktreePath,
                      subtaskBranch: retainSubtaskBranchOnExit ? null : worktreeInfo.subtaskBranch,
                      dirName: worktreeInfo.dirName || subtask.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
                    });
                  } catch { /* best-effort */ }
                  await reapAttemptProcessesSafely({
                    attemptId: attempt.attemptId,
                    worktreePath: worktreeInfo.worktreePath,
                    phase: 'post_error_discard',
                    excludeAttemptId: attempt.attemptId,
                  });
                }
              }
            }
          }

          settleTimeoutOnce();

          if (isTimeout && settledTimeout.outcome !== 'stale') {
            const isStallTimeout = err?.timeoutKind === 'stall';
            const priorUnsalvaged = Number(subtask.meta?.consecutiveUnsalvagedTimeouts || 0);
            const productiveTimeout = isStallTimeout
              ? Boolean(salvagedTimeout)
              : (Boolean(salvagedTimeout) || (priorUnsalvaged < 2 && Boolean(
                err?.hadActivity || Number(err?.outputBytes) > 256 || err?.timeoutKind === 'ceiling'
              )));
            const timeoutCooldownMs = productiveTimeout ? 10_000 : (5 * 60 * 1000);
            const targetUntil = Date.now() + timeoutCooldownMs;
            const prevCooldown = agentCooldowns?.get?.(agentId);
            const prevUntil = Number(prevCooldown?.until) || 0;
            if (prevUntil <= targetUntil) {
              agentCooldowns?.set?.(agentId, {
                until: targetUntil,
                reason: productiveTimeout ? 'execution_ceiling' : 'execution_timeout',
                confidence: 'soft',
              });
            }
            if (!productiveTimeout) {
              circuitBreaker?.recordFailure?.({ agentId, provider: agentProvider }, null, 'timeout');
            }
          }

          if (isTimeout) {
            const settled = settledTimeout;
            setAgentIdle(thinkingAgents, thinkingKey);
            if (settled.action === 'exhausted') {
              if (!settled.escalated && settled.failed !== false) {
                taskManager.updateSubtask(projectId, taskId, subtask.id,
                  { failureReason: 'timeout' }, 'system');
                parkTaskProviderAttemptsExhausted({
                  projectId, taskId, subtaskId: subtask.id, channelId, title: task.title,
                  agentProvider, errorMessage: settled.error || err.message, failureReason: 'timeout', targets: timeoutTargets,
                });
              }
              const exhaustedText = settled.escalated
                ? `Subtask timed out by @${agentId} (${err.message}) — retry budget exhausted, escalating to higher-tier agent`
                : `Subtask failed: "${subtask.text}" by @${agentId} — ${err.message} (provider attempts exhausted — awaiting operator)`;
              addMessage(projectId, channelId, 'System', exhaustedText, 'system');
              return true;
            }
            if (settled.action === 'parked') {
              const evidence = timeoutPark.evidenceRef || timeoutPark.worktreePath;
              addMessage(projectId, channelId, 'System',
                `Subtask parked for an operator: "${subtask.text}" by @${agentId} — ${err.message}. Its saved work cannot be resumed safely (${settled.cause})${evidence ? `; see ${evidence}` : ''}.`, 'system');
              return true;
            }
            if (settled.action !== 'retried') {
              log.info('Discarding stale/fenced run outcome — subtask no longer owned by this attempt', {
                agentId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId,
                error: String(err.message || err).slice(0, 120),
                ownsPersisted: settled.ownsPersisted,
                ownsInMemory: settled.ownsInMemory,
              });
              return true;
            }
            addMessage(projectId, channelId, 'System',
              `Subtask requeued: "${subtask.text}" — ${err.message}`, 'system');
            return true;
          }

          // Capture ownership BEFORE cancelling. cancelAttempt aborts the fence,
          // and a post-cancel isFenceValid() looks like a stale attempt.
          const exitInfo = classifyExitSignal(err);
          const freshTaskErr = taskManager.getTask(projectId, taskId);
          const freshSt = freshTaskErr?.subtasks?.find(s2 => s2.id === subtask.id);
          const ownsPersisted = executionContract.verifyPersistedSubtaskRecord(
            { task: freshTaskErr, subtask: freshSt },
            { attemptId: attempt.attemptId, fenceToken: attempt.fenceToken, agentId }
          );
          const ownsInMemory = executionContract.isFenceValid(
            { projectId, taskId, subtaskId: subtask.id },
            attempt.attemptId,
            attempt.fenceToken
          );
          const evictedByOwnPool = Boolean(
            attempt.status === 'cancelled' &&
            String(attempt.cancelReason || '').startsWith(`pool_eviction:${poolKey}:`)
          );
          const wasCurrentOwner = ownsPersisted && (ownsInMemory || evictedByOwnPool);
          if (executionContract.getAttempt(attempt.attemptId)?.processRunning) {
            executionContract.cancelAttempt(attempt.attemptId, err?.message || 'execution_error');
          }
          setAgentIdle(thinkingAgents, thinkingKey);

          // Late-outcome & fence guard (#108 + Phase 1A Finding #3): a stale/superseded attempt
          // MUST NEVER trip pool eviction, cancel successors, rollback snapshots, or mutate subtask state!
          if (!wasCurrentOwner) {
            log.info('Discarding stale/fenced run outcome — subtask no longer owned by this attempt', {
              agentId, taskId, subtaskId: subtask.id, attemptId: attempt.attemptId,
              currentAssignee: freshSt?.assignee ?? null, currentStatus: freshSt?.status ?? 'missing',
              currentAttemptId: freshSt?.meta?.attemptId ?? null,
              error: String(err.message || err).slice(0, 120),
            });
            return true;
          }

          // Only the current active owner experiencing structured exit 143 may trip pool eviction
          // (Finding #4: structured exitCode === null is strictly local_signal_exempt).
          if (ownsInMemory && exitInfo.isExit143 && poolArbiter) {
            poolArbiter.tripPoolEviction(poolKey, {
              reason: err.message || 'exit 143',
              exitCode: exitInfo.exitCode,
              error: err,
            });
          }

          // Roll back task state to pre-dispatch snapshot to avoid partial writes
          if (preDispatchSnapshot) {
            try {
              taskManager.restoreTaskState(projectId, preDispatchSnapshot, 'provider_error', {
                subtaskId: subtask.id,
              });
              const restoredTask = taskManager.getTask(projectId, taskId);
              if (restoredTask) {
                subtask = restoredTask.subtasks.find(s => s.id === subtask.id) || subtask;
              }
            } catch (restoreErr) {
              log.warn('Failed to restore task snapshot after provider error', {
                taskId,
                subtaskId: subtask?.id,
                error: restoreErr.message,
              });
            }
          }

          // Debugging breadcrumb (after rollback so it survives the restore):
          // what was asked + what the transport error was.
          try {
            const stStatus = subtask?.status;
            const stripPreviews = stStatus === 'done' || stStatus === 'cancelled';
            const previewCap = stStatus === 'failed' ? FAILED_DISPATCH_PREVIEW_MAX_CHARS : 4000;
            taskManager.updateSubtask(projectId, taskId, subtask.id, {
              meta: {
                lastDispatch: {
                  agentId,
                  at: new Date().toISOString(),
                  ...(stripPreviews ? {} : {
                    promptPreview: String(taskContext || '').slice(0, previewCap),
                    responsePreview: null,
                  }),
                  error: String(err.message || err).slice(0, 1000),
                },
              },
            }, 'system');
          } catch { /* best-effort */ }

          // SIGTERM (exit 143) = Anthropic concurrent session overflow. Capacity, not capability.
          // Requeue cleanly like a rate limit — do not escalate, do not add to failedProviders,
          // do not record CB fault (provider is healthy, just overloaded).
          const isSigterm = exitInfo.isExit143 || evictedByOwnPool;
          // exit null = process killed by signal (shutdown, reaper, OOM). A
          // provider cannot signal-kill our local process, so this is NEVER a
          // capability failure — recording it poisoned breakers with 'unknown'
          // during the 2026-08-10 restart storm. Same no-CB treatment as 143.
          const isSignalKill = isSigterm || exitInfo.isExitNull;
          // Sandbox capacity rejection = transient, not a provider failure.
          // e.g. "Sandbox: per-provider limit reached for ollama" when the local agent is already busy.
          const isSandboxCap = /per-provider limit reached/i.test(err.message || '');
          // Per-agent exclusivity = agent already running a subtask, strategist or seek tried to double-spawn.
          // Capacity signal, not capability failure — same treatment as isSandboxCap.
          const isDuplicateSpawn = /duplicate spawn blocked/i.test(err.message || '')
            || /already has an active process/i.test(err.message || '');
          const isCapacityError = isSandboxCap || isDuplicateSpawn;

          if (!isSignalKill && !isCapacityError && circuitBreaker) {
            // Classify the failure so the CB carries the reason into the
            // circuit_breaker:open event. Cooldown-setter then picks a
            // proportional duration — short for timeout/empty, long for real
            // rate-limit messages. See RATE_LIMIT_SEMANTICS.cooldownByReason.
            const failureReason = classifyCbFailureReason(err);
            // Billing failures are account/provider-wide (never per-model buckets)
            // so sibling models on the same provider are blocked together.
            const cbKey = failureReason === 'rate_limit'
              ? breakerKeyForAgent(agent, agentProvider)
              : agentBreakerProvider;
            circuitBreaker.recordFailure(cbKey, null, failureReason);
          }

          if (dispatchSpan) {
            const durationMs = Date.now() - dispatchStartTime;
            dispatchSpan.setAttribute('durationMs', durationMs);
            dispatchSpan.setAttribute('success', false);
            const errCat = isSigterm ? 'sigterm' : isCapacityError ? 'sandbox_capacity' : 'agent_error';
            dispatchSpan.setAttribute('errorCategory', errCat);
            if (!isSigterm && !isCapacityError) dispatchSpan.recordException(err);
            endSpan(dispatchSpan, { error: err });

            // Record provider latency for failed dispatch
            providerMetricsStore.recordProviderLatency({
              provider: agentProvider,
              latencyMs: durationMs,
              dispatchId: dispatchTraceId || subtask.id,
              agentId,
              campaignId: task.campaignId || null,
              cbState: circuitBreaker?.getState?.(agentBreakerProvider) || 'UNKNOWN',
              success: false,
            });
          }

          // Sandbox capacity or duplicate spawn — transient, requeue immediately (no cooldown, no failedProviders)
          if (isCapacityError) {
            log.warn('Capacity error — requeuing subtask (no escalation)', { agentId, taskId, subtaskId: subtask.id, reason: isDuplicateSpawn ? 'duplicate_spawn' : 'sandbox_cap' });
            taskManager.updateSubtask(projectId, taskId, subtask.id,
              { status: 'queued', error: `Requeued: sandbox capacity for ${agentProvider}` }, 'system');
            return true;
          }

          // SIGTERM — requeue subtask so any Claude agent can retry after cooldowns clear
          if (isSigterm) {
            const cooldownMs = 2 * 60 * 1000;
            agentCooldowns.set(agentId, { until: Date.now() + cooldownMs, reason: 'sigterm', confidence: 'soft' });
            log.warn('Agent killed by SIGTERM during task execution — requeuing subtask', { agentId, taskId, subtaskId: subtask.id });
            taskManager.updateSubtask(projectId, taskId, subtask.id,
              { status: 'queued', error: `Requeued after SIGTERM on @${agentId}` }, 'system');
            addMessage(projectId, channelId, 'System',
              `Subtask requeued: "${subtask.text}" \u2014 @${agentId} killed by concurrent session limit (2m cooldown)`, 'system');
            return true;
          }

          // Signal-killed without an exit code (exit null) \u2014 local lifecycle
          // event (shutdown/reaper/OOM), not agent capability. Requeue with a
          // soft cooldown; never escalate or burn retry budget on it.
          if (isSignalKill) {
            const cooldownMs = 2 * 60 * 1000;
            agentCooldowns.set(agentId, { until: Date.now() + cooldownMs, reason: 'signal_kill', confidence: 'soft' });
            log.warn('Agent process signal-killed during execution \u2014 requeuing subtask', { agentId, taskId, subtaskId: subtask.id });
            taskManager.updateSubtask(projectId, taskId, subtask.id,
              { status: 'queued', error: `Requeued after signal kill on @${agentId}` }, 'system');
            return true;
          }

          // Rate limit errors are availability failures — requeue cleanly
          if (RATE_LIMIT_RE.test(err.message || '')) {
            const mins = setAgentCooldown(agentId, err.message || '');
            taskManager.updateSubtask(projectId, taskId, subtask.id,
              { status: 'failed', error: `Rate limited (${agentId}, ${mins}m cooldown)` }, agentId);
            if (eventBus) {
              emitTelemetry(eventBus, 'subtask_failed', {
                agentId, taskId, projectId, phase: 'subtask_lifecycle',
                payload: { subtaskId: subtask.id, subtaskText: subtask.text, complexity: subtask.complexity || 'medium', status: 'failed', error: `Rate limited (${mins}m cooldown)`, requeued: true },
              });
            }
            taskManager.updateSubtask(projectId, taskId, subtask.id,
              { status: 'queued', error: `Requeued after ${agentId} rate limit` }, 'system');
            addMessage(projectId, channelId, 'System',
              `Subtask requeued: "${subtask.text}" \u2014 @${agentId} hit rate limit (${mins}m cooldown)`, 'system');
            return true;
          }

          const targets = findEscalationTargets(projectId, subtask, agentId, agentProvider);
          const cbFailureReason = classifyCbFailureReason(err);
          const permanentReason = classifyPermanentFailureReason({
            error: err,
            reason: cbFailureReason !== 'unknown' ? cbFailureReason : null,
          });
          const isTransient = !permanentReason && isTransientRetryableError({
            error: err,
            reason: cbFailureReason !== 'unknown' ? cbFailureReason : null,
            exitInfo,
          });
          const resolvedFailureReason = permanentReason
            || (cbFailureReason !== 'unknown'
              ? cbFailureReason
              : (isTransient ? 'transient' : String(err?.code || err?.message || 'execution_error').slice(0, 500)));

          let reflection = null; // populated in terminal else; used by pattern_detected learning below
          if (!targets.hasTarget && permanentReason) {
            // Permanent auth/config/policy error on a single-provider roster: skip retry and park immediately.
          } else if (!targets.hasTarget && isTransient && typeof taskManager.retrySameProviderSubtask === 'function') {
            const configuredSameMax = Number.isInteger(config.tasks?.sameProviderMaxRetries) && config.tasks.sameProviderMaxRetries >= 0
              ? config.tasks.sameProviderMaxRetries
              : 2;
            const sameMaxRetries = isVerbatim ? Math.min(1, configuredSameMax) : configuredSameMax;
            const retriedSame = taskManager.retrySameProviderSubtask(projectId, taskId, subtask.id, {
              agentId,
              claimedAt: subtask.claimedAt,
              provider: agentProvider,
              error: err,
              reason: resolvedFailureReason,
              failureReason: resolvedFailureReason,
              exitInfo,
              maxRetries: sameMaxRetries,
              backoffMsList: config.tasks?.sameProviderBackoffMs,
            });
            if (retriedSame === 'stale') return true;
            if (retriedSame) {
              const subtaskAfterRetry = taskManager.getTask(projectId, taskId)?.subtasks.find(s => s.id === subtask.id);
              const backoffMs = subtaskAfterRetry?.backoffMs || 0;
              const retryCount = subtaskAfterRetry?.meta?.sameProviderRetries || 1;
              const nextRetryAt = subtaskAfterRetry?.nextRetryAt || null;
              addMessage(projectId, channelId, 'System',
                `Subtask failed by @${agentId} (${err.message}) \u2014 retrying same provider (attempt ${retryCount}/${sameMaxRetries}, backoff ${backoffMs}ms)`, 'system');
              if (eventBus) {
                emitTelemetry(eventBus, 'subtask_retried', {
                  agentId, taskId, projectId, phase: 'subtask_lifecycle',
                  payload: {
                    subtaskId: subtask.id, subtaskText: subtask.text,
                    complexity: subtask.complexity || 'medium',
                    reason: resolvedFailureReason, error: err.message,
                    provider: agentProvider, sameProviderRetries: retryCount,
                    backoffMs, nextRetryAt,
                    lastFailedAgentId: subtaskAfterRetry?.lastFailedAgentId || agentId,
                  },
                });
              }
              return true;
            }
          } else {
            // Retry with exponential backoff before escalation
            const retried = taskManager.retrySubtask(projectId, taskId, subtask.id, {
              agentId, claimedAt: subtask.claimedAt, provider: agentProvider, error: err, exitInfo,
            });
            if (retried === 'stale') return true; // claim changed hands — outcome superseded
            if (retried) {
              const subtaskAfterRetry = taskManager.getTask(projectId, taskId)?.subtasks.find(s => s.id === subtask.id);
              const backoffMs = subtaskAfterRetry?.backoffMs || 0;
              const retryAttempts = subtaskAfterRetry?.retryAttempts || 1;
              addMessage(projectId, channelId, 'System',
                `Subtask failed by @${agentId} (${err.message}) \u2014 retrying (attempt ${retryAttempts}/3, backoff ${backoffMs}ms)`, 'system');
              if (eventBus) {
                emitTelemetry(eventBus, 'subtask_retried', {
                  agentId, taskId, projectId, phase: 'subtask_lifecycle',
                  payload: { subtaskId: subtask.id, subtaskText: subtask.text, complexity: subtask.complexity || 'medium', reason: 'execution_error', error: err.message, provider: agentProvider, retryAttempts, backoffMs },
                });
              }
              return true;
            }
          }
          // Retries exhausted (or permanent error on single-provider roster) — escalate only when a higher-tier or alternate eligible provider remains
          const escalated = taskManager.escalateSubtask(projectId, taskId, subtask.id, agentProvider, {
            agentId, claimedAt: subtask.claimedAt, provider: agentProvider, error: err, exitInfo,
            failureReason: resolvedFailureReason,
            allowEscalation: targets.hasTarget,
          });
          if (escalated === 'stale') return true; // claim changed hands — outcome superseded
          if (escalated) {
            addMessage(projectId, channelId, 'System',
              `Subtask failed by @${agentId} (${err.message}) \u2014 retry exhausted, escalating to higher-tier agent`, 'system');
            if (eventBus) {
              emitTelemetry(eventBus, 'subtask_escalated', {
                agentId, taskId, projectId, phase: 'subtask_lifecycle',
                payload: { subtaskId: subtask.id, subtaskText: subtask.text, complexity: subtask.complexity || 'medium', reason: 'execution_error', error: err.message, provider: agentProvider },
              });
            }
          } else {
            const finalError = isVerbatim
              ? `${err.message} — verbatim retry-once-then-flag exhausted`
              : `${err.message} — all providers exhausted`;
            if (targets.hasTarget && !isVerbatim && !subtask.meta?.reflectionAttempted) {
              reflection = await reflectOnTerminalSubtask(projectId, taskId, subtask, err.message);
            }
            if (reflection?.newText) {
              taskManager.updateSubtask(projectId, taskId, subtask.id, {
                status: 'queued', text: reflection.newText,
                failedProviders: [], retryCount: 0,
                error: `Reformulated after reflection (prior: ${(subtask.failedProviders||[]).join(', ')})`,
                meta: { reflectionAttempted: true, originalText: subtask.text },
              }, 'system');
              addMessage(projectId, channelId, 'System',
                `Subtask reformulated by @${reflection.architectId}: "${reflection.newText.substring(0, 120)}"`, 'system');
            } else {
              taskManager.updateSubtask(projectId, taskId, subtask.id,
                { status: 'failed', error: finalError, failureReason: resolvedFailureReason }, agentId);
              parkTaskProviderAttemptsExhausted({
                projectId, taskId, subtaskId: subtask.id, channelId, title: task.title,
                agentProvider, errorMessage: finalError, failureReason: resolvedFailureReason, targets,
              });
              addMessage(projectId, channelId, 'System',
                `Subtask failed: "${subtask.text}" by @${agentId} \u2014 ${err.message} (all providers exhausted)`, 'system');
              if (eventBus) {
                emitTelemetry(eventBus, 'subtask_failed', {
                  agentId, taskId, projectId, phase: 'subtask_lifecycle',
                  payload: { subtaskId: subtask.id, subtaskText: subtask.text, complexity: subtask.complexity || 'medium', status: 'failed', error: finalError },
                });
              }
            }
          }
          // Capture escalation as learning
          if (learningsManager) {
            learningsManager.add(projectId, {
              category: 'escalation_failure',
              pattern: `Execution error from ${agentProvider}: ${(err.message || '').substring(0, 200)}`,
              why: `Provider ${agentProvider} threw error on subtask. Complexity: ${subtask.complexity || 'medium'}.`,
              correction: `Escalated from ${subtask.complexity || 'medium'}. Provider ${agentProvider} errored, excluding from future routing.`,
              severity: 'important',
              source: { taskId, subtaskId: subtask.id, agentId, campaignId: task.campaignId, milestoneId: task.milestoneId },
              tags: [`provider:${agentProvider}`, `complexity:${subtask.complexity || 'medium'}`],
            });
            const priorFailures = subtask.failedProviders || [];
            if (priorFailures.length >= 1) {
              const allFailed = [...priorFailures, agentProvider];
              learningsManager.add(projectId, {
                category: 'pattern_detected',
                pattern: `Subtask failed across ${allFailed.length} providers: ${(subtask.text || '').substring(0, 200)}`,
                why: `Providers [${allFailed.join(', ')}] all failed. Errors: ${(err.message || '').substring(0, 150)}`,
                correction: reflection?.correction
                  || (escalated ? 'Subtask requires higher-tier agent or manual intervention.'
                               : 'Requires manual intervention \u2014 all providers exhausted.'),
                severity: allFailed.length >= 3 ? 'critical' : 'important',
                source: { taskId, subtaskId: subtask.id, agentId, campaignId: task.campaignId, milestoneId: task.milestoneId },
                tags: [...allFailed.map(p => `provider:${p}`), 'pattern:repeated-failure',
                       ...extractDomainTags(subtask.text || '')],
              });
            }
          }
          // Record failure for adaptive routing
          if (scoreboard) {
            const elapsed = Date.now() - (subtask.claimedAt ? new Date(subtask.claimedAt).getTime() : Date.now());
            scoreboard.record(agentId, { success: false, durationMs: elapsed, complexity: subtask.complexity || 'medium', provider: agentProvider });
          }
        }
        } finally {
          if (steeringInterruptOwnsWorktree(handoverKey) || seekFlight?.pending) {
            armSteeringHandover();
            // A live interrupt waiter owns salvage. Committing here races that
            // wait and can check the agent in while the child is still writing.
            if (seekFlight && !seekFlight.interruptOwnsCommit) {
              const childLive = Boolean(executionContract.getAttempt(attempt.attemptId)?.processRunning);
              if (seekFlight.pending && !seekFlight.committed && !seekFlight.deferredCommit) {
                if (childLive && activeRawSendPromise) {
                  seekFlight.deferredCommit = true;
                  activeRawSendPromise.finally(() => {
                    completeSteeringHandover(seekFlight, { schedule: true });
                  });
                } else {
                  // Child has exited (send rejection, or no send yet). Salvage
                  // and requeue now, before the discard below.
                  completeSteeringHandover(seekFlight, { schedule: true });
                }
              }
            }
          }
          if (seekFlight && !seekFlight.sendPromise && !executionContract.getAttempt(attempt.attemptId)?.processRunning) {
            seekFlight.exitedWithoutChild = true;
          }
          seekFlight?.releaseSend(null);
          if (!enteredExecutionLoop && (reusedSteeringWorktree || reusedSelfHealWorktree || worktreeInfo.reason === 'steering_redispatch' || worktreeInfo.reason === 'self_heal_repair')) {
            retainWorktreeOnExit = true;
            retainSubtaskBranchOnExit = true;
          }
          finishAttemptOnce(enteredExecutionLoop ? undefined : 'failed');
          if (!shuttingDown && !retainWorktreeOnExit && !reusedSelfHealWorktree && worktreeInfo.enabled && worktreeInfo.worktreePath && existsSync(worktreeInfo.worktreePath)) {
            await reapAttemptProcessesSafely({
              attemptId: attempt.attemptId,
              worktreePath: worktreeInfo.worktreePath,
              phase: 'pre_finally_discard',
              excludeAttemptId: attempt.attemptId,
            });
            try {
              await discardSubtaskWorktreeLocked({
                projectDir: workingDir,
                worktreePath: worktreeInfo.worktreePath,
                subtaskBranch: retainSubtaskBranchOnExit ? null : worktreeInfo.subtaskBranch,
                dirName: worktreeInfo.dirName || subtask.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
              });
            } catch { /* best-effort */ }
            await reapAttemptProcessesSafely({
              attemptId: attempt.attemptId,
              worktreePath: worktreeInfo.worktreePath,
              phase: 'post_finally_discard',
              excludeAttemptId: attempt.attemptId,
            });
          }
          if (seekFlight && !seekFlight.deferredCommit && !seekFlight.committed && !seekFlight.interruptOwnsCommit) {
            seekFlight.settled = true;
            seekFlights.delete(attempt.attemptId);
          }
          // Do not release the agent while an interrupt commit is still waiting
          // on the child, or while that commit was deferred until process exit.
          const interruptStillOwns = Boolean(seekFlight?.interruptOwnsCommit && !seekFlight.committed);
          let releasedExecutionCookie = false;
          if (!seekFlight?.interruptOwnsCommit && !interruptStillOwns && !seekFlight?.deferredCommit) {
            releasedExecutionCookie = checkinCookieOnce();
          }
          if (releasedExecutionCookie && !isDraining()) {
            // slot:released — wake idle peers only for roles that actually have
            // unblocked queued work so we never burn a reviewer's cooldown early.
            wakeAgentsForQueuedWork(projectId);
          }
          // ─── Governance unlock + integrity check ───────────────────
          if (govLocked.length > 0 && unlockGovernanceFiles) {
            unlockGovernanceFiles(govLocked);
          }
          if (!shuttingDown && govHashes && verifyGovernanceIntegrity) {
            const tampered = verifyGovernanceIntegrity(PROJECT_DIR, govHashes);
            if (tampered.length > 0) {
              // A governance file can differ from the task-start snapshot for two
              // very different reasons:
              //   (1) an AGENT modified it mid-task → real tampering, must revert.
              //   (2) the OPERATOR edited it in the UI and saveAgentsConfig
              //       committed it → legitimate; the change is already in HEAD.
              // Reverting (2) is the ship-blocker that silently undid every UI
              // agent edit (incident 2026-06-15). Discriminator: a git-TRACKED
              // governance file that is CLEAN vs HEAD (no uncommitted diff) can
              // only be a committed operator edit — agents are chmod-444-locked
              // during their task and cannot commit. Anything with an uncommitted
              // working-tree diff, or an untracked file (e.g. .env), keeps the
              // snapshot/revert protection.
              const legitimate = [];
              const realTampered = [];
              const matchesRegisteredPersona = (filePath) => {
                const personaMatch = String(filePath || '').replace(/\\/g, '/').match(/\.synapse\/agents\/([^/]+)\/persona\.md$/);
                if (!personaMatch) return false;
                const targetAgentId = personaMatch[1];
                const targetAgent = agents[targetAgentId];
                // Only treat as memory-authoritative when the agent exists in
                // memory with a non-empty persona matching disk AND passing
                // verifyPersonaIntegrity() — never accept unregistered rogue
                // persona files or wiped/empty files via fail-open defaults.
                if (!targetAgent || typeof targetAgent.persona !== 'string' || !targetAgent.persona.trim()) {
                  return false;
                }
                if (!verifyPersonaIntegrity) return false;
                let disk = null;
                try { disk = readFileSync(filePath, 'utf-8').trim(); } catch { return false; }
                if (!disk || disk !== targetAgent.persona.trim()) return false;
                return verifyPersonaIntegrity(targetAgentId, disk)?.ok === true;
              };
              for (const t of tampered) {
                // agents.json gets ACTOR-based attribution: the orchestrator
                // knows exactly what it writes (serializeAgentsConfig is the
                // byte-exact canonical form of live memory). disk === canonical
                // ⇒ the orchestrator's own write (validation results, status
                // heals, UI edits) — NOT tampering. The old timing-based
                // attribution blamed whichever agent had a subtask in flight
                // and could treat routine writes as tampering on installs
                // with no tracked file to compare against.
                if (t.path.endsWith(`.synapse/agents.json`) || t.path.endsWith(`.synapse\\agents.json`)) {
                  let disk = null;
                  try { disk = readFileSync(t.path, 'utf-8'); } catch { /* missing/unreadable → realTampered */ }
                  if (disk !== null && disk === serializeAgentsConfig()) {
                    legitimate.push(t);
                    continue;
                  }
                  realTampered.push({ ...t, isAgentsJson: true });
                  continue;
                }
                if (/\.synapse\/agents\/[^/]+\/persona\.md$/.test(String(t.path || '').replace(/\\/g, '/'))) {
                  if (matchesRegisteredPersona(t.path) || isPathCommittedClean(PROJECT_DIR, t.path)) {
                    legitimate.push(t);
                    continue;
                  }
                  realTampered.push(t);
                  continue;
                }
                if (isPathCommittedClean(PROJECT_DIR, t.path)) legitimate.push(t);
                else realTampered.push(t);
              }
              // Re-baseline the snapshot for committed operator edits so neither
              // this run's stillBroken re-verify nor a later task's check treats
              // them as tampering.
              if (legitimate.length > 0) {
                const fresh = hashGovernanceFiles ? hashGovernanceFiles(PROJECT_DIR) : null;
                for (const { path: lPath } of legitimate) {
                  if (fresh && fresh.has(lPath)) govHashes.set(lPath, fresh.get(lPath));
                  log.info('Governance file change accepted (committed operator edit)', { path: lPath });
                }
              }
              if (realTampered.length > 0) {
              for (const { path: tPath, isAgentsJson } of realTampered) {
                if (isAgentsJson) {
                  // Restore from MEMORY — the orchestrator's live state is
                  // authoritative for agents.json and works on every install
                  // topology (git checkout can't restore an untracked file).
                  try {
                    saveAgentsConfig();
                    log.warn('Governance: agents.json restored from in-memory state after unexpected on-disk change', { agentId, taskId });
                  } catch (restoreErr) {
                    log.error('Governance: agents.json memory-restore failed', { error: restoreErr.message });
                  }
                  continue;
                }
                try {
                  // execFileSync: tPath is agent-influenced — never interpolate it into a shell string.
                  // Same checkout the campaign integration merges into: hold the repo lock so a
                  // sibling worktree finish cannot interleave this index update.
                  const revertGovernancePath = () => {
                    execFileSync('git', ['checkout', 'HEAD', '--', tPath], { cwd: PROJECT_DIR, stdio: 'pipe' });
                  };
                  if (PROJECT_DIR) await withRepoIntegrationLock(PROJECT_DIR, revertGovernancePath);
                  else revertGovernancePath();
                  // Re-sync persona hash after revert — prevents integrity alarm on legitimately reverted content
                  const personaMatch = tPath.match(/\.synapse\/agents\/([^/]+)\/persona\.md$/);
                  if (personaMatch && registerPersonaHash) {
                    const revertedAgentId = personaMatch[1];
                    try {
                      const personaAbs = isAbsolute(tPath) ? tPath : join(PROJECT_DIR, tPath);
                      const personaContent = readFileSync(personaAbs, 'utf-8').trim();
                      if (agents[revertedAgentId]) agents[revertedAgentId].persona = personaContent;
                      registerPersonaHash(revertedAgentId, personaContent);
                      log.info('Persona re-synced after governance revert', { agentId: revertedAgentId });
                    } catch (readErr) {
                      log.warn('Could not re-sync persona hash after revert', { agentId: revertedAgentId, error: readErr.message });
                    }
                  }
                } catch { /* best effort revert */ }
              }
              addMessage(projectId, channelId, 'System',
                `\u26a0 GOVERNANCE VIOLATION: Agent @${agentId} modified protected files during task execution. ` +
                `Files reverted: ${realTampered.map(t => t.path).join(', ')}`, 'system');
              if (learningsManager) {
                learningsManager.add(projectId, {
                  category: 'governance_violation',
                  pattern: `Agent @${agentId} modified protected governance files: ${realTampered.map(t => t.path).join(', ')}`,
                  why: 'Agent modified files that are locked read-only during execution. Governance files are constitutionally protected.',
                  correction: 'Governance files are read-only during agent execution. Never modify protected files.',
                  severity: 'critical',
                  source: { taskId, subtaskId: subtask.id, agentId, campaignId: task.campaignId, milestoneId: task.milestoneId },
                  tags: [...realTampered.map(t => `file:${t.path}`), 'pattern:governance-violation'],
                });
              }

              // GRADUATED RESPONSE. Re-verify after restore. The blast
              // radius must match the evidence:
              //   DESTROYED (file missing/unreadable, or agents.json
              //   unparseable) and unrestorable → halt. Iter4 proved a
              //   running orchestrator with a destroyed control plane
              //   thrashes uselessly; fail loud.
              //   PRESENT but content still unexpected → alert loudly,
              //   re-baseline, and continue. process.exit here punished the
              //   whole system (all agents, in-flight validations, the UI)
              //   for one suspect file write — and under systemd
              //   Restart=always a false positive became a crash-restart
              //   loop.
              const stillBroken = verifyGovernanceIntegrity(PROJECT_DIR, govHashes)
                .filter(t => !isPathCommittedClean(PROJECT_DIR, t.path))
                .filter(t => !matchesRegisteredPersona(t.path))
                .filter(t => !(t.path.endsWith('.synapse/agents.json') && (() => {
                  try { return readFileSync(t.path, 'utf-8') === serializeAgentsConfig(); } catch { return false; }
                })()));
              const destroyed = stillBroken.filter(t => {
                try {
                  const content = readFileSync(t.path, 'utf-8');
                  if (t.path.endsWith('agents.json')) JSON.parse(content);
                  return false;
                } catch { return true; } // missing, unreadable, or unparseable
              });
              if (destroyed.length > 0) {
                const paths = destroyed.map(t => `${t.path} (${t.actual})`).join(', ');
                log.error(
                  'FATAL: control-plane file destroyed and could not be restored — halting orchestrator to prevent silent thrash',
                  { agentId, taskId, subtaskId: subtask.id, unrecoverable: paths },
                );
                addMessage(projectId, channelId, 'System',
                  `⛔ FATAL: Synapse control plane was destroyed and could not be restored (${paths}). ` +
                  `Halting to prevent damage. Investigate, restore .synapse/, and restart.`, 'system');
                process.exit(1);
              }
              if (stillBroken.length > 0) {
                // Live, parseable files with unexpected content: accept the
                // current bytes as the new baseline so every subsequent task
                // doesn't re-alarm, but tell the operator loudly.
                const paths = stillBroken.map(t => t.path).join(', ');
                log.error('Governance: control-plane content differs after restore — re-baselining and continuing (NOT halting; files are live and parseable)',
                  { agentId, taskId, subtaskId: subtask.id, paths });
                addMessage(projectId, channelId, 'System',
                  `⚠ GOVERNANCE: control-plane files changed during @${agentId}'s task and could not be reverted to their snapshot (${paths}). ` +
                  `The system continues with the current on-disk content — review these files.`, 'system');
                const fresh2 = hashGovernanceFiles ? hashGovernanceFiles(PROJECT_DIR) : null;
                if (fresh2) for (const { path: bPath } of stillBroken) {
                  if (fresh2.has(bPath)) govHashes.set(bPath, fresh2.get(bPath));
                }
              }
              } // end if (realTampered.length > 0)
            }
          }
        }

        // Completion: this agent immediately seeks its next piece of work,
        // and debounced wakeAgentsForQueuedWork notifies idle peers only for
        // roles that actually have unblocked queued work (no wasted cooldowns).
        wakeAgentsForQueuedWork(projectId);
        setImmediate(() => {
          cancelSubtasksBlockedByFailedDeps(projectId, taskId);
          const freshTask = taskManager.getTask(projectId, taskId);
          if (freshTask?.status === 'executing' && taskManager.isTaskComplete(projectId, taskId)) {
            // Transition to reviewing BEFORE calling reviewTask — promote() requires reviewing→done/failed,
            // not executing→done (which is an invalid transition and throws).
            taskManager.updateTaskStatus(projectId, taskId, 'reviewing', 'system', 'All subtasks finished');
            const reviewableTask = taskManager.getTask(projectId, taskId) || freshTask;
            reviewTask(reviewableTask).catch(err => log.error('Background reviewTask (completion chain) failed', { taskId, error: err.message }));
          }
          seekAndExecute(agentId).catch(err =>
            log.warn('Completion-chain seekAndExecute failed', { agentId, error: err.message })
          );
        });

        return true;
      }
    }

    // ── Secondary scan: failed task recovery ────────────────────────────────
    // Runs only when the primary scan found nothing to execute.
    // Three recovery paths:
    //   A. No subtasks (never planned)  → architect resets to queued and replans
    //   B. Queued subtask but task=failed (state inconsistency) → reset task to executing
    //   C. Failed subtasks, our provider not yet tried → reset retryCount, requeue, let next poll claim
    const FAILED_RECOVERY_BLOCKED_CAMPAIGN_STATUSES = new Set([
      'retired', 'completed', 'failed', 'paused', 'awaiting_approval',
    ]);
    for (const proj of projects) {
      const failedSource = typeof taskManager?.listTasksReadOnly === 'function'
        ? taskManager.listTasksReadOnly(proj.id)
        : (typeof taskManager?.listTasks === 'function' ? taskManager.listTasks(proj.id) : []);
      const failedTasks = [...failedSource]
        .filter(t => t.status === 'failed')
        .sort((a, b) => {
          const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
          const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
          return ta - tb; // oldest failures first
        });
      const _failedCampaignCache = new Map();
      const _readFailedTaskCampaign = (pid, campaignId) => {
        const key = `${pid}\u0000${campaignId}`;
        if (_failedCampaignCache.has(key)) return _failedCampaignCache.get(key);
        const reader = typeof campaignManager?.getCampaignReadOnly === 'function'
          ? (p, c) => campaignManager.getCampaignReadOnly(p, c)
          : (typeof campaignManager?.getCampaign === 'function'
            ? (p, c) => campaignManager.getCampaign(p, c)
            : null);
        let entry;
        if (!reader) {
          entry = { readable: false, campaign: null };
        } else {
          try {
            entry = { readable: true, campaign: reader(pid, campaignId) ?? null };
          } catch (err) {
            log.warn('Failed task recovery: unable to read campaign state — failing closed', {
              projectId: pid, campaignId, error: err?.message,
            });
            entry = { readable: false, campaign: null };
          }
        }
        _failedCampaignCache.set(key, entry);
        return entry;
      };
      const _getDepTask = (pid) => (depId) => {
        if (typeof taskManager?.getTaskReadOnly === 'function') {
          return taskManager.getTaskReadOnly(pid, depId);
        }
        if (typeof taskManager?.getTask === 'function') {
          return taskManager.getTask(pid, depId);
        }
        return null;
      };

      for (const task of failedTasks) {
        const { channel: channelId, id: taskId } = task;
        const projectId = task.project || proj.id;
        const sts = task.subtasks || [];
        if (sts.some(s => s.meta?.verbatim === true)) continue;
        if (task.meta?.haltedByNoFixRejection === true || (isNoFixVerificationTask(task) && sts.some(s => s.reviewVerdict === 'rejected'))) continue;
        // Mirror primary scan gates across Paths A, B, and C:
        // requeueExhausted is terminal across all recovery paths.
        if (task.requeueExhausted === true) {
          log.info('Failed task recovery skipped — requeueExhausted', { taskId, projectId });
          continue;
        }
        // Fail closed when a campaign-owned task's campaign is unreadable, missing,
        // non-active (retired/completed/failed/paused/awaiting_approval), or held at
        // a milestone approval gate.
        if (task.campaignId) {
          const { readable, campaign } = _readFailedTaskCampaign(projectId, task.campaignId);
          if (!readable || !campaign || FAILED_RECOVERY_BLOCKED_CAMPAIGN_STATUSES.has(campaign.status)) {
            log.debug('Failed task recovery skipped — campaign blocked or unreadable', {
              projectId, taskId, campaignId: task.campaignId,
              readable, campaignStatus: campaign?.status ?? null,
            });
            continue;
          }
          if (task.milestoneId) {
            const ms = campaign.milestones?.find(m => m.id === task.milestoneId);
            if (ms?.requireApproval === true && ms.status !== 'active') {
              log.debug('Failed task recovery skipped — milestone approval gate held', {
                projectId, taskId, campaignId: task.campaignId,
                milestoneId: task.milestoneId, milestoneStatus: ms.status ?? null,
              });
              continue;
            }
          }
        }
        // Unmet dependencies must not be bypassed by failed-task revival.
        if (!taskDependenciesSatisfied(task, _getDepTask(projectId))) {
          log.debug('Failed task recovery skipped — unmet dependencies', {
            projectId, taskId, dependencies: task.dependencies,
          });
          continue;
        }

        // Path A: never planned — architect/strategist agents replan.
        // The requeue brake is a hard limit here too: failed → queued → planning
        // must not be a free hop once maxRequeues is spent.
        if (sts.length === 0) {
          if (!_canAgentHandleRole(agentId, 'architect')) continue;
          const maxRequeues = config.tasks?.maxRequeues ?? 3;
          if (readRequeueCount(task) >= maxRequeues) {
            log.info('Failed task recovery skipped — requeue brake exhausted', {
              taskId, requeueCount: readRequeueCount(task), maxRequeues,
            });
            continue;
          }
          if (hardStopPlanningIfNoEligible(projectId, task, channelId)) continue;
          try {
            taskManager.updateTaskStatus(projectId, taskId, 'queued', 'system',
              `Recovery: replanning by @${agentId} (no subtasks found)`);
            addMessage(projectId, channelId, 'System',
              `Task recovering: no subtasks found — @${agentId} will replan.`, 'system');
            // Inject projectId — strategist-created tasks lack the
            // `project` field that planTask destructures (only `channel`
            // and `campaignId` get set). Without this, planTask runs
            // with projectId=undefined and crashes on taskManager
            // validation.
            const freshTask = typeof taskManager?.getTask === 'function'
              ? taskManager.getTask(projectId, taskId)
              : null;
            const baseTask = freshTask || task;
            const taskForRecoveryPlan = baseTask.project === projectId ? baseTask : { ...baseTask, project: projectId };
            planTask(taskForRecoveryPlan).catch(err =>
              log.error('Background replan (recovery) failed', { taskId, error: err.message }));
            return true;
          } catch (e) {
            log.warn('Failed task recovery (replan) error', { taskId, error: e.message });
            continue;
          }
        }

       // Path B: task is 'failed' but has a queued subtask — state inconsistency, just unblock it
        const hasQueuedSubtask = sts.some(s => s.status === 'queued');
        if (hasQueuedSubtask) {
          try {
            taskManager.updateTaskStatus(projectId, taskId, 'queued', 'system',
              `Recovery: task had queued subtask while failed`);
            taskManager.updateTaskStatus(projectId, taskId, 'executing', 'system',
              `Recovery: unblocked by @${agentId}`);
            addMessage(projectId, channelId, 'System',
              `Task recovering: @${agentId} unblocked task with orphaned queued subtask.`);
            return earlyExit(); // next poll will claim it
          } catch (e) {
            log.warn('Failed task recovery (unblock) error', { taskId, error: e.message });
            continue;
          }
        }

        // Path C: failed subtasks — requeue any our provider hasn't exhausted.
        // totalRetryCount is monotonic across retryCount resets, so poisoned
        // work eventually remains terminal instead of cycling forever.
        const MAX_FAILED_TASK_RECOVERIES = 10;
        const pathCRoster = effectiveProjectRoster(stateManager, projectId);
        const nowForPathC = Date.now();
        const retriable = sts.filter(s => {
          if (s.status !== 'failed') return false;
          if ((s.totalRetryCount || 0) >= MAX_FAILED_TASK_RECOVERIES) return false;
          if (subtaskRequiresShell(s) && isReadOnlyAgent(agents[agentId])) return false;
          if (!rosterAllowsAgent(pathCRoster, agentId, agents[agentId], s.suggestedRole || 'developer')) return false;
          if (!_canAgentHandleRoleForProject(agentId, s.suggestedRole || null, projectId)) return false;
          const myScore = providerAttemptScore(s, agentProvider);
          const alternateEligible = myScore > 0
            ? collectAlternateEligibleProviders({
                projectId,
                subtask: s,
                agentId,
                agentProvider,
                rosterSpec: pathCRoster,
              })
            : [];
          const yieldDecision = providerYieldDecision({
            subtask: s,
            provider: agentProvider,
            alternateEligible,
            now: nowForPathC,
          });
          return !yieldDecision.yield;
        });
        if (retriable.length === 0) continue;

        try {
          const recovery = taskManager.recoverFailedSubtasks(
            projectId,
            taskId,
            retriable.map(st => st.id),
            { agent: agentId, maxRecoveryAttempts: MAX_FAILED_TASK_RECOVERIES }
          );
          if (recovery.recoveredIds.length === 0) continue;
          taskManager.updateTaskStatus(projectId, taskId, 'executing', 'system',
            `Recovery: executing by @${agentId}`);
          addMessage(projectId, channelId, 'System',
            `Task recovering: @${agentId} requeued ${recovery.recoveredIds.length} failed subtask(s) for retry.`, 'system');
          log.info('Failed task recovery: subtasks requeued', {
            projectId, taskId, agentId, count: recovery.recoveredIds.length,
            subtaskIds: recovery.recoveredIds,
          });
          return earlyExit(); // next poll (this agent or another) will claim the requeued subtask
        } catch (e) {
          log.warn('Failed task recovery (retry) error', { taskId, error: e.message });
          continue;
        }
      }
    }

    return earlyExit(); // No eligible work found across all projects
    } finally {
      if (agentCookies.hasPickupSlot(agentId)) {
        agentCookies.releasePickupSlot(agentId);
      }
    }
  }

  // With audit-every-task, the first completion after boot has no previous
  // counter to sample. A restart between entering reviewing and enqueue must
  // also restore this obligation before recovery can mark the task done.
  function requiresFirstAudit(task) {
    const rows = task.subtasks || [];
    return task.type !== 'daemon' && config.tasks.audit?.interval === 1 &&
      rows.some(s => s.status === 'done' && !isReviewerSubtask(s) && !s.meta?.reviewOf) &&
      !rows.some(s => s.meta?.verbatim || s.meta?.auditTask || isReviewerSubtask(s));
  }

  function repairInstructions(task, repairId, validationPass) {
    return [
      `Fresh validation of fixes for ${repairId}, pass ${validationPass}. Check the original failures against the current work.`,
      ...task.subtasks.filter(st => st.meta?.reviewOf === repairId).map(st =>
        `${st.id}: ${st.meta.reviewFinding?.issue || st.text}`),
      'Reproduce each issue and inspect the result. For read-only review, check the underlying evidence.',
      'Cite what you checked and observed for each finding in the summary. A worker report alone is insufficient.',
      'Approve only if all findings are resolved. Reject remaining gaps with actionable findings.',
      'Return JSON with status, findings and summary. For approval include verification, for example:',
      '{"status":"approved","verification":{"check":"what you ran or inspected","observed":"actual results for each finding"},"findings":[],"summary":"..."}',
    ];
  }

  function validationAttempt(projectId, task, repairId) {
    const epochMs = task.metadata?.validationBudgetEpoch ? Date.parse(task.metadata.validationBudgetEpoch) : NaN;
    const pass = 1 + task.subtasks.filter(st => {
      if (st.meta?.postFixReviewOf !== repairId) return false;
      if (!Number.isFinite(epochMs)) return true;
      const createdMs = Date.parse(st.createdAt || st.startedAt || st.completedAt || '');
      return Number.isFinite(createdMs) ? createdMs >= epochMs : false;
    }).length;
    const limit = task.maxReviewIterations ?? task.reviewAndRevise?.maxIterations ??
      task.maxReviewCycles ?? config.tasks.reviewAndRevise?.maxIterations ?? 3;
    if (pass <= limit) return pass;
    taskManager._saveWithRetry(projectId, (d) => {
      const taskObj = d.tasks.find(x => x.id === task.id);
      if (taskObj) {
        taskObj.requeueExhausted = true;
        taskObj.metadata = {
          ...(taskObj.metadata || {}),
          reviewBudgetExhausted: true,
          retryDisposition: 'operator_only',
        };
      }
      return d;
    });
    taskManager.updateTaskStatus(projectId, task.id, 'failed', 'system',
      `No verified approval for ${repairId} after ${limit} validation attempts`);
    return null;
  }

  /** Review a completed task. Daemons → sleeping, one-shots → done/failed with optional audit. */
  async function reviewTask(task) {
    const { project: projectId, channel: channelId, id: taskId } = task;

    if (auditTasksInFlight.has(taskId)) {
      log.info('Task review already in flight, skipping duplicate', { taskId, projectId });
      return;
    }
    auditTasksInFlight.add(taskId);

    try { // finally block ensures auditTasksInFlight.delete runs even on error
    const hasFailures = taskManager.hasFailedSubtasks(projectId, taskId);
    const taskDetail = taskManager.formatTaskDetail(projectId, taskId);

    if (task.type === 'daemon') {
      // Daemon task — cycle complete, transition to sleeping
      if (hasFailures) {
        addMessage(projectId, channelId, 'System',
          `Daemon cycle completed with failures:\n${taskDetail}\n\nWill retry next cycle.`, 'system');
      }

      // Check spend caps before allowing next cycle
      const daemonData = task.daemon || {};
      if (daemonData.paused) {
        taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system',
          `Daemon paused: ${daemonData.pauseReason || 'unknown'}`);
        addMessage(projectId, channelId, 'System',
          `Daemon paused — skipping sleep cycle.\n${taskDetail}`, 'system');
        // OTel: End task span on daemon paused
        const daemonTaskSpan = taskSpans.get(taskId);
        if (daemonTaskSpan) {
          addSpanEvent(daemonTaskSpan, 'task_status_change', { from: 'reviewing', to: 'failed' });
          endTaskSpan(taskId, daemonTaskSpan, { success: false, error: new Error(`Daemon paused: ${daemonData.pauseReason || 'unknown'}`) });
        }
        auditTasksInFlight.delete(taskId);
        return;
      }

      // Reset subtasks and enter sleep
      taskManager.resetDaemonCycle(projectId, taskId);
      taskManager.updateTaskStatus(projectId, taskId, 'sleeping', 'system',
        `Cycle ${(daemonData.cycleCount || 0) + 1} complete`);

      const sleepMin = Math.round((daemonData.sleepIntervalMs || 3600000) / 60000);
      const cycleNum = (daemonData.cycleCount || 0) + 1;
      addMessage(projectId, channelId, 'System',
        `Daemon cycle ${cycleNum} complete. Sleeping for ${sleepMin}m before next cycle.\n${taskDetail}`, 'system');
      broadcastToChannel(projectId, channelId, { type: 'daemon_sleeping', taskId, cycle: cycleNum, sleepMinutes: sleepMin });
      // OTel: Add task status change event for daemon sleeping
      const sleepingTaskSpan = taskSpans.get(taskId);
      if (sleepingTaskSpan) {
        addSpanEvent(sleepingTaskSpan, 'task_status_change', { from: 'reviewing', to: 'sleeping' });
      }

    } else {
      // One-shot task — standard completion with deterministic verify + periodic audit
      const workingDir = stateManager.getProject(projectId)?.projectDir || PROJECT_DIR;
      let needsAudit = taskManager.shouldAudit(
        projectId, config.tasks.audit.interval, hasFailures, config.tasks.audit.onFailure
      );
      // Verbatim one-shot (A/B parity): an outside `claude -p` run has no
      // reviewer, so the inside run gets none either — no audit, no
      // cross-provider second review. Judging happens externally.
      const isVerbatimTask = (task.subtasks || []).some(s => s.meta?.verbatim === true);
      if (!isVerbatimTask && (task.reviewAndRevise?.enabled || requiresFirstAudit(task))) needsAudit = true;
      const repairId = evaluateReviewVerdictGate(task).postFixReviewOf;
      if (repairId) needsAudit = true;
      if (isVerbatimTask) needsAudit = false;

      // Check for destructive changes — force audit if detected
      let destructiveWarning = null;
      const destructiveFiles = await checkDestructiveChanges(workingDir);
      if (destructiveFiles.length > 0) {
        destructiveWarning = destructiveFiles;
        if (!needsAudit && !isVerbatimTask) {
          needsAudit = true;
          log.warn('Destructive changes detected — forcing audit', {
            taskId, files: destructiveFiles.map(d => `${d.file}: +${d.insertions}/-${d.deletions}`),
          });
        }
        addMessage(projectId, channelId, 'System',
          `⚠ Destructive changes detected: ${destructiveFiles.map(d => `${d.file} (+${d.insertions}/-${d.deletions})`).join(', ')}. Forcing audit review.`, 'system');
      }

      // Auto-commit project changes BEFORE the reviewer runs.
      // Reviewers must see a committed working tree — otherwise they flag uncommitted files
      // as "missing from git" and generate spurious FAIL cycles (one reviewer PASS vs another FAIL).
      let preCommitTouched = [];
      if (config.git.autoCommit) {
        const freshForCommit = taskManager.getTask(projectId, taskId);
        preCommitTouched = await detectAndCommitProjectChanges(workingDir, projectId, freshForCommit || task, config.git);
        if (preCommitTouched.length > 0) {
          taskManager.setTouchedFiles(projectId, taskId, preCommitTouched);
          addMessage(projectId, channelId, 'System',
            `[git] Committed ${preCommitTouched.length} file(s) before review: ${preCommitTouched.join(', ')}`, 'system');
          // Keep tracked PR open/commits/approval-SHA invariant in sync with pre-review auto-commits
          if (prStore) {
            try {
              const curBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workingDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
              const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workingDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
              const prRepoCfg = stateManager?.getProjectRepoConfig?.(projectId);
              const activeCamp = (task.campaignId && campaignManager)
                ? campaignManager.getCampaign(projectId, task.campaignId) : null;
              const implAgentId = ((freshForCommit || task)?.subtasks || [])
                .filter(s => !s.meta?.auditTask && s.assignee)
                .at(-1)?.assignee || task.owner || 'system';
              const implAgentRole = agents?.[implAgentId]?.role || null;
              if (headSha) {
                recordTaskCandidateCommit(projectId, taskId, headSha);
              }
              if (curBranch && headSha) {
                syncBranchPrAfterCommit({
                  prStore,
                  prRepoCfg,
                  projectId,
                  taskId,
                  campaignId: task.campaignId || null,
                  campaignTitle: activeCamp?.title || null,
                  taskTitle: task.title || null,
                  agentId: implAgentId,
                  agentRole: implAgentRole,
                  sourceBranch: curBranch,
                  workingDir,
                  commitSha: headSha,
                  filesChanged: preCommitTouched.length,
                  addMessage,
                  channelId,
                  threadId: task.threadId,
                });
              }
            } catch (autoPrErr) {
              log.warn('Failed to sync PR after pre-review auto-commit (non-fatal)', {
                projectId, taskId, error: autoPrErr.message,
              });
            }
          }
        }
      }

      // Capture git diff for audit prompt (if audit will run).
      // When we just committed, show HEAD~1..HEAD so the reviewer sees the committed diff.
      let diffStat = '';
      let diffContent = '';
      let functionalFailures = [];
      if (needsAudit) {
        const freshForDiff = taskManager.getTask(projectId, taskId) || task;
        const integratedShas = Array.isArray(freshForDiff?.meta?.integratedCommitShas)
          ? freshForDiff.meta.integratedCommitShas.filter(s => typeof s === 'string' && /^[0-9a-f]{40}$/i.test(s))
          : [];
        if (integratedShas.length > 0 && workingDir && isGitRepo(workingDir)) {
          try {
            const newestFirstShas = [...integratedShas].reverse();
            diffStat = execFileSync('git', ['show', '-m', '--first-parent', '--stat', '--format=oneline', ...newestFirstShas], {
              cwd: workingDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
            }).trim();
            const rawTaskDiff = execFileSync('git', ['show', '-m', '--first-parent', '--format=medium', '--patch', ...newestFirstShas], {
              cwd: workingDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 2 * 1024 * 1024,
            });
            diffContent = rawTaskDiff.length > 3000 ? rawTaskDiff.slice(0, 3000) + '\n... (truncated)' : rawTaskDiff;
          } catch {
            diffStat = preCommitTouched.length > 0 ? await captureLastCommitDiffStat(workingDir) : await captureGitDiffStat(workingDir);
            diffContent = preCommitTouched.length > 0 ? await captureLastCommitDiff(workingDir, 3000) : await captureGitDiff(workingDir, 3000);
          }
        } else if (preCommitTouched.length > 0) {
          diffStat = await captureLastCommitDiffStat(workingDir);
          diffContent = await captureLastCommitDiff(workingDir, 3000);
        } else {
          diffStat = await captureGitDiffStat(workingDir);
          diffContent = await captureGitDiff(workingDir, 3000);
        }
        // Deterministic pre-checks before the LLM reviewer (#78 restore of
        // 14c196c9's design — the call site was lost in a refactor while the
        // function survived): node --check on changed JS, linked-resource
        // fetches for changed HTML, /api/health after server-file changes.
        // Non-fatal by design; failures are pre-seeded into the review
        // subtask so the reviewer starts from verified facts instead of
        // rediscovering (or missing) mechanical breakage.
        try {
          functionalFailures = await runFunctionalChecks(diffStat, workingDir, config.server.port);
          if (functionalFailures.length > 0) {
            log.warn('Functional pre-checks failed', { taskId, count: functionalFailures.length });
            addMessage(projectId, channelId, 'System',
              `Functional pre-checks found ${functionalFailures.length} issue(s) before review:\n` +
              functionalFailures.map(f => `- [${f.severity}] ${f.file}: ${f.issue}`).join('\n'), 'system');
          }
        } catch (e) {
          log.warn('Functional check error (non-fatal)', { taskId, error: e.message });
        }

      }

      // Deterministic verification gate (runs outside needsAudit whenever operator
      // configured project.verifyCmd, and uses its own verifyFixCycles counter so it
      // never borrows LLM reviewFixCycles or lets an LLM reviewer approve a red build).
      const projForVerify = stateManager.getProject(projectId);
      const verifyCmd = (typeof projForVerify?.verifyCmd === 'string' && projForVerify.verifyCmd.trim())
        ? projForVerify.verifyCmd.trim()
        : null;
      if (!isVerbatimTask && verifyCmd) {
        try {
          const preVal = await runValidationPipeline(workingDir, {
            includeLastCommit: preCommitTouched.length > 0,
            verifyCmd,
            runTests: false,
            runLint: false,
          });
          if (!preVal.overallPass) {
            const maxVerifyCycles = config.tasks.review?.maxFixCycles ?? 2;
            let nextCycle = 1;
            taskManager._saveWithRetry(projectId, (d) => {
              const t = d.tasks.find(x => x.id === taskId);
              if (t) {
                nextCycle = (t.verifyFixCycles || 0) + 1;
                t.verifyFixCycles = nextCycle;
                t.validationReport = preVal;
                t.updatedAt = new Date().toISOString();
              }
              return d;
            });
            const failureDetails = [];
            if (!preVal.syntax?.pass) {
              failureDetails.push('Syntax errors: ' + (preVal.syntax.errors || []).map(e => `${e.file}: ${e.error}`).join('; '));
            }
            if (!preVal.security?.pass) {
              failureDetails.push('Security issues: ' + (preVal.security.issues || []).join('; '));
            }
            if (!preVal.scope?.pass) {
              failureDetails.push('Out-of-scope files: ' + (preVal.scope.outOfScopeFiles || []).join(', '));
            }
            if (preVal.verify && preVal.verify.pass === false) {
              failureDetails.push(`Verify command (${preVal.verify.command}) failed:\n${preVal.verify.output}`);
            }
            if (nextCycle <= maxVerifyCycles) {
              const fixText = [
                `Deterministic verification FAILED for task "${task.title}" (verify cycle ${nextCycle}/${maxVerifyCycles}).`,
                'Fix every failure below and re-run verification before finishing:',
                '',
                ...failureDetails,
              ].join('\n');
              taskManager.addSubtasks(projectId, taskId, [{ text: fixText, role: 'implementer', complexity: 'medium' }], 'system');
              taskManager.updateTaskStatus(projectId, taskId, 'executing', 'system', `Deterministic verification failed (cycle ${nextCycle}/${maxVerifyCycles})`);
              addMessage(projectId, channelId, 'System',
                `Deterministic verification failed (skipping LLM reviewer to save quota). Queued fix subtask (cycle ${nextCycle}/${maxVerifyCycles}).`,
                'system');
            } else {
              // Exhausted deterministic verify retries — FAIL task cleanly instead of wasting LLM review on a red build
              taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system',
                `Deterministic verification still failing after ${maxVerifyCycles} fix cycle(s)`);
              addMessage(projectId, channelId, 'System',
                `Task failed deterministic verification after ${maxVerifyCycles} fix cycle(s) (skipped LLM review):\n${failureDetails.join('\n').slice(0, 1200)}`,
                'system');
            }
            auditTasksInFlight.delete(taskId);
            return;
          }
        } catch (vErr) {
          log.warn('Pre-review verification check error (non-fatal)', { taskId, error: vErr.message });
        }
      }
      // Record task completion for audit-interval accounting ONLY after deterministic pre-review gate passes
      taskManager.recordTaskCompletion(projectId);

       // Promote helper — sets final status + notifies channel
        const promote = async (failed, reason, suffix = '', extras = null) => {
         if (failed) {
           taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system', reason);
           addMessage(projectId, channelId, 'System',
             `Task completed with failures${suffix}:\n${taskDetail}\n\nUse \`/task retry ${taskId}\` to try again.`, 'system');
         } else {
           // Phase 3: Cross-provider second review for campaign tasks
           const freshTask = taskManager.getTask(projectId, taskId);
           if (!isVerbatimTask && freshTask?.campaignId && !hasHadCrossProviderReview(freshTask)) {
             const firstReviewerId = getFirstReviewProvider(freshTask);
             if (firstReviewerId && agents[firstReviewerId]) {
               const contributorIds = Array.from(taskSiblingAuthors(freshTask, null, agents));
               const crossProviderRoster = effectiveProjectRoster(stateManager, projectId);
               const crossProviderCandidateIds = crossProviderRoster
                 ? resolveRosterAgentIds(crossProviderRoster, agents, 'reviewer')
                 : Object.keys(agents);
               const secondReviewer = selectCrossProviderReviewer(
                 agents, crossProviderCandidateIds, firstReviewerId, contributorIds,
                 {
                   isAgentCoolingDown,
                   circuitBreaker,
                   busyAgents,
                   projectRoster: crossProviderRoster,
                   isPaceAllowed,
                   isProjectAdmittedForAutonomousWork: stateManager?.isProjectAdmittedForAutonomousWork?.bind(stateManager) || null,
                   projectId,
                   quotaKeyForAgent,
                 }
               );
               if (secondReviewer) {
                 const [secondReviewerId, secondReviewerAgent] = secondReviewer;
                 const reviewSub = createCrossProviderReviewSubtask(
                   secondReviewerId, freshTask.title, diffStat, diffContent
                 );
                 taskManager.addSubtasks(projectId, taskId, [reviewSub], 'system');
                 wakeIdleAgents({ agentIds: [secondReviewerId], roles: ['reviewer'], projectId });
                 log.info('Cross-provider second review scheduled', {
                   taskId, firstReviewer: firstReviewerId,
                   firstProvider: agents[firstReviewerId]?.provider,
                   secondReviewer: secondReviewerId,
                   secondProvider: secondReviewerAgent.provider,
                 });
                 addMessage(projectId, channelId, 'System',
                   `Cross-provider validation scheduled: @${secondReviewerId} (${secondReviewerAgent.provider}) reviewing.`, 'system');
                 return;
               }
             }
             log.warn('Cross-provider review skipped — no eligible second reviewer', { taskId });
           }

           // Phase 4: Automated validation pipeline for campaign tasks
           if (freshTask?.campaignId) {
             try {
               const campaign = campaignManager?.getCampaign(projectId, freshTask.campaignId);
               const prRepoCfg = stateManager?.getProjectRepoConfig?.(projectId);
               const validation = await runValidationPipeline(
                 workingDir,
                 buildPhase4ValidationOptions({ campaign, prRepoCfg, verifyCmd }),
               );
               taskManager._saveWithRetry(projectId, (d) => {
                 const taskObj = d.tasks.find(x => x.id === taskId);
                 if (taskObj) {
                   taskObj.validationReport = validation;
                   taskObj.updatedAt = new Date().toISOString();
                 }
                 return d;
               });
                if (!validation.overallPass) {
                  log.warn('Validation pipeline found issues', { taskId, validation });

                  // Security failures block approval — force a fix cycle
                  if (!validation.security?.pass) {
                    const issues = validation.security.issues || [];
                    addMessage(projectId, channelId, 'System',
                      `BLOCKED: Security issues found — approval gate denied.\n` +
                      `Issues: ${issues.join(', ')}\n` +
                      `Task will be sent back for fixing.`, 'system');
                    log.error('Security issues block approval — sending back for audit fix', {
                      taskId, issues,
                    });
                    // Transition back to executing so agents can fix the issues
                    taskManager.updateTaskStatus(projectId, taskId, 'executing', 'system',
                      `Security issues found: ${issues.join('; ')}`);
                    const fixSubtask = {
                      text: [
                        `URGENT: Security issues found in previous changes.`,
                        `Fix these before the task can be approved:`,
                        ...issues.map(i => `  - ${i}`),
                        '',
                        'Remove secrets, API keys, and credentials from the code.',
                        'Use environment variables or a secrets manager instead.',
                      ].join('\n'),
                      role: 'developer',
                      complexity: 'high',
                      meta: { securityFix: true },
                    };
                    taskManager.addSubtasks(projectId, taskId, [fixSubtask], 'system');
                    return;
                  }

                  // Syntax failures also block
                  if (!validation.syntax?.pass) {
                    addMessage(projectId, channelId, 'System',
                      `BLOCKED: Syntax errors found — cannot proceed to approval.\n` +
                      `Errors: ${(validation.syntax.errors || []).map(e => e.file + ': ' + (e.error || '')).join('; ')}`,
                      'system');
                    taskManager.updateTaskStatus(projectId, taskId, 'failed', 'system',
                      'Syntax errors in changeset');
                    promote(true, 'syntax-errors');
                    return;
                  }
                }

               // Phase 5: Trust score + approval gate
               const trustScore = calculateTrustScore(freshTask, validation);
               const approvalText = formatApprovalRequest(campaign, freshTask, trustScore, validation);
               taskManager._saveWithRetry(projectId, (d) => {
                 const taskObj = d.tasks.find(x => x.id === taskId);
                 if (taskObj) {
                   taskObj.trustScore = trustScore;
                   taskObj.updatedAt = new Date().toISOString();
                 }
                 return d;
               });

               addMessage(projectId, channelId, 'System', approvalText, 'system');
               log.info('Task awaiting approval', {
                 taskId, score: trustScore.score, tier: trustScore.tier,
                 campaignId: freshTask.campaignId,
               });
             } catch (err) {
               log.warn('Validation pipeline failed (non-blocking)', { taskId, error: err.message });
             }
           }

           if (extras) {
             taskManager._saveWithRetry(projectId, (d) => {
               const taskObj = d.tasks.find(x => x.id === taskId);
               if (taskObj) Object.assign(taskObj, extras);
               return d;
             });
           }

           if (holdForOperatorPromotion(projectId, taskId, channelId)) {
             const heldTaskSpan = taskSpans.get(taskId);
             if (heldTaskSpan) {
               addSpanEvent(heldTaskSpan, 'task_status_change', { from: 'reviewing', to: 'awaiting_operator' });
               endTaskSpan(taskId, heldTaskSpan, { success: true });
             }
             triggerPlanningPass(projectId);
             return;
           }
           taskManager.updateTaskStatus(projectId, taskId, 'done', 'system', reason);
           addMessage(projectId, channelId, 'System',
             `Task completed successfully${suffix}!\n${taskDetail}`, 'system');
           triggerPlanningPass(projectId);
         }
         // Clear reworkInProgress flag on task completion
         taskManager._saveWithRetry(projectId, (d) => {
           const taskObj = d.tasks.find(x => x.id === taskId);
           if (taskObj) {
             taskObj.reworkInProgress = false;
             taskObj.updatedAt = new Date().toISOString();
           }
           return d;
         });
         // OTel: End task span on done/failed
         const promoteTaskSpan = taskSpans.get(taskId);
         if (promoteTaskSpan) {
           if (failed) {
             addSpanEvent(promoteTaskSpan, 'task_status_change', { from: 'reviewing', to: 'failed' });
             endTaskSpan(taskId, promoteTaskSpan, { success: false, error: new Error(reason) });
           } else {
             addSpanEvent(promoteTaskSpan, 'task_status_change', { from: 'reviewing', to: 'done' });
             endTaskSpan(taskId, promoteTaskSpan, { success: true });
           }
         }
       };

      // A counted miss with no replacement owes one re-review, whatever the
      // audit interval says. The generic audit text below would be dropped as
      // a duplicate of the row that missed, and the no-audit path would fail
      // the task. Verbatim tasks never get a reviewer.
      if (!isVerbatimTask && recoverCountedMissingVerdict(projectId, taskId, { channelId })) return;
      // Use the normal roster, priority and fallback policy for every pass.
      // Issuing a second review is mandatory after a repair even with sampling.
      if (repairId) {
        const live = taskManager.getTask(projectId, taskId);
        if (!live || live.status !== 'reviewing' ||
            live.subtasks.some(st => !CLOSED_AUDIT_STATUSES.has(st.status)) ||
            evaluateReviewVerdictGate(live).postFixReviewOf !== repairId) return;

      }

      if (needsAudit) {
        const contributorIds = taskSiblingAuthors(task, null, agents);

        // Derive taskCategory from task metadata, falling back to 'code-review' for standard audit tasks
        const taskCategory = task.taskCategory || task.category || 'code-review';

        // Check if review-and-revise workflow should be enabled for this task
        const reviewAndReviseConfig = config.tasks.reviewAndRevise || { enabled: false, maxIterations: 3, triggerTaskTypes: [] };
        const shouldEnableReviewAndRevise = reviewAndReviseConfig.enabled &&
          reviewAndReviseConfig.triggerTaskTypes.includes(taskCategory);

        // Store reviewAndRevise config on task for use during review cycles
        if (shouldEnableReviewAndRevise) {
          taskManager._saveWithRetry(projectId, (d) => {
            const taskObj = d.tasks.find(x => x.id === taskId);
            if (taskObj) {
              const maxIter = reviewAndReviseConfig.maxIterations || 3;
              const spentIter = Math.max(
                taskObj.reviewIterationCount ?? 0,
                taskObj.reviewIterations ?? 0,
                taskObj.reviewAndRevise?.currentIteration ?? 0
              );
              taskObj.reviewAndRevise = {
                enabled: true,
                maxIterations: maxIter,
                currentIteration: spentIter,
              };
              taskObj.maxReviewIterations = maxIter;
              taskObj.reviewIterationCount = spentIter;
              taskObj.reviewIterations = spentIter;
              taskObj.updatedAt = new Date().toISOString();
            }
            return d;
          });
          log.info('Review-and-revise workflow enabled for task', {
            taskId,
            taskCategory,
            maxIterations: reviewAndReviseConfig.maxIterations
          });
        }

        // Per-project agent roster: reviews stay on-roster too — an
        // all-opus-5 showdown project must not get judged by an off-roster
        // model.
        const projRosterSpec = effectiveProjectRoster(stateManager, projectId);
        const allowDevReviewFallback = stateManager.getProjectReviewDeveloperFallback?.(projectId) === true;
        // Review assignment must not land on an agent that cannot act on it:
        // paused (operator/quota), cooling down, busy, or breaker-open agents
        // are filtered with the SAME eligibility rule the seek path uses.
        // (Live 2026-08-15: a review was assigned to a quota-paused agent and
        // sat idle until another agent's work-seek rescued it 4 min later.)
        const rosterReviewerIds = projRosterSpec
          ? resolveRosterAgentIds(projRosterSpec, agents, 'reviewer')
          : Object.keys(agents);
        // An unavailable peer is still a peer. Only a genuinely solo reviewer
        // may validate their own work, and never on protected project releases.
        const tier = task.metadata?.escalation?.tierFloor;
        const soloId = soloRepairReviewer(projectId, rosterReviewerIds, contributorIds);
        const eligibleForRepair = id => (!contributorIds.has(id) || soloId === id) &&
          (tier !== 'L3' || tierForAgent(agents[id], escalationPolicyForProject(projectId)) === 'L3');
        const reviewerCandidates = rosterReviewerIds.filter(id =>
          (!repairId || eligibleForRepair(id)) &&
          isAgentEligibleNow(agents, id, { isAgentCoolingDown, circuitBreaker, busyAgents }) &&
          stateManager.isProjectAdmittedForAutonomousWork?.(projectId, Date.now(), quotaKeyForAgent(agents[id])) !== false &&
          isPaceAllowed(agents[id]?.provider, agents[id]?.model, { agent: agents[id] }).allowed &&
          (!poolArbiter || typeof poolArbiter.canReserve !== 'function' || poolArbiter.canReserve(resolveAgentPoolKey(agents[id]), 1))
        );
        const routedReviewer = routeSubtask(
          `Review task: ${task.title}`, // subtaskText
          reviewerCandidates,            // availableAgentIds (project roster or all)
          agents,                        // agentMap
          {
            suggestedRole: 'reviewer',
            // Operator ruling 2026-08-15: developers review only if this project opted in.
            allowDeveloperReviewFallback: allowDevReviewFallback,
            contributorAgentIds: Array.from(contributorIds), // Pass contributor IDs
            taskCategory: taskCategory,                      // Pass task category
          },                             // subtaskMeta
          hasPermission,                 // permissionFilter
          config.tasks,                  // taskConfig
          scoreboard,                    // scoreboard
          Array.from(contributorIds),    // contributorAgentIds (to match the updated signature)
          taskCategory,                  // taskCategory (to match the updated signature)
          isAgentCoolingDown,
          circuitBreaker,
          busyAgents,
          stateManager.getEffectiveAgentPriority?.(projectId) ?? null // #105 operator priority
        );

        const reviewerId = routedReviewer || (soloId && reviewerCandidates.includes(soloId) ? soloId : null);
        const buildAuditSubtask = ({ assignee = null, metaExtras = {} } = {}) => {
          const deliberationSessionId = null;
          let reviewAndReviseContext = null;
          if (shouldEnableReviewAndRevise) {
            const latestTask = taskManager.getTask(projectId, taskId) || task;
            const completedWork = (latestTask.subtasks || [])
              .filter(st => st.status === 'done' && !st.meta?.auditTask);
            const primaryAgentOutput = completedWork.length > 0
              ? completedWork.map((st, idx) => `Subtask ${idx + 1}: ${st.text}\nResult: ${st.result || '(no result)'}`).join('\n\n')
              : (diffContent || '(no output captured)');
            const maxFeedback = reviewAndReviseConfig.maxFeedbackItems || 10;
            reviewAndReviseContext = {
              primaryAgentOutput,
              deliberationHistory: [],
              deliberationHistoryTruncated: false,
              reviewFeedback: (latestTask.reviewFeedbackHistory || []).slice(-maxFeedback),
              reviewIteration: Math.max(latestTask.reviewIterationCount ?? 0, latestTask.reviewIterations ?? 0, latestTask.reviewAndRevise?.currentIteration ?? 0),
              maxIterations: latestTask.maxReviewIterations || reviewAndReviseConfig.maxIterations || 3,
            };
          }

          const preDetectedSection = functionalFailures.length > 0 ? [
            '',
            'PRE-DETECTED FAILURES (deterministic checks — already verified, do not re-litigate):',
            ...functionalFailures.map(f => `  [${f.severity}] ${f.file}: ${f.issue}`),
            'These are confirmed mechanical failures. Include them in your findings and check whether the same root cause breaks anything else.',
          ] : [];
          return {
            deliberationSessionId,
            subtask: {
              text: [
                (reviewAndReviseContext && reviewAndReviseContext.reviewIteration > 0 ? `Review changes for task: ${task.title} (re-review iteration ${reviewAndReviseContext.reviewIteration}/${reviewAndReviseContext.maxIterations})` : `Review changes for task: ${task.title}`),
                ...preDetectedSection,
                '',
                'REVIEW PROCESS (Single-Pass Two-Axis Review):',
                '[Axis 1: Spec, Done Criteria & Verification]',
                '1. Read the git diff and verify every claim with tools — run tests/scripts, grep functions, check file paths.',
                '2. Do NOT trust task descriptions or agent claims at face value — verify against the done criteria on disk.',
                '[Axis 2: Repo Standards, Smells & Conventions]',
                '3. Check AGENTS.md / GLOSSARY.md (if present) for project invariants, naming conventions, and forbidden patterns.',
                '4. Flag secret leaks, dead code, silent swallowing, missing edge-case/error handling, or oversized unverified diffs.',
                '5. Report findings with exact file paths and line numbers you verified.',
                '',
                'FINDING FORMAT (one per issue):',
                '  severity: critical | major | minor | nit',
                '  file: <exact path you verified exists>',
                '  line: <line number if applicable>',
                '  issue: <what is wrong>',
                '  suggestion: <how to fix>',
                '',
                'If everything passes verification, say so explicitly with what you checked.',
                ...((repairId || (task.reviewCycle || 0) > 0 || (task.reviewFeedbackHistory || []).some(h => h?.status === 'rejected')) ? [
                  '',
                  'REQUIRED APPROVAL VERIFICATION SCHEMA (prior rejection exists on this task):',
                  '{"status":"approved","verification":{"check":"exact command or inspection run","observed":"actual verified output"},"findings":[],"summary":"..."}',
                ] : []),
              ].join('\n'),
              role: 'reviewer',
              complexity: 'high',
              assignee,
              meta: {
                auditTask: true,
                parentTaskId: taskId,
                reviewAndRevise: shouldEnableReviewAndRevise,
                deliberationSessionId,
                reviewAndReviseContext,
                ...(repairId ? {
                  postFixReviewOf: repairId,
                  excludeContributors: [...contributorIds].filter(id => id !== soloId),
                  ...(tier === 'L3' ? { requiredTier: tier } : {}),
                  ...(soloId ? { soloReviewerId: soloId } : {}),
                } : {}),
                ...metaExtras,
              },
            },
          };
        };

        const reviewerEntry = reviewerId ? [reviewerId, agents[reviewerId]] : null;
        // Note: crossModelReviewers etc. are internal to routeSubtask — not available here.
        // These fallback detection flags are informational only (for log messages).
        // Safe defaults: assume no fallback was needed if reviewer was found.
        const usedAnyNonContributorFallback = false;
        const usedSameModelFallback = false;
        const usedSameAgentReviewerFallback = false;
        if (reviewerEntry) {
          const [reviewerId] = reviewerEntry;
          if (usedSameModelFallback) {
            log.info('Same-model review fallback', { taskId, reviewerId });
            addMessage(projectId, channelId, 'System',
              `Cross-model reviewer unavailable — @${reviewerId} reviewing (same model). Preferred but not required.`,
              'system');
          }
          if (usedAnyNonContributorFallback) {
            log.info('Non-reviewer review fallback', { taskId, reviewerId, contributors: [...contributorIds] });
            addMessage(projectId, channelId, 'System',
              `Dedicated reviewers unavailable — @${reviewerId} reviewing (non-reviewer role). Independent perspective preserved.`,
              'system');
          }
          if (usedSameAgentReviewerFallback) {
            log.warn('Same-agent review fallback', { taskId, reviewerId, contributors: [...contributorIds] });
            addMessage(projectId, channelId, 'System',
              `Independent reviewer unavailable — @${reviewerId} reviewing their own work as last resort. Manual spot-check recommended.`,
              'system');
          }

          const { deliberationSessionId, subtask: reviewSubtask } = buildAuditSubtask({ assignee: reviewerId });
          const inserted = enqueueAuditSubtask(projectId, taskId, reviewSubtask, { reason: 'assigned audit row' });
          if (!inserted) return; // duplicate audit text; stay in reviewing, no false success
          wakeIdleAgents({ agentIds: [reviewerId], roles: ['reviewer'], projectId });
          log.info('Review subtask created and assigned', { taskId, reviewerId, deliberationSessionId, subtaskId: inserted.id });
          addMessage(projectId, channelId, 'System', `Review subtask created and assigned to @${reviewerId}.`, 'system');
          return; // The subtask will be picked up by the assigned reviewer via seekAndExecute
        } else {
          // Transient unavailability (busy, cooling down, CB open, pace-blocked,
          // quota-held, or pool-capped) must NOT silently drop the audit and let
          // heartbeatTick auto-promote unreviewed work to done. Enqueue an
          // unassigned role:'reviewer' audit subtask whenever at least one
          // structurally eligible reviewer exists on the active roster.
          const structurallyEligibleReviewers = rosterReviewerIds.filter(id => {
            const a = agents[id];
            if (!a || a.role === 'governor') return false;
            if (a._status && a._status !== 'active') return false;
            if (isAgentPaused(id)) return false;
            if ((a._denyActions || []).includes('code:review')) return false;
            if (typeof hasPermission === 'function' && !hasPermission(id, 'task:execute')) return false;
            return a.role === 'reviewer'
              || a.role === 'architect'
              || (a._permissions || []).includes('code:review')
              || (allowDevReviewFallback && a.role === 'developer')
              || canAgentHandleRoleForProject(agents, stateManager, id, 'reviewer', projectId);
          });
          const hasStructurallyEligibleReviewer = structurallyEligibleReviewers.length > 0;
          if (hasStructurallyEligibleReviewer && (!repairId || structurallyEligibleReviewers.some(eligibleForRepair))) {
            const excludedIds = Array.from(contributorIds);
            const { subtask: reviewSubtask } = buildAuditSubtask({
              assignee: null,
              metaExtras: { excludeContributors: excludedIds },
            });
            const inserted = enqueueAuditSubtask(projectId, taskId, reviewSubtask, { reason: 'unassigned audit row' });
            if (!inserted) return;
            wakeIdleAgents({ roles: ['reviewer'], projectId });
            log.info('Review subtask queued unassigned — structurally eligible reviewers are temporarily unavailable', {
              taskId,
              rosterReviewerCount: rosterReviewerIds.length,
              excludeContributors: excludedIds,
              subtaskId: inserted.id,
            });
            addMessage(projectId, channelId, 'System',
              'Review subtask queued (unassigned) — eligible reviewers are temporarily busy/unavailable. Audit will run once a reviewer frees up.',
              'system');
            return;
          }
          // No structurally eligible reviewer exists on the roster.
          if (repairId || requiresFirstAudit(task)) {
            // Leave the outstanding review eligible for the next heartbeat.
            // No retry is consumed until a reviewer actually receives the work.
            log.info('No eligible reviewer currently available, retaining review', { projectId, taskId });
            return;
          }
          log.warn('No eligible reviewer found for task. Audit skipped.', { taskId });
          addMessage(projectId, channelId, 'System', 'No eligible reviewer found for task. Audit skipped.', 'system');
          return;
        }
        // (Removed: an unreachable log.debug referencing freshTask.status and
        // campaign.id. It sat after an if/else in which BOTH branches return,
        // and neither identifier is in scope here -- so it was dead code that
        // would have thrown had it ever been reached.)
      } else {
        // No audit needed — promote based on subtask outcomes, unified with
        // evaluateRecoveryPromotion so auto-terminalized/superseded historical
        // failures and resolved partial failures behave consistently.
        const promotionTask = taskManager.getTask(projectId, taskId) || task;
        const subtasks = promotionTask.subtasks || [];
        const doneCount = subtasks.filter(st => st && st.status === 'done').length;
        // Guard: if ALL subtasks returned empty results, this is an infra failure, not success.
        const allSubtasksEmpty = subtasks.length > 0 &&
          subtasks.every(st => !st.result || (typeof st.result === 'string' && st.result.trim().length === 0) ||
            (typeof st.result === 'object' && (!st.result.text || st.result.text.trim().length === 0)));
        if (allSubtasksEmpty) {
          log.warn('All subtasks returned empty results — marking task as failed (infra failure)', { taskId });
          promote(true, 'all-subtasks-empty');
        } else if (hasPendingAuditWork(promotionTask)) {
          log.info('Pending audit work detected on no-audit path — holding reviewing', { taskId });
        } else {
          const verdictGate = evaluateReviewVerdictGate(promotionTask);
          // #79: a criteria-bearing task must not promote to done when zero
          // subtasks succeeded or the run came up 3+ short of its own plan.
          const criteriaGate = evaluateDoneCriteriaGate(promotionTask);
          if (verdictGate.block) {
            log.warn('Review-verdict gate blocked promotion', { taskId, reason: verdictGate.reason });
            addMessage(projectId, channelId, 'System',
              `Review-verdict gate: ${verdictGate.reason}. Task marked failed instead of done.`, 'system');
            promote(true, verdictGate.reason);
          } else if (criteriaGate.block) {
            log.warn('Done-criteria gate blocked promotion', { taskId, reason: criteriaGate.reason });
            addMessage(projectId, channelId, 'System',
              `Done-criteria gate: ${criteriaGate.reason}. Task marked failed instead of done — the stated criteria cannot have been met.`, 'system');
            promote(true, criteriaGate.reason);
          } else if (doneCount > 0) {
            const decision = evaluateRecoveryPromotion(promotionTask);
            // promote() holds work that needs operator authority after its own checks.
            if (decision.newStatus === 'done' || decision.newStatus === 'awaiting_operator') {
              const reason = decision.extras ? 'audit-not-required: partial failure' : 'audit-not-required';
              promote(false, reason, '', decision.extras);
            } else if (decision.newStatus === 'reviewing') {
              log.info('Pending audit work detected on no-audit path — holding reviewing', { taskId });
            } else {
              promote(true, decision.reason);
            }
          } else {
            promote(hasFailures, 'audit-not-required');
          }
        }
      }
    }
    } finally {
      auditTasksInFlight.delete(taskId);
    }
  }

  /**
   * Keep reviewCycle and metadata.escalation across failed → queued → planning.
   * No-op when the task has neither a record nor a review cycle.
   */
  function persistEscalationAcrossHop(projectId, taskId) {
    const thresholds = escalationPolicyForProject(projectId);
    taskManager._saveWithRetry(projectId, (d) => {
      const t = d.tasks.find(x => x.id === taskId);
      if (!t) return d;
      const kept = preservedEscalationAcrossHop(t);
      const count = readRequeueCount(t);
      if (!kept && count === 0) return d;
      if (kept) {
        t.reviewCycle = kept.reviewCycle;
        const meta = t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata)
          ? { ...t.metadata }
          : {};
        meta.escalation = { ...(meta.escalation && typeof meta.escalation === 'object' ? meta.escalation : {}), ...kept };
        t.metadata = meta;
      }
      // Re-assert the brake after the status hop. A queued → planning save
      // must not drop requeueCount, and S4 floors the next planner at L3.
      restoreRequeueBrake(t, thresholds);
      return d;
    });
  }

  const STRICT_VERDICT_REMINDER = [
    'Respond with STRICT JSON ONLY (no prose wrapper) matching:',
    '{"status":"approved"|"rejected"|"commented","findings":[...],"summary":"..."}',
  ];

  /**
   * One retry per task by the reviewer who missed, and only when the roster has
   * no other non-author reviewer (a paused one still counts: wait for it).
   */
  function soloRepairReviewer(projectId, rosterReviewerIds, contributorIds) {
    const repo = stateManager.getProjectRepoConfig?.(projectId);
    const enrolled = rosterReviewerIds.filter(id => agents[id] && agents[id].role !== 'governor' &&
      !agents[id]._denyActions?.includes('code:review') &&
      canAgentHandleRoleForProject(agents, stateManager, id, 'reviewer', projectId));
    return enrolled.length === 1 && contributorIds.has(enrolled[0]) &&
      (typeof hasPermission !== 'function' || hasPermission(enrolled[0], 'task:execute')) &&
      !repo?.selfModifying && !repo?.requireOperatorApprovalAlways ? enrolled[0] : null;
  }

  function canRetrySameReviewer(projectId, live, reviewerPool, retryReviewerId, failedProviders, source, tierFloor) {
    if (!retryReviewerId || retryReviewerId === 'system') return false;
    if ((live.subtasks || []).some(st => st?.meta?.sameReviewerRetry === true)) return false;
    const authorIds = implementationWorkerIds(live);
    const projRosterSpec = effectiveProjectRoster(stateManager, projectId);
    const rosterReviewerIds = projRosterSpec
      ? new Set(resolveRosterAgentIds(projRosterSpec, agents, 'reviewer'))
      : null;
    // Escalation applies equally to contributors and independent reviewers.
    if (!agents[retryReviewerId] || (tierFloor === 'L3' &&
        tierForAgent(agents[retryReviewerId], escalationPolicyForProject(projectId)) !== 'L3')) return false;
    const soloRetry = source?.meta?.postFixReviewOf && source.assignee === retryReviewerId &&
      source.meta.soloReviewerId === retryReviewerId &&
      soloRepairReviewer(projectId, rosterReviewerIds ? [...rosterReviewerIds] : Object.keys(agents),
        authorIds) === retryReviewerId;
    const canReview = (agent) => Boolean(agent?.id)
      && (!authorIds.has(agent.id) || (soloRetry && agent.id === retryReviewerId))
      && agent.role !== 'governor'
      && !(agent._status && agent._status !== 'active')
      && !((agent._denyActions || []).includes('code:review'))
      && (!rosterReviewerIds || rosterReviewerIds.has(agent.id))
      && (canRoleHandleSuggestedRole(agent.role, 'reviewer') || (soloRetry && agent.id === retryReviewerId));
    if (reviewerPool.some(agent => agent?.id !== retryReviewerId && canReview(agent))) return false;
    const retryAgent = reviewerPool.find(agent => agent?.id === retryReviewerId);
    return canReview(retryAgent)
      && !retryAgent.paused
      && !retryAgent.paceCapped
      && !(retryAgent.provider && failedProviders.includes(retryAgent.provider));
  }

  function noEligibleReviewerHardStop(reviewerPool, tier, failedProviders, counters) {
    const p0 = evaluateP0({
      agents: reviewerPool,
      tier,
      failedProviders,
      counters,
      hardStopOnNoEligibleTier: true,
    });
    return p0.hardStop || {
      reason: 'no_eligible_reviewer',
      tier,
      counters: {
        totalSubtasks: counters.totalSubtasks,
        initialPlanSubtaskCount: counters.initialPlanSubtaskCount,
        reviewCycle: counters.reviewCycle,
        missingVerdictCycles: counters.missingVerdictCycles,
        replanCount: counters.replanCount,
      },
      excluded: p0.excluded,
    };
  }

  /**
   * Insert one audit subtask and report whether a new row actually landed.
   * taskManager.addSubtasks silently filters duplicate text (and duplicate
   * review-finding identities), so its return value cannot distinguish an
   * insert from a no-op. Compare row ids before and after instead, leaving the
   * addSubtasks contract untouched. Callers must not wake agents, log success
   * or post a message when nothing was inserted.
   */
  function cancelSubtasksBlockedByFailedDeps(projectId, taskId) {
    const live = taskManager.getTask(projectId, taskId);
    if (!live || ['done', 'failed', 'cancelled'].includes(live.status)) return 0;
    let cancelled = 0;
    for (const st of (live.subtasks || [])) {
      if (!st || st.status !== 'queued') continue;
      if (!hasTerminalFailedDependency(live, st)) continue;
      try {
        taskManager.updateSubtask(projectId, taskId, st.id, {
          status: 'cancelled',
          error: 'Cancelled: upstream fix dependency failed',
        }, 'system');
        cancelled += 1;
      } catch (err) {
        log.warn('Failed to cancel subtask blocked by failed dependency', {
          projectId, taskId, subtaskId: st.id, error: err?.message || String(err),
        });
      }
    }
    return cancelled;
  }

  function enqueueAuditSubtask(projectId, taskId, subtask, { reason = 'duplicate audit row', context = {} } = {}) {
    const live = taskManager.getTask(projectId, taskId);
    const before = live?.subtasks || [];
    // All four dispatch routes meet here. A missing verdict changes the
    // assignee, never the findings, evidence requirement or attempt budget.
    const source = before.find(st => st.id === subtask.meta?.rereviewOf);
    const repairId = subtask.meta?.postFixReviewOf || source?.meta?.postFixReviewOf;
    if (repairId) {
      const pass = validationAttempt(projectId, live, repairId);
      if (!pass) return null;
      subtask.meta.postFixReviewOf = repairId;
      if (source?.meta?.soloReviewerId && source.meta.soloReviewerId === subtask.assignee) {
        subtask.meta.soloReviewerId = source.meta.soloReviewerId;
      }
      subtask.text = [subtask.text, ...repairInstructions(live, repairId, pass)].join('\n');
    }
    const beforeIds = new Set(before.map(st => st.id));
    taskManager.addSubtasks(projectId, taskId, [subtask], 'system');
    const after = taskManager.getTask(projectId, taskId)?.subtasks || [];
    const inserted = after.length > before.length
      ? (after.find(st => !beforeIds.has(st.id)) || after[after.length - 1])
      : null;
    if (!inserted) {
      log.warn('Audit subtask was not inserted — duplicate text or rejected row, holding reviewing', {
        taskId, reason, ...context,
      });
    }
    return inserted;
  }

  /**
   * Queue the one re-review a counted miss is still owed (see
   * findCountedUnansweredMiss), after an operator resume or on a heartbeat.
   * The miss was charged when it was counted, so no counter or tier moves here.
   * Candidates come from the project's reviewer roster only, never an
   * implementation worker or an earlier audit assignee. With nobody eligible
   * the task parks in awaiting_operator again.
   *
   * Returns null when nothing is owed, otherwise what happened: 'queued',
   * 'parked', 'held' (policy disables the hard stop) or 'suppressed' (the row
   * was not inserted). The caller must not run its own review or promotion then.
   */
  function transientReviewerBlockReasons(agent) {
    if (!agent) return [];
    const reasons = [];
    if (agent.paused === true || agent.status === 'paused' || agent._status === 'paused' || isAgentPaused(agent.id)) {
      reasons.push('paused');
    }
    if (agent.paceCapped === true) reasons.push('pace_capped');
    if (agent.coolingDown === true) reasons.push('cooling_down');
    if (agent.circuitOpen === true) reasons.push('circuit_open');
    if (agent.busy === true) reasons.push('busy');
    return reasons;
  }

  /**
   * Classify why recoverCountedMissingVerdict found no claimable reviewer right now:
   *   - autoResume: true  -> at least one structurally eligible rostered reviewer
   *     could satisfy the owed review once transient capacity limits clear.
   *   - autoResume: false -> nobody on the roster could ever satisfy the review
   *     (or all qualifying candidates are blocked by sticky failedProviders).
   */
  function classifyMissingVerdictReviewerWait({
    projectId, live, reviewerPool, tierFloor, failedProviders, source, workers, priorReviewers, policy,
  }) {
    const minRank = tierFloor === 'L3' ? 3 : 2;
    const rankOf = (agent) => {
      const t = agent?.escalationTier || subtaskTierForAgent(agent);
      return t === 'L1' ? 1 : t === 'L2' ? 2 : t === 'L3' ? 3 : 0;
    };
    const workerSet = new Set(workers);
    const priorSet = new Set(priorReviewers);
    const failedSet = new Set(Array.isArray(failedProviders) ? failedProviders.filter(Boolean) : []);
    const sameReviewerRetrySpent = (live.subtasks || []).some(st => st?.meta?.sameReviewerRetry === true);
    const projRosterSpec = effectiveProjectRoster(stateManager, projectId);
    const rosterReviewerIds = projRosterSpec
      ? new Set(resolveRosterAgentIds(projRosterSpec, agents, 'reviewer'))
      : null;
    const isActiveOrPaused = (agent) => !(agent?._status && agent._status !== 'active' && agent._status !== 'paused');
    const retryReviewerId = source?.assignee && source.assignee !== 'system' ? source.assignee : null;
    const soloRetry = Boolean(
      retryReviewerId
      && !sameReviewerRetrySpent
      && source?.meta?.postFixReviewOf
      && source.meta.soloReviewerId === retryReviewerId
      && soloRepairReviewer(
        projectId,
        rosterReviewerIds ? [...rosterReviewerIds] : Object.keys(agents),
        workerSet,
      ) === retryReviewerId,
    );
    const canReviewForRetry = (agent) => Boolean(agent?.id)
      && (!workerSet.has(agent.id) || (soloRetry && agent.id === retryReviewerId))
      && agent.role !== 'governor'
      && isActiveOrPaused(agent)
      && !((agent._denyActions || []).includes('code:review'))
      && (!rosterReviewerIds || rosterReviewerIds.has(agent.id))
      && (canRoleHandleSuggestedRole(agent.role, 'reviewer') || (soloRetry && agent.id === retryReviewerId));
    const canUseSameReviewerRetry = (agentId) => Boolean(
      agentId
      && agentId === retryReviewerId
      && !sameReviewerRetrySpent
      && agents[agentId]
      && !(tierFloor === 'L3' && tierForAgent(agents[agentId], policy) !== 'L3')
      && !reviewerPool.some(other => other?.id !== agentId && canReviewForRetry(other))
      && canReviewForRetry(reviewerPool.find(other => other?.id === agentId)),
    );

    const waitingFor = {};
    const authorExcluded = [];
    const priorExcluded = [];
    const failedProviderBlocked = [];
    for (const agent of reviewerPool) {
      if (!agent?.id || !isActiveOrPaused(agent)) continue;
      const roleOk = canRoleHandleSuggestedRole(agent.role, 'reviewer') || (soloRetry && agent.id === retryReviewerId);
      if (!roleOk || rankOf(agent) < minRank) continue;
      const allowSameRetry = canUseSameReviewerRetry(agent.id);
      if (workerSet.has(agent.id) && !(soloRetry && allowSameRetry)) {
        authorExcluded.push(agent.id);
        continue;
      }
      if (priorSet.has(agent.id) && !allowSameRetry) {
        priorExcluded.push(agent.id);
        continue;
      }
      if (agent.provider && failedSet.has(agent.provider)) {
        failedProviderBlocked.push(agent.id);
        continue;
      }
      const reasons = transientReviewerBlockReasons(agent);
      if (reasons.length > 0) waitingFor[agent.id] = reasons;
    }

    if (Object.keys(waitingFor).length > 0) {
      return {
        autoResume: true,
        waitingFor,
        tierFloor,
        rereviewOf: source.id,
      };
    }

    let rosterProblem;
    if (failedProviderBlocked.length > 0) {
      rosterProblem = `All qualifying ${tierFloor} rostered reviewers are blocked by failed providers (${failedProviderBlocked.join(', ')}).`;
    } else if (priorExcluded.length > 0 && authorExcluded.length === 0) {
      rosterProblem = `All qualifying ${tierFloor} rostered reviewers already reviewed this task (${priorExcluded.join(', ')}) and `
        + (sameReviewerRetrySpent ? 'the same-reviewer retry is already spent.' : 'same-reviewer retry is unavailable.');
    } else if (authorExcluded.length > 0 && priorExcluded.length === 0) {
      rosterProblem = `All qualifying ${tierFloor} rostered reviewers are excluded as task authors/contributors (${authorExcluded.join(', ')}).`;
    } else if (authorExcluded.length > 0 && priorExcluded.length > 0) {
      rosterProblem = `All qualifying ${tierFloor} rostered reviewers are excluded as authors/contributors (${authorExcluded.join(', ')}) `
        + `or prior reviewers (${priorExcluded.join(', ')}).`;
    } else {
      const poolIds = new Set(reviewerPool.map(a => a.id));
      const hasOutsideTierMatch = Object.entries(agents || {}).some(([id, agent]) => {
        if (!agent || poolIds.has(id) || agent.role === 'governor') return false;
        if (!isActiveOrPaused(agent) || !canRoleHandleSuggestedRole(agent.role, 'reviewer')) return false;
        const tier = tierForAgent(agent, policy);
        return (tier === 'L1' ? 1 : tier === 'L2' ? 2 : tier === 'L3' ? 3 : 0) >= minRank;
      });
      if (hasOutsideTierMatch) {
        rosterProblem = `No rostered reviewer meets tier floor ${tierFloor}; qualifying agents are off-roster or lack code:review permission.`;
      } else if (reviewerPool.some(a => canRoleHandleSuggestedRole(a.role, 'reviewer'))) {
        rosterProblem = `No rostered reviewer meets tier floor ${tierFloor} (only lower-tier reviewers are on the project roster).`;
      } else {
        rosterProblem = `No eligible reviewer meets tier floor ${tierFloor} on the project roster.`;
      }
    }
    return {
      autoResume: false,
      tierFloor,
      rereviewOf: source.id,
      rosterProblem,
    };
  }

  /**
   * The project's rostered reviewers. The seek path claims a tiered row only at
   * exactly tierForAgent(), so select by that tier too: the chosen reviewer
   * must be able to pull it.
   */
  function missingVerdictReviewerPool(projectId, policy) {
    return resolveRosterAgentIds(effectiveProjectRoster(stateManager, projectId), agents, 'reviewer')
      .filter(id => agents[id] && agents[id].role !== 'governor' && !(agents[id]._denyActions || []).includes('code:review'))
      .map(id => ({ ...annotateAgentForP0(id, agents[id]), escalationTier: tierForAgent(agents[id], policy) }));
  }

  function selectMissingVerdictRecoveryReviewer(projectId, live, source, {
    policy, tierFloor, failedProviders,
  }) {
    const reviewerPool = missingVerdictReviewerPool(projectId, policy);
    const workers = [...implementationWorkerIds(live)];
    const auditRows = (live.subtasks || []).filter(st => st?.meta?.auditTask === true);
    // The source may be a non-audit review; its reviewer is not an alternate either.
    const priorReviewers = [...auditRows, source].map(st => st.assignee).filter(Boolean);
    const isNowEligible = (agent) => Boolean(agent?.id)
      && isAgentEligibleNow(agents, agent.id, { isAgentCoolingDown, circuitBreaker, busyAgents })
      && !agent.paused
      && !agent.paceCapped
      && !agent.coolingDown
      && !agent.circuitOpen
      && !agent.busy;
    const selectablePool = reviewerPool.filter(isNowEligible);
    const differentReviewerId = selectDifferentReviewer(selectablePool, {
      tier: tierFloor,
      excludeIds: [...workers, ...priorReviewers],
      failedProviders,
    });
    const retryCandidate = reviewerPool.find(agent => agent?.id === source.assignee);
    const sameReviewerRetry = !differentReviewerId
      && isNowEligible(retryCandidate)
      && canRetrySameReviewer(projectId, live, reviewerPool, source.assignee, failedProviders, source, tierFloor);
    const reviewerId = differentReviewerId || (sameReviewerRetry ? source.assignee : null);
    return { reviewerPool, workers, auditRows, priorReviewers, sameReviewerRetry, reviewerId };
  }

  /**
   * Park a counted miss nobody can re-review right now, recording whether it is
   * a wait (autoResume) or a roster that can never satisfy it. Both paths that
   * run out of reviewers use this, so the heartbeat can resume either park.
   */
  function parkForReviewerCapacity(projectId, live, source, {
    reviewerPool, workers, priorReviewers, policy, tierFloor, failedProviders, counters, channelId,
  }) {
    const prevAutoUnpark = readShellReviewerAutoUnparkState(live);
    applyAwaitingOperatorHardStop(projectId, live.id, {
      ...noEligibleReviewerHardStop(reviewerPool, tierFloor, failedProviders, counters),
      ...classifyMissingVerdictReviewerWait({
        projectId, live, reviewerPool, tierFloor, failedProviders, source, workers, priorReviewers, policy,
      }),
      ...(prevAutoUnpark.count > 0 ? {
        autoUnparkCount: prevAutoUnpark.count,
        lastAutoUnparkAt: prevAutoUnpark.lastAtRaw,
        nextAutoUnparkAt: prevAutoUnpark.nextAtRaw,
      } : {}),
      ...(prevAutoUnpark.count >= MAX_AUTO_UNPARKS ? { autoUnparkExhausted: true } : {}),
    }, channelId || live.channel, live.title);
  }

  function recoverCountedMissingVerdict(projectId, taskId, { channelId = null, sourceId = null } = {}) {
    const live = taskManager.getTask(projectId, taskId);
    if (!live || live.status !== 'reviewing') return null;
    if (!sourceId && !shouldHoldReviewForMissingVerdict(live)) return null;
    const source = findOwedReviewMiss(live, sourceId);
    if (!source) return null;

    const policy = escalationPolicyForProject(projectId);
    const failedProviders = collectTaskFailedProviders(live);
    const counters = escalationCountersFor(live);
    const tierFloor = floorTier(normalizeSubtaskEscalation(live.metadata?.escalation).tierFloor, 'L2');
    const {
      reviewerPool, workers, auditRows, priorReviewers, sameReviewerRetry, reviewerId,
    } = selectMissingVerdictRecoveryReviewer(projectId, live, source, { policy, tierFloor, failedProviders });
    const logContext = { projectId, taskId, rereviewOf: source.id, tierFloor };

    if (!reviewerId) {
      if (policy.hardStopOnNoEligibleTier === false) {
        log.debug('Unanswered audit verdict — no eligible reviewer, holding reviewing', logContext);
        return 'held';
      }
      parkForReviewerCapacity(projectId, live, source, {
        reviewerPool, workers, priorReviewers, policy, tierFloor, failedProviders, counters, channelId,
      });
      return 'parked';
    }

    const attempt = auditRows.filter(st => st.meta.rereviewOf === source.id).length + 1;
    const who = sameReviewerRetry
      ? 'same-reviewer retry — no alternate reviewer on roster'
      : `not @${source.assignee || 'previous'}`;
    const inserted = enqueueAuditSubtask(projectId, taskId, {
      text: [
        `Re-review unanswered audit verdict for ${taskId} after ${source.id} (recovery ${attempt}, cycle ${counters.missingVerdictCycles}, ${who})`,
        ...(sameReviewerRetry ? STRICT_VERDICT_REMINDER : []),
      ].join('\n'),
      role: 'reviewer',
      complexity: 'high',
      assignee: reviewerId,
      meta: {
        auditTask: true,
        missingVerdictRereview: true,
        rereviewOf: source.id,
        ...(sameReviewerRetry ? { sameReviewerRetry: true } : {}),
        parentTaskId: taskId,
        preferredAgentId: reviewerId,
        requiredTier: tierForAgent(agents[reviewerId], policy),
        reviewCycle: counters.reviewCycle,
        missingVerdictCycles: counters.missingVerdictCycles,
        excludeReviewerId: sameReviewerRetry ? null : source.assignee || null,
        excludeContributors: [...new Set([...workers, ...priorReviewers])].filter(id => id !== reviewerId),
      },
    }, { reason: 'counted-miss recovery row', context: logContext });
    if (!inserted) return 'suppressed';
    taskManager._saveWithRetry(projectId, (d) => {
      const taskObj = d.tasks.find(t => t.id === taskId);
      if (taskObj) {
        taskObj.metadata = {
          ...(taskObj.metadata || {}),
          escalation: { ...(taskObj.metadata?.escalation || {}), assignedReviewerId: reviewerId },
        };
        taskObj.updatedAt = new Date().toISOString();
      }
      return d;
    });
    wakeIdleAgents({ agentIds: [reviewerId], roles: ['reviewer'], projectId });
    addMessage(projectId, channelId || live.channel || 'general', 'System',
      `Audit verdict from ${source.id} is still missing — re-review ${inserted.id} scheduled for @${reviewerId}${sameReviewerRetry ? ' (same-reviewer retry)' : ''}. Task stays in reviewing.`,
      'system');
    log.info('Unanswered audit verdict — re-review queued', {
      ...logContext, subtaskId: inserted.id, reviewerId, sameReviewerRetry,
    });
    return 'queued';
  }

  /**
   * Record a missing verdict and queue a re-review for a different agent.
   * When no alternate structurally eligible reviewer exists on the roster,
   * allows 1 same-reviewer retry with a strict JSON-only verdict reminder
   * before parking awaiting_operator.
   * Status stays reviewing. A second miss floors the tier at L3 (P2).
   */
  function applyMissingVerdictRereview(projectId, taskId, { missedBy = null, channelId = null, subtaskId = null } = {}) {
    const live = taskManager.getTask(projectId, taskId);
    if (!live || live.status === 'done' || live.status === 'cancelled' || live.status === 'failed') return null;
    const uncounted = (live.subtasks || []).filter(st =>
      isMissingAuditVerdict(st) && st.meta?.missingVerdictCounted !== true
    );
    const source = uncounted.find(st => st.id === subtaskId)
      || uncounted.find(st => missedBy && st.assignee === missedBy)
      || uncounted.at(-1)
      || null;
    const policy = escalationPolicyForProject(projectId);
    const reviewerPool = missingVerdictReviewerPool(projectId, policy);
    const failedProviders = collectTaskFailedProviders(live);
    const decision = planMissingVerdictRereview(live, reviewerPool, {
      excludeIds: missedBy ? [missedBy] : [],
      failedProviders,
      thresholds: policy,
    });
    const retryReviewerId = missedBy || source?.assignee || null;
    const useSameReviewerRetry = !decision.reviewerId
      && canRetrySameReviewer(projectId, live, reviewerPool, retryReviewerId, failedProviders, source, decision.tierFloor);
    const assignedReviewerId = useSameReviewerRetry ? retryReviewerId : decision.reviewerId;
    taskManager._saveWithRetry(projectId, (d) => {
      const taskObj = d.tasks.find(t => t.id === taskId);
      if (!taskObj) return d;
      taskObj.reviewCycle = decision.reviewCycle;
      const meta = taskObj.metadata && typeof taskObj.metadata === 'object' && !Array.isArray(taskObj.metadata)
        ? { ...taskObj.metadata }
        : {};
      const prior = meta.escalation && typeof meta.escalation === 'object' ? meta.escalation : {};
      meta.escalation = {
        ...prior,
        ...normalizeSubtaskEscalation(prior),
        reviewCycle: decision.reviewCycle,
        missingVerdictCycles: decision.missingVerdictCycles,
        tier: decision.tier,
        tierFloor: decision.tierFloor,
        assignedReviewerId,
      };
      taskObj.metadata = meta;
      taskObj.updatedAt = new Date().toISOString();
      if (source) {
        const row = taskObj.subtasks.find(s => s.id === source.id);
        if (row) row.meta = { ...(row.meta || {}), missingVerdictCounted: true };
      }
      return d;
    });
    if (!assignedReviewerId && policy.hardStopOnNoEligibleTier !== false) {
      const counted = taskManager.getTask(projectId, taskId);
      const countedSource = counted?.subtasks?.find(st => st.id === source?.id);
      if (countedSource) {
        const { workers, priorReviewers } = selectMissingVerdictRecoveryReviewer(
          projectId, counted, countedSource, { policy, tierFloor: decision.tierFloor, failedProviders },
        );
        parkForReviewerCapacity(projectId, counted, countedSource, {
          reviewerPool, workers, priorReviewers, policy, tierFloor: decision.tierFloor,
          failedProviders, counters: decision.counters, channelId,
        });
      } else {
        const hardStop = noEligibleReviewerHardStop(reviewerPool, decision.tierFloor, failedProviders, decision.counters);
        applyAwaitingOperatorHardStop(projectId, taskId, hardStop, channelId || live.channel, live.title);
      }
      log.info('Missing audit verdict — no eligible different reviewer, awaiting_operator', {
        projectId, taskId, missedBy, tier: decision.tierFloor,
        reviewCycle: decision.reviewCycle, missingVerdictCycles: decision.missingVerdictCycles,
      });
      return decision;
    }
    let inserted = null;
    if (useSameReviewerRetry) {
      const cycle = decision.missingVerdictCycles;
      const sourceId = source?.id || 'audit';
      const retryTier = tierForAgent(agents[retryReviewerId], policy);
      inserted = enqueueAuditSubtask(projectId, taskId, {
        text: [
          `Re-review missing audit verdict for ${taskId} after ${sourceId} (cycle ${cycle}, same-reviewer retry — no alternate reviewer on roster).`,
          ...STRICT_VERDICT_REMINDER,
        ].join('\n'),
        role: 'reviewer',
        complexity: 'high',
        assignee: retryReviewerId,
        meta: {
          auditTask: true,
          missingVerdictRereview: true,
          rereviewOf: source?.id,
          sameReviewerRetry: true,
          parentTaskId: taskId,
          preferredAgentId: retryReviewerId,
          requiredTier: retryTier,
          reviewCycle: decision.reviewCycle,
          missingVerdictCycles: cycle,
        },
      }, { reason: 'same-reviewer retry row' });
      if (inserted) wakeIdleAgents({ agentIds: [retryReviewerId], roles: ['reviewer'], projectId });
    } else if (decision.reviewerId) {
      const cycle = decision.missingVerdictCycles;
      const sourceId = source?.id || 'audit';
      inserted = enqueueAuditSubtask(projectId, taskId, {
        text: `Re-review missing audit verdict for ${taskId} after ${sourceId} (cycle ${cycle}, not @${missedBy || 'previous'})`,
        role: 'reviewer',
        complexity: 'high',
        assignee: decision.reviewerId,
        meta: {
          auditTask: true,
          missingVerdictRereview: true,
          rereviewOf: source?.id,
          parentTaskId: taskId,
          preferredAgentId: decision.reviewerId,
          requiredTier: tierForAgent(agents[decision.reviewerId], policy),
          reviewCycle: decision.reviewCycle,
          missingVerdictCycles: cycle,
          excludeReviewerId: missedBy || null,
        },
      }, { reason: 're-review row' });
      if (inserted) wakeIdleAgents({ agentIds: [decision.reviewerId], roles: ['reviewer'], projectId });
    }
    const fresh = taskManager.getTask(projectId, taskId);
    if (fresh && fresh.status === 'executing') {
      const openImpl = (fresh.subtasks || []).some(s =>
        !s?.meta?.auditTask && (s.status === 'queued' || s.status === 'claimed' || s.status === 'executing')
      );
      if (!openImpl) {
        try {
          taskManager.updateTaskStatus(projectId, taskId, 'reviewing', 'system', 'Missing audit verdict — re-review scheduled');
        } catch { /* already reviewing, or the transition is illegal */ }
      }
    }
    if (assignedReviewerId && !inserted) {
      // Duplicate row was suppressed: stay in reviewing with no success message.
      return useSameReviewerRetry
        ? { ...decision, reviewerId: retryReviewerId, sameReviewerRetry: true }
        : decision;
    }
    const who = assignedReviewerId ? `@${assignedReviewerId}` : 'no eligible different reviewer';
    const retryNote = useSameReviewerRetry ? ' (same-reviewer retry with strict JSON-only reminder)' : '';
    addMessage(projectId, channelId || live.channel || 'general', 'System',
      `Audit verdict missing — re-review ${cycleLabel(decision)} scheduled for ${who}${retryNote}. Task stays in reviewing.`,
      'system');
    log.info('Missing audit verdict — re-review scheduled', {
      projectId, taskId, missedBy, reviewerId: assignedReviewerId,
      sameReviewerRetry: useSameReviewerRetry,
      reviewCycle: decision.reviewCycle, missingVerdictCycles: decision.missingVerdictCycles,
      tierFloor: decision.tierFloor,
    });
    return useSameReviewerRetry ? { ...decision, reviewerId: retryReviewerId, sameReviewerRetry: true } : decision;
  }

  function cycleLabel(decision) {
    return `(cycle ${decision.missingVerdictCycles}, tier ${decision.tierFloor})`;
  }

  /** Heartbeat tick — checks all projects for tasks needing action. Single-flight. */
  async function heartbeatTick() {
    if (heartbeatRunning) return; // Single-flight guard
    heartbeatRunning = true;

    const tickStart = Date.now();
    logHeartbeat(log, "Heartbeat tick start");
    try {
      // Agents registered after startup (onboarding wizard's 0-agent path)
      // get their idle pull loop here — without this they never seek work.
      ensureIdleLoopsForAllAgents();

      // ─── Cookie reconciliation ─────────────────────────────────
      // Three-way check: subtask state × sandbox processes × timeouts.
      // Replaces: busyAgents self-heal, activePickups self-heal, stuck-subtask timeout.
      // Source of truth = subtask state. Dead processes → requeue. Stuck processes → kill + fail.
      agentCookies.reconcile(isAgentPlanningNow);

      // ─── Phase 1B.2 Attributable-only harness session pruning (hourly) ───
      if (PROJECT_DIR && Date.now() - lastSessionPruneAt >= SESSION_PRUNE_COOLDOWN_MS) {
        lastSessionPruneAt = Date.now();
        try {
          const activeSessionIds = new Set();
          for (const p of stateManager.listProjects()) {
            const pTasks = typeof taskManager.listTasksReadOnly === 'function'
              ? taskManager.listTasksReadOnly(p.id)
              : taskManager.listTasks(p.id);
            for (const t of pTasks) {
              for (const st of (t.subtasks || [])) {
                if ((st.status === 'claimed' || st.status === 'executing') && st.meta?.lastDispatch?.sessionId) {
                  activeSessionIds.add(st.meta.lastDispatch.sessionId);
                }
              }
            }
          }
          const pruneResult = pruneAttributedSessions({
            ledgerPath: join(PROJECT_DIR, '.synapse', 'session-ledger.jsonl'),
            roots: [
              join(homedir(), '.claude', 'projects'),
              join(homedir(), '.codex', 'sessions'),
            ],
            activeSessionIds,
            maxAgeHours: 72,
          });
          if (pruneResult.pruned.length > 0) {
            log.info('Pruned expired Synapse-attributed harness sessions', {
              pruned: pruneResult.pruned.length,
              skipped: pruneResult.skipped.length,
            });
          }
        } catch (pruneErr) {
          log.warn('Session pruning pass failed (non-fatal)', { error: pruneErr.message });
        }
      }

      // ─── Role-resume detection ───────────────────────────────────
      // Check if any previously-paused roles have recovered (at least one agent available again).
      if (getPausedRoles && isRolePaused) {
        const paused = getPausedRoles();
        for (const role of [...paused]) {
          if (!isRolePaused(role, busyAgents)) {
            if (markRoleResumed) markRoleResumed(role);
            log.info('Role resumed', { event: 'role_resumed', role });
            if (eventBus) {
              eventBus.emit('task_queue:role_resumed', { role, resumedAt: new Date().toISOString() })
                .catch(err => log.warn('EventBus emission failed', { event: 'task_queue:role_resumed', error: err.message }));
            }
          }
        }
      }

      const projects = stateManager.listProjects();
      let slotDemandRoster = null;
      const slotDemandRosterForTick = () => {
        if (!slotDemandRoster) slotDemandRoster = buildSlotDemandRoster();
        return slotDemandRoster;
      };

      for (const proj of projects) {
        if (stateManager.isProjectAdmittedForAutonomousWork?.(proj.id) === false) continue;
        taskManager.resumeDueDeferredTasks(proj.id, Date.now(), 'system', 'Deferred retry window reached');
        // Shallow-copy the frozen read-only array so tasks.sort() below does not mutate _loadCache.
        const tasks = [
          ...(typeof taskManager.listTasksReadOnly === 'function'
            ? taskManager.listTasksReadOnly(proj.id)
            : taskManager.listTasks(proj.id)),
        ];
        logHeartbeat(log, 'Heartbeat: checking project', { projectId: proj.id, taskCount: tasks.length });

        // Recover tasks stuck in 'reviewing' on every heartbeat tick.
        // Detection runs on a read snapshot; promotions go through updateTaskStatus
        // so task:status_changed / task:completed fire and downstream workflows
        // (campaign progress, milestone closeout) see the completion. Writing
        // task.status directly and saving the whole snapshot back (the old way)
        // both swallowed events and clobbered concurrent writes.
        {
          const data = taskManager.load(proj.id, { clone: false });
          const promotions = [];
          for (const task of data.tasks) {
            if (task.status !== 'reviewing') continue;
            // Deadlock guard: if an auditTask subtask was left claimed/executing
            // with no live attempt, no live agent cookie, and an expired lease
            // (and reviewTask is not actively in flight), requeue that audit row
            // non-punitively so it can be re-claimed while keeping the task in
            // reviewing (hasPendingAuditWork remains true for the queued row).
            if (!auditTasksInFlight.has(task.id)) {
              const nowSweepMs = Date.now();
              const staleAuditRows = (task.subtasks || []).filter(st => {
                if (!st?.meta?.auditTask) return false;
                if (st.status !== 'claimed' && st.status !== 'executing') return false;
                if (st.meta?.attemptId && executionContract.isAttemptLive(st.meta.attemptId)) return false;
                if (st.assignee && agentCookies.has(st.assignee)) {
                  const cookie = agentCookies.get?.(st.assignee);
                  if (cookie?.pid || cookie?.phase === 'preparing' || cookie?.phase === 'consulting' || cookie?.phase === 'finalizing') return false;
                }
                if (st.claimedUntil && nowSweepMs <= Date.parse(st.claimedUntil)) return false;
                return true;
              });
              if (staleAuditRows.length > 0) {
                for (const st of staleAuditRows) {
                  try {
                    applyNonPunitiveSubtaskRequeue(proj.id, task.id, st.id, st, {
                      interruptedAt: st.meta?.interruptedAt || new Date().toISOString(),
                      interruptedByShutdown: Boolean(st.meta?.interruptedByShutdown),
                    });
                    log.info('Task recovery: requeued stalled auditTask row in reviewing task', {
                      projectId: proj.id, taskId: task.id, subtaskId: st.id, previousAssignee: st.assignee,
                    });
                  } catch (auditRecErr) {
                    log.warn('Task recovery: failed to requeue stalled auditTask row', {
                      projectId: proj.id, taskId: task.id, subtaskId: st.id, error: auditRecErr.message,
                    });
                  }
                }
                continue;
              }
            }
            const reviewTaskSnapshot = cancelSubtasksBlockedByFailedDeps(proj.id, task.id) > 0
              ? (taskManager.getTask(proj.id, task.id) || task)
              : task;
            // Pending/in-flight audit work: leave the task in reviewing. Do not
            // promote, requeue, dedup-to-done, or clear subtasks.
            if (hasPendingAuditWork(reviewTaskSnapshot, auditTasksInFlight)) continue;

            const auditSubtasks = (reviewTaskSnapshot.subtasks || []).filter(st =>
              st && typeof st.meta === 'object' && st.meta && st.meta.auditTask
            );
            const hasQueuedWork = (reviewTaskSnapshot.subtasks || []).some(st =>
              st && (st.status === 'queued' || st.status === 'claimed' || st.status === 'executing')
            );
            const auditComplete = auditSubtasks.length === 0 ||
              auditSubtasks.every(st => st.status === 'done' || st.status === 'failed' || st.status === 'cancelled');

            if (auditComplete && !hasQueuedWork) {
              if (requiresFirstAudit(reviewTaskSnapshot)) {
                reviewTask(reviewTaskSnapshot).catch(err => log.error('Initial audit recovery failed', {
                  taskId: reviewTaskSnapshot.id, projectId: proj.id, error: err.message,
                }));
                continue;
              }
              // D2: a missing verdict re-reviews. reviewing → failed stays
              // reserved for hard errors (crash, timeout, malformed artifact).
              if (shouldHoldReviewForMissingVerdict(reviewTaskSnapshot)) {
                const uncounted = (reviewTaskSnapshot.subtasks || []).some(st =>
                  isMissingAuditVerdict(st) && st.meta?.missingVerdictCounted !== true
                );
                if (uncounted) {
                  applyMissingVerdictRereview(proj.id, reviewTaskSnapshot.id, { channelId: reviewTaskSnapshot.channel });
                } else {
                  recoverCountedMissingVerdict(proj.id, reviewTaskSnapshot.id, { channelId: reviewTaskSnapshot.channel });
                }
                log.info('Missing audit verdict — holding reviewing', { taskId: reviewTaskSnapshot.id, projectId: proj.id });
                continue;
              }
              // Decision extracted to evaluateRecoveryPromotion (pure, tested)
              // so this sweep applies the SAME all-empty and done-criteria
              // guards as the normal promote path (#102).
              const p = evaluateRecoveryPromotion(reviewTaskSnapshot);
              if (p.newStatus === 'reviewing') {
                reviewTask(reviewTaskSnapshot).catch(err => log.error('Repair review recovery failed', {
                  taskId: task.id, projectId: proj.id, error: err.message,
                }));
                continue;
              }
              const logFn = p.newStatus === 'failed' ? log.warn.bind(log) : log.info.bind(log);
              logFn(`Task recovery: promoting reviewing→${p.newStatus}`, { taskId: task.id, projectId: proj.id, reason: p.reason });
              promotions.push({ taskId: task.id, newStatus: p.newStatus, extras: p.extras, reason: p.reason });
            }
            // If audit is NOT complete and has pending work, leave in reviewing — don't cycle to executing
          }
          for (const p of promotions) {
            try {
              if (p.extras) {
                taskManager._saveWithRetry(proj.id, (d) => {
                  const t = d.tasks.find(t2 => t2.id === p.taskId);
                  if (t) Object.assign(t, p.extras);
                  return d;
                });
              }
              if (p.newStatus === 'awaiting_operator') {
                holdForOperatorPromotion(proj.id, p.taskId, tasks.find(t => t.id === p.taskId)?.channel);
                continue;
              }
              taskManager.updateTaskStatus(proj.id, p.taskId, p.newStatus, 'system', p.reason);
              if (p.newStatus === 'done') {
                const doneTask = typeof taskManager.getTaskReadOnly === 'function'
                  ? taskManager.getTaskReadOnly(proj.id, p.taskId)
                  : taskManager.getTask(proj.id, p.taskId);
                addMessage(proj.id, doneTask?.channel || 'general', 'System',
                  `Task completed successfully!\n${taskManager.formatTaskDetail(proj.id, p.taskId)}`, 'system');
              }
            } catch (err) {
              log.warn('Task recovery: promotion failed', { taskId: p.taskId, newStatus: p.newStatus, projectId: proj.id, error: err.message });
            }
          }
        }

        // Shared live-attempt predicate for both reconcileOrphanedAttempts and checkExpiredClaims:
        // protects attempts still live in executionContract, agentCookies (live pid or
        // preparing/consulting/finalizing phase), or sandbox.getActiveProcesses().
        const isClaimAttemptLive = (st, task, attIdOverride = null) => {
          if (!st) return false;
          const rawAttId = attIdOverride || st.meta?.attemptId;
          const attemptId = typeof rawAttId === 'string' ? rawAttId.trim() : '';
          if (attemptId && executionContract?.isAttemptLive?.(attemptId)) return true;

          const isLiveCookie = (cookie) => {
            if (!cookie) return false;
            if (cookie.pid) return true;
            return cookie.phase === 'preparing' || cookie.phase === 'consulting' || cookie.phase === 'finalizing';
          };
          const cookieMatchesSubtask = (cookie) => {
            if (!cookie) return false;
            if (cookie.projectId && proj.id && cookie.projectId !== proj.id) return false;
            if (task?.id && cookie.taskId && cookie.taskId !== task.id) return false;
            if (st.id && cookie.subtaskId && cookie.subtaskId !== st.id) return false;
            return Boolean(cookie.taskId || cookie.subtaskId);
          };
          if (st.assignee && agentCookies?.has?.(st.assignee)) {
            const cookie = agentCookies.get?.(st.assignee);
            const matches = (!cookie?.taskId && !cookie?.subtaskId)
              ? (!cookie?.projectId || !proj.id || cookie.projectId === proj.id)
              : cookieMatchesSubtask(cookie);
            if (matches && isLiveCookie(cookie)) return true;
          }
          if (typeof agentCookies?.entries === 'function') {
            for (const [, cookie] of agentCookies.entries()) {
              if (cookieMatchesSubtask(cookie) && isLiveCookie(cookie)) return true;
            }
          }

          if (typeof sandbox?.getActiveProcesses === 'function') {
            try {
              const procs = sandbox.getActiveProcesses() || [];
              for (const proc of procs) {
                if (!proc) continue;
                const procAttId = typeof proc.attemptId === 'string' ? proc.attemptId.trim() : '';
                if (attemptId && procAttId && procAttId === attemptId) return true;
                if (task?.id && proc.taskId === task.id) {
                  if (proc.subtaskId && proc.subtaskId === st.id) return true;
                  if (!proc.subtaskId && st.assignee) {
                    const target = String(st.assignee).toLowerCase();
                    const agentName = agents?.[st.assignee]?.name;
                    if (
                      (proc.agentId && String(proc.agentId).toLowerCase() === target) ||
                      (proc.agent && String(proc.agent).toLowerCase() === target) ||
                      (agentName && proc.agent && String(proc.agent).toLowerCase() === String(agentName).toLowerCase())
                    ) {
                      return true;
                    }
                  }
                }
              }
            } catch { /* fail-soft */ }
          }
          return false;
        };

        // Phase 1A: Reap orphaned worktrees from dead attempts (sparing daemon tasks like netwatch)
        await reconcileOrphanedAttempts({
          tasks,
          projectId: proj.id,
          projectDir: proj.projectDir || PROJECT_DIR,
          executionContract,
          activeAttemptIds: collectLiveAttemptIds(),
          isAttemptLive: (attId, st, task) => {
            if (isClaimAttemptLive(st, task, attId)) return true;
            if (st?.claimedUntil && Date.now() <= Date.parse(st.claimedUntil)) return true;
            return false;
          },
          onReapProcesses: ({ attemptId, worktreePath }) => reapAttemptProcessesSafely({
            attemptId,
            worktreePath,
            phase: 'reconcile_orphan',
            excludeAttemptId: attemptId,
          }),
          onReapWorktree: async ({ projectDir: pDir, subtaskId: sId, attemptId, worktreePath, subtaskBranch, baseSha, subtask: rSub }) => {
            if (!pDir || (!worktreePath && !subtaskBranch)) return null;
            const effectiveBase = baseSha || rSub?.meta?.baseSha || null;
            const wtDirName = rSub?.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees';
            const { salvage, retainWorktree, retainBranch } = salvageOrRetainWorktree({
              projectDir: pDir,
              subtaskId: sId,
              attemptId,
              worktreePath,
              subtaskBranch,
              baseSha: effectiveBase,
              dirName: wtDirName,
              retainReason: 'orphan_salvage_exception',
              logLabel: 'orphaned',
            });

            if (!retainWorktree) {
              await discardSubtaskWorktreeLocked({
                projectDir: pDir,
                worktreePath,
                subtaskBranch: retainBranch ? null : subtaskBranch,
                dirName: rSub?.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
              });
              await reapAttemptProcessesSafely({
                attemptId,
                worktreePath,
                phase: 'post_reconcile_discard',
                excludeAttemptId: attemptId,
              });
            }
            return salvage;
          },
          onReconcileSubtask: ({ projectId: rProjId, taskId: rTaskId, subtaskId: rSubId, subtask: rSub, salvage }) => {
            try {
              const resumeMeta = buildSalvageResumeMeta(rSub, salvage, {
                interruptedAt: rSub?.meta?.interruptedAt || new Date().toISOString(),
                interruptedByShutdown: Boolean(rSub?.meta?.interruptedByShutdown),
              }, { clearWorktreeOnNoSalvage: true });
              applyNonPunitiveSubtaskRequeue(rProjId, rTaskId, rSubId, rSub, resumeMeta);
            } catch (recErr) {
              log.warn('Failed to reconcile orphaned subtask state', {
                projectId: rProjId, taskId: rTaskId, subtaskId: rSubId, error: recErr.message,
              });
            }
          },
        });

        // R1 #9: Prune any unregistered crash-window worktrees under .synapse-worktrees/
        // that were created before subtask metadata persisted (never touches runtime tree).
        try {
          const projDirForPrune = proj.projectDir || null;
          const projRepoMode = proj.repoConfig?.mode || 'local';
          if (projDirForPrune && projRepoMode !== 'none') {
            const activeCampaignIds = new Set();
            const prunableCampaignIds = new Set();
            const campaignBranches = new Set();
            try {
              const allCampaigns = typeof campaignManager?.listCampaigns === 'function'
                ? campaignManager.listCampaigns(proj.id)
                : [];
              for (const c of allCampaigns) {
                if (!c?.id) continue;
                if (c.branch) campaignBranches.add(c.branch);
                if (c.status === 'completed' || c.status === 'retired') {
                  prunableCampaignIds.add(c.id);
                  if (c.branch) prunableCampaignIds.add(c.branch);
                } else {
                  activeCampaignIds.add(c.id);
                  if (c.branch) activeCampaignIds.add(c.branch);
                }
              }
            } catch { /* fail closed: leave prunableCampaignIds empty */ }
            let freshTasksForPrune = null;
            try {
              freshTasksForPrune = typeof taskManager.listTasksReadOnly === 'function'
                ? taskManager.listTasksReadOnly(proj.id)
                : taskManager.listTasks(proj.id);
            } catch (loadErr) {
              log.warn('Skipping orphan worktree prune: could not read project tasks', {
                projectId: proj.id, error: loadErr.message,
              });
            }
            if (Array.isArray(freshTasksForPrune)) {
              let selfHealTargets = null;
              let selfHealTargetsOk = true;
              let shHandle = null;
              try {
                shHandle = resolveProjectSelfHealDbForLifecycle(proj.id, { readonly: true });
                if (shHandle?.db) {
                  selfHealTargets = collectActiveSelfHealWorktreeTargets(shHandle.db, proj.id);
                }
              } catch (shErr) {
                selfHealTargetsOk = false;
                log.warn('Skipping orphan worktree prune: could not collect self-heal worktree targets', {
                  projectId: proj.id, error: shErr?.message || String(shErr),
                });
              } finally {
                closeOwnedSelfHealDbForLifecycle(shHandle);
              }
              if (selfHealTargetsOk) {
                const { referencedWorktreePaths, referencedBranches } = collectReferencedWorktreeTargets(
                  freshTasksForPrune,
                  selfHealTargets,
                );
                await pruneOrphanedWorktrees(
                  projDirForPrune,
                  activeWorktreeAttemptIds(executionContract, loopStore, selfHealTargets),
                  config.worktrees?.dirName || '.synapse-worktrees',
                  {
                    targetBranch: proj.repoConfig?.branch || null,
                    activeCampaignIds,
                    prunableCampaignIds,
                    campaignBranches,
                    referencedWorktreePaths,
                    referencedBranches,
                  },
                );
              }
            }
          }
        } catch { /* non-fatal (e.g. runtime tree or non-git project) */ }

        // Opus P1-4: Reconcile any self-heal remediation stuck in 'healing' whose
        // linked repair task already reached a terminal status (failed, cancelled,
        // done, or archived) without a recorded review outcome.
        maybeReconcileSelfHealRemediations(proj.id);

        // Check for expired claims first, skipping any attempt that is still live
        taskManager.checkExpiredClaims(proj.id, agents, { isAttemptLive: isClaimAttemptLive });

        // Sort tasks by campaign priority: critical > high > elevated > normal > no campaign
        const campaignPriorityCache = new Map();
        function getCampaignPriority(campaignId) {
          if (!campaignId) return 3; // no campaign = lowest
          if (campaignPriorityCache.has(campaignId)) return campaignPriorityCache.get(campaignId);
          const campaign = campaignManager.getCampaign(proj.id, campaignId);
          let effectivePriority = campaign?.priority;
          if (campaignManager.getActiveConstraints) {
            const activeConstraints = campaignManager.getActiveConstraints(proj.id, campaignId);
            const priorityOverride = activeConstraints?.find(c => c.type === 'priority_override');
            if (priorityOverride && priorityOverride.value) {
              effectivePriority = priorityOverride.value;
            }
          }
          const p = PRIORITY_ORDER[effectivePriority] ?? 3;
          campaignPriorityCache.set(campaignId, p);
          return p;
        }
        // Sort tasks: campaign priority first (critical > revenue > normal > none),
        // then oldest first within same priority so long-running work isn't starved by new tasks.
        tasks.sort((a, b) => {
          const pa = getCampaignPriority(a.campaignId);
          const pb = getCampaignPriority(b.campaignId);
          if (pa !== pb) return pa - pb;
          const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
          const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
          return ta - tb;
        });

        // Pre-calculate active task counts per campaign to optimize max_concurrent checks
        const activeCountsByCampaign = new Map();
        for (const t of tasks) {
          if (t.campaignId && ['planning', 'executing', 'reviewing'].includes(t.status)) {
            activeCountsByCampaign.set(t.campaignId, (activeCountsByCampaign.get(t.campaignId) || 0) + 1);
          }
        }

        const allocation = proj.allocation ?? 100;
        if (allocation === 0) {
          // Project paused — housekeeping still runs (expired claim cleanup above), skip execution
          continue;
        }
        const stuckTimeoutMs = config.tasks.stuckSubtaskTimeoutMs || 600_000;
        const planningStaleMs = (config.tasks.planningTimeoutMs || 300_000) + HEARTBEAT_STALL_MS;
        // Planning cap: at most 3 new planning tasks per heartbeat tick per project.
        // Prevents overwhelming the architect pool. Agent idle loops handle executing dispatch.
        const MAX_PLANNING_PER_TICK = 3;
        let planningStarted = 0;
        // WIP cap: count in-flight tasks (planning + executing + reviewing) at tick start.
        // Don't start new planning if already at the per-project cap — finish before starting.
        const wipCount = tasks.filter(t => ['planning', 'executing', 'reviewing'].includes(t.status)).length;
        const maxWip = config.tasks.maxConcurrentTasks;

        for (const task of tasks) {
          // Skip done tasks - they're contained in completed milestones/campaigns
          if (task.status === 'done') {
            planningRetryDropped.delete(task.id);
            log.debug('Heartbeat: skipping done task', { taskId: task.id, status: task.status });
            continue;
          }
          // P0 parked this task. Do not plan, requeue, or clear failedProviders.
          // Bug #23: a shell-reviewer park is a wait — it resumes by itself once a
          // shell-capable reviewer or architect is eligible again; any other park stays.
          if (task.status === 'awaiting_operator') {
            if (!unparkIfShellReviewerRecovered(proj.id, task, task.channel)) {
              unparkIfMissingVerdictReviewerRecovered(proj.id, task, task.channel);
            }
            continue;
          }
          // Clear any stale hard-stop drop marker once a task has left awaiting_operator
          // (unless a hardStop marker is still active on a non-queued, non-terminal task).
          if (planningRetryDropped.has(task.id) && (!task.metadata?.hardStop || TERMINAL_TASK_STATUSES.has(task.status) || task.status === 'queued')) {
            planningRetryDropped.delete(task.id);
          }
          // The dropped marker only blocks the planning retry spin; an operator
          // requeue (status queued) must re-run P0 and resume.
          if (task.status === 'planning' && planningRetryDropped.has(task.id)) continue;
          // Derive local taskProjectId for heartbeat logging without mutating task in-place
          const taskProjectId = task.projectId || task.project || proj.id;
          logHeartbeat(log, 'Heartbeat: processing task', { taskId: task.id, status: task.status, subtaskCount: task.subtasks?.length || 0, projectId: taskProjectId });
          // Debug: Log if task is the executing one we're looking for
          if (task.id === 'task_1772628126253_24682d36') {
            logHeartbeat(log, 'Heartbeat: FOUND executing task!', { taskId: task.id, status: task.status, hasActiveSubtasks: task.subtasks?.some(s => s.status === 'claimed' || s.status === 'executing') });
          }
          // Debug: Log task count to see how far we've gotten
          if (task.status === 'executing' && task.subtasks?.length > 0) {
            const hasActive = task.subtasks.some(s => s.status === 'claimed' || s.status === 'executing');
            logHeartbeat(log, 'Heartbeat: executing task check', { taskId: task.id, hasActive, subtaskStatuses: task.subtasks.map(s => s.status) });
          }

          // --- max_concurrent constraint check (per-campaign) ---
          if (task.campaignId && campaignManager?.getActiveConstraints) {
            const activeConstraints = campaignManager.getActiveConstraints(proj.id, task.campaignId);
            const maxConcurrentEntry = activeConstraints?.find(c => (c.type === 'max_concurrent' && typeof c.value === 'number') || typeof c.max_concurrent === 'number');
            if (maxConcurrentEntry) {
              const campaignMaxConcurrent = maxConcurrentEntry.type === 'max_concurrent' ? maxConcurrentEntry.value : maxConcurrentEntry.max_concurrent;
              if (typeof campaignMaxConcurrent === 'number') {
                const campaignActiveCount = activeCountsByCampaign.get(task.campaignId) || 0;
                
                if (campaignActiveCount >= campaignMaxConcurrent && !['planning', 'executing', 'reviewing'].includes(task.status)) {
                  // Already at limit for this campaign, skip starting new work
                  continue;
                }
              }
            }
          }

          // Queued → planning (check drain gate, campaign/gate hold, dependencies and agent availability first)
          if (task.status === 'queued') {
            if (isDraining()) continue;
            const transientBackoffUntil = task.metadata?.planningTransientBackoffUntil;
            if (transientBackoffUntil) {
              const backoffMs = new Date(transientBackoffUntil).getTime();
              if (Number.isFinite(backoffMs) && Date.now() < backoffMs) continue;
            }
            if (task.campaignId && campaignManager?.getCampaign) {
              const camp = campaignManager.getCampaign(proj.id, task.campaignId);
              if (camp && (
                camp.status === 'paused' || camp.status === 'awaiting_approval' ||
                camp.status === 'retired' || camp.status === 'failed' || camp.status === 'completed'
              )) continue;
              if (task.milestoneId) {
                const ms = camp?.milestones?.find(m => m.id === task.milestoneId);
                if (ms?.requireApproval === true && ms.status !== 'active') continue;
              }
            }
            if (planningStarted >= MAX_PLANNING_PER_TICK) continue; // cap planners per tick
            if ((wipCount + planningStarted) >= maxWip) continue;  // WIP cap — finish before starting
            if (!taskDependenciesSatisfied(task, (depId) => taskManager.getTask(proj.id, depId))) {
              continue; // Still blocked by dependencies
            }
            // An operator requeue (queued) clears the parked marker so P0 is
            // re-run before planning; a hard stop re-adds it below.
            planningRetryDropped.delete(task.id);
            if (hardStopPlanningIfNoEligible(proj.id, task, task.channel)) continue;
            // Don't enter planning if no eligible planners can work — avoids burning retries
            // and prevents idle governors or pool-capped agents from causing queued->planning->queued thrash.
            if (countIdleEligiblePlanners(proj.id) <= 0) continue;
            // Stay queued while all eligible agent pools are in eviction cooldown.
            if (areAllEligibleAgentsPoolEvicted()) {
              log.debug('Heartbeat: deferring planning — all eligible agent pools in eviction cooldown', {
                projectId: proj.id,
                taskId: task.id,
              });
              continue;
            }
            // Stay queued — do not start another planner when this project is
            // already at its local-slot ceil and a peer is under its floor.
            // Does not mark failed and does not burn maxRequeues. planTask's
            // send/timeout path is not on this branch.
            if (!projectWithinLocalSlotShare(proj.id, slotDemandRosterForTick)) {
              log.debug('Heartbeat: deferring planning — project at local-slot share while a peer is under floor', {
                projectId: proj.id,
                taskId: task.id,
              });
              continue;
            }
            try {
              taskManager.updateTaskStatus(proj.id, task.id, 'planning', 'system', 'Heartbeat: starting planning');
              persistEscalationAcrossHop(proj.id, task.id);
              taskManager._saveWithRetry(proj.id, (d) => {
                const t = d.tasks.find(x => x.id === task.id);
                if (!t?.metadata?.hardStop) return d;
                const meta = { ...t.metadata };
                delete meta.hardStop;
                t.metadata = meta;
                return d;
              });
              if (task.campaignId) {
                activeCountsByCampaign.set(task.campaignId, (activeCountsByCampaign.get(task.campaignId) || 0) + 1);
              }
            } catch (transitionErr) {
              log.warn('Task status changed before planning could start', {
                taskId: task.id, project: proj.id, error: transitionErr.message,
              });
              continue;
            }
            // OTel: Create task lifecycle span under milestone span
            let taskSpan = null;
            let taskTraceContext = null;
            if (task.milestoneId && task.traceContext) {
              taskSpan = startSpan('task.lifecycle', {
                taskId: task.id,
                projectId: proj.id,
                status: 'planning',
                agentId: 'system',
                taskCategory: task.campaignId ? 'campaign' : 'project',
                success: false,
                durationMs: 0,
              }, task.traceContext);
              taskTraceContext = taskSpan.spanContext();
              // Store taskSpan in side-table Map so non-cloneable OTel Spans never attach to task objects
              taskSpans.set(task.id, taskSpan);
              // Persist traceContext on task for subtask spans
              // Use _saveWithRetry — TaskManager doesn't expose a bare _save.
              taskManager._saveWithRetry(proj.id, (d) => {
                const taskObj = d.tasks.find(t => t.id === task.id);
                if (taskObj) taskObj.traceContext = taskTraceContext;
                return d;
              });
            }
            const taskForPlan = task.project === proj.id ? task : { ...task, project: proj.id };
            planTask(taskForPlan, taskSpan).then(async (result) => {
              if (config.git.autoCommit) {
                const projectDir = stateManager.getProject(proj.id)?.projectDir;
                if (projectDir) {
                  const baseline = await captureGitBaseline(projectDir);
                  if (baseline !== null) {
                    taskManager.setGitBaseline(proj.id, task.id, baseline);
                  }
                }
              }
              // End task span if planning succeeds
              if (taskSpan && result) {
                addSpanEvent(taskSpan, 'task_planning_complete', { status: 'executing' });
                endTaskSpan(task.id, taskSpan, { success: true });
              }
            }).catch(err => {
              log.error('Background planTask failed', { taskId: task.id, error: err.message });
              // End task span if planning fails
              if (taskSpan) {
                addSpanEvent(taskSpan, 'task_planning_failed', { error: err.message });
                endTaskSpan(task.id, taskSpan, { success: false, error: err });
              }
            });
            planningStarted++;
            continue;
          }

          if (task.status === 'deferred') {
            continue;
          }

          // Failed → re-queue for retry, capped by config.tasks.maxRequeues.
          // Without the cap this loop requeued every failed task on every tick
          // forever — a task that cannot succeed burns escalated-complexity
          // dispatches indefinitely. requeueCount persists on the task so the
          // cap survives restarts.
          if (task.status === 'failed') {
            const allTerminal = task.subtasks?.every(s => ['done', 'failed', 'cancelled'].includes(s.status));
            if (allTerminal) {
              const growthThresholds = escalationPolicyForProject(proj.id);
              const maxRequeues = config.tasks?.maxRequeues ?? 3;
              // Top-level and metadata.escalation.requeueCount: the hop must
              // not reset the brake by dropping one of the two copies.
              const requeueCount = readRequeueCount(task);
              // Transient pool eviction cooldown: return to queued without burning
              // maxRequeues or setting requeueExhausted.
              if (isTaskEvictionCooldownFailure(proj.id, task)) {
                log.warn('Heartbeat: task failed due to pool eviction cooldown — requeueing without burning maxRequeues', {
                  taskId: task.id, projectId: proj.id, requeueCount, maxRequeues,
                });
                taskManager.updateTaskStatus(proj.id, task.id, 'queued', 'system', 'Planning deferred: pool in eviction cooldown');
                task.subtasks?.forEach(st => {
                  if (st.status === 'failed') {
                    taskManager.updateSubtask(proj.id, task.id, st.id, {
                      status: 'queued',
                      error: null,
                      assignee: null,
                      claimedUntil: null,
                      retryCount: 0,
                    }, 'system');
                  }
                });
                continue;
              }
              // Do not auto-requeue failed tasks straight into an active pool eviction cooldown.
              if (areAllEligibleAgentsPoolEvicted()) {
                log.debug('Heartbeat: deferring failed-task recovery — all eligible agent pools in eviction cooldown', {
                  taskId: task.id, projectId: proj.id, requeueCount, maxRequeues,
                });
                continue;
              }
              if (task.requeueExhausted || requeueCount >= maxRequeues) {
                if (!task.requeueExhausted || task.requeueCount !== requeueCount) {
                  taskManager._saveWithRetry(proj.id, (d) => {
                    const t = d.tasks.find(x => x.id === task.id);
                    if (t) {
                      t.requeueExhausted = true;
                      t.requeueCount = requeueCount;
                      restoreRequeueBrake(t, growthThresholds);
                      t.requeueCount = requeueCount;
                      t.updatedAt = new Date().toISOString();
                    }
                    return d;
                  });
                  log.warn('Heartbeat: failed task exhausted requeue budget — operator intervention required', {
                    taskId: task.id, projectId: proj.id, requeueCount, maxRequeues,
                  });
                  addMessage(proj.id, task.channel || 'general', 'System',
                    `⚠ Task **${task.title}** failed ${requeueCount + 1} time(s) and exhausted its automatic retry budget (maxRequeues=${maxRequeues}). It will not be retried automatically — cancel it or re-queue it manually.`);
                }
                continue;
              }
              // Audit logging: track failed task re-queue for data collection
              const failedSubtasks = task.subtasks?.filter(s => s.status === 'failed') || [];
              log.info('Heartbeat: re-queuing failed task', {
                taskId: task.id,
                projectId: proj.id,
                campaignId: task.campaignId,
                milestoneId: task.milestoneId,
                subtaskCount: task.subtasks?.length || 0,
                failedSubtaskCount: failedSubtasks.length,
                requeueCount: requeueCount + 1,
                maxRequeues,
                reason: 'All subtasks terminal — re-queued for retry',
              });
              taskManager.updateTaskStatus(proj.id, task.id, 'queued', 'system', `Failed task re-queued for retry (${requeueCount + 1}/${maxRequeues})`);
              taskManager._saveWithRetry(proj.id, (d) => {
                const t = d.tasks.find(x => x.id === task.id);
                if (t) {
                  t.requeueCount = requeueCount + 1;
                  // Review counters survive failed → queued. Subtask retryCount
                  // below is a different ladder and must not clear these.
                  const kept = preservedEscalationAcrossHop(t);
                  if (kept) {
                    t.reviewCycle = kept.reviewCycle;
                    const meta = t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata)
                      ? { ...t.metadata }
                      : {};
                    meta.escalation = { ...(meta.escalation && typeof meta.escalation === 'object' ? meta.escalation : {}), ...kept, requeueCount: requeueCount + 1 };
                    t.metadata = meta;
                  }
                  // Dual-write the brake and floor L3 when S4 is already set.
                  restoreRequeueBrake(t, growthThresholds);
                  t.requeueCount = requeueCount + 1;
                }
                return d;
              });
              // Reset subtask statuses so agents can pick them up. retryCount
              // resets too — a requeued task gets a fresh escalation ladder
              // instead of instantly re-exhausting MAX_ESCALATIONS.
              task.subtasks.forEach(st => {
                if (st.status === 'failed') {
                  taskManager.updateSubtask(proj.id, task.id, st.id, {
                    status: 'queued',
                    error: null,
                    assignee: null,
                    claimedUntil: null,
                    retryCount: 0,
                  }, 'system');
                }
              });
            }
            continue;
          }

          // Executing → pick up next subtask
          if (task.status === 'executing') {
            logHeartbeat(log, 'Heartbeat: checking executing task', { taskId: task.id, projectId: proj.id, subtaskCount: task.subtasks.length });
            // Stuck subtask detection is now handled by agentCookies.reconcile() at the
            // top of heartbeatTick — unified timeout: checks process liveness first, then
            // kills stuck processes + fails subtasks in one operation. No standalone timeout here.

            const execTaskSnapshot = cancelSubtasksBlockedByFailedDeps(proj.id, task.id) > 0
              ? (taskManager.getTask(proj.id, task.id) || task)
              : task;
            const hasActive = execTaskSnapshot.subtasks.some(s => s.status === 'claimed' || s.status === 'executing');
            // Heartbeat: maintenance only. Agent idle loops (10s) are the primary pickup path.
            // Heartbeat just catches tasks whose all subtasks finished but reviewTask was missed.
            if (!hasActive) {
              const isComplete = taskManager.isTaskComplete(proj.id, execTaskSnapshot.id);
              // debug, not info: repeats every 30s heartbeat for every task in
              // this state and was drowning the journal (#15). The transitions
              // below still log at info.
              log.debug('Heartbeat: executing task with no active subtasks', {
                taskId: execTaskSnapshot.id,
                projectId: proj.id,
                hasActive,
                isComplete,
                subtaskCount: execTaskSnapshot.subtasks.length,
                subtaskStatuses: execTaskSnapshot.subtasks.map(s => ({ id: s.id, status: s.status })),
              });
              if (isComplete && !auditTasksInFlight.has(execTaskSnapshot.id)) {
                log.info('Heartbeat: transitioning task to reviewing', { taskId: execTaskSnapshot.id, projectId: proj.id });
                taskManager.updateTaskStatus(proj.id, execTaskSnapshot.id, 'reviewing', 'system', 'All subtasks finished');
                // Clear reworkInProgress flag when transitioning back to reviewing after fix cycle
                taskManager._saveWithRetry(proj.id, (d) => {
                  const taskObj = d.tasks.find(t => t.id === execTaskSnapshot.id);
                  if (taskObj) {
                    taskObj.reworkInProgress = false;
                    taskObj.updatedAt = new Date().toISOString();
                  }
                  return d;
                });
                // OTel: Add task status change event if task span exists
                const reviewingTaskSpan = taskSpans.get(execTaskSnapshot.id);
                if (execTaskSnapshot.traceContext && reviewingTaskSpan) {
                  addSpanEvent(reviewingTaskSpan, 'task_status_change', { from: 'executing', to: 'reviewing' });
                }
                const refreshedForReview = taskManager.getTask(proj.id, execTaskSnapshot.id) || execTaskSnapshot;
                reviewTask(refreshedForReview).catch(err => log.error('Background reviewTask failed', { taskId: execTaskSnapshot.id, error: err.message }));
              } else if (isComplete && auditTasksInFlight.has(execTaskSnapshot.id)) {
                log.info('Heartbeat: review already in flight, skipping duplicate dispatch', { taskId: execTaskSnapshot.id, projectId: proj.id });
              } else if (!isComplete) {
                const hasQueued = execTaskSnapshot.subtasks.some(s => s.status === 'queued');
                if (hasQueued) {
                  // Bug #23 backstop: a shell-requiring reviewer subtask with no shell-capable
                  // claimant is never pulled. Park it for the operator instead of logging
                  // "relying on agent pull" every tick for hours.
                  if (hardStopIfShellReviewersExhausted(proj.id, task, task.channel)) continue;
                  // Keep role-pause tracking symmetric with the resume check at
                  // the top of the heartbeat. Dispatch remains pull-based, but
                  // operators still need to know when every agent capable of a
                  // queued role is unavailable.
                  if (isRolePaused && markRolePaused && getPausedRoles) {
                    const queuedRoles = new Set(task.subtasks
                      .filter(s => s.status === 'queued')
                      .map(s => s.suggestedRole || s.role)
                      .filter(Boolean));
                    for (const role of queuedRoles) {
                      if (isRolePaused(role, busyAgents) && !getPausedRoles().has(role)) {
                        markRolePaused(role);
                        if (eventBus) {
                          eventBus.emit('task_queue:role_paused', {
                            role,
                            reason: 'all_agents_unavailable',
                            pausedAt: new Date().toISOString(),
                          }).catch(err => log.warn('EventBus emission failed', {
                            event: 'task_queue:role_paused', error: err.message,
                          }));
                        }
                      }
                    }
                  }
                  // Force-dispatch helper `executeNextSubtask` was removed
                  // upstream; agents' pull-model (seekAndExecute, called
                  // every 10s per agent in the idle loop) is responsible
                  // for picking these up. If they don't, the issue is
                  // upstream (eligibility/permission) — fix there, not by
                  // bypassing the pull.
                  log.info('Heartbeat: executing task has queued subtasks — relying on agent pull', { taskId: task.id, projectId: proj.id });
                }
              }
            }
            // Executing tasks don't count toward planning cap — no cap on executing dispatch
            continue;
          }

          // Sleeping (daemon) → check if sleep elapsed, then wake up
          if (task.status === 'sleeping' && task.type === 'daemon') {
            if (taskManager.isDaemonReady(proj.id, task.id)) {
              // Reset daily spend if day boundary passed
              taskManager.resetDailySpendIfNeeded(proj.id, task.id);

              // Optional zero-token preflight checkCmd (requires explicit config.tasks.daemon.allowCheckCmd
              // and a real proj.projectDir — never runs in control-plane PROJECT_DIR, runs async with
              // scrubbed env, fails open on timeout/ENOENT, and persists sleepUntil cleanly).
              const checkCmd = task.daemon?.checkCmd;
              if (config.tasks.daemon?.allowCheckCmd === true && typeof checkCmd === 'string' && checkCmd.trim() && proj.projectDir) {
                const execFileAsync = promisify(execFile);
                let hasWork = true;
                try {
                  await execFileAsync('bash', ['-c', checkCmd], {
                    cwd: proj.projectDir,
                    timeout: 15_000,
                    maxBuffer: 512 * 1024,
                    env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || '/tmp', LANG: 'C.UTF-8' },
                    killSignal: 'SIGKILL',
                  });
                } catch (err) {
                  // Exit code 1..255 means command ran cleanly and signalled "no work";
                  // ENOENT / timeout / killed signal fails OPEN with warning so a broken checkCmd never silently starves the daemon.
                  if (typeof err?.code === 'number' && err.code > 0 && !err.killed) {
                    hasWork = false;
                  } else {
                    log.warn('Daemon checkCmd errored/timed out — failing open to wake cycle', {
                      projectId: proj.id, taskId: task.id, error: err?.message || String(err),
                    });
                    hasWork = true;
                  }
                }
                if (!hasWork) {
                  const sleepMs = task.daemon?.sleepIntervalMs || config.tasks.daemon.defaultSleepMs || 3_600_000;
                  const nextWake = new Date(Date.now() + sleepMs).toISOString();
                  try {
                    taskManager._saveWithRetry?.(proj.id, (d) => {
                      const t = d.tasks.find(x => x.id === task.id);
                      if (t && t.daemon) {
                        t.daemon.sleepUntil = nextWake;
                        t.daemon.lastSkippedAt = new Date().toISOString();
                      }
                      return d;
                    });
                  } catch (saveErr) {
                    log.warn('Daemon checkCmd failed to persist sleepUntil', { projectId: proj.id, taskId: task.id, error: saveErr.message });
                  }
                  log.info('Daemon checkCmd exited non-zero — skipping cycle with 0 tokens', {
                    projectId: proj.id, taskId: task.id, nextWake,
                  });
                  continue;
                }
              }

              if (isDraining()) continue;
              const cycleCount = task.daemon?.cycleCount || 0;
              const rePlanInterval = config.tasks.daemon.rePlanInterval;

              if (taskManager.daemonNeedsReplan(proj.id, task.id, rePlanInterval)) {
                taskManager.updateTaskStatus(proj.id, task.id, 'planning', 'system',
                  `Daemon waking up — re-planning (every ${rePlanInterval} cycles)`);
                addMessage(proj.id, task.channel, 'System',
                  `Daemon "${task.title}" waking up for cycle ${cycleCount + 1}. Re-planning...`, 'system');
                const daemonTaskForPlan = task.project === proj.id ? task : { ...task, project: proj.id };
                planTask(daemonTaskForPlan).catch(err => log.error('Background daemon planTask failed', { taskId: task.id, error: err.message }));
              } else {
                taskManager.updateTaskStatus(proj.id, task.id, 'executing', 'system',
                  `Daemon waking up — cycle ${cycleCount + 1}`);
                addMessage(proj.id, task.channel, 'System',
                  `Daemon "${task.title}" waking up for cycle ${cycleCount + 1}. Executing...`, 'system');
                // Agents will pick up the daemon's subtasks on their next idle poll (within 10s).
              }
            }
            // Don't break — sleeping daemons shouldn't block other tasks
            continue;
          }

          // Planning → re-plan/retry. Includes tasks with zero subtasks so failed decomposition
          // attempts cannot leave tasks permanently stuck in planning.
          if (task.status === 'planning') {
            if (planningRetryDropped.has(task.id) || task.metadata?.hardStop) {
              continue;
            }
            if (hardStopPlanningIfNoEligible(proj.id, task, task.channel)) continue;
            const updatedAtMs = task.updatedAt ? new Date(task.updatedAt).getTime() : 0;
            const planningAgeMs = updatedAtMs > 0 ? (Date.now() - updatedAtMs) : Infinity;
            const inFlight = planningTasksInFlight.has(task.id);
            const hasSubtasks = Array.isArray(task.subtasks) && task.subtasks.length > 0;

            // Keep current in-flight attempt if it is still within timeout budget.
            if (inFlight && Number.isFinite(planningAgeMs) && planningAgeMs < planningStaleMs) {
              continue;
            }

            // If an in-flight marker outlives the planning timeout, clear it and retry.
            if (inFlight) {
              planningTasksInFlight.delete(task.id);
              log.warn('Planning task exceeded stale timeout — clearing in-flight marker', {
                taskId: task.id,
                projectId: proj.id,
                planningAgeMs,
                planningStaleMs,
                hadSubtasks: hasSubtasks,
              });
            }

            if (isDraining()) continue;
            const replanTask = task.project === proj.id ? task : { ...task, project: proj.id };
            planTask(replanTask).catch(err => log.error('Background re-planTask failed', { taskId: task.id, error: err.message }));
            continue;
          }
        }

        // Idle kick: if there's no runnable work but failed/deferred tasks remain,
        // trigger strategist now instead of waiting for the 5-minute strategist loop.
        if (strategistEvaluate && !isDraining()) {
          const hasRunnable = tasks.some(t => ['queued', 'planning', 'executing', 'reviewing', 'sleeping'].includes(t.status));
          const hasBlockedRetryWork = tasks.some(t => t.status === 'failed' || t.status === 'deferred');
          if (!hasRunnable && hasBlockedRetryWork) {
            const now = Date.now();
            const lastKick = idleStrategistKickAt.get(proj.id) || 0;
            if ((now - lastKick) >= IDLE_STRATEGIST_KICK_THROTTLE_MS) {
              const activeCampaigns = campaignManager.listCampaigns(proj.id, 'active');
              if (activeCampaigns.length > 0) {
                idleStrategistKickAt.set(proj.id, now);
                log.info('Idle queue detected — triggering immediate strategist evaluation', {
                  projectId: proj.id,
                  activeCampaigns: activeCampaigns.length,
                  throttleMs: IDLE_STRATEGIST_KICK_THROTTLE_MS,
                  failed: tasks.filter(t => t.status === 'failed').length,
                  deferred: tasks.filter(t => t.status === 'deferred').length,
                });
                for (const campaign of activeCampaigns) {
                  strategistEvaluate(proj.id, campaign.id).catch(err => {
                    log.error('Idle-triggered strategist evaluation failed', {
                      projectId: proj.id,
                      campaignId: campaign.id,
                      error: err.message,
                    });
                  });
                }
              }
            }
          } else if (hasRunnable) {
            idleStrategistKickAt.delete(proj.id);
          }
        }
      }

      // Cross-project pattern scan (runs at most once every 4 hours)
      if (Date.now() - lastPatternScanAt >= PATTERN_SCAN_COOLDOWN_MS) {
        try {
          const synapseDir = join(PROJECT_DIR, '.synapse');
          const normalizedData = loadAllProjects(synapseDir);
          
          // detectPatterns persists findings to anomaly-alerts.jsonl internally
          const { findings } = detectPatterns(normalizedData);

          lastPatternScanAt = Date.now();
          
          if (findings && findings.length > 0) {
            log.info('Cross-project pattern scan completed', {
              projectId: '_global',
              findingsCount: findings.length,
              lastScanAt: new Date(lastPatternScanAt).toISOString(),
            });
          }
        } catch (err) {
          log.error('Pattern scan failed', { error: err.message });
          // Update timestamp even on failure to prevent retry loops
          lastPatternScanAt = Date.now();
        }
      }

      // ─── Scheduled Report Generation ──────────────────────────────────
      // Check for due scheduled reports and trigger generation.
      // Stateless: no new intervals, just checks on existing heartbeat tick.
      if (scheduledReportStore && timelineStore) {
        try {
          const nowTs = Date.now();
          const dueSchedules = scheduledReportStore.getNextDueSchedules(nowTs);

          if (dueSchedules.length > 0) {
            log.info('Processing due scheduled reports', {
              count: dueSchedules.length,
              scheduleIds: dueSchedules.map(s => s.id),
            });

            for (const schedule of dueSchedules) {
              try {
                // Generate report asynchronously (don't block heartbeat)
                generateScheduledReport({
                  schedule,
                  scheduledReportStore,
                  timelineStore,
                  log,
                }).then(() => {
                  log.info('Scheduled report generated successfully', {
                    scheduleId: schedule.id,
                    format: schedule.format,
                    template: schedule.template,
                  });
                }).catch(err => {
                  log.error('Scheduled report generation failed', {
                    scheduleId: schedule.id,
                    error: err.message,
                    stack: err.stack,
                  });
                });
              } catch (err) {
                log.error('Failed to start scheduled report generation', {
                  scheduleId: schedule.id,
                  error: err.message,
                });
              }
            }
          }
        } catch (err) {
          log.error('Scheduled report check failed', { error: err.message });
        }
      }
    } catch (err) {
      log.error('Heartbeat error', { error: err.message });
    } finally {
      heartbeatRunning = false;
      logHeartbeat(log, "Heartbeat tick end", { durationMs: Date.now() - tickStart });
      lastHeartbeatCompleted = Date.now();
      if (planningWakePending && !isDraining()) {
        planningWakePending = false;
        schedulePlanningWakeTimer();
      }
    }
  }

  /**
   * Check if a task's executing/claimed subtasks already had their work committed
   * by comparing current git status against the task's baseline snapshot.
   * Returns: true = new uncommitted changes exist (requeue needed),
   *          false = no new changes (work was committed, mark done),
   *          null = check unavailable (no baseline, not a git repo, or fast mode).
   */
  function inspectWorktreeChanges(projectDir, worktreePath, baseSha = null) {
    if (!worktreePath || !existsSync(worktreePath)) {
      return { exists: false, isDirty: false, hasCommitsAhead: false, checkFailed: false, headSha: null, effectiveBaseSha: baseSha || null };
    }
    try {
      const status = execFileSync('git', ['status', '--porcelain'], {
        cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      });
      const isDirty = Boolean(status && status.trim().length > 0);
      let headSha = null;
      try {
        headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        }).trim() || null;
      } catch {
        return { exists: true, isDirty, hasCommitsAhead: false, checkFailed: true, headSha: null, effectiveBaseSha: baseSha || null };
      }

      let effectiveBaseSha = baseSha || null;
      if (!effectiveBaseSha && projectDir && existsSync(projectDir)) {
        try {
          effectiveBaseSha = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
          }).trim() || null;
        } catch {
          effectiveBaseSha = null;
        }
      }

      let hasCommitsAhead = false;
      if (effectiveBaseSha && headSha) {
        if (effectiveBaseSha !== headSha) {
          try {
            const aheadRaw = execFileSync('git', ['rev-list', '--count', `${effectiveBaseSha}..${headSha}`], {
              cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
            }).trim();
            hasCommitsAhead = Number(aheadRaw) > 0;
          } catch {
            // If ancestry cannot be verified, fail closed and preserve rather than discarding.
            return { exists: true, isDirty, hasCommitsAhead: true, checkFailed: true, headSha, effectiveBaseSha };
          }
        }
      } else if (!effectiveBaseSha && headSha) {
        // Without any base SHA we cannot prove 0 commits ahead — fail closed to salvage.
        return { exists: true, isDirty, hasCommitsAhead: true, checkFailed: false, headSha, effectiveBaseSha: null };
      }

      return { exists: true, isDirty, hasCommitsAhead, checkFailed: false, headSha, effectiveBaseSha };
    } catch {
      return { exists: true, isDirty: false, hasCommitsAhead: false, checkFailed: true, headSha: null, effectiveBaseSha: baseSha || null };
    }
  }

  function salvageOrRetainWorktree({
    projectDir,
    subtaskId,
    attemptId = null,
    worktreePath = null,
    subtaskBranch = null,
    baseSha = null,
    dirName = null,
    retainReason = 'orphan_salvage_exception',
    logLabel = 'orphaned',
  }) {
    if (!projectDir || (!worktreePath && !subtaskBranch)) {
      return { salvage: null, retainWorktree: false, retainBranch: false, wtState: null };
    }
    const wtState = inspectWorktreeChanges(projectDir, worktreePath, baseSha);
    let salvage = null;
    let retainWorktree = false;
    let retainBranch = false;

    if (wtState.exists && (wtState.isDirty || wtState.hasCommitsAhead || wtState.checkFailed)) {
      try {
        salvage = preserveTimeoutWorktreeFn({
          projectDir,
          worktreePath,
          subtaskBranch,
          baseSha: wtState.effectiveBaseSha || baseSha,
          subtaskId,
          dirName: dirName || config.worktrees?.dirName || '.synapse-worktrees',
        });
        retainWorktree = Boolean(salvage?.mustRetainWorktree);
        retainBranch = Boolean(salvage?.mustRetainBranch);
        let changedFiles = [];
        if (salvage?.headSha && (wtState.effectiveBaseSha || baseSha)) {
          const diffBase = wtState.effectiveBaseSha || baseSha;
          try {
            changedFiles = execFileSync('git', ['diff', '--name-only', `${diffBase}..${salvage.headSha}`], {
              cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
            }).split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 50);
          } catch { changedFiles = []; }
        }
        salvage = { ...salvage, changedFiles };
        if (salvage.preserved) {
          log.info(`Salvaged ${logLabel} worktree edits/commits before recovery requeue`, {
            projectDir, subtaskId, attemptId,
            preservationBranch: salvage.preservationBranch,
            headSha: salvage.headSha,
            salvagedUncommitted: salvage.salvagedUncommitted,
          });
        } else if (retainWorktree || retainBranch) {
          log.warn(`Retaining ${logLabel} worktree/branch fail-closed after incomplete salvage`, {
            projectDir, subtaskId, attemptId,
            mustRetainWorktree: retainWorktree,
            mustRetainBranch: retainBranch,
            blockedPaths: salvage.blockedPaths || [],
          });
        }
      } catch (salvErr) {
        retainWorktree = true;
        retainBranch = true;
        recordRetainedWorktree({
          projectDir,
          worktreePath,
          assignedBranch: subtaskBranch,
          reason: retainReason,
        });
        log.warn(`Failed to salvage ${logLabel} worktree — retaining fail-closed`, {
          projectDir, subtaskId, attemptId, error: salvErr.message,
        });
        salvage = {
          preserved: false,
          salvagedUncommitted: false,
          headSha: wtState.headSha || null,
          preservationBranch: null,
          mustRetainWorktree: true,
          mustRetainBranch: Boolean(subtaskBranch),
          blockedPaths: [],
          changedFiles: [],
        };
      }
    }

    return { salvage, retainWorktree, retainBranch, wtState };
  }

  function buildSalvageResumeMeta(subtask, salvage, extraMeta = {}, { clearWorktreeOnNoSalvage = false } = {}) {
    const origWorktreePath = extraMeta.worktreePath !== undefined ? extraMeta.worktreePath : (subtask?.meta?.worktreePath || null);
    const origSubtaskBranch = extraMeta.subtaskBranch !== undefined ? extraMeta.subtaskBranch : (subtask?.meta?.subtaskBranch || null);
    const keepWorktree = salvage ? Boolean(salvage.mustRetainWorktree) : !clearWorktreeOnNoSalvage;
    const keepBranch = salvage ? Boolean(salvage.mustRetainBranch) : !clearWorktreeOnNoSalvage;
    return {
      resumeBranch: salvage?.preservationBranch
        || (salvage?.mustRetainBranch ? origSubtaskBranch : null)
        || extraMeta.resumeBranch
        || subtask?.meta?.resumeBranch
        || null,
      resumeHeadSha: salvage?.headSha || extraMeta.resumeHeadSha || subtask?.meta?.resumeHeadSha || null,
      ...(extraMeta.resumeOrigBaseSha ? { resumeOrigBaseSha: extraMeta.resumeOrigBaseSha } : {}),
      resumeCause: extraMeta.resumeCause || null,
      resumeChangedFiles: Array.isArray(salvage?.changedFiles) && salvage.changedFiles.length > 0
        ? salvage.changedFiles
        : (Array.isArray(extraMeta.resumeChangedFiles) ? extraMeta.resumeChangedFiles : (subtask?.meta?.resumeChangedFiles || [])),
      resumeSessionId: extraMeta.resumeSessionId !== undefined
        ? extraMeta.resumeSessionId
        : (subtask?.meta?.resumeSessionId || subtask?.meta?.sessionId || null),
      interruptedAt: extraMeta.interruptedAt !== undefined
        ? extraMeta.interruptedAt
        : (subtask?.meta?.interruptedAt || new Date().toISOString()),
      interruptedByShutdown: extraMeta.interruptedByShutdown !== undefined
        ? Boolean(extraMeta.interruptedByShutdown)
        : Boolean(subtask?.meta?.interruptedByShutdown),
      worktreePath: keepWorktree ? origWorktreePath : null,
      subtaskBranch: keepBranch ? origSubtaskBranch : null,
      attemptId: null,
      fenceToken: null,
    };
  }

  function applyNonPunitiveSubtaskRequeue(projectId, taskId, subtaskId, subtask, resumeMeta = {}) {
    const mergedMeta = {
      ...(subtask?.meta || {}),
      ...resumeMeta,
      attemptId: null,
      fenceToken: null,
      worktreePath: resumeMeta.worktreePath !== undefined ? resumeMeta.worktreePath : null,
      subtaskBranch: resumeMeta.subtaskBranch !== undefined ? resumeMeta.subtaskBranch : null,
    };
    if (typeof taskManager.requeueInterruptedSubtask === 'function') {
      return taskManager.requeueInterruptedSubtask(projectId, taskId, subtaskId, mergedMeta);
    }
    // Fallback when taskManager.requeueInterruptedSubtask is unavailable:
    // enforce terminal/stale/fence guards and the same crash/restart resume-loop
    // caps without incrementing retryCount, failing verbatim subtasks, or
    // recording provider failure penalties.
    const readTask = typeof taskManager.getTaskReadOnly === 'function'
      ? taskManager.getTaskReadOnly.bind(taskManager)
      : (typeof taskManager.getTask === 'function' ? taskManager.getTask.bind(taskManager) : null);
    const liveTask = readTask ? readTask(projectId, taskId) : null;
    if (readTask && !liveTask) {
      return { outcome: 'missing', requeued: false, parked: false, fallback: true };
    }
    if (liveTask && TERMINAL_TASK_STATUSES.has(liveTask.status)) {
      return { outcome: 'terminal', requeued: false, parked: false, taskStatus: liveTask.status, fallback: true };
    }
    const liveSubtask = liveTask ? (liveTask.subtasks || []).find(s => s.id === subtaskId) : subtask;
    if (liveTask && !liveSubtask) {
      return { outcome: 'missing', requeued: false, parked: false, taskStatus: liveTask.status, fallback: true };
    }
    if (liveSubtask && liveSubtask.status && liveSubtask.status !== 'executing' && liveSubtask.status !== 'claimed') {
      return {
        outcome: 'stale',
        requeued: false,
        parked: false,
        subtaskStatus: liveSubtask.status,
        taskStatus: liveTask?.status ?? null,
        fallback: true,
      };
    }
    if (
      liveSubtask && (
        (mergedMeta.expectedAttemptId !== undefined && liveSubtask.meta?.attemptId !== mergedMeta.expectedAttemptId)
        || (mergedMeta.expectedFenceToken !== undefined && liveSubtask.meta?.fenceToken !== mergedMeta.expectedFenceToken)
        || (mergedMeta.expectedAssignee !== undefined && liveSubtask.assignee !== mergedMeta.expectedAssignee)
        || (mergedMeta.expectedClaimedAt !== undefined && liveSubtask.claimedAt !== mergedMeta.expectedClaimedAt)
      )
    ) {
      return {
        outcome: 'stale',
        requeued: false,
        parked: false,
        subtaskStatus: liveSubtask.status ?? null,
        taskStatus: liveTask?.status ?? null,
        fallback: true,
      };
    }

    const nowMs = Number.isFinite(mergedMeta.nowMs) ? mergedMeta.nowMs : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const prevMeta = liveSubtask?.meta && typeof liveSubtask.meta === 'object' ? liveSubtask.meta : {};
    const isRestart = mergedMeta.kind === 'restart'
      || (mergedMeta.kind !== 'crash' && (mergedMeta.interruptedByShutdown ?? prevMeta.interruptedByShutdown) === true);
    const prevCrashCount = Number.isInteger(prevMeta.crashResumeCount) && prevMeta.crashResumeCount >= 0
      ? prevMeta.crashResumeCount
      : 0;
    const prevRestartCount = Number.isInteger(prevMeta.restartResumeCount) && prevMeta.restartResumeCount >= 0
      ? prevMeta.restartResumeCount
      : 0;
    const windowStartMs = nowMs - RESTART_RESUME_WINDOW_MS;
    const recentRestartTimestamps = (Array.isArray(prevMeta.restartResumeTimestamps) ? prevMeta.restartResumeTimestamps : [])
      .map((ts) => (typeof ts === 'number' ? ts : Date.parse(ts)))
      .filter((ms) => Number.isFinite(ms) && ms >= windowStartMs)
      .map((ms) => new Date(ms).toISOString());

    let parkReason = null;
    let nextCrashCount = prevCrashCount;
    let nextRestartCount = prevRestartCount;
    let nextRestartTimestamps = recentRestartTimestamps;
    if (isRestart) {
      if (prevRestartCount >= RESTART_RESUME_CAP) {
        parkReason = 'restart_resume_cap_exceeded';
      } else if (recentRestartTimestamps.length >= RESTART_RESUME_WINDOW_CAP) {
        parkReason = 'restart_resume_window_exceeded';
      } else {
        nextRestartCount = prevRestartCount + 1;
        nextRestartTimestamps = [...recentRestartTimestamps, nowIso];
      }
    } else if (prevCrashCount >= CRASH_RESUME_CAP) {
      parkReason = 'crash_resume_cap_exceeded';
    } else {
      nextCrashCount = prevCrashCount + 1;
    }

    const nextMeta = { ...prevMeta, ...mergedMeta };
    delete nextMeta.expectedAttemptId;
    delete nextMeta.expectedFenceToken;
    delete nextMeta.expectedAssignee;
    delete nextMeta.expectedClaimedAt;
    delete nextMeta.nowMs;
    nextMeta.attemptId = null;
    nextMeta.fenceToken = null;
    nextMeta.interruptedAt = mergedMeta.interruptedAt !== undefined ? mergedMeta.interruptedAt : nowIso;
    nextMeta.interruptedByShutdown = isRestart;
    nextMeta.crashResumeCount = nextCrashCount;
    nextMeta.restartResumeCount = nextRestartCount;
    nextMeta.restartResumeTimestamps = nextRestartTimestamps;

    if (parkReason) {
      nextMeta.parkReason = parkReason;
      const parkError = parkReason === 'crash_resume_cap_exceeded'
        ? `Parked in awaiting_operator: crash resume cap (${CRASH_RESUME_CAP}) exceeded`
        : parkReason === 'restart_resume_cap_exceeded'
          ? `Parked in awaiting_operator: restart resume cap (${RESTART_RESUME_CAP}) exceeded`
          : `Parked in awaiting_operator: restart resume rate cap (${RESTART_RESUME_WINDOW_CAP} in 30m) exceeded`;
      let outcome = null;
      if (typeof taskManager._saveWithRetry === 'function') {
        taskManager._saveWithRetry(projectId, (d) => {
          const t = d.tasks.find(x => x.id === taskId);
          if (!t) { outcome = { outcome: 'missing', requeued: false, parked: false, fallback: true }; return d; }
          if (TERMINAL_TASK_STATUSES.has(t.status)) {
            outcome = { outcome: 'terminal', requeued: false, parked: false, taskStatus: t.status, fallback: true };
            return d;
          }
          const st = (t.subtasks || []).find(s => s.id === subtaskId);
          if (!st) {
            outcome = { outcome: 'missing', requeued: false, parked: false, taskStatus: t.status, fallback: true };
            return d;
          }
          if (
            (st.status !== 'executing' && st.status !== 'claimed')
            || (mergedMeta.expectedAttemptId !== undefined && st.meta?.attemptId !== mergedMeta.expectedAttemptId)
            || (mergedMeta.expectedFenceToken !== undefined && st.meta?.fenceToken !== mergedMeta.expectedFenceToken)
            || (mergedMeta.expectedAssignee !== undefined && st.assignee !== mergedMeta.expectedAssignee)
            || (mergedMeta.expectedClaimedAt !== undefined && st.claimedAt !== mergedMeta.expectedClaimedAt)
          ) {
            outcome = { outcome: 'stale', requeued: false, parked: false, subtaskStatus: st.status, taskStatus: t.status, fallback: true };
            return d;
          }
          const priorTaskStatus = t.status;
          st.assignee = null;
          st.claimedUntil = null;
          st.completedAt = null;
          delete st.claimedAt;
          delete st.claimedBy;
          st.status = 'awaiting_operator';
          st.error = parkError;
          st.meta = nextMeta;
          st.updatedAt = nowIso;
          t.status = 'awaiting_operator';
          t.completedAt = null;
          t.updatedAt = nowIso;
          t.metadata = {
            ...(t.metadata && typeof t.metadata === 'object' && !Array.isArray(t.metadata) ? t.metadata : {}),
            hardStop: {
              reason: parkReason,
              fromStatus: priorTaskStatus,
              subtaskId,
              crashResumeCount: nextCrashCount,
              restartResumeCount: nextRestartCount,
              restartResumeTimestamps: nextRestartTimestamps,
              interruptedAt: nextMeta.interruptedAt,
              interruptedByShutdown: isRestart,
              parkedAt: nowIso,
            },
          };
          return d;
        });
        if (outcome) return outcome;
      } else {
        taskManager.updateSubtask(projectId, taskId, subtaskId, {
          status: 'awaiting_operator',
          assignee: null,
          error: parkError,
          meta: nextMeta,
        }, 'system');
      }
      return {
        outcome: 'parked',
        requeued: false,
        parked: true,
        kind: isRestart ? 'restart' : 'crash',
        reason: parkReason,
        crashResumeCount: nextCrashCount,
        restartResumeCount: nextRestartCount,
        restartResumeTimestamps: nextRestartTimestamps,
        subtaskStatus: 'awaiting_operator',
        taskStatus: 'awaiting_operator',
        fallback: true,
      };
    }

    taskManager.updateSubtask(projectId, taskId, subtaskId, {
      status: 'queued',
      assignee: null,
      meta: nextMeta,
    }, 'system');
    return {
      outcome: 'requeued',
      requeued: true,
      parked: false,
      kind: isRestart ? 'restart' : 'crash',
      reason: null,
      crashResumeCount: nextCrashCount,
      restartResumeCount: nextRestartCount,
      restartResumeTimestamps: nextRestartTimestamps,
      subtaskStatus: 'queued',
      taskStatus: liveTask?.status ?? null,
      fallback: true,
    };
  }

  function handleNonPunitiveIntegrationBlock({
    projectId,
    taskId,
    subtask,
    agentId,
    channelId,
    attemptId,
    wtIntegration,
    contextLabel = '',
  }) {
    const isConflict = Boolean(wtIntegration.conflict);
    const preserved = wtIntegration.preserved === true;
    const preservationBranch = wtIntegration.preservationBranch || null;
    const preservationSha = wtIntegration.preparedCommitSha || wtIntegration.headSha || null;
    const preservedFiles = Array.isArray(wtIntegration.changedFiles) && wtIntegration.changedFiles.length
      ? wtIntegration.changedFiles.slice(0, 50)
      : null;

    const recoveryMeta = {
      ...(preservationBranch ? { lastPreservationBranch: preservationBranch } : {}),
      ...(preservationSha ? { lastPreservationSha: preservationSha } : {}),
      ...(preservedFiles ? { lastPreservedFiles: preservedFiles } : {}),
      mergeConflict: isConflict,
    };

    const suffix = contextLabel ? ` ${contextLabel}` : '';
    const logPayload = {
      projectId,
      taskId,
      subtaskId: subtask.id,
      agentId,
      error: wtIntegration.error,
      headSha: preservationSha,
      ...(wtIntegration.actualBranch ? { actualBranch: wtIntegration.actualBranch } : {}),
      ...(wtIntegration.expectedBranch ? { expectedBranch: wtIntegration.expectedBranch } : {}),
      conflict: isConflict,
      branchDrift: Boolean(wtIntegration.branchDrift),
      preserved,
      preservationBranch,
    };

    if (isConflict) {
      log.warn(preserved
        ? `Merge conflict during worktree integration${suffix} — commits preserved, requeueing non-punitively`
        : `Merge conflict during worktree integration${suffix} — preservation pin failed (preserved: false), retaining worktree`,
        logPayload);
    } else {
      log.error(preserved
        ? `Worktree branch drift${suffix} — commits preserved, integration skipped`
        : `Worktree branch drift${suffix} — preservation pin failed (preserved: false), integration skipped`,
        logPayload);
    }

    addMessage(projectId, channelId, 'System',
      `Subtask blocked${suffix}: ${wtIntegration.error}`, 'system');
    executionContract.finishAttempt(attemptId, isConflict ? 'merge_conflict' : 'branch_drift');
    try {
      // Persist preservation metadata before requeueInterruptedSubtask,
      // which only merges its own resume* keys onto prevMeta.
      taskManager.updateSubtask(projectId, taskId, subtask.id, {
        meta: recoveryMeta,
        error: wtIntegration.error,
      }, 'system');
    } catch { /* non-blocking metadata persistence */ }
    applyNonPunitiveSubtaskRequeue(projectId, taskId, subtask.id, subtask, recoveryMeta);
    return {
      retainWorktree: !preserved,
      retainSubtaskBranch: !preserved,
    };
  }

  function checkGitDedup(task, projectId) {
    if (config.recovery.mode !== 'safe') return null;
    if (task.gitBaseline == null) return null;

    const project = stateManager.getProject(projectId);
    const projectDir = project?.projectDir;
    if (!projectDir) return null;

    // Isolated git worktrees leave the base checkout clean while work lives on
    // subtask branches/worktrees. Disable base-checkout git dedup so unfinished
    // work is never falsely marked done on restart.
    const hasIsolatedSubtaskWorktree = (task.subtasks || []).some(st =>
      Boolean(
        st?.meta?.worktreePath
        || st?.meta?.subtaskBranch
        || st?.meta?.resumeBranch
        || st?.meta?.resumeHeadSha
      )
    );
    if (
      hasIsolatedSubtaskWorktree
      || task?.meta?.worktreePath
      || task?.meta?.subtaskBranch
      || isWorktreeIsolationActiveForProject({
        projectDir,
        repoConfig: project?.repoConfig || null,
        worktreesConfig: config.worktrees || null,
      })
    ) {
      return null;
    }

    try {
      const currentStatus = execSync('git status --porcelain', {
        cwd: projectDir,
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim();

      const baselineLines = new Set(
        (task.gitBaseline || '').split('\n').filter(Boolean)
      );
      const currentLines = currentStatus.split('\n').filter(Boolean);
      const newChanges = currentLines.filter(line => !baselineLines.has(line));
      return newChanges.length > 0;
    } catch {
      log.warn('Git dedup check failed, falling back to requeue', { taskId: task.id, projectId });
      return null;
    }
  }

  function readRestartHandoffData(explicitHandoff) {
    if (explicitHandoff !== undefined) return explicitHandoff;
    if (readRestartHandoffDep) {
      try {
        const res = readRestartHandoffDep(recoveryBaseDir);
        if (res !== undefined) return res;
      } catch (err) {
        log.warn('Failed to read restart handoff via injected reader', { error: err.message });
        return null;
      }
    }
    if (!recoveryBaseDir) return null;
    const handoffPath = join(recoveryBaseDir, '.synapse', 'restart-handoff.json');
    if (!existsSync(handoffPath)) return null;
    try {
      return JSON.parse(readFileSync(handoffPath, 'utf8'));
    } catch (err) {
      log.warn('Failed to parse restart-handoff.json (non-fatal)', { path: handoffPath, error: err.message });
      return null;
    }
  }

  function clearRestartHandoffData() {
    if (clearRestartHandoffDep) {
      try {
        clearRestartHandoffDep(recoveryBaseDir);
        return;
      } catch (err) {
        log.warn('Failed to clear restart handoff via injected clearer', { error: err.message });
      }
    }
    if (!recoveryBaseDir) return;
    const handoffPath = join(recoveryBaseDir, '.synapse', 'restart-handoff.json');
    try {
      if (existsSync(handoffPath)) unlinkSync(handoffPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        log.warn('Failed to remove restart-handoff.json (non-fatal)', { path: handoffPath, error: err.message });
      }
    }
  }

  /** Startup recovery: requeue any claimed/executing subtasks interrupted by dirty restart.
   *  In safe mode, uses git-based dedup to detect subtasks whose work was already committed
   *  (disabled for isolated worktrees). Consumes .synapse/restart-handoff.json on boot. */
  function recoverTasks({ mode = 'manual', handoff = undefined } = {}) {
    const projects = stateManager.listProjects();
    let recovered = 0;
    let deduplicated = 0;
    let skippedPlanning = 0;
    let resetCount = 0;
    let recoveredLoopRuns = 0;
    let handoffConsumed = false;
    const nowMs = Date.now();
    // In watchdog mode, avoid clobbering legitimate long-running planners.
    // Only reset planning tasks if they are older than the planner timeout + stall threshold.
    const planningStaleMs = (config.tasks.planningTimeoutMs || 300_000) + HEARTBEAT_STALL_MS;

    const handoffData = mode !== 'watchdog' ? readRestartHandoffData(handoff) : null;
    const handoffSubtasksByKey = new Map();
    const handoffPlanningKeys = new Set();
    const handoffLoopRunMap = new Map();
    if (handoffData && typeof handoffData === 'object') {
      handoffConsumed = true;
      const defaultInterruptedAt = handoffData.interruptedAt || handoffData.createdAt || new Date().toISOString();
      const rawSubtasks = handoffData.subtasks || handoffData.inFlightSubtasks || handoffData.executingSubtasks || [];
      for (const entry of Array.isArray(rawSubtasks) ? rawSubtasks : []) {
        if (!entry || typeof entry !== 'object') continue;
        const tId = entry.taskId || entry.task_id;
        const sId = entry.subtaskId || entry.subtask_id;
        const pId = entry.projectId || entry.project_id;
        if (!tId || !sId) continue;
        const normalized = { ...entry, interruptedAt: entry.interruptedAt || defaultInterruptedAt };
        if (pId) handoffSubtasksByKey.set(`${pId}:${tId}:${sId}`, normalized);
        handoffSubtasksByKey.set(`${tId}:${sId}`, normalized);
      }
      const rawPlanning = handoffData.planningTasks || handoffData.tasks || [];
      for (const entry of Array.isArray(rawPlanning) ? rawPlanning : []) {
        if (!entry || typeof entry !== 'object') continue;
        const tId = entry.taskId || entry.id || entry.task_id;
        const pId = entry.projectId || entry.project_id;
        if (!tId) continue;
        if (pId) handoffPlanningKeys.add(`${pId}:${tId}`);
        handoffPlanningKeys.add(tId);
      }
      const rawLoops = handoffData.loopRuns || handoffData.activeLoopRuns || [];
      for (const entry of Array.isArray(rawLoops) ? rawLoops : []) {
        const runId = typeof entry === 'string' ? entry : (entry?.runId || entry?.run_id || entry?.id);
        if (!runId) continue;
        handoffLoopRunMap.set(runId, typeof entry === 'object' ? { ...entry, interruptedAt: entry.interruptedAt || defaultInterruptedAt } : { runId, interruptedAt: defaultInterruptedAt });
      }
    }

    const useSubtaskRequeueHelper = typeof taskManager.requeueInterruptedSubtask === 'function';

    for (const proj of projects) {
      if (['completed', 'abandoned', 'archived'].includes(stateManager.projectLifecycle?.get(proj.id)?.state)) continue;
      const projDir = proj.projectDir || PROJECT_DIR || null;
      const hasCasSave = typeof taskManager._saveWithRetry === 'function';
      const hasReadOnlyLoad = typeof taskManager._loadReadOnly === 'function';
      let peek = null;
      if (hasCasSave && hasReadOnlyLoad) {
        peek = taskManager._loadReadOnly(proj.id);
        if (peek?._loadFailed) continue;
      }

      // In the !useSubtaskRequeueHelper fallback path, salvage interrupted worktrees
      // ONCE before entering _saveWithRetry / snapshot writes so git side effects
      // never repeat across CAS retries and unfinished edits are preserved before
      // st.status='queued' or clearing attemptId/worktreePath/subtaskBranch (P0-3B).
      const preSalvagedByKey = new Map();
      if (!useSubtaskRequeueHelper && projDir) {
        const peekForSalvage = hasReadOnlyLoad
          ? (peek ?? taskManager._loadReadOnly(proj.id))
          : (typeof taskManager.load === 'function' ? taskManager.load(proj.id) : null);
        if (peekForSalvage && !peekForSalvage._loadFailed && Array.isArray(peekForSalvage.tasks)) {
          for (const task of peekForSalvage.tasks) {
            if (task.status !== 'executing' && task.status !== 'planning') continue;
            if (task.status === 'executing' && checkGitDedup(task, proj.id) === false) continue;
            for (const st of (task.subtasks || [])) {
              if (st.meta?.auditTask) continue;
              if (st.status !== 'claimed' && st.status !== 'executing') continue;
              const handoffEntry = handoffSubtasksByKey.get(`${proj.id}:${task.id}:${st.id}`)
                || handoffSubtasksByKey.get(`${task.id}:${st.id}`)
                || null;
              if (handoffEntry) continue;
              const worktreePath = st.meta?.worktreePath || null;
              const subtaskBranch = st.meta?.subtaskBranch || null;
              if (!worktreePath && !subtaskBranch) continue;
              const salvaged = salvageOrRetainWorktree({
                projectDir: projDir,
                subtaskId: st.id,
                attemptId: st.meta?.attemptId || null,
                worktreePath,
                subtaskBranch,
                baseSha: st.meta?.baseSha || null,
                dirName: st.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
                retainReason: 'crash_recovery_salvage_exception',
                logLabel: 'crash-recovery',
              });
              preSalvagedByKey.set(`${task.id}:${st.id}`, salvaged);
            }
          }
        }
      }

      // Apply all recovery mutations onto the supplied snapshot so CAS retries
      // recompute cleanly against freshly loaded state without overwriting or
      // deleting concurrently inserted tasks (P0-1).
      const applyProjectRecovery = (targetData) => {
        let projModified = false;
        let projRecovered = 0;
        let projDeduplicated = 0;
        let projSkippedPlanning = 0;
        let projResetCount = 0;
        const projDelegatedRequeues = [];
        const projLogs = [];
        const tasks = targetData?.tasks || [];

        for (const task of tasks) {
          if (task.status === 'deferred' && task.nextAttemptAt && nowMs >= new Date(task.nextAttemptAt).getTime()) {
            task.status = 'queued';
            task.deferReason = null;
            task.nextAttemptAt = null;
            task.updatedAt = new Date().toISOString();
            task.completedAt = null;
            projModified = true;
            projRecovered++;
            projLogs.push(['info', 'Task recovery: resumed deferred task', { taskId: task.id, projectId: proj.id }]);
          }

          // Boot recovery for reviewing tasks with interrupted executing/claimed
          // auditTask rows: safely requeue them to queued without promoting the
          // task or clearing subtasks so hasPendingAuditWork stays intact and the
          // task does not deadlock in reviewing across restarts.
          if (task.status === 'reviewing') {
            if (mode !== 'watchdog' && !auditTasksInFlight.has(task.id)) {
              for (const st of (task.subtasks || [])) {
                if (!st?.meta?.auditTask) continue;
                if (st.status !== 'claimed' && st.status !== 'executing') continue;
                if (st.meta?.attemptId && executionContract.isAttemptLive(st.meta.attemptId)) continue;
                const handoffEntry = handoffSubtasksByKey.get(`${proj.id}:${task.id}:${st.id}`)
                  || handoffSubtasksByKey.get(`${task.id}:${st.id}`)
                  || null;
                const resumeMeta = {
                  ...(handoffEntry?.resumeBranch !== undefined ? { resumeBranch: handoffEntry.resumeBranch } : {}),
                  ...(handoffEntry?.resumeHeadSha !== undefined ? { resumeHeadSha: handoffEntry.resumeHeadSha } : {}),
                  ...(Array.isArray(handoffEntry?.resumeChangedFiles) ? { resumeChangedFiles: handoffEntry.resumeChangedFiles } : {}),
                  ...(handoffEntry?.resumeSessionId !== undefined ? { resumeSessionId: handoffEntry.resumeSessionId } : {}),
                  interruptedAt: handoffEntry?.interruptedAt || st.meta?.interruptedAt || new Date().toISOString(),
                  interruptedByShutdown: Boolean(handoffEntry || st.meta?.interruptedByShutdown),
                  attemptId: null,
                  fenceToken: null,
                  worktreePath: null,
                  subtaskBranch: null,
                };
                if (useSubtaskRequeueHelper) {
                  projDelegatedRequeues.push({ projectId: proj.id, taskId: task.id, subtaskId: st.id, subtask: st, resumeMeta });
                } else {
                  st.status = 'queued';
                  st.assignee = null;
                  st.claimedUntil = null;
                  st.meta = { ...(st.meta || {}), ...resumeMeta };
                  st.updatedAt = new Date().toISOString();
                  projModified = true;
                }
                projRecovered++;
                projLogs.push(['info', 'Task recovery: requeued interrupted auditTask row on boot', {
                  taskId: task.id, subtaskId: st.id, projectId: proj.id,
                }]);
              }
            }
            continue;
          }

          if (task.status !== 'executing' && task.status !== 'planning') continue;

          // Fresh-lease check removed: after restart, sandbox._cleanupOrphans() kills all
          // agent processes. A fresh claimedUntil lease has no process behind it — the subtask
          // is an orphan regardless. Git dedup below handles committed-before-crash cases.

          // Git-based dedup: check if subtask work was already committed (safe mode only;
          // disabled automatically for isolated worktrees).
          const hasNewChanges = task.status === 'executing' ? checkGitDedup(task, proj.id) : null;

          for (const st of task.subtasks) {
            // On executing/planning tasks, preserve existing startup skip for audit rows
            // (sibling claimed/executing rows still recover). Reviewing auditTask rows
            // are handled explicitly above.
            if (st.meta?.auditTask) continue;
            if (st.status === 'claimed' || st.status === 'executing') {
              const oldAssignee = st.assignee;

              if (hasNewChanges === false) {
                // No new dirty files beyond baseline — subtask's work was committed before crash
                st.status = 'done';
                st.result = 'Recovered: changes already committed (git dedup)';
                st.updatedAt = new Date().toISOString();
                projModified = true;
                projDeduplicated++;
                projLogs.push(['info', 'Task recovery: dedup — subtask already committed', {
                  subtaskId: st.id, previousAssignee: oldAssignee,
                  projectId: proj.id, mode: 'safe',
                }]);
              } else {
                const handoffEntry = handoffSubtasksByKey.get(`${proj.id}:${task.id}:${st.id}`)
                  || handoffSubtasksByKey.get(`${task.id}:${st.id}`)
                  || null;
                const resumeMeta = handoffEntry
                  ? {
                      resumeBranch: handoffEntry.resumeBranch ?? st.meta?.resumeBranch ?? null,
                      resumeHeadSha: handoffEntry.resumeHeadSha ?? st.meta?.resumeHeadSha ?? null,
                      resumeChangedFiles: Array.isArray(handoffEntry.resumeChangedFiles)
                        ? handoffEntry.resumeChangedFiles
                        : (st.meta?.resumeChangedFiles || []),
                      resumeSessionId: handoffEntry.resumeSessionId ?? st.meta?.resumeSessionId ?? st.meta?.sessionId ?? null,
                      interruptedAt: handoffEntry.interruptedAt || st.meta?.interruptedAt || new Date().toISOString(),
                      interruptedByShutdown: true,
                      attemptId: null,
                      fenceToken: null,
                      worktreePath: handoffEntry.worktreePath ?? st.meta?.worktreePath ?? null,
                      worktreeDirName: handoffEntry.worktreeDirName ?? st.meta?.worktreeDirName ?? null,
                      subtaskBranch: handoffEntry.subtaskBranch ?? st.meta?.subtaskBranch ?? null,
                    }
                  : null;
                const worktreePath = st.meta?.worktreePath || null;
                const worktreeDirName = st.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees';
                const subtaskBranch = st.meta?.subtaskBranch || null;
                const needsCrashSalvage = !handoffEntry && Boolean(worktreePath || subtaskBranch);
                const subtaskKey = `${task.id}:${st.id}`;
                if (useSubtaskRequeueHelper) {
                  projDelegatedRequeues.push({
                    projectId: proj.id,
                    projectDir: projDir,
                    taskId: task.id,
                    subtaskId: st.id,
                    subtask: st,
                    needsCrashSalvage,
                    worktreePath,
                    worktreeDirName,
                    subtaskBranch,
                    baseSha: st.meta?.baseSha || null,
                    resumeMeta: resumeMeta || {
                      interruptedAt: st.meta?.interruptedAt || new Date().toISOString(),
                      interruptedByShutdown: Boolean(st.meta?.interruptedByShutdown),
                      attemptId: null,
                      fenceToken: null,
                    },
                  });
                } else if (needsCrashSalvage && !preSalvagedByKey.has(subtaskKey)) {
                  // Subtask appeared after the pre-save salvage scan; defer requeue
                  // until after the snapshot write so salvage still runs before requeue.
                  projDelegatedRequeues.push({
                    projectId: proj.id,
                    projectDir: projDir,
                    taskId: task.id,
                    subtaskId: st.id,
                    subtask: st,
                    needsCrashSalvage: true,
                    worktreePath,
                    worktreeDirName,
                    subtaskBranch,
                    baseSha: st.meta?.baseSha || null,
                    resumeMeta: {
                      interruptedAt: st.meta?.interruptedAt || new Date().toISOString(),
                      interruptedByShutdown: Boolean(st.meta?.interruptedByShutdown),
                      attemptId: null,
                      fenceToken: null,
                    },
                  });
                } else {
                  // Non-punitive requeue: keep retryCount unchanged, never fail verbatim subtasks.
                  st.status = 'queued';
                  st.assignee = null;
                  st.claimedUntil = null;
                  if (resumeMeta) {
                    st.meta = { ...(st.meta || {}), ...resumeMeta };
                  } else if (needsCrashSalvage) {
                    const pre = preSalvagedByKey.get(subtaskKey);
                    const crashMeta = buildSalvageResumeMeta(st, pre?.salvage || null, {
                      interruptedAt: st.meta?.interruptedAt || new Date().toISOString(),
                      interruptedByShutdown: Boolean(st.meta?.interruptedByShutdown),
                    });
                    st.meta = { ...(st.meta || {}), ...crashMeta };
                  }
                  st.updatedAt = new Date().toISOString();
                  projModified = true;
                }
                projRecovered++;
                const reason = handoffEntry
                  ? 'restart handoff recovery (non-punitive)'
                  : config.recovery.mode === 'fast'
                    ? 'fast mode — skipped git dedup'
                    : hasNewChanges === true
                      ? 'uncommitted changes detected'
                      : 'no git baseline available';
                projLogs.push(['info', 'Task recovery: requeued subtask', {
                  subtaskId: st.id, previousAssignee: oldAssignee,
                  projectId: proj.id, reason,
                }]);
              }
            }
          }

          // Planning reset clears subtasks wholesale. Pending/in-flight audit
          // work must survive that clear; sibling rows were already requeued above.
          if (task.status === 'planning') {
            if (hasPendingAuditWork(task, auditTasksInFlight)) continue;
            if (task.metadata?.hardStop) continue;
            const markedInterrupted = task.metadata?.interruptedByShutdown === true
              || handoffPlanningKeys.has(`${proj.id}:${task.id}`)
              || handoffPlanningKeys.has(task.id);
            const updatedAtMs = task.updatedAt ? new Date(task.updatedAt).getTime() : 0;
            const planningAgeMs = updatedAtMs > 0 ? (nowMs - updatedAtMs) : Infinity;
            const isFreshPlanning = mode === 'watchdog' && !markedInterrupted && Number.isFinite(planningAgeMs) && planningAgeMs < planningStaleMs;
            if (isFreshPlanning) {
              projSkippedPlanning++;
              projLogs.push(['info', 'Task recovery: keeping in-flight planning task', {
                taskId: task.id,
                projectId: proj.id,
                planningAgeMs,
                planningStaleMs,
              }]);
              continue;
            }
            task.status = 'queued';
            task.subtasks = []; // Clear partial plan
            if (markedInterrupted || handoffData) {
              task.metadata = {
                ...(task.metadata && typeof task.metadata === 'object' ? task.metadata : {}),
                interruptedByShutdown: Boolean(markedInterrupted || task.metadata?.interruptedByShutdown),
                recoveredAt: new Date().toISOString(),
              };
            }
            task.updatedAt = new Date().toISOString();
            projModified = true;
            projRecovered++;
            projLogs.push(['info', 'Task recovery: reset planning task', {
              title: task.title, projectId: proj.id, planningAgeMs, markedInterrupted,
            }]);
          }
        }

        // Reset subtasks stuck unroutable due stale provider exclusions.
        // Restart is a natural clean-slate event — cleared conditions warrant a fresh attempt.
        for (const task of tasks) {
          if (hasPendingAuditWork(task, auditTasksInFlight)) continue;
          for (const st of (task.subtasks || [])) {
            if (shouldClearFailedProvidersExclusion(st, proj.id)) {
              if (task.status === 'awaiting_operator' || task.metadata?.hardStop) continue;
              const gate = planningEligibilityGate({ ...task, project: proj.id });
              if (gate.action === 'hard_stop') {
                task.status = 'awaiting_operator';
                task.metadata = {
                  ...(task.metadata && typeof task.metadata === 'object' ? task.metadata : {}),
                  hardStop: gate.hardStop,
                };
                task.updatedAt = new Date().toISOString();
                projModified = true;
                continue;
              }
              st.failedProviders = [];
              st.error = null;
              st.updatedAt = new Date().toISOString();
              projModified = true;
              projResetCount++;
            }
          }
        }

        return {
          modified: projModified,
          recovered: projRecovered,
          deduplicated: projDeduplicated,
          skippedPlanning: projSkippedPlanning,
          resetCount: projResetCount,
          delegatedRequeues: projDelegatedRequeues,
          logs: projLogs,
        };
      };

      // Persist through the REAL SQLite-backed CAS store. Reapplying recovery
      // mutations onto `fresh` inside _saveWithRetry makes both startup and
      // watchdog recovery safe against concurrent CAS writers without
      // deleting concurrently inserted tasks (P0-1).
      let outcome = null;
      let finalData = null;
      if (hasCasSave) {
        // Gate RW _saveWithRetry behind a read-only dry run so idle/no-op
        // recovery scans never dirty SQLite handles or contend with writers
        // (P2-2). When mutations are needed, recompute applyProjectRecovery
        // against `fresh` inside _saveWithRetry to preserve P0-1 CAS safety.
        if (hasReadOnlyLoad && peek) {
          const preOutcome = applyProjectRecovery(structuredClone(peek));
          if (!preOutcome.modified) {
            outcome = preOutcome;
            finalData = peek;
          }
        }
        if (!outcome) {
          let lastFresh = null;
          const saved = taskManager._saveWithRetry(proj.id, (fresh) => {
            lastFresh = fresh;
            outcome = applyProjectRecovery(fresh);
            return fresh;
          });
          finalData = saved ?? lastFresh ?? { tasks: [] };
        }
      } else {
        const data = taskManager.load(proj.id);
        outcome = applyProjectRecovery(data);
        if (outcome.modified) {
          log.warn('Task recovery: taskManager lacks _saveWithRetry; mutations were not persisted', { projectId: proj.id });
        }
        finalData = data;
      }

      if (outcome) {
        recovered += outcome.recovered;
        deduplicated += outcome.deduplicated;
        skippedPlanning += outcome.skippedPlanning;
        resetCount += outcome.resetCount;
        for (const [level, msg, meta] of outcome.logs) {
          log[level](msg, meta);
        }
      }

      // Invoke taskManager.requeueInterruptedSubtask AFTER any snapshot write so
      // delegated atomic requeues (including resume-loop caps) are never clobbered.
      // For crash recovery without handoff, salvage or durably retain any interrupted
      // worktree BEFORE requeueing (P0-3B).
      for (const req of (outcome?.delegatedRequeues || [])) {
        try {
          let finalResumeMeta = req.resumeMeta;
          if (req.needsCrashSalvage && req.projectDir) {
            const { salvage } = salvageOrRetainWorktree({
              projectDir: req.projectDir,
              subtaskId: req.subtaskId,
              attemptId: req.subtask?.meta?.attemptId || null,
              worktreePath: req.worktreePath,
              subtaskBranch: req.subtaskBranch,
              baseSha: req.baseSha,
              dirName: req.worktreeDirName || req.subtask?.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
              retainReason: 'crash_recovery_salvage_exception',
              logLabel: 'crash-recovery',
            });
            finalResumeMeta = buildSalvageResumeMeta(req.subtask, salvage, req.resumeMeta);
          }
          applyNonPunitiveSubtaskRequeue(req.projectId, req.taskId, req.subtaskId, req.subtask, finalResumeMeta);
        } catch (err) {
          log.warn('Task recovery: requeueInterruptedSubtask failed', {
            projectId: req.projectId, taskId: req.taskId, subtaskId: req.subtaskId, error: err.message,
          });
        }
      }

      // Bug #23 / M7: a shell-reviewer or missing-verdict reviewer-capacity park
      // whose reviewer is eligible again resumes at startup instead of waiting
      // for the first heartbeat. After the snapshot write above, so that write
      // cannot clobber the resume.
      for (const task of (finalData?.tasks || [])) {
        if (!unparkIfShellReviewerRecovered(proj.id, task, task.channel)) {
          unparkIfMissingVerdictReviewerRecovered(proj.id, task, task.channel);
        }
      }
    }

    // Boot recovery for active loop runs interrupted mid-phase ('running'):
    // reset immediately back to 'queued' and release dead/stale execution owners
    // so the scheduler/engine resumes them without failing them.
    if (mode !== 'watchdog' && loopStore) {
      try {
        const runningOwners = typeof loopStore.listRunningRunOwners === 'function'
          ? loopStore.listRunningRunOwners()
          : (typeof loopStore.listRuns === 'function'
            ? loopStore.listRuns().filter(r => r?.phase === 'running').map(run => ({ runId: run.runId, executionOwner: null, run }))
            : []);
        const candidateRunIds = new Set(handoffLoopRunMap.keys());
        for (const entry of runningOwners) {
          if (!entry?.runId) continue;
          const inHandoff = handoffLoopRunMap.has(entry.runId);
          const ownerAlive = entry.executionOwner
            ? (typeof loopStore.isExecutionOwnerAlive === 'function'
              ? loopStore.isExecutionOwnerAlive(entry.executionOwner)
              : false)
            : false;
          if (inHandoff || !ownerAlive) {
            candidateRunIds.add(entry.runId);
          }
        }
        const ownerByRunId = new Map(runningOwners.map(e => [e.runId, e.executionOwner]));
        for (const runId of candidateRunIds) {
          try {
            const handoffLoop = handoffLoopRunMap.get(runId) || null;
            const interruptedAt = handoffLoop?.interruptedAt || new Date().toISOString();
            let transitioned = false;
            const mutate = (run) => {
              if (!run || run.phase !== 'running') return run;
              run.phase = 'queued';
              run.provenance = {
                ...(run.provenance && typeof run.provenance === 'object' ? run.provenance : {}),
                interruptedByShutdown: true,
                interruptedAt,
                recoveredAt: new Date().toISOString(),
              };
              transitioned = true;
              return run;
            };
            if (typeof loopStore.updateRunAtomic === 'function') {
              loopStore.updateRunAtomic(runId, mutate);
            } else if (typeof loopStore.getRun === 'function' && typeof loopStore.saveRun === 'function') {
              const existing = loopStore.getRun(runId);
              if (existing && existing.phase === 'running') {
                loopStore.saveRun(mutate(existing));
              }
            }
            if (transitioned) {
              const prevOwner = ownerByRunId.get(runId);
              if (prevOwner && typeof loopStore.releaseRunExecution === 'function') {
                loopStore.releaseRunExecution(runId, prevOwner);
              } else if (loopStore.db && typeof loopStore.db.prepare === 'function') {
                try {
                  loopStore.db.prepare('UPDATE loop_runs SET execution_owner = NULL WHERE run_id = ?').run(runId);
                } catch { /* ignore if schema differs in test double */ }
              }
              recoveredLoopRuns++;
              log.info('Task recovery: requeued interrupted loop run', { runId, interruptedAt });
            }
          } catch (runErr) {
            log.warn('Task recovery: failed to recover loop run', { runId, error: runErr.message });
          }
        }
      } catch (loopErr) {
        log.warn('Task recovery: loop run recovery scan failed', { error: loopErr.message });
      }
    }

    if (handoffConsumed && mode !== 'watchdog') {
      clearRestartHandoffData();
    }

    if (resetCount > 0) {
      log.info(`Reset ${resetCount} unroutable subtasks — failedProviders cleared for restart`);
    }
    if (recovered > 0 || deduplicated > 0 || skippedPlanning > 0 || recoveredLoopRuns > 0) {
      log.info('Task recovery complete', { recovered, deduplicated, skippedPlanning, recoveredLoopRuns, handoffConsumed, mode });
    }
    return { recovered, deduplicated, skippedPlanning, resetCount, recoveredLoopRuns, handoffConsumed, mode };
  }

  /**
   * Per-agent idle loops — the pull model for task pickup.
   *
   * Each non-governor agent runs an independent loop every agentIdlePollMs (default 10s).
   * When idle and eligible, the agent calls seekAndExecute to find and claim the best
   * available subtask it can handle. No central dispatcher — the agent drives itself.
   *
   * Initial delays are staggered 1s per agent so the first wave naturally spreads out
   * rather than all agents firing simultaneously on startup.
   */
  /**
   * Start (or no-op if already running) the idle-poll loop for ONE agent.
   * Split out of startAgentIdleLoops so agents registered AFTER startup —
   * the onboarding wizard's whole 0-agent path — get a loop too. Before
   * this, loops were derived from Object.keys(agents) exactly once at
   * heartbeat start: a fresh install (0 agents at boot) created no loops,
   * so wizard-created agents never pulled work until a service restart.
   */
  function runAgentIdlePoll(agentId, { reschedule = idleLoopsActive } = {}) {
    if (isDraining() || !agents[agentId]) {
      idleLoopTimers.delete(agentId);
      agentWakeTimers.delete(agentId);
      pendingWake.delete(agentId);
      return;
    }
    if (inFlightIdlePolls.has(agentId)) {
      pendingWake.add(agentId);
      return;
    }
    const existingIdleTimer = idleLoopTimers.get(agentId);
    if (existingIdleTimer) {
      clearTimeout(existingIdleTimer);
      idleLoopTimers.delete(agentId);
    }
    const existingWakeTimer = agentWakeTimers.get(agentId);
    if (existingWakeTimer) {
      clearTimeout(existingWakeTimer);
      agentWakeTimers.delete(agentId);
    }
    const IDLE_POLL_MS = config.tasks.agentIdlePollMs || 10_000;
    const gen = lifecycleGeneration;
    inFlightIdlePolls.add(agentId);
    // Schedule the next poll only after this one settles. The busy-agent
    // guard is useful defence-in-depth, but it should not be exercised by
    // dozens of overlapping timers during a long-running seek.
    Promise.resolve()
      .then(() => seekAndExecute(agentId))
      .catch(pollErr => {
        log.warn('Agent idle poll failed — will retry', { agentId, error: pollErr.message });
      })
      .finally(() => {
        inFlightIdlePolls.delete(agentId);
        if (gen !== lifecycleGeneration || isDraining() || !agents[agentId]) {
          idleLoopTimers.delete(agentId);
          agentWakeTimers.delete(agentId);
          pendingWake.delete(agentId);
          return;
        }
        if (pendingWake.has(agentId)) {
          pendingWake.delete(agentId);
          const now = Date.now();
          const paceRemaining = Math.max(0, (paceWakeAt.get(agentId) ?? 0) - now);
          if (paceRemaining > 0) {
            if (idleLoopsActive && !idleLoopTimers.has(agentId)) {
              const delay = Math.max(IDLE_POLL_MS, paceRemaining);
              idleLoopTimers.set(agentId, setTimeout(() => runAgentIdlePoll(agentId, { reschedule: true }), Math.min(delay, 2_147_483_647)));
            }
            return;
          }
          const cooldownRemaining = Math.max(0, WAKE_AGENT_COOLDOWN_MS - (now - (lastAgentWakeAt.get(agentId) ?? 0)));
          const followUpDelay = Math.max(computeWakeDelayMs(), cooldownRemaining);
          const t = setTimeout(() => {
            agentWakeTimers.delete(agentId);
            if (gen !== lifecycleGeneration || isDraining() || !agents[agentId]) return;
            const paceNow = paceWakeAt.get(agentId) ?? 0;
            if (paceNow > Date.now()) {
              if (idleLoopsActive && !idleLoopTimers.has(agentId)) {
                idleLoopTimers.set(agentId, setTimeout(() => runAgentIdlePoll(agentId, { reschedule: true }), Math.min(Math.max(IDLE_POLL_MS, paceNow - Date.now()), 2_147_483_647)));
              }
              return;
            }
            lastAgentWakeAt.set(agentId, Date.now());
            runAgentIdlePoll(agentId, { reschedule: idleLoopsActive });
          }, Math.min(followUpDelay, 2_147_483_647));
          if (typeof t?.unref === 'function') t.unref();
          agentWakeTimers.set(agentId, t);
          return;
        }
        if (reschedule && idleLoopsActive && !idleLoopTimers.has(agentId) && !agentWakeTimers.has(agentId)) {
          const delay = Math.max(IDLE_POLL_MS, (paceWakeAt.get(agentId) ?? 0) - Date.now());
          idleLoopTimers.set(agentId, setTimeout(() => runAgentIdlePoll(agentId, { reschedule: true }), Math.min(delay, 2_147_483_647)));
        }
      });
  }

  function ensureAgentIdleLoop(agentId, initialDelayMs = 1000) {
    if (!idleLoopsActive || isDraining()) return;
    if (idleLoopTimers.has(agentId) || agentWakeTimers.has(agentId) || inFlightIdlePolls.has(agentId)) return;
    // Every reschedule replaces this agent's Map entry, so stopHeartbeat can
    // always cancel the pending timer. The old push-once array only tracked the
    // INITIAL timer — a restart inside the poll window left the previous chain
    // alive and doubled every agent's poll rate.
    idleLoopTimers.set(agentId, setTimeout(() => runAgentIdlePoll(agentId, { reschedule: true }), initialDelayMs));
  }

  /**
   * Event-driven wake for idle agents on positive state transitions only
   * (plan:completed, subtask:completed, review:queued, agent:unpaused, slot:released).
   * Always asynchronous via debounced setTimeout (150ms coalesce + 0-250ms jitter),
   * enforces 1000ms per-agent cooldown, honors paceWakeAt, suppresses during drain,
   * and tracks inFlightIdlePolls + pendingWake to prevent poll-chain doubling.
   */
  function wakeIdleAgents({ agentIds = null, roles = null, projectId = null } = {}) {
    if (isDraining()) {
      return {
        scheduled: false,
        reason: 'draining',
        scheduledAgentIds: [],
        pendingAgentIds: [],
        cooldownDeferredAgentIds: [],
        skippedPaceBlocked: [],
      };
    }
    const IDLE_POLL_MS = config.tasks.agentIdlePollMs || 10_000;
    const now = Date.now();
    const roleList = roles
      ? (typeof roles === 'string' ? [roles] : [...roles])
          .map(r => (typeof r === 'string' ? r.trim() : ''))
          .filter(Boolean)
      : [];
    const candidateIds = agentIds
      ? [...new Set([...agentIds].filter(id => id && agents[id]))]
      : Object.keys(agents);
    const rosterSpec = projectId ? effectiveProjectRoster(stateManager, projectId) : null;

    const scheduledAgentIds = [];
    const pendingAgentIds = [];
    const cooldownDeferredAgentIds = [];
    const skippedPaceBlocked = [];

    for (const id of candidateIds) {
      const agent = agents[id];
      if (!agent || agent.role === 'governor') continue;
      if (!isAgentEligibleNow(agents, id, { isAgentCoolingDown, circuitBreaker, busyAgents: null })) continue;
      if (projectId && rosterSpec) {
        const rosterOk = roleList.length > 0
          ? roleList.some(r => rosterAllowsAgent(rosterSpec, id, agent, r))
          : rosterAllowsAgentAnyRole(rosterSpec, id, agent);
        if (!rosterOk) continue;
      }
      if (roleList.length > 0) {
        const roleOk = roleList.some(r => (
          projectId ? _canAgentHandleRoleForProject(id, r, projectId) : _canAgentHandleRole(id, r)
        ));
        if (!roleOk) continue;
      }
      const paceUntil = paceWakeAt.get(id) ?? 0;
      if (paceUntil > now) {
        skippedPaceBlocked.push(id);
        continue;
      }
      if (inFlightIdlePolls.has(id)) {
        pendingWake.add(id);
        pendingAgentIds.push(id);
        continue;
      }
      if (busyAgents.has(id)) continue;
      if (agentWakeTimers.has(id)) continue;

      const existingIdle = idleLoopTimers.get(id);
      if (existingIdle) {
        clearTimeout(existingIdle);
        idleLoopTimers.delete(id);
      }

      const debounceDelay = computeWakeDelayMs();
      const cooldownRemaining = Math.max(0, WAKE_AGENT_COOLDOWN_MS - (now - (lastAgentWakeAt.get(id) ?? 0)));
      const delayMs = Math.max(debounceDelay, cooldownRemaining);
      if (cooldownRemaining > 0) cooldownDeferredAgentIds.push(id);

      const gen = lifecycleGeneration;
      const timer = setTimeout(() => {
        agentWakeTimers.delete(id);
        if (gen !== lifecycleGeneration || isDraining() || !agents[id]) return;
        const paceNow = paceWakeAt.get(id) ?? 0;
        if (paceNow > Date.now()) {
          if (idleLoopsActive && !idleLoopTimers.has(id)) {
            idleLoopTimers.set(id, setTimeout(() => runAgentIdlePoll(id, { reschedule: true }), Math.min(Math.max(IDLE_POLL_MS, paceNow - Date.now()), 2_147_483_647)));
          }
          return;
        }
        lastAgentWakeAt.set(id, Date.now());
        runAgentIdlePoll(id, { reschedule: idleLoopsActive });
      }, Math.min(delayMs, 2_147_483_647));
      if (typeof timer?.unref === 'function') timer.unref();
      agentWakeTimers.set(id, timer);
      scheduledAgentIds.push(id);
    }

    return {
      scheduled: scheduledAgentIds.length > 0 || pendingAgentIds.length > 0,
      scheduledAgentIds,
      pendingAgentIds,
      cooldownDeferredAgentIds,
      skippedPaceBlocked,
    };
  }

  function wakeAgentsForQueuedWork(projectId) {
    if (isDraining() || !projectId) return { scheduled: false, reason: isDraining() ? 'draining' : 'no-project' };
    let tasks = [];
    try {
      tasks = (typeof taskManager?.listTasksReadOnly === 'function'
        ? taskManager.listTasksReadOnly(projectId)
        : taskManager.listTasks(projectId)) || [];
    } catch {
      return wakeIdleAgents({ projectId });
    }
    const roles = new Set();
    let hasQueued = false;
    let hasUnscopedRole = false;
    for (const task of tasks) {
      if (!task || (task.status !== 'executing' && task.status !== 'reviewing')) continue;
      for (const st of (task.subtasks || [])) {
        if (!st || st.status !== 'queued') continue;
        if (isSubtaskBlockedByIntraTaskWork(task, st)) continue;
        if (!subtaskDependsOnDone(task, st)) continue;
        hasQueued = true;
        const role = st.suggestedRole || st.role || null;
        if (!role) {
          hasUnscopedRole = true;
        } else {
          roles.add(role);
        }
      }
    }
    if (!hasQueued) return { scheduled: false, reason: 'no-queued-work', scheduledAgentIds: [] };
    if (hasUnscopedRole) return wakeIdleAgents({ projectId });
    return wakeIdleAgents({ projectId, roles: [...roles] });
  }

  function schedulePlanningWakeTimer() {
    if (isDraining() || planningWakeTimer) return;
    const gen = lifecycleGeneration;
    const delayMs = computeWakeDelayMs();
    planningWakeTimer = setTimeout(() => {
      planningWakeTimer = null;
      if (gen !== lifecycleGeneration || isDraining()) {
        planningWakePending = false;
        planningWakeAll = false;
        planningWakeProjectIds.clear();
        return;
      }
      if (heartbeatRunning) {
        planningWakePending = true;
        return;
      }
      planningWakeAll = false;
      planningWakeProjectIds.clear();
      heartbeatTick().catch(err => {
        log.warn('Event-driven planning pass failed', { error: err?.message || String(err) });
      });
    }, Math.min(delayMs, 2_147_483_647));
    if (typeof planningWakeTimer?.unref === 'function') planningWakeTimer.unref();
  }

  /**
   * Event-driven planning trigger for positive transitions (task:created,
   * task:requeued, agent:unpaused, WIP slot freed). Debounced with 150ms
   * coalesce + 0-250ms jitter, single-flight via heartbeatRunning, and
   * suppressed during drain/shutdown.
   */
  function triggerPlanningPass(projectId = null) {
    if (isDraining()) {
      return { scheduled: false, reason: 'draining' };
    }
    if (projectId) planningWakeProjectIds.add(projectId);
    else planningWakeAll = true;
    if (heartbeatRunning) {
      planningWakePending = true;
      return { scheduled: true, coalesced: true, pending: true };
    }
    if (planningWakeTimer) {
      return { scheduled: true, coalesced: true, pending: false };
    }
    schedulePlanningWakeTimer();
    return { scheduled: true, coalesced: false, pending: false };
  }

  function wakePacedAgents(bucket = null) {
    const unblockedIds = [];
    for (const [id, until] of paceWakeAt) {
      if (until <= Date.now() || (bucket && quotaKeyForAgent(agents[id]) !== bucket)) continue;
      const timer = idleLoopTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        idleLoopTimers.delete(id);
      }
      const wakeTimer = agentWakeTimers.get(id);
      if (wakeTimer) {
        clearTimeout(wakeTimer);
        agentWakeTimers.delete(id);
      }
      paceWakeAt.delete(id);
      lastAgentWakeAt.delete(id);
      unblockedIds.push(id);
    }
    if (unblockedIds.length > 0 && !isDraining()) {
      wakeIdleAgents({ agentIds: unblockedIds });
    }
    // Never leave an agent without an idle loop timer if wakeIdleAgents skipped it.
    if (idleLoopsActive && !isDraining()) {
      for (const id of unblockedIds) ensureAgentIdleLoop(id, config.tasks.agentIdlePollMs || 10_000);
    }
  }

  function startAgentIdleLoops() {
    if (idleLoopsActive) return;
    idleLoopsActive = true;
    const agentIds = Object.keys(agents);
    agentIds.forEach((agentId, idx) => {
      ensureAgentIdleLoop(agentId, (idx % 10) * 1000); // spread first wave over 10s
    });

    log.info('Agent idle loops started', { agentCount: agentIds.length });
  }

  function startHeartbeat() {
    if (heartbeatInterval) return;
    heartbeatInterval = setInterval(heartbeatTick, HEARTBEAT_INTERVAL_MS);
    startAgentIdleLoops();
    log.info('Task heartbeat started', { intervalSec: HEARTBEAT_INTERVAL_MS / 1000 });
  }

  // Idle-loop top-up: agents registered after startup (wizard, API) get their
  // pull loop on the next heartbeat tick. Cheap — ensure is a no-op for
  // agents that already have a timer.
  function ensureIdleLoopsForAllAgents() {
    if (!idleLoopsActive) return;
    for (const id of Object.keys(agents)) ensureAgentIdleLoop(id);
  }

  /** Stop the heartbeat interval and agent idle loops (graceful shutdown / testing). */
  function stopHeartbeat() {
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
    idleLoopsActive = false;
    lifecycleGeneration++;
    for (const t of idleLoopTimers.values()) clearTimeout(t);
    idleLoopTimers.clear();
    clearWakeTimers();
  }

  // Epoch ms (not ISO string) so health-subsystems can do Date.now() - recovery.
  // Tests and getHealthState consumers historically mixed string/number; we store ms.
  let lastWatchdogRecovery = null;
  let lastStallReleaseAt = 0;
  let watchdogInterval = null;
  let deletedWorktreeSweepInFlight = false;
  let lastDeletedWorktreeSweepAt = 0;
  const DELETED_WORKTREE_SWEEP_INTERVAL_MS = config.containment?.watchdogSweepIntervalMs ?? 30_000;
  const DELETED_WORKTREE_SWEEP_MAX_SCAN = config.containment?.watchdogMaxScan ?? 2048;

  /**
   * Bounded, single-flight sweep reaping same-UID processes whose /proc/<pid>/cwd
   * points to a '(deleted)' .synapse-worktrees/ path for provably dead attempts.
   * Excludes all live attemptIds from executionContract, loopStore, agentCookies,
   * and sandbox. Strictly fail-soft and never blocks callers.
   */
  function runDeletedWorktreeSweep({ force = false } = {}) {
    const now = Date.now();
    if (deletedWorktreeSweepInFlight) return Promise.resolve({ skipped: 'in_flight', reaped: 0 });
    if (!force && lastDeletedWorktreeSweepAt > 0 && (now - lastDeletedWorktreeSweepAt) < DELETED_WORKTREE_SWEEP_INTERVAL_MS) {
      return Promise.resolve({ skipped: 'cooldown', reaped: 0 });
    }
    deletedWorktreeSweepInFlight = true;
    lastDeletedWorktreeSweepAt = now;
    const activeAttemptIds = collectLiveAttemptIds();
    return Promise.resolve()
      .then(() => reapEscaped({
        reapDeletedWorktrees: true,
        activeAttemptIds,
        maxScan: DELETED_WORKTREE_SWEEP_MAX_SCAN,
        graceMs: 250,
      }))
      .then((res) => {
        const reaped = Number(res?.reaped || 0);
        if (reaped > 0) {
          log.info('Watchdog reaped escaped processes on deleted worktrees', { reaped });
        }
        return res || { reaped: 0 };
      })
      .catch((err) => {
        log.warn('Watchdog deleted-worktree process sweep failed (fail-soft)', {
          error: err?.code || err?.message || String(err),
        });
        return { reaped: 0, error: true };
      })
      .finally(() => {
        deletedWorktreeSweepInFlight = false;
      });
  }

  /**
   * Detect a stalled heartbeat and force-release the single-flight lock so the
   * next interval can tick. Without release, a hung tick permanently blocks
   * all future heartbeats (dead scheduler until process restart).
   *
   * Also kicks off the non-blocking, bounded deleted-worktree process sweep.
   *
   * Concurrency risk: the hung tick may still be running and complete later.
   * That is accepted — two overlapping ticks is better than zero forever.
   * Cooldown (HEARTBEAT_STALL_MS) prevents thrash if both keep hanging.
   */
  function watchdogCheck() {
    // Always schedule the bounded, non-blocking deleted-worktree orphan sweep.
    runDeletedWorktreeSweep();

    const now = Date.now();
    const elapsed = now - lastHeartbeatCompleted;
    if (!heartbeatRunning || elapsed <= HEARTBEAT_STALL_MS) return;

    // Already released a stall recently — wait for a real tick or next window.
    if (lastStallReleaseAt > 0 && (now - lastStallReleaseAt) < HEARTBEAT_STALL_MS) {
      return;
    }

    log.error('Heartbeat stall detected — forcing single-flight release', {
      stalledMs: elapsed,
      thresholdMs: HEARTBEAT_STALL_MS,
    });
    heartbeatRunning = false;
    lastStallReleaseAt = now;
    lastWatchdogRecovery = now;
    if (eventBus) {
      eventBus.emit('heartbeat:stall_detected', {
        stalledMs: elapsed,
        detectedAt: new Date(now).toISOString(),
        recovered: true,
      }).catch(err => log.warn('EventBus emission failed', { event: 'heartbeat:stall_detected', error: err.message }));
    }
  }

  /** Start the watchdog interval. */
  function startWatchdog() {
    if (watchdogInterval) return;
    // Check more frequently than the stall threshold (e.g. half the threshold or 5s min)
    const intervalMs = Math.max(5000, Math.floor(HEARTBEAT_STALL_MS / 2));
    watchdogInterval = setInterval(watchdogCheck, intervalMs);
    log.info('Heartbeat watchdog started', { intervalMs });
  }

  /** Stop the watchdog interval. */
  function stopWatchdog() {
    if (watchdogInterval) {
      clearInterval(watchdogInterval);
      watchdogInterval = null;
    }
  }

  /** Set the strategistEvaluate callback (deferred wiring for circular deps). */
  function setStrategistEvaluate(fn) {
    strategistEvaluate = fn;
  }

  /** Return heartbeat health state for subsystem status reporting. */
  function getHealthState() {
    return {
      heartbeatRunning,
      lastHeartbeatCompleted,
      lastWatchdogRecovery,
      heartbeatStallMs: HEARTBEAT_STALL_MS,
      heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
      inFlightPlanningTasks: planningTasksInFlight.size,
      inFlightAuditTasks: auditTasksInFlight.size,
      busyAgents: agentCookies.size,
      agentCookies: agentCookies.snapshot(),
      activePickups,
      idleLoopsActive,
    };
  }

  // Live seekAndExecute attempts register here so an interrupt can hand the
  // worktree over after the child exits, instead of salvaging while that
  // attempt's catch/finally still owns (and would discard) the directory.
  const seekFlights = new Map();
  // Raw agent.send promises, keyed by attemptId. markProcessExited runs in
  // each promise's finally; awaiting the promise is the same child-exit
  // signal the timeout path uses before preserveTimeoutWorktree.
  const attemptSendPromises = new Map();
  const CHILD_EXIT_WAIT_MS = 5500;

  function sleepUnref(ms, value) {
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(value), ms);
      timer.unref?.();
    });
  }

  function raceSendSettled(sendPromise, ms) {
    let timer;
    const STILL_RUNNING = Symbol('still_running');
    return new Promise((resolve) => {
      const finish = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish(STILL_RUNNING), ms);
      timer.unref?.();
      sendPromise.then(() => finish('settled'), () => finish('settled'));
    });
  }

  /**
   * Wait until the cancelled attempt's child has exited, matching the timeout
   * path: race the send promise (whose finally calls markProcessExited) against
   * 5500ms. A processRunning flag with no promise is the same signal, polled
   * until markProcessExited. Returns false if the child is still live so the
   * caller must not salvage, requeue, or check in.
   */
  async function awaitAttemptChildExit(attemptId, flight) {
    const deadline = Date.now() + CHILD_EXIT_WAIT_MS;
    const running = () => Boolean(attemptId && executionContract.getAttempt(attemptId)?.processRunning);
    if (flight && !flight.settled && !flight.sendPromise && !attemptSendPromises.has(attemptId) && !running()) {
      const remaining = Math.max(0, deadline - Date.now());
      await Promise.race([
        flight.sendStarted || Promise.resolve(null),
        sleepUnref(remaining),
      ]);
    }
    const sendPromise = flight?.sendPromise || (attemptId ? attemptSendPromises.get(attemptId) : null) || null;
    if (sendPromise) {
      const remaining = Math.max(0, deadline - Date.now());
      if (remaining === 0) return false;
      const res = await raceSendSettled(sendPromise, remaining);
      if (typeof res === 'symbol') return false;
      return !running();
    }
    while (running() && Date.now() < deadline) {
      await sleepUnref(20);
    }
    if (running()) return false;
    if (flight?.exitedWithoutChild) return true;
    if (flight && !flight.settled && !flight.committed && !flight.sendPromise) return false;
    return true;
  }

  function deferCommitAfterChildExit({ flight, attemptId, payload }) {
    const commit = () => {
      if (flight) {
        if (!flight.committed) completeSteeringHandover(flight, { schedule: true });
        return;
      }
      commitSteeringRedispatch(payload);
    };
    const sendPromise = flight?.sendPromise || (attemptId ? attemptSendPromises.get(attemptId) : null) || null;
    if (sendPromise) {
      if (flight) flight.deferredCommit = true;
      sendPromise.finally(() => {
        if (!attemptId || !executionContract.getAttempt(attemptId)?.processRunning) commit();
      });
      return;
    }
    if (flight) flight.deferredCommit = true;
    const poll = () => {
      if (flight?.committed) return;
      if (!attemptId || !executionContract.getAttempt(attemptId)?.processRunning) {
        commit();
        return;
      }
      const timer = setTimeout(poll, 50);
      timer.unref?.();
    };
    const timer = setTimeout(poll, 50);
    timer.unref?.();
  }

  function steeringInterruptOwnsWorktree({ attemptId, projectId, taskId, subtaskId } = {}) {
    const att = attemptId ? executionContract.getAttempt(attemptId) : null;
    if (att?.cancelReason === 'steering_interrupt') return true;
    const flight = attemptId ? seekFlights.get(attemptId) : null;
    if (flight?.pending) return true;
    if (!attemptId || !projectId || !taskId || !subtaskId) return false;
    try {
      const task = typeof taskManager?.getTaskReadOnly === 'function'
        ? taskManager.getTaskReadOnly(projectId, taskId)
        : taskManager.getTask(projectId, taskId);
      const fresh = task?.subtasks?.find(item => item.id === subtaskId);
      const redisp = fresh?.meta?.steeringRedispatch;
      return Boolean(redisp && redisp.interruptedAttemptId === attemptId);
    } catch {
      return false;
    }
  }

  function steeringReceiptExists(directive, agentId, subtaskId, rev) {
    const revNumber = Number(rev);
    return (directive?.acknowledgedBy || []).some(entry =>
      entry.agentId === agentId
      && entry.subtaskId === subtaskId
      && entry.rev === revNumber);
  }

  function priorSteeringReceipt(store, projectId, id, agentId, subtaskId, rev) {
    if (!store || typeof store.get !== 'function') return false;
    try {
      return steeringReceiptExists(store.get({ projectId, id }), agentId, subtaskId, rev);
    } catch {
      return false;
    }
  }

  /**
   * RFC §2.1 / §2.3: every ack and interrupt redispatch joins create/update/retire
   * on operator_action_events (action_type steer). operatorId is the directive
   * author, never the agent. A locked timeline DB must not undo the receipt.
   */
  function auditSteeringAction({
    status,
    directive,
    agentId = null,
    subtaskId = null,
    taskId = null,
    campaignId = null,
    method = null,
  } = {}) {
    if (!directive || !timelineStore || typeof timelineStore.appendOperatorActionEvent !== 'function') return;
    const eventPayload = {
      actionType: 'steer',
      operatorId: directive.author,
      status,
      campaignId: campaignId || (directive.scope === 'campaign' ? directive.targetId : null),
      taskId: taskId || (directive.scope === 'task' ? directive.targetId : null),
      subtaskId,
      agentId,
      data: {
        projectId: directive.projectId,
        steerId: directive.id,
        scope: directive.scope,
        targetId: directive.targetId,
        mode: directive.mode,
        rev: directive.rev,
        agentId,
        subtaskId,
        method,
      },
    };
    try {
      timelineStore.appendOperatorActionEvent(eventPayload);
    } catch (err) {
      log.warn('Failed to audit steering acknowledgement', {
        projectId: directive.projectId,
        steerId: directive.id,
        status,
        error: err.message,
      });
    }
  }

  function commitSteeringRedispatch({
    projectId, projectDir, directive, store, task, subtask, attemptId = null,
    aborted = false, worktreePath, worktreeDirName = null, subtaskBranch, baseSha, baseBranch, agentId,
    cookieToken = null,
  }) {
    const liveTask = taskManager.getTask?.(projectId, task.id) || task;
    const liveSubtask = liveTask?.subtasks?.find(s => s.id === subtask.id) || subtask;
    const liveStatus = liveSubtask?.status;
    const activeAttempt = executionContract.getActiveAttempt?.({
      projectId,
      taskId: task.id,
      subtaskId: subtask.id,
    }) || null;
    const attemptMatches = !attemptId
      || (!liveSubtask?.meta?.attemptId && (!activeAttempt || activeAttempt.attemptId === attemptId))
      || liveSubtask?.meta?.attemptId === attemptId
      || activeAttempt?.attemptId === attemptId;
    const canRequeue = (liveStatus === 'executing' || liveStatus === 'claimed') && attemptMatches;

    let salvage = null;
    if (canRequeue && worktreePath && existsSync(worktreePath)) {
      triggerAttemptProcessReap({
        attemptId,
        worktreePath,
        phase: 'steering_interrupt_preserve',
        excludeAttemptId: attemptId,
      });
      const effectiveWtDirName = worktreeDirName || subtask?.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees';
      salvage = preserveTimeoutWorktree({
        projectDir,
        worktreePath,
        subtaskBranch,
        baseSha,
        subtaskId: subtask.id,
        dirName: effectiveWtDirName,
      });
    }
    const block = canRequeue ? store.resolveSteeringBlock({
      projectId,
      campaignId: task.campaignId || null,
      taskId: task.id,
    }) : '';
    if (canRequeue && block && worktreePath && existsSync(worktreePath)) {
      try {
        excludeAndWriteSteeringFile({ projectDir, worktreePath, block });
      } catch (err) {
        log.warn('Failed to write steering file during interrupt', {
          projectId, taskId: task.id, subtaskId: subtask.id, error: err.message,
        });
      }
    }
    let requeued = false;
    if (canRequeue) {
      try {
        taskManager.updateSubtask(projectId, task.id, subtask.id, {
          status: 'queued',
          error: `Steering interrupt rev #${directive.rev}`,
          meta: {
            worktreePath,
            worktreeDirName: worktreeDirName || subtask?.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
            subtaskBranch,
            baseSha,
            baseBranch,
            steeringRedispatch: {
              rev: directive.rev,
              interruptedAttemptId: attemptId,
              branch: subtaskBranch,
              worktreePath,
              worktreeDirName: worktreeDirName || subtask?.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees',
              baseSha,
              baseBranch,
              at: new Date().toISOString(),
              method: 'interrupt_redispatch',
            },
          },
        }, 'system');
        requeued = true;
      } catch (err) {
        log.warn('Steering interrupt requeue failed', {
          projectId, taskId: task.id, subtaskId: subtask.id, error: err.message,
        });
      }
    }
    if (requeued) {
      auditSteeringAction({
        status: 'interrupt_redispatch',
        directive,
        agentId,
        subtaskId: subtask.id,
        taskId: task.id,
        campaignId: task.campaignId || null,
        method: 'interrupt_redispatch',
      });
      if (agentId) {
        try {
          const had = priorSteeringReceipt(store, projectId, directive.id, agentId, subtask.id, directive.rev);
          const updated = store.acknowledge({
            projectId,
            id: directive.id,
            agentId,
            subtaskId: subtask.id,
            rev: directive.rev,
            method: 'interrupt_redispatch',
          });
          if (!had) {
            auditSteeringAction({
              status: 'acknowledged',
              directive: updated || directive,
              agentId,
              subtaskId: subtask.id,
              taskId: task.id,
              campaignId: task.campaignId || null,
              method: 'interrupt_redispatch',
            });
          }
        } catch (err) {
          log.warn('Steering interrupt ack failed', {
            projectId, subtaskId: subtask.id, error: err.message,
          });
        }
      }
    }
    // Always release owned agent cookie even if canRequeue was false or updateSubtask threw
    // (seekAndExecute finally skips checkin once interruptOwnsCommit is set).
    if (agentId) {
      const cookie = agentCookies.get?.(agentId);
      if (!cookie || (cookie.projectId === projectId && cookie.taskId === task.id && cookie.subtaskId === subtask.id)) {
        try { agentCookies.checkin(agentId, cookieToken ?? cookie?.token ?? null); } catch { /* cookie may already be clear */ }
      }
    }
    return {
      aborted,
      salvage,
      subtaskId: subtask.id,
      taskId: task.id,
      branch: subtaskBranch,
      worktreePath,
      method: 'interrupt_redispatch',
      agentId,
    };
  }

  function completeSteeringHandover(flight, { schedule = false } = {}) {
    if (!flight || flight.committed) return flight?.result || null;
    flight.committed = true;
    let result = null;
    try {
      result = commitSteeringRedispatch(flight.pending);
      flight.result = result;
      return result;
    } finally {
      flight.settled = true;
      if (flight.attemptId) seekFlights.delete(flight.attemptId);
      if (schedule && flight.pending?.agentId) {
        const pickupAgentId = flight.pending.agentId;
        setImmediate(() => {
          seekAndExecute(pickupAgentId).catch(err =>
            log.warn('Steering interrupt redispatch pickup failed', { agentId: pickupAgentId, error: err.message })
          );
        });
      }
    }
  }

  /**
   * Deliver a persisted steering directive.
   * soft: atomically write .synapse-steering.md into each affected worktree
   * (info/exclude, not a tracked gitignore). Record worktree+next_turn only
   * after that write succeeds. A missing worktree or a failed write leaves
   * acknowledged_by untouched so the badge fills in at the next pickup.
   * interrupt: abort via cancelAttempt, then await the child exit (send
   * promise / markProcessExited, same 5500ms bound as the timeout path)
   * before salvage, the steering-file write, requeue, or cookie checkin.
   * A live seek keeps the worktree; this waiter commits after the child
   * exits so catch/finally cannot discard it or release the agent early.
   */
  async function applySteeringDelivery({ projectId, directive, projectDir, store, allowInterrupt = true } = {}) {
    const dir = projectDir || stateManager.getProject?.(projectId)?.projectDir;
    if (!dir || !projectId || !directive) return { delivered: false, reason: 'missing' };
    const steeringStore = store || new SteeringStore(dir, projectId);
    const tasks = typeof taskManager?.listTasks === 'function' ? (taskManager.listTasks(projectId) || []) : [];
    const affected = affectedTasks(tasks, directive);
    if (allowInterrupt && directive.mode === 'interrupt' && directive.active !== false) {
      return interruptSteeringRedispatch({
        projectId,
        projectDir: dir,
        directive,
        store: steeringStore,
        tasks: affected,
      });
    }
    const isRetire = directive.active === false;
    const written = [];
    const removed = [];
    const acks = [];
    for (const task of affected) {
      const block = steeringStore.resolveSteeringBlock({
        projectId,
        campaignId: task.campaignId || null,
        taskId: task.id,
      });
      for (const subtask of task.subtasks || []) {
        if (isRetire && subtask.status !== 'claimed' && subtask.status !== 'executing' && subtask.status !== 'queued') continue;
        const worktreePath = subtask?.meta?.worktreePath;
        if (!worktreePath || !existsSync(worktreePath)) continue;
        if (!block) {
          try {
            if (removeSteeringFile(worktreePath)) removed.push(worktreePath);
          } catch (err) {
            log.warn('Steering file cleanup failed', {
              projectId, taskId: task.id, subtaskId: subtask.id, error: err.message,
            });
          }
          continue;
        }
        try {
          excludeAndWriteSteeringFile({ projectDir: dir, worktreePath, block });
        } catch (err) {
          log.warn('Soft steering file write failed', {
            projectId, taskId: task.id, subtaskId: subtask.id, error: err.message,
          });
          continue;
        }
        written.push(worktreePath);
        if (isRetire || !subtask.assignee || !subtask.id) continue;
        try {
          const had = priorSteeringReceipt(
            steeringStore, projectId, directive.id, subtask.assignee, subtask.id, directive.rev,
          );
          const updated = steeringStore.acknowledge({
            projectId,
            id: directive.id,
            agentId: subtask.assignee,
            subtaskId: subtask.id,
            rev: directive.rev,
            method: 'worktree+next_turn',
          });
          acks.push(subtask.id);
          if (!had) {
            auditSteeringAction({
              status: 'acknowledged',
              directive: updated || directive,
              agentId: subtask.assignee,
              subtaskId: subtask.id,
              taskId: task.id,
              campaignId: task.campaignId || null,
              method: 'worktree+next_turn',
            });
          }
        } catch (err) {
          log.warn('Soft steering ack failed', {
            projectId, taskId: task.id, subtaskId: subtask.id, error: err.message,
          });
        }
      }
    }
    return { delivered: true, mode: isRetire ? 'retire' : 'soft', written, removed, acks };
  }

  async function interruptSteeringRedispatch({ projectId, projectDir, directive, store, tasks }) {
    const results = [];
    for (const { task, subtask } of inFlightSteeringTargets(tasks)) {
      const attempt = executionContract.getActiveAttempt?.({
        projectId,
        taskId: task.id,
        subtaskId: subtask.id,
      }) || null;
      const attemptId = attempt?.attemptId || subtask.meta?.attemptId || null;
      const worktreePath = attempt?.worktreePath || subtask.meta?.worktreePath || null;
      const worktreeDirName = attempt?.worktreeDirName || subtask.meta?.worktreeDirName || config.worktrees?.dirName || '.synapse-worktrees';
      const subtaskBranch = attempt?.branchName || subtask.meta?.subtaskBranch || null;
      const agentId = subtask.assignee || attempt?.agentId || null;
      const baseSha = subtask.meta?.baseSha || null;
      const baseBranch = subtask.meta?.baseBranch || null;
      const flight = attemptId ? seekFlights.get(attemptId) : null;
      if (flight?.integrating) {
        log.info('Steering interrupt skipped for post-send integrating attempt', {
          projectId, taskId: task.id, subtaskId: subtask.id, attemptId,
        });
        continue;
      }
      let aborted = false;
      if (attemptId) {
        aborted = executionContract.cancelAttempt(attemptId, 'steering_interrupt') !== false;
      }
      const payload = {
        projectId,
        projectDir,
        directive,
        store,
        task,
        subtask,
        attemptId,
        aborted,
        worktreePath,
        worktreeDirName,
        subtaskBranch,
        baseSha,
        baseBranch,
        agentId,
        cookieToken: flight?.cookieToken ?? agentCookies.get?.(agentId)?.token ?? null,
      };
      // Own the commit so seek's finally does not discard the worktree or
      // check the agent in before this wait finishes.
      if (flight && !flight.settled && !flight.committed) {
        flight.pending = payload;
        flight.interruptOwnsCommit = true;
      }
      // Cancel only aborts the controller. Salvage, requeue, and checkin wait
      // until the child has exited, matching the timeout path.
      const childSettled = await awaitAttemptChildExit(attemptId, flight);
      if (flight?.committed) {
        results.push(flight.result);
        continue;
      }
      if (!childSettled) {
        deferCommitAfterChildExit({ flight, attemptId, payload });
        if (worktreePath) {
          recordRetainedWorktree({
            projectDir,
            worktreePath,
            assignedBranch: subtaskBranch,
            reason: 'steering_interrupt_child_exit_timeout',
          });
        }
        log.warn('Steering interrupt child did not settle within 5500ms — retaining worktree fail-closed', {
          projectId, taskId: task.id, subtaskId: subtask.id, agentId, worktreePath,
        });
        results.push({
          aborted,
          pending: true,
          retained: true,
          salvage: null,
          subtaskId: subtask.id,
          taskId: task.id,
          branch: subtaskBranch,
          worktreePath,
          method: 'interrupt_redispatch',
          agentId,
        });
        continue;
      }
      if (flight && !flight.committed) {
        results.push(completeSteeringHandover(flight, { schedule: true }));
        continue;
      }
      results.push(commitSteeringRedispatch(payload));
    }
    return { delivered: true, mode: 'interrupt', results };
  }

  return {
    planTask,
    seekAndExecute,
    beginShutdown,
    isShuttingDown,
    applySteeringDelivery,
    reviewTask,
    heartbeatTick,
    recoverTasks,
    selectCircuitBreakerFallback, // exported for the fallback-rule tests (#103)
    canAgentClaimSubtaskNow, // exported for rankGraceMs contender filter tests (OPT3)
    subtaskClaimableByLocalAgent, // exported for provider-attempt & slot-demand tests (P1-1)
    slotDemandAgentEligible, // exported for provider-keyed circuit-breaker tests (P1-7)
    projectHasEligibleNonLocalPlanner, // exported for provider-keyed circuit-breaker tests (P1-7)
    countIdleEligiblePlanners, // exported for planner eligibility gate tests (OPT3)
    startHeartbeat,
    stopHeartbeat,
    watchdogCheck,
    runDeletedWorktreeSweep,
    startWatchdog,
    stopWatchdog,
    resetHeartbeatRunning: () => { heartbeatRunning = false; lastHeartbeatCompleted = Date.now(); },
    /** Test/ops: pretend a tick is stuck past the stall threshold (does not run work). */
    _simulateHeartbeatStallForTest: () => {
      heartbeatRunning = true;
      lastHeartbeatCompleted = Date.now() - HEARTBEAT_STALL_MS - 1;
    },
    /**
     * Test-only: arm the same auditTasksInFlight set the heartbeat reviewing
     * sweep consults. Production adds ids only inside reviewTask.
     */
    _setAuditInFlightForTest: (taskId, inFlight = true) => {
      if (!taskId) return;
      if (inFlight) auditTasksInFlight.add(taskId);
      else auditTasksInFlight.delete(taskId);
    },
    /** Test-only: inspect/seed the taskSpans side-table Map. */
    _getTaskSpanForTest: (taskId) => taskSpans.get(taskId) ?? null,
    _setTaskSpanForTest: (taskId, span) => {
      if (!taskId) return;
      if (span) taskSpans.set(taskId, span);
      else taskSpans.delete(taskId);
    },
    _taskSpanCountForTest: () => taskSpans.size,
    resetPatternScan: () => { lastPatternScanAt = 0; },
    setStrategistEvaluate,
    getHealthState,
    getPaceGateStatus,
    isPaceBucketListed,
    wakeIdleAgents,
    triggerPlanningPass,
    wakePacedAgents,
    setPaceOverride,
    isPaceAllowed,
    recordPaceDispatch,
    _lastPatternScanAt: () => lastPatternScanAt,
    _PATTERN_SCAN_COOLDOWN_MS: () => PATTERN_SCAN_COOLDOWN_MS,
    getAgentCookies: () => agentCookies,
    executionContract,
    poolArbiter,
    getExecutionContract: () => executionContract,
    getPoolArbiter: () => poolArbiter,
    reconcileOrphanedAttempts,
  };
}
