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

import { execFileSync } from 'child_process';
import { createLogger } from '../logger.js';
import { rosterAllowsAgent } from '../roster.js';
import { quotaKeyForAgent, rateLimitBreakerKey, recordProviderTurn } from './agent-interaction.js';
import { PrStore } from '../pr-store.js';
import { isAgentPaused as defaultIsAgentPaused } from './agents.js';
import { SteeringStore } from './steering-store.js';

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

// Verdict markers the reviewer agent must include at the end of their response.
const VERDICT_REGEX = /VERDICT:\s*(APPROVED|CHANGES[\s_-]?REQUESTED|COMMENT)/i;

function normalizeVerdict(rawVerdict) {
  const v = rawVerdict.toUpperCase().replace(/[\s_-]/g, '');
  if (v === 'APPROVED') return 'approved';
  if (v === 'CHANGESREQUESTED') return 'changes-requested';
  // Phase 1.1 enum is 'commented' (past tense); must match PrStore.REVIEW_STATUSES
  return 'commented';
}

/**
 * Parse the reviewer agent's text response for a verdict marker.
 * Returns { status, summary } on success, null on failure.
 *
 * Why the regex tolerates "CHANGES REQUESTED" + "CHANGES_REQUESTED" +
 * "CHANGES-REQUESTED": different agents normalize formatting differently
 * (claude tends to use spaces, codex uses underscores). Matching all three
 * avoids the brittle "verbatim VERDICT: CHANGES_REQUESTED required" trap.
 */
export function parseVerdict(responseText) {
  if (!responseText || typeof responseText !== 'string') return null;
  const match = responseText.match(VERDICT_REGEX);
  if (!match) return null;
  const status = normalizeVerdict(match[1]);
  // Summary is everything BEFORE the verdict line — strip trailing whitespace.
  const summary = responseText.slice(0, match.index).trim() || '(no summary provided)';
  return { status, summary };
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
 * Read source branch HEAD SHA for approval-binding. Returns null on git error.
 */
function getSourceSha(projectDir, sourceBranch) {
  const source = validatedBranch(sourceBranch, 'sourceBranch');
  if (!source) return null;
  try {
    return execFileSync('git', ['rev-parse', source], {
      cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (err) {
    log.warn('getSourceSha failed', { projectDir, sourceBranch: source, error: err.message });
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

/**
 * Eligibility filter for review candidates.
 *
 * Rules:
 *   - id !== PR.author (R1 reviewer != author invariant; addReview enforces too)
 *   - role === 'reviewer'   (dedicated reviewer-role agents only for v1)
 *   - _status === 'active'  (not inactive)
 *   - not busy             (no in-flight cookie)
 *   - not cooling          (circuit-breaker / cooldown)
 *
 * Returns the FIRST matching agent (stable selection — no rotation logic yet;
 * adding rotation is straightforward when we observe reviewer pile-up).
 */
export function selectReviewer(deps, projectId, authorId, outMeta = null) {
  const { getAgents, busyAgents, isAgentCoolingDown, isAgentPaused, stateManager, circuitBreaker, isPaceAllowed } = deps;
  const checkPaused = typeof isAgentPaused === 'function' ? isAgentPaused : defaultIsAgentPaused;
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
  for (const pred of tiers) {
    for (const [id, agent] of Object.entries(agents)) {
      if (!isEligible(id, agent)) continue;
      if (!pred(id, agent)) continue;
      agent.id ??= id;
      return agent;
    }
  }
  if (outMeta && Number.isFinite(paceDeferredMinSec)) {
    outMeta.paceDeferred = true;
    outMeta.nextFreeSec = paceDeferredMinSec;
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
    return new SteeringStore(projectDir, projectId).resolveSteeringBlock({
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
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(
      () => reject(new Error(`review timeout (${ms}ms) for ${agentId}`)), ms
    )),
  ]);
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
  } = deps;
  const paceRetryCounts = new Map(); // prId -> { sha, count }
  const MAX_PACE_RETRIES = 3;
  const inFlightPrs = new Set();
  const pendingRereviewPrs = new Map();
  const lastReviewedShaByPr = new Map();

  const reviewMaxTurns = config?.pr?.reviewMaxTurns || DEFAULT_REVIEW_MAX_TURNS;
  const reviewTimeoutMs = config?.pr?.reviewTimeoutMs || DEFAULT_REVIEW_TIMEOUT_MS;
  const diffBudget = config?.pr?.diffBudgetChars || DEFAULT_DIFF_BUDGET_CHARS;

  /**
   * Core dispatch flow. Called from pr:opened / pr:updated subscribers and
   * exposed for direct invocation (smoke tests, manual re-review).
   */
  async function dispatchReview(pr, opts = {}) {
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
    // B1: Snapshot exact source SHA BEFORE computing diff, and diff against that pinned SHA
    // so a concurrent branch integration cannot mix code between diff and approval binding.
    let observedSourceSha = getSourceSha(projectDir, pr.sourceBranch);
    const diffTargetRef = observedSourceSha || pr.sourceBranch;
    let diff = computeDiff(projectDir, pr.targetBranch, diffTargetRef, diffBudget);
    if (diff === null) {
      log.warn('Diff computation failed; aborting review dispatch', { prId: pr.id });
      return { ok: false, reason: 'diff_failed' };
    }
    if (!observedSourceSha) {
      observedSourceSha = pr.headSha || null;
    }
    if (diff === '(no changes between branches)' || !diff.trim()) {
      log.info('Skipping review dispatch — diff between branches is empty', {
        prId: pr.id, projectId, sourceBranch: pr.sourceBranch, targetBranch: pr.targetBranch,
      });
      return { ok: false, reason: 'empty_diff' };
    }

    if (!opts.force && observedSourceSha && lastReviewedShaByPr.get(pr.id) === observedSourceSha) {
      log.info('Skipping review dispatch — head SHA already reviewed', {
        prId: pr.id, projectId, headSha: observedSourceSha,
      });
      return { ok: false, reason: 'already_reviewed_sha' };
    }

    inFlightPrs.add(pr.id);
    try {
      log.info('Dispatching review', { prId: pr.id, projectId, author: pr.author, headSha: observedSourceSha });

      const selectMeta = { paceDeferred: false, nextFreeSec: 0 };
      const reviewer = selectReviewer(
        { getAgents, busyAgents, isAgentCoolingDown, isAgentPaused, stateManager, circuitBreaker, isPaceAllowed },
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
            const timer = setTimeout(() => {
              const latest = prStore.getPR(projectId, pr.id);
              if (latest && latest.status === 'open') {
                dispatchReview(latest, opts).catch(err => log.warn('Deferred PR review retry failed', { prId: pr.id, error: err.message }));
              }
            }, delayMs);
            if (typeof timer.unref === 'function') timer.unref();
          }
          return { ok: false, reason: 'pace_limited', nextFreeSec: selectMeta.nextFreeSec };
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
      log.error('Reviewer dispatch failed', { prId: pr.id, reviewer: reviewer.id, error: err.message, timedOut: isTimeout });
      return { ok: false, reason: isTimeout ? 'timeout' : 'send_failed', error: err.message };
    } finally {
      clearTimeout(timer);
      unmarkReviewerBusy(reviewer.id, reviewToken);
    }
    if (timedOut && typeof rawResponse === 'undefined') {
      return { ok: false, reason: 'timeout' };
    }

    recordProviderTurn(stateManager, reviewer, rawResponse);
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
      return { ok: false, reason: 'parse_failed' };
    }

    // B1 & B2: Verify source branch HEAD did NOT advance while reviewer.send() was in flight.
    // Never bind approval of an older diff onto a newer unreviewed commit, and never let a stale
    // CHANGES_REQUESTED overwrite 'open' and strand queued re-reviews.
    const latestPrState = prStore?.getPR?.(projectId, pr.id) || null;
    const liveBranchSha = getSourceSha(projectDir, pr.sourceBranch);
    const currentTipSha = liveBranchSha || latestPrState?.headSha || null;
    if (observedSourceSha && currentTipSha && currentTipSha !== observedSourceSha) {
      const shortObs = observedSourceSha.slice(0, 9);
      const shortCur = currentTipSha.slice(0, 9);
      log.info('Discarding stale review status transition — branch head advanced during review', {
        prId: pr.id, reviewer: reviewer.id, observedSourceSha, currentTipSha, verdict: parsed.status,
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
      return { ok: false, reason: 'stale_review', observedSourceSha, currentTipSha };
    }

    // Bind approval strictly to the exact SHA that was diffed & reviewed (never a fresh post-await read).
    const sourceSha = parsed.status === 'approved'
      ? (observedSourceSha || currentTipSha || null)
      : null;

    try {
      const updated = prStore.addReview(projectId, pr.id, {
        reviewer: reviewer.id,
        status: parsed.status,
        summary: parsed.summary,
        approvedSourceSha: sourceSha,
      });
      if (observedSourceSha) lastReviewedShaByPr.set(pr.id, observedSourceSha);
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
      inFlightPrs.delete(pr.id);
      const queued = pendingRereviewPrs.get(pr.id);
      if (queued) {
        pendingRereviewPrs.delete(pr.id);
        const latest = prStore?.getPR?.(projectId, pr.id) || queued;
        const latestSha = latest?.headSha || getSourceSha(projectDir, latest.sourceBranch) || null;
        const isTerminal = !latest || latest.status === 'merged' || latest.status === 'closed';
        if (!isTerminal && (!latestSha || (latestSha !== observedSourceSha && lastReviewedShaByPr.get(pr.id) !== latestSha))) {
          dispatchReview(latest, { trigger: 'update' }).catch(err => {
            log.error('dispatchReview queued re-review error', { prId: pr?.id, error: err.message });
          });
        }
      }
    }
  }

  // Subscribe to pr:opened and pr:updated — fire-and-forget so PrStore writes don't block.
  if (events?.on) {
    events.on('pr:opened', (pr) => {
      dispatchReview(pr, { trigger: 'open' }).catch(err => {
        log.error('dispatchReview async error', { prId: pr?.id, error: err.message });
      });
    });
    events.on('pr:updated', (pr) => {
      if (!pr || pr.status !== 'open' || pr.headChanged === false) return;
      dispatchReview(pr, { trigger: 'update' }).catch(err => {
        log.error('dispatchReview async update error', { prId: pr?.id, error: err.message });
      });
    });
    log.info('PR review dispatcher subscribed to pr:opened and pr:updated');
  }

  return { dispatchReview };
}
