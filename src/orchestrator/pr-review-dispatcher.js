// src/orchestrator/pr-review-dispatcher.js
// ─────────────────────────────────────────────────────────────────────────────
// PR Workflow Phase 2 — Automated review dispatch
//
// Listens for `pr:opened` events from PrStore. On each event:
//   1. Pick an eligible reviewer agent (role=reviewer, id != PR.author,
//      active, not busy/cooling, not author's own PR)
//   2. Compute the diff: git diff <target>...<source> in projectDir
//   3. Build a review prompt (similar shape to buildAuditPrompt)
//   4. Dispatch via reviewer.send() with a turn limit + timeout
//   5. Parse the response for VERDICT: APPROVED|CHANGES_REQUESTED|COMMENT
//   6. Submit verdict via PrStore.addReview with current sourceBranch HEAD SHA
//
// Design choices (per Phase 2 converged design, deliberation MD section R3):
//   - Direct .send() dispatch matches the strategist pattern (architect.send,
//     researcher.send) — NOT through the campaign/subtask system. The reviewer
//     is invoked as an internal orchestration call, not a discoverable subtask.
//   - Verdict comes from STRUCTURED TEXT response parsing. Matches the existing
//     audit/summary pattern. No new tool surface needed for v1.
//   - Diff is INLINE in the prompt with 24000-char default truncation. Phase 2.5 could
//     switch to tool-call delivery for large diffs.
//   - If no reviewer is available, log warn + post a chat notice. PR stays
//     open; operator can review manually via the existing HTTP endpoints.
//   - Soft-fail at every step. The PR record is the source of truth; a failed
//     review dispatch doesn't corrupt PR state.
// ─────────────────────────────────────────────────────────────────────────────

import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '../logger.js';

const execFileAsync = promisify(execFile);
import { rosterAllowsAgent } from '../roster.js';
import { quotaKeyForAgent, rateLimitBreakerKey, recordProviderTurn } from './agent-interaction.js';
import { PrStore } from '../pr-store.js';
import { isAgentPaused as defaultIsAgentPaused } from './agents.js';
import { resolveSteeringStore } from './steering-store.js';

const log = createLogger('pr-review-dispatcher');

/**
 * Re-validate branch names at the review sink. openPR already validates, but
 * computeDiff/getSourceSha must not shell-interpolate even if a future caller
 * bypasses openPR or loads pre-validation PR JSON.
 * @returns {string|null}
 */
function validatedBranch(name, field) {
  try {
    return PrStore.assertValidBranchName(name, field);
  } catch (err) {
    log.warn('rejected invalid branch name', { field, error: err.message });
    return null;
  }
}

const DEFAULT_REVIEW_MAX_TURNS = 5;
export const DEFAULT_DIFF_BUDGET_CHARS = 24000;
const DEFAULT_REVIEW_TIMEOUT_MS = 5 * 60 * 1000; // 5 min hard cap
const DEFAULT_MAX_ATTEMPTS_PER_REVIEWER = 2;
const DEFAULT_RETRY_BASE_BACKOFF_MS = 60 * 1000; // 1 min base exponential backoff
const DEFAULT_RETRY_MAX_BACKOFF_MS = 15 * 60 * 1000; // 15 min max exponential backoff
const DEFAULT_TIMEOUT_COOLDOWN_MS = 15 * 60 * 1000; // 15 min local PR-timeout cooldown
const DEFAULT_TIMEOUT_STREAK_THRESHOLD = 2; // consecutive timeouts before local cooldown
const DEFAULT_MAX_TRACKED_PRS = 500; // bounded cap for per-PR failure tracking Map

// Verdict markers the reviewer agent must include on the final non-empty line.
const VERDICT_REGEX = /^\s*VERDICT:\s*(APPROVED|CHANGES[\s_-]?REQUESTED|COMMENT)\s*$/i;
const FENCE_OPEN_REGEX = /^\s*(`{3,}|~{3,})(.*)$/;

function normalizeVerdict(rawVerdict) {
  const v = rawVerdict.toUpperCase().replace(/[\s_-]/g, '');
  if (v === 'APPROVED') return 'approved';
  if (v === 'CHANGESREQUESTED') return 'changes-requested';
  // Phase 1.1 enum is 'commented' (past tense); must match PrStore.REVIEW_STATUSES
  return 'commented';
}

/**
 * Parse the reviewer agent's text response for a verdict marker.
 * Only the final non-empty line is accepted (anchored full-line match, ignoring
 * trailing blank lines), matching the contract in buildReviewPrompt.
 * Returns null (fail closed) if the final non-empty line is not a valid verdict
 * marker, sits inside an unclosed fenced code block, or conflicts with an
 * earlier unquoted standalone verdict line. Fenced code blocks, diff lines
 * (+/-), blockquotes (>), and inline backtick spans are ignored during the
 * earlier-line conflict scan.
 * Returns { status, summary } on success, null on failure.
 *
 * Why the regex tolerates "CHANGES REQUESTED" + "CHANGES_REQUESTED" +
 * "CHANGES-REQUESTED": different agents normalize formatting differently
 * (claude tends to use spaces, codex uses underscores). Matching all three
 * avoids the brittle "verbatim VERDICT: CHANGES_REQUESTED required" trap.
 */
export function parseVerdict(responseText) {
  if (!responseText || typeof responseText !== 'string') return null;

  const lines = [];
  const lineRe = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  let lm;
  while ((lm = lineRe.exec(responseText)) !== null) {
    if (lm[0].length === 0) break;
    lines.push({ text: lm[1], start: lm.index });
  }

  let lastIdx = lines.length - 1;
  while (lastIdx >= 0 && lines[lastIdx].text.trim().length === 0) {
    lastIdx -= 1;
  }
  if (lastIdx < 0) return null;

  const lastLine = lines[lastIdx];
  const finalMatch = lastLine.text.match(VERDICT_REGEX);
  if (!finalMatch) return null;
  const finalStatus = normalizeVerdict(finalMatch[1]);

  let activeFence = null;
  for (let i = 0; i < lastIdx; i += 1) {
    const raw = lines[i].text;
    if (activeFence) {
      const closeRe = new RegExp(`^\\s*${activeFence.char}{${activeFence.len},}\\s*$`);
      if (closeRe.test(raw)) activeFence = null;
      continue;
    }
    const fenceOpen = raw.match(FENCE_OPEN_REGEX);
    if (fenceOpen) {
      const char = fenceOpen[1][0];
      const info = fenceOpen[2] || '';
      // CommonMark: backtick fence info strings cannot contain backticks
      // (avoids treating single-line ```inline``` as opening a fence).
      if (char !== '`' || !info.includes('`')) {
        activeFence = { char, len: fenceOpen[1].length };
        continue;
      }
    }
    // Ignore diff lines (+/-), blockquotes (>), and inline backtick spans.
    if (/^\s*[+\->]/.test(raw)) continue;
    const withoutInlineCode = raw.replace(/`[^`]*`/g, '');
    if (withoutInlineCode !== raw) continue;
    const earlierMatch = raw.match(VERDICT_REGEX);
    if (earlierMatch && normalizeVerdict(earlierMatch[1]) !== finalStatus) {
      return null;
    }
  }
  if (activeFence) return null;

  // Summary is everything strictly BEFORE the final matched verdict line.
  const summary = responseText.slice(0, lastLine.start).trim() || '(no summary provided)';
  return { status: finalStatus, summary };
}

/**
 * Run git diff target..source in the project dir; truncate over budget.
 * Returns null on git error (not a repo, branches missing, etc.).
 */
export function computeDiff(projectDir, targetBranch, sourceBranch, budgetChars = DEFAULT_DIFF_BUDGET_CHARS) {
  const target = validatedBranch(targetBranch, 'targetBranch');
  const source = validatedBranch(sourceBranch, 'sourceBranch');
  if (!target || !source) return null;
  try {
    // argv array — never shell. Range is a single git revspec argument.
    const diff = execFileSync(
      'git',
      ['diff', '--no-color', `${target}...${source}`, '--'],
      {
        cwd: projectDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 1024 * 1024 * 4,
      },
    );
    if (diff.length === 0) return '(no changes between branches)';
    if (diff.length > budgetChars) {
      return diff.slice(0, budgetChars) + '\n\n... (diff truncated at ' + budgetChars + ' chars)';
    }
    return diff;
  } catch (err) {
    log.warn('computeDiff failed', { projectDir, targetBranch: target, sourceBranch: source, error: err.message });
    return null;
  }
}

/**
 * Async variant of computeDiff using promisify(execFile).
 * Preserves branch validation, --no-color, maxBuffer, empty marker, and truncation.
 * Returns null on git error.
 */
export async function computeDiffAsync(projectDir, targetBranch, sourceBranch, budgetChars = DEFAULT_DIFF_BUDGET_CHARS) {
  const target = validatedBranch(targetBranch, 'targetBranch');
  const source = validatedBranch(sourceBranch, 'sourceBranch');
  if (!target || !source) return null;
  try {
    // argv array — never shell. Range is a single git revspec argument.
    const { stdout: diff } = await execFileAsync(
      'git',
      ['diff', '--no-color', `${target}...${source}`, '--'],
      {
        cwd: projectDir,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024 * 4,
      },
    );
    if (diff.length === 0) return '(no changes between branches)';
    if (diff.length > budgetChars) {
      return diff.slice(0, budgetChars) + '\n\n... (diff truncated at ' + budgetChars + ' chars)';
    }
    return diff;
  } catch (err) {
    log.warn('computeDiffAsync failed', { projectDir, targetBranch: target, sourceBranch: source, error: err.message });
    return null;
  }
}

const COMMIT_SHA_REGEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/**
 * Validate that a resolved commit SHA is a non-empty 40- or 64-char hex digest.
 * @returns {string|null}
 */
function validateCommitSha(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return COMMIT_SHA_REGEX.test(trimmed) ? trimmed : null;
}

/**
 * Read source branch HEAD SHA for approval-binding. Returns null on git error
 * or if git output is not a valid 40- or 64-char hex commit SHA.
 */
function getSourceSha(projectDir, sourceBranch) {
  const source = validatedBranch(sourceBranch, 'sourceBranch');
  if (!source) return null;
  try {
    const out = execFileSync('git', ['rev-parse', source], {
      cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    const sha = validateCommitSha(out);
    if (!sha) {
      log.warn('getSourceSha returned invalid commit SHA', { projectDir, sourceBranch: source, output: String(out).trim().slice(0, 80) });
    }
    return sha;
  } catch (err) {
    log.warn('getSourceSha failed', { projectDir, sourceBranch: source, error: err.message });
    return null;
  }
}

/**
 * Async variant of getSourceSha using promisify(execFile) for approval-binding.
 * Preserves branch validation and exact SHA validation. Returns null on git error
 * or if git output is not a valid 40- or 64-char hex commit SHA.
 */
export async function getSourceShaAsync(projectDir, sourceBranch) {
  const source = validatedBranch(sourceBranch, 'sourceBranch');
  if (!source) return null;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', source], {
      cwd: projectDir,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 4,
    });
    const sha = validateCommitSha(stdout);
    if (!sha) {
      log.warn('getSourceShaAsync returned invalid commit SHA', { projectDir, sourceBranch: source, output: String(stdout).trim().slice(0, 80) });
    }
    return sha;
  } catch (err) {
    log.warn('getSourceShaAsync failed', { projectDir, sourceBranch: source, error: err.message });
    return null;
  }
}

/**
 * Build the review-mode prompt. Matches buildAuditPrompt's shape:
 * persona (if available) → MODE marker → context → verdict instruction → diff.
 */
export function buildReviewPrompt(reviewerAgent, pr, diff, projectId, steeringBlock = '') {
  const lines = [];
  if (reviewerAgent?.persona) {
    lines.push(reviewerAgent.persona);
    lines.push('---');
  }
  lines.push('MODE: PR REVIEW');
  lines.push(`PR: ${pr.id}`);
  lines.push(`Project: ${projectId}`);
  lines.push(`Branch: ${pr.sourceBranch} → ${pr.targetBranch}`);
  lines.push(`Author: ${pr.author}${pr.authorRole ? ` (${pr.authorRole})` : ''}`);
  if (pr.title) lines.push(`Title: ${pr.title}`);
  if (pr.description) lines.push(`Description: ${pr.description}`);
  if (pr.verificationProof) {
    const vp = pr.verificationProof;
    lines.push('');
    lines.push('--- ATTACHED VERIFICATION PROOF ---');
    lines.push(`Overall Pass: ${vp.overallPass ? 'YES' : 'NO'} | Files Changed: ${vp.filesChanged ?? 'n/a'} | Smoke Import: ${vp.smokeImportPass === undefined ? 'n/a' : (vp.smokeImportPass ? 'PASS' : 'FAIL')}`);
    if (vp.verifyCommand) lines.push(`Verify Command: ${vp.verifyCommand} (${vp.verifyPass ? 'PASS' : 'FAIL'})`);
    if (vp.verifyOutput) lines.push(`Verify Output: ${String(vp.verifyOutput).slice(0, 400)}`);
    lines.push('--- END PROOF ---');
  }
  lines.push('');
  lines.push('Perform a single-pass Two-Axis Review on the diff below:');
  lines.push('[Axis 1: Spec, Done Criteria & Verification]');
  lines.push('- Correctness: does the change actually deliver what the PR title/description and done criteria require?');
  lines.push('- Verification: are tests/checks present, meaningful, and green for the changed behavior?');
  lines.push('[Axis 2: Repo Standards, Safety & Smells]');
  lines.push('- Quality & Conventions: check AGENTS.md / surrounding style, missed edge cases, silent error swallowing, or race conditions.');
  lines.push('- Safety: any destructive operations, secret leaks, unprotected main-branch writes, or governance violations?');
  lines.push('');
  lines.push('On the LAST LINE of your response, output EXACTLY one of:');
  lines.push('  VERDICT: APPROVED');
  lines.push('  VERDICT: CHANGES_REQUESTED');
  lines.push('  VERDICT: COMMENT');
  lines.push('Above that line, write your review summary in 1–3 paragraphs.');
  lines.push('');
  const steeringText = String(steeringBlock || '').trim();
  if (steeringText) {
    lines.push('--- STEERING (binding review criteria) ---');
    lines.push('These operator steering directives are binding review criteria. Do not approve a diff that violates them.');
    lines.push(steeringText);
    lines.push('--- END STEERING ---');
    lines.push('');
  }
  lines.push('--- DIFF ---');
  lines.push(diff || '(diff unavailable)');
  lines.push('--- END DIFF ---');
  return lines.join('\n');
}

function parseAttemptCount(raw, fallback) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, raw);
  if (raw && typeof raw === 'object') {
    if (typeof raw.attempts === 'number' && Number.isFinite(raw.attempts)) return Math.max(0, raw.attempts);
    if (typeof raw.count === 'number' && Number.isFinite(raw.count)) return Math.max(0, raw.count);
  }
  return fallback;
}

/**
 * Eligibility filter for review candidates.
 *
 * Rules:
 *   - id !== PR.author (R1 reviewer != author invariant; addReview enforces too)
 *   - role === 'reviewer' (preferred) or role === 'architect' with 'review' skill
 *   - _status === 'active'  (not inactive/paused/failed)
 *   - not governor
 *   - not busy             (no in-flight cookie)
 *   - not cooling          (circuit-breaker / cooldown)
 *   - project roster & admission checks, pace gate
 *
 * Optional deps fields for rotation/backoff:
 *   - excludeReviewers (Set|Array): reviewer IDs skipped completely.
 *   - deprioritizeReviewers (Set|Map): reviewer IDs tried only after all healthy
 *     eligible candidates across every tier are exhausted. If a Map, values may
 *     be numeric attempt counts (or objects with attempts/count).
 *   - failedAttemptsByReviewer (Map|Object): per-reviewer failure counts used to
 *     deprioritize failing reviewers and order fallback by fewest attempts first
 *     (breaking ties by tier/cross-provider order).
 *
 * When eligible candidates existed but every one was excluded, sets
 * outMeta.allExcluded = true.
 */
export function selectReviewer(deps, projectId, authorId, outMeta = null) {
  const {
    getAgents,
    busyAgents,
    isAgentCoolingDown,
    isAgentPaused,
    stateManager,
    circuitBreaker,
    isPaceAllowed,
    excludeReviewers,
    deprioritizeReviewers,
    failedAttemptsByReviewer,
  } = deps;
  const checkPaused = typeof isAgentPaused === 'function' ? isAgentPaused : defaultIsAgentPaused;
  const excludedSet = excludeReviewers instanceof Set
    ? excludeReviewers
    : (Array.isArray(excludeReviewers) ? new Set(excludeReviewers) : new Set());
  const deprioSetOrMap = (deprioritizeReviewers instanceof Set || deprioritizeReviewers instanceof Map)
    ? deprioritizeReviewers
    : null;
  const hasFailedMap = failedAttemptsByReviewer instanceof Map;
  const hasFailedObj = !hasFailedMap && failedAttemptsByReviewer != null && typeof failedAttemptsByReviewer === 'object';

  const getFailedEntry = (id) => {
    if (hasFailedMap) {
      return failedAttemptsByReviewer.has(id) ? { found: true, value: failedAttemptsByReviewer.get(id) } : { found: false };
    }
    if (hasFailedObj && Object.prototype.hasOwnProperty.call(failedAttemptsByReviewer, id)) {
      return { found: true, value: failedAttemptsByReviewer[id] };
    }
    return { found: false };
  };

  const isDeprioritized = (id) => {
    if (deprioSetOrMap && deprioSetOrMap.has(id)) return true;
    const entry = getFailedEntry(id);
    return entry.found && parseAttemptCount(entry.value, 0) > 0;
  };

  const getAttemptCount = (id) => {
    const entry = getFailedEntry(id);
    if (entry.found) return parseAttemptCount(entry.value, 1);
    if (deprioSetOrMap instanceof Map && deprioSetOrMap.has(id)) {
      return parseAttemptCount(deprioSetOrMap.get(id), 1);
    }
    return 1;
  };

  const agents = getAgents();
  const authorProvider = authorId && agents[authorId] ? agents[authorId].provider : null;
  const projRoster = stateManager?.getProject?.(projectId)?.agents || null;
  let paceDeferredMinSec = Infinity;

  const isEligible = (id, agent) => {
    if (id === authorId) return false;
    if (!agent) return false;
    if (agent._status && agent._status !== 'active') return false;
    if (agent.status === 'inactive' || agent.status === 'failed' || agent.status === 'paused' || agent.paused === true) return false;
    if (checkPaused(id)) return false;
    if (agent.role === 'governor') return false;
    if (stateManager?.isProjectAdmittedForAutonomousWork?.(projectId, Date.now(), quotaKeyForAgent(agent)) === false) return false;
    if (projRoster && !rosterAllowsAgent(projRoster, id, agent, 'reviewer')) return false;
    if (busyAgents && busyAgents.has && busyAgents.has(id)) return false;
    if (isAgentCoolingDown && isAgentCoolingDown(id, projectId)) return false;
    if (circuitBreaker && typeof circuitBreaker.getStateProvider === 'function') {
      const bKey = rateLimitBreakerKey(agent.provider, agent.model);
      if (circuitBreaker.getStateProvider(agent.provider) === 'open') return false;
      if (bKey && bKey !== agent.provider && circuitBreaker.getStateProvider(bKey) === 'open') return false;
    }
    if (typeof isPaceAllowed === 'function') {
      const p = isPaceAllowed(agent.provider, agent.model, { agent });
      if (!p.allowed) {
        if (Number.isFinite(p.nextFreeSec) && p.nextFreeSec < paceDeferredMinSec) paceDeferredMinSec = p.nextFreeSec;
        return false;
      }
    }
    return true;
  };

  const tiers = [
    (id, a) => a.role === 'reviewer' && (!authorProvider || a.provider !== authorProvider),
    (id, a) => a.role === 'reviewer',
    (id, a) => a.role === 'architect' && Array.isArray(a.skills) && a.skills.includes('review') && (!authorProvider || a.provider !== authorProvider),
    (id, a) => a.role === 'architect' && Array.isArray(a.skills) && a.skills.includes('review'),
  ];
  const getTierIndex = (id, agent) => {
    for (let i = 0; i < tiers.length; i++) {
      if (tiers[i](id, agent)) return i;
    }
    return -1;
  };

  const healthyByTier = tiers.map(() => []);
  const deprioritized = [];
  let excludedEligibleCount = 0;

  for (const [id, agent] of Object.entries(agents)) {
    if (!agent) continue;
    const tierIndex = getTierIndex(id, agent);
    if (tierIndex === -1) continue;
    if (!isEligible(id, agent)) continue;
    if (excludedSet.has(id)) {
      excludedEligibleCount++;
      continue;
    }
    if (isDeprioritized(id)) {
      deprioritized.push({ id, agent, tierIndex, attempts: getAttemptCount(id) });
    } else {
      healthyByTier[tierIndex].push({ id, agent });
    }
  }

  for (let i = 0; i < healthyByTier.length; i++) {
    if (healthyByTier[i].length > 0) {
      const { id, agent } = healthyByTier[i][0];
      agent.id ??= id;
      return agent;
    }
  }

  if (deprioritized.length > 0) {
    deprioritized.sort((a, b) => (a.attempts - b.attempts) || (a.tierIndex - b.tierIndex));
    const { id, agent } = deprioritized[0];
    agent.id ??= id;
    return agent;
  }

  if (outMeta) {
    if (excludedEligibleCount > 0) {
      outMeta.allExcluded = true;
    }
    if (Number.isFinite(paceDeferredMinSec)) {
      outMeta.paceDeferred = true;
      outMeta.nextFreeSec = paceDeferredMinSec;
    }
  }
  return null;
}

/**
 * Race two promises: agent send + timeout. Mirrors execution.js's withTimeout
 * pattern. If withTimeout is provided in deps, use it; else local fallback.
 */
function resolveReviewSteeringBlock(projectDir, projectId, pr) {
  if (!projectDir || !projectId) return '';
  try {
    const taskId = Array.isArray(pr?.taskIds) && pr.taskIds.length === 1 ? pr.taskIds[0] : null;
    return resolveSteeringStore(projectDir, projectId).resolveSteeringBlock({
      projectId,
      campaignId: pr?.campaignId || null,
      taskId,
    });
  } catch (err) {
    log.warn('Steering block unavailable for review', { projectId, error: err.message });
    return '';
  }
}

function withTimeoutFallback(promise, ms, agentId) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`review timeout (${ms}ms) for ${agentId}`)), ms
    );
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createPrReviewDispatcher(deps) {
  const {
    getAgents,
    prStore,
    events,
    stateManager,
    addMessage,
    PROJECT_DIR,
    busyAgents,
    isAgentCoolingDown,
    isAgentPaused = defaultIsAgentPaused,
    withTimeout,
    config,
    circuitBreaker = null,
    isPaceAllowed = null,
    recordPaceDispatch = null,
    now = Date.now,
  } = deps;
  const clock = typeof now === 'function' ? now : Date.now;
  const paceRetryCounts = new Map(); // prId -> { sha, count }
  const MAX_PACE_RETRIES = 3;
  const inFlightPrs = new Set();
  const pendingRereviewPrs = new Map();
  const lastReviewedShaByPr = new Map();
  let disposed = false;
  let nextTerminalEpoch = 1;
  // Per-PR terminal generation epoch bumped on clearPrFailureState(prId, { clearAll: true })
  // while a dispatchReview for that PR is in flight.
  const prTerminalEpoch = new Map();
  // Bounded per-(prId, sha, reviewerId) dispatch failure/timeout tracking.
  // Maps prId -> { sha, reviewers: Map<reviewerId, { attempts, lastFailureAt, nextRetryAt, timeoutStreak, lastReason }>, exhausted, exhaustedWarned, shaAttempts, shaNextRetryAt, lastShaReason }.
  const failuresByPr = new Map();
  // Deduplicated per-PR retry timers (unref()'d, cleared on terminal/reset/success/exhaustion).
  // Maps prId -> { timer, dueAt, shaKey }.
  const pendingRetryTimers = new Map();
  // Strictly local per-reviewer PR-timeout cooldown state (never mutates global cooldown/circuit breaker).
  // Maps reviewerId -> { timeoutStreak, cooldownUntil, lastTimeoutAt }.
  const reviewerTimeoutState = new Map();

  const reviewMaxTurns = config?.pr?.reviewMaxTurns || DEFAULT_REVIEW_MAX_TURNS;
  const reviewTimeoutMs = config?.pr?.reviewTimeoutMs || DEFAULT_REVIEW_TIMEOUT_MS;
  const diffBudget = config?.pr?.diffBudgetChars || DEFAULT_DIFF_BUDGET_CHARS;
  const maxAttemptsPerReviewer = Number.isInteger(config?.pr?.maxAttemptsPerReviewer) && config.pr.maxAttemptsPerReviewer >= 1
    ? config.pr.maxAttemptsPerReviewer
    : DEFAULT_MAX_ATTEMPTS_PER_REVIEWER;
  const retryBaseBackoffMs = Number.isFinite(config?.pr?.retryBaseBackoffMs) && config.pr.retryBaseBackoffMs >= 0
    ? config.pr.retryBaseBackoffMs
    : DEFAULT_RETRY_BASE_BACKOFF_MS;
  const configuredMaxBackoffMs = Number.isFinite(config?.pr?.retryMaxBackoffMs) && config.pr.retryMaxBackoffMs >= 0
    ? config.pr.retryMaxBackoffMs
    : DEFAULT_RETRY_MAX_BACKOFF_MS;
  const effectiveMaxBackoffMs = Math.max(configuredMaxBackoffMs, retryBaseBackoffMs);
  const reviewerTimeoutCooldownMs = Number.isFinite(config?.pr?.reviewerTimeoutCooldownMs) && config.pr.reviewerTimeoutCooldownMs >= 0
    ? config.pr.reviewerTimeoutCooldownMs
    : DEFAULT_TIMEOUT_COOLDOWN_MS;
  const timeoutStreakThreshold = Number.isInteger(config?.pr?.timeoutStreakThreshold) && config.pr.timeoutStreakThreshold >= 1
    ? config.pr.timeoutStreakThreshold
    : DEFAULT_TIMEOUT_STREAK_THRESHOLD;
  const maxTrackedPrFailures = Number.isInteger(config?.pr?.maxTrackedPrFailures) && config.pr.maxTrackedPrFailures >= 1
    ? config.pr.maxTrackedPrFailures
    : DEFAULT_MAX_TRACKED_PRS;
  const maxTrackedReviewers = Math.max(100, maxTrackedPrFailures);

  function setReviewerTimeoutState(reviewerId, state) {
    if (reviewerTimeoutState.has(reviewerId)) {
      reviewerTimeoutState.delete(reviewerId);
    }
    reviewerTimeoutState.set(reviewerId, state);
    while (reviewerTimeoutState.size > maxTrackedReviewers) {
      const oldestId = reviewerTimeoutState.keys().next().value;
      if (oldestId === undefined) break;
      reviewerTimeoutState.delete(oldestId);
    }
  }

  function clearReviewerTimeoutState(reviewerId) {
    reviewerTimeoutState.delete(reviewerId);
  }

  function isReviewerInLocalCooldown(reviewerId, nowMs) {
    const state = reviewerTimeoutState.get(reviewerId);
    if (!state || !state.cooldownUntil) return false;
    if (nowMs < state.cooldownUntil) return true;
    // Cooldown expired — reset streak so reviewer gets a clean retry.
    state.cooldownUntil = 0;
    state.timeoutStreak = 0;
    return false;
  }

  function clearRetryTimer(prId) {
    if (!prId) return;
    const entry = pendingRetryTimers.get(prId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingRetryTimers.delete(prId);
  }

  function clearRetryTimers() {
    for (const entry of pendingRetryTimers.values()) {
      clearTimeout(entry.timer);
    }
    pendingRetryTimers.clear();
  }

  function getOrCreatePrFailureRecord(prId, shaKey) {
    let record = failuresByPr.get(prId);
    if (record) {
      failuresByPr.delete(prId);
      if (record.sha !== shaKey) {
        record = {
          sha: shaKey,
          reviewers: new Map(),
          exhausted: false,
          exhaustedWarned: false,
          shaAttempts: 0,
          shaNextRetryAt: 0,
          lastShaReason: null,
        };
      }
      failuresByPr.set(prId, record);
      return record;
    }
    record = {
      sha: shaKey,
      reviewers: new Map(),
      exhausted: false,
      exhaustedWarned: false,
      shaAttempts: 0,
      shaNextRetryAt: 0,
      lastShaReason: null,
    };
    failuresByPr.set(prId, record);
    while (failuresByPr.size > maxTrackedPrFailures) {
      const oldestPrId = failuresByPr.keys().next().value;
      if (oldestPrId === undefined) break;
      failuresByPr.delete(oldestPrId);
      clearRetryTimer(oldestPrId);
    }
    return record;
  }

  function isPrOpenInStore(projectId, prId) {
    if (typeof prStore?.getPR !== 'function') return true;
    const latest = prStore.getPR(projectId, prId);
    return Boolean(latest && latest.status === 'open');
  }

  function isDispatchSuperseded(prId, projectId, entryEpoch, startedOpen = false) {
    if (disposed) return true;
    if ((prTerminalEpoch.get(prId) || 0) !== entryEpoch) return true;
    if (startedOpen && !isPrOpenInStore(projectId, prId)) return true;
    return false;
  }

  function supersededReason() {
    return disposed ? 'disposed' : 'pr_superseded';
  }

  function clearPrFailureState(prId, { clearAll = false } = {}) {
    if (!prId) return;
    clearRetryTimer(prId);
    failuresByPr.delete(prId);
    paceRetryCounts.delete(prId);
    if (clearAll) {
      if (inFlightPrs.has(prId)) {
        prTerminalEpoch.set(prId, nextTerminalEpoch++);
      }
      lastReviewedShaByPr.delete(prId);
      pendingRereviewPrs.delete(prId);
    }
  }

  function recordShaDispatchFailure(prId, shaKey, reason, nowMs) {
    if (disposed || !prId) return false;
    const record = getOrCreatePrFailureRecord(prId, shaKey);
    if (record.exhausted) return false;
    const attempts = (record.shaAttempts || 0) + 1;
    const rawBackoff = retryBaseBackoffMs * (2 ** Math.max(0, attempts - 1));
    const backoffMs = Math.min(effectiveMaxBackoffMs, rawBackoff);
    record.shaAttempts = attempts;
    record.shaNextRetryAt = nowMs + backoffMs;
    record.lastShaReason = reason;
    return attempts < maxAttemptsPerReviewer;
  }

  function getEarliestNextRetryAt(prId, shaKey, nowMs, { includeDue = false } = {}) {
    const record = failuresByPr.get(prId);
    if (!record || record.sha !== shaKey || record.exhausted) return null;
    const isEligibleTime = (ts) => Number.isFinite(ts) && (includeDue ? ts >= nowMs : ts > nowMs);
    let earliest = Infinity;
    for (const entry of record.reviewers.values()) {
      if (!entry || entry.attempts <= 0) continue;
      if (entry.attempts >= maxAttemptsPerReviewer) continue;
      if (isEligibleTime(entry.nextRetryAt) && entry.nextRetryAt < earliest) {
        earliest = entry.nextRetryAt;
      }
    }
    if (Number.isFinite(earliest)) return earliest;
    if (record.shaAttempts > 0 && record.shaAttempts < maxAttemptsPerReviewer && isEligibleTime(record.shaNextRetryAt)) {
      return record.shaNextRetryAt;
    }
    return null;
  }

  function scheduleRetry(pr, shaKey, { delayMs = null, retryAt = null, trigger = null, includeDue = false } = {}) {
    if (disposed || !pr || !pr.id || !pr.projectId) return false;
    if (!isPrOpenInStore(pr.projectId, pr.id)) return false;
    const nowMs = clock();
    const targetAt = Number.isFinite(retryAt)
      ? retryAt
      : (Number.isFinite(delayMs)
        ? nowMs + Math.max(0, delayMs)
        : getEarliestNextRetryAt(pr.id, shaKey, nowMs, { includeDue }));
    if (!Number.isFinite(targetAt)) return false;

    const existing = pendingRetryTimers.get(pr.id);
    if (existing) {
      if (existing.shaKey === shaKey && existing.dueAt <= targetAt) {
        return false;
      }
      clearTimeout(existing.timer);
      pendingRetryTimers.delete(pr.id);
    }

    const boundedDelayMs = Math.max(0, targetAt - nowMs);
    const prId = pr.id;
    const projectId = pr.projectId;
    const timer = setTimeout(() => {
      const current = pendingRetryTimers.get(prId);
      if (current && current.timer === timer) {
        pendingRetryTimers.delete(prId);
      }
      if (disposed) return;
      const latest = prStore?.getPR?.(projectId, prId);
      if (!latest || latest.status !== 'open') return;
      const retryOpts = trigger ? { trigger } : {};
      dispatchReview(latest, retryOpts).catch(err => {
        log.warn('Scheduled PR review retry failed', { prId, error: err.message });
      });
    }, boundedDelayMs);
    if (typeof timer.unref === 'function') timer.unref();
    pendingRetryTimers.set(prId, { timer, dueAt: targetAt, shaKey });
    return true;
  }

  function scheduleNextRetryAfterFailure(pr, shaKey, reason, trigger) {
    if (disposed || !pr || !pr.id || !pr.projectId) return false;
    if (!isPrOpenInStore(pr.projectId, pr.id)) return false;
    const nowMs = clock();
    const nextRetryAt = getEarliestNextRetryAt(pr.id, shaKey, nowMs, { includeDue: true });
    if (Number.isFinite(nextRetryAt)) {
      return scheduleRetry(pr, shaKey, { retryAt: nextRetryAt, trigger });
    }
    if (recordShaDispatchFailure(pr.id, shaKey, reason, nowMs)) {
      return scheduleRetry(pr, shaKey, { trigger, includeDue: true });
    }
    return false;
  }

  function isShaExhausted(prId, shaKey) {
    const record = failuresByPr.get(prId);
    return Boolean(record && record.sha === shaKey && record.exhausted === true);
  }

  function recordDispatchFailure(prId, shaKey, reviewerId, reason, nowMs) {
    if (disposed || !prId || !reviewerId) return;
    const record = getOrCreatePrFailureRecord(prId, shaKey);
    const prev = record.reviewers.get(reviewerId) || {
      attempts: 0,
      lastFailureAt: 0,
      nextRetryAt: 0,
      timeoutStreak: 0,
      lastReason: null,
    };
    const attempts = prev.attempts + 1;
    const isTimeout = reason === 'timeout';
    const timeoutStreak = isTimeout ? prev.timeoutStreak + 1 : 0;
    const rawBackoff = retryBaseBackoffMs * (2 ** Math.max(0, attempts - 1));
    const backoffMs = Math.min(effectiveMaxBackoffMs, rawBackoff);
    record.reviewers.set(reviewerId, {
      attempts,
      lastFailureAt: nowMs,
      nextRetryAt: nowMs + backoffMs,
      timeoutStreak,
      lastReason: reason,
    });

    if (isTimeout) {
      const prevRevState = reviewerTimeoutState.get(reviewerId);
      const baseStreak = prevRevState && (!prevRevState.cooldownUntil || nowMs < prevRevState.cooldownUntil)
        ? prevRevState.timeoutStreak
        : 0;
      const revStreak = baseStreak + 1;
      const cooldownUntil = revStreak >= timeoutStreakThreshold
        ? nowMs + reviewerTimeoutCooldownMs
        : (prevRevState?.cooldownUntil && nowMs < prevRevState.cooldownUntil ? prevRevState.cooldownUntil : 0);
      setReviewerTimeoutState(reviewerId, {
        timeoutStreak: revStreak,
        cooldownUntil,
        lastTimeoutAt: nowMs,
      });
      if (revStreak >= timeoutStreakThreshold) {
        log.warn('Reviewer placed on local PR-timeout cooldown', {
          reviewerId,
          prId,
          timeoutStreak: revStreak,
          cooldownMs: reviewerTimeoutCooldownMs,
          cooldownUntil,
        });
      }
    }
  }

  function buildReviewerFilters(prId, shaKey, nowMs, { force = false } = {}) {
    const excludeReviewers = new Set();
    const deprioritizeReviewers = new Map();
    const failedAttemptsByReviewer = new Map();

    if (!force) {
      for (const [reviewerId] of reviewerTimeoutState) {
        if (isReviewerInLocalCooldown(reviewerId, nowMs)) {
          excludeReviewers.add(reviewerId);
        }
      }
    }

    const record = failuresByPr.get(prId);
    if (record && record.sha === shaKey) {
      for (const [reviewerId, entry] of record.reviewers) {
        if (!entry || entry.attempts <= 0) continue;
        failedAttemptsByReviewer.set(reviewerId, entry.attempts);
        deprioritizeReviewers.set(reviewerId, entry.attempts);
        if (entry.attempts >= maxAttemptsPerReviewer || nowMs < entry.nextRetryAt) {
          excludeReviewers.add(reviewerId);
        }
      }
    }

    return { excludeReviewers, deprioritizeReviewers, failedAttemptsByReviewer };
  }

  function markExhaustedIfAllCapped(pr, shaKey, observedSourceSha) {
    const record = failuresByPr.get(pr.id);
    if (!record || record.sha !== shaKey) return false;

    const cappedReviewers = new Set();
    for (const [reviewerId, entry] of record.reviewers) {
      if (entry && entry.attempts >= maxAttemptsPerReviewer) {
        cappedReviewers.add(reviewerId);
      }
    }
    if (cappedReviewers.size === 0) return false;

    // Omit transient busy/global-cooldown/pace/circuit-breaker/quota-admission filters
    // so a temporarily unavailable peer does not permanently mark this (prId, sha) as exhausted.
    const probeStateManager = stateManager && typeof stateManager.getProject === 'function'
      ? { getProject: (pid) => stateManager.getProject(pid) }
      : null;
    const probe = selectReviewer(
      {
        getAgents,
        isAgentPaused,
        stateManager: probeStateManager,
        excludeReviewers: cappedReviewers,
      },
      pr.projectId,
      pr.author,
      { paceDeferred: false, nextFreeSec: 0, allExcluded: false }
    );
    if (probe) return false;

    record.exhausted = true;
    clearRetryTimer(pr.id);
    if (!record.exhaustedWarned) {
      record.exhaustedWarned = true;
      const attemptsByReviewer = Object.fromEntries(
        [...record.reviewers.entries()].map(([id, entry]) => [id, entry.attempts])
      );
      log.warn('PR review paused — all eligible reviewers exhausted for SHA', {
        prId: pr.id,
        projectId: pr.projectId,
        headSha: observedSourceSha || null,
        shaKey,
        attemptsByReviewer,
        maxAttemptsPerReviewer,
      });
      try {
        addMessage(pr.projectId, '#general', 'System',
          `PR ${pr.id} automatic review paused — all eligible reviewers exhausted for ${(observedSourceSha || shaKey).slice(0, 9)} (new commit or manual re-review required).`,
          'system', {});
      } catch (_) { /* addMessage soft-fail */ }
    }
    return true;
  }

  /**
   * Core dispatch flow. Called from pr:opened / pr:updated subscribers and
   * exposed for direct invocation (smoke tests, manual re-review).
   */
  async function dispatchReview(pr, opts = {}) {
    if (disposed) return { ok: false, reason: 'disposed' };
    if (!pr || !pr.projectId || !pr.id) {
      log.warn('dispatchReview: invalid pr payload', { pr });
      return { ok: false, reason: 'invalid_pr' };
    }
    const projectId = pr.projectId;
    if (stateManager?.isProjectAdmittedForAutonomousWork?.(projectId) === false) return { ok: false, reason: 'project_held' };

    if (inFlightPrs.has(pr.id)) {
      if (opts.trigger === 'update') pendingRereviewPrs.set(pr.id, pr);
      log.info('Skipping review dispatch — review already in flight for PR', { prId: pr.id, projectId });
      return { ok: false, reason: 'review_in_flight' };
    }

    const projectDir = stateManager?.getProject?.(projectId)?.projectDir || PROJECT_DIR;
    let observedSourceSha = null;
    const entryEpoch = prTerminalEpoch.get(pr.id) || 0;
    const startedOpen = typeof prStore?.getPR === 'function'
      ? isPrOpenInStore(projectId, pr.id)
      : false;
    inFlightPrs.add(pr.id);
    try {
      if (opts.force) {
        clearPrFailureState(pr.id);
      }
      // P0-9 / B1: Require an immutable resolved source SHA BEFORE computing diff.
      // Never fall back to mutable pr.sourceBranch as diff target or pr.headSha as observedSourceSha.
      observedSourceSha = await getSourceShaAsync(projectDir, pr.sourceBranch);
      if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
        return { ok: false, reason: supersededReason() };
      }
      if (!observedSourceSha) {
        const failKey = pr.headSha || '__no_sha__';
        if (recordShaDispatchFailure(pr.id, failKey, 'sha_resolution_failed', clock())) {
          scheduleRetry(pr, failKey, { trigger: opts.trigger, includeDue: true });
        }
        log.warn('Source SHA resolution failed; aborting review dispatch', {
          prId: pr.id, projectId, sourceBranch: pr.sourceBranch,
        });
        return { ok: false, reason: 'sha_resolution_failed' };
      }
      let diff = await computeDiffAsync(projectDir, pr.targetBranch, observedSourceSha, diffBudget);
      if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
        return { ok: false, reason: supersededReason() };
      }
      if (diff === null) {
        if (recordShaDispatchFailure(pr.id, observedSourceSha, 'diff_failed', clock())) {
          scheduleRetry(pr, observedSourceSha, { trigger: opts.trigger, includeDue: true });
        }
        log.warn('Diff computation failed; aborting review dispatch', { prId: pr.id });
        return { ok: false, reason: 'diff_failed' };
      }
      if (diff === '(no changes between branches)' || !diff.trim()) {
        log.info('Skipping review dispatch — diff between branches is empty', {
          prId: pr.id, projectId, sourceBranch: pr.sourceBranch, targetBranch: pr.targetBranch,
        });
        return { ok: false, reason: 'empty_diff' };
      }

      if (!opts.force && observedSourceSha && lastReviewedShaByPr.get(pr.id) === observedSourceSha) {
        clearRetryTimer(pr.id);
        log.info('Skipping review dispatch — head SHA already reviewed', {
          prId: pr.id, projectId, headSha: observedSourceSha,
        });
        return { ok: false, reason: 'already_reviewed_sha' };
      }

      const shaKey = observedSourceSha || '__no_sha__';
      const existingFailure = failuresByPr.get(pr.id);
      if (existingFailure && observedSourceSha && existingFailure.sha !== observedSourceSha) {
        clearPrFailureState(pr.id);
      }
      const existingTimer = pendingRetryTimers.get(pr.id);
      if (existingTimer && observedSourceSha && existingTimer.shaKey !== observedSourceSha) {
        clearRetryTimer(pr.id);
      }
      if (!opts.force && isShaExhausted(pr.id, shaKey)) {
        clearRetryTimer(pr.id);
        log.info('Skipping review dispatch — all eligible reviewers exhausted for SHA', {
          prId: pr.id, projectId, headSha: observedSourceSha,
        });
        return { ok: false, reason: 'reviewers_exhausted', allExcluded: true };
      }

      log.info('Dispatching review', { prId: pr.id, projectId, author: pr.author, headSha: observedSourceSha });

      const nowMs = clock();
      const {
        excludeReviewers,
        deprioritizeReviewers,
        failedAttemptsByReviewer,
      } = buildReviewerFilters(pr.id, shaKey, nowMs, { force: Boolean(opts.force) });

      const selectMeta = { paceDeferred: false, nextFreeSec: 0, allExcluded: false };
      const reviewer = selectReviewer(
        {
          getAgents,
          busyAgents,
          isAgentCoolingDown,
          isAgentPaused,
          stateManager,
          circuitBreaker,
          isPaceAllowed,
          excludeReviewers,
          deprioritizeReviewers,
          failedAttemptsByReviewer,
        },
        projectId,
        pr.author,
        selectMeta
      );
      if (!reviewer) {
        if (selectMeta.paceDeferred) {
          const prevRetry = paceRetryCounts.get(pr.id);
          const retries = (prevRetry && prevRetry.sha === observedSourceSha) ? prevRetry.count : 0;
          if (retries < MAX_PACE_RETRIES) {
            paceRetryCounts.set(pr.id, { sha: observedSourceSha, count: retries + 1 });
            const delayMs = Math.min(300_000, Math.max(30_000, (selectMeta.nextFreeSec || 60) * 1000));
            log.info('PR review deferred by pace gate — scheduling bounded retry', {
              prId: pr.id, projectId, retry: retries + 1, delayMs,
            });
            try {
              addMessage(projectId, '#general', 'System',
                `PR ${pr.id} review deferred by pace gate — retrying in ${Math.round(delayMs / 1000)}s (attempt ${retries + 1}/${MAX_PACE_RETRIES}).`,
                'system', {});
            } catch (_) { /* soft-fail */ }
            scheduleRetry(pr, shaKey, { delayMs, trigger: opts.trigger });
          }
          return { ok: false, reason: 'pace_limited', nextFreeSec: selectMeta.nextFreeSec };
        }
        if (selectMeta.allExcluded) {
          if (markExhaustedIfAllCapped(pr, shaKey, observedSourceSha)) {
            return { ok: false, reason: 'reviewers_exhausted', allExcluded: true };
          }
          const nextRetryAt = getEarliestNextRetryAt(pr.id, shaKey, clock(), { includeDue: false });
          if (Number.isFinite(nextRetryAt)) {
            scheduleRetry(pr, shaKey, { retryAt: nextRetryAt, trigger: opts.trigger });
          } else if (recordShaDispatchFailure(pr.id, shaKey, 'reviewers_backed_off', clock())) {
            scheduleRetry(pr, shaKey, { trigger: opts.trigger, includeDue: true });
          }
          log.info('PR review dispatch skipped — all eligible reviewers are backed off, cooling down, or capped', {
            prId: pr.id, projectId, author: pr.author, headSha: observedSourceSha,
          });
          return { ok: false, reason: 'reviewers_backed_off', allExcluded: true };
        }
        log.warn('No eligible reviewer agent for PR', { prId: pr.id, projectId, author: pr.author });
        try {
          addMessage(projectId, '#general', 'System',
            `PR ${pr.id} opened — no reviewer agent available (operator review required).`,
            'system', {});
        } catch (_) { /* addMessage soft-fail */ }
        return { ok: false, reason: 'no_reviewer' };
      }
      paceRetryCounts.delete(pr.id);

    const prompt = buildReviewPrompt(reviewer, pr, diff, projectId, resolveReviewSteeringBlock(projectDir, projectId, pr));
    log.info('Reviewer selected', { prId: pr.id, reviewerId: reviewer.id, reviewerName: reviewer.name ?? null, diffLen: diff.length });

    if (stateManager?.isProjectAdmittedForAutonomousWork?.(projectId, Date.now(), quotaKeyForAgent(reviewer)) === false) {
      return { ok: false, reason: 'project_held' };
    }
    const race = withTimeout || withTimeoutFallback;
    if (typeof recordPaceDispatch === 'function') {
      recordPaceDispatch(reviewer.provider, reviewer.model, reviewer);
    }

    const markReviewerBusy = (agentId) => {
      if (!busyAgents || !agentId) return null;
      if (typeof busyAgents.add === 'function') { busyAgents.add(agentId); return null; }
      if (typeof busyAgents.checkout === 'function') return busyAgents.checkout(agentId, { type: 'reviewing' }) || null;
      return null;
    };
    const unmarkReviewerBusy = (agentId, expectedToken = null) => {
      if (!busyAgents || !agentId) return;
      if (typeof busyAgents.delete === 'function') busyAgents.delete(agentId);
      else if (typeof busyAgents.checkin === 'function') busyAgents.checkin(agentId, expectedToken);
    };

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, reviewTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    let rawResponse;
    const reviewToken = markReviewerBusy(reviewer.id);
    try {
      rawResponse = await race(
        reviewer.send(prompt, projectDir, { maxTurns: reviewMaxTurns, signal: controller.signal }),
        reviewTimeoutMs,
        reviewer.id,
      );
    } catch (err) {
      const isTimeout = timedOut || controller.signal.aborted || /timeout/i.test(err?.message || '');
      if (isTimeout) controller.abort();
      const reason = isTimeout ? 'timeout' : 'send_failed';
      if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
        log.info('Skipping failure recording and retry scheduling — PR superseded or dispatcher disposed while review was in flight', {
          prId: pr.id, reviewer: reviewer.id, disposed, reason,
        });
        return { ok: false, reason: supersededReason() };
      }
      recordDispatchFailure(pr.id, shaKey, reviewer.id, reason, clock());
      if (!markExhaustedIfAllCapped(pr, shaKey, observedSourceSha)) {
        scheduleNextRetryAfterFailure(pr, shaKey, reason, opts.trigger);
      }
      log.error('Reviewer dispatch failed', { prId: pr.id, reviewer: reviewer.id, error: err.message, timedOut: isTimeout });
      return { ok: false, reason, error: err.message };
    } finally {
      clearTimeout(timer);
      unmarkReviewerBusy(reviewer.id, reviewToken);
    }
    if (timedOut && typeof rawResponse === 'undefined') {
      if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
        return { ok: false, reason: supersededReason() };
      }
      recordDispatchFailure(pr.id, shaKey, reviewer.id, 'timeout', clock());
      if (!markExhaustedIfAllCapped(pr, shaKey, observedSourceSha)) {
        scheduleNextRetryAfterFailure(pr, shaKey, 'timeout', opts.trigger);
      }
      return { ok: false, reason: 'timeout' };
    }
    clearReviewerTimeoutState(reviewer.id);

    recordProviderTurn(stateManager, reviewer, rawResponse);
    if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
      log.info('Discarding in-flight review response — PR superseded or dispatcher disposed', {
        prId: pr.id, reviewer: reviewer.id, disposed,
      });
      return { ok: false, reason: supersededReason() };
    }
    // Normalize response → string (matches commit 0df374f8 + d950e914 pattern)
    const text = typeof rawResponse === 'string' ? rawResponse
      : (rawResponse?.text != null ? String(rawResponse.text)
                                   : (rawResponse == null ? '' : String(rawResponse)));

    const parsed = parseVerdict(text);
    if (!parsed) {
      log.error('Reviewer response missing VERDICT marker', {
        prId: pr.id, reviewer: reviewer.id, responseLen: text.length,
        tail: text.slice(-200),
      });
      // Persist a 'commented' review with the raw text so operator can see what happened.
      // (Phase 1.1 enum is 'commented'; previously this used 'comment' which threw.)
      try {
        prStore.addReview(projectId, pr.id, {
          reviewer: reviewer.id,
          status: 'commented',
          summary: text.slice(0, 2000) + (text.length > 2000 ? '\n... (truncated)' : ''),
          approvedSourceSha: null,
        });
      } catch (e) {
        log.warn('Fallback commented-review write failed', { prId: pr.id, error: e.message });
      }
      recordDispatchFailure(pr.id, shaKey, reviewer.id, 'parse_failed', clock());
      if (!markExhaustedIfAllCapped(pr, shaKey, observedSourceSha)) {
        scheduleNextRetryAfterFailure(pr, shaKey, 'parse_failed', opts.trigger);
      }
      return { ok: false, reason: 'parse_failed' };
    }

    // P0-9 / B1 & B2: Verify live source branch HEAD resolves and matches observedSourceSha
    // after reviewer.send() completes. Never fall back to prStore.headSha or a post-review SHA.
    const liveBranchSha = await getSourceShaAsync(projectDir, pr.sourceBranch);
    if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
      log.info('Discarding post-review result — PR superseded or dispatcher disposed during SHA verification', {
        prId: pr.id, reviewer: reviewer.id, disposed,
      });
      return { ok: false, reason: supersededReason() };
    }
    if (!liveBranchSha) {
      const shortObs = observedSourceSha.slice(0, 9);
      log.warn('Discarding review status transition — could not verify live source branch SHA after review', {
        prId: pr.id, reviewer: reviewer.id, observedSourceSha, verdict: parsed.status,
      });
      try {
        prStore.addReview(projectId, pr.id, {
          reviewer: reviewer.id,
          status: 'commented',
          summary: `[Unverified review for ${shortObs}; source branch SHA could not be verified post-review]\n${parsed.summary}`,
          approvedSourceSha: null,
        });
      } catch (verifyErr) {
        log.warn('Unverified review comment write failed', { prId: pr.id, error: verifyErr.message });
      }
      return { ok: false, reason: 'sha_verification_failed', observedSourceSha, currentTipSha: null };
    }
    if (liveBranchSha !== observedSourceSha) {
      const shortObs = observedSourceSha.slice(0, 9);
      const shortCur = liveBranchSha.slice(0, 9);
      log.info('Discarding stale review status transition — branch head advanced during review', {
        prId: pr.id, reviewer: reviewer.id, observedSourceSha, currentTipSha: liveBranchSha, verdict: parsed.status,
      });
      try {
        prStore.addReview(projectId, pr.id, {
          reviewer: reviewer.id,
          status: 'commented',
          summary: `[Stale review for ${shortObs}; branch advanced to ${shortCur}]\n${parsed.summary}`,
          approvedSourceSha: null,
        });
      } catch (staleErr) {
        log.warn('Stale review comment write failed', { prId: pr.id, error: staleErr.message });
      }
      return { ok: false, reason: 'stale_review', observedSourceSha, currentTipSha: liveBranchSha };
    }

    // Bind approval strictly to the exact SHA that was diffed, reviewed, and re-verified post-await.
    const sourceSha = parsed.status === 'approved' ? observedSourceSha : null;

    try {
      const updated = prStore.addReview(projectId, pr.id, {
        reviewer: reviewer.id,
        status: parsed.status,
        summary: parsed.summary,
        approvedSourceSha: sourceSha,
      });
      if (observedSourceSha) lastReviewedShaByPr.set(pr.id, observedSourceSha);
      clearPrFailureState(pr.id);
      log.info('Review submitted', {
        prId: pr.id, reviewer: reviewer.id, status: parsed.status,
        approvedSourceSha: sourceSha, newPrStatus: updated.status,
      });
      try {
        addMessage(projectId, '#general', 'System',
          `PR ${pr.id} reviewed by @${reviewer.id}: ${parsed.status}` +
          (parsed.status === 'approved' && pr.requiresOperatorApproval
            ? ' (awaiting operator merge)' : ''),
          'system', {});
      } catch (_) { /* addMessage soft-fail */ }
      return { ok: true, prStatus: updated.status, reviewerId: reviewer.id, verdict: parsed.status };
    } catch (err) {
      log.error('addReview failed', { prId: pr.id, reviewer: reviewer.id, error: err.message });
      return { ok: false, reason: 'addReview_failed', error: err.message };
    }
    } finally {
      let handedOff = false;
      try {
        if (!isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
          const queued = pendingRereviewPrs.get(pr.id);
          if (queued) {
            pendingRereviewPrs.delete(pr.id);
            const latest = prStore?.getPR?.(projectId, pr.id) || queued;
            const latestSha = latest?.headSha || await getSourceShaAsync(projectDir, latest.sourceBranch) || null;
            const freshLatest = prStore?.getPR?.(projectId, pr.id) || latest;
            const isTerminal = !freshLatest || freshLatest.status === 'merged' || freshLatest.status === 'closed';
            if (!isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)
              && !isTerminal
              && (!latestSha || (latestSha !== observedSourceSha && lastReviewedShaByPr.get(pr.id) !== latestSha))) {
              inFlightPrs.delete(pr.id);
              prTerminalEpoch.delete(pr.id);
              handedOff = true;
              dispatchReview(freshLatest, { trigger: 'update' }).catch(err => {
                log.error('dispatchReview queued re-review error', { prId: pr?.id, error: err.message });
              });
            }
          }
        }
      } finally {
        if (!handedOff) {
          inFlightPrs.delete(pr.id);
          prTerminalEpoch.delete(pr.id);
        }
      }
    }
  }

  // Subscribe to pr:opened, pr:updated, pr:merged, and pr:closed — fire-and-forget so PrStore writes don't block.
  let eventHandlers = null;
  if (events?.on) {
    const onPrOpened = (pr) => {
      if (disposed) return;
      dispatchReview(pr, { trigger: 'open' }).catch(err => {
        log.error('dispatchReview async error', { prId: pr?.id, error: err.message });
      });
    };
    const onPrUpdated = (pr) => {
      if (disposed) return;
      if (!pr || pr.status !== 'open' || pr.headChanged === false) return;
      const incomingSha = pr.newHeadSha || pr.headSha || null;
      if (incomingSha) {
        const existing = failuresByPr.get(pr.id);
        const existingTimer = pendingRetryTimers.get(pr.id);
        if ((existing && existing.sha !== incomingSha) || (existingTimer && existingTimer.shaKey !== incomingSha)) {
          clearPrFailureState(pr.id);
        }
      }
      dispatchReview(pr, { trigger: 'update' }).catch(err => {
        log.error('dispatchReview async update error', { prId: pr?.id, error: err.message });
      });
    };
    const onPrMerged = (pr) => {
      clearPrFailureState(pr?.id, { clearAll: true });
    };
    const onPrClosed = (pr) => {
      clearPrFailureState(pr?.id, { clearAll: true });
    };
    events.on('pr:opened', onPrOpened);
    events.on('pr:updated', onPrUpdated);
    events.on('pr:merged', onPrMerged);
    events.on('pr:closed', onPrClosed);
    eventHandlers = { onPrOpened, onPrUpdated, onPrMerged, onPrClosed };
    log.info('PR review dispatcher subscribed to pr:opened, pr:updated, pr:merged, and pr:closed');
  }

  function dispose() {
    disposed = true;
    clearRetryTimers();
    pendingRereviewPrs.clear();
    const off = typeof events?.off === 'function'
      ? events.off.bind(events)
      : (typeof events?.removeListener === 'function' ? events.removeListener.bind(events) : null);
    if (off && eventHandlers) {
      off('pr:opened', eventHandlers.onPrOpened);
      off('pr:updated', eventHandlers.onPrUpdated);
      off('pr:merged', eventHandlers.onPrMerged);
      off('pr:closed', eventHandlers.onPrClosed);
      eventHandlers = null;
    }
  }

  return { dispatchReview, clearRetryTimers, dispose };
}
