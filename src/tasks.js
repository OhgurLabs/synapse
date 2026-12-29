// Autonomous task system — CAS-protected task lifecycle with event logging.
// Council-designed v1: deterministic assignment, heartbeat-driven execution.

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, renameSync, unlinkSync, statSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { computeBackoffWithJitter } from './utils/backoff.js';
import { createLogger } from './logger.js';
import config from './config.js';
import { assertSafeProjectId } from './safe-id.js';
import { costTier, isLocalInference } from './provider-capabilities.js';
import { prioritizeCandidates, priorityComparator } from './agent-priority.js';
import {
  getDb,
  withProjectStateReader,
  getTaskStateVersion,
  taskToRow,
  rowToTask,
  subtaskToRow,
  rowToSubtask,
  queryActiveTasks,
  persistTasks,
  diffTaskState,
  stripTerminalDispatchPreviews,
} from './orchestrator/state-db.js';
import {
  applyConsultCas,
  applyConsultResult,
  applyOwnershipTransfer,
  applyEscalationResolution,
} from './orchestrator/consult-protocol.js';
import { meetsTierFloor, policyWithDefaults, tierForAgent } from './orchestrator/escalation-policy.js';
import {
  classifyProviderFailure,
  normalizeProviderAttempts,
  providerAttemptScore,
  recordProviderAttempt,
  sameProviderRetryDecision,
} from './orchestrator/provider-attempts.js';

const log = createLogger('tasks');

const NORMAL_RETRY_LIMIT = 3;
const VERBATIM_RETRY_LIMIT = 1;
const RETRY_BASE_BACKOFF_MS = 1000;
const RETRY_MAX_BACKOFF_MS = 30000;

export const CRASH_RESUME_CAP = 2;
export const RESTART_RESUME_CAP = 5;
export const RESTART_RESUME_WINDOW_CAP = 3;
export const RESTART_RESUME_WINDOW_MS = 30 * 60 * 1000;
const INTERRUPTED_RESUME_HARD_STOP_REASONS = new Set([
  'crash_resume_cap_exceeded',
  'restart_resume_cap_exceeded',
  'restart_resume_window_exceeded',
  'timeout_recovery_unsafe',
]);

/**
 * Shared retry budget for execution failures and owned timeouts.
 * Normal limit 3, verbatim limit 1. Exhausted is distinct from a stale fence.
 */
export function boundedRetryDecision(st, nowMs = Date.now()) {
  const maxRetries = st?.meta?.verbatim === true ? VERBATIM_RETRY_LIMIT : NORMAL_RETRY_LIMIT;
  const attempts = (st?.retryAttempts || 0) + 1;
  if (attempts > maxRetries) {
    return {
      outcome: 'exhausted',
      maxRetries,
      attempts: st?.retryAttempts || 0,
      reason: 'provider_attempts_exhausted',
    };
  }
  const backoffMs = computeBackoffWithJitter(attempts - 1, RETRY_BASE_BACKOFF_MS, RETRY_MAX_BACKOFF_MS);
  const lastRetryAt = new Date(nowMs).toISOString();
  return {
    outcome: 'retry',
    maxRetries,
    attempts,
    backoffMs,
    lastRetryAt,
    nextRetryAt: new Date(nowMs + backoffMs).toISOString(),
  };
}

const _deepFrozen = new WeakSet();

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (_deepFrozen.has(value) || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      deepFreeze(value[i], seen);
    }
  } else {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      deepFreeze(value[keys[i]], seen);
    }
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  _deepFrozen.add(value);
  return value;
}

const MAX_CAS_RETRIES = 3;
const SUBTASK_COOLDOWN_MS = 300000; // 5 minute cooldown for failed agents
const SCHEMA_VERSION = '1';

// Sanctioned terminal → done reconcile edges. This is the single source of
// truth: TASK_TRANSITIONS includes them so the state machine records the edge,
// while updateTaskStatus refuses them (it has no commitSha) and reconcileTask
// allows them only for an operator identity with a non-empty commitSha.
export const OPERATOR_RECONCILE_EDGES = Object.freeze({
  failed: Object.freeze(['done']),
  cancelled: Object.freeze(['done']),
});

// Valid status transitions (state machine)
const TASK_TRANSITIONS = {
  queued:    ['planning', 'executing', 'deferred', 'cancelled', 'failed'],  // executing: delegation tasks arrive pre-planned
  planning:  ['executing', 'deferred', 'failed', 'cancelled', 'queued'],
  executing: ['reviewing', 'deferred', 'failed', 'cancelled', 'planning'], // planning = interject
  reviewing: ['done', 'executing', 'failed', 'cancelled', 'sleeping'],  // sleeping = daemon cycle complete
  done:      [],
  sleeping:  ['planning', 'executing', 'cancelled', 'failed'],  // daemon: sleep → next cycle
  failed:    ['queued', ...OPERATOR_RECONCILE_EDGES.failed],  // queued: manual retry; done: operator reconcile only
  deferred:  ['queued', 'planning', 'cancelled', 'failed'],
  cancelled: [...OPERATOR_RECONCILE_EDGES.cancelled],  // operator reconcile only
  // Lifecycle park (lifecycle.js hard stops), entered by a direct write. Exits only:
  // the heartbeat resumes shell-reviewer parks itself; the operator owns every other park.
  awaiting_operator: ['queued', 'planning', 'executing', 'cancelled', 'failed'],
};

// Non-operator identities are matched case-insensitively so 'SYSTEM', 'Daemon',
// or 'Agent' cannot pass as an operator. Empty/whitespace strings are refused.
const NON_OPERATOR_IDENTITIES = new Set(['system', 'daemon', 'agent']);

function isOperatorActor(actor) {
  if (typeof actor !== 'string') return false;
  const id = actor.trim().toLowerCase();
  return id.length > 0 && !NON_OPERATOR_IDENTITIES.has(id);
}

const SUBTASK_TRANSITIONS = {
  queued:            ['claimed', 'cancelled'],
  claimed:           ['executing', 'queued', 'cancelled'],  // queued = unclaim/timeout
  executing:         ['done', 'failed', 'cancelled'],
  awaiting_operator: ['queued', 'failed', 'cancelled'],     // parked after crash/restart resume cap exceeded
  done:              [],
  failed:            ['queued'],  // requeue once
  cancelled:         [],
};

/**
 * A task leaves `awaiting_operator` two ways: the heartbeat resumes a
 * shell-reviewer park once its cause clears, or an operator moves it. Either
 * way the park marker goes with the park — the heartbeat planning branch and
 * recoverTasks still read `metadata.hardStop` as "parked" and would skip a
 * resumed task forever. Terminal exits keep it as the record of why the task stopped.
 */
function clearHardStopOnResume(task, fromStatus, toStatus) {
  if (fromStatus !== 'awaiting_operator' || TERMINAL_TASK_STATUSES.has(toStatus) || !task.metadata?.hardStop) return;
  const meta = { ...task.metadata };
  delete meta.hardStop;
  task.metadata = meta;
}

/**
 * Persist a bounded failureReason on transition to `failed`, preferring an
 * explicit reason and falling back to the first non-auto-terminalized failed
 * subtask error.
 */
function applyTaskFailureReason(task, reason) {
  const failedSubs = (task.subtasks || []).filter(
    st => st && st.status === 'failed' && typeof st.error === 'string' && st.error.trim()
  );
  const rootSubError = (
    failedSubs.find(st => !st.error.startsWith('Auto-terminalized: parent task marked '))
    || failedSubs[0]
  )?.error || '';
  const rawReason = (typeof reason === 'string' && reason.trim())
    ? reason.trim()
    : rootSubError.trim();
  if (rawReason) {
    task.failureReason = rawReason.slice(0, 500);
  }
}

/**
 * Operator resume of a task parked on exhausted provider attempts reopens
 * the exhausted subtask(s) with a fresh bounded retry/escalation budget
 * while keeping providerAttempts history intact for soft preference.
 */
/**
 * Operator-initiated requeue (failed/awaiting_operator -> queued) grants a fresh
 * retry and review budget so manually requeued work does not immediately hit the
 * previous run's exhausted requeue brake or review-cycle cap. System/strategist
 * requeues manage their own bounded counters and must never clear them.
 */
function resetBudgetsOnOperatorRequeue(task, toStatus, actor) {
  if (toStatus !== 'queued' || actor === 'system' || actor === 'strategist') return;
  delete task.requeueCount;
  delete task.requeueExhausted;
  delete task.backlogRetryCount;
  task.reviewCycle = 0;
  task.reviewIterationCount = 0;
  task.reviewIterations = 0;
  delete task.reworkInProgress;
  if (task.reviewAndRevise && typeof task.reviewAndRevise === 'object') {
    task.reviewAndRevise = { ...task.reviewAndRevise, currentIteration: 0 };
  }
  const nextMeta = (task.metadata && typeof task.metadata === 'object' && !Array.isArray(task.metadata))
    ? { ...task.metadata }
    : {};
  delete nextMeta.reviewBudgetExhausted;
  delete nextMeta.retryDisposition;
  nextMeta.validationBudgetEpoch = new Date().toISOString();
  if (nextMeta.escalation && typeof nextMeta.escalation === 'object' && !Array.isArray(nextMeta.escalation)) {
    const nextEsc = { ...nextMeta.escalation };
    delete nextEsc.requeueCount;
    delete nextEsc.reviewCycle;
    delete nextEsc.missingVerdictCycles;
    delete nextEsc.replanCount;
    nextMeta.escalation = nextEsc;
  }
  task.metadata = nextMeta;
  if (task.meta && typeof task.meta === 'object' && !Array.isArray(task.meta)) {
    const nextTaskMeta = { ...task.meta };
    delete nextTaskMeta.haltedByNoFixRejection;
    delete nextTaskMeta.verificationSnapshotSha;
    delete nextTaskMeta.candidateHeadSha;
    delete nextTaskMeta.candidateGeneration;
    delete nextTaskMeta.integratedCommitShas;
    task.meta = nextTaskMeta;
  }
}

function reopenExhaustedSubtasksOnOperatorResume(task, fromStatus, toStatus, actor, hardStopBeforeClear, updatedAt) {
  if (
    fromStatus !== 'awaiting_operator'
    || (toStatus !== 'queued' && toStatus !== 'executing')
    || !isOperatorActor(actor)
  ) {
    return;
  }
  const reason = hardStopBeforeClear?.reason || null;
  if (INTERRUPTED_RESUME_HARD_STOP_REASONS.has(reason)) {
    const targetSubtaskId = hardStopBeforeClear.subtaskId || null;
    for (const st of task.subtasks || []) {
      if (st.status !== 'awaiting_operator') continue;
      if (targetSubtaskId && st.id !== targetSubtaskId) continue;
      st.status = 'queued';
      st.assignee = null;
      st.claimedUntil = null;
      st.completedAt = null;
      delete st.claimedAt;
      delete st.claimedBy;
      delete st.claimToken;
      const nextMeta = {
        ...(st.meta || {}),
        attemptId: null,
        fenceToken: null,
      };
      delete nextMeta.parkReason;
      if (reason === 'crash_resume_cap_exceeded') {
        nextMeta.crashResumeCount = 0;
      } else if (reason !== 'timeout_recovery_unsafe') {
        nextMeta.restartResumeCount = 0;
        nextMeta.restartResumeTimestamps = [];
      }
      st.meta = nextMeta;
      st.updatedAt = updatedAt;
    }
    return;
  }
  if (reason !== 'provider_attempts_exhausted') {
    return;
  }
  const targetSubtaskId = hardStopBeforeClear.subtaskId || null;
  for (const st of task.subtasks || []) {
    if (st.status !== 'failed') continue;
    if (targetSubtaskId && st.id !== targetSubtaskId) continue;
    st.status = 'queued';
    st.assignee = null;
    st.claimedUntil = null;
    st.completedAt = null;
    delete st.claimedAt;
    delete st.claimedBy;
    delete st.failureReason;
    delete st.lastFailedAgentId;
    st.retryAttempts = 0;
    st.retryCount = 0;
    st.escalationCount = 0;
    st.nextRetryAt = null;
    st.backoffMs = 0;
    st.meta = {
      ...(st.meta || {}),
      attemptId: null,
      fenceToken: null,
      sameProviderRetries: 0,
      lastExhaustedError: st.error || hardStopBeforeClear.subtaskError || null,
    };
    st.updatedAt = updatedAt;
  }
}

// Integrity guard — auto-repairs subtask invariants before persistence.
// Previously threw on violations, which blocked ALL saves in the project
// and caused cascading failures. Now repairs and logs warnings.
function validateTaskIntegrity(task) {
  if (!task || typeof task !== 'object') throw new Error('Task integrity check failed: task missing');
  if (!task.id) throw new Error('Task integrity check failed: missing task.id');
  if (!TASK_TRANSITIONS[task.status] && !['done', 'failed', 'cancelled'].includes(task.status)) {
    throw new Error(`Task integrity check failed: invalid status '${task.status}' for ${task.id}`);
  }

  for (const st of task.subtasks || []) {
    if (!st.id) throw new Error(`Task integrity check failed: subtask without id in ${task.id}`);
    
    // Auto-repair: invalid subtask statuses (e.g., 'pending') → convert to 'queued'
    if (!SUBTASK_TRANSITIONS[st.status] && !['done', 'failed', 'cancelled'].includes(st.status)) {
      console.warn(`Auto-repair: invalid subtask status '${st.status}' → 'queued' on ${task.id}/${st.id}`);
      st.status = 'queued';
      delete st.completedAt;
      delete st.completedBy;
      delete st.assignee;
      delete st.claimedAt;
      delete st.claimedBy;
      delete st.claimedUntil;
      delete st.claimToken;
    }

    // Auto-repair: terminal subtasks must have completedAt
    const isTerminal = st.status === 'done' || st.status === 'failed' || st.status === 'cancelled';
    if (isTerminal && !st.completedAt) {
      st.completedAt = new Date().toISOString();
    }

    // Auto-repair: non-terminal subtasks must not have completedAt
    if (!isTerminal && st.completedAt) {
      delete st.completedAt;
      delete st.completedBy;
    }

    // Auto-repair: queued subtasks must not retain claims/assignees
    if (st.status === 'queued' && (st.assignee || st.claimedUntil)) {
      delete st.assignee;
      delete st.claimedAt;
      delete st.claimedBy;
      delete st.claimedUntil;
      delete st.claimToken;
    }
  }
}

/** A failure the operator acknowledged: bound to the failure it acknowledged (status + completion time). */
export function isTaskDismissed(task) {
  return Boolean(task?.dismissed) && task.dismissed.status === task.status
    && (task.dismissed.completedAt ?? null) === (task.completedAt ?? null);
}

export const TERMINAL_TASK_STATUSES = new Set(['done', 'failed', 'cancelled']);

/** hardStop.reason of approved work that waits for the operator to promote it (A13). */
export const OPERATOR_PROMOTION_HOLD_REASON = 'requires_operator_approval';

/** True when a finished review recorded that this task's code needs operator authority to merge. */
function needsOperatorPromotion(task) {
  return task?.metadata?.hardStop?.reason === OPERATOR_PROMOTION_HOLD_REASON
    || (task?.subtasks || []).some(st => st?.status === 'done' && st.authorizationRequirement?.items?.length > 0);
}

function operatorPromotionError(taskId) {
  const err = new Error(`Task ${taskId} is approved but needs operator promotion; only an operator can complete it`);
  err.code = 'OPERATOR_AUTHORIZATION_REQUIRED';
  err.statusCode = 409;
  return err;
}

const REVIEWER_SUBTASK_ROLES = new Set(['reviewer', 'verifier', 'auditor']);

/**
 * True for a review row: a reviewer, verifier or auditor subtask, or any audit.
 * The completion path, the review gate and the ownership check below must all
 * use this one test, or a verdict is parsed and then dropped, or never parsed.
 */
export function isReviewerSubtask(subtask) {
  const role = String(subtask?.role || '').trim().toLowerCase();
  const suggestedRole = String(subtask?.suggestedRole || '').trim().toLowerCase();
  return REVIEWER_SUBTASK_ROLES.has(role)
    || REVIEWER_SUBTASK_ROLES.has(suggestedRole)
    || subtask?.meta?.auditTask === true;
}

/** Only the agent a review row belongs to may record its verdict or authorization. */
function ownsReviewRow(st, agent) {
  if (!isReviewerSubtask(st)) return false;
  // A requeued row has no assignee; its earlier reviewer may still report late.
  return st.assignee ? st.assignee === agent : (st.workerHistory || []).includes(agent);
}
const NON_TERMINAL_SUBTASK_STATUSES = new Set(['queued', 'claimed', 'executing', 'awaiting_operator']);
export const KNOWN_TASK_CATEGORIES = new Set([
  'general',
  'dev',
  'ops',
  'implementation',
  'research',
  'review',
  'review_request',
  'design_decision',
  'architecture_design',
  'architecture_decision',
  'code_review',
  'status_check',
  'question',
  'simple_response',
  'delegation',
]);

function normalizeTaskCategory(taskCategory) {
  if (taskCategory === undefined || taskCategory === null) return null;
  const normalized = String(taskCategory).trim();
  return normalized || null;
}

export function normalizeSuggestedRole(role) {
  if (!role) return null;
  const normalized = String(role).trim().toLowerCase();
  if (normalized === 'executor') return 'implementer';
  return normalized;
}

function hasNonTerminalSubtasks(task) {
  return (task?.subtasks || []).some(st => NON_TERMINAL_SUBTASK_STATUSES.has(st?.status));
}

// Provider cost tiers — lower = preferred for autonomous work.
// Protects expensive/rate-limited providers (claude) from being burned on subtasks.
// When multiple agents match by skill, prefer the cheapest available.
export const PROVIDER_COST_TIER = {
  ollama: 0,   // free, unlimited (local GPU)
  codex:  1,   // $20/mo flat, generous limits
  gemini: 1,   // free tier or cheap sub
  claude: 2,   // $200/mo flat, 4x rate — fallback tier for unknown Claude agents
};

// Cost tier labels for API responses
export const COST_TIER_LABELS = {
  0: 'free',
  1: 'low',
  2: 'high',
};

// Per-agent cost tiers — override provider-level tier for model-differentiated
// agents. Empty by default: per-agent overrides belong in the operator's own
// deployment (agents not listed fall back to PROVIDER_COST_TIER[provider]).
export const AGENT_COST_TIER = {};

export function getAgentCostTier(agentId, provider) {
  if (AGENT_COST_TIER[agentId] !== undefined) return AGENT_COST_TIER[agentId];
  return costTier(provider && typeof provider === 'object' ? provider : { provider });
}

/**
 * Parse /task commands from user input.
 * Returns { command, args } or null.
 */
export function parseTaskCommand(text) {
  const trimmed = text.trim();

  if (trimmed === '/task' || trimmed === '/task list') {
    return { command: 'list', args: null };
  }

  // Handle hyphenated commands: /task create-daemon → command 'create-daemon'
  const match = trimmed.match(/^\/task\s+([\w-]+)(?:\s+(.+))?$/s);
  if (!match) return null;

  const command = match[1].toLowerCase();
  const args = match[2]?.trim() || null;
  const valid = ['create', 'create-daemon', 'list', 'show', 'cancel', 'interject', 'retry', 'status', 'pause', 'resume', 'done', 'fail'];
  if (!valid.includes(command)) return null;

  return { command, args };
}

const COMPLEXITY_RANK = { low: 1, medium: 2, high: 3 };

function applyComplexityGate(agentIds, agentMap, complexity, complexityGate) {
  if (!complexityGate || !complexity) return agentIds;
  const rank = COMPLEXITY_RANK[complexity] || 2;
  return agentIds.filter(id => {
    const provider = agentMap[id]?.provider;
    const maxComplexity = complexityGate[provider];
    if (!maxComplexity) return true; // no gate = unrestricted
    return rank <= (COMPLEXITY_RANK[maxComplexity] || 2);
  });
}

/**
 * Determine which agent should handle a subtask.
 * Complexity-aware routing with configurable priority order and complexity gating.
 *
 * Priority logic:
 *   1. If subtask has suggestedRole + complexity from planner, route by role+complexity:
 *      - implementer → cheapest eligible by cost tier (complexity gate applied)
 *      - reviewer → dedicated reviewer role first, then any Claude agent
 *      - architect → the roster's architect
 *      - researcher → Gem (Gemini)
 *   2. Fallback: skill match with cost-tier tiebreak (existing logic)
 *   3. Last resort: cheapest available
 *
 * @param {string} subtaskText - the subtask description
 * @param {string[]} availableAgentIds - agent IDs that aren't cooling down
 * @param {Object} agentMap - { id: agentInstance } map (agents must have .skills and .provider)
 * @param {Object} [subtaskMeta] - optional { complexity, suggestedRole } from planner
 * @param {Function} [permissionFilter] - optional permission filter function
 * @param {Object} [taskConfig] - optional { complexityGate } from config.tasks
 * Returns agent id.
 */
export function routeSubtask(subtaskText, availableAgentIds, agentMap = {}, subtaskMeta = {}, permissionFilter = null, taskConfig = null, scoreboard = null, contributorAgentIds = [], taskCategory = null, isAgentCoolingDown = null, circuitBreaker = null, busyAgents = null, agentPriority = null) {
  const { complexity = 'medium', suggestedRole = null, failedProviders = [] } = subtaskMeta;
  const normalizedRole = normalizeSuggestedRole(suggestedRole);
  // Legacy `failedProviders` and structured `meta.providerAttempts` normalize
  // into one attempt map. Binary hard-exclusion is replaced by soft
  // deprioritization: fewer capability failures ranks first, but every
  // eligible provider (including the sole one) stays in the pool.
  const attemptMap = normalizeProviderAttempts({
    failedProviders,
    meta: {
      providerAttempts: subtaskMeta?.providerAttempts
        ?? subtaskMeta?.meta?.providerAttempts
        ?? {},
    },
  });
  const attemptScoreOf = (id) => providerAttemptScore(attemptMap, agentMap[id]?.provider || id);
  // Operator priority is the primary ordering within each role-eligible set.
  // The existing cross-model and cost comparators break ties. A null priority
  // uses the default ordering.
  const priorityCmp = priorityComparator(agentPriority);

  // Governors are reserved for governance workflows — never route regular subtasks to them.
  availableAgentIds = availableAgentIds.filter(id => agentMap[id]?.role !== 'governor');

  // Apply permission filter first (Layer 1 — routing constraint)
  if (permissionFilter) {
    const eligible = permissionFilter(availableAgentIds, 'task:execute', agentMap);
    if (eligible.length > 0) availableAgentIds = eligible;
  }
  // Tier ladder: a human hold is not dispatchable. A required L1/L2/L3 tier
  // narrows the pool before cost ranking. Absent requiredTier keeps today's route.
  if (subtaskMeta?.humanHold === true || subtaskMeta?.requiredTier === 'human') return null;
  if (typeof subtaskMeta?.requiredTier === 'string' && ['L1', 'L2', 'L3'].includes(subtaskMeta.requiredTier)) {
    // Role defaults (reviewer → L2, architect → L3) apply when escalationTier
    // is unset. An explicit tier still wins inside tierForAgent.
    const effectivePolicy = policyWithDefaults(subtaskMeta.escalationPolicy);
    const tiered = availableAgentIds.filter(id => meetsTierFloor(agentMap[id], subtaskMeta.requiredTier, effectivePolicy));
    if (tiered.length === 0) return null;
    availableAgentIds = tiered;
  }

  // Apply complexity gate (filter out agents that can't handle this complexity)
  if (taskConfig?.complexityGate) {
    const gated = applyComplexityGate(availableAgentIds, agentMap, complexity, taskConfig.complexityGate);
    if (gated.length > 0) availableAgentIds = gated;
    // If all agents gated out, fall through with original set (graceful degradation)
  }

  // #105 strict mode: collapse the pool to the single highest-ranked
  // available agent. When NO ranked agent is available this returns [] —
  // downstream phases find nothing and callers' existing deferral/requeue
  // paths make the project QUEUE for its ranked agents (by design; no new
  // waiting machinery).
  //
  // EXCEPT reviewer selection: the design says reviewer-independence rules
  // SURVIVE priority. A strict collapse here would hand the review to the
  // work's own author whenever the top-ranked agent wrote the work (the
  // same-agent last-resort tier admits preferred reviewers) — strict must
  // not manufacture self-review while independent reviewers exist. Reviews
  // get rank-ORDERING (non-strict semantics) instead; found by the
  // retroactive C3 pass, pinned in route-subtask-priority.test.js.
  if (agentPriority?.strict && normalizedRole !== 'reviewer') {
    availableAgentIds = prioritizeCandidates(availableAgentIds, agentPriority);
  }

  // === REVIEWER SELECTION LOGIC (when suggestedRole is 'reviewer') ===
  if (normalizedRole === 'reviewer') {
    const contributorIdsSet = new Set(contributorAgentIds);

    const contributorModels = new Set(
      contributorAgentIds
        .map(id => agentMap[id]?.model)
        .filter(Boolean)
    );
    const contributorProviders = new Set(
      contributorAgentIds
        .map(id => agentMap[id]?.provider)
        .filter(Boolean)
    );

    const isReviewerEligible = ([id, a]) =>
      !!a &&
      (!a._status || a._status === 'active') &&
      // Operator's explicit "never review" — the code:review deny checkbox.
      !(a._denyActions || []).includes('code:review') &&
      (!busyAgents || !busyAgents.has(id)) && // busyAgents can be null if not passed
      (!isAgentCoolingDown || !isAgentCoolingDown(id)) && // isAgentCoolingDown can be null
      (!circuitBreaker || circuitBreaker.canRequest(id)); // circuitBreaker can be null

    // Review candidates (operator ruling 2026-08-15): reviewer-role agents and
    // architects (an architect designs and therefore reviews; a reviewer is an
    // architect restricted to review only). An explicit code:review grant (the
    // operator checkbox) still promotes any agent without a role change.
    // Developers are workers and are NEVER review candidates — a review must
    // not fall to the cheapest worker.
    const isPreferredReviewer = ([id, a]) => a.role === 'reviewer' || a.role === 'architect'
      || (a._permissions || []).includes('code:review');

    const sortReviewerCandidates = ([aId, a], [bId, b]) => {
      // #105: operator rank is the primary key; everything below tiebreaks.
      const pc = priorityCmp(aId, bId);
      if (pc !== 0) return pc;
      // Dedicated reviewers before architects: reviewers exist to review;
      // architects are the fallback reviewer tier (operator ruling 2026-08-15).
      const aDedicated = a.role === 'reviewer' ? 0 : 1;
      const bDedicated = b.role === 'reviewer' ? 0 : 1;
      if (aDedicated !== bDedicated) return aDedicated - bDedicated;
      // Prioritize agents whose skills match the taskCategory
      // If taskCategory is not provided, this will have no effect on sorting
      const aSkillMatch = (a.skills || []).includes(taskCategory) ? 0 : 1;
      const bSkillMatch = (b.skills || []).includes(taskCategory) ? 0 : 1;
      if (aSkillMatch !== bSkillMatch) return aSkillMatch - bSkillMatch;

      // Prefer cross-provider reviewers
      const aCrossProvider = contributorProviders.has(a.provider) ? 0 : 1;
      const bCrossProvider = contributorProviders.has(b.provider) ? 0 : 1;
      if (bCrossProvider !== aCrossProvider) return bCrossProvider - aCrossProvider;

      // Prefer cross-model reviewers
      const aCrossModel = contributorModels.has(a.model) ? 0 : 1;
      const bCrossModel = contributorModels.has(b.model) ? 0 : 1;
      if (bCrossModel !== aCrossModel) return bCrossModel - aCrossModel;

      // Soft provider-attempt preference: fewer capability failures first.
      const aScore = attemptScoreOf(aId);
      const bScore = attemptScoreOf(bId);
      if (aScore !== bScore) return aScore - bScore;

      return aId.localeCompare(bId);
    };

    const eligibleAgents = Object.entries(agentMap).filter(([id]) => availableAgentIds.includes(id));

    const preferredExcludingContributors = eligibleAgents
      .filter(isReviewerEligible)
      .filter(isPreferredReviewer)
      .filter(([id]) => !contributorIdsSet.has(id))
      .sort(sortReviewerCandidates);

    const crossModelReviewers = preferredExcludingContributors
      .filter(([, a]) => !contributorModels.has(a.model));
    const sameModelFallbackReviewers = preferredExcludingContributors
      .filter(([, a]) => contributorModels.has(a.model));

    // Tier 3 — ONLY when the project opted in (reviewDeveloperFallback):
    // any eligible non-contributor, non-governor agent, i.e. developers may
    // review when no reviewer/architect was available above.
    const developerFallbackReviewers = subtaskMeta?.allowDeveloperReviewFallback === true
      ? eligibleAgents
          .filter(isReviewerEligible)
          .filter(([id, a]) => !contributorIdsSet.has(id) && a.role !== 'governor')
          .sort(sortReviewerCandidates)
      : [];

    // Last resort: allow same-agent review only when NO independent agent is available.
    const sameAgentLastResortReviewers = eligibleAgents
      .filter(isReviewerEligible)
      .filter(isPreferredReviewer)
      .filter(([id]) => contributorIdsSet.has(id))
      .sort(sortReviewerCandidates);

    const reviewerEntry =
      crossModelReviewers[0] ||
      sameModelFallbackReviewers[0] ||
      developerFallbackReviewers[0] ||
      sameAgentLastResortReviewers[0] ||
      null;

    if (reviewerEntry) {
      return reviewerEntry[0];
    }
  }
  // === END REVIEWER SELECTION LOGIC ===

  // Phase 1: Cookies on the table — cheapest eligible agent picks up the task.
  //   Eligibility = role can do the work + complexity gate (already applied above).
  //   No hardcoded provider waterfalls — cost tier IS the priority.
  //   Complexity gate controls which tasks an agent can pick up; dial it back via
  //   config (e.g. SYNAPSE_TASK_OLLAMA_MAX_COMPLEXITY=medium) to restrict struggling agents.
  if (normalizedRole) {
    const byRole = (role) => availableAgentIds.filter(id => agentMap[id]?.role === role);
    const cheapestOf = (ids) => {
      if (!ids.length) return null;
      return ids.sort((a, b) => {
        // Soft provider-attempt preference: fewer capability failures first.
        const sc = attemptScoreOf(a) - attemptScoreOf(b);
        if (sc !== 0) return sc;
        // #105: operator rank first; cost tier is the fallback default.
        const pc = priorityCmp(a, b);
        if (pc !== 0) return pc;
        const ta = getAgentCostTier(a, agentMap[a]);
        const tb = getAgentCostTier(b, agentMap[b]);
        if (ta !== tb) return ta - tb;
        // Tiebreaker: prefer agent with higher success rate from scoreboard
        if (scoreboard) {
          const sa = scoreboard.getScore(a)?.successRate ?? 0.5;
          const sb = scoreboard.getScore(b)?.successRate ?? 0.5;
          if (sa !== sb) return sb - sa;
        }
        return 0;
      })[0];
    };

    // Implementers = developer role only. Reviewers are review-only architects
    // (operator ruling 2026-08-15): they never pick up implementation work.
    const allImplementers = () => availableAgentIds.filter(id =>
      agentMap[id]?.role === 'developer'
    );

    let candidate = null;

    if (normalizedRole === 'implementer') {
      candidate = cheapestOf(allImplementers());
    } else if (normalizedRole === 'reviewer') {
      // Reviewer tasks: reviewer-role agents first, then architects (architects
      // design and therefore review — reviewer is an architect restricted to
      // review only). NEVER developers: a review must not fall to the cheapest
      // worker (operator ruling 2026-08-15). No reviewer/architect ⇒ null, and
      // the caller skips the audit rather than mis-routing it.
      candidate = cheapestOf(byRole('reviewer'))
        || cheapestOf(byRole('architect'))
        || (subtaskMeta?.allowDeveloperReviewFallback === true ? cheapestOf(allImplementers()) : null);
      if (!candidate) return null;
    } else if (normalizedRole === 'architect') {
      // Architect tasks: prefer architect-role agents, fall back to cheapest implementer
      candidate = cheapestOf(byRole('architect'))
        || cheapestOf(allImplementers());
    } else if (normalizedRole === 'researcher') {
      candidate = cheapestOf(byRole('researcher'))
        || cheapestOf(allImplementers());
    }

    if (candidate) return candidate;
  }

  // Phase 2 & 3 use the general pool only — architects handle planning and
  // review, reviewers handle review only; neither is an implementation fallback.
  const generalPool = availableAgentIds.filter(id => !['architect', 'reviewer'].includes(agentMap[id]?.role));

  // Phase 2: Skill match with cost-tier tiebreak (fallback when no role metadata)
  const lower = subtaskText.toLowerCase();
  const scored = [];
  for (const id of generalPool) {
    const agent = agentMap[id];
    if (!agent?.skills?.length) continue;
    const score = agent.skills.filter(s => lower.includes(s)).length;
    if (score > 0) {
      const tier = getAgentCostTier(id, agent);
      scored.push({ id, score, tier });
    }
  }

  if (scored.length > 0) {
    // Soft provider-attempt preference first, then #105 operator rank, skill score, cost tier.
    scored.sort((a, b) => (attemptScoreOf(a.id) - attemptScoreOf(b.id))
      || priorityCmp(a.id, b.id) || (b.score - a.score) || (a.tier - b.tier));
    return scored[0].id;
  }

  // Phase 3: Last resort — operator rank first, then cheapest, scoreboard tiebreak
  const byTier = [...generalPool].sort((a, b) => {
    const sc = attemptScoreOf(a) - attemptScoreOf(b);
    if (sc !== 0) return sc;
    const pc = priorityCmp(a, b);
    if (pc !== 0) return pc;
    const ta = getAgentCostTier(a, agentMap[a]);
    const tb = getAgentCostTier(b, agentMap[b]);
    if (ta !== tb) return ta - tb;
    if (scoreboard) {
      const sa = scoreboard.getScore(a)?.successRate ?? 0.5;
      const sb = scoreboard.getScore(b)?.successRate ?? 0.5;
      if (sa !== sb) return sb - sa;
    }
    return 0;
  });
  return byTier[0];
}

/**
 * Serialize a task and subtask into a JSON-serializable bundle.
 * Used for preserving context during rejection → rework cycles.
 *
 * @param {Object} task - Task object from state.sqlite
 * @param {Object} [subtask] - Optional subtask object being worked on
 * @returns {Object} JSON-serializable bundle with task and subtask context
 */
function normalizeDeliberationState(deliberation) {
  if (!deliberation || typeof deliberation !== 'object') return null;
  return {
    enabled: Boolean(deliberation.enabled),
    sessionId: deliberation.sessionId || null,
    assignedAgents: Array.isArray(deliberation.assignedAgents) ? deliberation.assignedAgents : [],
  };
}

function normalizeTaskDeliberation(task) {
  if (!task || typeof task !== 'object') return task;
  const normalized = normalizeDeliberationState(task.deliberation);
  task.deliberation = normalized || { enabled: false, sessionId: null, assignedAgents: [] };
  return task;
}

export function serializeTaskBundle(task, subtask = null) {
  if (!task) {
    throw new Error('Task is required for serialization');
  }

  const bundle = {
    // Task-level context fields
    taskId: task.id,
    title: task.title,
    description: task.description,
    context: task.context || null,
    plan: task.plan || null,
    delegationContext: task.delegationContext || null,
    reviewCycle: task.reviewCycle || 0,
    reviewFindings: task.reviewFindings || [],
    touchedFiles: task.touchedFiles || [],
    gitBaseline: task.gitBaseline || null,
    traceContext: task.traceContext || null,
    doneCriteria: task.doneCriteria || null,
    campaignId: task.campaignId || null,
    milestoneId: task.milestoneId || null,
    deliberation: normalizeDeliberationState(task.deliberation),
    suggestedTools: task.suggestedTools || [],
    rationale: task.rationale || null,
  };

  // Subtask-level fields (if subtask provided)
  if (subtask) {
    bundle.subtask = {
      id: subtask.id,
      text: subtask.text,
      status: subtask.status,
      assignee: subtask.assignee || null,
      claimedUntil: subtask.claimedUntil || null,
      retryCount: subtask.retryCount || 0,
      result: subtask.result || null,
      error: subtask.error || null,
      meta: subtask.meta || null,
      complexity: subtask.complexity || 'medium',
      suggestedRole: subtask.suggestedRole || null,
      toolResults: subtask.toolResults || [],
      // Messages array (if stored in meta)
      messages: subtask.meta?.messages || [],
      createdAt: subtask.createdAt,
      startedAt: subtask.startedAt,
      completedAt: subtask.completedAt,
      updatedAt: subtask.updatedAt,
    };
  }

  return bundle;
}

/**
 * Error thrown when rehydrateTaskBundle receives null/undefined input.
 */
export class BundleNotFoundError extends Error {
  constructor(message = 'Task bundle not found or is null') {
    super(message);
    this.name = 'BundleNotFoundError';
    this.code = 'BUNDLE_NOT_FOUND';
  }
}

/**
 * Rehydrate a serialized task context bundle produced by serializeTaskBundle.
 *
 * Validates the bundle shape, restores messages, attachments, and session
 * metadata, and returns an object matching the original task/subtask shape.
 *
 * @param {object|null|undefined} serializedBundle - Output of serializeTaskBundle / JSON.parse
 * @returns {{ taskId, title, description, context, plan, delegationContext,
 *             reviewCycle, reviewFindings, touchedFiles, gitBaseline,
 *             traceContext, doneCriteria, campaignId, milestoneId, deliberation,
 *             subtask?: object, messages: array, attachments: array,
 *             sessionMeta: object }}
 * @throws {BundleNotFoundError} if serializedBundle is null/undefined
 * @throws {Error} if the bundle is missing required fields (corrupt bundle)
 */
export function rehydrateTaskBundle(serializedBundle) {
  if (serializedBundle == null) {
    throw new BundleNotFoundError();
  }

  // Validate required fields
  if (!serializedBundle.taskId || typeof serializedBundle.taskId !== 'string') {
    throw new Error('Invalid task bundle: missing or invalid taskId');
  }
  if (!serializedBundle.title || typeof serializedBundle.title !== 'string') {
    throw new Error('Invalid task bundle: missing or invalid title');
  }

  // Restore top-level task fields
  const rehydrated = {
    taskId: serializedBundle.taskId,
    title: serializedBundle.title,
    description: serializedBundle.description || null,
    context: serializedBundle.context || null,
    plan: serializedBundle.plan || null,
    delegationContext: serializedBundle.delegationContext || null,
    reviewCycle: typeof serializedBundle.reviewCycle === 'number' ? serializedBundle.reviewCycle : 0,
    reviewFindings: Array.isArray(serializedBundle.reviewFindings) ? serializedBundle.reviewFindings : [],
    touchedFiles: Array.isArray(serializedBundle.touchedFiles) ? serializedBundle.touchedFiles : [],
    gitBaseline: serializedBundle.gitBaseline || null,
    traceContext: serializedBundle.traceContext || null,
    doneCriteria: serializedBundle.doneCriteria || null,
    campaignId: serializedBundle.campaignId || null,
    milestoneId: serializedBundle.milestoneId || null,
    deliberation: normalizeDeliberationState(serializedBundle.deliberation)
      || { enabled: false, sessionId: null, assignedAgents: [] },
    suggestedTools: Array.isArray(serializedBundle.suggestedTools) ? serializedBundle.suggestedTools : [],
    rationale: serializedBundle.rationale || null,
    // Top-level messages/attachments/sessionMeta (from rework-context-bundle.js shape)
    messages: Array.isArray(serializedBundle.messages) ? serializedBundle.messages : [],
    attachments: Array.isArray(serializedBundle.attachments) ? serializedBundle.attachments : [],
    sessionMeta: serializedBundle.sessionMeta && typeof serializedBundle.sessionMeta === 'object'
      ? {
          agentId: serializedBundle.sessionMeta.agentId || null,
          provider: serializedBundle.sessionMeta.provider || null,
          traceContext: serializedBundle.sessionMeta.traceContext || null,
          touchedFiles: Array.isArray(serializedBundle.sessionMeta.touchedFiles)
            ? serializedBundle.sessionMeta.touchedFiles
            : [],
          gitBaseline: serializedBundle.sessionMeta.gitBaseline || null,
          claimTime: serializedBundle.sessionMeta.claimTime || null,
          retryCount: typeof serializedBundle.sessionMeta.retryCount === 'number'
            ? serializedBundle.sessionMeta.retryCount
            : 0,
          maxRetries: serializedBundle.sessionMeta.maxRetries || null,
        }
      : { agentId: null, provider: null, traceContext: null, touchedFiles: [], gitBaseline: null,
          claimTime: null, retryCount: 0, maxRetries: null },
  };

  // Restore subtask if present
  if (serializedBundle.subtask && typeof serializedBundle.subtask === 'object') {
    const st = serializedBundle.subtask;
    rehydrated.subtask = {
      id: st.id || null,
      text: st.text || null,
      status: st.status || null,
      assignee: st.assignee || null,
      claimedUntil: st.claimedUntil || null,
      retryCount: typeof st.retryCount === 'number' ? st.retryCount : 0,
      result: st.result || null,
      error: st.error || null,
      meta: st.meta || null,
      complexity: st.complexity || 'medium',
      suggestedRole: st.suggestedRole || null,
      toolResults: Array.isArray(st.toolResults) ? st.toolResults : [],
      messages: Array.isArray(st.messages) ? st.messages : [],
      createdAt: st.createdAt || null,
      startedAt: st.startedAt || null,
      completedAt: st.completedAt || null,
      updatedAt: st.updatedAt || null,
    };
  }

  return rehydrated;
}

/**
 * Save a context bundle to durable storage using atomic write-rename pattern.
 * Path: .synapse/projects/<projectId>/context-bundles/<taskId>.json
 *
 * @param {Object} stateManager - StateManager instance
 * @param {string} projectId - The project identifier
 * @param {string} taskId - The task identifier
 * @param {Object} bundle - The serialized bundle object to persist
 * @throws {Error} If write or rename fails
 */
export function saveContextBundle(stateManager, projectId, taskId, bundle) {
  // Path-safe ids only (projectId + taskId appear in the filesystem path).
  if (!projectId || typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(projectId) || projectId.length > 128) {
    throw new Error(`Invalid projectId for context bundle: "${String(projectId).slice(0, 80)}"`);
  }
  if (!taskId || typeof taskId !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(taskId) || taskId.length > 200 || taskId.includes('..')) {
    throw new Error(`Invalid taskId for context bundle: "${String(taskId).slice(0, 80)}"`);
  }
  const bundleDir = join(stateManager.projectsDir, projectId, 'context-bundles');
  const bundlePath = join(bundleDir, `${taskId}.json`);
  const tmpPath = `${bundlePath}.tmp.${process.pid}`;

  try {
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(bundle, null, 2) + '\n');
    renameSync(tmpPath, bundlePath);
    log.debug('Context bundle saved', { projectId, taskId, path: bundlePath });
  } catch (err) {
    // Clean up temp file if it exists
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

/**
 * Load a context bundle from durable storage.
 * Path: .synapse/projects/<projectId>/context-bundles/<taskId>.json
 *
 * @param {Object} stateManager - StateManager instance
 * @param {string} projectId - The project identifier
 * @param {string} taskId - The task identifier
 * @returns {Object|null} The deserialized bundle, or null if not found
 * @throws {Error} If read or parse fails (except for missing file)
 */
export function loadContextBundle(stateManager, projectId, taskId) {
  if (!projectId || typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(projectId) || projectId.length > 128) {
    throw new Error(`Invalid projectId for context bundle: "${String(projectId).slice(0, 80)}"`);
  }
  if (!taskId || typeof taskId !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(taskId) || taskId.length > 200 || taskId.includes('..')) {
    throw new Error(`Invalid taskId for context bundle: "${String(taskId).slice(0, 80)}"`);
  }
  const bundlePath = join(stateManager.projectsDir, projectId, 'context-bundles', `${taskId}.json`);

  if (!existsSync(bundlePath)) {
    return null;
  }

  try {
    const content = readFileSync(bundlePath, 'utf-8');
    const bundle = JSON.parse(content);
    log.debug('Context bundle loaded', { projectId, taskId, path: bundlePath });
    return bundle;
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export class TaskManager {
  constructor(stateManager) {
    this.stateManager = stateManager;
    // Track requeue attempts: subtask key → count
    this._requeueCounts = new Map();
    // Track completed tasks per project for audit scheduling
    this._completedSinceAudit = new Map();
    // Optional event hook — set by orchestrator to emit webhook events
    this._onEvent = null;
    // Optional after-save hook — set by orchestrator for snapshot persistence
    this._afterSave = null;
    // Optional deliberation protocol instance — set by orchestrator for multi-agent deliberation
    this._deliberationProtocol = null;
    // Phase 1A: listeners notified on claim expiry, subtask requeue/cancel, or task cancel
    this._invalidationListeners = new Set();
    // Version- and DB-mtime-keyed snapshot cache for TaskManager.load()
    this._loadCache = new Map();
  }

  onSubtaskInvalidated(fn) {
    if (typeof fn === 'function') this._invalidationListeners.add(fn);
    return () => this._invalidationListeners.delete(fn);
  }

  _notifyInvalidated(event) {
    for (const fn of this._invalidationListeners) {
      try { fn(event); } catch { /* non-fatal */ }
    }
  }

  setOnEvent(fn) { this._onEvent = fn; }
  setAfterSave(fn) { this._afterSave = fn; }
  setDeliberationProtocol(protocol) { this._deliberationProtocol = protocol; }

  /** Save a context bundle for a task. */
  saveContextBundle(projectId, taskId, bundle) {
    return saveContextBundle(this.stateManager, projectId, taskId, bundle);
  }

  /** Load a context bundle for a task. */
  loadContextBundle(projectId, taskId) {
    return loadContextBundle(this.stateManager, projectId, taskId);
  }

  /** Check if an audit should be triggered for this project. */
  shouldAudit(projectId, auditInterval, hasFailures, auditOnFailure) {
    if (auditOnFailure && hasFailures) return true;
    const count = this._completedSinceAudit.get(projectId) || 0;
    return count > 0 && (count % auditInterval === 0);
  }

  /** Record that a task completed in this project. */
  recordTaskCompletion(projectId) {
    const count = this._completedSinceAudit.get(projectId) || 0;
    this._completedSinceAudit.set(projectId, count + 1);
  }

  /** Reset the audit counter after an audit runs. */
  resetAuditCounter(projectId) {
    this._completedSinceAudit.set(projectId, 0);
  }

  _eventsPath(projectId) {
    assertSafeProjectId(projectId);
    return join(this.stateManager.projectsDir, projectId, 'task-events.jsonl');
  }

  _todoPath(projectId) {
    const proj = this.stateManager.getProject(projectId);
    const projectDir = proj?.projectDir || join(this.stateManager.projectsDir, projectId);
    return join(projectDir, 'TASKS.md');
  }

  /**
   * Snapshot a single task's state for transactional rollback.
   */
  snapshotTaskState(projectId, taskId) {
    const data = this.load(projectId);
    const task = data.tasks.find(t => t.id === taskId);
    if (!task) return null;
    return {
      version: data.version,
      task: JSON.parse(JSON.stringify(task)),
    };
  }

  /**
   * Restore a task from a previously captured snapshot. Used to rollback
   * partial updates when provider execution fails mid-flight.
   *
   * MUST NOT replace the whole task. persistTasks is delete-then-insert of
   * every subtask, so a wholesale snapshot write clobbers siblings that
   * completed (or had their result rewritten) after the snapshot was
   * taken. That is the voxel-continuous st_11 loop: garden-verify st_7's
   * Result rewrite survived seconds, then a provider_error restore of a
   * different child restored the 04:43 narration and resurrected this
   * subtask. Scope the rollback to the failed child; never resurrect
   * done/cancelled/failed siblings.
   *
   * @param {string} [opts.subtaskId] If set, only that subtask is rolled
   *   back (when it is still non-terminal). Other children are left as they
   *   currently are. Callers that know which child failed should pass this.
   */
  restoreTaskState(projectId, snapshot, reason = 'rollback', { subtaskId } = {}) {
    if (!snapshot || !snapshot.task) return null;
    return this._saveWithIntegrity(projectId, (d) => {
      const idx = d.tasks.findIndex(t => t.id === snapshot.task.id);
      if (idx === -1) throw new Error(`Task not found during restore: ${snapshot.task.id}`);
      const current = d.tasks[idx];
      const snapSubs = new Map(
        (snapshot.task.subtasks || []).map(s => [s.id, JSON.parse(JSON.stringify(s))]),
      );

      current.subtasks = (current.subtasks || []).map((cur) => {
        const old = snapSubs.get(cur.id);
        if (!old) return cur;
        // Terminal work is the source of truth. A stale snapshot must not
        // resurrect a done child or wipe a Result rewrite.
        if (TERMINAL_TASK_STATUSES.has(cur.status)) return cur;
        if (subtaskId && cur.id !== subtaskId) return cur;
        return old;
      });

      current.updatedAt = new Date().toISOString();
      current.rollbackReason = reason;
      d.tasks[idx] = current;
      return d;
    }, 'restore_task_state');
  }

  // --- Persistence (CAS-protected) ---

  _dbMtimeKey(projectDir) {
    const dbPath = join(projectDir, 'state.sqlite');
    const walPath = `${dbPath}-wal`;
    let dbKey = 'missing';
    let walKey = 'missing';
    try {
      const s = statSync(dbPath);
      dbKey = `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch { /* missing */ }
    try {
      const ws = statSync(walPath);
      walKey = `${ws.ino}:${ws.size}:${ws.mtimeMs}`;
    } catch { /* missing */ }
    return `${dbKey}|${walKey}`;
  }

  _invalidateLoadCache(projectId) {
    if (projectId) this._loadCache.delete(projectId);
    else this._loadCache.clear();
  }

  /**
   * Update _loadCache after a successful persistTasks without forcing a full
   * DB reload or cloning untouched tasks/subtasks. Only dirty tasks/subtasks
   * are normalized through taskToRow/rowToTask and subtaskToRow/rowToSubtask
   * so cached state matches SQLite (including terminal preview stripping) and
   * stays isolated from caller mutations to the returned objects.
   */
  _updateLoadCacheAfterSave(projectId, nextVersion, mtimeKey, nextTasks, prevCached, diff) {
    if (!prevCached || !diff || !Array.isArray(nextTasks)) {
      this._invalidateLoadCache(projectId);
      return;
    }
    const prevTasks = prevCached.snapshot?.tasks || [];
    const dirtyTaskIds = new Set();
    for (let i = 0; i < diff.tasksToUpsert.length; i++) {
      dirtyTaskIds.add(diff.tasksToUpsert[i].id);
    }
    const dirtySubtasksByTask = new Map();
    for (let i = 0; i < diff.subtasksToUpsert.length; i++) {
      const { taskId, subtask } = diff.subtasksToUpsert[i];
      let set = dirtySubtasksByTask.get(taskId);
      if (!set) {
        set = new Set();
        dirtySubtasksByTask.set(taskId, set);
      }
      set.add(subtask.id);
    }
    const deletedSubtasksByTask = new Map();
    for (let i = 0; i < diff.subtaskKeysToDelete.length; i++) {
      const [taskId, subtaskId] = diff.subtaskKeysToDelete[i];
      let set = deletedSubtasksByTask.get(taskId);
      if (!set) {
        set = new Set();
        deletedSubtasksByTask.set(taskId, set);
      }
      set.add(subtaskId);
    }

    const sameTaskOrder = prevTasks.length === nextTasks.length;
    let prevTaskById = null;
    if (!sameTaskOrder) {
      prevTaskById = new Map();
      for (let i = 0; i < prevTasks.length; i++) {
        prevTaskById.set(prevTasks[i].id, prevTasks[i]);
      }
    }

    const updatedTasks = new Array(nextTasks.length);
    const byId = new Map();
    for (let i = 0; i < nextTasks.length; i++) {
      const task = nextTasks[i];
      let prevTask;
      if (sameTaskOrder) {
        if (prevTasks[i].id === task.id) {
          prevTask = prevTasks[i];
        } else {
          if (!prevTaskById) {
            prevTaskById = new Map();
            for (let k = 0; k < prevTasks.length; k++) {
              prevTaskById.set(prevTasks[k].id, prevTasks[k]);
            }
          }
          prevTask = prevTaskById.get(task.id);
        }
      } else {
        prevTask = prevTaskById.get(task.id);
      }

      const taskDirty = !prevTask || dirtyTaskIds.has(task.id);
      const dirtySubs = dirtySubtasksByTask.get(task.id);
      const deletedSubs = deletedSubtasksByTask.get(task.id);
      const curSubs = task.subtasks || [];
      const prevSubs = prevTask ? (prevTask.subtasks || []) : [];

      let subsOrderChanged = false;
      if (!taskDirty && !dirtySubs && !deletedSubs && prevTask) {
        if (curSubs.length !== prevSubs.length) {
          subsOrderChanged = true;
        } else {
          for (let j = 0; j < curSubs.length; j++) {
            if (curSubs[j].id !== prevSubs[j].id) {
              subsOrderChanged = true;
              break;
            }
          }
        }
      }

      if (!taskDirty && !dirtySubs && !deletedSubs && !subsOrderChanged) {
        updatedTasks[i] = prevTask;
        byId.set(prevTask.id, prevTask);
        continue;
      }

      let cachedTask;
      if (taskDirty) {
        cachedTask = rowToTask(taskToRow(task, projectId));
        normalizeTaskDeliberation(cachedTask);
      } else {
        cachedTask = { ...prevTask };
      }

      if (curSubs.length === 0) {
        cachedTask.subtasks = [];
      } else if (prevTask && !dirtySubs && !deletedSubs && !subsOrderChanged) {
        cachedTask.subtasks = prevSubs;
      } else {
        const sameSubOrder = prevTask && prevSubs.length === curSubs.length;
        let prevSubById = null;
        if (prevTask && !sameSubOrder) {
          prevSubById = new Map();
          for (let j = 0; j < prevSubs.length; j++) {
            prevSubById.set(prevSubs[j].id, prevSubs[j]);
          }
        }
        const nextSubs = new Array(curSubs.length);
        for (let j = 0; j < curSubs.length; j++) {
          const st = curSubs[j];
          let prevSub;
          if (prevTask) {
            if (sameSubOrder && prevSubs[j].id === st.id) {
              prevSub = prevSubs[j];
            } else {
              if (!prevSubById) {
                prevSubById = new Map();
                for (let k = 0; k < prevSubs.length; k++) {
                  prevSubById.set(prevSubs[k].id, prevSubs[k]);
                }
              }
              prevSub = prevSubById.get(st.id);
            }
          }
          if (!prevSub || (dirtySubs && dirtySubs.has(st.id))) {
            nextSubs[j] = rowToSubtask(subtaskToRow(st, task.id, projectId));
          } else {
            nextSubs[j] = prevSub;
          }
        }
        cachedTask.subtasks = nextSubs;
      }

      updatedTasks[i] = cachedTask;
      byId.set(cachedTask.id, cachedTask);
    }

    this._loadCache.set(projectId, {
      version: nextVersion,
      mtimeKey,
      snapshot: { schemaVersion: SCHEMA_VERSION, version: nextVersion, tasks: updatedTasks },
      byId,
    });
  }

  /**
   * Zero-clone read path for strictly read-only callers. Returns the cached
   * snapshot directly without structuredClone(). Callers MUST NOT mutate the
   * returned object, its tasks array, or any nested task/subtask fields.
   */
  _loadReadOnly(projectId) {
    return this.load(projectId, { clone: false });
  }

  load(projectId, { readOnly = false, clone = true, touch = true } = {}) {
    try {
      const projectDir = join(this.stateManager.projectsDir, projectId);
      const read = db => {
        if (!db) {
          this._loadCache.delete(projectId);
          return { schemaVersion: SCHEMA_VERSION, version: 0, tasks: [] };
        }
        const version = getTaskStateVersion(db, projectId);
        const mtimeKey = this._dbMtimeKey(projectDir);
        const cached = this._loadCache.get(projectId);
        if (cached && cached.version === version && cached.mtimeKey === mtimeKey) {
          return clone ? structuredClone(cached.snapshot) : cached.snapshot;
        }
        const taskRows = db.prepare('SELECT * FROM tasks WHERE project_id = ?').all(projectId);
        let tasks = [];
        if (taskRows.length > 0) {
          const subtaskRows = db.prepare('SELECT * FROM subtasks WHERE project_id = ? ORDER BY sort_order ASC, rowid ASC').all(projectId);
          const subtasksByTask = new Map();
          for (const srow of subtaskRows) {
            let list = subtasksByTask.get(srow.task_id);
            if (!list) {
              list = [];
              subtasksByTask.set(srow.task_id, list);
            }
            list.push(rowToSubtask(srow));
          }
          tasks = taskRows.map(row => {
            const task = rowToTask(row);
            task.subtasks = subtasksByTask.get(task.id) || [];
            return task;
          });
          tasks.forEach(normalizeTaskDeliberation);
        }
        const snapshot = { schemaVersion: SCHEMA_VERSION, version, tasks };
        if (!readOnly) {
          const byId = new Map();
          for (let i = 0; i < tasks.length; i++) {
            byId.set(tasks[i].id, tasks[i]);
          }
          this._loadCache.set(projectId, { version, mtimeKey, snapshot, byId });
        }
        return clone ? structuredClone(snapshot) : snapshot;
      };
      return readOnly ? withProjectStateReader(projectDir, read, { touch }) : read(getDb(projectDir));
    } catch (err) {
      if (readOnly) throw err;
      this._loadCache.delete(projectId);
      // Fail LOUD, not silent. Readers get an empty snapshot so views degrade
      // gracefully, but _loadFailed marks it poisoned: persistTasks is
      // delete-then-insert, so saving an empty snapshot from a failed load
      // would destroy every task in the project.
      log.error('Task load failed — returning empty read-only snapshot', { projectId, error: err.message });
      const failedTasks = [];
      Object.defineProperty(failedTasks, '_loadFailed', { value: true });
      return { schemaVersion: SCHEMA_VERSION, version: 0, tasks: failedTasks, _loadFailed: true };
    }
  }

  _saveWithIntegrity(projectId, mutator, label = 'save_with_integrity') {
    return this._saveWithRetry(projectId, (data) => {
      const next = mutator(data);
      const tasks = next?.tasks || [];
      for (const t of tasks) validateTaskIntegrity(t);
      return next;
    });
  }

  _saveWithRetry(projectId, mutator) {
    this.stateManager.assertProjectCommittedWritable?.(projectId);
    for (let i = 0; i < MAX_CAS_RETRIES; i++) {
      const data = this.load(projectId);
      if (data._loadFailed) {
        throw new Error(`Refusing to persist ${projectId}: task state failed to load (saving would wipe existing data)`);
      }
      // load() caches an unmutated snapshot and hands back a structuredClone,
      // so the cached tasks array is a clean baseline for dirty-row diffing.
      const cached = this._loadCache.get(projectId);
      const previousTasks = (cached && cached.version === data.version)
        ? cached.snapshot.tasks
        : undefined;
      const modified = mutator(data);
      if (
        modified &&
        modified !== data &&
        typeof modified.version === 'number' &&
        modified.version !== data.version
      ) {
        const err = new Error(
          `Refusing to persist ${projectId}: mutator returned stale snapshot version ${modified.version} (expected ${data.version})`
        );
        err.code = 'TASK_STALE_SNAPSHOT';
        throw err;
      }
      const diff = (previousTasks && modified && Array.isArray(modified.tasks))
        ? diffTaskState(previousTasks, modified.tasks)
        : null;
      if (diff && !diff.hasChanges) {
        modified.version = data.version;
        return modified;
      }
      try {
        const projectDir = join(this.stateManager.projectsDir, projectId);
        const db = getDb(projectDir);
        persistTasks(db, projectId, modified.tasks, {
          expectedVersion: data.version,
          previousTasks,
          diff,
        });
        const nextVersion = data.version + 1;
        modified.version = nextVersion;
        const mtimeKey = this._dbMtimeKey(projectDir);
        this._updateLoadCacheAfterSave(projectId, nextVersion, mtimeKey, modified.tasks, cached, diff);
        if (this._afterSave) this._afterSave(projectId);
        return modified;
      } catch (err) {
        if (err?.code === 'TASK_VERSION_CONFLICT') {
          this._invalidateLoadCache(projectId);
        }
        const retryable = err?.code === 'TASK_VERSION_CONFLICT' ||
          err?.code === 'SQLITE_BUSY' || err?.code === 'SQLITE_LOCKED';
        if (!retryable || i === MAX_CAS_RETRIES - 1) throw err;
      }
    }
  }

  /**
   * Copy-on-write single-task CAS mutator. Avoids cloning the entire project
   * snapshot when mutating one task: loads via clone: false, locates the target
   * task in O(1) via _loadCache.byId, shallow-copies data.tasks, clones only
   * the target task, and persists only dirty rows with CAS protection.
   * Passes null as the second argument when taskId is absent so callers keep
   * their exact error/return semantics.
   */
  _mutateTaskWithRetry(projectId, taskId, mutator, { validateIntegrity = false } = {}) {
    this.stateManager.assertProjectCommittedWritable?.(projectId);
    for (let i = 0; i < MAX_CAS_RETRIES; i++) {
      const data = this.load(projectId, { clone: false });
      if (data._loadFailed) {
        throw new Error(`Refusing to persist ${projectId}: task state failed to load (saving would wipe existing data)`);
      }
      const cached = this._loadCache.get(projectId);
      const previousTasks = (cached && cached.version === data.version)
        ? cached.snapshot.tasks
        : undefined;
      const targetTask = (cached && cached.snapshot === data && cached.byId)
        ? (cached.byId.get(taskId) ?? null)
        : (data.tasks.find(t => t.id === taskId) ?? null);
      const targetIdx = targetTask ? data.tasks.indexOf(targetTask) : -1;
      const taskClone = (targetTask && targetIdx !== -1) ? structuredClone(targetTask) : null;
      const tasksCopy = data.tasks.slice();
      if (taskClone) {
        tasksCopy[targetIdx] = taskClone;
      }
      const dataCopy = { ...data, tasks: tasksCopy };
      const modified = mutator(dataCopy, taskClone);
      if (validateIntegrity && taskClone) {
        validateTaskIntegrity(taskClone);
      }
      const diff = (previousTasks && modified && Array.isArray(modified.tasks))
        ? diffTaskState(previousTasks, modified.tasks)
        : null;
      if (diff && !diff.hasChanges) {
        modified.version = data.version;
        return modified;
      }
      try {
        const projectDir = join(this.stateManager.projectsDir, projectId);
        const db = getDb(projectDir);
        persistTasks(db, projectId, modified.tasks, {
          expectedVersion: data.version,
          previousTasks,
          diff,
        });
        const nextVersion = data.version + 1;
        modified.version = nextVersion;
        const mtimeKey = this._dbMtimeKey(projectDir);
        this._updateLoadCacheAfterSave(projectId, nextVersion, mtimeKey, modified.tasks, cached, diff);
        if (this._afterSave) this._afterSave(projectId);
        return modified;
      } catch (err) {
        if (err?.code === 'TASK_VERSION_CONFLICT') {
          this._invalidateLoadCache(projectId);
        }
        const retryable = err?.code === 'TASK_VERSION_CONFLICT' ||
          err?.code === 'SQLITE_BUSY' || err?.code === 'SQLITE_LOCKED';
        if (!retryable || i === MAX_CAS_RETRIES - 1) throw err;
      }
    }
  }

  /**
   * Wholesale state replacement for snapshot restore. Mirrors
   * CampaignManager.restoreState: persistTasks without expectedVersion
   * bumps the version unconditionally so a restore invalidates every
   * in-flight CAS writer instead of losing to one.
   * @param {string} projectId
   * @param {Object} data - snapshot payload shaped like load(): { tasks: [...] }
   */
  restoreState(projectId, data) {
    assertSafeProjectId(projectId);
    if (!data || !Array.isArray(data.tasks)) {
      throw new Error(`Refusing task restore for ${projectId}: payload has no tasks array`);
    }
    const projectDir = join(this.stateManager.projectsDir, projectId);
    const db = getDb(projectDir);
    persistTasks(db, projectId, data.tasks);
    this._invalidateLoadCache(projectId);
    if (this._afterSave) this._afterSave(projectId);
    return { restored: data.tasks.length };
  }

  /** Check if user has access to an entity (owner or sharedWith). No-op for system calls. */
  _assertOwnership(entity, userId) {
    if (!userId) return; // System-level calls bypass ownership check
    if (entity.owner === userId || entity.owner === 'system' || entity.owner == null) return;
    if (entity.sharedWith && entity.sharedWith.includes(userId)) return;
    const err = new Error(`Forbidden: user '${userId}' cannot access ${entity.id} (owner: '${entity.owner}')`);
    err.code = 'OWNERSHIP_DENIED';
    err.owner = entity.owner;
    err.userId = userId;
    throw err;
  }

  /**
   * CAS retry with ownership re-verification on every reload.
   * On each retry iteration, entityFinder locates the entity in the freshly loaded data
   * and _assertOwnership verifies the user still has access before the mutator runs.
   * This prevents user A's retry from succeeding on data that user B now owns.
   */
  _saveWithRetryScoped(projectId, userId, entityFinder, mutator) {
    return this._saveWithRetry(projectId, (data) => {
      if (userId) {
        const entity = entityFinder(data);
        if (!entity) throw new Error('Entity not found after CAS reload');
        this._assertOwnership(entity, userId);
      }
      return mutator(data);
    });
  }

  _appendEvent(projectId, event) {
    const path = this._eventsPath(projectId);
    const entry = {
      schemaVersion: SCHEMA_VERSION,
      eventId: `evt_${Date.now()}_${randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      project: projectId,
      ...event,
    };
    // Best-effort audit write: task STATE lives in SQLite; this JSONL log is
    // telemetry. An append failure (e.g. the project dir was deleted while a
    // fire-and-forget review chain was still in flight) must not abort the
    // state transition that already happened — before this guard it threw
    // out of updateTaskStatus and crashed the whole process from an
    // unawaited promise chain.
    try {
      appendFileSync(path, JSON.stringify(entry) + '\n');
    } catch (err) {
      log.warn('Task event append failed — state already persisted, event dropped', {
        projectId, event: event.event || event.type || null, error: err.message,
      });
    }
  }

  // --- Task CRUD ---

  createTask(projectId, channelIdOrTask, taskInput = null) {
    this.stateManager?.assertProjectWritable?.(projectId);
    const hasLegacySignature = typeof channelIdOrTask === 'string';
    const taskArgs = hasLegacySignature ? (taskInput || {}) : (channelIdOrTask || {});
    const channelId = hasLegacySignature
      ? channelIdOrTask
      : normalizeTaskCategory(taskArgs.channel) || 'general';
    const {
      title,
      description,
      doneCriteria,
      context: taskContext,
      threadId,
      delegationContext,
      type = 'oneshot',
      daemon = {},
      campaignId = null,
      milestoneId = null,
      dependencies = [],
      owner = 'system',
      sharedWith = [],
      taskCategory: explicitTaskCategory = null,
      suggestedTools = [], // New field
      rationale = null, // New field
      metadata = null,
      idempotencyKey = null,
    } = taskArgs;
    const taskId = `task_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const taskCategory = normalizeTaskCategory(explicitTaskCategory) || normalizeTaskCategory(channelId);
    const reviewCategory = taskCategory || channelId;

    const task = {
      id: taskId,
      title,
      description: description || title,
      type,  // 'oneshot' or 'daemon'
      status: 'queued',
      project: projectId,
      channel: channelId,
      taskCategory,
      category: taskCategory,
      owner: owner || 'system',      // Track owner for user-scoped visibility
      sharedWith: sharedWith || [],  // Explicitly shared with these userIds
      subtasks: [],
      plan: null,
      doneCriteria: doneCriteria || null,
      dependencies,
      context: taskContext || null,
      threadId: threadId || null,
      delegationContext: delegationContext || null,
      campaignId: campaignId || null,
      milestoneId: milestoneId || null,
      reviewCycle: 0,             // current fix cycle (incremented on each FAIL → fix loop)
      maxReviewCycles: null,      // per-task override (null = use config default)
      reviewFindings: [],         // structured findings from last review (fed to fix agents)
      reviewIterations: 0,        // count of review-revise loop iterations
      lastReviewerId: null,       // ID of the last reviewer agent
      reviewFeedbackHistory: [],  // array of {iteration, reviewerId, feedback, timestamp}
      reworkInProgress: false,    // flag to prevent duplicate fix cycles during rework
      reviewAndRevise: (config.tasks?.reviewAndRevise?.triggerTaskTypes || []).includes(reviewCategory)
        ? { enabled: Boolean(config.tasks?.reviewAndRevise?.enabled), maxIterations: (config.tasks?.reviewAndRevise?.maxIterations || 3), currentIteration: 0 }
        : null,  // Only enable for configured task types (code-review, architecture-design, etc.)
      deliberation: { enabled: false, sessionId: null, assignedAgents: [] }, // Multi-agent deliberation state
      gitBaseline: null,    // git status snapshot taken when task starts executing
      touchedFiles: [],     // populated on completion by diffing baseline vs current
      traceContext: null,   // OTel span context for parent-child linkage (under milestone span)
      suggestedTools: suggestedTools || [], // New field
      rationale: rationale || null, // New field
      metadata: metadata && typeof metadata === 'object'
        ? (idempotencyKey ? { ...metadata, idempotencyKey } : metadata)
        : (idempotencyKey ? { idempotencyKey } : null),
      createdAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    };

    // Daemon-specific fields
    if (type === 'daemon') {
      task.daemon = {
        sleepIntervalMs: daemon.sleepIntervalMs || 60 * 60 * 1000,  // default 1 hour
        maxDailyCost:    daemon.maxDailyCost || null,     // null = no cap
        maxPerCycleCost: daemon.maxPerCycleCost || null,  // null = no cap
        cycleCount:      0,
        lastCycleAt:     null,
        sleepUntil:      null,
        totalSpend:      0,
        dailySpend:      0,
        dailySpendReset: now,
        paused:          false,
        pauseReason:     null,
      };
    }

    let existingTask = null;
    const dedupeKey = idempotencyKey || task.metadata?.githubIssueKey || null;
    const data = this._saveWithRetry(projectId, (d) => {
      existingTask = null;
      if (dedupeKey) {
        const found = d.tasks.find(t => t.metadata?.githubIssueKey === dedupeKey || t.metadata?.idempotencyKey === dedupeKey);
        if (found) { existingTask = found; return d; }
      }
      d.tasks.push(task);
      return d;
    });
    if (existingTask) return existingTask;

    this._appendEvent(projectId, {
      action: 'task_created',
      taskId,
      agent: 'system',
      reason: `Task created: ${title}`,
    });

    log.info('Task created', { projectId, taskId, title, type, owner: task.owner });

    if (this._onEvent) this._onEvent('task:created', { projectId, taskId, title, type });

    return task;
  }

  getTask(projectId, taskId) {
    const data = this._loadReadOnly(projectId);
    const cached = this._loadCache.get(projectId);
    const task = (cached && cached.snapshot === data && cached.byId)
      ? cached.byId.get(taskId)
      : data.tasks.find(t => t.id === taskId);
    return task ? structuredClone(task) : null;
  }

  /**
   * Opt-in zero-clone read-only lookup for pure API/projection callers.
   * Returns a deeply-frozen task object from cache, or null if not found.
   */
  getTaskReadOnly(projectId, taskId) {
    const data = this._loadReadOnly(projectId);
    const cached = this._loadCache.get(projectId);
    const task = (cached && cached.snapshot === data && cached.byId)
      ? cached.byId.get(taskId)
      : data.tasks.find(t => t.id === taskId);
    return task ? deepFreeze(task) : null;
  }

  /**
   * Load only active (non-terminal) tasks directly from SQLite, excluding
   * done/cancelled/failed rows in SQL rather than scanning in memory.
   */
  listActiveTasks(projectId, userId = null) {
    try {
      const projectDir = join(this.stateManager.projectsDir, projectId);
      const db = getDb(projectDir);
      if (!db) return [];
      let tasks = queryActiveTasks(db, projectId);
      tasks.forEach(normalizeTaskDeliberation);
      if (userId) {
        tasks = tasks.filter(t =>
          t.owner === userId ||
          t.owner === 'system' ||
          (t.sharedWith && t.sharedWith.includes(userId))
        );
      }
      return tasks;
    } catch (err) {
      log.error('Active task query failed — returning empty list', { projectId, error: err.message });
      return [];
    }
  }

  listTasks(projectId, userId = null, statusFilter = null) {
    if (statusFilter === 'active') {
      return this.listActiveTasks(projectId, userId);
    }
    const data = this.load(projectId);
    let tasks = data.tasks;

    if (userId) {
      tasks = tasks.filter(t =>
        t.owner === userId ||
        t.owner === 'system' ||
        (t.sharedWith && t.sharedWith.includes(userId))
      );
    }

    if (statusFilter) {
      tasks = tasks.filter(t => t.status === statusFilter);
    }
    if (data?._loadFailed === true && !tasks._loadFailed) {
      Object.defineProperty(tasks, '_loadFailed', { value: true });
    }
    return tasks;
  }

  /**
   * Opt-in zero-clone read-only listing for pure API/projection callers.
   * Deep-freezes cached snapshot data (or fresh listActiveTasks() output when
   * statusFilter === 'active') so accidental mutations fail instead of
   * corrupting _loadCache.
   */
  listTasksReadOnly(projectId, userId = null, statusFilter = null) {
    if (statusFilter === 'active') {
      return deepFreeze(this.listActiveTasks(projectId, userId));
    }
    const data = this._loadReadOnly(projectId);
    const tasks = deepFreeze(data.tasks);
    if (!userId && !statusFilter) {
      return tasks;
    }
    let filtered = tasks;
    if (userId) {
      filtered = filtered.filter(t =>
        t.owner === userId ||
        t.owner === 'system' ||
        (t.sharedWith && t.sharedWith.includes(userId))
      );
    }
    if (statusFilter) {
      filtered = filtered.filter(t => t.status === statusFilter);
    }
    return Object.freeze(filtered);
  }

  updateTaskStatus(projectId, taskId, newStatus, agent = 'system', reason = '', userId = null) {
    let transitioned = false;
    const data = this._saveWithRetryScoped(projectId, userId,
      (d) => d.tasks.find(t => t.id === taskId),
      (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);

      if (task.status === newStatus) {
        return d;
      }

      const allowed = TASK_TRANSITIONS[task.status];
      if (!allowed || !allowed.includes(newStatus)) {
        throw new Error(`Invalid transition: ${task.status} → ${newStatus}`);
      }
      // Sanctioned terminal → done reconcile edges require commitSha + audit.
      // This path has no commitSha, so it must not become a back door.
      if ((OPERATOR_RECONCILE_EDGES[task.status] || []).includes(newStatus)) {
        const err = new Error(`Invalid transition: ${task.status} → ${newStatus}; operator reconcile with commitSha required`);
        err.code = 'INVALID_TASK_TRANSITION';
        throw err;
      }

      // reconcileTask is the only way to finish work that needs operator authority.
      if (newStatus === 'done' && needsOperatorPromotion(task)) throw operatorPromotionError(taskId);

      // Lifecycle invariant: terminal tasks must not contain non-terminal subtasks.
      // 'done' requires all subtasks terminal. For 'failed'/'cancelled', normalize
      // any in-flight subtasks to failed to preserve terminal consistency.
      if (newStatus === 'done' && hasNonTerminalSubtasks(task)) {
        throw new Error('Cannot mark task done: non-terminal subtasks remain (queued/claimed/executing).');
      }
      if ((newStatus === 'failed' || newStatus === 'cancelled') && hasNonTerminalSubtasks(task)) {
        const terminalizedAt = new Date().toISOString();
        for (const st of task.subtasks || []) {
          if (!NON_TERMINAL_SUBTASK_STATUSES.has(st?.status)) continue;
          st.status = 'failed';
          st.assignee = null;
          st.claimedUntil = null;
          st.completedAt = terminalizedAt;
          st.error = st.error || `Auto-terminalized: parent task marked ${newStatus}`;
          st.updatedAt = terminalizedAt;
        }
      }

      const oldStatus = task.status;
      const hardStopBeforeClear = task.metadata?.hardStop || null;
      task.status = newStatus;
      task.updatedAt = new Date().toISOString();
      clearHardStopOnResume(task, oldStatus, newStatus);

      if (newStatus === 'planning' && !task.startedAt) {
        task.startedAt = task.updatedAt;
      }
      resetBudgetsOnOperatorRequeue(task, newStatus, agent);
      reopenExhaustedSubtasksOnOperatorResume(
        task,
        oldStatus,
        newStatus,
        agent,
        hardStopBeforeClear,
        task.updatedAt,
      );
      if (newStatus === 'done' || newStatus === 'failed' || newStatus === 'cancelled') {
        task.completedAt = task.updatedAt;
        if (newStatus === 'failed') {
          applyTaskFailureReason(task, reason);
        }
        if (newStatus === 'cancelled' || newStatus === 'failed') {
          for (const st of (task.subtasks || [])) {
            if (st && st.meta && (st.meta.attemptId || st.meta.fenceToken !== undefined)) {
              st.meta = { ...st.meta, attemptId: null, fenceToken: null };
            }
          }
        }
      } else if (newStatus === 'queued' || newStatus === 'planning' || newStatus === 'executing' || newStatus === 'deferred') {
        task.completedAt = null;
        if (newStatus === 'queued' || newStatus === 'planning' || newStatus === 'executing') {
          delete task.failureReason;
        }
      }

      validateTaskIntegrity(task);
      transitioned = true;
      return d;
    });

    if (!transitioned) {
      return data.tasks.find(t => t.id === taskId);
    }

    this._appendEvent(projectId, {
      action: 'task_status_changed',
      taskId,
      agent,
      reason: reason || `Status: ${newStatus}`,
    });

    const updatedTask = data.tasks.find(t => t.id === taskId);
    log.info('Task status changed', { projectId, taskId, newStatus, agent, reason: reason || `Status: ${newStatus}` });
    if (newStatus === 'done') {
      log.info('Task completed', { projectId, taskId, title: updatedTask?.title, agent });
    } else if (newStatus === 'failed') {
      log.error('Task failed', { projectId, taskId, reason, agent });
    } else if (newStatus === 'cancelled') {
      log.warn('Task cancelled', { projectId, taskId, reason, agent });
      this._notifyInvalidated({ type: 'task_cancelled', projectId, taskId, reason: reason || 'task_cancelled' });
    }

    if (this._onEvent) {
      this._onEvent('task:status_changed', { projectId, taskId, status: newStatus, agent });
      if (newStatus === 'done') {
        const subs = Array.isArray(updatedTask?.subtasks) ? updatedTask.subtasks : [];
        this._onEvent('task:completed', {
          projectId,
          taskId,
          title: updatedTask?.title || null,
          campaignId: updatedTask?.campaignId || null,
          milestoneId: updatedTask?.milestoneId || null,
          completedAt: updatedTask?.completedAt || null,
          subtaskCount: subs.length,
          subtasksDone: subs.filter(s => s && s.status === 'done').length,
          channel: updatedTask?.channel || 'general',
          threadId: updatedTask?.threadId || null,
        });
      }
    }

    this._renderTodoMd(projectId);
    return updatedTask;
  }

  /**
   * Reconcile a task from external evidence without raw SQL.
   *
   * Unlike updateTaskStatus, which follows the strict state machine, this is
   * the operator/agent reconciliation path: a non-terminal task may be marked
   * `done` directly when its subtasks are terminal (or when `reconcileSubtasks`
   * explicitly terminalizes them). Terminal tasks cannot be resurrected, except
   * a sanctioned operator reconciliation of `cancelled` or `failed` to `done`.
   * That edge requires opts.actor to be an operator identity (not 'system' or
   * empty) and a non-empty opts.commitSha. A non-operator is refused with
   * INVALID_TASK_TRANSITION; a missing commitSha is refused with
   * COMMIT_SHA_REQUIRED. Both refusals are thrown before any state mutation.
   * The allowed path records commitSha, reconciledBy, reconciledAt, and
   * reconciledFrom (the previous terminal status) on task.metadata and
   * appends a task_reconciled audit event with
   * previousStatus, newStatus, commitSha, actor, and reason.
   * campaignId/milestoneId can be attached or re-linked, and commitSha/summary
   * are stored on task.metadata.
   *
   * @param {string} projectId
   * @param {string} taskId
   * @param {object} opts
   * @param {string|null} [opts.status='done'] Target status; `completed` is an
   *   alias for `done`. Pass null to update metadata/links without a status change.
   * @param {string|null} [opts.campaignId] undefined = leave unchanged; null = clear.
   * @param {string|null} [opts.milestoneId] undefined = leave unchanged; null = clear.
   * @param {string|null} [opts.commitSha] Required (non-empty string) for
   *   cancelled|failed → done.
   * @param {string|null} [opts.summary]
   * @param {string} [opts.actor='system'] Operator identity required for
   *   cancelled|failed → done. 'system' and empty are refused.
   * @param {string} [opts.reason]
   * @param {boolean} [opts.reconcileSubtasks=false]
   * @returns {object} updated task
   */
  reconcileTask(projectId, taskId, {
    status = 'done',
    campaignId,
    milestoneId,
    commitSha,
    summary,
    actor = 'system',
    reason = '',
    reconcileSubtasks = false,
  } = {}) {
    const normalizedStatus = status === 'completed' ? 'done' : status;
    const hasStatusChange = normalizedStatus !== null && normalizedStatus !== undefined;
    if (hasStatusChange && !Object.hasOwn(TASK_TRANSITIONS, normalizedStatus)) {
      const err = new Error(`Invalid task status: ${status}`);
      err.code = 'INVALID_TASK_STATUS';
      throw err;
    }

    const agent = actor || 'system';
    const now = new Date().toISOString();
    const normalizedCommitSha = typeof commitSha === 'string' ? commitSha.trim() : '';

    let wasDoneBeforeReconcile = false;
    let previousStatus = null;
    let sanctionedTerminalReconcile = false;
    const data = this._saveWithIntegrity(projectId, (d) => {
      wasDoneBeforeReconcile = false;
      previousStatus = null;
      sanctionedTerminalReconcile = false;
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) {
        const err = new Error(`Task not found: ${taskId}`);
        err.code = 'TASK_NOT_FOUND';
        throw err;
      }
      wasDoneBeforeReconcile = task.status === 'done';

      if (hasStatusChange && normalizedStatus !== task.status) {
        const operatorTerminalDone = (OPERATOR_RECONCILE_EDGES[task.status] || []).includes(normalizedStatus);
        if (operatorTerminalDone) {
          // Refuse before any field write. Operator identity is checked first
          // so a non-operator is never told the transition is only missing a SHA.
          if (!isOperatorActor(actor)) {
            const err = new Error(`Invalid transition: ${task.status} → ${normalizedStatus}`);
            err.code = 'INVALID_TASK_TRANSITION';
            throw err;
          }
          if (!normalizedCommitSha) {
            const err = new Error('commitSha is required to reconcile a cancelled or failed task to done');
            err.code = 'COMMIT_SHA_REQUIRED';
            throw err;
          }
          previousStatus = task.status;
          sanctionedTerminalReconcile = true;
        } else if (TERMINAL_TASK_STATUSES.has(task.status) && !(TASK_TRANSITIONS[task.status] || []).includes(normalizedStatus)) {
          const err = new Error(`Invalid transition: ${task.status} → ${normalizedStatus}`);
          err.code = 'INVALID_TASK_TRANSITION';
          throw err;
        }

        if (normalizedStatus === 'done') {
          if (needsOperatorPromotion(task)) {
            if (!isOperatorActor(actor)) throw operatorPromotionError(taskId);
            if (!normalizedCommitSha) {
              const err = new Error('commitSha of the promoted work is required to complete a task held for operator promotion');
              err.code = 'COMMIT_SHA_REQUIRED';
              throw err;
            }
          }
          if (hasNonTerminalSubtasks(task)) {
            if (!reconcileSubtasks) {
              const err = new Error('Cannot mark task done: non-terminal subtasks remain (queued/claimed/executing).');
              err.code = 'NON_TERMINAL_SUBTASKS';
              throw err;
            }
            for (const st of task.subtasks || []) {
              if (!NON_TERMINAL_SUBTASK_STATUSES.has(st?.status)) continue;
              st.status = 'done';
              st.assignee = null;
              st.claimedUntil = null;
              st.completedAt = now;
              st.updatedAt = now;
              st.result = st.result ?? 'Reconciled by operator';
            }
          }
        } else {
          const allowed = TASK_TRANSITIONS[task.status];
          if (!allowed || !allowed.includes(normalizedStatus)) {
            const err = new Error(`Invalid transition: ${task.status} → ${normalizedStatus}`);
            err.code = 'INVALID_TASK_TRANSITION';
            throw err;
          }
          if ((normalizedStatus === 'failed' || normalizedStatus === 'cancelled') && hasNonTerminalSubtasks(task)) {
            for (const st of task.subtasks || []) {
              if (!NON_TERMINAL_SUBTASK_STATUSES.has(st?.status)) continue;
              st.status = 'failed';
              st.assignee = null;
              st.claimedUntil = null;
              st.completedAt = now;
              st.error = st.error || `Auto-terminalized: parent task marked ${normalizedStatus}`;
              st.updatedAt = now;
            }
          }
        }

        const priorStatus = task.status;
        const hardStopBeforeClear = task.metadata?.hardStop || null;
        task.status = normalizedStatus;
        task.updatedAt = now;
        clearHardStopOnResume(task, priorStatus, normalizedStatus);
        resetBudgetsOnOperatorRequeue(task, normalizedStatus, agent);
        reopenExhaustedSubtasksOnOperatorResume(
          task,
          priorStatus,
          normalizedStatus,
          actor,
          hardStopBeforeClear,
          now,
        );
        if (normalizedStatus === 'planning' && !task.startedAt) task.startedAt = now;
        if (TERMINAL_TASK_STATUSES.has(normalizedStatus)) {
          task.completedAt = now;
          if (normalizedStatus === 'failed') {
            applyTaskFailureReason(task, reason);
          }
        } else {
          task.completedAt = null;
          if (normalizedStatus === 'queued' || normalizedStatus === 'planning' || normalizedStatus === 'executing') {
            delete task.failureReason;
          }
        }
      } else {
        task.updatedAt = now;
      }

      if (campaignId !== undefined) task.campaignId = campaignId || null;
      if (milestoneId !== undefined) task.milestoneId = milestoneId || null;

      if (commitSha !== undefined || summary !== undefined || reason) {
        const meta = task.metadata && typeof task.metadata === 'object' && !Array.isArray(task.metadata)
          ? { ...task.metadata }
          : {};
        if (commitSha !== undefined) meta.commitSha = commitSha || null;
        if (summary !== undefined) meta.summary = summary || null;
        if (reason) meta.reconcileReason = reason;
        meta.reconciledBy = agent;
        meta.reconciledAt = now;
        task.metadata = meta;
      }

      if (sanctionedTerminalReconcile) {
        const meta = task.metadata && typeof task.metadata === 'object' && !Array.isArray(task.metadata)
          ? { ...task.metadata }
          : {};
        meta.commitSha = normalizedCommitSha;
        meta.reconciledBy = actor.trim();
        meta.reconciledAt = now;
        meta.reconciledFrom = previousStatus;
        task.metadata = meta;
      }

      validateTaskIntegrity(task);
      return d;
    }, 'reconcile_task');

    const updatedTask = data.tasks.find(t => t.id === taskId);
    const reconcileEvent = {
      action: 'task_reconciled',
      taskId,
      agent,
      reason: reason || `Reconciled task to ${updatedTask?.status}`,
    };
    if (sanctionedTerminalReconcile) {
      reconcileEvent.previousStatus = previousStatus;
      reconcileEvent.newStatus = updatedTask?.status;
      reconcileEvent.commitSha = normalizedCommitSha;
      reconcileEvent.actor = actor.trim();
      reconcileEvent.reason = reason || `Reconciled task ${previousStatus} → done`;
    }
    this._appendEvent(projectId, reconcileEvent);
    log.info('Task reconciled', { projectId, taskId, status: updatedTask?.status, agent, reason });
    if (this._onEvent) {
      this._onEvent('task:status_changed', { projectId, taskId, status: updatedTask?.status, agent });
      if (!wasDoneBeforeReconcile && updatedTask?.status === 'done') {
        const subtasks = Array.isArray(updatedTask.subtasks) ? updatedTask.subtasks : [];
        this._onEvent('task:completed', {
          projectId,
          taskId,
          title: updatedTask.title,
          campaignId: updatedTask.campaignId || null,
          milestoneId: updatedTask.milestoneId || null,
          completedAt: updatedTask.completedAt || null,
          subtaskCount: subtasks.length,
          subtasksDone: subtasks.filter(s => s?.status === 'done').length,
          channel: updatedTask.channel || 'general',
          threadId: updatedTask.threadId || null,
        });
      }
    }
    this._renderTodoMd(projectId);
    return updatedTask;
  }

  deferTask(projectId, taskId, untilIso, agent = 'system', reason = 'Deferred retry') {
    const data = this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      if (task.status === 'deferred') {
        return d;
      }
      const allowed = TASK_TRANSITIONS[task.status];
      if (!allowed || !allowed.includes('deferred')) {
        throw new Error(`Invalid transition: ${task.status} → deferred`);
      }
      const now = new Date().toISOString();
      task.status = 'deferred';
      task.nextAttemptAt = untilIso;
      task.deferReason = reason;
      task.updatedAt = now;
      task.completedAt = null;
      return d;
    });

    this._appendEvent(projectId, {
      action: 'task_status_changed',
      taskId,
      agent,
      reason: `${reason} (deferred until ${untilIso})`,
    });

    log.info('Task deferred', { projectId, taskId, untilIso, reason, agent });

    this._renderTodoMd(projectId);
    return data.tasks.find(t => t.id === taskId);
  }

  resumeDueDeferredTasks(projectId, nowMs = Date.now(), agent = 'system', reason = 'Deferred retry window reached') {
    // Third arg is statusFilter; 'deferred' was previously passed as userId,
    // which scanned every system-owned task instead of just the deferred ones.
    const dueTaskIds = this.listTasksReadOnly(projectId, null, 'deferred')
      .filter(t => t.nextAttemptAt && new Date(t.nextAttemptAt).getTime() <= nowMs)
      .map(t => t.id);
    for (const taskId of dueTaskIds) {
      try {
        this._saveWithRetry(projectId, (d) => {
          const t = d.tasks.find(x => x.id === taskId);
          if (!t || t.status !== 'deferred') return d;
          t.nextAttemptAt = null;
          t.deferReason = null;
          return d;
        });
        this.updateTaskStatus(projectId, taskId, 'queued', agent, reason);
      } catch {
        // Non-fatal CAS race; heartbeat will retry.
      }
    }
    return dueTaskIds;
  }

  /**
   * Atomically reopen a failed task and requeue selected failed subtasks.
   * Recovery attempts are monotonic even though the per-escalation retryCount
   * resets, preventing a poisoned subtask from cycling forever.
   */
  recoverFailedSubtasks(projectId, taskId, subtaskIds, {
    agent = 'system',
    maxRecoveryAttempts = 10,
  } = {}) {
    const requestedIds = new Set(Array.isArray(subtaskIds) ? subtaskIds : []);
    let outcome = { recoveredIds: [], exhaustedIds: [] };
    const now = new Date().toISOString();

    const data = this._saveWithIntegrity(projectId, (d) => {
      outcome = { recoveredIds: [], exhaustedIds: [] };
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      if (task.status !== 'failed') {
        throw new Error(`Cannot recover task in ${task.status} state: ${taskId}`);
      }

      for (const st of task.subtasks || []) {
        if (!requestedIds.has(st.id) || st.status !== 'failed') continue;
        const priorAttempts = Number.isInteger(st.totalRetryCount) ? st.totalRetryCount : 0;
        if (priorAttempts >= maxRecoveryAttempts) {
          outcome.exhaustedIds.push(st.id);
          continue;
        }

        st.status = 'queued';
        st.assignee = null;
        st.claimedUntil = null;
        st.completedAt = null;
        st.retryCount = 0;
        st.totalRetryCount = priorAttempts + 1;
        st.error = `Requeued by failed-task recovery (${st.totalRetryCount}/${maxRecoveryAttempts})`;
        st.updatedAt = now;
        delete st.claimedAt;
        delete st.claimedBy;
        outcome.recoveredIds.push(st.id);
      }

      if (outcome.recoveredIds.length > 0) {
        task.status = 'queued';
        task.completedAt = null;
        task.updatedAt = now;
      }
      return d;
    }, 'recover_failed_subtasks');

    if (outcome.recoveredIds.length > 0) {
      this._appendEvent(projectId, {
        action: 'failed_subtasks_recovered',
        taskId,
        agent,
        reason: `Recovered subtasks: ${outcome.recoveredIds.join(', ')}`,
      });
      this._renderTodoMd(projectId);
    }

    return {
      task: data.tasks.find(t => t.id === taskId),
      ...outcome,
    };
  }

  // --- Subtask Management ---

  addSubtasks(projectId, taskId, subtasks, agent = 'system') {
    const now = new Date().toISOString();
    let updatedTask = null;

    this._mutateTaskWithRetry(projectId, taskId, (d, task) => {
      if (!task) throw new Error(`Task not found: ${taskId}`);
      updatedTask = task;
      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        throw new Error(`Cannot add subtasks to terminal task (${task.status}): ${taskId}`);
      }

      // Deduplicate incoming subtasks by text (case-insensitive).
      //
      // Review-fix subtasks are the exception: they are identified by their
      // finding (meta.reviewOf + meta.reviewFinding.findingId), not by text.
      // Their text is `Fix <severity>: <first 150 chars of the issue>`, so two
      // distinct findings whose issues differ only by case or after the 150th
      // character used to collide here and the second finding was silently
      // dropped — its fix was never created and the review gate had nothing to
      // miss. For those rows the (review, finding) pair is the identity; a
      // repeat of the same pair is still a duplicate.
      const seenTexts = new Set();
      const seenFindings = new Set();
      const existingTexts = new Set(task.subtasks.map(s => s.text?.toLowerCase()));
      const findingKey = st => (typeof st === 'object' && st?.meta?.reviewOf && st.meta.reviewFinding?.findingId)
        ? `${st.meta.reviewOf}\u0000${st.meta.reviewFinding.findingId}`
        : null;
      const existingFindings = new Set(task.subtasks.map(findingKey).filter(Boolean));
      subtasks = subtasks.filter(st => {
        const key = findingKey(st);
        if (key) {
          if (seenFindings.has(key) || existingFindings.has(key)) return false;
          seenFindings.add(key);
          return true;
        }
        const text = (typeof st === 'string' ? st : st.text)?.toLowerCase();
        if (!text || seenTexts.has(text) || existingTexts.has(text)) return false;
        seenTexts.add(text);
        return true;
      });
      if (subtasks.length === 0) return d; // all filtered as duplicates

      // Record on each rejecting review row the finding ids its fix round
      // must contain, in the SAME write that inserts those rows. The
      // review-verdict gate then requires a completed fix for every expected
      // id, so a row that goes missing can never read as a finished round.
      // Expected ids and fix rows land together or not at all.
      const expectedByReview = new Map();
      for (const key of seenFindings) {
        const [reviewOf, findingId] = key.split('\u0000');
        const review = task.subtasks.find(s => s.id === reviewOf);
        const ids = expectedByReview.get(reviewOf)
          || new Set(Array.isArray(review?.meta?.expectedFindingIds) ? review.meta.expectedFindingIds : []);
        ids.add(findingId);
        expectedByReview.set(reviewOf, ids);
      }
      for (const [reviewOf, ids] of expectedByReview) {
        const review = task.subtasks.find(s => s.id === reviewOf);
        if (review) review.meta = { ...(review.meta || {}), expectedFindingIds: [...ids] };
      }

      const maxExistingSubtaskNum = task.subtasks.reduce((max, s) => {
        const m = /^st_(\d+)$/.exec(String(s?.id || ''));
        return m ? Math.max(max, Number(m[1])) : max;
      }, task.subtasks.length);
      const startId = maxExistingSubtaskNum + 1;
      for (let i = 0; i < subtasks.length; i++) {
        const st = subtasks[i];
        task.subtasks.push({
          id: `st_${startId + i}`,
          text: typeof st === 'string' ? st : st.text,
          status: 'queued',
          assignee: (typeof st === 'object' && st.assignee) || null,
          complexity: (typeof st === 'object' && st.complexity) || 'medium',
          suggestedRole: normalizeSuggestedRole((typeof st === 'object' && (st.role || st.suggestedRole)) || null),
          // {} not null, so the in-memory subtask matches what a re-read gives.
          //
          // Persistence has no way to represent null here: the column is
          // TEXT DEFAULT '{}' and subtaskToRow always writes
          // JSON.stringify({ ...(s.meta || {}) }), so a null written now comes
          // back as {} after any reload. That made the same subtask compare
          // unequal to itself across a restart -- the shape of bug that works
          // in a live process and breaks after a restart, and that makes any
          // snapshot diff report a change nobody made.
          //
          // {} is the contract the storage layer already enforces, so the
          // writer follows it rather than the other way round. Nothing reads
          // this field for null-ness: every consumer uses st.meta?.x.
          meta: (typeof st === 'object' && st.meta) || {},
          suggestedTools: (typeof st === 'object' && Array.isArray(st.suggestedTools)) ? st.suggestedTools : [],
          rationale: (typeof st === 'object' && typeof st.rationale === 'string') ? st.rationale : null,
          claimedUntil: null,
          result: null,
          error: null,
          retryCount: 0,
          retryAttempts: 0,
          lastRetryAt: null,
          nextRetryAt: null,
          backoffMs: 0,
          createdAt: now,
          startedAt: null,
          completedAt: null,
          updatedAt: now,
        });
      }

      task.updatedAt = now;
      return d;
    });

    this._appendEvent(projectId, {
      action: 'subtasks_added',
      taskId,
      agent,
      reason: `Added ${subtasks.length} subtasks`,
      patch: { subtasks: subtasks.map(s => typeof s === 'string' ? s : s.text) },
    });

    log.info('Subtasks added', { projectId, taskId, count: subtasks.length, agent });

    if (this._onEvent) {
      this._onEvent('task:status_changed', {
        projectId,
        taskId,
        status: updatedTask?.status || 'executing',
        agent,
        action: 'subtasks_added',
        subtaskCount: Array.isArray(updatedTask?.subtasks) ? updatedTask.subtasks.length : 0,
      });
    }

    this._renderTodoMd(projectId);
    return updatedTask;
  }

  claimSubtask(projectId, taskId, subtaskId, agentId, timeoutMs = 300000) {
    if (this.stateManager?.isProjectAdmittedForAutonomousWork?.(projectId) === false) {
      throw new Error('The project is outside its execution window or on hold');
    }
    let updatedTask = null;
    this._mutateTaskWithRetry(projectId, taskId, (d, task) => {
      if (!task) throw new Error(`Task not found: ${taskId}`);
      updatedTask = task;

      const st = task.subtasks.find(s => s.id === subtaskId);
      if (!st) throw new Error(`Subtask not found: ${subtaskId}`);

      // Terminal-claim guard (#108): the canary proved claimSubtask never
      // checked task status — claims landed on 'reviewing' (legitimate:
      // review subtasks) AND, during the 08-10 soak, on 'cancelled' (the
      // resurrection fuel). Terminal tasks reject claims outright; other
      // non-executing statuses stay a warn for visibility.
      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        throw new Error(`Cannot claim subtask of terminal task (${task.status}): ${taskId}`);
      }
      if (task.status !== 'executing' && task.status !== 'reviewing') {
        log.warn('Claim on non-executing task', { projectId, taskId, subtaskId, agentId, taskStatus: task.status });
      }

      const allowed = SUBTASK_TRANSITIONS[st.status];
      if (!allowed || !allowed.includes('claimed')) {
        throw new Error(`Cannot claim subtask in status: ${st.status}`);
      }
      st.status = 'claimed';
      st.assignee = agentId;
      // Append-only worker record: survives requeue, retry, escalation and terminalization
      // so a prior worker can never return as an "independent" reviewer.
      const history = Array.isArray(st.workerHistory) ? st.workerHistory : [];
      if (agentId && !history.includes(agentId)) st.workerHistory = [...history, agentId];
      st.claimedUntil = new Date(Date.now() + timeoutMs).toISOString();
      // claimedAt persists via the subtask meta spillover (subtaskToRow) — stuck-cookie
      // detection and router duration metrics read it and previously always found nothing.
      st.claimedAt = new Date().toISOString();
      st.claimToken = randomUUID();
      st.claimedBy = agentId;
      st.startedAt = new Date().toISOString();
      st.updatedAt = st.startedAt;
      task.updatedAt = st.updatedAt;

      return d;
    });

    this._appendEvent(projectId, {
      action: 'subtask_claimed',
      taskId,
      subtaskId,
      agent: agentId,
      reason: `Claimed by ${agentId}`,
    });

    log.info('Subtask claimed', { projectId, taskId, subtaskId, agentId });

    return updatedTask;
  }

  updateSubtask(projectId, taskId, subtaskId, { status, result, error, failureReason, lastFailedAgentId, complexity, failedProviders, retryCount, verdict, authorizationRequirement, meta, text, cooldownUntil, retryAttempts, lastRetryAt, nextRetryAt, backoffMs, assignee, toolResults }, agent = 'system') {
    let updatedTask = null;
    this._mutateTaskWithRetry(projectId, taskId, (d, task) => {
      if (!task) throw new Error(`Task not found: ${taskId}`);
      updatedTask = task;
      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        throw new Error(`Cannot update subtask of terminal task (${task.status}): ${taskId}`);
      }

      const st = task.subtasks.find(s => s.id === subtaskId);
      if (!st) throw new Error(`Subtask not found: ${subtaskId}`);

      // Ownership re-check: an agent may only terminalize a subtask it still owns.
      // Reconcile can requeue a subtask it believes dead while the original agent is
      // still executing; if another agent has since claimed it, the stale completion
      // must be rejected or both results race (double execution, double side effects).
      // st.assignee === null (requeued, unclaimed) is allowed: the late result is the
      // work being finished once, and marking it done prevents a second execution.
      if (agent !== 'system' && (status === 'done' || status === 'failed') &&
          st.assignee && st.assignee !== agent) {
        throw new Error(`Ownership check failed: subtask ${subtaskId} is assigned to ${st.assignee}, not ${agent}`);
      }

      // Review outcomes belong to the reviewer (A13). Decided before any write,
      // so one call cannot turn a worker row into an audit row and then use it.
      // The rest of the update still applies: a completion is not lost over this.
      const refused = [];
      const mayReview = ownsReviewRow(st, agent);
      const setVerdict = verdict !== undefined && mayReview;
      if (verdict !== undefined && !setVerdict) refused.push('verdict');
      const setAuthorization = authorizationRequirement !== undefined && mayReview && st.status !== 'done';
      if (authorizationRequirement !== undefined && !setAuthorization) refused.push('authorizationRequirement');
      let metaPatch = meta;
      if (agent !== 'system' && meta && Object.hasOwn(meta, 'auditTask') && meta.auditTask !== st.meta?.auditTask) {
        const { auditTask: _ignored, ...rest } = meta;
        metaPatch = rest;
        refused.push('meta.auditTask');
      }
      if (refused.length > 0) {
        log.warn('Ignored review fields from an agent that does not own the review', { projectId, taskId, subtaskId, agent, refused });
      }

      // Done is a hard terminal for status changes. Claim-timeout and escalate
      // paths use agent='system', which previously bypassed ownership and could
      // requeue a subtask that finished between scan and write (resurrection).
      // failed→queued remains legal (escalation / manual retry).
      if (status && st.status === 'done' && status !== 'done') {
        throw new Error(`Cannot change done subtask ${subtaskId} to ${status}`);
      }

      if (status) {
        // For executing, the subtask must be claimed
        if (status === 'executing') {
          if (st.status !== 'claimed') throw new Error(`Cannot execute: subtask is ${st.status}`);
          st.status = 'executing';
        } else if (status === 'done') {
          st.status = 'done';
          st.completedAt = new Date().toISOString();
          // Clear claim lease so a concurrent expiry scan cannot match this row
          // even if it was collected before this write (defense in depth).
          st.claimedUntil = null;
          delete st.claimedAt;
          delete st.claimedBy;
          delete st.claimToken;
          delete st.lastFailedAgentId;
        } else if (status === 'failed') {
          st.status = 'failed';
          st.completedAt = new Date().toISOString();
          // Clear claim lease and attempt fencing so stale expiry/outcome handlers
          // cannot match a failed subtask while keeping assignee for attribution.
          st.claimedUntil = null;
          delete st.claimedAt;
          delete st.claimedBy;
          delete st.claimToken;
          if (st.meta) {
            st.meta = { ...st.meta, attemptId: null, fenceToken: null };
          }
        } else if (status === 'queued' || status === 'cancelled') {
          // Requeue or cancel: invalidate persisted attempt ownership
          st.status = status;
          st.assignee = null;
          st.claimedUntil = null;
          st.completedAt = status === 'cancelled' ? new Date().toISOString() : null;
          delete st.claimedAt;
          delete st.claimedBy;
          delete st.claimToken;
          if (st.meta) {
            st.meta = { ...st.meta, attemptId: null, fenceToken: null };
          }
        }
      }

      if (result !== undefined) st.result = result;
      // Guard: if result is being set and subtask is still queued, auto-advance to done.
      // A subtask with a result has been executed — its status should reflect that.
      if (result !== undefined && st.status === 'queued') {
        const hasContent = typeof result === 'string' ? result.trim().length > 0 :
          (typeof result === 'object' && result !== null && (result.text || '').trim().length > 0);
        if (hasContent) {
          st.status = 'done';
          st.completedAt = new Date().toISOString();
          delete st.lastFailedAgentId;
        }
      }
      if (error !== undefined) st.error = error;
      if (failureReason !== undefined) st.failureReason = failureReason;
      if (lastFailedAgentId !== undefined) st.lastFailedAgentId = lastFailedAgentId;
      if (complexity !== undefined) st.complexity = complexity;
      if (failedProviders !== undefined) st.failedProviders = failedProviders;
      if (retryCount !== undefined) st.retryCount = retryCount;
      if (setVerdict) st.verdict = verdict;
      if (setAuthorization) st.authorizationRequirement = authorizationRequirement;
      const prevMetaLastDispatch = st.meta?.lastDispatch;
      if (metaPatch !== undefined) st.meta = { ...(st.meta || {}), ...metaPatch };
      if (st.meta?.lastDispatch) {
        const cleaned = stripTerminalDispatchPreviews(st.meta.lastDispatch, st.status);
        if (cleaned !== st.meta.lastDispatch) {
          st.meta = { ...st.meta, lastDispatch: cleaned };
          if (st.lastDispatch && st.lastDispatch.at === prevMetaLastDispatch?.at &&
              st.lastDispatch.sessionId === prevMetaLastDispatch?.sessionId) {
            st.lastDispatch = cleaned;
          }
        }
      }
      if (text !== undefined) st.text = text;
      if (cooldownUntil !== undefined) st.cooldownUntil = cooldownUntil;
      if (retryAttempts !== undefined) st.retryAttempts = retryAttempts;
      if (lastRetryAt !== undefined) st.lastRetryAt = lastRetryAt;
      if (nextRetryAt !== undefined) st.nextRetryAt = nextRetryAt;
      if (backoffMs !== undefined) st.backoffMs = backoffMs;
      if (assignee !== undefined) st.assignee = assignee;
      if (toolResults !== undefined) {
        if (Array.isArray(toolResults)) {
          const existing = st.toolResults || [];
          const existingToolNames = new Set(existing.map(tr => tr?.toolName).filter(n => n));
          const newResults = toolResults.filter(tr => tr?.toolName && !existingToolNames.has(tr.toolName));
          st.toolResults = [...existing, ...newResults];
        } else {
          st.toolResults = toolResults;
        }
      }
      st.updatedAt = new Date().toISOString();
      task.updatedAt = st.updatedAt;

      return d;
    }, { validateIntegrity: true });

    this._appendEvent(projectId, {
      action: 'subtask_updated',
      taskId,
      subtaskId,
      agent,
      reason: status ? `Status → ${status}` : 'Updated',
      patch: { status, result: result ? result.substring(0, 500) : undefined, error, ...(failureReason !== undefined ? { failureReason } : {}) },
    });

    if (status === 'done') {
      log.info('Subtask completed', { projectId, taskId, subtaskId, agent });
    } else if (status === 'failed') {
      log.error('Subtask failed', { projectId, taskId, subtaskId, agent, error });
    } else if (status === 'queued' || status === 'cancelled') {
      this._notifyInvalidated({
        type: status === 'cancelled' ? 'subtask_cancelled' : 'subtask_requeued',
        projectId,
        taskId,
        subtaskId,
        reason: error || status,
      });
    }

    this._renderTodoMd(projectId);
    return updatedTask;
  }

  /**
   * Escalate a failed subtask: bump complexity and requeue so routing picks a higher-tier agent.
   * Escalation chain: low → medium → high. Tracks which providers already failed.
   * Max 3 escalation attempts — after that, permanently fail.
   * Returns true if escalated (requeued), false if exhausted.
   */
  escalateSubtask(projectId, taskId, subtaskId, failedAgentProvider, failedRun = null) {
    const MAX_ESCALATIONS = 3;
    // Single CAS write: ownership check + fail→requeue + retryCount bump.
    // Pre-#108-follow-up used load()+updateSubtask(..., 'system') which
    // re-checked ownership outside the write — a successor claim between the
    // peek and the system write could still be clobbered (TOCTOU residual of
    // the 2026-08-10 late-outcome incident).
    let outcome = false; // true | false | 'stale'
    let logCtx = null;

    this._mutateTaskWithRetry(projectId, taskId, (d, task) => {
      if (!task) { outcome = false; return d; }
      if (TERMINAL_TASK_STATUSES.has(task.status)) { outcome = false; return d; }
      const st = task.subtasks.find(s => s.id === subtaskId);
      if (!st) { outcome = false; return d; }

      // Late-outcome guard (#108 soak): a superseded run's failure must not act
      // on a subtask it no longer owns. claimedAt pins the claim generation so
      // ABA (same agent re-claims later) is still protected. Returns 'stale' —
      // deliberately distinct from false (escalation-exhausted → permanent fail).
      if (failedRun && failedRun.agentId) {
        const ownsIt = st.assignee === failedRun.agentId
          && (st.status === 'claimed' || st.status === 'executing')
          && (!failedRun.claimedAt || st.claimedAt === failedRun.claimedAt)
          && (failedRun.claimToken === undefined || (st.claimToken || null) === (failedRun.claimToken || null))
          && (failedRun.attemptId === undefined || (st.meta?.attemptId || null) === (failedRun.attemptId || null));
        if (!ownsIt) {
          log.info('Stale escalation discarded — run no longer owns subtask', {
            projectId, taskId, subtaskId, failedAgent: failedRun.agentId,
            currentAssignee: st.assignee ?? null, currentStatus: st.status,
          });
          outcome = 'stale';
          return d;
        }
      }

      // Done is never escalatable (identity-less callers used to requeue done rows).
      if (st.status === 'done') {
        outcome = 'stale';
        return d;
      }

      const now = new Date().toISOString();
      // Persist structured provider-attempt history across escalation so soft
      // deprioritization survives the complexity bump. Legacy failedProviders
      // stays reset here (escalation intentionally re-opens the pool).
      if (failedAgentProvider) {
        const classification = classifyProviderFailure({
          error: failedRun?.error || failedRun?.reason || null,
          exitInfo: failedRun?.exitInfo || null,
          salvaged: failedRun?.salvaged === true,
          lastPreservationSha: failedRun?.lastPreservationSha || null,
        });
        const rec = recordProviderAttempt(st, failedAgentProvider, {
          capabilityFailure: classification.capabilityFailure,
          reason: failedRun?.reason || classification.reason,
          salvaged: failedRun?.salvaged === true || classification.reason === 'salvaged_timeout',
          at: now,
          updateFailedProviders: false,
        });
        if (rec.changed) {
          st.meta = { ...(st.meta || {}), providerAttempts: rec.providerAttempts };
        }
      }

      const persistExhaustionDetails = () => {
        let dirty = false;
        const errText = failedRun?.reason || failedRun?.error?.message || failedRun?.error;
        if (!st.error && errText) {
          st.error = String(errText);
          dirty = true;
        }
        const explicitFailureReason = failedRun?.failureReason
          ? String(failedRun.failureReason).trim()
          : '';
        const fallbackFailureReason = String(errText || '').trim();
        const nextFailureReason = explicitFailureReason || (!st.failureReason ? fallbackFailureReason : '');
        if (nextFailureReason) {
          st.failureReason = nextFailureReason.slice(0, 500);
          dirty = true;
        }
        if (dirty) {
          st.updatedAt = now;
          task.updatedAt = now;
        }
      };

      // Verbatim one-shot subtasks obey retry-once-then-flag: never escalate complexity or tier.
      if (st.meta?.verbatim === true) {
        persistExhaustionDetails();
        outcome = false;
        return d;
      }

      // Caller confirmed no higher-tier or alternate eligible provider remains:
      // stop cleanly instead of requeuing back onto the same exhausted pool.
      if (failedRun?.allowEscalation === false) {
        persistExhaustionDetails();
        outcome = false;
        return d;
      }

      const retryCount = (st.retryCount || 0) + 1;
      const escalationCount = (st.escalationCount || 0) + 1;
      if (escalationCount > MAX_ESCALATIONS) {
        persistExhaustionDetails();
        outcome = false;
        return d;
      }

      const ESCALATION = ['low', 'medium', 'high'];
      const currentIdx = ESCALATION.indexOf(st.complexity || 'medium');
      const nextComplexity = currentIdx < ESCALATION.length - 1 ? ESCALATION[currentIdx + 1] : st.complexity;
      const priorComplexity = st.complexity || 'medium';
      const priorStatus = st.status;
      const priorAssignee = st.assignee ?? null;

      // Cooldown handles provider blocking — permanent exclusion list stays empty.
      const failedProviders = [];

      // Single write: requeue at escalated complexity (skip intermediate 'failed'
      // that used to be a second non-atomic updateSubtask).
      st.status = 'queued';
      st.assignee = null;
      if (st.meta) st.meta = { ...st.meta, attemptId: null, fenceToken: null };
      st.claimedUntil = null;
      st.completedAt = null;
      delete st.claimedAt;
      delete st.claimedBy;
      delete st.claimToken;
      st.complexity = nextComplexity;
      st.failedProviders = failedProviders;
      st.retryCount = retryCount;
      st.escalationCount = escalationCount;
      st.error = `Escalated: ${priorComplexity} → ${nextComplexity} (failed by ${failedAgentProvider}, retry ${retryCount})`;
      st.updatedAt = now;
      task.updatedAt = now;

      logCtx = { retryCount, complexity: nextComplexity, priorStatus, priorAssignee };
      outcome = true;
      return d;
    });

    if (outcome === true && logCtx) {
      this._appendEvent(projectId, {
        action: 'subtask_escalated',
        taskId,
        subtaskId,
        agent: 'system',
        reason: `Escalated after ${failedAgentProvider} failure (retry ${logCtx.retryCount})`,
      });
      // failedRun in the acceptance log (#108 canary): an escalate landed on a
      // DONE subtask despite guard layers — recording identity (or its absence)
      // on every ACCEPTED escalation identifies the caller next time.
      log.warn('Subtask escalated', {
        projectId, taskId, subtaskId,
        retryCount: logCtx.retryCount,
        complexity: logCtx.complexity,
        failedProvider: failedAgentProvider,
        failedRunAgent: failedRun?.agentId ?? 'IDENTITY-LESS',
        failedRunClaimedAt: failedRun?.claimedAt ?? null,
        priorStatus: logCtx.priorStatus,
        priorAssignee: logCtx.priorAssignee,
      });
      this._renderTodoMd(projectId);
    }

    if (outcome === true) {
      this._notifyInvalidated({ type: 'subtask_requeued', projectId, taskId, subtaskId, reason: 'escalateSubtask' });
    }
    return outcome;
  }

  /**
   * Side consult. The current assignee and claimedAt stay put; the write is
   * the same CAS generation as every other task mutation.
   */
  recordConsult(projectId, taskId, spec = {}) {
    let result = null;
    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) {
        result = { outcome: 'missing' };
        return d;
      }
      task.project = task.project || projectId;
      result = applyConsultCas(task, spec);
      return d;
    });
    if (result?.outcome === 'ok') {
      this._appendEvent(projectId, {
        action: 'consult_recorded',
        taskId,
        subtaskId: result.subtaskId,
        agent: result.assignee || 'system',
        reason: `Consult ${result.consultId}`,
      });
    }
    return result;
  }

  finishConsult(projectId, taskId, record, result) {
    let applied = null;
    this._saveWithRetry(projectId, (data) => {
      const task = data.tasks.find(item => item.id === taskId);
      applied = task ? applyConsultResult(task, record, result) : { outcome: 'missing' };
      return data;
    });
    return applied;
  }

  /**
   * Upward ownership move. Appends failedProviders and an attempt-lineage node.
   * A superseded claim returns 'stale' and leaves the successor untouched.
   */
  transferOwnership(projectId, taskId, spec = {}) {
    let result = null;
    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) {
        result = { outcome: 'missing' };
        return d;
      }
      task.project = task.project || projectId;
      result = applyOwnershipTransfer(task, spec);
      return d;
    });
    if (result?.outcome === 'ok') {
      this._appendEvent(projectId, {
        action: 'ownership_escalated',
        taskId,
        subtaskId: result.subtaskId,
        agent: 'system',
        reason: spec.reason || `Escalated ${spec.fromTier} → ${spec.toTier}`,
      });
      this._notifyInvalidated({ type: 'subtask_requeued', projectId, taskId, subtaskId: result.subtaskId, reason: 'transferOwnership' });
    }
    return result;
  }

  /** Operator resume / reassign / fail of a parked escalation. */
  applyEscalationResolution(projectId, taskId, spec = {}) {
    let result = null;
    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) {
        result = { outcome: 'missing' };
        return d;
      }
      result = applyEscalationResolution(task, spec);
      return d;
    });
    if (result?.outcome === 'ok') {
      this._appendEvent(projectId, {
        action: 'escalation_resolved',
        taskId,
        subtaskId: result.subtaskId,
        agent: 'system',
        reason: `${spec.action}: ${spec.note || ''}`,
      });
    }
    return result;
  }

  /**
   * Retry a failed subtask with exponential backoff.
   * Increments retryAttempts, computes backoff (1s * 2^attempt), and requeues.
   * Returns true if retried (requeued), false if max attempts (3) exhausted (persistently failed).
   */
  retrySubtask(projectId, taskId, subtaskId, failedRun = null) {
    // Same late-outcome CAS discipline as escalateSubtask (ownership + mutate
    // in one write so system requeue cannot clobber a successor claim).
    const MAX_RETRY_ATTEMPTS = 3;

    let outcome = false;
    let logCtx = null;

    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) { outcome = false; return d; }
      if (TERMINAL_TASK_STATUSES.has(task.status)) { outcome = false; return d; }
      const st = task.subtasks.find(s => s.id === subtaskId);
      if (!st) { outcome = false; return d; }

      if (failedRun && failedRun.agentId) {
        const ownsIt = st.assignee === failedRun.agentId
          && (st.status === 'claimed' || st.status === 'executing')
          && (!failedRun.claimedAt || st.claimedAt === failedRun.claimedAt)
          && (failedRun.claimToken === undefined || (st.claimToken || null) === (failedRun.claimToken || null))
          && (failedRun.attemptId === undefined || (st.meta?.attemptId || null) === (failedRun.attemptId || null));
        if (!ownsIt) {
          log.info('Stale retry discarded — run no longer owns subtask', {
            projectId, taskId, subtaskId, failedAgent: failedRun.agentId,
            currentAssignee: st.assignee ?? null, currentStatus: st.status,
          });
          outcome = 'stale';
          return d;
        }
      }

      if (st.status === 'done') {
        outcome = 'stale';
        return d;
      }

      const decision = boundedRetryDecision(st);
      if (decision.outcome === 'exhausted') {
        if (!st.error && (failedRun?.reason || failedRun?.error)) {
          st.error = String(failedRun.reason || failedRun.error?.message || failedRun.error);
          st.updatedAt = new Date().toISOString();
          task.updatedAt = st.updatedAt;
        }
        outcome = false;
        return d;
      }
      const { attempts, backoffMs, lastRetryAt, nextRetryAt } = decision;
      const ts = lastRetryAt;

      // Record capability-failure history for soft provider preference. Infra /
      // capacity / rate-limit / salvaged failures never increment the count or
      // add a legacy failedProviders exclusion.
      const failedProvider = failedRun?.provider || failedRun?.failedProvider || null;
      if (failedProvider) {
        const classification = classifyProviderFailure({
          error: failedRun?.error || failedRun?.reason || null,
          exitInfo: failedRun?.exitInfo || null,
          salvaged: failedRun?.salvaged === true,
          lastPreservationSha: failedRun?.lastPreservationSha || null,
        });
        const rec = recordProviderAttempt(st, failedProvider, {
          capabilityFailure: classification.capabilityFailure,
          reason: failedRun?.reason || classification.reason,
          salvaged: failedRun?.salvaged === true || classification.reason === 'salvaged_timeout',
          at: ts,
        });
        if (rec.changed) {
          st.meta = { ...(st.meta || {}), providerAttempts: rec.providerAttempts };
          st.failedProviders = rec.failedProviders;
        }
      }

      st.status = 'queued';
      st.assignee = null;
      if (st.meta) st.meta = { ...st.meta, attemptId: null, fenceToken: null };
      st.claimedUntil = null;
      st.completedAt = null;
      delete st.claimedAt;
      delete st.claimedBy;
      delete st.claimToken;
      st.retryAttempts = attempts;
      st.lastRetryAt = lastRetryAt;
      st.nextRetryAt = nextRetryAt;
      st.backoffMs = backoffMs;
      st.error = `Retry ${attempts}/${MAX_RETRY_ATTEMPTS} — backoff ${backoffMs}ms (jittered)`;
      st.updatedAt = ts;
      task.updatedAt = ts;

      logCtx = { attempts, backoffMs, nextRetryAt };
      outcome = true;
      return d;
    });

    if (outcome === true && logCtx) {
      this._appendEvent(projectId, {
        action: 'subtask_retried',
        taskId,
        subtaskId,
        agent: 'system',
        reason: `Retry ${logCtx.attempts}/${MAX_RETRY_ATTEMPTS}, backoff ${logCtx.backoffMs}ms (jittered)`,
        patch: { retryAttempts: logCtx.attempts, backoffMs: logCtx.backoffMs, nextRetryAt: logCtx.nextRetryAt },
      });
      log.info('Subtask retried', {
        projectId, taskId, subtaskId,
        attempt: logCtx.attempts, maxAttempts: MAX_RETRY_ATTEMPTS, backoffMs: logCtx.backoffMs,
      });
      this._renderTodoMd(projectId);
    }

    if (outcome === true) {
      this._notifyInvalidated({ type: 'subtask_requeued', projectId, taskId, subtaskId, reason: 'retrySubtask' });
    }
    return outcome;
  }

  /**
   * Bounded same-provider retry with backoff (CAS-scoped).
   * Used when no alternate provider exists on the roster and a subtask fails
   * with a transient error. Increments `meta.sameProviderRetries`, records
   * `lastFailedAgentId` for peer rotation, sets `nextRetryAt`, leaves
   * `complexity` unchanged, and records `meta.providerAttempts` when requeuing
   * (leaving exhausted-run recording to `escalateSubtask` so callers that chain
   * `retrySameProviderSubtask` -> `escalateSubtask` never double-count).
   * Returns true if requeued, false if exhausted, or 'stale' if ownership changed.
   */
  retrySameProviderSubtask(projectId, taskId, subtaskId, failedRun = null) {
    const configuredMax = config.tasks?.sameProviderMaxRetries;
    const maxRetries = Number.isInteger(failedRun?.maxRetries) && failedRun.maxRetries >= 0
      ? failedRun.maxRetries
      : (Number.isInteger(configuredMax) && configuredMax >= 0 ? configuredMax : 2);
    const backoffMsList = Array.isArray(failedRun?.backoffMsList) && failedRun.backoffMsList.length > 0
      ? failedRun.backoffMsList
      : (Array.isArray(config.tasks?.sameProviderBackoffMs) && config.tasks.sameProviderBackoffMs.length > 0
        ? config.tasks.sameProviderBackoffMs
        : [30000, 90000]);

    let outcome = false;
    let logCtx = null;

    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) { outcome = false; return d; }
      if (TERMINAL_TASK_STATUSES.has(task.status)) { outcome = false; return d; }
      const st = task.subtasks.find(s => s.id === subtaskId);
      if (!st) { outcome = false; return d; }

      if (failedRun && failedRun.agentId) {
        const ownsIt = st.assignee === failedRun.agentId
          && (st.status === 'claimed' || st.status === 'executing')
          && (!failedRun.claimedAt || st.claimedAt === failedRun.claimedAt)
          && (failedRun.claimToken === undefined || (st.claimToken || null) === (failedRun.claimToken || null))
          && (failedRun.attemptId === undefined || (st.meta?.attemptId || null) === (failedRun.attemptId || null));
        if (!ownsIt) {
          log.info('Stale same-provider retry discarded — run no longer owns subtask', {
            projectId, taskId, subtaskId, failedAgent: failedRun.agentId,
            currentAssignee: st.assignee ?? null, currentStatus: st.status,
          });
          outcome = 'stale';
          return d;
        }
      }

      if (st.status === 'done') {
        outcome = 'stale';
        return d;
      }

      const nowMs = Number.isFinite(failedRun?.nowMs) ? failedRun.nowMs : Date.now();
      const ts = new Date(nowMs).toISOString();
      const priorAssignee = st.assignee ?? null;
      const failedAgentId = failedRun?.agentId || priorAssignee || null;
      const errText = failedRun?.error?.message || failedRun?.error || failedRun?.reason || null;
      const rawFailureReason = failedRun?.failureReason || failedRun?.reason || errText;
      const failureReason = rawFailureReason ? String(rawFailureReason).trim().slice(0, 500) : null;

      const decision = sameProviderRetryDecision({
        subtask: st,
        maxRetries,
        backoffMsList,
        now: nowMs,
      });

      if (!decision.retry) {
        if (!st.error && errText) st.error = String(errText);
        if (failureReason) st.failureReason = failureReason;
        if (failedAgentId) st.lastFailedAgentId = failedAgentId;
        st.updatedAt = ts;
        task.updatedAt = ts;
        outcome = false;
        return d;
      }

      // Record structured capability-failure history only when requeuing for
      // same-provider retry (exhausted runs are recorded by escalateSubtask so
      // the same failed attempt is never double-counted), while keeping legacy
      // failedProviders untouched so the sole provider stays eligible for retry.
      const failedProvider = failedRun?.provider || failedRun?.failedProvider || null;
      if (failedProvider) {
        const classification = classifyProviderFailure({
          error: failedRun?.error || failedRun?.reason || null,
          exitInfo: failedRun?.exitInfo || null,
          salvaged: failedRun?.salvaged === true,
          lastPreservationSha: failedRun?.lastPreservationSha || null,
        });
        const rec = recordProviderAttempt(st, failedProvider, {
          capabilityFailure: classification.capabilityFailure,
          reason: failedRun?.reason || classification.reason,
          salvaged: failedRun?.salvaged === true || classification.reason === 'salvaged_timeout',
          at: ts,
          updateFailedProviders: false,
        });
        if (rec.changed) {
          st.meta = { ...(st.meta || {}), providerAttempts: rec.providerAttempts };
        }
      }

      st.status = 'queued';
      st.assignee = null;
      st.claimedUntil = null;
      st.completedAt = null;
      delete st.claimedAt;
      delete st.claimedBy;
      delete st.claimToken;
      st.meta = {
        ...(st.meta || {}),
        attemptId: null,
        fenceToken: null,
        sameProviderRetries: decision.sameProviderRetries,
      };
      if (failedAgentId) st.lastFailedAgentId = failedAgentId;
      if (failureReason) st.failureReason = failureReason;
      st.lastRetryAt = decision.lastRetryAt;
      st.nextRetryAt = decision.nextRetryAt;
      st.backoffMs = decision.backoffMs;
      const reasonSuffix = failureReason ? ` (${failureReason})` : '';
      st.error = `Same-provider retry ${decision.sameProviderRetries}/${decision.maxRetries} — backoff ${decision.backoffMs}ms${reasonSuffix}`;
      st.updatedAt = ts;
      task.updatedAt = ts;

      logCtx = {
        sameProviderRetries: decision.sameProviderRetries,
        maxRetries: decision.maxRetries,
        backoffMs: decision.backoffMs,
        nextRetryAt: decision.nextRetryAt,
        lastFailedAgentId: failedAgentId,
        failureReason,
      };
      outcome = true;
      return d;
    });

    if (outcome === true && logCtx) {
      this._appendEvent(projectId, {
        action: 'subtask_retried',
        taskId,
        subtaskId,
        agent: 'system',
        reason: `Same-provider retry ${logCtx.sameProviderRetries}/${logCtx.maxRetries}, backoff ${logCtx.backoffMs}ms${logCtx.failureReason ? ` (${logCtx.failureReason})` : ''}`,
        patch: {
          sameProviderRetries: logCtx.sameProviderRetries,
          backoffMs: logCtx.backoffMs,
          nextRetryAt: logCtx.nextRetryAt,
          lastFailedAgentId: logCtx.lastFailedAgentId,
          failureReason: logCtx.failureReason,
        },
      });
      log.info('Subtask queued for same-provider retry', {
        projectId, taskId, subtaskId,
        attempt: logCtx.sameProviderRetries,
        maxRetries: logCtx.maxRetries,
        backoffMs: logCtx.backoffMs,
        lastFailedAgentId: logCtx.lastFailedAgentId,
      });
      this._renderTodoMd(projectId);
    }

    if (outcome === true) {
      this._notifyInvalidated({ type: 'subtask_requeued', projectId, taskId, subtaskId, reason: 'retrySameProviderSubtask' });
    }
    return outcome;
  }

  /**
   * Operator-initiated single-subtask retry (CAS-scoped).
   * Unlike retrySubtask(), does not enforce automatic retry/backoff caps and
   * leaves sibling done subtasks untouched. Resets only the target subtask
   * (plus non-executing downstream dependents only when cascadeDependents === true).
   */
  operatorRetrySubtask(projectId, taskId, subtaskId, opts = {}) {
    const actor = typeof opts?.actor === 'string' && opts.actor.trim() ? opts.actor.trim() : 'operator';
    const reason = typeof opts?.reason === 'string' ? opts.reason.trim() : '';
    const cascadeDependents = opts?.cascadeDependents === true;

    const makeErr = (code, statusCode, message, extra = {}) => {
      const err = new Error(message);
      err.code = code;
      err.statusCode = statusCode;
      Object.assign(err, extra);
      return err;
    };

    const getDeps = (st) => {
      const ids = [];
      for (const list of [st?.dependsOn, st?.blockedBy, st?.meta?.dependsOn, st?.meta?.blockedBy]) {
        if (Array.isArray(list)) {
          for (const id of list) {
            if (typeof id === 'string' && id) ids.push(id);
          }
        } else if (typeof list === 'string' && list) {
          ids.push(list);
        }
      }
      return ids;
    };

    const resetSubtask = (target, now) => {
      const nextMeta = target.meta && typeof target.meta === 'object' && !Array.isArray(target.meta)
        ? { ...target.meta }
        : {};
      if (nextMeta.lastDispatch) {
        nextMeta.lastFailedDispatch = structuredClone(nextMeta.lastDispatch);
        delete nextMeta.lastDispatch;
      } else if (!nextMeta.lastFailedDispatch && target.lastDispatch) {
        nextMeta.lastFailedDispatch = structuredClone(target.lastDispatch);
      }
      if ('lastDispatch' in target) delete target.lastDispatch;
      if (target.error && !nextMeta.lastExhaustedError) {
        nextMeta.lastExhaustedError = target.error;
      }
      nextMeta.attemptId = null;
      nextMeta.fenceToken = null;
      nextMeta.sameProviderRetries = 0;
      delete nextMeta.parkReason;
      if ('crashResumeCount' in nextMeta) nextMeta.crashResumeCount = 0;
      if ('restartResumeCount' in nextMeta) nextMeta.restartResumeCount = 0;
      if ('restartResumeTimestamps' in nextMeta) nextMeta.restartResumeTimestamps = [];

      target.status = 'queued';
      target.assignee = null;
      target.claimedUntil = null;
      target.completedAt = null;
      delete target.claimedAt;
      delete target.claimedBy;
      delete target.completedBy;
      delete target.failureReason;
      delete target.lastFailedAgentId;
      target.error = null;
      target.retryAttempts = 0;
      target.retryCount = 0;
      target.escalationCount = 0;
      target.nextRetryAt = null;
      target.backoffMs = 0;
      delete target.cooldownUntil;
      delete target.verdict;
      delete target.authorizationRequirement; // the review runs again and restates it
      target.meta = nextMeta;
      target.updatedAt = now;
    };

    let resultInfo = null;

    const saved = this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) {
        throw makeErr('TASK_NOT_FOUND', 404, `Task not found: ${taskId}`);
      }
      if (task.status === 'done' || task.status === 'completed' || task.status === 'cancelled') {
        throw makeErr(
          'TASK_TERMINAL_CONFLICT',
          409,
          `Cannot retry subtask on ${task.status} task ${taskId}`,
        );
      }
      const subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
      const st = subtasks.find(s => s.id === subtaskId);
      if (!st) {
        throw makeErr('SUBTASK_NOT_FOUND', 404, `Subtask not found: ${subtaskId}`);
      }
      if (st.status === 'claimed' || st.status === 'executing' || st.status === 'done') {
        throw makeErr(
          'SUBTASK_STATUS_CONFLICT',
          409,
          `Cannot retry subtask ${subtaskId} in status '${st.status}'`,
        );
      }

      // BFS over transitive downstream dependents (cycle-safe).
      const downstream = [];
      const visited = new Set([subtaskId]);
      const queue = [subtaskId];
      while (queue.length > 0) {
        const curId = queue.shift();
        for (const other of subtasks) {
          if (!other?.id || visited.has(other.id)) continue;
          if (getDeps(other).includes(curId)) {
            visited.add(other.id);
            downstream.push(other);
            queue.push(other.id);
          }
        }
      }

      const activeDependents = downstream.filter(
        dep => dep.status === 'executing' || dep.status === 'claimed'
      );
      if (activeDependents.length > 0) {
        throw makeErr(
          'DOWNSTREAM_SUBTASK_EXECUTING',
          409,
          `Cannot retry subtask ${subtaskId}: downstream dependent(s) active (${activeDependents.map(x => x.id).join(', ')})`,
          { executingDependents: activeDependents.map(x => x.id) },
        );
      }

      const now = new Date().toISOString();
      const priorTaskStatus = task.status;
      const priorSubtaskStatus = st.status;
      const isAuditSubtask = Boolean(st.meta?.auditTask);
      const retriedSubtaskIds = [subtaskId];

      resetSubtask(st, now);

      if (cascadeDependents) {
        for (const dep of downstream) {
          resetSubtask(dep, now);
          retriedSubtaskIds.push(dep.id);
        }
      }

      const hadHardStop = Boolean(task.metadata?.hardStop);

      const applyTransitionPath = (path) => {
        for (const next of path) {
          const allowed = TASK_TRANSITIONS[task.status];
          if (!allowed || !allowed.includes(next)) {
            throw makeErr(
              'INVALID_TASK_TRANSITION',
              409,
              `Invalid transition: ${task.status} → ${next}`,
            );
          }
          task.status = next;
        }
      };

      if (isAuditSubtask) {
        if (priorTaskStatus === 'failed' || priorTaskStatus === 'awaiting_operator') {
          // Legal multi-step transition through declared TASK_TRANSITIONS edges:
          // failed|awaiting_operator -> queued -> executing -> reviewing.
          clearHardStopOnResume(task, priorTaskStatus, 'queued');
          applyTransitionPath(['queued', 'executing', 'reviewing']);
          task.completedAt = null;
          delete task.failureReason;
          delete task.requeueCount;
          delete task.requeueExhausted;
          delete task.backlogRetryCount;
        } else if (priorTaskStatus === 'reviewing') {
          task.status = 'reviewing';
        }
      } else if (priorTaskStatus === 'failed') {
        // Legal two-step transition: failed -> queued -> executing.
        applyTransitionPath(['queued', 'executing']);
        task.completedAt = null;
        delete task.failureReason;
        delete task.requeueCount;
        delete task.requeueExhausted;
        delete task.backlogRetryCount;
      } else if (priorTaskStatus === 'awaiting_operator') {
        clearHardStopOnResume(task, priorTaskStatus, 'executing');
        applyTransitionPath(['executing']);
        task.completedAt = null;
        delete task.requeueCount;
        delete task.requeueExhausted;
        delete task.backlogRetryCount;
      } else if (priorTaskStatus === 'reviewing') {
        applyTransitionPath(['executing']);
      } else if (priorTaskStatus === 'deferred') {
        // Legal two-step transition: deferred -> queued -> executing.
        // Clear deferral markers set by deferTask(), matching resumeDueDeferredTasks().
        applyTransitionPath(['queued', 'executing']);
        task.nextAttemptAt = null;
        task.deferReason = null;
        task.completedAt = null;
      } else if (priorTaskStatus === 'sleeping') {
        applyTransitionPath(['executing']);
        task.completedAt = null;
      }

      if ((priorTaskStatus === 'failed' || priorTaskStatus === 'awaiting_operator') && task.metadata?.hardStop) {
        const nextTaskMeta = { ...task.metadata };
        delete nextTaskMeta.hardStop;
        task.metadata = nextTaskMeta;
      }
      const hardStopCleared = hadHardStop && !task.metadata?.hardStop;
      task.updatedAt = now;

      const retriedIdSet = new Set(retriedSubtaskIds);
      const preservedCancelled = new Set(
        subtasks.filter(s => s && s.id && s.status === 'cancelled' && !retriedIdSet.has(s.id))
      );
      validateTaskIntegrity(
        preservedCancelled.size === 0
          ? task
          : { ...task, subtasks: subtasks.filter(s => !preservedCancelled.has(s)) }
      );
      resultInfo = {
        priorTaskStatus,
        priorSubtaskStatus,
        taskStatus: task.status,
        retriedSubtaskIds,
        hardStopCleared,
      };
      return d;
    });

    const updatedTask = saved.tasks.find(t => t.id === taskId);

    this._appendEvent(projectId, {
      action: 'subtask_retried',
      taskId,
      subtaskId,
      agent: actor,
      reason: reason || `Operator retried subtask ${subtaskId}`,
      patch: {
        operatorRetry: true,
        cascadeDependents,
        retriedSubtaskIds: resultInfo.retriedSubtaskIds,
        priorTaskStatus: resultInfo.priorTaskStatus,
        taskStatus: resultInfo.taskStatus,
        hardStopCleared: resultInfo.hardStopCleared,
      },
    });
    log.info('Operator retried subtask', {
      projectId,
      taskId,
      subtaskId,
      actor,
      cascadeDependents,
      retriedSubtaskIds: resultInfo.retriedSubtaskIds,
      priorTaskStatus: resultInfo.priorTaskStatus,
      taskStatus: resultInfo.taskStatus,
      hardStopCleared: resultInfo.hardStopCleared,
    });
    this._renderTodoMd(projectId);
    this._notifyInvalidated({
      type: 'subtask_requeued',
      projectId,
      taskId,
      subtaskId,
      retriedSubtaskIds: resultInfo.retriedSubtaskIds,
      reason: reason || 'operatorRetrySubtask',
    });

    return {
      ok: true,
      projectId,
      taskId,
      subtaskId,
      retriedSubtaskIds: resultInfo.retriedSubtaskIds,
      priorTaskStatus: resultInfo.priorTaskStatus,
      taskStatus: resultInfo.taskStatus,
      hardStopCleared: resultInfo.hardStopCleared,
      task: updatedTask,
    };
  }

  /**
   * Atomically requeue a timed-out subtask only when the persisted attempt id
   * and fence token still match. A successor claim is left untouched.
   * Returns true, 'exhausted' when the owned attempt was already settled
   * (escalated or failed inside the same write), or 'stale' when ownership
   * no longer matches. Do not call escalateSubtask or updateSubtask after
   * 'exhausted' — the row is already settled.
   */
  requeueOwnedAttempt(projectId, taskId, subtaskId, spec = {}) {
    const settled = this.settleOwnedTimeout(projectId, taskId, subtaskId, spec);
    if (settled.outcome === 'retry') return true;
    if (settled.outcome === 'stale') return 'stale';
    return 'exhausted';
  }

  /**
   * Settle retry, escalation, or terminal failure for one owned timeout
   * inside a single versioned write. The write is a no-op unless status is
   * executing, assignee is the agent, and attempt id plus fence still match.
   * Returns { outcome: 'retry' | 'escalate' | 'fail' | 'parked' | 'stale' }.
   * resumeMeta (saved commit, original base, task-scoped ref) lands in the
   * same write, so no worker can claim the retry without it. park = { cause,
   * ...evidence } stops in awaiting_operator instead of requeueing, without
   * spending the retry budget.
   * beforeTerminalWrite may replace ownership on the live row immediately
   * before an escalate/fail mutation; the four fields are rechecked and a
   * mismatch returns stale without applying that mutation.
   */
  settleOwnedTimeout(projectId, taskId, subtaskId, {
    agentId, attemptId, fenceToken, reason, provider, beforeTerminalWrite,
    error = null, exitInfo = null, salvaged = false, lastPreservationSha = null,
    recordProviderFailure = true, allowEscalation = true, resumeMeta = null, park = null,
  } = {}) {
    const owns = (st) => Boolean(st)
      && st.status === 'executing'
      && st.assignee === agentId
      && st.meta?.attemptId === attemptId
      && st.meta?.fenceToken === fenceToken;
    let outcome = { outcome: 'stale' };
    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task || TERMINAL_TASK_STATUSES.has(task.status)) {
        outcome = { outcome: 'stale' };
        return d;
      }
      const st = task.subtasks.find(s => s.id === subtaskId);
      if (!owns(st)) {
        log.info('Stale timeout settlement discarded — attempt fence no longer owns subtask', {
          projectId, taskId, subtaskId, agentId, attemptId, fenceToken,
          currentAssignee: st?.assignee ?? null,
          currentStatus: st?.status ?? null,
          currentAttemptId: st?.meta?.attemptId ?? null,
          currentFenceToken: st?.meta?.fenceToken ?? null,
        });
        outcome = { outcome: 'stale' };
        return d;
      }
      if (resumeMeta) st.meta = { ...(st.meta || {}), ...resumeMeta, attemptId, fenceToken };
      if (park) {
        const now = new Date().toISOString();
        const fromStatus = task.status;
        st.status = 'awaiting_operator';
        st.assignee = null;
        st.claimedUntil = null;
        st.completedAt = null;
        delete st.claimedAt;
        delete st.claimedBy;
        delete st.claimToken;
        st.error = `${reason || 'Timed out'} — parked: saved work cannot be resumed safely (${park.cause})`;
        st.meta = { ...(st.meta || {}), attemptId: null, fenceToken: null, lastTimeoutReason: reason || null, parkReason: 'timeout_recovery_unsafe' };
        st.updatedAt = now;
        task.status = 'awaiting_operator';
        task.completedAt = null;
        task.metadata = {
          ...(task.metadata && typeof task.metadata === 'object' && !Array.isArray(task.metadata) ? task.metadata : {}),
          hardStop: { ...park, reason: 'timeout_recovery_unsafe', fromStatus, subtaskId, attemptId, parkedAt: now },
        };
        task.updatedAt = now;
        validateTaskIntegrity(task);
        outcome = { outcome: 'parked', cause: park.cause };
        return d;
      }
      const decision = boundedRetryDecision(st);
      const prevProviders = Array.isArray(st.failedProviders) ? st.failedProviders : [];
      const classification = classifyProviderFailure({
        error: error || { message: reason || 'Timed out' },
        exitInfo: exitInfo || null,
        salvaged: salvaged === true,
        lastPreservationSha: lastPreservationSha || null,
      });
      const recordAttempt = (target, at, updateFailedProviders) => {
        if (!provider) return null;
        const rec = recordProviderAttempt(target, provider, {
          capabilityFailure: classification.capabilityFailure,
          reason: reason || classification.reason,
          salvaged: salvaged === true || classification.reason === 'salvaged_timeout',
          at,
          updateFailedProviders,
        });
        if (rec.changed) {
          target.meta = { ...(target.meta || {}), providerAttempts: rec.providerAttempts };
          if (updateFailedProviders) target.failedProviders = rec.failedProviders;
        }
        return rec;
      };
      if (decision.outcome !== 'exhausted') {
        const now = decision.lastRetryAt;
        const retryCount = (st.retryCount || 0) + 1;
        st.status = 'queued';
        st.assignee = null;
        st.claimedUntil = null;
        st.completedAt = null;
        delete st.claimedAt;
        delete st.claimedBy;
        st.meta = { ...(st.meta || {}), attemptId: null, fenceToken: null, lastTimeoutReason: reason || null };
        st.retryAttempts = decision.attempts;
        st.retryCount = retryCount;
        st.failedProviders = prevProviders;
        if (recordProviderFailure) {
          const rec = recordAttempt(st, now, true);
          if (rec) st.failedProviders = rec.failedProviders;
        }
        st.lastRetryAt = decision.lastRetryAt;
        st.nextRetryAt = decision.nextRetryAt;
        st.backoffMs = decision.backoffMs;
        st.error = reason || 'Timed out';
        st.updatedAt = now;
        task.updatedAt = now;
        outcome = {
          outcome: 'retry',
          attempts: decision.attempts,
          retryCount,
          backoffMs: decision.backoffMs,
          nextRetryAt: decision.nextRetryAt,
        };
        return d;
      }
      if (typeof beforeTerminalWrite === 'function') beforeTerminalWrite(st);
      if (!owns(st)) {
        outcome = { outcome: 'stale' };
        return d;
      }
      const now = new Date().toISOString();
      const verbatim = st.meta?.verbatim === true;
      const retryCount = (st.retryCount || 0) + 1;
      const escalationCount = (st.escalationCount || 0) + 1;
      const ESCALATION = ['low', 'medium', 'high'];
      const priorComplexity = st.complexity || 'medium';
      const currentIdx = ESCALATION.indexOf(priorComplexity);
      const nextComplexity = currentIdx < ESCALATION.length - 1 ? ESCALATION[currentIdx + 1] : priorComplexity;
      if (allowEscalation !== false && !verbatim && escalationCount <= 3 && nextComplexity !== priorComplexity) {
        st.status = 'queued';
        st.assignee = null;
        st.meta = { ...(st.meta || {}), attemptId: null, fenceToken: null, lastTimeoutReason: reason || null };
        st.claimedUntil = null;
        st.completedAt = null;
        delete st.claimedAt;
        delete st.claimedBy;
        st.complexity = nextComplexity;
        if (recordProviderFailure) recordAttempt(st, now, false);
        st.failedProviders = [];
        st.retryCount = retryCount;
        st.escalationCount = escalationCount;
        st.error = `Escalated: ${priorComplexity} → ${nextComplexity} (failed by ${provider || agentId}, retry ${retryCount})`;
        st.updatedAt = now;
        task.updatedAt = now;
        outcome = { outcome: 'escalate', retryCount, escalationCount, complexity: nextComplexity };
        return d;
      }
      const priorError = st.error || null;
      const finalError = verbatim
        ? `${reason || priorError || 'Timed out'} — verbatim retry-once-then-flag exhausted`
        : `${reason || priorError || 'Timed out'} — retry budget exhausted`;
      if (recordProviderFailure) recordAttempt(st, now, false);
      st.status = 'failed';
      st.completedAt = now;
      st.error = finalError;
      st.updatedAt = now;
      task.updatedAt = now;
      outcome = {
        outcome: 'fail',
        failed: true,
        error: finalError,
        exhaustionReason: 'provider_attempts_exhausted',
        noAlternateProvider: allowEscalation === false,
      };
      return d;
    });
    if (outcome.outcome === 'retry') {
      this._appendEvent(projectId, {
        action: 'subtask_retried',
        taskId,
        subtaskId,
        agent: 'system',
        reason: reason || 'Timed out',
      });
      log.info('Timed-out subtask requeued', { projectId, taskId, subtaskId, attemptId, fenceToken, reason });
      this._renderTodoMd(projectId);
      this._notifyInvalidated({ type: 'subtask_requeued', projectId, taskId, subtaskId, reason: reason || 'timeout' });
    } else if (outcome.outcome === 'escalate') {
      this._appendEvent(projectId, {
        action: 'subtask_escalated',
        taskId,
        subtaskId,
        agent: 'system',
        reason: `Escalated after ${provider || agentId} timeout (retry ${outcome.retryCount})`,
      });
      log.warn('Subtask escalated', {
        projectId, taskId, subtaskId,
        retryCount: outcome.retryCount,
        complexity: outcome.complexity,
        failedProvider: provider || agentId,
        failedRunAgent: agentId,
      });
      this._renderTodoMd(projectId);
      this._notifyInvalidated({ type: 'subtask_requeued', projectId, taskId, subtaskId, reason: 'settleOwnedTimeout' });
    } else if (outcome.outcome === 'fail') {
      this._appendEvent(projectId, {
        action: 'subtask_updated',
        taskId,
        subtaskId,
        agent: 'system',
        reason: 'Status → failed',
        patch: { status: 'failed', error: outcome.error },
      });
      log.error('Subtask failed', { projectId, taskId, subtaskId, agent: 'system', error: outcome.error });
      this._renderTodoMd(projectId);
    } else if (outcome.outcome === 'parked') {
      this._appendEvent(projectId, {
        action: 'subtask_parked_awaiting_operator',
        taskId,
        subtaskId,
        agent: 'system',
        reason: `timeout_recovery_unsafe: ${outcome.cause}`,
      });
      log.warn('Timed-out subtask parked: unsafe to resume', { projectId, taskId, subtaskId, attemptId, cause: outcome.cause });
      this._renderTodoMd(projectId);
    }
    return outcome;
  }

  /**
   * Atomically return an executing or claimed subtask interrupted by a graceful
   * restart or unexpected crash back to `queued` without punitive side effects:
   *   - never increments retryCount, retryAttempts, or escalationCount
   *   - never fails verbatim subtasks
   *   - never records provider failure penalties or modifies failedProviders
   *   - persists resumeBranch, resumeHeadSha, resumeChangedFiles,
   *     resumeSessionId, interruptedAt, and interruptedByShutdown in st.meta
   *
   * Enforces persisted resume-loop caps so infinite crash/restart cycles park
   * both subtask and task into `awaiting_operator`:
   *   - crashResumeCount: cap 2
   *   - restartResumeCount: cap 5 total, or 3 within a 30-minute sliding window
   */
  requeueInterruptedSubtask(projectId, taskId, subtaskId, resumeMeta = {}) {
    const metaInput = resumeMeta && typeof resumeMeta === 'object' ? resumeMeta : {};
    const nowMs = Number.isFinite(metaInput.nowMs) ? metaInput.nowMs : Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let result = {
      outcome: 'missing',
      requeued: false,
      parked: false,
      kind: null,
      reason: null,
      crashResumeCount: 0,
      restartResumeCount: 0,
      restartResumeTimestamps: [],
      subtaskStatus: null,
      taskStatus: null,
      resumeMeta: null,
    };

    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) {
        result = { ...result, outcome: 'missing' };
        return d;
      }
      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        result = { ...result, outcome: 'terminal', taskStatus: task.status };
        return d;
      }
      const st = (task.subtasks || []).find(s => s.id === subtaskId);
      if (!st) {
        result = { ...result, outcome: 'missing', taskStatus: task.status };
        return d;
      }
      if (st.status !== 'executing' && st.status !== 'claimed') {
        result = {
          ...result,
          outcome: 'stale',
          subtaskStatus: st.status,
          taskStatus: task.status,
        };
        return d;
      }
      if (
        (metaInput.expectedAttemptId !== undefined && st.meta?.attemptId !== metaInput.expectedAttemptId)
        || (metaInput.expectedFenceToken !== undefined && st.meta?.fenceToken !== metaInput.expectedFenceToken)
        || (metaInput.expectedAssignee !== undefined && st.assignee !== metaInput.expectedAssignee)
        || (metaInput.expectedClaimedAt !== undefined && st.claimedAt !== metaInput.expectedClaimedAt)
      ) {
        result = {
          ...result,
          outcome: 'stale',
          subtaskStatus: st.status,
          taskStatus: task.status,
        };
        return d;
      }

      const prevMeta = st.meta && typeof st.meta === 'object' ? st.meta : {};
      const isRestart = metaInput.kind === 'restart'
        || (metaInput.kind !== 'crash' && (metaInput.interruptedByShutdown ?? prevMeta.interruptedByShutdown) === true);

      const mergedResume = {
        resumeBranch: Object.prototype.hasOwnProperty.call(metaInput, 'resumeBranch')
          ? (metaInput.resumeBranch ?? null)
          : (prevMeta.resumeBranch ?? null),
        resumeHeadSha: Object.prototype.hasOwnProperty.call(metaInput, 'resumeHeadSha')
          ? (metaInput.resumeHeadSha ?? null)
          : (prevMeta.resumeHeadSha ?? null),
        resumeChangedFiles: Object.prototype.hasOwnProperty.call(metaInput, 'resumeChangedFiles')
          ? (Array.isArray(metaInput.resumeChangedFiles) ? [...metaInput.resumeChangedFiles] : null)
          : (Array.isArray(prevMeta.resumeChangedFiles) ? [...prevMeta.resumeChangedFiles] : null),
        resumeSessionId: Object.prototype.hasOwnProperty.call(metaInput, 'resumeSessionId')
          ? (metaInput.resumeSessionId ?? null)
          : (prevMeta.resumeSessionId ?? null),
        interruptedAt: metaInput.interruptedAt !== undefined ? metaInput.interruptedAt : nowIso,
        interruptedByShutdown: isRestart,
      };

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
      } else {
        if (prevCrashCount >= CRASH_RESUME_CAP) {
          parkReason = 'crash_resume_cap_exceeded';
        } else {
          nextCrashCount = prevCrashCount + 1;
        }
      }

      const nextMeta = {
        ...prevMeta,
        ...mergedResume,
        resumeCause: null,
        attemptId: null,
        fenceToken: null,
        crashResumeCount: nextCrashCount,
        restartResumeCount: nextRestartCount,
        restartResumeTimestamps: nextRestartTimestamps,
      };

      // Release claim ownership without touching retryCount, retryAttempts,
      // escalationCount, failedProviders, providerAttempts, cooldown, or verbatim.
      st.assignee = null;
      st.claimedUntil = null;
      st.completedAt = null;
      delete st.claimedAt;
      delete st.claimedBy;
      delete st.claimToken;
      st.updatedAt = nowIso;
      task.updatedAt = nowIso;

      if (parkReason) {
        const priorTaskStatus = task.status;
        nextMeta.parkReason = parkReason;
        st.meta = nextMeta;
        st.status = 'awaiting_operator';
        st.error = parkReason === 'crash_resume_cap_exceeded'
          ? `Parked in awaiting_operator: crash resume cap (${CRASH_RESUME_CAP}) exceeded`
          : parkReason === 'restart_resume_cap_exceeded'
            ? `Parked in awaiting_operator: restart resume cap (${RESTART_RESUME_CAP}) exceeded`
            : `Parked in awaiting_operator: restart resume rate cap (${RESTART_RESUME_WINDOW_CAP} in 30m) exceeded`;
        task.status = 'awaiting_operator';
        task.completedAt = null;
        task.metadata = {
          ...(task.metadata && typeof task.metadata === 'object' && !Array.isArray(task.metadata) ? task.metadata : {}),
          hardStop: {
            reason: parkReason,
            fromStatus: priorTaskStatus,
            subtaskId,
            crashResumeCount: nextCrashCount,
            restartResumeCount: nextRestartCount,
            restartResumeTimestamps: nextRestartTimestamps,
            ...mergedResume,
            parkedAt: nowIso,
          },
        };
        validateTaskIntegrity(task);
        result = {
          outcome: 'parked',
          requeued: false,
          parked: true,
          kind: isRestart ? 'restart' : 'crash',
          reason: parkReason,
          crashResumeCount: nextCrashCount,
          restartResumeCount: nextRestartCount,
          restartResumeTimestamps: nextRestartTimestamps,
          subtaskStatus: st.status,
          taskStatus: task.status,
          resumeMeta: mergedResume,
        };
        return d;
      }

      delete nextMeta.parkReason;
      st.meta = nextMeta;
      st.status = 'queued';
      validateTaskIntegrity(task);
      result = {
        outcome: 'requeued',
        requeued: true,
        parked: false,
        kind: isRestart ? 'restart' : 'crash',
        reason: null,
        crashResumeCount: nextCrashCount,
        restartResumeCount: nextRestartCount,
        restartResumeTimestamps: nextRestartTimestamps,
        subtaskStatus: st.status,
        taskStatus: task.status,
        resumeMeta: mergedResume,
      };
      return d;
    });

    if (result.outcome === 'requeued') {
      this._appendEvent(projectId, {
        action: 'subtask_interrupted_requeued',
        taskId,
        subtaskId,
        agent: 'system',
        reason: result.kind === 'restart'
          ? 'Requeued after restart interruption (non-punitive)'
          : 'Requeued after crash interruption (non-punitive)',
        patch: {
          kind: result.kind,
          resumeBranch: result.resumeMeta.resumeBranch,
          resumeHeadSha: result.resumeMeta.resumeHeadSha,
          crashResumeCount: result.crashResumeCount,
          restartResumeCount: result.restartResumeCount,
        },
      });
      this._renderTodoMd(projectId);
      this._notifyInvalidated({
        type: 'subtask_requeued',
        projectId,
        taskId,
        subtaskId,
        reason: result.kind === 'restart' ? 'restart_interruption' : 'crash_interruption',
      });
    } else if (result.outcome === 'parked') {
      this._appendEvent(projectId, {
        action: 'subtask_parked_awaiting_operator',
        taskId,
        subtaskId,
        agent: 'system',
        reason: result.reason,
        patch: {
          reason: result.reason,
          crashResumeCount: result.crashResumeCount,
          restartResumeCount: result.restartResumeCount,
        },
      });
      log.warn('Interrupted subtask parked in awaiting_operator', {
        projectId,
        taskId,
        subtaskId,
        reason: result.reason,
        crashResumeCount: result.crashResumeCount,
        restartResumeCount: result.restartResumeCount,
      });
      this._renderTodoMd(projectId);
      this._notifyInvalidated({
        type: 'task_parked',
        projectId,
        taskId,
        subtaskId,
        reason: result.reason,
      });
    }

    return result;
  }

  /**
   * Get the next queued subtask for a task, or null if none.
   * Priority: previously-failed subtasks (retryCount > 0 or error set) before fresh ones,
   * then natural array order (original plan sequence) within each group.
   *
   * @param {string} excludeProvider - optional provider to skip (pull model: agent passes its own
   *   provider so it skips subtasks it has already failed on, rather than blocking the whole task)
   */
  getNextSubtask(projectId, taskId, excludeProvider = null, eligibilityFn = null) {
    const data = this.load(projectId);
    const task = data.tasks.find(t => t.id === taskId);
    if (!task) return null;
    let queued = task.subtasks.filter(s => s.status === 'queued');
    // Respect exponential backoff: skip subtasks whose nextRetryAt is still in the future
    const now = new Date().toISOString();
    queued = queued.filter(s => !s.nextRetryAt || s.nextRetryAt <= now);
    // Optional caller eligibility predicate (e.g. role/cooldown match) prevents
    // head-of-line blocking when queued[0] is architect-only and a local dev polls.
    if (typeof eligibilityFn === 'function') {
      queued = queued.filter(s => {
        try { return Boolean(eligibilityFn(s)); } catch { return false; }
      });
    }
    if (queued.length === 0) return null;
    // Soft provider preference: deprioritize subtasks where the polling provider
    // has capability failures, but NEVER hard-skip them (a sole eligible provider
    // on a single-provider project must stay claimable). "Clean up your toys"
    // retry preference then breaks ties, followed by natural plan order.
    const ordered = queued.map((s, index) => ({
      s,
      index,
      score: excludeProvider ? providerAttemptScore(s, excludeProvider) : 0,
      retry: (s.error || (s.retryCount ?? 0) > 0) ? 1 : 0,
    })).sort((a, b) => (a.score - b.score)
      || (b.retry - a.retry)
      || (a.index - b.index));
    return ordered[0].s;
  }

  /**
   * Check if agent is on cooldown and when it expires.
   * @param {string} projectId
   * @param {string} agentId
   */
  isAgentOnCooldown(projectId, agentId) {
    const data = this._loadReadOnly(projectId);
    if (!data || !data.tasks) return { onCooldown: false };
    for (const task of data.tasks) {
      if (!task || !task.subtasks) continue;
      for (const st of task.subtasks) {
        if (st.cooldownUntil && st.cooldownUntil > new Date().toISOString()) {
          if (st.assignee === agentId) {
            return { onCooldown: true, expiresAt: st.cooldownUntil };
          }
        }
      }
    }
    return { onCooldown: false };
  }

  /**
   * Extend (never shorten) claimedUntil for a matching active claim.
   * Returns true if claimedUntil was extended, false otherwise.
   *
   * @param {string} projectId
   * @param {string} taskId
   * @param {string} subtaskId
   * @param {Object} [opts]
   * @param {string|null} [opts.agentId]
   * @param {string|null} [opts.claimToken]
   * @param {number} [opts.extendMs=300000]
   * @returns {boolean}
   */
  renewSubtaskLease(projectId, taskId, subtaskId, { agentId = null, claimToken = null, extendMs = 300_000 } = {}) {
    const ms = Number(extendMs);
    if (!Number.isFinite(ms) || ms <= 0) return false;
    let renewed = false;
    this._mutateTaskWithRetry(projectId, taskId, (d, task) => {
      renewed = false;
      if (!task || TERMINAL_TASK_STATUSES.has(task.status)) return d;
      const st = task.subtasks?.find(s => s.id === subtaskId);
      if (!st) return d;
      if (st.status !== 'claimed' && st.status !== 'executing') return d;
      if (agentId != null && st.assignee !== agentId) return d;
      if (claimToken != null && st.claimToken !== claimToken) return d;

      const candidateMs = Date.now() + ms;
      const currentMs = st.claimedUntil ? new Date(st.claimedUntil).getTime() : 0;
      if (Number.isFinite(currentMs) && candidateMs <= currentMs) return d;

      const ts = new Date().toISOString();
      st.claimedUntil = new Date(candidateMs).toISOString();
      st.updatedAt = ts;
      renewed = true;
      return d;
    });
    return renewed;
  }

  /**
   * Check for expired claims (claimedUntil passed) and handle them.
   * On first timeout: requeue to same pool. On second timeout: escalate to higher-tier agent.
   * Re-verifies ownership inside each CAS write so a completion or successor claim
   * that landed after the scan cannot be clobbered (audit 2026-08-11).
   * @param {string} projectId
   * @param {Object} [agentMap] - optional agent map for provider lookup during escalation
   * @param {Object} [options]
   * @param {Function} [options.isAttemptLive] - predicate (subtask, task) => boolean; skips expiry when true
   * Returns array of expired subtask descriptors from the scan (pre-mutation).
   */
  checkExpiredClaims(projectId, agentMap = {}, options = {}) {
    const isAttemptLive = typeof options?.isAttemptLive === 'function' ? options.isAttemptLive : null;
    const isLive = (st, task) => {
      if (!isAttemptLive || !st) return false;
      try {
        return Boolean(isAttemptLive(st, task));
      } catch (err) {
        log.warn('checkExpiredClaims: isAttemptLive predicate threw — skipping expiry for safety', {
          projectId, taskId: task?.id || null, subtaskId: st?.id || null, error: err?.message,
        });
        return true;
      }
    };

    const data = this._loadReadOnly(projectId);
    const expired = [];
    const now = Date.now();

    for (const task of data.tasks) {
      if ((task.status !== 'executing' && task.status !== 'reviewing') || task.type === 'daemon') continue;
      for (const st of task.subtasks) {
        if ((st.status === 'claimed' || st.status === 'executing') && st.claimedUntil) {
          if (now > new Date(st.claimedUntil).getTime()) {
            if (isLive(st, task)) {
              log.debug('checkExpiredClaims: skipping live attempt in scan', {
                projectId, taskId: task.id, subtaskId: st.id, assignee: st.assignee,
                attemptId: st.meta?.attemptId || null,
              });
              continue;
            }
            expired.push({
              taskId: task.id,
              subtaskId: st.id,
              assignee: st.assignee,
              claimedAt: st.claimedAt || null,
              claimToken: st.claimToken || null,
              attemptId: st.meta?.attemptId || null,
            });
          }
        }
      }
    }

    // Handle expirations
    for (const { taskId, subtaskId, assignee, claimedAt, claimToken, attemptId } of expired) {
      const key = `${taskId}:${subtaskId}`;
      const count = this._requeueCounts.get(key) || 0;

      if (count < 1) {
        // Requeue once (same agent pool) — CAS re-check: still this claim generation,
        // still non-terminal, and still not live. Skip (do not burn the requeue count)
        // if the scan was stale relative to a concurrent completion, re-claim, or live worker.
        let applied = false;
        this._saveWithRetry(projectId, (d) => {
          applied = false;
          const task = d.tasks.find(t => t.id === taskId);
          if (!task || TERMINAL_TASK_STATUSES.has(task.status)) return d;
          const st = task.subtasks.find(s => s.id === subtaskId);
          if (!st) return d;
          if (st.status !== 'claimed' && st.status !== 'executing') return d;
          if (assignee && st.assignee !== assignee) return d;
          if ((st.claimedAt || null) !== claimedAt) return d;
          if ((st.claimToken || null) !== claimToken) return d;
          if ((st.meta?.attemptId || null) !== attemptId) return d;
          if (st.claimedUntil && new Date(st.claimedUntil).getTime() > Date.now()) return d;
          if (isLive(st, task)) return d;

          // Cooldown expiry cleanup (best-effort, same write)
          if (st.cooldownUntil && new Date(st.cooldownUntil).getTime() < Date.now()) {
            const provider = agentMap[assignee]?.provider || assignee;
            if (st.failedProviders && st.failedProviders.includes(provider)) {
              st.failedProviders = st.failedProviders.filter(p => p !== provider);
            }
            st.cooldownUntil = null;
          }

          const ts = new Date().toISOString();
          st.status = 'queued';
          st.assignee = null;
          st.claimedUntil = null;
          st.completedAt = null;
          delete st.claimedAt;
          delete st.claimedBy;
          delete st.claimToken;
          if (st.meta) {
            st.meta = { ...st.meta, attemptId: null, fenceToken: null };
          }
          st.error = `Timed out (was assigned to ${assignee})`;
          st.updatedAt = ts;
          task.updatedAt = ts;
          applied = true;
          return d;
        });
        if (applied) {
          this._requeueCounts.set(key, count + 1);
          this._notifyInvalidated({ type: 'claim_expired', projectId, taskId, subtaskId, reason: 'claim_expired' });
          this._appendEvent(projectId, {
            action: 'subtask_updated',
            taskId,
            subtaskId,
            agent: 'system',
            reason: `Timed out (was assigned to ${assignee})`,
          });
        }
      } else {
        // Re-check liveness and claim generation before second-timeout escalation / permanent fail
        const freshData = this._loadReadOnly(projectId);
        const freshTask = freshData.tasks.find(t => t.id === taskId);
        const freshSt = freshTask?.subtasks?.find(s => s.id === subtaskId);
        if (!freshTask || TERMINAL_TASK_STATUSES.has(freshTask.status) || !freshSt) continue;
        if (freshSt.status !== 'claimed' && freshSt.status !== 'executing') continue;
        if (assignee && freshSt.assignee !== assignee) continue;
        if ((freshSt.claimedAt || null) !== claimedAt) continue;
        if ((freshSt.claimToken || null) !== claimToken) continue;
        if ((freshSt.meta?.attemptId || null) !== attemptId) continue;
        if (freshSt.claimedUntil && new Date(freshSt.claimedUntil).getTime() > Date.now()) continue;
        if (isLive(freshSt, freshTask)) {
          log.debug('checkExpiredClaims: skipping second-timeout escalation for live attempt', {
            projectId, taskId, subtaskId, assignee: freshSt.assignee,
            attemptId: freshSt.meta?.attemptId || null,
          });
          continue;
        }

        // Second timeout — escalate to higher-tier provider instead of giving up
        const provider = agentMap[assignee]?.provider || assignee;
        const escalated = this.escalateSubtask(
          projectId, taskId, subtaskId, provider,
          { agentId: assignee, claimedAt: claimedAt || undefined, claimToken, attemptId },
        );
        if (escalated === 'stale') continue; // claim changed hands since expiry scan — nothing to do
        if (!escalated) {
          try {
            this.updateSubtask(projectId, taskId, subtaskId,
              { status: 'failed', error: `Timed out twice (last: ${assignee}). All providers exhausted.` },
              'system'
            );
          } catch (err) {
            // done-guard may reject if the subtask completed between escalate and fail
            log.info('Second-timeout permanent fail skipped', {
              projectId, taskId, subtaskId, error: err.message,
            });
          }
        }
      }
    }

    return expired;
  }

  /**
   * Check if all subtasks in a task are terminal (done or failed).
   */
  isTaskComplete(projectId, taskId) {
    const data = this.load(projectId);
    const task = data.tasks.find(t => t.id === taskId);
    if (!task) {
      log.debug('isTaskComplete: task not found', { projectId, taskId });
      return false;
    }
    if (task.subtasks.length === 0) {
      log.debug('isTaskComplete: no subtasks', { projectId, taskId });
      return false;
    }
    const isComplete = task.subtasks.every(s => s.status === 'done' || s.status === 'failed' || s.status === 'cancelled');
    log.debug('isTaskComplete: checking completion', {
      projectId,
      taskId,
      isComplete,
      subtaskCount: task.subtasks.length,
      subtaskStatuses: task.subtasks.map(s => ({ id: s.id, status: s.status })),
    });
    return isComplete;
  }

  /**
   * Check if any subtask failed.
   */
  hasFailedSubtasks(projectId, taskId) {
    const data = this.load(projectId);
    const task = data.tasks.find(t => t.id === taskId);
    if (!task) return false;
    return task.subtasks.some(s => s.status === 'failed');
  }

  // --- Daemon Lifecycle ---

  /**
   * Reset a daemon task for its next cycle.
   * Requeues all subtasks, increments cycleCount, sets sleepUntil.
   */
  resetDaemonCycle(projectId, taskId) {
    const data = this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task || task.type !== 'daemon') throw new Error(`Not a daemon task: ${taskId}`);

      // Reset all subtasks to queued
      for (const st of task.subtasks) {
        st.status = 'queued';
        st.assignee = null;
        st.claimedUntil = null;
        st.result = null;
        st.error = null;
        st.startedAt = null;
        st.completedAt = null;
        st.updatedAt = new Date().toISOString();
      }

      if (task.meta && typeof task.meta === 'object' && !Array.isArray(task.meta)) {
        const nextTaskMeta = { ...task.meta };
        delete nextTaskMeta.verificationSnapshotSha;
        delete nextTaskMeta.candidateHeadSha;
        delete nextTaskMeta.candidateGeneration;
        delete nextTaskMeta.integratedCommitShas;
        task.meta = nextTaskMeta;
      }
      // Update daemon metadata
      task.daemon.cycleCount = (task.daemon.cycleCount || 0) + 1;
      task.daemon.lastCycleAt = new Date().toISOString();
      task.daemon.sleepUntil = new Date(Date.now() + (task.daemon.sleepIntervalMs || 3600000)).toISOString();
      task.updatedAt = new Date().toISOString();

      return d;
    });

    this._appendEvent(projectId, {
      action: 'daemon_cycle_complete',
      taskId,
      agent: 'system',
      reason: `Cycle ${data.tasks.find(t => t.id === taskId)?.daemon?.cycleCount} complete, sleeping`,
    });

    this._renderTodoMd(projectId);
    return data.tasks.find(t => t.id === taskId);
  }

  /**
   * Check if a daemon task's sleep period has elapsed.
   */
  isDaemonReady(projectId, taskId) {
    const task = this.getTaskReadOnly(projectId, taskId);
    if (!task || task.type !== 'daemon' || task.status !== 'sleeping') return false;
    if (task.daemon.paused) return false;
    if (!task.daemon.sleepUntil) return true;
    return Date.now() >= new Date(task.daemon.sleepUntil).getTime();
  }

  /**
   * Check and reset daily spend if day boundary has passed.
   * Returns true if spend was reset.
   */
  resetDailySpendIfNeeded(projectId, taskId) {
    const data = this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task?.daemon) return d;

      const resetTime = new Date(task.daemon.dailySpendReset || 0);
      const now = new Date();
      // Reset if it's been more than 24 hours
      if (now - resetTime > 24 * 60 * 60 * 1000) {
        task.daemon.dailySpend = 0;
        task.daemon.dailySpendReset = now.toISOString();
        task.updatedAt = now.toISOString();
      }
      return d;
    });
    return data;
  }

  /**
   * Record spend for a daemon task. Returns true if caps are OK, false if cap exceeded.
   */
  recordDaemonSpend(projectId, taskId, costUsd) {
    let capExceeded = false;
    let exceedReason = null;

    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task?.daemon) return d;

      task.daemon.totalSpend = (task.daemon.totalSpend || 0) + costUsd;
      task.daemon.dailySpend = (task.daemon.dailySpend || 0) + costUsd;
      task.updatedAt = new Date().toISOString();

      if (task.daemon.maxDailyCost && task.daemon.dailySpend > task.daemon.maxDailyCost) {
        capExceeded = true;
        exceedReason = `Daily spend $${task.daemon.dailySpend.toFixed(2)} exceeds cap $${task.daemon.maxDailyCost.toFixed(2)}`;
      }
      if (task.daemon.maxPerCycleCost) {
        // Per-cycle: estimate from subtask count — rough proxy
        const cycleCost = costUsd; // individual subtask cost
        if (cycleCost > task.daemon.maxPerCycleCost) {
          capExceeded = true;
          exceedReason = `Subtask cost $${cycleCost.toFixed(2)} exceeds per-cycle cap $${task.daemon.maxPerCycleCost.toFixed(2)}`;
        }
      }

      return d;
    });

    if (capExceeded) {
      this._appendEvent(projectId, {
        action: 'daemon_spend_cap_exceeded',
        taskId,
        agent: 'system',
        reason: exceedReason,
      });
    }

    return { ok: !capExceeded, reason: exceedReason };
  }

  /**
   * Pause a daemon task (e.g., spend cap exceeded).
   */
  pauseDaemon(projectId, taskId, reason, userId = null) {
    this._saveWithRetryScoped(projectId, userId,
      (d) => d.tasks.find(t => t.id === taskId),
      (d) => {
        const task = d.tasks.find(t => t.id === taskId);
        if (!task?.daemon) return d;
        task.daemon.paused = true;
        task.daemon.pauseReason = reason;
        task.updatedAt = new Date().toISOString();
        return d;
      });

    this._appendEvent(projectId, {
      action: 'daemon_paused',
      taskId,
      agent: 'system',
      reason,
    });
  }

  /**
   * Resume a paused daemon task.
   */
  resumeDaemon(projectId, taskId, userId = null) {
    this._saveWithRetryScoped(projectId, userId,
      (d) => d.tasks.find(t => t.id === taskId),
      (d) => {
        const task = d.tasks.find(t => t.id === taskId);
        if (!task?.daemon) return d;
        task.daemon.paused = false;
        task.daemon.pauseReason = null;
        task.updatedAt = new Date().toISOString();
        return d;
      });

    this._appendEvent(projectId, {
      action: 'daemon_resumed',
      taskId,
      agent: 'system',
      reason: 'Resumed by user',
    });
  }

  /**
   * Dismiss failed tasks: the operator has seen the failure. A dismissal is
   * an acknowledgement, not a status change — the task stays `failed`, and
   * the record binds it to that status so a task that is later requeued and
   * fails again is a fresh, undismissed failure. Nothing is written for a
   * task that is not `failed` or was already dismissed for its current status.
   * @returns {{ dismissed: string[], skipped: { id: string, status: string }[] }}
   */
  dismissTasks(projectId, taskIds, { userId = null, reason = 'Failure acknowledged by operator' } = {}) {
    const wanted = new Set((Array.isArray(taskIds) ? taskIds : [taskIds]).filter(Boolean));
    const now = new Date().toISOString();
    const dismissed = [];
    const skipped = [];
    this._saveWithRetry(projectId, (d) => {
      dismissed.length = 0;
      skipped.length = 0;
      for (const task of d.tasks) {
        if (!wanted.has(task.id)) continue;
        if (task.status !== 'failed' || isTaskDismissed(task)) {
          skipped.push({ id: task.id, status: task.status });
          continue;
        }
        task.dismissed = { at: now, status: task.status, completedAt: task.completedAt ?? null, by: userId || 'system' };
        dismissed.push(task.id);
      }
      return d;
    });
    for (const taskId of wanted) {
      if (!dismissed.includes(taskId) && !skipped.some(s => s.id === taskId)) skipped.push({ id: taskId, status: 'missing' });
    }
    if (dismissed.length) {
      this._appendEvent(projectId, {
        action: 'tasks_dismissed',
        taskIds: [...dismissed],
        agent: userId || 'system',
        reason,
      });
    }
    return { dismissed, skipped };
  }

  /**
   * Check if a daemon task needs re-planning (every N cycles).
   */
  daemonNeedsReplan(projectId, taskId, rePlanInterval = 5) {
    const task = this.getTaskReadOnly(projectId, taskId);
    if (!task?.daemon) return false;
    return (task.daemon.cycleCount || 0) > 0 && (task.daemon.cycleCount % rePlanInterval) === 0;
  }

  // --- Git Tracking ---

  setGitBaseline(projectId, taskId, baseline) {
    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      task.gitBaseline = baseline;
      task.updatedAt = new Date().toISOString();
      return d;
    });
  }

  setTouchedFiles(projectId, taskId, files) {
    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      task.touchedFiles = files;
      task.updatedAt = new Date().toISOString();
      return d;
    });
  }

  setTaskFiles(projectId, taskId, files) {
    this._saveWithRetry(projectId, (d) => {
      const task = d.tasks.find(t => t.id === taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      task.taskFiles = files;
      task.updatedAt = new Date().toISOString();
      return d;
    });
  }

  /**
   * Assign multiple agents to a task for deliberation.
   *
   * @param {string} projectId - The project ID
   * @param {string} taskId - The task ID
   * @param {string[]} agentIds - Array of agent IDs (must be 2 or more)
   * @param {object} config - Optional deliberation config (timeoutMs, consensusThreshold)
   * @returns {object} - Object with taskId, sessionId, and assigned agents
   * @throws {Error} if agentIds has fewer than 2 agents or deliberation protocol not initialized
   */
  assignMultipleAgents(_projectId, _taskId, _agentIds, _config = {}) {
    throw new Error('Legacy multi-agent deliberation has been retired in Phase 3B; use Council (council.start or /council).');
  }

  // --- TODO.md Rendering ---

  _renderTodoMd(projectId) {
    const data = this.load(projectId, { clone: false });
    if (data.tasks.length === 0) return;

    const lines = ['# Task Progress', '', '*Auto-generated from state.sqlite — do not edit manually.*', ''];

    for (const task of data.tasks) {
      const icon = task.status === 'done' ? '[x]' :
                   task.status === 'failed' ? '[!]' :
                   task.status === 'cancelled' ? '[-]' :
                   task.status === 'executing' ? '[~]' :
                   task.status === 'sleeping' ? '[z]' :
                   task.status === 'planning' ? '[>]' : '[ ]';

      const typeTag = task.type === 'daemon' ? ' (daemon)' : '';
      lines.push(`## ${icon} ${task.title}${typeTag}`);
      let statusLine = `Status: ${task.status} | Created: ${task.createdAt?.split('T')[0] || 'unknown'}`;
      if (task.daemon) {
        statusLine += ` | Cycle: ${task.daemon.cycleCount || 0}`;
        if (task.daemon.paused) statusLine += ' | PAUSED';
      }
      lines.push(statusLine);
      if (task.doneCriteria) lines.push(`Done when: ${task.doneCriteria}`);
      lines.push('');

      if (task.subtasks.length > 0) {
        for (const st of task.subtasks) {
          const stIcon = st.status === 'done' ? '[x]' :
                         st.status === 'failed' ? '[!]' :
                         st.status === 'executing' ? '[~]' :
                         st.status === 'claimed' ? '[>]' : '[ ]';
          const assignee = st.assignee ? ` @${st.assignee}` : '';
          lines.push(`- ${stIcon} ${st.text}${assignee}`);
          if (st.result) lines.push(`  Result: ${String(st.result).substring(0, 200)}`);
          if (st.error) lines.push(`  Error: ${st.error}`);
        }
        lines.push('');
      }
    }

    const todoPath = this._todoPath(projectId);
    try {
      writeFileSync(todoPath, lines.join('\n'));
    } catch {
      // Non-critical — don't crash if project dir is read-only
    }
  }

  // --- Display Formatting ---

  formatTaskList(projectId) {
    const data = this.load(projectId);
    if (data.tasks.length === 0) return 'No tasks.';

    const statusIcons = {
      queued: '[ ]', planning: '[>]', executing: '[~]',
      reviewing: '[?]', done: '[x]', failed: '[!]', cancelled: '[-]',
      sleeping: '[z]',
    };

    const lines = ['**Tasks**'];
    for (const task of data.tasks) {
      const icon = statusIcons[task.status] || '[ ]';
      const subs = task.subtasks.length > 0
        ? ` (${task.subtasks.filter(s => s.status === 'done').length}/${task.subtasks.length} subtasks)`
        : '';
      const typeTag = task.type === 'daemon' ? ' [daemon]' : '';
      const daemonInfo = task.daemon ? ` cycle:${task.daemon.cycleCount || 0}` : '';
      const pauseTag = task.daemon?.paused ? ' PAUSED' : '';
      lines.push(`${icon} \`${task.id}\` — ${task.title}${typeTag}${daemonInfo}${subs}${pauseTag}`);
    }

    return lines.join('\n');
  }

  formatTaskDetail(projectId, taskId) {
    const task = this.getTaskReadOnly(projectId, taskId);
    if (!task) return `Task not found: ${taskId}`;

    const lines = [
      `**${task.title}**`,
      `ID: \`${task.id}\``,
      `Type: ${task.type || 'oneshot'}`,
      `Status: ${task.status}`,
      `Project: ${task.project}#${task.channel}`,
    ];

    if (task.daemon) {
      lines.push(`Cycle: ${task.daemon.cycleCount || 0}`);
      lines.push(`Sleep interval: ${Math.round((task.daemon.sleepIntervalMs || 0) / 60000)}m`);
      if (task.daemon.sleepUntil) lines.push(`Sleep until: ${task.daemon.sleepUntil}`);
      if (task.daemon.totalSpend) lines.push(`Total spend: $${task.daemon.totalSpend.toFixed(2)}`);
      if (task.daemon.dailySpend) lines.push(`Daily spend: $${task.daemon.dailySpend.toFixed(2)}`);
      if (task.daemon.paused) lines.push(`PAUSED: ${task.daemon.pauseReason || 'unknown'}`);
    }
    if (task.doneCriteria) lines.push(`Done criteria: ${task.doneCriteria}`);
    if (task.context) lines.push(`Context: ${String(task.context).substring(0, 300)}`);
    if (task.plan) lines.push(`Plan: ${String(task.plan).substring(0, 500)}`);

    lines.push(`Created: ${task.createdAt}`);
    if (task.startedAt) lines.push(`Started: ${task.startedAt}`);
    if (task.completedAt) lines.push(`Completed: ${task.completedAt}`);

    if (task.subtasks.length > 0) {
      lines.push('', '**Subtasks:**');
      for (let i = 0; i < task.subtasks.length; i++) {
        const st = task.subtasks[i];
        const icon = st.status === 'done' ? '[x]' :
                     st.status === 'failed' ? '[!]' :
                     st.status === 'executing' ? '[~]' :
                     st.status === 'claimed' ? '[>]' : '[ ]';
        const assignee = st.assignee ? ` → @${st.assignee}` : '';
        lines.push(`${i + 1}. ${icon} ${st.text}${assignee}`);
        if (st.result) lines.push(`   Result: ${String(st.result).substring(0, 200)}`);
        if (st.error) lines.push(`   Error: ${st.error}`);
      }
    }

    return lines.join('\n');
  }

  /**
   * Format task context for agent prompts.
   * Returns a compact string agents see when executing subtasks.
   */
  /**
   * Format task context for agent prompts.
   * Returns a compact string agents see when executing subtasks.
   * @param {Object} [campaignManager] - optional CampaignManager for campaign context injection
   * @param {Object} [agent] - full agent metadata (model/endpoint/backend) for locality-aware budgets
   */
  formatForAgentContext(projectId, taskId, subtaskId, campaignManager = null, learningsManager = null, vaultQuery = null, agentRole = null, provider = null, agentId = null, agentMemoryStore = null, contextMeta = null, agent = null) {
    const task = this.getTaskReadOnly(projectId, taskId);
    if (!task) return null;

    const st = task.subtasks.find(s => s.id === subtaskId);
    if (!st) return null;

    // Normalize: s.result may be a string (legacy) or a ResponseObject
    // ({text, ...}) from CliAgent. Same defensive pattern used at the 6
    // sites fixed in commit 0df374f8 — silent here because persisted
    // results from before that normalization landed in DB still surface.
    const completedSibs = task.subtasks
      .filter(s => s.status === 'done')
      .map(s => {
        const raw = s.result;
        const str = typeof raw === 'string' ? raw
          : (raw?.text != null ? String(raw.text) : (raw == null ? 'completed' : String(raw)));
        return `  - ${s.text}: ${str.substring(0, 200)}`;
      })
      .join('\n');

    const lines = [];

    // Inject campaign context if task belongs to a campaign
    if (task.campaignId && campaignManager) {
      const campaignCtx = campaignManager.formatCampaignContext(task.project, task.campaignId);
      if (campaignCtx) {
        lines.push(campaignCtx);
        lines.push('');
      }
    }

    // Inject collective learnings context
    if (learningsManager) {
      const learningsCtx = learningsManager.buildSubtaskContext(projectId, {
        subtaskText: st.text,
        campaignId: task.campaignId,
        milestoneId: task.milestoneId,
      });
      if (learningsCtx) {
        lines.push(learningsCtx);
        lines.push('');
      }
    }

    // Inject vault context (institutional knowledge)
    if (vaultQuery) {
      try {
        const taskFiles = (task.taskFiles || []).map(f => f.path || f);
        const role = agentRole || st.suggestedRole || 'developer';
        const prov = provider || agent?.provider || 'unknown';
        const scoredNotes = vaultQuery.findRelevant({
          projectId, subtaskText: st.text, taskFiles, agentRole: role, provider: prov,
        });
        if (scoredNotes.length > 0) {
          const maxCharsMap = vaultQuery._config?.maxChars || {};
          const conservativeBudget = maxCharsMap.ollama ?? 800;
          // Missing/unknown, local inference, or unconfigured BYOH providers
          // receive the conservative local budget rather than an explicit cloud budget (CORE-24).
          const hasExplicit = Object.prototype.hasOwnProperty.call(maxCharsMap, prov);
          // Use the full agent when available so model/endpoint/backend locality
          // reaches the budget decision (CORE-24/A17), not just the provider name.
          const localityProbe = agent ? (agent.provider ? agent : { ...agent, provider: prov }) : prov;
          const budget = (!isLocalInference(localityProbe) && hasExplicit) ? maxCharsMap[prov] : conservativeBudget;
          const vaultCtx = vaultQuery.formatForContext(scoredNotes, budget);
          if (vaultCtx) {
            lines.push(vaultCtx);
            lines.push('');
          }
          log.info('Vault context injected', {
            projectId, taskId, subtaskId, role, provider: prov,
            notesFound: scoredNotes.length,
            topNote: scoredNotes[0]?.slug,
            topScore: scoredNotes[0]?.score,
            charsInjected: vaultCtx?.length || 0,
          });
        }
      } catch (vaultErr) {
        log.warn('Vault query failed (non-blocking)', { projectId, taskId, error: vaultErr.message });
      }
    }

    // Phase 1B.2: Inject agent memory context ONLY when project opts in (contextConfig.memory.enabled === true)
    const projCtxCfg = this.stateManager?.getProjectContextConfig?.(projectId) || null;
    const memoryEnabled = projCtxCfg?.memory?.enabled === true;
    if (memoryEnabled && agentId && agentMemoryStore) {
      try {
        const subtaskText = st.text || '';
        const tags = subtaskText.toLowerCase().split(/\W+/).filter(w => w.length > 3).slice(0, 10);
        const memories = agentMemoryStore.query(agentId, { tags, limit: 10 });
        const budget = projCtxCfg?.memory?.budgetChars || 500;
        const memCtx = agentMemoryStore.formatForContext(memories, budget);
        if (memCtx) {
          lines.push(memCtx);
          lines.push('');
          if (contextMeta && typeof contextMeta === 'object') {
            contextMeta.memoryInjected = true;
          }
          log.info('Agent memory context injected', {
            projectId, taskId, subtaskId, agentId,
            memoriesFound: memories.length,
            charsInjected: memCtx.length,
          });
        }
      } catch (memErr) {
        log.warn('Agent memory query failed (non-blocking)', { projectId, taskId, agentId, error: memErr.message });
      }
    }

    lines.push(
      '=== AUTONOMOUS TASK ===',
      `Task: ${task.title}`,
      `Description: ${task.description}`,
    );
    if (task.doneCriteria) lines.push(`Done criteria: ${task.doneCriteria}`);
    if (task.context) lines.push(`Context: ${task.context}`);
    if (task.plan) lines.push(`Plan: ${task.plan}`);

    if (task.delegationContext) {
      lines.push('', '=== DISCUSSION CONTEXT ===');
      lines.push('The following discussion led to this task:');
      lines.push(task.delegationContext);
      lines.push('=== END DISCUSSION ===');
    }

    lines.push('', `YOUR SUBTASK: ${st.text}`);
    lines.push(`Subtask ID: ${st.id}`);

    // Retry awareness — surfaces failure history so agents don't repeat the same mistake
    if ((st.retryCount || 0) > 0) {
      lines.push('', '=== RETRY CONTEXT (read carefully before proceeding) ===');
      lines.push(`WARNING: This subtask has failed ${st.retryCount} previous attempt(s).`);
      if (st.failedProviders?.length) lines.push(`Failed providers: ${st.failedProviders.join(', ')}`);
      if (st.error) lines.push(`Last failure reason: ${String(st.error).substring(0, 300)}`);
      if (st.result && String(st.result).trim()) lines.push(`Last response (may be wrong/incomplete): ${String(st.result).substring(0, 400)}`);
      lines.push('REQUIRED: Before acting, explain WHY previous attempts failed and how your approach differs.');
      lines.push('Do NOT repeat an approach that already failed.');
      lines.push('=== END RETRY CONTEXT ===');
    }

    // Inject review finding context for fix subtasks
    if (st.meta?.reviewFinding) {
      const f = st.meta.reviewFinding;
      lines.push('', '=== REVIEW FINDING (fix required) ===');
      if (f.severity) lines.push(`Severity: ${f.severity}`);
      if (f.file) lines.push(`File: ${f.file}${f.line ? ':' + f.line : ''}`);
      lines.push(`Issue: ${f.issue}`);
      if (f.fix) lines.push(`Suggested fix: ${f.fix}`);
      lines.push('=== END FINDING ===');
    }

    // Include task files context for agents
    if (task.taskFiles && task.taskFiles.length > 0) {
      lines.push('', '=== TASK FILES ===');
      for (const tf of task.taskFiles) {
        let fileRef = tf.path;
        if (tf.action === 'edit' && tf.line) {
          fileRef += `@${tf.line}`;
        }
        lines.push(`- ${fileRef}`);
      }
      lines.push('=== END FILES ===');
    }

    if (completedSibs) {
      lines.push('', 'Completed subtasks (for context):');
      lines.push(completedSibs);
    }

    if (st.suggestedRole === 'reviewer') {
      lines.push('', '=== REVIEWER INSTRUCTIONS ===');
      lines.push('Audit the work described. Review what was done, verify correctness, and provide your verdict.');
      
      if (st.meta?.reviewAndReviseContext) {
        const ctx = st.meta.reviewAndReviseContext;
        if (ctx.primaryAgentOutput) {
          lines.push('');
          lines.push('=== PRIMARY AGENT OUTPUT (under review) ===');
          lines.push(ctx.primaryAgentOutput);
          lines.push('=== END PRIMARY OUTPUT ===');
        }
        // Actionable feedback first: this is the structured, filtered view
        // (REVIEW_FEEDBACK only, approvals dropped, suggestedChanges intact).
        // The raw history below is context; this is the part to act on, and it
        // must not be the thing that gets truncated away.
        if (Array.isArray(ctx.reviewFeedback) && ctx.reviewFeedback.length > 0) {
          lines.push('');
          lines.push('=== OUTSTANDING REVIEW FEEDBACK (act on this) ===');
          for (const f of ctx.reviewFeedback) {
            const summaryText = f.summary ?? f.feedback ?? '';
            lines.push(`- [${f.status}] @${f.reviewerId} (iteration ${f.iteration}): ${summaryText}`);
            for (const finding of (Array.isArray(f.findings) ? f.findings : [])) {
              const where = [finding.file, finding.line != null ? `line ${finding.line}` : null].filter(Boolean).join(':');
              const idTag = finding.ledgerId || finding.findingId || '';
              const prefix = [idTag, finding.severity].filter(Boolean).join('/');
              const detail = [finding.issue, finding.fix || finding.suggestion].filter(Boolean).join(' -> ');
              lines.push(`    · ${prefix ? `[${prefix}] ` : ''}${where ? where + ' — ' : ''}${detail || JSON.stringify(finding)}`);
            }
            for (const c of (f.suggestedChanges || [])) {
              const where = [c.file, c.line != null ? `line ${c.line}` : null].filter(Boolean).join(' ');
              lines.push(`    · ${where ? where + ' — ' : ''}${c.suggestion || JSON.stringify(c)}`);
            }
          }
          lines.push('=== END REVIEW FEEDBACK ===');
        }
        if (ctx.deliberationHistory && ctx.deliberationHistory.length > 0) {
          lines.push('');
          lines.push('=== DELIBERATION HISTORY ===');
          if (ctx.deliberationHistoryTruncated > 0) {
            // Say so explicitly. A silently clipped history reads as a complete
            // one, and a reviewer will reason as though nothing came before.
            lines.push(`(${ctx.deliberationHistoryTruncated} earlier message(s) omitted — most recent shown)`);
          }
          for (const msg of ctx.deliberationHistory) {
            lines.push(`[${msg.type}] from @${msg.agentId}: ${msg.payload.summary || JSON.stringify(msg.payload).substring(0, 300)}`);
          }
          lines.push('=== END DELIBERATION HISTORY ===');
        }
        if (ctx.reviewIteration) {
          lines.push('');
          lines.push(`=== REVIEW ITERATION ${ctx.reviewIteration} ===`);
          lines.push('This is iteration ' + ctx.reviewIteration + ' of the review-and-revise workflow.');
          if (ctx.reviewIteration > 1) {
            lines.push('Previous feedback has been provided. Review the revised output and provide updated feedback.');
          }
          lines.push('=== END ITERATION CONTEXT ===');
        }
      }
      
      lines.push('');
      lines.push('RESPOND WITH a JSON object (ReviewFeedback):');
      lines.push('{"status": "approved"|"rejected"|"commented", "findings": [...], "summary": "one-line summary"}');
      lines.push('');
      lines.push('Status values:');
      lines.push('  - "approved": Output meets all criteria, no changes needed');
      lines.push('  - "rejected": Output has issues requiring revision');
      lines.push('  - "commented": Minor feedback provided but output is acceptable');
      lines.push('');
      lines.push('Each finding: {"severity": "critical|serious|moderate", "file": "path/to/file", "line": 42, "issue": "what is wrong", "fix": "how to fix"}');
      lines.push('');
      lines.push('For "approved" status, use findings: []. Only use "rejected" for real, concrete issues requiring revision.');
      lines.push('');
      lines.push('Missing permission is not a defect. If the work is correct but changes a protected or control file that only the operator may promote, use "approved" with findings: [] and add:');
      lines.push('  "authorizationItems": [{"file": "path/to/protected-file", "authority": "operator approval", "reason": "why it needs the operator"}]');
      lines.push('The task then waits for the operator. Report every defect as a finding, never as an authorization item.');
      lines.push('=== END REVIEWER INSTRUCTIONS ===');
    } else {
      lines.push('', 'Instructions: Complete the subtask above. Be thorough but focused. Report what you did and any findings.');
    }
    lines.push('=== END TASK ===');

    return lines.join('\n');
  }
}

/**
 * Resolve a task by id without knowing its project.
 *
 * `GET /api/projects/:p/tasks/:t` has always existed, but every project-agnostic
 * route (notably `POST /api/tasks/:id/cancel`) still demanded a projectId in the
 * body and answered 400 without one, so a caller holding only a task id had to
 * enumerate projects by hand.
 *
 * @param {object} taskManager   - must expose getTask(projectId, taskId)
 * @param {object} stateManager  - must expose listProjects()
 * @param {string} taskId
 * @returns {{projectId: string, task: object}|null}
 */
export function findTaskAcrossProjects(taskManager, stateManager, taskId, { allowedProjects = null } = {}) {
  if (!taskManager || typeof taskManager.getTask !== 'function') return null;
  if (!stateManager || typeof stateManager.listProjects !== 'function') return null;
  if (!taskId) return null;
  const allowSet = Array.isArray(allowedProjects) ? new Set(allowedProjects) : null;
  for (const proj of stateManager.listProjects()) {
    const projectId = proj && (proj.id ?? proj.name);
    if (!projectId) continue;
    if (allowSet && !allowSet.has(projectId)) continue;
    let task = null;
    try { task = taskManager.getTask(projectId, taskId); } catch { continue; }
    if (task) return { projectId, task };
  }
  return null;
}
