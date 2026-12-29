import { classifyCbFailureReason } from './orchestrator/agent-interaction.js';
// Campaign system — autonomous goal-driven execution with milestones, progress tracking,
// and contingency plans. CAS-protected JSON + append-only JSONL events.
// Direct delegation model: architect decomposes, agents execute. No roundtable.

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, renameSync, copyFileSync, statSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { createLogger } from './logger.js';
import { AUTO_APPROVAL_PRINCIPAL, HIGH_BLAST_CLASSES, LOW_BLAST_CLASSES, evaluateAutoApprovalPolicy } from './auto-approval-policy.js';
import { detectConstraintConflict } from './constraint-conflict.js';
import { startSpan, endSpan, addSpanEvent } from './tracing.js';
import {
  createCampaignBranch,
  campaignBranchName,
  checkoutBranch as gitCheckout,
  withRepoIntegrationLock,
  isRepoIntegrationBusy,
  resolveGitWorkDir,
} from './orchestrator/git-branches.js';
import { isSafeBranchRef } from './orchestrator/git-remotes.js';
import { getDb, withProjectStateReader, rowToCampaign, rowToMilestone, persistCampaigns, getCampaignStateVersion } from './orchestrator/state-db.js';
import { assertSafeProjectId } from './safe-id.js';
import {
  canonicalExactCallPayload, computeExactCallHash, createFrozenConsent, createMemoryConsumeStore,
  exactCallConsumeKey, verifyAndConsumeExactCallConsent,
} from './exact-call-consent.js';
import { TaskManager } from './tasks.js';

const log = createLogger('campaigns');

function resolveCampaignGitDir(projectDir, repoConfig, op) {
  if (!projectDir) return null;
  try {
    return resolveGitWorkDir(projectDir, repoConfig, op);
  } catch (err) {
    log.error(`Refusing to ${op}: working directory rejected`, {
      code: err.code || 'WORKING_DIR_NOT_ALLOWED', error: err.message,
    });
    return null;
  }
}

/**
 * Serialize campaign branch creation under the per-repo integration lock.
 * Always runs outside SQLite CAS mutators so git ops never hold retries open.
 */
export async function createCampaignBranchLocked(
  projectDir,
  campaignId,
  repoConfig = null,
  { createBranchFn = createCampaignBranch } = {},
) {
  if (!projectDir || repoConfig?.mode === 'none') return null;
  const lockDir = resolveCampaignGitDir(projectDir, repoConfig, 'create a campaign branch');
  if (!lockDir) return null;
  return withRepoIntegrationLock(lockDir, () => createBranchFn(projectDir, campaignId, repoConfig));
}

/**
 * Serialize post-terminal checkout back to the configured base branch
 * (`repoConfig.branch || 'main'`) under the per-repo integration lock.
 */
export async function checkoutCampaignBaseBranchLocked(
  projectDir,
  repoConfig = null,
  { checkoutFn = gitCheckout } = {},
) {
  if (!projectDir) return { ok: false, skipped: true, reason: 'no_project_dir', targetBranch: null };
  if (repoConfig?.mode === 'none') return { ok: true, skipped: true, reason: 'repo_mode_none', targetBranch: null };
  const targetBranch = isSafeBranchRef(repoConfig?.branch) ? repoConfig.branch : 'main';
  const lockDir = resolveCampaignGitDir(projectDir, repoConfig, `checkout branch ${targetBranch}`);
  if (!lockDir) return { ok: false, skipped: true, reason: 'working_dir_rejected', targetBranch };
  return withRepoIntegrationLock(lockDir, async () => {
    if (checkoutFn === gitCheckout && !existsSync(lockDir)) {
      return { ok: false, skipped: true, reason: 'project_dir_missing', targetBranch };
    }
    const ok = await checkoutFn(lockDir, targetBranch);
    return { ok: ok !== false, skipped: false, targetBranch };
  });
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

// Active campaign spans — kept in memory for adding events and ending on completion/failure
// If the server restarts, these are lost, but the persisted spanContext allows child spans to link back
const activeCampaignSpans = new Map(); // campaignId -> span object
const activeMilestoneSpans = new Map(); // milestoneId -> span object

const MAX_CAS_RETRIES = 3;
const SCHEMA_VERSION = '1';

const MIN_PARALLEL_MILESTONES = 1;
const MAX_PARALLEL_MILESTONES = 5;
const DEFAULT_PARALLEL_MILESTONES = 2;

function normalizeMaxParallelMilestones(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n)) return null;
  return Math.min(MAX_PARALLEL_MILESTONES, Math.max(MIN_PARALLEL_MILESTONES, n));
}

// Anchor id of the independent Tier-1 review proof: required by every policy approval.
export const INDEPENDENT_REVIEW_ANCHOR = 'independent-review';

// When a gate's approval is decided. 'before_work' (the default, and every gate
// created before this existed): the gate waits for approval the moment it is
// activated and its work runs only after approval. 'after_work': the gate's own
// work runs first and the approval is requested once that work is complete.
export const MILESTONE_APPROVAL_POINTS = Object.freeze(['before_work', 'after_work']);
const isAfterWorkGate = (milestone) => milestone?.requireApproval === true && milestone.approvalPoint === 'after_work';

/**
 * Whether a milestone whose linked work is complete must wait for (or wait
 * again for) an after-work approval instead of completing. An approval covers
 * only the work that was complete when it was granted: a task finished later
 * needs a fresh decision.
 */
export function gateWaitsAfterWork(milestone, milestoneTasks = []) {
  if (!isAfterWorkGate(milestone)) return false;
  if (milestone.approvalState !== 'approved') return true;
  const decidedAt = Date.parse(milestone.approvalDecidedAt ?? '');
  return !Number.isFinite(decidedAt)
    || milestoneTasks.some(t => t && Date.parse(t.completedAt ?? '') > decidedAt);
}

/** A milestone held at its boundary gate blocks only its own transitions. */
export function isBoundaryHeld(milestone) {
  return milestone?.metadata?.boundaryGate?.held === true;
}

// Guard refusals that are an expected outcome of a post-release transition attempt,
// not a storage or version-conflict failure. Anything else must be logged and reported.
const EXPECTED_BOUNDARY_TRANSITION_REFUSAL_CODES = new Set([
  'MILESTONE_BOUNDARY_HELD',
  'INVALID_MILESTONE_TRANSITION',
  'OWNERSHIP_DENIED',
  'APPROVAL_REQUEST_DRIFT',
  'APPROVAL_FREEZE_INCOMPLETE',
  'LEGACY_UNBOUND_CONSENT',
  'EXACT_CALL_HASH_MISMATCH',
  'CONSENT_EXPIRED',
  'CONSENT_ALREADY_CONSUMED',
  'CONSENT_MISSING_OPERATOR',
  'CONSENT_RECORD_INVALID',
  'EXACT_CALL_DESCRIPTOR_INVALID',
  'CONSENT_EXPIRY_INVALID',
]);

/** Refusals that are an expected outcome of a post-release transition attempt, not a failure. */
function isExpectedBoundaryTransitionRefusal(err) {
  if (!err) return false;
  if (EXPECTED_BOUNDARY_TRANSITION_REFUSAL_CODES.has(err.code)) return true;
  return typeof err.message === 'string' && /^Invalid milestone transition/.test(err.message);
}

/** Stable, serializable summary of an unexpected post-release transition failure. */
function boundaryReleaseError(err) {
  return {
    code: err?.code ?? null,
    message: err?.message ?? String(err),
  };
}

/**
 * Resolve the authoritative owner project for a campaign.
 * Prefers explicit primaryProjectId, falling back to projectIds[0] for legacy
 * campaigns without primaryProjectId, and finally fallbackProjectId.
 */
export function resolvePrimaryProjectId(campaign, fallbackProjectId = null) {
  return campaign?.primaryProjectId || campaign?.projectIds?.[0] || fallbackProjectId;
}

/** Transitive upstream dependencies and their linked tasks for a gate, sorted canonically. */
function collectUpstreamGateRefs(campaign, milestone) {
  if (!campaign || !Array.isArray(campaign.milestones)) return null;
  const byId = new Map(campaign.milestones.map(m => [m.id, m]));
  const seen = new Set([milestone.id]);
  const depIds = [];
  const taskIds = new Set();
  const visit = (id) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    depIds.push(id);
    const ms = byId.get(id);
    if (!ms) return;
    for (const tid of ms.tasks || []) if (tid) taskIds.add(tid);
    for (const dep of ms.blockedBy || []) visit(dep);
  };
  for (const dep of milestone.blockedBy || []) visit(dep);
  return {
    upstreamMilestones: depIds.sort(),
    upstreamTasks: [...taskIds].sort(),
  };
}

/** A frozen field of a pending approval request is no longer what it was when the request was made. */
function approvalDriftError(milestone, field) {
  const err = new Error(`Approval request for ${milestone.id} drifted: ${field} changed since review (request ${milestone.approvalRequestId})`);
  err.code = 'APPROVAL_REQUEST_DRIFT';
  err.field = field;
  return err;
}

const CAMPAIGN_STATUSES = ['active', 'paused', 'awaiting_approval', 'completed', 'failed', 'needs_review', 'cycling', 'retired'];
const MILESTONE_STATUSES = ['pending', 'active', 'completed', 'failed', 'skipped', 'waiting_approval'];

const CAMPAIGN_TYPES = ['standard', 'evergreen', 'socratic', 'verbatim'];
const CAMPAIGN_OUTPUT_MODES = ['implementation', 'research'];

const CAMPAIGN_TRANSITIONS = {
  queued:            ['active', 'failed', 'retired'],
  active:            ['paused', 'completed', 'failed', 'needs_review', 'cycling', 'awaiting_approval', 'retired'],
  paused:            ['active', 'failed', 'needs_review', 'awaiting_approval', 'completed', 'retired'],
  awaiting_approval: ['active', 'paused', 'failed', 'completed', 'retired'],
  completed:         [],
  failed:            ['active'],  // manual retry
  needs_review:      ['active', 'completed', 'failed', 'retired'],
  cycling:           ['active', 'paused', 'failed', 'needs_review', 'retired'],
  // `retired` is terminal for automation: no agent, strategist, or scheduler path
  // leads out of it. The single exit is an explicit operator revive, which lands the
  // campaign in `paused` so nothing dispatches until the operator resumes it. Recorded
  // 2026-08-20: retirement must be reversible because an archived branch can be
  // restored, and a judgment call deserves a way back.
  retired:           ['paused'],
};

const CAMPAIGN_PRIORITIES = ['critical', 'high', 'elevated', 'normal'];
const PRIORITY_ORDER = { critical: 0, high: 1, elevated: 2, normal: 3 };

const MILESTONE_TRANSITIONS = {
  pending:         ['active', 'skipped', 'waiting_approval'],
  active:          ['completed', 'failed', 'skipped', 'pending', 'waiting_approval'],
  completed:       [],
  failed:          ['active', 'pending'],  // retry
  skipped:         ['pending'],             // un-skip
  waiting_approval: ['active', 'pending'],  // approved or cancelled
};

const APPROVAL_STATES = ['pending', 'approved', 'rejected', 'timeout'];

/** Principal of record for an approval resolved by the clock (never an operator, never the policy). */
const APPROVAL_TIMEOUT_PRINCIPAL = 'system:approval-timeout';

// Fields a retirement/revive caller may write through updateCampaignStatus's `extra`
// argument. A whitelist, not a merge: nothing here can reach status, id, or milestones.
export const RETIREMENT_WRITABLE_FIELDS = Object.freeze([
  'retiredReason', 'retiredAt', 'retiredBy', 'archivedBranchRef',
  'revivedAt', 'revivedReason', 'revivedBy', 'branch',
]);

/**
 * Validate approval state value
 * @param {string} state - Approval state to validate
 * @returns {boolean} True if valid
 */
export function isValidApprovalState(state) {
  return APPROVAL_STATES.includes(state);
}

/**
 * Socratic campaign lifecycle states
 * @typedef {Object} SOCRATIC_STATES
 * @property {string[]} states - Valid lifecycle states
 * @property {Object} transitions - Allowed state transitions
 */
const SOCRATIC_STATES = {
  states: ['created', 'researching', 'curating', 'reviewed', 'done'],
  transitions: {
    created:   ['researching'],
    researching: ['curating', 'created'],
    curating:  ['reviewed', 'researching'],
    reviewed:  ['done', 'curating'],
    done:      [],
  },
};

/**
 * Socratic question output schema (7 required fields)
 * @typedef {Object} SocraticQuestion
 * @property {string} question - The Socratic question itself
 * @property {string} assumptionChallenged - What assumption this question challenges
 * @property {string[]} evidenceFor - Supporting evidence for the premise
 * @property {string[]} evidenceAgainst - Contradictory evidence or counterarguments
 * @property {number} impactIfWrong - Impact score if the underlying assumption is wrong (1-10)
 * @property {number} priority - Question priority: 1 (critical), 2 (high), 3 (normal)
 * @property {string} domain - Domain/category of the question
 */

/**
 * Socratic campaign with curated questions
 * @typedef {Object} SocraticCampaign
 * @property {string} id - Campaign unique identifier
 * @property {string} title - Campaign title
 * @property {string} description - Campaign description
 * @property {string} domain - Domain being explored
 * @property {string[]} references - Optional campaign references to build upon
 * @property {string} status - Socratic lifecycle state (created/researching/curating/reviewed/done)
 * @property {SocraticQuestion[]} questions - Curated question set (5-15 questions)
 * @property {number} questionCount - Count of curated questions (mirrors questions.length)
 * @property {string} researchNotes - Research findings and insights
 * @property {string} createdAt - Creation timestamp
 * @property {string} updatedAt - Last update timestamp
 * @property {string} completedAt - Completion timestamp
 */

/**
 * Validate a single Socratic question object.
 * Returns { valid: true } or { valid: false, error: string, details: array }.
 *
 * Required fields per docs/schema/socratic-campaign-schema.md:
 * - question (string, non-empty)
 * - assumptionChallenged (string, non-empty)
 * - impactIfWrong (string, non-empty)
 * - priority (number, 1-10)
 * - domain (string, non-empty)
 *
 * Optional fields:
 * - evidenceFor (array of strings)
 * - evidenceAgainst (array of strings)
 *
 * @param {Object} question - Single question object to validate
 * @returns {Object} { valid: boolean, error?: string, details?: Array }
 */
export function validateSocraticQuestion(question) {
  const errors = [];

  if (!question || typeof question !== 'object' || Array.isArray(question)) {
    return {
      valid: false,
      error: 'Question must be an object',
      details: []
    };
  }

  const requiredFields = ['question', 'assumptionChallenged', 'impactIfWrong', 'priority', 'domain'];

  for (const field of requiredFields) {
    if (!(field in question)) {
      errors.push(`missing required field "${field}"`);
      continue;
    }

    if (field !== 'priority') {
      if (typeof question[field] !== 'string') {
        errors.push(`field "${field}" must be a string`);
      } else if (!question[field].trim()) {
        errors.push(`field "${field}" cannot be empty`);
      }
    }
  }

  if ('priority' in question) {
    if (typeof question.priority !== 'number') {
      errors.push('field "priority" must be a number');
    } else if (!Number.isInteger(question.priority)) {
      errors.push('field "priority" must be an integer');
    } else if (question.priority < 1 || question.priority > 10) {
      errors.push(`field "priority" must be between 1 and 10 (got ${question.priority})`);
    }
  }

  if ('evidenceFor' in question && question.evidenceFor !== null && question.evidenceFor !== undefined) {
    if (!Array.isArray(question.evidenceFor)) {
      errors.push('field "evidenceFor" must be an array');
    } else {
      question.evidenceFor.forEach((item, i) => {
        if (typeof item !== 'string') {
          errors.push(`evidenceFor[${i}] must be a string`);
        }
      });
    }
  }

  if ('evidenceAgainst' in question && question.evidenceAgainst !== null && question.evidenceAgainst !== undefined) {
    if (!Array.isArray(question.evidenceAgainst)) {
      errors.push('field "evidenceAgainst" must be an array');
    } else {
      question.evidenceAgainst.forEach((item, i) => {
        if (typeof item !== 'string') {
          errors.push(`evidenceAgainst[${i}] must be a string`);
        }
      });
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      error: `Question validation failed with ${errors.length} error(s)`,
      details: errors
    };
  }

  return { valid: true };
}

/**
 * Validate a single Socratic question object.
 * Returns { valid: boolean, errors: string[] }.
 *
 * Required fields (all 7):
 * - question (string, non-empty)
 * - assumptionChallenged (string, non-empty)
 * - evidenceFor (array of strings)
 * - evidenceAgainst (array of strings)
 * - impactIfWrong (string, non-empty)
 * - priority (number, 1-10)
 * - domain (string, non-empty)
 *
 * @param {Object} question - Single question object to validate
 * @returns {Object} { valid: boolean, errors: string[] }
 */
export function validateQuestion(question) {
  const errors = [];

  if (!question || typeof question !== 'object' || Array.isArray(question)) {
    return {
      valid: false,
      errors: ['Question must be an object']
    };
  }

  const requiredFields = [
    'question',
    'assumptionChallenged',
    'evidenceFor',
    'evidenceAgainst',
    'impactIfWrong',
    'priority',
    'domain'
  ];

  for (const field of requiredFields) {
    if (!(field in question)) {
      errors.push(`missing required field "${field}"`);
    }
  }

  if (!errors.length) {
    if (typeof question.question !== 'string' || !question.question.trim()) {
      errors.push('field "question" must be a non-empty string');
    }

    if (typeof question.assumptionChallenged !== 'string' || !question.assumptionChallenged.trim()) {
      errors.push('field "assumptionChallenged" must be a non-empty string');
    }

    if (typeof question.impactIfWrong !== 'string' || !question.impactIfWrong.trim()) {
      errors.push('field "impactIfWrong" must be a non-empty string');
    }

    if (typeof question.domain !== 'string' || !question.domain.trim()) {
      errors.push('field "domain" must be a non-empty string');
    }

    if ('priority' in question) {
      if (typeof question.priority !== 'number') {
        errors.push('field "priority" must be a number');
      } else if (!Number.isInteger(question.priority)) {
        errors.push('field "priority" must be an integer');
      } else if (question.priority < 1 || question.priority > 10) {
        errors.push(`field "priority" must be between 1 and 10 (got ${question.priority})`);
      }
    }

    if ('evidenceFor' in question) {
      if (!Array.isArray(question.evidenceFor)) {
        errors.push('field "evidenceFor" must be an array');
      } else {
        question.evidenceFor.forEach((item, i) => {
          if (typeof item !== 'string') {
            errors.push(`evidenceFor[${i}] must be a string`);
          }
        });
      }
    }

    if ('evidenceAgainst' in question) {
      if (!Array.isArray(question.evidenceAgainst)) {
        errors.push('field "evidenceAgainst" must be an array');
      } else {
        question.evidenceAgainst.forEach((item, i) => {
          if (typeof item !== 'string') {
            errors.push(`evidenceAgainst[${i}] must be a string`);
          }
        });
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

/**
 * Validate question count against 5-15 constraint (soft warning).
 * This is a soft constraint - returns warnings but doesn't fail validation.
 * Used during state transitions to alert operators about count issues.
 *
 * @param {number} count - Number of questions to validate
 * @returns {Object} { valid: boolean, warnings: string[] }
 */
// Inlined historical Socratic question-set schema validator (retained for persisted campaign compatibility).
export function validateQuestionSchema(questions) {
  if (!Array.isArray(questions)) {
    return { valid: false, error: 'Questions must be an array', details: [] };
  }
  if (questions.length < 5) {
    return { valid: false, error: `Question count too low: ${questions.length} question(s) provided, minimum is 5`, details: [] };
  }
  if (questions.length > 15) {
    return { valid: false, error: `Question count too high: ${questions.length} questions provided, maximum is 15`, details: [] };
  }
  const allErrors = [];
  questions.forEach((q, idx) => {
    const result = validateSocraticQuestion(q);
    if (!result.valid) {
      const fieldErrors = (Array.isArray(result.errors) && result.errors.length > 0)
        ? result.errors
        : (Array.isArray(result.details) && result.details.length > 0 ? result.details : null);
      if (fieldErrors) {
        fieldErrors.forEach(d => allErrors.push(`Question ${idx + 1}: ${d}`));
      } else if (result.error) {
        allErrors.push(`Question ${idx + 1}: ${result.error}`);
      }
    }
  });
  if (allErrors.length > 0) {
    return { valid: false, error: `Question validation failed with ${allErrors.length} error(s)`, details: allErrors };
  }
  return { valid: true };
}
const validateSocraticQuestions = validateQuestionSchema;
export function validateQuestionCount(count) {
  const warnings = [];

  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
    return {
      valid: false,
      warnings: ['Question count must be a non-negative integer']
    };
  }

  if (count < 5) {
    warnings.push(`Question count is ${count}, minimum 5 required`);
  }

  if (count > 15) {
    warnings.push(`Question count is ${count}, maximum 15 recommended`);
  }

  // Return valid: true even with warnings (soft constraint)
  return {
    valid: true,
    warnings
  };
}

/**
 * Validate project IDs for multi-project campaigns.
 * Returns { valid: true } or { valid: false, error: string, details: [] }.
 *
 * Checks:
 * - projectIds is a non-empty array
 * - All project IDs exist in the state manager
 *
 * @param {Object} stateManager - StateManager instance
 * @param {Array<string>} projectIds - Array of project identifiers to validate
 * @returns {Object} { valid: boolean, error?: string, details?: Array }
 */
export function validateProjectIds(stateManager, projectIds) {
  const errors = [];

  // Check if projectIds is an array
  if (!Array.isArray(projectIds)) {
    return {
      valid: false,
      error: 'projectIds must be an array',
      details: ['projectIds is not an array']
    };
  }

  // Check if array is empty
  if (projectIds.length === 0) {
    return {
      valid: false,
      error: 'projectIds cannot be empty',
      details: ['projectIds array has zero elements']
    };
  }

  // Check each projectId exists
  for (const projectId of projectIds) {
    if (typeof projectId !== 'string') {
      errors.push(`projectId must be a string, got ${typeof projectId}`);
      continue;
    }

    if (!projectId.trim()) {
      errors.push('projectId cannot be empty string');
      continue;
    }

    const project = stateManager.getProject(projectId);
    if (!project) {
      errors.push(`project not found: ${projectId}`);
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      error: `projectIds validation failed with ${errors.length} error(s)`,
      details: errors
    };
  }

  return { valid: true };
}

/**
 * Validate Socratic question schema and enforce 5-15 question constraint.
 * Returns { valid: true } or { valid: false, error: string, details: array }.
 *
 * Required fields per docs/schema/socratic-campaign-schema.md:
 * - question (string, non-empty)
 * - assumptionChallenged (string, non-empty)
 * - impactIfWrong (string, non-empty)
 * - priority (number, 1-10)
 * - domain (string, non-empty)
 *
 * Optional fields:
 * - evidenceFor (array of strings)
 * - evidenceAgainst (array of strings)
 *
 * @param {Array} questions - Array of question objects to validate
 * @returns {Object} { valid: boolean, error?: string, details?: Array }

/**
 * Wrapper for Socratic campaign state transitions.
 * Validates the campaign exists and is a Socratic campaign, then delegates to CampaignManager.updateSocraticState().
 * Exported for use from API layer.
 *
 * @param {CampaignManager} manager - CampaignManager instance
 * @param {string} projectId - Project identifier
 * @param {string} campaignId - Campaign identifier
 * @param {string} newState - Target Socratic lifecycle state
 * @param {string} reason - Reason for state transition
 * @param {string|null} userId - Optional user ID for ownership validation
 * @returns {Object} Updated campaign object
 * @throws {Error} If campaign not found, not a Socratic campaign, or invalid transition
 */
export function transitionSocraticCampaign(manager, projectId, campaignId, newState, reason, userId = null) {
  return manager.transitionSocraticCampaign(projectId, campaignId, newState, reason, userId);
}

/**
 * Parse /campaign commands from user input.
 * Returns { command, args } or null.
 */
export function parseCampaignCommand(text) {
  const trimmed = text.trim();

  if (trimmed === '/campaign' || trimmed === '/campaign list') {
    return { command: 'list', args: null };
  }

  // Support standalone /approve command (in addition to /campaign approve)
  if (trimmed === '/approve' || trimmed.startsWith('/approve ')) {
    const approveMatch = trimmed.match(/^\/approve\s+(\S+)(?:\s+--project\s+(\S+))?$/);
    if (!approveMatch) return null;
    return {
      command: 'approve',
      args: {
        milestoneId: approveMatch[1],
        projectId: approveMatch[2] || null,
      },
    };
  }

  const match = trimmed.match(/^\/campaign\s+([\w-]+)(?:\s+(.+))?$/s);
  if (!match) return null;

  const command = match[1].toLowerCase();
  const args = match[2]?.trim() || null;
  const valid = ['create', 'list', 'show', 'inject', 'pause', 'resume', 'milestone', 'status', 'decompose', 'replay', 'approve'];
  if (!valid.includes(command)) return null;

  if (command === 'approve') {
    const approveMatch = args?.match(/^(\S+)(?:\s+--project\s+(\S+))?$/);
    if (!approveMatch) return null;
    return {
      command: 'approve',
      args: {
        milestoneId: approveMatch[1],
        projectId: approveMatch[2] || null,
      },
    };
  }

  return { command, args };
}

/**
 * Validate a constraint's shape and type-specific value. Throws on the first
 * problem; returns nothing on success.
 *
 * Extracted verbatim out of CampaignManager.addConstraint so that callers which
 * must decide between 400 and 409 can validate WITHOUT persisting. The API
 * handler used to run detectConstraintConflict() first and only reach this
 * logic afterwards, so a body with no `type` at all -- which flattens to `{}`
 * and cannot possibly conflict with anything -- came back 409 Conflict instead
 * of 400 Bad Request. addConstraint() still calls this, so its behaviour is
 * unchanged.
 *
 * @param {object} constraint - { type, value, reason? }
 * @throws {Error} with a human-readable message
 */
export function validateConstraintInput(constraint) {
  if (!constraint || typeof constraint !== 'object' || Array.isArray(constraint)) {
    throw new Error('Constraint must be a plain object');
  }

  const VALID_TYPES = ['exclude_agents', 'require_provider', 'max_concurrent', 'priority_override', 'time_window', 'pause_campaign'];
  if (!constraint.type || typeof constraint.type !== 'string') {
    throw new Error("Constraint 'type' field is required and must be a string");
  }
  if (!VALID_TYPES.includes(constraint.type)) {
    throw new Error(`Invalid constraint type: '${constraint.type}'. Valid types: ${VALID_TYPES.join(', ')}`);
  }

  // Value is required for all constraint types
  if (constraint.value === undefined || constraint.value === null) {
    throw new Error("Constraint 'value' field is required");
  }

  // Type-specific value validation
  try {
    switch (constraint.type) {
      case 'exclude_agents':
        if (!Array.isArray(constraint.value) || constraint.value.length === 0) {
          throw new Error('exclude_agents value must be a non-empty array of agent IDs');
        }
        if (!constraint.value.every(id => typeof id === 'string' && id.length > 0)) {
          throw new Error('exclude_agents value must contain only non-empty string agent IDs');
        }
        break;
      case 'require_provider':
        if (typeof constraint.value !== 'string' || constraint.value.length === 0) {
          throw new Error('require_provider value must be a non-empty string');
        }
        break;
      case 'max_concurrent':
        if (typeof constraint.value !== 'number' || constraint.value < 0 || !Number.isInteger(constraint.value)) {
          throw new Error('max_concurrent value must be a non-negative integer');
        }
        break;
      case 'priority_override':
        if (!CAMPAIGN_PRIORITIES.includes(constraint.value)) {
          throw new Error(`priority_override value must be one of: ${CAMPAIGN_PRIORITIES.join(', ')}`);
        }
        break;
      case 'time_window': {
        const v = constraint.value;
        if (typeof v !== 'object' || Array.isArray(v)) {
          throw new Error('time_window value must be an object');
        }
        if (Object.keys(v).length === 0) {
          throw new Error('time_window value must be a non-empty object (e.g. { after, before } or { days, startHour, endHour })');
        }

        const hasAbsolute = 'after' in v || 'before' in v;
        const hasRecurring = 'days' in v || 'startHour' in v || 'endHour' in v;

        if (hasAbsolute && hasRecurring) {
          throw new Error('time_window cannot mix absolute (after/before) and recurring (days/startHour/endHour) formats');
        }

        if (hasAbsolute) {
          if ('after' in v && typeof v.after !== 'string') {
            throw new Error('time_window after must be a string');
          }
          if ('before' in v && typeof v.before !== 'string') {
            throw new Error('time_window before must be a string');
          }
        }

        if (hasRecurring) {
          if ('days' in v) {
            if (!Array.isArray(v.days)) {
              throw new Error('time_window days must be an array of day names');
            }
            const validDays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
            for (const d of v.days) {
              if (typeof d !== 'string' || !validDays.includes(d.toLowerCase())) {
                throw new Error(`time_window days contains invalid day name: '${d}'`);
              }
            }
          }
          if ('startHour' in v) {
            if (typeof v.startHour !== 'number' || !Number.isInteger(v.startHour) || v.startHour < 0 || v.startHour > 23) {
              throw new Error('time_window startHour must be an integer between 0 and 23');
            }
          }
          if ('endHour' in v) {
            if (typeof v.endHour !== 'number' || !Number.isInteger(v.endHour) || v.endHour < 0 || v.endHour > 23) {
              throw new Error('time_window endHour must be an integer between 0 and 23');
            }
          }
        }
        break;
      }
      case 'pause_campaign':
        if (typeof constraint.value !== 'boolean') {
          throw new Error('pause_campaign value must be a boolean (true to pause, false to resume)');
        }
        break;
    }
  } catch (validationError) {
    log.error('Constraint validation failed', { constraint, error: validationError.message });
    throw validationError;
  }
}

export class CampaignManager {
  constructor(stateManager, errorPatternConstraintStore = null, checkpointManager = null) {
    this.stateManager = stateManager;
    this.errorPatternConstraintStore = errorPatternConstraintStore;
    this.checkpointManager = checkpointManager;
    this._onEvent = null;
    this._afterSave = null;
    this._config = null;
    this._loadCache = new Map();
    this._pendingGitOps = new Set();
    this._createCampaignBranchFn = createCampaignBranch;
    this._gitCheckoutFn = gitCheckout;
    // Single-use consumption of exact-call consents (see ./exact-call-consent.js).
    this._exactCallConsumeStore = createMemoryConsumeStore();
  }

  _trackGitOp(promise) {
    this._pendingGitOps.add(promise);
    promise.finally(() => this._pendingGitOps.delete(promise));
    return promise;
  }

  async awaitPendingGitOps() {
    while (this._pendingGitOps.size > 0) {
      await Promise.allSettled([...this._pendingGitOps]);
    }
  }

  _scheduleCampaignBranchCreation(projectId, campaignId, projectDir, repoConfig) {
    const createBranchFn = this._createCampaignBranchFn || createCampaignBranch;
    const task = createCampaignBranchLocked(projectDir, campaignId, repoConfig, {
      createBranchFn: (pDir, cId, rCfg) => {
        const latest = this.getCampaign(projectId, cId);
        if (!latest || latest.branch || ['completed', 'failed', 'retired'].includes(latest.status)) {
          return latest?.branch || null;
        }
        return createBranchFn(pDir, cId, rCfg);
      },
    }).then((branchName) => {
      if (!branchName) {
        if (repoConfig?.mode !== 'none') {
          const latest = this.getCampaign(projectId, campaignId);
          if (latest && !latest.branch && !['completed', 'failed', 'retired'].includes(latest.status)) {
            log.error('Failed to create campaign branch under lock — execution will be blocked', { campaignId });
          }
        }
        return null;
      }
      const projectIds = this._allProjectIds(projectId, campaignId);
      const now = new Date().toISOString();
      for (const targetProjectId of projectIds) {
        this._saveWithRetry(targetProjectId, (d) => {
          const c = d.campaigns.find(item => item.id === campaignId);
          if (!c || c.branch || ['completed', 'failed', 'retired'].includes(c.status)) return d;
          c.branch = branchName;
          c.updatedAt = now;
          return d;
        });
      }
      log.info('Campaign branch created under lock', { campaignId, branch: branchName });
      return branchName;
    }).catch((err) => {
      log.warn('Deferred campaign branch creation failed', { campaignId, error: err.message });
      return null;
    });
    return this._trackGitOp(task);
  }

  _scheduleBaseBranchCheckout(projectId, campaignId, projectDir, repoConfig, fromBranch, status) {
    const checkoutFn = this._gitCheckoutFn || gitCheckout;
    const task = checkoutCampaignBaseBranchLocked(projectDir, repoConfig, { checkoutFn })
      .then((res) => {
        if (res.skipped) return res;
        if (res.ok) {
          log.info(`Switched back to ${res.targetBranch} after campaign ${status}`, {
            campaignId, fromBranch, toBranch: res.targetBranch, status,
          });
        } else {
          log.warn(`Failed to switch back to ${res.targetBranch}`, {
            campaignId, fromBranch, toBranch: res.targetBranch, status,
          });
        }
        return res;
      })
      .catch((err) => {
        log.warn('Failed to switch back to configured base branch', {
          campaignId, fromBranch, status, error: err.message,
        });
        return { ok: false, skipped: false, error: err.message };
      });
    return this._trackGitOp(task);
  }

  setExactCallConsumeStore(store) { this._exactCallConsumeStore = store; }

  setConfig(config) { this._config = config; }
  setOnEvent(fn) { this._onEvent = fn; }
  setAfterSave(fn) { this._afterSave = fn; }
  setCheckpointManager(checkpointManager) { this.checkpointManager = checkpointManager; }

  _eventsPath(projectId) {
    assertSafeProjectId(projectId);
    return join(this.stateManager.projectsDir, projectId, 'campaign-events.jsonl');
  }

  _campaignsMdPath(projectId) {
    const proj = this.stateManager.getProject(projectId);
    const projectDir = proj?.projectDir || join(this.stateManager.projectsDir, projectId);
    return join(projectDir, 'CAMPAIGNS.md');
  }

  // --- Persistence (CAS-protected, mirrors tasks.js) ---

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
   * Zero-clone read path for strictly read-only callers. Returns the cached
   * snapshot directly without structuredClone(). Callers MUST NOT mutate the
   * returned object, its campaigns array, or any nested campaign/milestone fields.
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
          return { schemaVersion: SCHEMA_VERSION, version: 0, campaigns: [] };
        }
        // Real version, not a hardcoded 0 — a constant version makes every CAS
        // vacuous (the exact defect adb5fb2e fixed for tasks). The empty-list
        // branch needs the real version too, or CAS can never work on a
        // project whose campaigns were all deleted.
        const version = getCampaignStateVersion(db, projectId);
        const mtimeKey = this._dbMtimeKey(projectDir);
        const cached = this._loadCache.get(projectId);
        if (cached && cached.version === version && cached.mtimeKey === mtimeKey) {
          return clone ? structuredClone(cached.snapshot) : cached.snapshot;
        }
        const campaignRows = db.prepare('SELECT * FROM campaigns WHERE project_id = ?').all(projectId);
        let campaigns = [];
        if (campaignRows.length > 0) {
          const milestoneRows = db.prepare('SELECT * FROM milestones WHERE project_id = ?').all(projectId);
          const milestonesByCampaign = new Map();
          for (const mrow of milestoneRows) {
            let list = milestonesByCampaign.get(mrow.campaign_id);
            if (!list) {
              list = [];
              milestonesByCampaign.set(mrow.campaign_id, list);
            }
            list.push(rowToMilestone(mrow));
          }
          campaigns = campaignRows.map(row => {
            const campaign = rowToCampaign(row);
            campaign.milestones = milestonesByCampaign.get(campaign.id) || [];
            return campaign;
          });
        }
        const snapshot = { schemaVersion: SCHEMA_VERSION, version, campaigns };
        if (!readOnly) {
          const byId = new Map();
          for (let i = 0; i < campaigns.length; i++) {
            byId.set(campaigns[i].id, campaigns[i]);
          }
          this._loadCache.set(projectId, { version, mtimeKey, snapshot, byId });
        }
        return clone ? structuredClone(snapshot) : snapshot;
      };
      return readOnly ? withProjectStateReader(projectDir, read, { touch }) : read(getDb(projectDir));
    } catch (err) {
      if (readOnly) throw err;
      this._loadCache.delete(projectId);
      // Fail LOUD (mirrors tasks.js): _loadFailed poisons the snapshot so a
      // save cycle can't wipe campaigns via destructive delete-then-insert.
      log.error('Campaign load failed — returning empty read-only snapshot', { projectId, error: err.message });
      return { schemaVersion: SCHEMA_VERSION, version: 0, campaigns: [], _loadFailed: true };
    }
  }

  /**
   * `onWriteFailed(err)` runs whenever a mutator ran but its write did not commit (before a retry,
   * and before the final throw), so side effects spent on the abandoned attempt — e.g. a consumed
   * consent — are handed back and re-decided on freshly loaded state.
   */
  _saveWithRetry(projectId, mutator, onWriteFailed = null) {
    this.stateManager.assertProjectCommittedWritable?.(projectId);
    for (let i = 0; i < MAX_CAS_RETRIES; i++) {
      const data = this.load(projectId);
      if (data._loadFailed) {
        throw new Error(`Refusing to persist ${projectId}: campaign state failed to load (saving would wipe existing data)`);
      }
      const modified = mutator(data);
      try {
        const projectDir = join(this.stateManager.projectsDir, projectId);
        const db = getDb(projectDir);
        // expectedVersion makes the CAS real: another process's write between
        // our load() and here throws CAMPAIGN_VERSION_CONFLICT, and the loop
        // re-loads fresh state before re-running the mutator.
        persistCampaigns(db, projectId, modified.campaigns, { expectedVersion: data.version });
        this._invalidateLoadCache(projectId);
        modified.version = data.version + 1;
        if (this._afterSave) this._afterSave(projectId);
        return modified;
      } catch (err) {
        if (err?.code === 'CAMPAIGN_VERSION_CONFLICT') {
          this._invalidateLoadCache(projectId);
        }
        if (onWriteFailed) onWriteFailed(err);
        const retryable = err?.code === 'SQLITE_BUSY' || err?.code === 'SQLITE_LOCKED'
          || err?.code === 'CAMPAIGN_VERSION_CONFLICT';
        if (!retryable || i === MAX_CAS_RETRIES - 1) throw err;
      }
    }
  }

  /**
   * Wholesale state replacement for snapshot restore. Bypasses CAS on
   * purpose: persistCampaigns without expectedVersion bumps the version
   * unconditionally, which invalidates every in-flight CAS writer — a
   * restore must win over concurrent edits, not lose to them.
   * @param {string} projectId
   * @param {Object} data - snapshot payload shaped like load(): { campaigns: [...] }
   */
  restoreState(projectId, data) {
    assertSafeProjectId(projectId);
    if (!data || !Array.isArray(data.campaigns)) {
      throw new Error(`Refusing campaign restore for ${projectId}: payload has no campaigns array`);
    }
    const projectDir = join(this.stateManager.projectsDir, projectId);
    const db = getDb(projectDir);
    persistCampaigns(db, projectId, data.campaigns);
    this._invalidateLoadCache(projectId);
    if (this._afterSave) this._afterSave(projectId);
    return { restored: data.campaigns.length };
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
  _saveWithRetryScoped(projectId, userId, entityFinder, mutator, onWriteFailed = null) {
    return this._saveWithRetry(projectId, (data) => {
      if (userId) {
        const entity = entityFinder(data);
        if (!entity) throw new Error('Entity not found after CAS reload');
        this._assertOwnership(entity, userId);
      }
      return mutator(data);
    }, onWriteFailed);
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
    appendFileSync(path, JSON.stringify(entry) + '\n');
  }

  // --- Campaign CRUD ---

  createCampaign(projectId, { title, description, doneCriteria, contingency, priority = 'normal', owner = 'system', sharedWith = [],
    type = 'standard', outputMode = 'implementation', domain = null, campaignReferences = null, projectIds = null,
    initialStatus = null, maxParallelMilestones = null }) {
    const campaignId = `campaign_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    // Default projectIds to [projectId] for backward compatibility
    if (!projectIds || !Array.isArray(projectIds) || projectIds.length === 0) {
      projectIds = [projectId];
    }

    // Always place the primary owner projectId first in projectIds
    // (even when projectIds already included it at a non-zero index).
    if (!projectIds.includes(projectId)) {
      projectIds = [projectId, ...projectIds];
    } else if (projectIds[0] !== projectId) {
      projectIds = [projectId, ...projectIds.filter(id => id !== projectId)];
    }

    // Validate that all projectIds exist before deduplicating
    const validation = validateProjectIds(this.stateManager, projectIds);
    if (validation.valid) {
      projectIds = [...new Set(projectIds)];
      for (const id of projectIds) this.stateManager.assertProjectWritable?.(id);
    }
    if (!validation.valid) {
      throw new Error(`Project validation failed: ${validation.error} - ${validation.details?.join('; ') || ''}`);
    }

    // Normalize LLM-generated priorities to valid values
    const PRIORITY_ALIASES = { revenue: 'high', medium: 'elevated', low: 'normal' };
    if (!CAMPAIGN_PRIORITIES.includes(priority)) {
      priority = PRIORITY_ALIASES[priority] || 'normal';
    }

    // Validate type and outputMode
    if (!CAMPAIGN_TYPES.includes(type)) type = 'standard';
    if (!CAMPAIGN_OUTPUT_MODES.includes(outputMode)) outputMode = 'implementation';

    // Socratic campaigns require a domain
    if (type === 'socratic' && !domain) {
      throw new Error('Socratic campaigns require a domain field');
    }

    // Check if we should queue this campaign (respect maxActiveCampaigns).
    // Filter to campaigns owned by projectId so multi-project replicas do not
    // consume a secondary project's active slot cap.
    const activeCampaigns = this.listCampaigns(projectId, 'active')
      .filter(c => resolvePrimaryProjectId(c, projectId) === projectId);
    const maxActive = this._config?.campaigns?.maxActiveCampaigns ?? Infinity;
    const shouldQueue = activeCampaigns.length >= maxActive;

    // For socratic campaigns, set initial status to 'created' lifecycle state
    let campaignStatus = shouldQueue ? 'queued' : 'active';
    if (type === 'socratic') {
      campaignStatus = 'created';
    }

    // OPERATOR-GATED CREATION (2026-08-20). A campaign could not previously be
    // born paused: status was computed here, and `campaign:created` is emitted
    // before this call returns, so the orchestrator's handler decomposes the
    // campaign synchronously. Create-then-pause therefore always loses the race
    // and lands in the "[ZOMBIE STATE DETECTED]" shape -- milestones being
    // written into a campaign the operator believes is held.
    //
    // 'paused' is honoured; 'active' follows the computed path below (still
    // subject to maxActive queueing and socratic 'created'). Anything else is
    // ignored rather than trusted, so a caller cannot conjure a
    // 'completed'/'failed' campaign at creation.
    //
    // Safe because both downstream gates already check status:
    //   - orchestrator.js `campaign:created` decomposes only when status is
    //     'active', so a paused campaign is not decomposed;
    //   - the branch-creation block below runs only for 'active'. `branch: null`
    //     is a supported state -- lifecycle.js creates the branch lazily at
    //     first dispatch ("Created missing campaign branch at execution time"),
    //     which is also how 'queued' campaigns get theirs.
    // Resume via POST /api/projects/:p/campaigns/:c/resume (paused -> active is
    // a permitted transition) then proceeds normally.
    if (initialStatus) {
      if (initialStatus === 'paused') {
        campaignStatus = 'paused';
        log.info('Campaign created in operator-gated paused state', { campaignId, projectId });
      } else if (initialStatus !== 'active') {
        log.warn('Ignoring unsupported initialStatus on campaign creation', {
          campaignId, projectId, initialStatus, honoured: 'paused',
        });
      }
    }

    const campaign = {
      id: campaignId,
      primaryProjectId: projectId,
      projectIds,
      title,
      description: description || title,
      doneCriteria: doneCriteria || null,
      owner: owner || 'system',
      sharedWith: sharedWith || [],
      contingency: contingency || null,
      priority,
      type,
      outputMode,
      domain: domain || null,
      references: campaignReferences || [],
      maxParallelMilestones: normalizeMaxParallelMilestones(maxParallelMilestones),
      cycleCount: 0,
      cycleHistory: [],
      status: campaignStatus,
      milestones: [],
      constraints: [],
      lastReviewAt: null,
      lastReviewSummary: null,
      nextAction: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      traceContext: null,  // OTel span context for parent-child linkage
      // Socratic question fields (initialized for socratic campaigns, null otherwise)
      questions: type === 'socratic' ? [] : null,
      questionCount: type === 'socratic' ? 0 : null,
      // Socratic-specific fields (null for non-socratic campaigns)
      socraticConfig: type === 'socratic' ? {
        domain: domain,
        campaignReferences: campaignReferences || [],
        questions: [],
        questionCount: 0,
      } : null,
      branch: null,
    };

    // Start OTel root span for campaign lifecycle
    const span = startSpan('campaign.lifecycle', {
      campaignId,
      title,
      goalSummary: doneCriteria || description,
      priority,
      status: campaign.status,
    });

    // Store spanContext for child spans (milestone, task, subtask) to reference
    campaign.traceContext = span.spanContext();

    // Keep span in memory for adding events and ending on completion/failure
    activeCampaignSpans.set(campaignId, span);

    // Create campaign branch (Phase 1: project lifecycle branching), outside CAS mutators.
    // When the per-repo integration lock is free, create synchronously so immediate callers
    // observe campaign.branch; when busy, defer onto withRepoIntegrationLock so checkouts never race.
    let deferBranchCreation = null;
    if (campaignStatus === 'active') {
      const projectDir = this.stateManager?.getProject(projectId)?.projectDir;
      const repoConfig = this.stateManager?.getProjectRepoConfig?.(projectId);
      if (projectDir) {
        if (repoConfig?.mode === 'none') {
          log.info('Campaign branch creation skipped (repoConfig.mode=none)', { campaignId });
        } else {
          const lockDir = resolveCampaignGitDir(projectDir, repoConfig, 'create a campaign branch');
          if (!lockDir) {
            log.error('Failed to create campaign branch — campaign execution will be blocked instead of using current branch', { campaignId });
          } else if (isRepoIntegrationBusy(lockDir)) {
            deferBranchCreation = { projectDir, repoConfig };
            log.info('Repo integration lock busy — deferring campaign branch creation under lock', { campaignId });
          } else {
            const createBranchFn = this._createCampaignBranchFn || createCampaignBranch;
            const branchName = createBranchFn(projectDir, campaignId, repoConfig);
            if (branchName) {
              campaign.branch = branchName;
              log.info('Campaign branch created', { campaignId, branch: branchName });
            } else {
              log.error('Failed to create campaign branch — campaign execution will be blocked instead of using current branch', { campaignId });
            }
          }
        }
      } else {
        log.warn('No project directory found — skipping branch creation', { projectId, campaignId });
      }
    }

    // Write campaign to ALL participating projects (multi-project support)
    for (const targetProjectId of projectIds) {
      this._saveWithRetry(targetProjectId, (d) => {
        d.campaigns.push(campaign);
        return d;
      });

      this._appendEvent(targetProjectId, {
        action: 'campaign_created',
        campaignId,
        agent: 'system',
        reason: `Campaign created: ${title}`,
      });

      this._renderCampaignMd(targetProjectId);
    }

    if (deferBranchCreation) {
      this._scheduleCampaignBranchCreation(
        projectId,
        campaignId,
        deferBranchCreation.projectDir,
        deferBranchCreation.repoConfig,
      );
    }

    // Emit event for primary project only (to avoid duplicate event handling)
    if (this._onEvent) this._onEvent('campaign:created', { projectId, campaignId: campaign.id, title });

    return campaign;
  }

  getCampaign(projectId, campaignId, { readOnly = false, touch = true } = {}) {
    const data = readOnly
      ? this.load(projectId, { readOnly: true, clone: false, touch })
      : this._loadReadOnly(projectId);
    const cached = this._loadCache.get(projectId);
    const campaign = (cached && cached.snapshot === data && cached.byId)
      ? cached.byId.get(campaignId)
      : data.campaigns.find(c => c.id === campaignId);
    return campaign ? structuredClone(campaign) : null;
  }

  /**
   * Opt-in zero-clone read-only lookup for hot read-only callers.
   * Returns a deeply-frozen campaign object from cache, or null if not found.
   */
  getCampaignReadOnly(projectId, campaignId) {
    const data = this._loadReadOnly(projectId);
    const cached = this._loadCache.get(projectId);
    const campaign = (cached && cached.snapshot === data && cached.byId)
      ? cached.byId.get(campaignId)
      : data.campaigns.find(c => c.id === campaignId);
    return campaign ? deepFreeze(campaign) : null;
  }

  patchCampaign(projectId, campaignId, fields) {
    const projectIds = this._allProjectIds(projectId, campaignId);
    const now = new Date().toISOString();
    for (const targetProjectId of projectIds) {
      this._saveWithRetry(targetProjectId, (d) => {
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) return d;
        Object.assign(campaign, fields, { updatedAt: now });
        return d;
      });
    }
  }

  setMilestonePriority(projectId, campaignId, milestoneId, priority) {
    if (!CAMPAIGN_PRIORITIES.includes(priority) && priority !== null) {
      throw new Error(`Invalid priority "${priority}". Must be one of: ${CAMPAIGN_PRIORITIES.join(', ')}, or null.`);
    }
    const projectIds = this._allProjectIds(projectId, campaignId);
    const now = new Date().toISOString();
    for (const targetProjectId of projectIds) {
      this._saveWithRetry(targetProjectId, (d) => {
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) return d;
        const milestone = campaign.milestones?.find(m => m.id === milestoneId);
        if (!milestone) return d;
        milestone.priority = priority;
        campaign.updatedAt = now;
        return d;
      });
    }
  }

  _allProjectIds(projectId, campaignId) {
    const data = this.load(projectId);
    const campaign = data.campaigns.find(c => c.id === campaignId);
    return campaign?.projectIds || [projectId];
  }

  _resolveCampaignOwner(projectId, campaign) {
    return resolvePrimaryProjectId(campaign, projectId);
  }

  _collectParticipatingProjects(ownerProjectId, campaign, fallbackProjectId = null) {
    const ids = [];
    for (const id of [ownerProjectId, ...(campaign?.projectIds || []), fallbackProjectId]) {
      if (typeof id === 'string' && id && !ids.includes(id)) {
        ids.push(id);
      }
    }
    return ids;
  }

  _reconcileSecondaryProjects(ownerProjectId, campaignId, committedCampaign, participatingProjectIds = null) {
    if (!committedCampaign) return [];
    const targetIds = this._collectParticipatingProjects(ownerProjectId, committedCampaign, null)
      .filter(id => id !== ownerProjectId);
    if (Array.isArray(participatingProjectIds)) {
      for (const id of participatingProjectIds) {
        if (typeof id === 'string' && id && id !== ownerProjectId && !targetIds.includes(id)) {
          targetIds.push(id);
        }
      }
    }
    if (targetIds.length === 0) return [];
    const snapshot = structuredClone(committedCampaign);
    const syncedProjectIds = [];
    for (const targetProjectId of targetIds) {
      if (this.stateManager?.getProject && !this.stateManager.getProject(targetProjectId)) {
        continue;
      }
      this._saveWithRetry(targetProjectId, (d) => {
        const idx = d.campaigns.findIndex(c => c.id === campaignId);
        if (idx >= 0) {
          d.campaigns[idx] = structuredClone(snapshot);
        } else {
          d.campaigns.push(structuredClone(snapshot));
        }
        return d;
      });
      syncedProjectIds.push(targetProjectId);
    }
    return syncedProjectIds;
  }

  listCampaigns(projectId, statusFilter = null, userId = null) {
    const data = this.load(projectId);
    let campaigns = data.campaigns;

    if (userId) {
      campaigns = campaigns.filter(c => 
        c.owner === userId || 
        c.owner === 'system' || 
        (c.sharedWith && c.sharedWith.includes(userId))
      );
    }

    if (statusFilter) {
      campaigns = campaigns.filter(c => c.status === statusFilter);
    }
    return campaigns;
  }

  deleteCampaign(projectId, campaignId) {
    const data = this.load(projectId);
    const campaign = data.campaigns.find(c => c.id === campaignId);
    if (!campaign) return false;
    if (campaign.status === 'active') {
      throw new Error('Cannot delete an active campaign. Pause or fail it first.');
    }

    // Get all projectIds for this campaign (multi-project support)
    const projectIds = campaign.projectIds || [projectId];

    // Delete from ALL participating projects
    for (const targetProjectId of projectIds) {
      this._saveWithRetry(targetProjectId, (d) => {
        d.campaigns = d.campaigns.filter(c => c.id !== campaignId);
        return d;
      });
      this._appendEvent(targetProjectId, {
        action: 'campaign_deleted',
        campaignId,
        agent: 'system',
        reason: `Campaign deleted: ${campaign.title}`,
      });
      this._renderCampaignMd(targetProjectId);
    }

    return true;
  }

  /**
   * Update campaign status (and cascade-cancel non-terminal child tasks when the
   * campaign reaches `failed` or `completed` and a taskManager is supplied).
   *
   * @param {string} projectId
   * @param {string} campaignId
   * @param {string} newStatus
   * @param {string} reason
   * @param {string|null} userId
   * @param {object|null} taskManager - optional; when present AND newStatus === 'failed',
   *        the campaign's queued + planning child tasks are cancelled too. Tasks in
   *        `executing` are left to finish naturally (their output is preserved).
   *        Signature kept backward-compatible — existing callers that don't pass
   *        taskManager retain pre-cascade behavior.
   */
  _canActivateMilestoneOnResume(milestone) {
    return !(
      milestone?.requireApproval === true &&
      milestone.approvalState !== 'approved' &&
      milestone.approvalState !== 'timeout'
    );
  }

  updateCampaignStatus(projectId, campaignId, newStatus, reason, userId = null, taskManager = null, extra = null) {
    let milestoneEvents = [];
    let previousStatus = null;
    let updatedCampaign = null;
    let alreadyWaiting = false;
    let heldForApprovalIds = new Set();
    let needsBranchCreation = false;
    let pendingSocraticWarnings = null;

    // Load campaign from caller project to verify existence and resolve authoritative owner.
    const callerData = this.load(projectId);
    const callerCampaign = callerData.campaigns.find(c => c.id === campaignId);
    if (!callerCampaign) throw new Error(`Campaign not found: ${campaignId}`);

    const ownerProjectId = this._resolveCampaignOwner(projectId, callerCampaign);
    let participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, callerCampaign, projectId);

    // Handle milestone state transitions inside CAS on the authoritative owner project only.
    // On every retry attempt, re-read status and validate transition inside CAS so a concurrent
    // writer moving the campaign to a terminal state cannot be overwritten.
    // On resume up to maxParallelMilestones - activeCount UNBLOCKED pending milestones
    // are activated — a gate that waits on an earlier one never starts early — and a
    // before-work approval gate among them goes straight to `waiting_approval` exactly
    // as the strategist's own activation does, so a pause/resume can never run gated work
    // unapproved. When any milestone is already `waiting_approval` or any candidate in
    // the batch is held for pre-work approval, the campaign remains `awaiting_approval`
    // and sibling milestones stay `pending` without emitting `active` events.
    const now = new Date().toISOString();
    this._saveWithRetryScoped(ownerProjectId, userId,
      (d) => d.campaigns.find(c => c.id === campaignId),
      (d) => {
        milestoneEvents = [];
        previousStatus = null;
        updatedCampaign = null;
        alreadyWaiting = false;
        heldForApprovalIds = new Set();
        needsBranchCreation = false;
        pendingSocraticWarnings = null;

        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);

        // Re-read status and validate transition INSIDE the CAS mutator on every retry
        // so a concurrent writer moving the campaign to a terminal state cannot be overwritten.
        const currentStatus = campaign.status;
        const transitionMap = campaign.type === 'socratic' ? SOCRATIC_STATES.transitions : CAMPAIGN_TRANSITIONS;
        const allowed = transitionMap[currentStatus];
        if (!allowed || !allowed.includes(newStatus)) {
          throw new Error(`Invalid campaign transition: ${currentStatus} → ${newStatus}`);
        }

        // Validate Socratic question schema inside CAS before allowing transition to reviewed/done
        let socraticCountWarnings = null;
        if (campaign.type === 'socratic' && (newStatus === 'reviewed' || newStatus === 'done')) {
          const questions = campaign.questions || [];
          const validation = validateSocraticQuestions(questions);
          if (!validation.valid) {
            throw new Error(`Cannot transition Socratic campaign to '${newStatus}': ${validation.error}${validation.details && validation.details.length > 0 ? '. Details: ' + validation.details.join('; ') : ''}`);
          }

          // Soft warning for question count outside 5-15 range (logged after commit)
          const countValidation = validateQuestionCount(campaign.questionCount || 0);
          if (countValidation.warnings && countValidation.warnings.length > 0) {
            socraticCountWarnings = { count: campaign.questionCount, warnings: countValidation.warnings };
          }
        }

        const waitingNow = campaign.milestones.some(m => m.status === 'waiting_approval');
        const appliedHeldIds = new Set();
        const appliedEvents = [];

        // Handle milestone state transitions
        if (newStatus === 'paused') {
          for (const milestone of campaign.milestones) {
            if (milestone.status === 'active') {
              milestone.status = 'pending';
              milestone.updatedAt = now;
              appliedEvents.push({
                action: 'milestone_status_changed',
                campaignId,
                milestoneId: milestone.id,
                previousStatus: 'active',
                newStatus: 'pending',
                reason: 'Campaign paused',
              });
            }
          }
        } else if (newStatus === 'active') {
          if (!waitingNow) {
            const maxParallel = this._resolveMaxParallelMilestones(campaign);
            const activeCount = campaign.milestones.filter(m => m.status === 'active').length;
            const slots = Math.max(0, maxParallel - activeCount);
            const unblocked = this._allUnblockedMilestones(campaign);
            let candidates;
            if (unblocked.length === 0 || slots === 0) {
              candidates = [];
            } else if (activeCount === 0 && unblocked[0].exclusiveBranch === true) {
              candidates = [unblocked[0]];
            } else {
              candidates = unblocked.filter(m => m.exclusiveBranch !== true).slice(0, slots);
            }
            // Identify unapproved before-work gates across the whole candidate batch
            // before activating any milestone: if any candidate holds the campaign in
            // `awaiting_approval`, sibling milestones must remain `pending`.
            // On `failed -> active`, unapproved gates stay `pending` rather than entering
            // `waiting_approval`, so non-gated siblings may still resume.
            const isUnapprovedBeforeWork = (m) => m.requireApproval === true && !isAfterWorkGate(m)
              && m.approvalState !== 'approved' && m.approvalState !== 'timeout';
            const gateCandidates = currentStatus === 'failed'
              ? []
              : candidates.filter(isUnapprovedBeforeWork);

            if (gateCandidates.length > 0) {
              for (const next of gateCandidates) {
                next.updatedAt = now;
                next.status = 'waiting_approval';
                next.approvalState = 'pending';
                next.approvalRequestedAt = now;
                this._freezeApprovalRequest(next, now, campaign);
                next.evidence = null;
                next.approverId = null;
                next.approvalReason = 'Campaign resumed: approval required before execution';
                appliedHeldIds.add(next.id);
                appliedEvents.push({
                  action: 'milestone_status_changed',
                  campaignId,
                  milestoneId: next.id,
                  previousStatus: 'pending',
                  newStatus: 'waiting_approval',
                  reason: 'Campaign resumed',
                });
              }
            } else {
              for (const next of candidates) {
                if (isUnapprovedBeforeWork(next) && currentStatus === 'failed') continue;
                next.updatedAt = now;
                next.status = 'active';
                appliedEvents.push({
                  action: 'milestone_status_changed',
                  campaignId,
                  milestoneId: next.id,
                  previousStatus: 'pending',
                  newStatus: 'active',
                  reason: 'Campaign resumed',
                });
              }
            }
          }
        } else if (newStatus === 'retired') {
          // Retirement is abandonment, not achievement: unfinished milestones are
          // `skipped`, never `completed`. Claiming completion here would corrupt
          // every progress reading taken afterwards.
          for (const milestone of campaign.milestones) {
            if (!['completed', 'failed', 'skipped'].includes(milestone.status)) {
              milestone.status = 'skipped';
              milestone.updatedAt = now;
            }
          }
        } else if (newStatus === 'completed') {
          // Terminalize remaining non-terminal milestones so none lingers
          // (e.g. waiting_approval/pending) under a completed campaign.
          for (const milestone of campaign.milestones) {
            if (!['completed', 'failed', 'skipped'].includes(milestone.status)) {
              milestone.status = 'completed';
              milestone.completedAt = now;
              milestone.updatedAt = now;
            }
          }
        } else if (newStatus === 'failed') {
          // Reset open waiting_approval milestones back to pending (keeping
          // requireApproval intact) so failed campaigns leave 0 open gates in
          // attention queues while failed -> active resume still requires approval.
          for (const milestone of campaign.milestones) {
            if (milestone.status === 'waiting_approval') {
              milestone.status = 'pending';
              milestone.approvalState = null;
              milestone.approvalRequestedAt = null;
              milestone.approverId = null;
              milestone.approvalFreeze = null;
              milestone.evidence = null;
              milestone.approvalReason = null;
              milestone.updatedAt = now;
              appliedEvents.push({
                action: 'milestone_status_changed',
                campaignId,
                milestoneId: milestone.id,
                previousStatus: 'waiting_approval',
                newStatus: 'pending',
                reason: 'Campaign failed',
              });
            }
          }
        }

        if (newStatus === 'retired') {
          campaign.retiredAt = now;
          campaign.retiredReason = reason || null;
        }
        // Retirement bookkeeping rides this CAS-protected write rather than a second
        // load/mutate/persist cycle. Whitelisted, so a caller can never reach id,
        // status, or milestones through this door.
        if (extra && typeof extra === 'object') {
          for (const key of RETIREMENT_WRITABLE_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(extra, key)) campaign[key] = extra[key];
          }
        }
        // A gate held on resume (or already waiting_approval) keeps the campaign awaiting that approval.
        campaign.status = (appliedHeldIds.size > 0 || (newStatus === 'active' && campaign.milestones.some(m => m.status === 'waiting_approval'))) ? 'awaiting_approval' : newStatus;
        campaign.updatedAt = now;
        if (newStatus === 'completed' || newStatus === 'failed') {
          campaign.completedAt = now;
        }
        previousStatus = currentStatus;
        alreadyWaiting = waitingNow;
        heldForApprovalIds = appliedHeldIds;
        milestoneEvents = appliedEvents;
        needsBranchCreation = (newStatus === 'active' && !campaign.branch);
        pendingSocraticWarnings = socraticCountWarnings;
        updatedCampaign = structuredClone(campaign);
        participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, campaign, projectId);
        return d;
      });

    // Reconcile participating secondary replicas from the committed owner state so status and
    // milestone arrays cannot drift or diverge.
    const syncedSecondary = this._reconcileSecondaryProjects(
      ownerProjectId,
      campaignId,
      updatedCampaign,
      participatingProjectIds,
    );
    const allProjects = [ownerProjectId, ...syncedSecondary];

    if (pendingSocraticWarnings) {
      log.warn(`Socratic campaign ${campaignId} transitioning to '${newStatus}' with question count ${pendingSocraticWarnings.count}: ${pendingSocraticWarnings.warnings.join('; ')}`);
    }
    if (newStatus === 'paused' && milestoneEvents.length > 0) {
      console.warn(`[ZOMBIE STATE DETECTED] Campaign ${campaignId} has ${milestoneEvents.length} active milestone(s) while being paused.`);
    }

    // Create campaign branch OUTSIDE CAS mutators (serialized under withRepoIntegrationLock)
    if (needsBranchCreation) {
      const pDir = this.stateManager?.getProject(ownerProjectId)?.projectDir;
      const pRepoCfg = this.stateManager?.getProjectRepoConfig?.(ownerProjectId);
      if (pDir && pRepoCfg?.mode !== 'none') {
        this._scheduleCampaignBranchCreation(ownerProjectId, campaignId, pDir, pRepoCfg);
      }
    }

    // Cascade-cancel non-terminal child tasks when an operator (or rollback) closes
    // a campaign as failed. Without this, queued tasks under the closed campaign
    // would keep being picked up by agents — wasted cycles on operator-orphaned work.
    // Scope: status === 'failed' only; queued+planning only (executing left to finish
    // so agent effort already underway can land its output). Caller opts in by
    // passing a taskManager.
    if ((newStatus === 'failed' || newStatus === 'completed' || newStatus === 'retired') && taskManager && typeof taskManager.listTasks === 'function') {
      // Include `reviewing` so closing a campaign does not strand child tasks
      // that are still waiting for review.
      const CANCELLABLE_CHILD_STATUSES = new Set(['queued', 'planning', 'reviewing']);
      let cascaded = 0;
      let inflightSkipped = 0;
      for (const targetProjectId of participatingProjectIds) {
        let projectTasks;
        try {
          projectTasks = taskManager.listTasks(targetProjectId);
        } catch (err) {
          log.warn('Cascade-cancel: listTasks failed', {
            campaignId, projectId: targetProjectId, error: err.message,
          });
          continue;
        }
        const children = projectTasks.filter(t => t.campaignId === campaignId);
        for (const child of children) {
          if (child.status === 'executing') {
            inflightSkipped += 1;
            continue;
          }
          if (!CANCELLABLE_CHILD_STATUSES.has(child.status)) continue;
          try {
            taskManager.updateTaskStatus(
              targetProjectId,
              child.id,
              'cancelled',
              'system',
              `Parent campaign ${newStatus}: ${reason || `Campaign ${newStatus}`}`,
            );
            cascaded += 1;
          } catch (err) {
            log.warn('Cascade-cancel: updateTaskStatus failed', {
              campaignId, projectId: targetProjectId, taskId: child.id, error: err.message,
            });
          }
        }
      }
      if (cascaded > 0 || inflightSkipped > 0) {
        log.info('Cascade-cancelled child tasks of closed campaign', {
          campaignId, cascaded, inflightSkipped, reason: reason || null,
        });
      }
    }

    // OTel: add span event for status transition and end span on completion/failure
    const span = activeCampaignSpans.get(campaignId);
    if (span) {
      addSpanEvent(span, 'campaign_status_change', {
        from: previousStatus,
        to: newStatus,
        reason: reason || `Status: ${newStatus}`,
      });

      if (newStatus === 'completed' || newStatus === 'failed') {
        endSpan(span, { success: newStatus === 'completed' });
        activeCampaignSpans.delete(campaignId);
      }
    }

    // On completion/failure, switch back to configured base branch under withRepoIntegrationLock
    if ((newStatus === 'completed' || newStatus === 'failed') && updatedCampaign?.branch) {
      const projectDir = this.stateManager?.getProject(ownerProjectId)?.projectDir;
      const repoConfig = this.stateManager?.getProjectRepoConfig?.(ownerProjectId);
      if (projectDir && repoConfig?.mode !== 'none') {
        this._scheduleBaseBranchCheckout(
          ownerProjectId,
          campaignId,
          projectDir,
          repoConfig,
          updatedCampaign.branch,
          newStatus,
        );
      }
    }

    // Append events to ALL participating projects
    for (const targetProjectId of allProjects) {
      this._appendEvent(targetProjectId, {
        action: 'campaign_status_changed',
        campaignId,
        agent: 'system',
        reason: reason || `Status: ${newStatus}`,
      });

      // Emit events for milestone status changes
      for (const event of milestoneEvents) {
        this._appendEvent(targetProjectId, {
          action: event.action,
          campaignId: event.campaignId,
          milestoneId: event.milestoneId,
          previousStatus: event.previousStatus,
          newStatus: event.newStatus,
          agent: 'system',
          reason: event.reason,
        });
      }
    }

    if (heldForApprovalIds.size > 0) {
      const campaign = this.getCampaign(ownerProjectId, campaignId);
      for (const msId of heldForApprovalIds) {
        const gate = campaign?.milestones.find(m => m.id === msId && m.status === 'waiting_approval');
        if (!gate) continue;
        this._appendEvent(ownerProjectId, {
          action: 'approval_requested', campaignId, milestoneId: gate.id, agent: userId || 'system',
          reason: gate.approvalReason,
        });
        if (this._onEvent) this._onEvent('campaign:approval_requested', { projectId: ownerProjectId, campaignId, milestoneId: gate.id, reason: gate.approvalReason });
      }
    }

    // Fire event callback for owner project only (to avoid duplicate event handling)
    if (this._onEvent) {
      const stillAwaiting = heldForApprovalIds.size > 0 || alreadyWaiting || (newStatus === 'active' && updatedCampaign?.status === 'awaiting_approval');
      this._onEvent('campaign:status_changed', { projectId: ownerProjectId, campaignId, status: stillAwaiting ? 'awaiting_approval' : newStatus });
      // Specific lifecycle events for webhook subscribers — fired alongside the
      // generic status_changed so consumers can pick the granularity they need.
      if (newStatus === 'paused') {
        this._onEvent('campaign:paused', { projectId: ownerProjectId, campaignId, previousStatus, reason: reason || null });
      } else if (newStatus === 'active' && previousStatus === 'paused' && !stillAwaiting) {
        this._onEvent('campaign:resumed', { projectId: ownerProjectId, campaignId, reason: reason || null });
      }
    }

    // Render CAMPAIGNS.md for all participating projects
    for (const targetProjectId of allProjects) {
      this._renderCampaignMd(targetProjectId);
    }

    return updatedCampaign;
  }

  /**
   * Update Socratic campaign lifecycle state with CAS-protected persistence.
   * Validates state transitions using SOCRATIC_STATES.transitions.
   *
   * @param {string} projectId - Project identifier
   * @param {string} campaignId - Campaign identifier
   * @param {string} newState - Target Socratic lifecycle state (created/researching/curating/reviewed/done)
   * @param {string} reason - Reason for state transition
   * @param {string|null} userId - Optional user ID for ownership validation
   * @returns {Object} Updated campaign object
   * @throws {Error} If campaign not found, not a Socratic campaign, or invalid transition
   */
  updateSocraticState(projectId, campaignId, newState, reason, userId = null) {
    let previousState = null;

    const data = this._saveWithRetryScoped(projectId, userId,
      (d) => d.campaigns.find(c => c.id === campaignId),
      (d) => {
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) {
          throw new Error(`Campaign not found: ${campaignId}`);
        }

        // Verify this is a Socratic campaign
        if (campaign.type !== 'socratic') {
          throw new Error(`Campaign ${campaignId} is not a Socratic campaign (type: ${campaign.type})`);
        }

        // Validate new state is a valid Socratic state
        if (!SOCRATIC_STATES.states.includes(newState)) {
          throw new Error(`Invalid Socratic state: ${newState}. Valid states: ${SOCRATIC_STATES.states.join(', ')}`);
        }

        previousState = campaign.status;

        // Validate state transition
        const allowed = SOCRATIC_STATES.transitions[campaign.status];
        if (!allowed || !allowed.includes(newState)) {
          throw new Error(`Invalid Socratic state transition: ${campaign.status} → ${newState}. Allowed transitions from ${campaign.status}: ${(allowed || []).join(', ') || 'none'}`);
        }

        // Validate Socratic question schema before allowing transition to reviewed/done
        if (newState === 'reviewed' || newState === 'done') {
          const questions = campaign.questions || [];
          const validation = validateSocraticQuestions(questions);
          if (!validation.valid) {
            throw new Error(`Cannot transition Socratic campaign to '${newState}': ${validation.error}${validation.details && validation.details.length > 0 ? '. Details: ' + validation.details.join('; ') : ''}`);
          }

          // Soft warning for question count outside 5-15 range
          const countValidation = validateQuestionCount(campaign.questionCount || 0);
          if (countValidation.warnings && countValidation.warnings.length > 0) {
            log.warn(`Socratic campaign ${campaignId} transitioning to '${newState}' with question count ${campaign.questionCount}: ${countValidation.warnings.join('; ')}`);
          }
        }

        // Update campaign state
        campaign.status = newState;
        campaign.updatedAt = new Date().toISOString();

        // Mark completion timestamp when reaching 'done' state
        if (newState === 'done') {
          campaign.completedAt = campaign.updatedAt;
        }

        return d;
      }
    );

    // OTel: add span event for Socratic state transition and end span on completion
    const span = activeCampaignSpans.get(campaignId);
    if (span) {
      addSpanEvent(span, 'socratic_state_change', {
        from: previousState,
        to: newState,
        reason: reason || `Socratic state: ${newState}`,
      });

      if (newState === 'done') {
        endSpan(span, { success: true });
        activeCampaignSpans.delete(campaignId);
      }
    }

    // Append event to JSONL log
    this._appendEvent(projectId, {
      action: 'socratic_state_changed',
      campaignId,
      agent: 'system',
      previousState,
      newState,
      reason: reason || `Socratic state: ${newState}`,
    });

    // Fire event callback
    if (this._onEvent) {
      this._onEvent('campaign:socratic_state_changed', {
        projectId,
        campaignId,
        previousState,
        newState
      });
    }

    this._renderCampaignMd(projectId);
    return data.campaigns.find(c => c.id === campaignId);
  }

  /**
   * Transition a Socratic campaign through its lifecycle states.
   * Validates the campaign is of type 'socratic', then delegates to updateSocraticState().
   * This is the preferred public API for Socratic state changes from the API layer.
   *
   * @param {string} projectId - Project identifier
   * @param {string} campaignId - Campaign identifier
   * @param {string} newState - Target Socratic lifecycle state
   * @param {string} reason - Reason for state transition
   * @param {string|null} userId - Optional user ID for ownership validation
   * @returns {Object} Updated campaign object
   * @throws {Error} If campaign not found, not a Socratic campaign, or invalid transition
   */
  transitionSocraticCampaign(projectId, campaignId, newState, reason, userId = null) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
    if (campaign.type !== 'socratic') {
      throw new Error(`Campaign ${campaignId} is not a Socratic campaign (type: ${campaign.type})`);
    }
    return this.updateSocraticState(projectId, campaignId, newState, reason, userId);
  }

  /**
   * Add a single question to a Socratic campaign.
   * Validates the question object before persisting.
   *
   * @param {string} projectId - Project identifier
   * @param {string} campaignId - Campaign identifier
   * @param {Object} questionData - Question object to add
   * @returns {{ campaign: Object, errors: string[] }} Updated campaign and any validation errors
   */
  addQuestion(projectId, campaignId, questionData) {
    const validation = validateQuestion(questionData);
    if (!validation.valid) {
      return { campaign: null, errors: validation.errors };
    }

    let updated;
    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
      if (campaign.type !== 'socratic') {
        throw new Error(`Campaign ${campaignId} is not a Socratic campaign (type: ${campaign.type})`);
      }
      if (!Array.isArray(campaign.questions)) campaign.questions = [];
      campaign.questions.push(questionData);
      campaign.questionCount = campaign.questions.length;
      campaign.updatedAt = new Date().toISOString();
      updated = campaign;
      return d;
    });

    this._appendEvent(projectId, {
      action: 'question_added',
      campaignId,
      agent: 'system',
      questionCount: updated.questionCount,
    });

    return { campaign: updated, errors: [] };
  }

  /**
   * Replace all questions on a Socratic campaign.
   * Validates each question object before persisting.
   * Returns validation errors for any invalid questions without persisting.
   *
   * @param {string} projectId - Project identifier
   * @param {string} campaignId - Campaign identifier
   * @param {Array} questions - Array of question objects
   * @returns {{ campaign: Object, errors: string[] }} Updated campaign and any validation errors
   */
  setQuestions(projectId, campaignId, questions) {
    if (!Array.isArray(questions)) {
      return { campaign: null, errors: ['questions must be an array'] };
    }

    const allErrors = [];
    questions.forEach((q, i) => {
      const result = validateQuestion(q);
      if (!result.valid) {
        result.errors.forEach(e => allErrors.push(`question[${i}]: ${e}`));
      }
    });

    if (allErrors.length > 0) {
      return { campaign: null, errors: allErrors };
    }

    let updated;
    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
      if (campaign.type !== 'socratic') {
        throw new Error(`Campaign ${campaignId} is not a Socratic campaign (type: ${campaign.type})`);
      }
      campaign.questions = questions.slice();
      campaign.questionCount = campaign.questions.length;
      campaign.updatedAt = new Date().toISOString();
      updated = campaign;
      return d;
    });

    this._appendEvent(projectId, {
      action: 'questions_set',
      campaignId,
      agent: 'system',
      questionCount: updated.questionCount,
    });

    return { campaign: updated, errors: [] };
  }

  /**
   * Update Socratic campaign questions with full validation and state transition.
   * This is the primary API for persisting socratic-agent output to campaigns.
   *
   * Validates questions using validateQuestionSchema (enforces 5-15 count, all required fields).
   * Persists questions to campaign.questions array via CAS-protected write.
   * Updates campaign lifecycle state from 'researching' to 'curating'.
   * Returns detailed validation errors if questions fail schema validation.
   *
   * @param {string} projectId - Project identifier
   * @param {string} campaignId - Campaign identifier
   * @param {Array} questions - Array of Socratic question objects (5-15 items)
   * @param {string} source - Source of questions (e.g., 'socratic-agent', 'manual', 'curation')
   * @returns {{ success: boolean, campaign?: Object, errors?: string[], validation?: Object }}
   *   success: true if questions persisted and state updated
   *   campaign: updated campaign object (only if success)
   *   errors: array of validation/persistence errors (only if success is false)
   *   validation: detailed validation result from validateQuestionSchema
   */
  updateSocraticQuestions(projectId, campaignId, questions, source = 'socratic-agent') {
    // Step 1: Validate question schema (5-15 count, all required fields)
    const schemaValidation = validateSocraticQuestions(questions);
    
    if (!schemaValidation.valid) {
      return {
        success: false,
        errors: [schemaValidation.error],
        details: schemaValidation.details || [],
        validation: schemaValidation,
      };
    }

    // Step 2: Validate each individual question for additional field-level checks
    const individualErrors = [];
    questions.forEach((q, i) => {
      const result = validateQuestion(q);
      if (!result.valid && result.errors) {
        result.errors.forEach(e => individualErrors.push(`question[${i}]: ${e}`));
      }
    });

    if (individualErrors.length > 0) {
      return {
        success: false,
        errors: individualErrors,
        validation: schemaValidation,
      };
    }

    // Step 3: Persist questions via CAS-protected write
    let updatedCampaign;
    try {
      this._saveWithRetry(projectId, (d) => {
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) {
          throw new Error(`Campaign not found: ${campaignId}`);
        }
        if (campaign.type !== 'socratic') {
          throw new Error(`Campaign ${campaignId} is not a Socratic campaign (type: ${campaign.type})`);
        }

        // Update questions and count
        campaign.questions = questions.slice();
        campaign.questionCount = campaign.questions.length;
        
        // Update socraticConfig if it exists
        if (campaign.socraticConfig) {
          campaign.socraticConfig.questions = campaign.questions.slice();
          campaign.socraticConfig.questionCount = campaign.questionCount;
        }

        campaign.updatedAt = new Date().toISOString();
        updatedCampaign = campaign;
        return d;
      });
    } catch (err) {
      // Handle CAS conflicts and other persistence errors
      if (err.code === 'CAS_CONFLICT') {
        return {
          success: false,
          errors: [`CAS conflict while persisting questions: ${err.message}`],
          validation: schemaValidation,
        };
      }
      return {
        success: false,
        errors: [err.message],
        validation: schemaValidation,
      };
    }

    // Step 4: Append event to JSONL log
    this._appendEvent(projectId, {
      action: 'socratic_questions_updated',
      campaignId,
      agent: source || 'system',
      questionCount: updatedCampaign.questionCount,
      source: source,
    });

    // Step 5: Update campaign lifecycle state from 'researching' to 'curating'
    // This is a soft transition - if already in curating or later state, don't change
    if (updatedCampaign.status === 'researching') {
      try {
        this.updateSocraticState(
          projectId,
          campaignId,
          'curating',
          `Questions updated by ${source || 'system'}: ${updatedCampaign.questionCount} questions persisted`,
          'system'
        );
      } catch (stateErr) {
        // Log state transition error but don't fail the overall operation
        log.warn('Failed to update Socratic campaign state after question persistence', {
          campaignId,
          from: 'researching',
          to: 'curating',
          error: stateErr.message,
        });
      }
    }

    // Step 6: Log success
    log.info('Socratic questions updated successfully', {
      projectId,
      campaignId,
      questionCount: updatedCampaign.questionCount,
      source: source || 'system',
    });

    return {
      success: true,
      campaign: updatedCampaign,
      validation: schemaValidation,
      questionCount: updatedCampaign.questionCount,
      source: source || 'system',
    };
  }

  /**
   * Promote the highest-priority queued campaign to active.
   * Called after a campaign completes or fails to fill the slot.
   * Returns the promoted campaign or null.
   */
  promoteNextCampaign(projectId) {
    if (this.stateManager.isProjectAdmittedForAutonomousWork?.(projectId) === false) return null;
    // Filter to campaigns owned by projectId so secondary replicas are never
    // activated from a non-owner project and do not consume its active cap.
    const queued = this.listCampaigns(projectId, 'queued')
      .filter(c => resolvePrimaryProjectId(c, projectId) === projectId);
    if (queued.length === 0) return null;

    const maxActive = this._config?.campaigns?.maxActiveCampaigns || 1;
    const active = this.listCampaigns(projectId, 'active')
      .filter(c => resolvePrimaryProjectId(c, projectId) === projectId);
    if (active.length >= maxActive) return null;

    // Sort by priority (critical > revenue > normal), then by creation date
    queued.sort((a, b) => {
      const pa = PRIORITY_ORDER[a.priority] ?? 2;
      const pb = PRIORITY_ORDER[b.priority] ?? 2;
      if (pa !== pb) return pa - pb;
      return new Date(a.createdAt) - new Date(b.createdAt);
    });

    const next = queued[0];
    this.updateCampaignStatus(projectId, next.id, 'active', 'Auto-promoted from queue');
    return next;
  }

  updateCampaignReview(projectId, campaignId, { lastReviewSummary, nextAction }) {
    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
      campaign.lastReviewAt = new Date().toISOString();
      if (lastReviewSummary !== undefined) campaign.lastReviewSummary = lastReviewSummary;
      if (nextAction !== undefined) campaign.nextAction = nextAction;
      campaign.updatedAt = campaign.lastReviewAt;
      return d;
    });

    this._appendEvent(projectId, {
      action: 'campaign_reviewed',
      campaignId,
      agent: 'strategist',
      reason: lastReviewSummary || 'Periodic review',
    });
  }

  /**
   * Set recovery status on a campaign (transient field for recoveryCheck).
   * Values: null (normal), 'recovered' (auto-resumed), 'needs_review' (requires intervention).
   * @param {string} projectId
   * @param {string} campaignId
   * @param {string|null} status - 'recovered', 'needs_review', or null to clear
   * @returns {object} the updated campaign
   */
  setRecoveryStatus(projectId, campaignId, status) {
    if (status !== null && !['recovered', 'needs_review'].includes(status)) {
      throw new Error(`Invalid recoveryStatus: '${status}'. Valid values: 'recovered', 'needs_review', null`);
    }

    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
      campaign.recoveryStatus = status;
      campaign.updatedAt = new Date().toISOString();
      return d;
    });

    this._appendEvent(projectId, {
      action: 'recovery_status_updated',
      campaignId,
      agent: 'system',
      recoveryStatus: status,
      reason: `Recovery status set to: ${status}`,
    });

    return this.getCampaign(projectId, campaignId);
  }

  /**
   * Clear recovery status on a campaign (set to null).
   * @param {string} projectId
   * @param {string} campaignId
   * @returns {object} the updated campaign
   */
  clearRecoveryStatus(projectId, campaignId) {
    return this.setRecoveryStatus(projectId, campaignId, null);
  }

  /**
   * Acknowledge a failed campaign: the operator has seen the failure. Like a
   * task dismissal it is bound to the status it acknowledges, so a campaign
   * that is revived, resumed or re-fails is a fresh failure. Nothing is
   * written for a campaign that is not `failed`.
   * @returns {{ campaign: object|null, acknowledged: boolean }}
   */
  acknowledgeFailure(projectId, campaignId, { userId = null, reason = 'Failure acknowledged by operator' } = {}) {
    let acknowledged = false;
    const now = new Date().toISOString();
    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
      if (campaign.status !== 'failed' || campaign.failureAcknowledged?.status === 'failed') return d;
      campaign.failureAcknowledged = { at: now, status: 'failed', by: userId || 'system', reason };
      acknowledged = true;
      return d;
    });
    if (acknowledged) {
      this._appendEvent(projectId, {
        action: 'campaign_failure_acknowledged',
        campaignId,
        agent: userId || 'system',
        reason,
      });
    }
    return { campaign: this.getCampaign(projectId, campaignId), acknowledged };
  }

  /**
   * Record one piece of gate evidence on a `waiting_approval` milestone: the
   * input the auto-approval policy evaluates. Evidence is append-only per
   * anchor id (a re-recorded anchor replaces the earlier proof of the same
   * id). Every proof is bound to the approval REQUEST it answers and to the
   * source SHA it was produced from: the auto-approver ignores proofs of any
   * other request, and holds unless that SHA is the campaign branch's tip.
   * @param {object} proof  { anchorId, outcome, finalSha, agentId, instanceId,
   *   reportSha256, freshContext }  — anchorId 'independent-review' is the
   *   Tier-1 checker proof; any other id is a deterministic check anchor.
   */
  recordMilestoneEvidence(projectId, campaignId, milestoneId, proof, userId = null) {
    if (!proof || typeof proof !== 'object') throw new Error('Evidence proof must be an object');
    const { anchorId, outcome, finalSha, agentId, instanceId, reportSha256 } = proof;
    if (typeof anchorId !== 'string' || !anchorId.trim() || anchorId.trim() !== anchorId) throw new Error('Evidence anchorId is required');
    if (!['passed', 'failed'].includes(outcome)) throw new Error(`Evidence outcome must be 'passed' or 'failed' (got ${JSON.stringify(outcome)})`);
    if (typeof finalSha !== 'string' || !/^[0-9a-f]{40}$/.test(finalSha)) throw new Error('Evidence finalSha must be a 40-hex Git SHA');
    for (const [name, value] of [['agentId', agentId], ['instanceId', instanceId]]) {
      if (typeof value !== 'string' || !value.trim() || value.trim() !== value) throw new Error(`Evidence ${name} is required`);
    }
    if (typeof reportSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(reportSha256)) throw new Error('Evidence reportSha256 must be a 64-hex digest');
    const recordedAt = new Date().toISOString();
    let entry = null;
    this._saveWithRetry(projectId, (d) => {
      const milestone = d.campaigns.find(c => c.id === campaignId)?.milestones.find(m => m.id === milestoneId);
      if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);
      if (milestone.status !== 'waiting_approval' || milestone.approvalState !== 'pending') {
        throw new Error(`Milestone ${milestoneId} is not waiting for approval (current status: ${milestone.status})`);
      }
      if (typeof milestone.approvalRequestId !== 'string' || !milestone.approvalRequestId) {
        throw new Error(`Milestone ${milestoneId} has no pending approval request to record evidence for`);
      }
      // Bound to the request it answers: a proof recorded for an earlier request of the
      // same gate never counts towards this one.
      entry = {
        anchorId, outcome, boundSha: finalSha, agentId, instanceId, reportSha256,
        freshContext: proof.freshContext === true, recordedAt, recordedBy: userId || 'system',
        requestId: milestone.approvalRequestId,
      };
      const proofs = (milestone.evidence?.proofs || []).filter(p => p.anchorId !== anchorId && p.requestId === milestone.approvalRequestId);
      milestone.evidence = { proofs: [...proofs, entry], revision: (milestone.evidence?.revision || 0) + 1, recordedAt };
      return d;
    });
    this._appendEvent(projectId, {
      action: 'milestone_evidence_recorded',
      campaignId, milestoneId, anchorId, outcome, boundSha: finalSha, agentId, instanceId,
      agent: userId || 'system',
    });
    if (this._onEvent) this._onEvent('campaign:milestone_evidence_recorded', { projectId, campaignId, milestoneId, anchorId });
    return entry;
  }

  // --- Constraint Management ---
  //
  // === Constraint Data Schema ===
  //
  // Constraints are stored as an array on each campaign object: `campaign.constraints: []`
  // Each constraint entry:
  //   {
  //     id:            string  — unique ID, format: `con_{timestamp}_{uuid8}`
  //     type:          string  — one of: 'exclude_agents', 'require_provider', 'max_concurrent', 'priority_override', 'time_window'
  //     value:         any     — type-dependent:
  //                              exclude_agents:    string[]  (non-empty array of agent IDs to exclude from routing)
  //                              require_provider:  string    (non-empty provider name, e.g. 'claude', 'gemini')
  //                              max_concurrent:    number    (non-negative integer, max parallel tasks)
  //                              priority_override: string    (one of CAMPAIGN_PRIORITIES)
  //                              time_window:       object    (non-empty object, e.g. { after, before } or { days, startHour, endHour })
  //     operatorId:    string  — who injected the constraint (userId or 'system')
  //     reason:        string|null — human-readable justification
  //     createdAt:     string  — ISO 8601 timestamp
  //     active:        boolean — true = enforced, false = soft-deleted
  //     deactivatedAt: string|null — ISO 8601 timestamp when deactivated (null if active)
  //     deactivatedBy: string|null — operator who deactivated (null if active)
  //   }
  //
  // Deactivation: soft-delete via `active: false` + `deactivatedAt` + `deactivatedBy`.
  // This preserves the full audit trail — operators can see what constraints were applied
  // and when/by whom they were removed. Hard deletion is not supported.
  //
  // Backward compatibility: campaigns created before the constraints array existed
  // will have `constraints: null`. Readers must default to `[]` via (campaign.constraints || []).
  //
  // Integration points:
  //   - campaigns.js:      addConstraint(), removeConstraint(), getActiveConstraints() — CRUD
  //   - orchestrator/api.js: POST /campaigns/:id/constraints endpoint for operator injection
  //   - orchestrator/dispatch.js: consult getActiveConstraints() during routing to honor
  //                               exclude_agents and require_provider rules
  //   - orchestrator/strategist.js: consult getActiveConstraints() during milestone decomposition
  //                                 to honor max_concurrent and priority_override rules
  //   - Event log: `constraint_added` and `constraint_removed` events via _appendEvent()
  //
  // CAS safety: all writes use _saveWithRetry() for conflict resolution.
  //

  /**
   * Validate and set constraints on a campaign (legacy single-object API).
   * Constraints override routing weights and can pause/resume campaigns.
   * @param {string} projectId
   * @param {string} campaignId
   * @param {object} constraints - e.g. { exclude_agents, require_provider, pause_campaign, max_concurrent }
   * @param {string} [userId] - operator who injected the constraint (for audit)
   * @returns {object} the updated campaign
   * @deprecated Use addConstraint() / removeConstraint() for the array-based model.
   */
  setConstraints(projectId, campaignId, constraints, userId = null) {
    // Validate constraint object
    if (constraints === null || constraints === undefined) {
      throw new Error('Constraints object is required');
    }
    if (typeof constraints !== 'object' || Array.isArray(constraints)) {
      throw new Error('Constraints must be a plain object');
    }

    const VALID_KEYS = ['exclude_agents', 'require_provider', 'pause_campaign', 'max_concurrent', 'reason'];
    const keys = Object.keys(constraints);
    for (const key of keys) {
      if (!VALID_KEYS.includes(key)) {
        throw new Error(`Invalid constraint key: '${key}'. Valid keys: ${VALID_KEYS.join(', ')}`);
      }
    }

    // Type-check individual fields
    if (constraints.exclude_agents !== undefined) {
      if (!Array.isArray(constraints.exclude_agents)) {
        throw new Error('exclude_agents must be an array of agent IDs');
      }
    }
    if (constraints.require_provider !== undefined) {
      if (typeof constraints.require_provider !== 'string') {
        throw new Error('require_provider must be a string');
      }
    }
    if (constraints.pause_campaign !== undefined) {
      if (typeof constraints.pause_campaign !== 'boolean') {
        throw new Error('pause_campaign must be a boolean');
      }
    }
    if (constraints.max_concurrent !== undefined) {
      if (typeof constraints.max_concurrent !== 'number' || constraints.max_concurrent < 0 || !Number.isInteger(constraints.max_concurrent)) {
        throw new Error('max_concurrent must be a non-negative integer');
      }
    }
    if (constraints.reason !== undefined && typeof constraints.reason !== 'string') {
      throw new Error('reason must be a string');
    }

    const data = this._saveWithRetryScoped(projectId, userId,
      (d) => d.campaigns.find(c => c.id === campaignId),
      (d) => {
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
        campaign.constraints = constraints;
        campaign.updatedAt = new Date().toISOString();
        return d;
      });

    this._appendEvent(projectId, {
      action: 'constraint_injected',
      campaignId,
      agent: userId || 'system',
      constraints,
      reason: constraints.reason || 'Constraint injected',
    });

    if (this._onEvent) {
      this._onEvent('campaign:constraints_updated', { projectId, campaignId, constraints });
    }

    this._renderCampaignMd(projectId);
    return data.campaigns.find(c => c.id === campaignId);
  }

  /**
   * Add a single constraint to a campaign (array-based model).
   * Each constraint gets a unique ID, timestamp, and operator metadata.
   * Uses _saveWithRetry() for CAS-protected write.
   * @param {string} projectId
   * @param {string} campaignId
   * @param {object} constraint - { type, value, reason? }
   * @param {string} operatorId - who injected the constraint
   * @returns {object} the created constraint entry
   */
  async addConstraint(projectId, campaignId, constraint, operatorId, agentMap) {
    validateConstraintInput(constraint);

    // Check for routing conflicts if agentMap is provided
    if (agentMap) {
      const activeConstraints = this.getActiveConstraints(projectId, campaignId);
      const conflict = detectConstraintConflict(agentMap, activeConstraints, constraint);
      if (conflict) {
        const err = new Error(`Constraint would cause routing deadlock: ${conflict.diagnostic}`);
        err.conflict = conflict;
        throw err;
      }
    }

    const constraintId = `con_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    const entry = {
      id: constraintId,
      type: constraint.type,
      value: constraint.value,
      operatorId: operatorId || 'system',
      reason: constraint.reason || null,
      createdAt: now,
      active: true,
      deactivatedAt: null,
      deactivatedBy: null,
    };

    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
      if (!Array.isArray(campaign.constraints)) {
        campaign.constraints = [];
      }
      campaign.constraints.push(entry);
      campaign.updatedAt = now;
      return d;
    });

    this._appendEvent(projectId, {
      action: 'constraint_added',
      campaignId,
      constraintId,
      constraintType: entry.type,
      agent: operatorId || 'system',
      reason: entry.reason || `Constraint added: ${entry.type}`,
    });

    if (this._onEvent) {
      this._onEvent('campaign:constraint_added', { projectId, campaignId, constraintId, constraint: entry });
    }

    // Auto-pause campaign when pause_campaign: true constraint is applied
    if (entry.type === 'pause_campaign' && entry.value === true) {
      this.updateCampaignStatus(projectId, campaignId, 'paused', `Paused via constraint by ${operatorId || 'system'}`);
    }

    this._renderCampaignMd(projectId);
    return entry;
  }

  /**
   * Soft-deactivate a constraint on a campaign.
   * Sets `active: false`, records `deactivatedAt` and `deactivatedBy`.
   * Uses _saveWithRetry() for CAS-protected write.
   * @param {string} projectId
   * @param {string} campaignId
   * @param {string} constraintId - ID of the constraint to deactivate
   * @param {string} operatorId - who removed the constraint
   * @returns {object} the deactivated constraint entry
   */
  removeConstraint(projectId, campaignId, constraintId, operatorId) {
    if (!constraintId || typeof constraintId !== 'string') {
      throw new Error('constraintId is required and must be a string');
    }

    const now = new Date().toISOString();
    let deactivated = null;

    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
      if (!Array.isArray(campaign.constraints)) {
        throw new Error(`Constraint not found: ${constraintId}`);
      }
      const constraint = campaign.constraints.find(c => c.id === constraintId);
      if (!constraint) {
        throw new Error(`Constraint not found: ${constraintId}`);
      }
      if (constraint.active === false) {
        throw new Error(`Constraint already deactivated: ${constraintId}`);
      }
      constraint.active = false;
      constraint.deactivatedAt = now;
      constraint.deactivatedBy = operatorId || 'system';
      campaign.updatedAt = now;
      deactivated = { ...constraint };
      return d;
    });

    this._appendEvent(projectId, {
      action: 'constraint_removed',
      campaignId,
      constraintId,
      constraintType: deactivated.type,
      agent: operatorId || 'system',
      reason: `Constraint deactivated: ${deactivated.type}`,
    });

    if (this._onEvent) {
      this._onEvent('campaign:constraint_removed', { projectId, campaignId, constraintId, constraint: deactivated });
    }

    // Auto-resume campaign when the last active pause_campaign constraint is removed
    if (deactivated.type === 'pause_campaign' && deactivated.value === true) {
      const campaign = this.getCampaign(projectId, campaignId);
      const remainingPause = this.getActiveConstraints(projectId, campaignId)
        .some(c => c.type === 'pause_campaign' && c.value === true);
      if (!remainingPause && campaign && campaign.status === 'paused') {
        this.updateCampaignStatus(projectId, campaignId, 'active', `Auto-resumed: pause_campaign constraint removed by ${operatorId || 'system'}`);
      }
    }

    this._renderCampaignMd(projectId);
    return deactivated;
  }

  /**
   * Get active constraints for a campaign.
   * Returns only constraints with `active: true`. Handles backward compat:
   * - null/undefined → empty array
   * - legacy single-object format → wrapped in array (treated as active)
   * @param {string} projectId
   * @param {string} campaignId
   * @returns {object[]} array of active constraint entries (never null)
   */
  getActiveConstraints(projectId, campaignId) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) return [];
    
    // Get campaign constraints
    const raw = campaign.constraints;
    let campaignConstraints = [];
    if (raw) {
      // Legacy single-object format: wrap in array for backward compat
      campaignConstraints = Array.isArray(raw) 
        ? raw.filter(c => c.active !== false)
        : [raw];
    }
    
    // Merge with error pattern constraints from store
    let errorPatternConstraints = [];
    if (this.errorPatternConstraintStore) {
      try {
        const constraints = this.errorPatternConstraintStore.getActiveConstraints();
        errorPatternConstraints = constraints.map(c => ({
          type: 'error_pattern_penalty',
          value: {
            agentId: c.agentId,
            errorCategory: c.errorCategory,
            penaltyFactor: c.penaltyFactor,
            patternId: c.patternId,
            expiresAt: c.expiresAt,
          },
        }));
      } catch (err) {
        log.warn('Failed to load error pattern constraints from store', { error: err.message });
      }
    }
    
    return [...campaignConstraints, ...errorPatternConstraints];
  }

  updateCampaignCloseout(projectId, campaignId, closeoutSummary) {
    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
      campaign.closeoutSummary = closeoutSummary;
      campaign.updatedAt = new Date().toISOString();
      return d;
    });

    this._appendEvent(projectId, {
      action: 'campaign_closeout',
      campaignId,
      agent: 'strategist',
      reason: 'Strategic review completed',
    });

    this._renderCampaignMd(projectId);
  }

  /**
   * Cycle an evergreen campaign: archive current cycle, clear milestones, enter 'cycling' status.
   * Cycling status = parked, waiting for operator approval before next cycle.
   * @param {string} projectId
   * @param {string} campaignId
   * @param {string} summaryText - compact summary of the completed cycle
   */
  cycleCampaign(projectId, campaignId, summaryText) {
    const CYCLE_HISTORY_CAP = 10;

    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);

      const cycleEntry = {
        cycle: (campaign.cycleCount || 0) + 1,
        completedAt: new Date().toISOString(),
        milestoneCount: campaign.milestones.length,
        summary: summaryText || 'No summary',
      };

      if (!campaign.cycleHistory) campaign.cycleHistory = [];
      campaign.cycleHistory.push(cycleEntry);
      // Rolling cap — oldest entries drop off, full history lives in event JSONL
      if (campaign.cycleHistory.length > CYCLE_HISTORY_CAP) {
        campaign.cycleHistory = campaign.cycleHistory.slice(-CYCLE_HISTORY_CAP);
      }

      campaign.cycleCount = (campaign.cycleCount || 0) + 1;
      campaign.milestones = [];
      campaign.status = 'cycling';
      campaign.cycleApproved = false;
      campaign.updatedAt = new Date().toISOString();

      // Check maxCycles cap
      if (campaign.maxCycles && campaign.cycleCount >= campaign.maxCycles) {
        campaign.status = 'completed';
        campaign.completedAt = new Date().toISOString();
      }

      return d;
    });

    const campaign = this.getCampaign(projectId, campaignId);

    this._appendEvent(projectId, {
      action: campaign?.status === 'completed' ? 'campaign_max_cycles_reached' : 'campaign_cycling',
      campaignId,
      cycleCount: campaign?.cycleCount,
      agent: 'strategist',
      reason: campaign?.status === 'completed'
        ? `Max cycles (${campaign.maxCycles}) reached — campaign completed`
        : `Cycle ${campaign?.cycleCount} completed — awaiting operator approval`,
    });

    if (this._onEvent) {
      this._onEvent(campaign?.status === 'completed' ? 'campaign:completed' : 'campaign:cycling', {
        projectId, campaignId,
        cycleCount: campaign?.cycleCount,
        status: campaign?.status,
      });
    }

    this._renderCampaignMd(projectId);
    log.info('Campaign cycled', { projectId, campaignId, cycleCount: campaign?.cycleCount, status: campaign?.status });
  }

  /**
   * Approve an evergreen campaign for its next cycle.
   * Sets cycleApproved flag — next strategistTick will transition cycling→active + decompose.
   */
  approveCycle(projectId, campaignId) {
    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
      if (campaign.status !== 'cycling') throw new Error(`Campaign is not in cycling status (current: ${campaign.status})`);
      campaign.cycleApproved = true;
      campaign.updatedAt = new Date().toISOString();
      return d;
    });

    this._appendEvent(projectId, {
      action: 'campaign_cycle_approved',
      campaignId,
      agent: 'operator',
      reason: 'Operator approved next cycle',
    });

    log.info('Campaign cycle approved', { projectId, campaignId });
  }

  /**
   * Generate a structured closeout summary for a completed/failed campaign.
   * @param {TaskManager} taskManager - task manager instance for task data
   * @param {LearningsManager} learningsManager - learnings manager instance (optional)
   * @returns {object|null} closeout summary object or null if campaign not found
   */
  generateCloseoutSummary(projectId, campaignId, taskManager, learningsManager = null) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) return null;

    const createdAt = new Date(campaign.createdAt);
    const completedAt = new Date(campaign.completedAt || Date.now());
    const totalMs = completedAt.getTime() - createdAt.getTime();

    // Milestone outcomes with per-milestone duration
    const milestoneOutcomes = campaign.milestones.map(m => {
      const msStart = new Date(m.createdAt);
      const msEnd = m.completedAt ? new Date(m.completedAt) : completedAt;
      const msDurationMs = msEnd.getTime() - msStart.getTime();
      return {
        id: m.id,
        title: m.title,
        status: m.status,
        duration: { startedAt: m.createdAt, completedAt: m.completedAt || completedAt.toISOString(), durationMs: msDurationMs },
      };
    });

    // Collect all task IDs from campaign milestones
    const allTaskIds = new Set(campaign.milestones.flatMap(m => m.tasks));
    const tasks = [];
    for (const taskId of allTaskIds) {
      const task = taskManager?.getTask(projectId, taskId);
      if (task) tasks.push(task);
    }

    // Agent stats from subtasks (flat + per-category breakdown)
    const agentStats = {};
    for (const task of tasks) {
      if (!task.subtasks || task.subtasks.length === 0) continue;
      for (const st of task.subtasks) {
        if (!st.assignee) continue;
        const agentId = st.assignee;
        if (!agentStats[agentId]) {
          agentStats[agentId] = { dispatches: 0, subtasksCompleted: 0, subtasksFailed: 0, failureReasons: [], totalDurationMs: 0, durationCount: 0, byCategory: {} };
        }
        const classifySubtaskFailure = (sub) => {
          if (sub.meta?.failureReason) return sub.meta.failureReason;
          if (sub.meta?.failureType) return sub.meta.failureType;
          if (sub.failureType === 'infrastructure') {
            const c = sub.error ? classifyCbFailureReason(sub.error) : 'unknown';
            return c !== 'unknown' ? c : 'provider_error';
          }
          if (sub.error) {
            const c = classifyCbFailureReason(sub.error);
            if (c !== 'unknown') return c;
          }
          return sub.failureType || 'capability';
        };
        const failureReason = st.status === 'failed' ? classifySubtaskFailure(st) : null;
        agentStats[agentId].dispatches++;
        if (st.status === 'done') {
          agentStats[agentId].subtasksCompleted++;
        } else if (st.status === 'failed') {
          agentStats[agentId].subtasksFailed++;
          agentStats[agentId].failureReasons.push(failureReason);
        }

        let duration = 0;
        if (st.startedAt && st.completedAt) {
          const start = new Date(st.startedAt);
          const end = new Date(st.completedAt);
          duration = end.getTime() - start.getTime();
          if (duration > 0) {
            agentStats[agentId].totalDurationMs += duration;
            agentStats[agentId].durationCount++;
          } else {
            duration = 0;
          }
        }

        // Per-category breakdown using suggestedRole
        const category = st.suggestedRole || 'unknown';
        if (!agentStats[agentId].byCategory[category]) {
          agentStats[agentId].byCategory[category] = { dispatches: 0, subtasksCompleted: 0, subtasksFailed: 0, failureReasons: [], totalDurationMs: 0, durationCount: 0 };
        }
        const catStats = agentStats[agentId].byCategory[category];
        catStats.dispatches++;
        if (st.status === 'done') catStats.subtasksCompleted++;
        else if (st.status === 'failed') {
          catStats.subtasksFailed++;
          catStats.failureReasons.push(failureReason);
        }
        if (duration > 0) {
          catStats.totalDurationMs += duration;
          catStats.durationCount++;
        }
      }
    }
    // Calculate success rates and average times (flat + per-category)
    for (const agentId of Object.keys(agentStats)) {
      const stats = agentStats[agentId];
      const total = stats.dispatches;
      stats.successRate = total > 0 ? stats.subtasksCompleted / total : 0;
      stats.avgTimeMs = stats.durationCount > 0 ? stats.totalDurationMs / stats.durationCount : 0;
      for (const cat of Object.keys(stats.byCategory)) {
        const catStats = stats.byCategory[cat];
        const catTotal = catStats.dispatches;
        catStats.successRate = catTotal > 0 ? catStats.subtasksCompleted / catTotal : 0;
        catStats.avgTimeMs = catStats.durationCount > 0 ? catStats.totalDurationMs / catStats.durationCount : 0;
      }
    }

    // Learnings from campaign duration window
    const learnings = [];
    if (learningsManager) {
      const campaignLearnings = learningsManager.query(projectId, { campaignId });
      for (const lrn of campaignLearnings) {
        learnings.push(lrn);
      }
    }

    // Outcome breakdown
    const completedMilestones = campaign.milestones.filter(m => m.status === 'completed').length;
    const failedMilestones = campaign.milestones.filter(m => m.status === 'failed').length;
    const skippedMilestones = campaign.milestones.filter(m => m.status === 'skipped').length;
    let doneSubtasks = 0, failedSubtasks = 0;
    for (const task of tasks) {
      if (task.subtasks) {
        for (const st of task.subtasks) {
          if (st.status === 'done') doneSubtasks++;
          else if (st.status === 'failed') failedSubtasks++;
        }
      }
    }

    return {
      milestoneOutcomes,
      agentStats,
      learnings,
      duration: {
        startedAt: campaign.createdAt,
        completedAt: campaign.completedAt || completedAt.toISOString(),
        totalMs,
        hours: totalMs / (1000 * 60 * 60),
      },
      outcomeBreakdown: {
        completed: completedMilestones,
        failed: failedMilestones,
        skipped: skippedMilestones,
        partial: campaign.milestones.length - (completedMilestones + failedMilestones + skippedMilestones),
        subtasksDone: doneSubtasks,
        subtasksFailed: failedSubtasks,
      },
    };
  }

  // --- Milestone Management ---

  addMilestone(projectId, campaignId, {
    title, description, doneCriteria, contingency, blockedBy, order, requireApproval, priority,
    blastClass = null, autoApproveOnEvidence = false, exactCallDescriptor = null,
    protectedTarget = false, requiredAnchors = null, tasks = [],
    approvalPoint = 'before_work', tasksDeclared = false, exclusiveBranch = false,
  }, userId = null) {
    const milestoneId = `ms_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    // after_work is meaningful only for a gate: a plain milestone never waits for approval.
    if (!MILESTONE_APPROVAL_POINTS.includes(approvalPoint) || (approvalPoint === 'after_work' && requireApproval !== true)) {
      throw new Error(`approvalPoint must be 'before_work', or 'after_work' on a gate with requireApproval (got ${JSON.stringify(approvalPoint)})`);
    }
    // tasksDeclared: the milestone ships with its tasks (a project template); the strategist
    // never decomposes it.
    if (typeof tasksDeclared !== 'boolean') {
      throw new Error(`tasksDeclared must be a boolean, got ${typeof tasksDeclared}`);
    }

    // Validate requireApproval is a boolean (null is treated as false)
    if (requireApproval !== undefined && requireApproval !== null && typeof requireApproval !== 'boolean') {
      throw new Error(`requireApproval must be a boolean, got ${typeof requireApproval}`);
    }
    // Approval-policy inputs are explicit: an unknown blast class or a truthy flag is rejected here
    // rather than silently classified at approval time.
    if (typeof autoApproveOnEvidence !== 'boolean') {
      throw new Error(`autoApproveOnEvidence must be a boolean, got ${typeof autoApproveOnEvidence}`);
    }
    if (blastClass !== undefined && blastClass !== null &&
        (typeof blastClass !== 'string' || ![...HIGH_BLAST_CLASSES, ...LOW_BLAST_CLASSES].includes(blastClass))) {
      throw new Error(`blastClass must be one of ${[...HIGH_BLAST_CLASSES, ...LOW_BLAST_CLASSES].join(', ')}, got ${JSON.stringify(blastClass)}`);
    }
    // A protected target (a publish, merge, deploy or self-promotion gate)
    // always needs an operator, whatever the evidence says.
    if (typeof protectedTarget !== 'boolean') {
      throw new Error(`protectedTarget must be a boolean, got ${typeof protectedTarget}`);
    }
    // Evidence contract: the deterministic check anchors a policy approval
    // requires. The independent-review anchor is always required and is not
    // listed here. Null means the gate declares no anchors (and so can never
    // be auto-approved until one is recorded AND declared).
    if (requiredAnchors !== undefined && requiredAnchors !== null) {
      if (!Array.isArray(requiredAnchors) || requiredAnchors.length === 0 ||
          requiredAnchors.some(a => typeof a !== 'string' || !a.trim() || a.trim() !== a || a === INDEPENDENT_REVIEW_ANCHOR) ||
          new Set(requiredAnchors).size !== requiredAnchors.length) {
        throw new Error(`requiredAnchors must be a non-empty list of unique anchor ids other than '${INDEPENDENT_REVIEW_ANCHOR}'`);
      }
    }

    // Exact-call gate: the reviewed execution descriptor is canonicalized once (environment values
    // reduced to digests — no raw secret is ever persisted) and bound to this milestone.
    let exactCall = null;
    if (exactCallDescriptor) {
      const canonical = canonicalExactCallPayload({ ...exactCallDescriptor, subjectId: exactCallDescriptor.subjectId ?? milestoneId });
      if (canonical.projectId !== projectId) {
        throw new Error(`Exact-call descriptor project '${canonical.projectId}' does not match milestone project '${projectId}'`);
      }
      exactCall = { descriptor: canonical, exactCallHash: computeExactCallHash(canonical) };
    }

    const milestone = {
      id: milestoneId,
      title,
      description: description || title,
      doneCriteria: doneCriteria || null,
      contingency: contingency || null,
      status: 'pending',
      blockedBy: blockedBy || [],
      order: order ?? 0,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      traceContext: null,  // OTel span context for parent-child linkage
      requireApproval: requireApproval || false,
      approvalState: null,
      approverId: null,
      approvalRequestedAt: null,
      approvalReason: null,
      priority: priority || null,
      // Approval policy: low-blast gates MAY be auto-approved on green evidence when opted in.
      blastClass: blastClass ?? null,
      autoApproveOnEvidence,
      protectedTarget,
      approvalPoint,
      tasksDeclared,
      ...(exclusiveBranch === true ? { exclusiveBranch: true } : {}),
      requiredAnchors: requiredAnchors ? [...requiredAnchors] : null,
      tasks: Array.isArray(tasks) ? [...new Set(tasks.filter(t => typeof t === 'string' && t))] : [],
      approvalPolicy: null,          // audit record of a policy approval
      approvalPolicyDecision: null,  // outcome of the last policy evaluation that did NOT approve
      exactCall,                     // bound execution descriptor + hash (null for a legacy, unbound gate)
      approvalRequestId: null,       // identity of the current approval request
      approvalFreeze: null,          // fields frozen when the gate entered waiting_approval
      approvalConsent: null,         // exact-call consent consumed by an operator approval
      approvalDecidedAt: null,       // when the current after-work approval was granted
      evidence: null,                // proofs recorded for the current approval request
    };

    const callerData = this.load(projectId);
    const callerCampaign = callerData.campaigns.find(c => c.id === campaignId);
    if (!callerCampaign) throw new Error(`Campaign not found: ${campaignId}`);
    const ownerProjectId = this._resolveCampaignOwner(projectId, callerCampaign);
    let participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, callerCampaign, projectId);
    let committedCampaign = null;

    this._saveWithRetryScoped(ownerProjectId, userId,
      (d) => d.campaigns.find(c => c.id === campaignId),
      (d) => {
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
        campaign.milestones.push(milestone);
        campaign.updatedAt = now;
        committedCampaign = structuredClone(campaign);
        participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, campaign, projectId);
        return d;
      });

    const syncedSecondary = this._reconcileSecondaryProjects(
      ownerProjectId,
      campaignId,
      committedCampaign,
      participatingProjectIds,
    );
    const allProjects = [ownerProjectId, ...syncedSecondary];

    for (const targetProjectId of allProjects) {
      this._appendEvent(targetProjectId, {
        action: 'milestone_added',
        campaignId,
        milestoneId,
        agent: 'system',
        reason: `Milestone added: ${title}`,
      });
      this._renderCampaignMd(targetProjectId);
    }
    return milestone;
  }

  /**
   * Resolve an expired approval request in ONE write. `approvalTimeout` (from the approval-timeout watcher)
   * binds the resolution to the exact request: the reloaded milestone must still be `waiting_approval` /
   * `pending` for the same `approvalRequestedAt`, and still be expired. An explicitly LOW-blast gate is
   * resumed (approvalState `timeout`); a high-blast or unclassified gate is escalated and stays held —
   * it is never resumed by the clock alone. The returned milestone carries `approvalTimeoutResult`
   * ('resumed' | 'escalated' | 'skipped') so the caller announces only what was persisted.
   */
  updateMilestoneStatus(projectId, campaignId, milestoneId, newStatus, reason, userId = null, { approvalTimeout = null, taskManager = null } = {}) {
    let previousStatus = null;
    let milestoneTitle = null;
    let campaignTraceContext = null;
    let shouldCreateSpan = false;
    let autoPaused = false;
    // Outcome flags are reset per attempt: a CAS retry re-decides on freshly loaded state.
    let timeoutResult = null;
    let timeoutBlastClass = null;
    let resumedCampaign = false;
    // The status actually committed by the last (winning) attempt.
    let committedStatus = newStatus;

    const callerData = this.load(projectId);
    const callerCampaign = callerData.campaigns.find(c => c.id === campaignId);
    if (!callerCampaign) throw new Error(`Campaign not found: ${campaignId}`);
    const ownerProjectId = this._resolveCampaignOwner(projectId, callerCampaign);
    let participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, callerCampaign, projectId);
    let committedCampaign = null;

    const data = this._saveWithRetryScoped(ownerProjectId, userId,
      (d) => d.campaigns.find(c => c.id === campaignId),
      (d) => {
      timeoutResult = null;
      timeoutBlastClass = null;
      resumedCampaign = false;
      autoPaused = false;
      shouldCreateSpan = false;
      committedCampaign = null;
      // Derived from the ORIGINAL input on every attempt: an earlier attempt's auto-pause interception
      // must never turn this parameter into a bare `waiting_approval` write on retry.
      let next = newStatus;
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);

      const milestone = campaign.milestones.find(m => m.id === milestoneId);
      if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);

      previousStatus = milestone.status;
      milestoneTitle = milestone.title;
      campaignTraceContext = campaign.traceContext;

      if (approvalTimeout) {
        // Request-specific recheck on the reloaded state: nothing is written unless this is still the
        // same expired, unanswered request the watcher scanned.
        const requestedAt = Date.parse(milestone.approvalRequestedAt);
        if (milestone.status !== 'waiting_approval' || milestone.approvalState !== 'pending' ||
            milestone.approvalRequestedAt !== approvalTimeout.requestedAt || !Number.isFinite(requestedAt)) {
          timeoutResult = 'skipped';
          return d;
        }
        if ((approvalTimeout.now ?? Date.now()) - requestedAt <= approvalTimeout.timeoutMs) {
          timeoutResult = 'skipped';
          return d;
        }
        // This request was already resolved by the clock (e.g. escalated): it is decided once, and only the
        // campaign this gate actually holds may be released — a campaign an operator paused stays paused.
        if (milestone.approvalTimeout?.requestedAt === milestone.approvalRequestedAt || campaign.status !== 'awaiting_approval') {
          timeoutResult = 'skipped';
          return d;
        }
      const record = { requestedAt: milestone.approvalRequestedAt, timeoutMs: approvalTimeout.timeoutMs, resolvedAt: new Date().toISOString() };
      if (LOW_BLAST_CLASSES.includes(milestone.blastClass) && milestone.autoApproveOnEvidence !== true) {
        // Explicitly low-blast and NOT an evidence gate: the expiry itself is the recorded
        // decision, so the approval auto-pause interception below must not re-lock this same
        // request. A gate that opted into evidence approval promised "approved on green
        // evidence, otherwise held for the operator": the clock never releases it.
        milestone.approvalTimeout = { ...record, resolution: 'auto_resume', blastClass: milestone.blastClass };
        milestone.approvalState = 'timeout';
        milestone.approverId = APPROVAL_TIMEOUT_PRINCIPAL;
        milestone.approvalReason = reason;
      } else {
          milestone.approvalTimeout = { ...record, resolution: 'escalated', blastClass: milestone.blastClass ?? null, autoApproveOnEvidence: milestone.autoApproveOnEvidence === true };
          timeoutBlastClass = milestone.blastClass ?? null;
          timeoutResult = 'escalated';
          campaign.updatedAt = new Date().toISOString();
          committedCampaign = structuredClone(campaign);
          participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, campaign, projectId);
          return d;
        }
      }

      if (isBoundaryHeld(milestone)) {
        const err = new Error(`Milestone ${milestoneId} is held at its boundary gate; release the boundary before transitioning (${milestone.status} → ${next})`);
        err.code = 'MILESTONE_BOUNDARY_HELD';
        throw err;
      }

      // D06 / A13 fail-closed approval integrity: a milestone requiring human
      // approval cannot be marked completed while unapproved (or stale after new work).
      if (next === 'completed' && milestone.requireApproval === true) {
        const approvedByState = milestone.approvalState === 'approved' || milestone.approvalState === 'timeout';
        let needsApproval = !approvedByState;
        if (!needsApproval && isAfterWorkGate(milestone)) {
          const tm = taskManager || this.taskManager || (this.stateManager ? new TaskManager(this.stateManager) : null);
          const linkedTasks = tm ? this._linkedMilestoneTasks(tm, ownerProjectId, campaignId, milestone) : [];
          if (gateWaitsAfterWork(milestone, linkedTasks)) needsApproval = true;
        }
        if (needsApproval) {
          const err = new Error(`Milestone ${milestoneId} requires approval before completion`);
          err.code = 'MILESTONE_APPROVAL_REQUIRED';
          err.statusCode = 409;
          throw err;
        }
      }

      const allowed = MILESTONE_TRANSITIONS[milestone.status];
      if (!allowed || !allowed.includes(next)) {
        const err = new Error(`Invalid milestone transition: ${milestone.status} → ${next}`);
        err.code = 'INVALID_MILESTONE_TRANSITION';
        throw err;
      }

      // Auto-pause interception: if transitioning to 'active' and milestone requires approval,
      // automatically transition to 'waiting_approval' instead and pause the campaign
      // An after-work gate is approved once its own work is complete (see gateWaitsAfterWork).
      if (next === 'active' && milestone.requireApproval === true && !isAfterWorkGate(milestone) && !approvalTimeout) {
        next = 'waiting_approval';
        autoPaused = true;
        milestone.approvalState = 'pending';
        milestone.approvalRequestedAt = new Date().toISOString();
        this._freezeApprovalRequest(milestone, milestone.approvalRequestedAt, campaign);
        milestone.evidence = null;
        milestone.approverId = null;
        milestone.approvalReason = reason || 'Auto-paused for approval';
        // Set campaign status to awaiting_approval to halt further task processing
        if (campaign.status === 'active') {
          campaign.status = 'awaiting_approval';
        }
      }

      // OTel: Check if we need to create a span when transitioning to active
      if (next === 'active' && !milestone.traceContext) {
        shouldCreateSpan = true;
      }

      milestone.status = next;
      milestone.updatedAt = new Date().toISOString();
      committedStatus = next;
      if (next === 'completed' || next === 'failed') {
        milestone.completedAt = milestone.updatedAt;
      }
      if (approvalTimeout) {
        timeoutResult = 'resumed';
        // Only the gate that paused the campaign is released; any other pending gate keeps it held.
        if (!campaign.milestones.some(m => m.id !== milestoneId && m.status === 'waiting_approval')) {
          campaign.status = 'active';
          resumedCampaign = true;
        }
      }

      campaign.updatedAt = milestone.updatedAt;
      committedCampaign = structuredClone(campaign);
      participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, campaign, projectId);
      return d;
    });
    if (approvalTimeout && timeoutResult === 'skipped') {
      // Nothing was decided for this request: report the persisted state as it is.
      return { ...this.load(ownerProjectId).campaigns.find(c => c.id === campaignId)?.milestones.find(m => m.id === milestoneId), approvalTimeoutResult: 'skipped' };
    }
    if (approvalTimeout && timeoutResult === 'escalated') {
      const syncedSecondary = this._reconcileSecondaryProjects(
        ownerProjectId,
        campaignId,
        committedCampaign,
        participatingProjectIds,
      );
      this._appendEvent(ownerProjectId, {
        action: 'approval_timeout_escalated',
        campaignId,
        milestoneId,
        agent: APPROVAL_TIMEOUT_PRINCIPAL,
        // Never the caller's auto-resume text: an escalation is a hold, not a resume.
        reason: 'Approval timed out; held for operator disposition',
        blastClass: timeoutBlastClass,
        timeoutMs: approvalTimeout.timeoutMs,
      });
      if (this._onEvent) {
        this._onEvent('campaign:approval_timeout_escalated', {
          projectId: ownerProjectId, campaignId, milestoneId, blastClass: timeoutBlastClass, timeoutMs: approvalTimeout.timeoutMs,
        });
      }
      for (const targetProjectId of [ownerProjectId, ...syncedSecondary]) {
        this._renderCampaignMd(targetProjectId);
      }
      const held = this.load(ownerProjectId).campaigns.find(c => c.id === campaignId)?.milestones.find(m => m.id === milestoneId);
      return { ...held, approvalTimeoutResult: 'escalated' };
    }

    // OTel: Create child span under campaign root span when milestone becomes active
    if (shouldCreateSpan && campaignTraceContext) {
      const span = startSpan('milestone.lifecycle', {
        milestoneId,
        milestoneTitle,
        campaignId,
      }, campaignTraceContext);

      // Store spanContext for child spans (tasks) to reference
      this._saveWithRetry(ownerProjectId, (d) => {
        const campaign = d.campaigns.find(c => c.id === campaignId);
        const ms = campaign?.milestones.find(m => m.id === milestoneId);
        if (ms) {
          ms.traceContext = span.spanContext();
          committedCampaign = structuredClone(campaign);
        }
        return d;
      });

      // Keep span in memory for adding events and ending on completion
      activeMilestoneSpans.set(milestoneId, span);
    }

    const syncedSecondary = this._reconcileSecondaryProjects(
      ownerProjectId,
      campaignId,
      committedCampaign,
      participatingProjectIds,
    );
    const allProjects = [ownerProjectId, ...syncedSecondary];

    // OTel: Add span event for status transition
    const span = activeMilestoneSpans.get(milestoneId);
    if (span) {
      addSpanEvent(span, 'milestone_status_change', {
        from: previousStatus,
        to: committedStatus,
        reason: reason || `Status: ${committedStatus}`,
      });

      // End span on terminal states
      if (newStatus === 'completed' || newStatus === 'failed' || newStatus === 'skipped') {
        endSpan(span, { success: newStatus === 'completed' });
        activeMilestoneSpans.delete(milestoneId);
      }
    }

    for (const targetProjectId of allProjects) {
      this._appendEvent(targetProjectId, {
        action: 'milestone_status_changed',
        campaignId,
        milestoneId,
        agent: 'system',
        reason: reason || `Status: ${committedStatus}`,
      });
    }

    // Auto-pause logic: if we intercepted an activation and paused for approval
     if (autoPaused) {
       // Create checkpoint to persist state
       if (this.checkpointManager) {
         try {
           this.checkpointManager.createCheckpoint({
             projectId: ownerProjectId,
             campaignId,
             taskId: null,
             subtaskId: null,
           });
         } catch (checkpointErr) {
           log.warn('Checkpoint creation failed on auto-pause (non-blocking)', {
             projectId: ownerProjectId,
             campaignId,
             milestoneId,
             error: checkpointErr.message,
           });
         }
       }

       // Emit PAUSED event for monitoring
       if (this._onEvent) {
         this._onEvent('campaign:approval_requested', { projectId: ownerProjectId, campaignId, milestoneId, reason: 'Auto-paused for approval' });
         this._onEvent('campaign:milestone_paused', { projectId: ownerProjectId, campaignId, milestoneId });
         this._onEvent('campaign:status_changed', { projectId: ownerProjectId, campaignId, status: 'awaiting_approval' });
       }

       // Append approval_requested event and campaign status change
       this._appendEvent(ownerProjectId, {
         action: 'approval_requested',
         campaignId,
         milestoneId,
         agent: 'system',
         reason: 'Auto-paused for approval',
       });
       this._appendEvent(ownerProjectId, {
         action: 'campaign_status_changed',
         campaignId,
         agent: 'system',
         reason: 'Campaign paused awaiting approval for milestone',
       });
     } else {
      // Normal event emission for non-auto-pause transitions
      if (this._onEvent) {
        if (committedStatus === 'completed') {
          this._onEvent('campaign:milestone_completed', { projectId: ownerProjectId, campaignId, milestoneId });
        } else if (committedStatus === 'active') {
          this._onEvent('campaign:milestone_activated', { projectId: ownerProjectId, campaignId, milestoneId });
        }
      }
    }

    for (const targetProjectId of allProjects) {
      this._renderCampaignMd(targetProjectId);
    }

    // Re-fetch to get the latest state including traceContext from second save
    const finalData = this.load(ownerProjectId);
    const milestone = finalData.campaigns.find(c => c.id === campaignId)
      ?.milestones.find(m => m.id === milestoneId);
    if (approvalTimeout && milestone) {
      this._appendEvent(ownerProjectId, {
        action: 'approval_timeout_resolved',
        campaignId,
        milestoneId,
        agent: APPROVAL_TIMEOUT_PRINCIPAL,
        reason: reason || 'Approval timeout resolved',
        resolution: timeoutResult,
      });
      if (resumedCampaign) {
        this._appendEvent(ownerProjectId, {
          action: 'campaign_status_changed', campaignId, agent: APPROVAL_TIMEOUT_PRINCIPAL,
          reason: 'Campaign resumed after approval timeout (low-blast gate)',
        });
        if (this._onEvent) this._onEvent('campaign:status_changed', { projectId: ownerProjectId, campaignId, status: 'active' });
      }
      return { ...milestone, approvalTimeoutResult: timeoutResult };
    }
    return milestone;
  }

  /**
   * Hold a milestone at its boundary gate. Only this milestone's transitions in
   * updateMilestoneStatus are blocked: campaign status, project allocation and
   * sibling milestones/tasks stay untouched and runnable.
   */
  holdMilestoneBoundary(projectId, campaignId, milestoneId, { reason = null, actor = 'system' } = {}) {
    const now = new Date().toISOString();
    const heldBy = actor || 'system';
    this._saveWithRetryScoped(projectId, actor || null,
      (d) => d.campaigns.find(c => c.id === campaignId),
      (d) => {
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
        const milestone = campaign.milestones.find(m => m.id === milestoneId);
        if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);
        if (['completed', 'failed', 'skipped'].includes(milestone.status)) {
          throw new Error(`Cannot hold milestone ${milestoneId} at its boundary: milestone is already ${milestone.status}`);
        }
        if (isBoundaryHeld(milestone)) {
          const err = new Error(`Milestone ${milestoneId} boundary is already held`);
          err.code = 'MILESTONE_BOUNDARY_ALREADY_HELD';
          throw err;
        }
        milestone.metadata = {
          ...(milestone.metadata && typeof milestone.metadata === 'object' ? milestone.metadata : {}),
          boundaryGate: {
            held: true,
            heldAt: now,
            heldBy,
            reason: reason ?? null,
            releasedAt: null,
            releasedBy: null,
            releaseReason: null,
          },
        };
        milestone.updatedAt = now;
        campaign.updatedAt = now;
        return d;
      });

    this._appendEvent(projectId, {
      action: 'milestone_boundary_held',
      campaignId,
      milestoneId,
      agent: heldBy,
      reason: reason || 'Milestone boundary held',
    });
    if (this._onEvent) this._onEvent('campaign:milestone_boundary_held', { projectId, campaignId, milestoneId, actor: heldBy, reason });
    this._renderCampaignMd(projectId);
    return this.load(projectId).campaigns.find(c => c.id === campaignId)?.milestones.find(m => m.id === milestoneId) || null;
  }

  /** Tasks linked to a milestone either by milestone.tasks or by task.campaignId/milestoneId. */
  _linkedMilestoneTasks(taskManager, projectId, campaignId, milestone) {
    if (!taskManager || !milestone) return [];
    const byId = new Map();
    if (typeof taskManager.listTasks === 'function') {
      for (const t of taskManager.listTasks(projectId) || []) {
        if (t?.id) byId.set(t.id, t);
      }
    }
    for (const taskId of milestone.tasks || []) {
      if (byId.has(taskId)) continue;
      const t = typeof taskManager.getTask === 'function' ? taskManager.getTask(projectId, taskId) : null;
      if (t) byId.set(t.id, t);
    }
    const linked = [];
    for (const t of byId.values()) {
      const listed = (milestone.tasks || []).includes(t.id);
      const tagged = t.milestoneId === milestone.id && (!t.campaignId || t.campaignId === campaignId);
      if (listed || tagged) linked.push(t);
    }
    return linked;
  }

  /** Merged/done evidence on a task: valid 7-40 hex commitSha or server-recorded merged flag. */
  _taskMergedEvidence(task) {
    const meta = task?.metadata && typeof task.metadata === 'object' ? task.metadata : {};
    const rawSha = typeof meta.commitSha === 'string' && meta.commitSha.trim()
      ? meta.commitSha.trim()
      : (typeof task?.commitSha === 'string' && task.commitSha.trim() ? task.commitSha.trim() : null);
    const commitSha = rawSha && /^[0-9a-f]{7,40}$/i.test(rawSha) ? rawSha : null;
    const merged = meta.merged === true || task?.merged === true || meta.prMerged === true || task?.prMerged === true;
    const summary = typeof meta.summary === 'string' ? meta.summary : (typeof task?.summary === 'string' ? task.summary : null);
    return { commitSha, merged, summary, hasEvidence: Boolean(commitSha) || merged };
  }

  _verifyCommitAncestry(projectId, campaign, commitSha) {
    if (!commitSha || !/^[0-9a-f]{7,40}$/i.test(commitSha)) return false;
    const projectDir = this.stateManager?.getProject?.(projectId)?.projectDir || null;
    if (!projectDir || !existsSync(join(projectDir, '.git'))) return false;
    const candidates = [campaign?.branch, 'HEAD', 'main', 'master'].filter(Boolean);
    for (const ref of candidates) {
      try {
        execFileSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: projectDir, stdio: 'ignore' });
      } catch {
        continue;
      }
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', commitSha, ref], { cwd: projectDir, stdio: 'ignore' });
        return true;
      } catch {
        // Check next candidate ref or fall through to false
      }
    }
    return false;
  }

  /**
   * Release a milestone boundary hold. Linked tasks carrying merged/done evidence
   * are auto-completed, and when the released milestone's work is complete the
   * next unblocked pending milestone is advanced to active. Approval gates and
   * exact-call consent consumption remain fail-closed: a gate waiting for approval
   * is never bypassed by a release.
   */
  releaseMilestoneBoundary(projectId, campaignId, milestoneId, { actor = 'system', reason = null, taskManager = null } = {}) {
    const now = new Date().toISOString();
    const releasedBy = actor || 'system';
    this._saveWithRetryScoped(projectId, actor || null,
      (d) => d.campaigns.find(c => c.id === campaignId),
      (d) => {
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
        const milestone = campaign.milestones.find(m => m.id === milestoneId);
        if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);
        if (!isBoundaryHeld(milestone)) {
          const err = new Error(`Milestone ${milestoneId} boundary is not held`);
          err.code = 'MILESTONE_BOUNDARY_NOT_HELD';
          throw err;
        }
        milestone.metadata = {
          ...(milestone.metadata && typeof milestone.metadata === 'object' ? milestone.metadata : {}),
          boundaryGate: {
            ...milestone.metadata.boundaryGate,
            held: false,
            releasedAt: now,
            releasedBy,
            releaseReason: reason ?? null,
          },
        };
        milestone.updatedAt = now;
        campaign.updatedAt = now;
        return d;
      });

    this._appendEvent(projectId, {
      action: 'milestone_boundary_released',
      campaignId,
      milestoneId,
      agent: releasedBy,
      reason: reason || 'Milestone boundary released',
    });
    if (this._onEvent) this._onEvent('campaign:milestone_boundary_released', { projectId, campaignId, milestoneId, actor: releasedBy, reason });
    this._renderCampaignMd(projectId);

    const tm = taskManager || this.taskManager || (this.stateManager ? new TaskManager(this.stateManager) : null);
    const campaignAfterRelease = this.getCampaign(projectId, campaignId);
    const milestoneAfterRelease = campaignAfterRelease?.milestones.find(m => m.id === milestoneId) || null;
    const linkedTasks = this._linkedMilestoneTasks(tm, projectId, campaignId, milestoneAfterRelease);
    const completedTaskIds = [];
    const skippedTasks = [];

    for (const task of linkedTasks) {
      if (task.status === 'done') continue;
      if (task.status === 'failed' || task.status === 'cancelled') {
        skippedTasks.push({ taskId: task.id, reason: `terminal status ${task.status}` });
        continue;
      }
      const evidence = this._taskMergedEvidence(task);
      if (!evidence.hasEvidence) {
        skippedTasks.push({ taskId: task.id, reason: 'no merged/done evidence' });
        continue;
      }
      if (!evidence.merged && evidence.commitSha && !this._verifyCommitAncestry(projectId, campaignAfterRelease, evidence.commitSha)) {
        skippedTasks.push({ taskId: task.id, reason: `commitSha ${evidence.commitSha} is not an ancestor of campaign/base branch` });
        continue;
      }
      try {
        if (tm && typeof tm.reconcileTask === 'function') {
          tm.reconcileTask(projectId, task.id, {
            status: 'done',
            campaignId: task.campaignId || campaignId,
            milestoneId: task.milestoneId || milestoneId,
            commitSha: evidence.commitSha,
            summary: evidence.summary,
            actor: releasedBy,
            reason: reason || 'Milestone boundary released',
          });
        } else if (tm && typeof tm.updateTaskStatus === 'function') {
          tm.updateTaskStatus(projectId, task.id, 'done', releasedBy, reason || 'Milestone boundary released');
        } else {
          skippedTasks.push({ taskId: task.id, reason: 'task manager unavailable' });
          continue;
        }
        completedTaskIds.push(task.id);
      } catch (err) {
        skippedTasks.push({ taskId: task.id, reason: err.message });
      }
    }

    let completedMilestone = false;
    let activatedMilestone = null;
    let completionError = null;
    let activationError = null;
    const latestCampaign = this.getCampaign(projectId, campaignId);
    const latestMilestone = latestCampaign?.milestones.find(m => m.id === milestoneId);
    if (latestCampaign && latestMilestone && latestCampaign.status === 'active') {
      const freshTasks = this._linkedMilestoneTasks(tm, projectId, campaignId, latestMilestone);
      const total = freshTasks.length;
      const done = freshTasks.filter(t => t.status === 'done' || t.status === 'completed').length;
      const approvalAllowsCompletion = latestMilestone.requireApproval !== true
        ? true
        : (isAfterWorkGate(latestMilestone)
          ? !gateWaitsAfterWork(latestMilestone, freshTasks)
          : (latestMilestone.approvalState === 'approved' || latestMilestone.approvalState === 'timeout'));
      const canComplete = latestMilestone.status === 'active' && total > 0 && done === total && approvalAllowsCompletion;
      if (canComplete) {
        try {
          this.updateMilestoneStatus(projectId, campaignId, milestoneId, 'completed',
            `Boundary released: ${done}/${total} linked tasks complete`, releasedBy);
          completedMilestone = true;
        } catch (err) {
          // Approval/transition guards still apply; the release itself already committed.
          // Storage and version-conflict failures are real failures: log and report them.
          if (isExpectedBoundaryTransitionRefusal(err)) {
            log.debug('Milestone completion refused by boundary guard after release', {
              projectId, campaignId, milestoneId, code: err.code ?? null, error: err.message,
            });
          } else {
            completionError = boundaryReleaseError(err);
            log.warn('Failed to complete milestone after boundary release', {
              projectId, campaignId, milestoneId, code: err.code ?? null, error: err.message,
            });
          }
        }
      }
      const reloaded = this.getCampaign(projectId, campaignId);
      const reloadedMilestone = reloaded?.milestones.find(m => m.id === milestoneId);
      const anyActive = reloaded?.milestones.some(m => m.status === 'active');
      const shouldAdvance = completedMilestone || (reloadedMilestone?.status === 'pending' && !anyActive);
      if (shouldAdvance && reloaded?.status === 'active') {
        const nextMs = this.getNextUnblockedMilestone(projectId, campaignId);
        if (nextMs) {
          try {
            activatedMilestone = this.updateMilestoneStatus(projectId, campaignId, nextMs.id, 'active',
              'Unblocked — milestone boundary released', releasedBy);
          } catch (err) {
            // A held sibling or an approval interception keeps the persisted state.
            // Storage and version-conflict failures are real failures: log and report them.
            if (isExpectedBoundaryTransitionRefusal(err)) {
              log.debug('Milestone activation refused by boundary guard after release', {
                projectId, campaignId, milestoneId: nextMs.id, code: err.code ?? null, error: err.message,
              });
            } else {
              activationError = boundaryReleaseError(err);
              log.warn('Failed to activate next milestone after boundary release', {
                projectId, campaignId, milestoneId: nextMs.id, code: err.code ?? null, error: err.message,
              });
            }
          }
        }
      }
    }

    const finalMilestone = this.getCampaign(projectId, campaignId)?.milestones.find(m => m.id === milestoneId) || milestoneAfterRelease;
    return {
      ...finalMilestone,
      boundaryRelease: {
        releasedBy,
        releasedAt: now,
        reason: reason ?? null,
        completedTaskIds,
        skippedTasks,
        completedMilestone,
        completionError,
        activatedMilestoneId: activatedMilestone?.id ?? null,
        activatedMilestoneStatus: activatedMilestone?.status ?? null,
        activationError,
      },
    };
  }

  requestApproval(projectId, campaignId, milestoneId, reason, userId = null) {
    const now = new Date().toISOString();
    let previousStatus = null;

    const callerData = this.load(projectId);
    const callerCampaign = callerData.campaigns.find(c => c.id === campaignId);
    if (!callerCampaign) throw new Error(`Campaign not found: ${campaignId}`);
    const ownerProjectId = this._resolveCampaignOwner(projectId, callerCampaign);
    let participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, callerCampaign, projectId);
    let committedCampaign = null;

    this._saveWithRetryScoped(ownerProjectId, userId,
      (d) => d.campaigns.find(c => c.id === campaignId),
      (d) => {
        committedCampaign = null;
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);

        const milestone = campaign.milestones.find(m => m.id === milestoneId);
        if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);

        if (isBoundaryHeld(milestone)) {
          const err = new Error(`Milestone ${milestoneId} is held at its boundary gate; release the boundary before requesting approval`);
          err.code = 'MILESTONE_BOUNDARY_HELD';
          throw err;
        }

        if (!milestone.requireApproval) {
          throw new Error(`Milestone ${milestoneId} does not require approval`);
        }

        if (milestone.status !== 'waiting_approval' && !MILESTONE_TRANSITIONS[milestone.status]?.includes('waiting_approval')) {
          const err = new Error(`Invalid milestone transition: ${milestone.status}`);
          err.code = 'INVALID_MILESTONE_TRANSITION';
          throw err;
        }

        previousStatus = milestone.status;
        milestone.status = 'waiting_approval';
        milestone.approvalState = 'pending';
        milestone.approvalRequestedAt = now;
        milestone.approverId = null;
        this._freezeApprovalRequest(milestone, now, campaign);
        milestone.evidence = null;
        milestone.approvalReason = reason || null;
        milestone.updatedAt = now;

        if (campaign.status === 'active') {
          campaign.status = 'awaiting_approval';
        }

        campaign.updatedAt = now;
        committedCampaign = structuredClone(campaign);
        participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, campaign, projectId);
        return d;
      });

    const syncedSecondary = this._reconcileSecondaryProjects(
      ownerProjectId,
      campaignId,
      committedCampaign,
      participatingProjectIds,
    );
    const allProjects = [ownerProjectId, ...syncedSecondary];

    // Create checkpoint to persist state across restarts
    if (this.checkpointManager) {
      try {
        this.checkpointManager.createCheckpoint({
          projectId: ownerProjectId,
          campaignId,
          taskId: null,
          subtaskId: null,
        });
      } catch (checkpointErr) {
        log.warn('Checkpoint creation failed on approval request (non-blocking)', {
          projectId: ownerProjectId,
          campaignId,
          milestoneId,
          error: checkpointErr.message,
        });
      }
    }

    for (const targetProjectId of allProjects) {
      this._appendEvent(targetProjectId, {
        action: 'approval_requested',
        campaignId,
        milestoneId,
        agent: userId || 'system',
        reason: reason || 'Approval requested',
      });
    }

    if (this._onEvent) {
      this._onEvent('campaign:approval_requested', { projectId: ownerProjectId, campaignId, milestoneId, reason });
      this._onEvent('campaign:milestone_paused', { projectId: ownerProjectId, campaignId, milestoneId });
    }

    for (const targetProjectId of allProjects) {
      this._renderCampaignMd(targetProjectId);
    }
  }

  /**
   * Freeze what an operator will review the moment a gate enters `waiting_approval`: the exact
   * call hash (when the milestone is bound to a descriptor), blast class, auto-approval opt-in,
   * protected-target flag, required anchors, linked tasks and a fresh request id. Approval later
   * revalidates all of it, so a gate cannot be swapped out from under the review.
   */
  _freezeApprovalRequest(milestone, requestedAt, campaign = null) {
    milestone.approvalRequestId = randomUUID();
    milestone.approvalFreeze = {
      requestId: milestone.approvalRequestId,
      milestoneId: milestone.id,
      requestedAt,
      exactCallHash: milestone.exactCall?.exactCallHash ?? null,
      blastClass: milestone.blastClass ?? null,
      autoApproveOnEvidence: milestone.autoApproveOnEvidence === true,
      protectedTarget: milestone.protectedTarget === true,
      requiredAnchors: milestone.requiredAnchors ? [...milestone.requiredAnchors] : null,
      tasks: [...(milestone.tasks || [])].sort(),
      blockedBy: [...(milestone.blockedBy || [])].sort(),
      upstream: collectUpstreamGateRefs(campaign, milestone),
    };
    // A proof answers ONE request. Evidence recorded for a request that was rejected,
    // replaced or answered is not evidence for this one.
    if (milestone.evidence?.proofs?.length) {
      milestone.evidence = { proofs: [], revision: milestone.evidence.revision + 1, recordedAt: requestedAt };
    }
  }

  /** A campaign stays held while any OTHER gate is still waiting, or while an operator paused it. */
  _campaignReleased(campaign, milestoneId) {
    if (campaign.status !== 'awaiting_approval') return false;
    return !campaign.milestones.some(m => m.id !== milestoneId && m.status === 'waiting_approval');
  }

  /**
   * Operator approval of an exact-call-bound gate: mint the consent record for the frozen
   * descriptor so the API can show the reviewed fields and the operator can issue it.
   */
  createMilestoneConsent(projectId, campaignId, milestoneId, { operatorId, expiresAt, nonce = null, issuedAt, requestId = null } = {}) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
    const milestone = campaign.milestones.find(m => m.id === milestoneId);
    if (!milestone?.exactCall) throw new Error(`Milestone ${milestoneId} is not bound to an exact call`);
    // The consent answers ONE pending request of ONE milestone. Bound at issuance; compared on every
    // write attempt, so a replacement request (fresh request id, even at the same millisecond) can
    // never be approved with consent issued for the request it replaced.
    if (milestone.status !== 'waiting_approval' || milestone.approvalState !== 'pending') {
      throw new Error(`Milestone ${milestoneId} is not waiting for approval (current status: ${milestone.status})`);
    }
    const pendingRequestId = milestone.approvalFreeze?.requestId;
    if (typeof milestone.approvalRequestId !== 'string' || !milestone.approvalRequestId || pendingRequestId !== milestone.approvalRequestId) {
      throw new Error(`Milestone ${milestoneId} has no complete pending approval request to consent to`);
    }
    if (requestId !== null && requestId !== milestone.approvalRequestId) {
      throw new Error(`Approval request ${requestId} is not the pending request for milestone ${milestoneId}`);
    }
    return createFrozenConsent({
      descriptor: milestone.exactCall.descriptor, operatorId, expiresAt, nonce, ...(issuedAt !== undefined ? { issuedAt } : {}),
      binding: { requestId: milestone.approvalRequestId, milestoneId, campaignId },
    });
  }

  /**
   * Apply an approval to a `waiting_approval` milestone and resume the campaign. Shared by the
   * operator path (approveMilestone) and the policy path (autoApproveMilestone); `approverId` is
   * whoever/whatever actually decided, and `policy` is the policy audit record when it did.
   *
   * A gate bound to an exact call (`milestone.exactCall`) requires a complete persisted freeze and —
   * on the operator path — an exact-call consent plus an independently supplied `liveDescriptor`,
   * revalidated inside the CAS write on EVERY attempt (freeze drift, the consent's request binding,
   * and a single consumption against the live call). Anything missing holds the gate and spends
   * nothing. A consent spent on an attempt whose write did not commit is handed back before the
   * retry, so a version conflict never costs the operator a review.
   */
  _grantMilestoneApproval(projectId, campaignId, milestoneId, { reason, approverId, policy = null, actorId = approverId, consent = null, liveDescriptor = null, revalidate = null }) {
    const now = new Date().toISOString();
    const callerData = this.load(projectId);
    const callerCampaign = callerData.campaigns.find(c => c.id === campaignId);
    if (!callerCampaign) throw new Error(`Campaign not found: ${campaignId}`);
    const ownerProjectId = this._resolveCampaignOwner(projectId, callerCampaign);
    let participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, callerCampaign, projectId);
    let committedCampaign = null;
    // Committed outcome of the winning attempt only (announced after the write).
    let campaignResumed = false;
    let consumedConsent = null;
    let spentConsentKey = null;
    const releaseSpentConsent = () => {
      if (spentConsentKey) this._exactCallConsumeStore.release?.(spentConsentKey);
      spentConsentKey = null;
      consumedConsent = null;
      campaignResumed = false;
      committedCampaign = null;
    };

    this._saveWithRetryScoped(ownerProjectId, actorId,
      (d) => d.campaigns.find(c => c.id === campaignId),
      (d) => {
        committedCampaign = null;
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);

        const milestone = campaign.milestones.find(m => m.id === milestoneId);
        if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);

        if (isBoundaryHeld(milestone)) {
          const err = new Error(`Milestone ${milestoneId} is held at its boundary gate; release the boundary before approval`);
          err.code = 'MILESTONE_BOUNDARY_HELD';
          throw err;
        }

        if (milestone.status !== 'waiting_approval') {
          throw new Error(`Milestone ${milestoneId} is not waiting for approval (current status: ${milestone.status})`);
        }

        if (milestone.approvalState !== 'pending') {
          throw new Error(`Milestone ${milestoneId} approvalState is not 'pending' (current state: ${milestone.approvalState})`);
        }
        // The policy path re-checks, on every attempt, that this is still the request and
        // the evidence the decision was made on, against an undrifted freeze.
        if (revalidate) revalidate(milestone, campaign);

        campaignResumed = false;
        if (milestone.exactCall) {
          consumedConsent = this._consumeBoundConsent(milestone, { policy, consent, liveDescriptor, approverId });
          spentConsentKey = consumedConsent ? exactCallConsumeKey(consent) : null;
        }

        milestone.approvalState = 'approved';
        milestone.approverId = approverId;
        milestone.approvalReason = reason || null;
        milestone.approvalDecidedAt = now;
        if (policy) milestone.approvalPolicy = policy;
        if (consumedConsent) milestone.approvalConsent = consumedConsent;
        milestone.status = 'active';
        milestone.updatedAt = now;

        // Resume campaign only when no other gate holds it (an operator pause is never lifted here)
        if (this._campaignReleased(campaign, milestoneId)) {
          campaign.status = 'active';
          campaignResumed = true;
        }
        campaign.updatedAt = now;
        committedCampaign = structuredClone(campaign);
        participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, campaign, projectId);
        return d;
      }, releaseSpentConsent);

    const syncedSecondary = this._reconcileSecondaryProjects(
      ownerProjectId,
      campaignId,
      committedCampaign,
      participatingProjectIds,
    );
    const allProjects = [ownerProjectId, ...syncedSecondary];

    for (const targetProjectId of allProjects) {
      this._appendEvent(targetProjectId, {
        action: 'approval_granted',
        campaignId,
        milestoneId,
        agent: approverId,
        reason: reason || 'Approval granted',
        ...(policy ? { policy } : {}),
        ...(consumedConsent ? { exactCallConsent: consumedConsent } : {}),
      });

      if (campaignResumed) {
        // Append campaign status change event if resumed
        this._appendEvent(targetProjectId, {
          action: 'campaign_status_changed',
          campaignId,
          agent: approverId,
          reason: 'Campaign resumed after approval',
        });
      }
    }

    if (this._onEvent) {
      this._onEvent('campaign:approval_granted', { projectId: ownerProjectId, campaignId, milestoneId, approverId, reason, ...(policy ? { policy } : {}) });
      if (campaignResumed) this._onEvent('campaign:status_changed', { projectId: ownerProjectId, campaignId, status: 'active' });
      this._onEvent('campaign:milestone_activated', { projectId: ownerProjectId, campaignId, milestoneId });
    }

    for (const targetProjectId of allProjects) {
      this._renderCampaignMd(targetProjectId);
    }
  }

  /**
   * The freeze a gate needs before it may be decided by the policy path (or by an operator on a
   * gate bound to an exact call): every frozen field present and still equal to the milestone it
   * was frozen from. Drift of a frozen field is reported as such; a structurally missing piece is
   * `APPROVAL_FREEZE_INCOMPLETE`. Either way nothing is consumed.
   */
  _requireFreeze(milestone, campaign = null) {
    const freeze = milestone.approvalFreeze;
    const drift = (field) => { throw approvalDriftError(milestone, field); };
    const incomplete = (detail) => {
      const err = new Error(`Milestone ${milestone.id} approval held: the persisted approval freeze is incomplete (${detail})`);
      err.code = 'APPROVAL_FREEZE_INCOMPLETE';
      err.detail = detail;
      throw err;
    };
    if (!freeze || typeof freeze !== 'object') incomplete('no freeze');
    if (milestone.approvalRequestId !== freeze.requestId) drift('requestId');
    const liveHash = milestone.exactCall?.exactCallHash ?? null;
    if (liveHash !== freeze.exactCallHash || (milestone.exactCall && computeExactCallHash(milestone.exactCall.descriptor) !== freeze.exactCallHash)) drift('exactCallHash');
    if ((milestone.blastClass ?? null) !== freeze.blastClass) drift('blastClass');
    if (milestone.autoApproveOnEvidence !== freeze.autoApproveOnEvidence) drift('autoApproveOnEvidence');
    if ((milestone.protectedTarget === true) !== (freeze.protectedTarget === true)) drift('protectedTarget');
    if (JSON.stringify(milestone.requiredAnchors ?? null) !== JSON.stringify(freeze.requiredAnchors ?? null)) drift('requiredAnchors');
    if (JSON.stringify([...(milestone.tasks || [])].sort()) !== JSON.stringify(freeze.tasks ?? [])) drift('tasks');
    if (Array.isArray(freeze.blockedBy) && JSON.stringify([...(milestone.blockedBy || [])].sort()) !== JSON.stringify(freeze.blockedBy)) drift('blockedBy');
    if (campaign && freeze.upstream && JSON.stringify(collectUpstreamGateRefs(campaign, milestone)) !== JSON.stringify(freeze.upstream)) drift('upstream');
    if (typeof freeze.requestId !== 'string' || !freeze.requestId) incomplete('request id');
    if (freeze.milestoneId !== milestone.id) incomplete('milestone identity');
    if (typeof freeze.requestedAt !== 'string' || !Number.isFinite(Date.parse(freeze.requestedAt))) incomplete('request time');
    return freeze;
  }

  /**
   * Fail-closed revalidation of an exact-call-bound gate, run inside the CAS write on every attempt.
   * @returns the durable consent record to persist, or null on the policy path.
   */
  _consumeBoundConsent(milestone, { policy, consent, liveDescriptor, approverId }) {
    const freeze = this._requireFreeze(milestone);
    if (policy) return null; // policy path: operator-sanctioned low-blast auto-approval, not wired to consent

    const deny = (code, message, field = undefined) => {
      const err = new Error(`Milestone ${milestone.id} approval denied: ${message}`);
      err.code = code;
      if (field !== undefined) err.field = field;
      throw err;
    };
    if (!consent) deny('LEGACY_UNBOUND_CONSENT', 'an approval of an exact-call gate requires exact-call consent');
    if (consent.operatorId !== (approverId || 'system')) deny('CONSENT_MISSING_OPERATOR', `consent operator '${consent.operatorId}' is not the approving operator`);
    // The live call comes from the executor, independently of what is stored for review — never the
    // stored descriptor's word for it.
    if (!liveDescriptor || typeof liveDescriptor !== 'object' || Array.isArray(liveDescriptor)) {
      deny('LIVE_DESCRIPTOR_REQUIRED', 'an approval of an exact-call gate requires the live execution descriptor');
    }
    // Every consent check runs dry first so a binding failure never spends the consent.
    const options = { consumeStore: this._exactCallConsumeStore };
    const live = liveDescriptor;
    const dry = verifyAndConsumeExactCallConsent(consent, live, { ...options, consume: false });
    if (!dry.ok) deny(dry.code, dry.message);
    if (consent.exactCallHash !== freeze.exactCallHash) {
      deny('EXACT_CALL_HASH_MISMATCH', 'consent was issued for a different exact call than the one under review');
    }
    // The consent must answer THIS pending request of THIS milestone (bound at issuance): a consent
    // issued for a replaced request — even one re-requested at the same millisecond — approves nothing.
    const binding = consent.binding;
    if (binding?.requestId !== freeze.requestId || binding?.milestoneId !== milestone.id) {
      deny('APPROVAL_REQUEST_DRIFT', `consent was issued for request '${binding?.requestId ?? 'none'}' of milestone '${binding?.milestoneId ?? 'none'}'`, 'requestId');
    }
    if (!(consent.issuedAt >= Date.parse(freeze.requestedAt))) {
      deny('APPROVAL_REQUEST_DRIFT', 'consent predates the current approval request');
    }
    const verdict = verifyAndConsumeExactCallConsent(consent, live, options);
    if (!verdict.ok) deny(verdict.code, verdict.message);
    return {
      exactCallHash: consent.exactCallHash, operatorId: consent.operatorId, nonce: consent.nonce,
      issuedAt: consent.issuedAt, expiresAt: consent.expiresAt, consumedAt: verdict.consumedAt, requestId: freeze.requestId,
    };
  }

  /**
    * Operator approval. A gate bound to an exact call requires `{ consent, liveDescriptor }` and a
    * complete persisted freeze: `consent` from createMilestoneConsent for the pending request, and
    * `liveDescriptor` the execution descriptor as it will run now, supplied by the executor — never
    * the stored one (re-hashed and consumed once inside every CAS write attempt). Anything missing
    * holds the gate and spends nothing.
   */
  approveMilestone(projectId, campaignId, milestoneId, reason, userId = null, { consent = null, liveDescriptor = null } = {}) {
    // Operator path: the caller (API requireOperatorRole / CLI operator) has already been authorized.
    this._grantMilestoneApproval(projectId, campaignId, milestoneId, { reason, approverId: userId || 'system', actorId: userId, consent, liveDescriptor });
  }

  /**
   * Policy path for a `waiting_approval` milestone: decide, fail-closed, whether the supplied
   * evidence may replace the operator approval. The gate must have opted in
   * (`autoApproveOnEvidence`) and carry an explicit low blast class; every high-blast class holds.
   * A held decision is recorded on the milestone and in the event log, and the operator-only
   * approveMilestone path is untouched.
   * @returns {{ autoApproved: boolean, code: string, audit: object|null }}
   */
  autoApproveMilestone(projectId, campaignId, milestoneId, evidence, userId = null) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
    const milestone = campaign.milestones.find(m => m.id === milestoneId);
    if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);
    if (milestone.status !== 'waiting_approval' || milestone.approvalState !== 'pending') {
      throw new Error(`Milestone ${milestoneId} is not waiting for approval (current status: ${milestone.status})`);
    }
    // What this decision is made on. Re-checked inside the approval write, so a grant can only
    // land on the very request and evidence it was decided on.
    const judged = { requestId: milestone.approvalRequestId, evidenceRevision: milestone.evidence?.revision || 0 };

    const decision = evaluateAutoApprovalPolicy({
      autoApproveRequested: milestone.autoApproveOnEvidence === true,
      blastClass: milestone.blastClass,
      protectedTarget: milestone.protectedTarget === true,
      evidence,
    });

    // A hold is durable and bound to the request and evidence revision it judged: the
    // auto-approver re-evaluates only when new evidence is recorded for the same request.
    const hold = (code, detail, decidedAt) => {
      const held = { autoApproved: false, code, detail, decidedAt, requestedAt: milestone.approvalRequestedAt ?? null, ...judged, protectedTarget: milestone.protectedTarget === true };
      this._saveWithRetryScoped(projectId, userId,
        (d) => d.campaigns.find(c => c.id === campaignId),
        (d) => {
          const ms = d.campaigns.find(c => c.id === campaignId)?.milestones.find(m => m.id === milestoneId);
          // Only the request this decision was made on still carries it.
          if (ms && ms.approvalRequestId === judged.requestId) ms.approvalPolicyDecision = held;
          return d;
        });
      this._appendEvent(projectId, { action: 'approval_auto_hold', campaignId, milestoneId, agent: userId || 'system', code, detail });
      if (this._onEvent) this._onEvent('campaign:approval_auto_hold', { projectId, campaignId, milestoneId, code });
      return { autoApproved: false, code, audit: null };
    };
    if (!decision.autoApproved) return hold(decision.code, decision.detail, decision.decidedAt);

    const audit = { ...decision.audit, requestedBy: userId || 'system' };
    try {
      this._grantMilestoneApproval(projectId, campaignId, milestoneId, {
        reason: `Auto-approved by ${audit.policy} (${audit.blastClass}): checker ${audit.checker.agentId}, anchors bound to ${audit.finalSha}`,
        approverId: AUTO_APPROVAL_PRINCIPAL,
        policy: audit,
        actorId: userId,
        revalidate: (ms, campaign) => {
          // Every policy approval validates the freeze, bound to an exact call or not.
          this._requireFreeze(ms, campaign);
          if (ms.approvalRequestId !== judged.requestId) throw approvalDriftError(ms, 'requestId');
          if ((ms.evidence?.revision || 0) !== judged.evidenceRevision) throw approvalDriftError(ms, 'evidenceRevision');
        },
      });
    } catch (err) {
      // The request, its evidence or the frozen gate changed under the decision: nothing is granted.
      if (!milestone.exactCall && (err.code === 'APPROVAL_REQUEST_DRIFT' || err.code === 'APPROVAL_FREEZE_INCOMPLETE')) {
        return hold(err.code, `${err.field ? `${err.field}: ` : ''}${err.message}`, new Date().toISOString());
      }
      throw err;
    }
    return { autoApproved: true, code: decision.code, audit };
  }

   rejectMilestone(projectId, campaignId, milestoneId, reason, userId = null) {
     const now = new Date().toISOString();
     const callerData = this.load(projectId);
     const callerCampaign = callerData.campaigns.find(c => c.id === campaignId);
     if (!callerCampaign) throw new Error(`Campaign not found: ${campaignId}`);
     const ownerProjectId = this._resolveCampaignOwner(projectId, callerCampaign);
     let participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, callerCampaign, projectId);
     let committedCampaign = null;
     // Committed outcome of the winning attempt only.
     let campaignResumed = false;

     this._saveWithRetryScoped(ownerProjectId, userId,
       (d) => d.campaigns.find(c => c.id === campaignId),
       (d) => {
         committedCampaign = null;
         const campaign = d.campaigns.find(c => c.id === campaignId);
         if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);

         const milestone = campaign.milestones.find(m => m.id === milestoneId);
         if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);

         if (isBoundaryHeld(milestone)) {
           const err = new Error(`Milestone ${milestoneId} is held at its boundary gate; release the boundary before rejecting approval`);
           err.code = 'MILESTONE_BOUNDARY_HELD';
           throw err;
         }

         if (milestone.status !== 'waiting_approval') {
           throw new Error(`Milestone ${milestoneId} is not waiting for approval (current status: ${milestone.status})`);
         }

         campaignResumed = false;

         // A rejected request's evidence is spent with it.
         milestone.evidence = null;
         milestone.approvalState = 'rejected';
         milestone.approverId = userId || 'system';
         milestone.approvalReason = reason || null;
         milestone.status = 'pending';
         milestone.updatedAt = now;

         // Resume campaign only when no other gate holds it (an operator pause is never lifted here)
         if (this._campaignReleased(campaign, milestoneId)) {
           campaign.status = 'active';
           campaignResumed = true;
         }
         campaign.updatedAt = now;
         committedCampaign = structuredClone(campaign);
         participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, campaign, projectId);
         return d;
       });

     const syncedSecondary = this._reconcileSecondaryProjects(
       ownerProjectId,
       campaignId,
       committedCampaign,
       participatingProjectIds,
     );
     const allProjects = [ownerProjectId, ...syncedSecondary];

     for (const targetProjectId of allProjects) {
       this._appendEvent(targetProjectId, {
         action: 'approval_rejected',
         campaignId,
         milestoneId,
         agent: userId || 'system',
         reason: reason || 'Approval rejected',
       });

       if (campaignResumed) {
         // Append campaign status change event if resumed
         this._appendEvent(targetProjectId, {
           action: 'campaign_status_changed',
           campaignId,
           agent: userId || 'system',
           reason: 'Campaign resumed after approval rejection',
         });
       }
     }

     if (this._onEvent) {
       this._onEvent('campaign:approval_rejected', { projectId: ownerProjectId, campaignId, milestoneId, approverId: userId, reason });
       if (campaignResumed) this._onEvent('campaign:status_changed', { projectId: ownerProjectId, campaignId, status: 'active' });
     }

     for (const targetProjectId of allProjects) {
       this._renderCampaignMd(targetProjectId);
     }
   }

  /** Replace a milestone's dependency list (ids must exist in the same campaign). */
  setMilestoneDependencies(projectId, campaignId, milestoneId, blockedBy) {
    const ids = Array.isArray(blockedBy) ? [...new Set(blockedBy)] : [];
    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
      const milestone = campaign.milestones.find(m => m.id === milestoneId);
      if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);
      if (ids.includes(milestoneId) || ids.some(id => !campaign.milestones.some(m => m.id === id))) {
        throw new Error(`Invalid milestone dependencies for ${milestoneId}`);
      }
      milestone.blockedBy = ids;
      milestone.updatedAt = new Date().toISOString();
      return d;
    });
    return this.getCampaign(projectId, campaignId)?.milestones.find(m => m.id === milestoneId);
  }

  /** Persist milestone stall-recovery metadata across daemon restarts. */
  setMilestoneRecoveryFlags(projectId, campaignId, milestoneId, { autoRedecomposeAttemptedAt, cancelledStallWarnedAt } = {}) {
    this._saveWithRetry(projectId, (d) => {
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) return d;
      const milestone = campaign.milestones.find(m => m.id === milestoneId);
      if (!milestone) return d;
      if (autoRedecomposeAttemptedAt !== undefined) milestone.autoRedecomposeAttemptedAt = autoRedecomposeAttemptedAt;
      if (cancelledStallWarnedAt !== undefined) milestone.cancelledStallWarnedAt = cancelledStallWarnedAt;
      milestone.updatedAt = new Date().toISOString();
      return d;
    });
  }

  linkTaskToMilestone(projectId, campaignId, milestoneId, taskId) {
    const callerData = this.load(projectId);
    const callerCampaign = callerData.campaigns.find(c => c.id === campaignId);
    if (!callerCampaign) throw new Error(`Campaign not found: ${campaignId}`);
    const ownerProjectId = this._resolveCampaignOwner(projectId, callerCampaign);
    let participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, callerCampaign, projectId);
    let committedCampaign = null;

    this._saveWithRetry(ownerProjectId, (d) => {
      committedCampaign = null;
      const campaign = d.campaigns.find(c => c.id === campaignId);
      if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);

      const milestone = campaign.milestones.find(m => m.id === milestoneId);
      if (!milestone) throw new Error(`Milestone not found: ${milestoneId}`);

      if (!milestone.tasks.includes(taskId)) {
        milestone.tasks.push(taskId);
        milestone.updatedAt = new Date().toISOString();
        campaign.updatedAt = milestone.updatedAt;
      }
      committedCampaign = structuredClone(campaign);
      participatingProjectIds = this._collectParticipatingProjects(ownerProjectId, campaign, projectId);
      return d;
    });

    const syncedSecondary = this._reconcileSecondaryProjects(
      ownerProjectId,
      campaignId,
      committedCampaign,
      participatingProjectIds,
    );
    const allProjects = [ownerProjectId, ...syncedSecondary];

    for (const targetProjectId of allProjects) {
      this._appendEvent(targetProjectId, {
        action: 'task_linked',
        campaignId,
        milestoneId,
        taskId,
        agent: 'system',
        reason: `Task ${taskId} linked to milestone ${milestoneId}`,
      });
    }
  }

  /**
   * Make a task's milestone membership match its new link in one write: list it on the
   * target milestone and drop it from every other one. Scans all campaigns in the project
   * rather than trusting the task's previous link, so stale duplicate listings are repaired too.
   *
   * @param {object} link
   * @param {string|null} [link.campaignId] campaign of the target milestone
   * @param {string|null} [link.milestoneId] target milestone; null leaves the task on none
   * @param {string|null} [link.keepCampaignId] with no target milestone, keep listings inside this
   *   campaign (only the campaign link changed, so they are still valid)
   * @returns {{ linked: boolean, unlinkedFrom: Array<{campaignId: string, milestoneId: string}> }}
   */
  moveTaskToMilestone(projectId, taskId, { campaignId = null, milestoneId = null, keepCampaignId = null, actor = 'system' } = {}) {
    let linked = false;
    let unlinkedFrom = [];
    this._saveWithRetry(projectId, (d) => {
      // Reset per attempt: the mutator re-runs on a CAS conflict.
      linked = false;
      unlinkedFrom = [];
      const now = new Date().toISOString();
      let target = null;
      if (milestoneId) {
        const campaign = d.campaigns.find(c => c.id === campaignId);
        if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);
        target = campaign.milestones.find(m => m.id === milestoneId);
        if (!target) throw new Error(`Milestone not found: ${milestoneId}`);
        if (!target.tasks.includes(taskId)) {
          target.tasks.push(taskId);
          target.updatedAt = now;
          campaign.updatedAt = now;
          linked = true;
        }
      }
      for (const campaign of d.campaigns) {
        if (!target && keepCampaignId && campaign.id === keepCampaignId) continue;
        for (const milestone of campaign.milestones) {
          if (milestone === target || !milestone.tasks.includes(taskId)) continue;
          milestone.tasks = milestone.tasks.filter(id => id !== taskId);
          milestone.updatedAt = now;
          campaign.updatedAt = now;
          unlinkedFrom.push({ campaignId: campaign.id, milestoneId: milestone.id });
        }
      }
      return d;
    });

    for (const from of unlinkedFrom) {
      this._appendEvent(projectId, {
        action: 'task_unlinked',
        ...from,
        taskId,
        agent: actor || 'system',
        reason: `Task ${taskId} unlinked from milestone ${from.milestoneId}`,
      });
    }
    if (linked) {
      this._appendEvent(projectId, {
        action: 'task_linked',
        campaignId,
        milestoneId,
        taskId,
        agent: actor || 'system',
        reason: `Task ${taskId} linked to milestone ${milestoneId}`,
      });
    }
    return { linked, unlinkedFrom };
  }

  // --- Progress Tracking ---

  _buildMilestoneTaskMap(projectId, taskManager) {
    if (typeof taskManager?.listTasks !== 'function') return null;
    const tasks = taskManager.listTasks(projectId);
    if (!Array.isArray(tasks)) return null;
    return new Map(tasks.map(t => [t.id, t]));
  }

  /**
   * Check milestone progress by examining linked task statuses.
   * @param {TaskManager} taskManager - the task manager instance
   * @param {Map<string, Object>} [taskMap] - optional preloaded taskId -> task map
   */
  checkMilestoneProgress(projectId, campaignId, milestoneId, taskManager, taskMap = null) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) return null;

    const milestone = campaign.milestones.find(m => m.id === milestoneId);
    if (!milestone) return null;

    const lookup = taskMap || this._buildMilestoneTaskMap(projectId, taskManager);
    let total = 0, done = 0, failed = 0, executing = 0, cancelled = 0;
    for (const taskId of milestone.tasks) {
      const task = lookup ? lookup.get(taskId) : taskManager.getTask(projectId, taskId);
      if (!task) continue;
      total++;
      if (task.status === 'done' || task.status === 'completed') done++;
      else if (task.status === 'failed') failed++;
      else if (task.status === 'cancelled') cancelled++;
      else if (['queued', 'planning', 'executing', 'reviewing'].includes(task.status)) executing++;
    }

    return { total, done, failed, executing, cancelled };
  }

  /**
   * Check if a milestone is complete (at least one task done and all remaining
   * tasks either done or cancelled — cancelled duplicates do not deadlock).
   */
  isMilestoneComplete(projectId, campaignId, milestoneId, taskManager, taskMap = null) {
    const progress = this.checkMilestoneProgress(projectId, campaignId, milestoneId, taskManager, taskMap);
    if (!progress || progress.total === 0) return false;
    return progress.done > 0 && (progress.done + progress.cancelled) === progress.total;
  }

  /**
   * Check if a milestone has unrecoverable failures.
   */
  isMilestoneFailed(projectId, campaignId, milestoneId, taskManager, taskMap = null) {
    const progress = this.checkMilestoneProgress(projectId, campaignId, milestoneId, taskManager, taskMap);
    if (!progress) return false;
    // Failed if all tasks are terminal and some failed
    const allTerminal = (progress.done + progress.failed + progress.cancelled) === progress.total;
    return allTerminal && progress.failed > 0;
  }

  /**
   * Resolve maxParallelMilestones for a campaign: per-campaign override (clamped 1..5),
   * falling back to config.campaigns.maxParallelMilestones (clamped 1..5), else 2.
   */
  _resolveMaxParallelMilestones(campaign) {
    const override = normalizeMaxParallelMilestones(campaign?.maxParallelMilestones);
    if (override !== null) return override;
    const configured = normalizeMaxParallelMilestones(this._config?.campaigns?.maxParallelMilestones);
    return configured !== null ? configured : DEFAULT_PARALLEL_MILESTONES;
  }

  /**
   * Get all explicitly active milestones (by order, then age).
   */
  getActiveMilestones(projectId, campaignId) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign || !Array.isArray(campaign.milestones)) return [];
    return campaign.milestones
      .filter(m => m.status === 'active')
      .sort((a, b) => (a.order - b.order) || (new Date(a.createdAt) - new Date(b.createdAt)));
  }

  /**
   * Get all pending milestones whose blockers are all resolved.
   */
  getUnblockedMilestones(projectId, campaignId) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) return [];
    return this._allUnblockedMilestones(campaign);
  }

  /**
   * Get the first milestone that is active or the first pending milestone with no blockers.
   */
  getActiveMilestone(projectId, campaignId) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) return null;

    // First: return any explicitly active milestone
    const active = campaign.milestones.find(m => m.status === 'active');
    if (active) return active;

    // Second: return first pending milestone whose blockers are all completed/skipped
    return this.getNextUnblockedMilestone(projectId, campaignId);
  }

  /**
   * Get the next pending milestone whose blockers are all resolved.
   */
  getNextUnblockedMilestone(projectId, campaignId) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) return null;
    return this._firstUnblockedMilestone(campaign);
  }

  /** The first pending milestone (by order, then age) whose blockers are all completed or skipped. */
  _firstUnblockedMilestone(campaign) {
    return this._allUnblockedMilestones(campaign)[0] || null;
  }

  /** All pending milestones (by order, then age) whose blockers are all completed or skipped. */
  _allUnblockedMilestones(campaign) {
    if (!campaign || !Array.isArray(campaign.milestones)) return [];
    const activeMilestones = campaign.milestones.filter(m => m.status === 'active');
    if (activeMilestones.some(m => m.exclusiveBranch === true)) {
      return [];
    }
    const completedOrSkipped = new Set(
      campaign.milestones
        .filter(m => m.status === 'completed' || m.status === 'skipped')
        .map(m => m.id)
    );

    // Sort by order, then by creation time
    const pending = campaign.milestones
      .filter(m => m.status === 'pending' && m.approvalState !== 'rejected' && !isBoundaryHeld(m))
      .sort((a, b) => (a.order - b.order) || (new Date(a.createdAt) - new Date(b.createdAt)));

    return pending.filter(ms => {
      if (activeMilestones.length > 0 && ms.exclusiveBranch === true) return false;
      const blockedBy = Array.isArray(ms.blockedBy) ? ms.blockedBy : [];
      return !blockedBy.some(depId => !completedOrSkipped.has(depId));
    });
  }

  /**
   * Find which campaign a task belongs to (by taskId in any milestone).
   */
  findCampaignByTask(projectId, taskId) {
    const data = this.load(projectId);
    for (const campaign of data.campaigns) {
      if (campaign.status !== 'active') continue;
      for (const ms of campaign.milestones) {
        if (ms.tasks.includes(taskId)) return campaign;
      }
    }
    return null;
  }

  /**
   * Find which milestone a task belongs to.
   */
  findMilestoneByTask(projectId, campaignId, taskId) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) return null;
    return campaign.milestones.find(m => m.tasks.includes(taskId)) || null;
  }

  // --- Context Generation ---

  /**
   * Format campaign context for injection into agent prompts.
   * Agents see the big picture when working on campaign tasks.
   */
  formatCampaignContext(projectId, campaignId) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) return null;

    const completed = campaign.milestones.filter(m => m.status === 'completed');
    const activeMilestones = campaign.milestones
      .filter(m => m.status === 'active')
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const pending = campaign.milestones.filter(m => m.status === 'pending');
    const total = campaign.milestones.length;
    const doneCount = completed.length;

    const lines = [
      `=== CAMPAIGN: ${campaign.title} ===`,
      `Goal: ${campaign.doneCriteria || campaign.description}`,
      `Progress: ${doneCount}/${total} milestones complete`,
    ];

    if (campaign.contingency) {
      lines.push(`Contingency: ${campaign.contingency}`);
    }

    if (completed.length > 0) {
      lines.push('', 'Completed:');
      for (const ms of completed) {
        lines.push(`  [x] ${ms.title}`);
      }
    }

    if (activeMilestones.length === 1) {
      const active = activeMilestones[0];
      lines.push('', `Current milestone: ${active.title}`);
      if (active.doneCriteria) lines.push(`  Done when: ${active.doneCriteria}`);
      if (active.contingency) lines.push(`  If blocked: ${active.contingency}`);
    } else if (activeMilestones.length > 1) {
      lines.push('', `Current milestones (${activeMilestones.length} active):`);
      for (const ms of activeMilestones) {
        lines.push(`  [~] ${ms.title}`);
        if (ms.doneCriteria) lines.push(`      Done when: ${ms.doneCriteria}`);
        if (ms.contingency) lines.push(`      If blocked: ${ms.contingency}`);
      }
    }

    const nextUp = pending.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0];
    if (nextUp && !activeMilestones.some(m => m.id === nextUp.id)) {
      const blockerText = nextUp.blockedBy.length > 0
        ? ` (blocked by ${nextUp.blockedBy.join(', ')})`
        : '';
      lines.push(``, `Up next: ${nextUp.title}${blockerText}`);
    }

    lines.push('=== END CAMPAIGN ===');
    return lines.join('\n');
  }

  /**
   * Format campaign summary for CLI display.
   */
  formatCampaignSummary(projectId, campaignId) {
    const campaign = this.getCampaign(projectId, campaignId);
    if (!campaign) return `Campaign not found: ${campaignId}`;

    const total = campaign.milestones.length;
    const done = campaign.milestones.filter(m => m.status === 'completed').length;
    const failed = campaign.milestones.filter(m => m.status === 'failed').length;
    const activeMilestones = campaign.milestones
      .filter(m => m.status === 'active')
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    // Progress bar
    const barLen = 20;
    const filled = total > 0 ? Math.round((done / total) * barLen) : 0;
    const bar = '█'.repeat(filled) + '░'.repeat(barLen - filled);

    const activeLine = activeMilestones.length === 1
      ? `Active: ${activeMilestones[0].title}`
      : activeMilestones.length > 1
        ? `Active (${activeMilestones.length}): ${activeMilestones.map(m => m.title).join(', ')}`
        : null;

    const lines = [
      `**${campaign.title}** [${campaign.status.toUpperCase()}]`,
      `ID: \`${campaign.id}\``,
      `Goal: ${campaign.doneCriteria || campaign.description}`,
      campaign.contingency ? `Contingency: ${campaign.contingency}` : null,
      `Progress: [${bar}] ${done}/${total} milestones${failed > 0 ? ` (${failed} failed)` : ''}`,
      activeLine,
      `Created: ${campaign.createdAt?.split('T')[0]}`,
      campaign.lastReviewAt ? `Last review: ${campaign.lastReviewAt?.split('T')[0]}` : null,
      campaign.nextAction ? `Next action: ${campaign.nextAction}` : null,
    ].filter(Boolean);

    if (campaign.milestones.length > 0) {
      lines.push('', '**Milestones:**');
      const sorted = [...campaign.milestones].sort((a, b) => a.order - b.order);
      for (const ms of sorted) {
        const icon = ms.status === 'completed' ? '[x]' :
                     ms.status === 'failed' ? '[!]' :
                     ms.status === 'active' ? '[~]' :
                     ms.status === 'skipped' ? '[-]' : '[ ]';
        const taskCount = ms.tasks.length > 0 ? ` (${ms.tasks.length} tasks)` : '';
        const blockerText = ms.blockedBy.length > 0 ? ` blocked by: ${ms.blockedBy.join(', ')}` : '';
        lines.push(`${icon} ${ms.title}${taskCount}${blockerText}`);
        if (ms.doneCriteria) lines.push(`    Done when: ${ms.doneCriteria}`);
        if (ms.contingency) lines.push(`    If blocked: ${ms.contingency}`);
      }
    }

    return lines.join('\n');
  }

  /**
   * Format compact campaign list for /campaign command.
   */
  formatCampaignList(projectId) {
    const data = this.load(projectId);
    if (data.campaigns.length === 0) return 'No campaigns.';

    const lines = ['**Campaigns**'];
    for (const c of data.campaigns) {
      const total = c.milestones.length;
      const done = c.milestones.filter(m => m.status === 'completed').length;
      const barLen = 10;
      const filled = total > 0 ? Math.round((done / total) * barLen) : 0;
      const bar = '█'.repeat(filled) + '░'.repeat(barLen - filled);
      const statusTag = c.status === 'active' ? '' : ` [${c.status.toUpperCase()}]`;
      lines.push(`[${bar}] \`${c.id}\` — ${c.title} (${done}/${total})${statusTag}`);
    }
    return lines.join('\n');
  }

  // --- Rendering ---

  _renderCampaignMd(projectId) {
    const data = this.load(projectId);
    if (data.campaigns.length === 0) return;

    const active = data.campaigns.filter(c => c.status === 'active' || c.status === 'paused' || c.status === 'needs_review');
    const queued = data.campaigns.filter(c => c.status === 'queued');
    const completed = data.campaigns.filter(c => c.status === 'completed' || c.status === 'failed');

    const lines = ['# Campaign Progress', '', '*Auto-generated from state.sqlite — do not edit manually.*', ''];

    const renderCampaign = (campaign) => {
      const total = campaign.milestones.length;
      const done = campaign.milestones.filter(m => m.status === 'completed').length;
      const statusIcon = campaign.status === 'completed' ? '[x]' :
                         campaign.status === 'failed' ? '[!]' :
                         campaign.status === 'paused' ? '[=]' :
                         campaign.status === 'queued' ? '[>]' : '[~]';

      const priorityTag = campaign.priority && campaign.priority !== 'normal' ? ` [${campaign.priority}]` : '';
      lines.push(`## ${statusIcon} ${campaign.title}${priorityTag}`);
      let statusLine = `Status: ${campaign.status} | Progress: ${done}/${total} milestones | Created: ${campaign.createdAt?.split('T')[0] || 'unknown'}`;
      if (campaign.completedAt) statusLine += ` | Completed: ${campaign.completedAt.split('T')[0]}`;
      lines.push(statusLine);
      if (campaign.doneCriteria) lines.push(`Goal: ${campaign.doneCriteria}`);
      if (campaign.contingency) lines.push(`Contingency: ${campaign.contingency}`);
      if (campaign.nextAction) lines.push(`Next: ${campaign.nextAction}`);
      if (campaign.closeoutSummary) {
        lines.push('');
        lines.push('**Structured Summary:**');
        if (typeof campaign.closeoutSummary === 'string') {
          lines.push(campaign.closeoutSummary);
        } else {
          const summary = campaign.closeoutSummary;
          lines.push(`Duration: ${summary.duration?.totalMs ? Math.round(summary.duration.totalMs / 60000) : 0} minutes`);
          lines.push(`Milestones: ${summary.outcomeBreakdown?.completed || 0} completed, ${summary.outcomeBreakdown?.failed || 0} failed, ${summary.outcomeBreakdown?.skipped || 0} skipped`);
          lines.push(`Subtasks: ${summary.outcomeBreakdown?.subtasksDone || 0} done, ${summary.outcomeBreakdown?.subtasksFailed || 0} failed`);
          if (summary.learnings && summary.learnings.length > 0) {
            lines.push('');
            lines.push('Learnings:');
            for (const lrn of summary.learnings.slice(0, 5)) {
              lines.push(`- ${lrn.pattern || lrn}`);
            }
          }
        }
      }
      if (campaign.closeoutMarkdown) {
        lines.push('');
        lines.push('---');
        lines.push('');
        lines.push('**Strategic Review (LLM):**');
        lines.push(campaign.closeoutMarkdown);
      }
      lines.push('');

      const sorted = [...campaign.milestones].sort((a, b) => a.order - b.order);
      for (const ms of sorted) {
        const msIcon = ms.status === 'completed' ? '[x]' :
                       ms.status === 'failed' ? '[!]' :
                       ms.status === 'active' ? '[~]' :
                       ms.status === 'skipped' ? '[-]' : '[ ]';
        lines.push(`### ${msIcon} ${ms.title}`);
        let msStatusLine = `Status: ${ms.status}`;
        if (ms.tasks.length > 0) msStatusLine += ` | Tasks: ${ms.tasks.length}`;
        if (ms.blockedBy.length > 0) msStatusLine += ` | Blocked by: ${ms.blockedBy.join(', ')}`;
        lines.push(msStatusLine);
        if (ms.doneCriteria) lines.push(`Done when: ${ms.doneCriteria}`);
        if (ms.contingency) lines.push(`If blocked: ${ms.contingency}`);
        lines.push('');
      }
    };

    if (active.length > 0) {
      for (const campaign of active) renderCampaign(campaign);
    }

    if (queued.length > 0) {
      lines.push('---', '', '# Queued Campaigns', '');
      for (const campaign of queued) renderCampaign(campaign);
    }

    if (completed.length > 0) {
      lines.push('---', '', '# Completed Campaigns', '');
      for (const campaign of completed) renderCampaign(campaign);
    }

    const mdPath = this._campaignsMdPath(projectId);
    try {
      writeFileSync(mdPath, lines.join('\n'));
    } catch (err) {
      log.warn('Failed to write CAMPAIGNS.md', { projectId, path: mdPath, error: err.message });
    }
  }
}
