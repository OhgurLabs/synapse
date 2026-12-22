// Milestone auto-approver — the orchestrator's automatic call into
// CampaignManager.autoApproveMilestone().
//
// Whenever a gate enters `waiting_approval` (or its evidence is re-recorded
// while it waits), this module projects the milestone's recorded evidence
// into the shape auto-approval-policy.js evaluates and calls the manager's
// policy path. The policy decides; this module only supplies inputs and
// announces the outcome:
//
//   - a gate that did not opt in (autoApproveOnEvidence !== true) is left
//     entirely to the operator path — nothing is evaluated or recorded;
//   - an opted-in gate is evaluated ONCE per approval request and evidence
//     revision; a hold is durable on the milestone (approvalPolicyDecision)
//     and in the project event log (approval_auto_hold), a grant carries the
//     policy audit record (approvalPolicy);
//   - every input is taken from what the milestone RECORDS. Nothing is
//     inferred from titles, roles or prompts: a missing or stale proof holds.
//
// Evidence sources (all fail-closed):
//   requiredAnchors      deterministic check anchors declared on the gate
//   independent-review   the Tier-1 checker proof — always required; every
//                        proof counts only for the approval request it was
//                        recorded against
//   workers              every agent that worked on an implementing subtask of
//                        the gate's tasks AND of every upstream gate's tasks
//                        (transitive blockedBy): the checker must differ from
//                        all of them (agent AND instance), which is what makes
//                        self-review / self-promotion hold.
//   source tip           proofs must be bound to the commit the campaign
//                        branch is actually at; anything else holds.
//
// The work itself can hold a gate before any proof is read (`evidence.hold`):
// a linked task or milestone that cannot be read, finished work nobody is
// attributed with, implementing work still in flight, or no implementing work
// at all.

import { createHash } from 'node:crypto';
import { createLogger } from '../logger.js';
import { subtaskReviewVerdict } from './lifecycle.js';
import { resolveCommitSha } from './git-branches.js';
import { AUTO_APPROVAL_PRINCIPAL, HIGH_BLAST_CLASSES, LOW_BLAST_CLASSES } from '../auto-approval-policy.js';
import { INDEPENDENT_REVIEW_ANCHOR } from '../campaigns.js';

const log = createLogger('milestone-auto-approver');

// An implementing subtask in one of these states has not finished: the gate's work is in flight.
const IN_FLIGHT_SUBTASK_STATUSES = new Set(['queued', 'claimed', 'executing']);

/** Canonical digest over the selected anchor proofs. */
export function computeMilestoneAnchorSetSha256(anchors = []) {
  const normalized = anchors
    .map(a => ({ anchorId: a.anchorId, outcome: a.outcome, boundSha: a.boundSha, reportSha256: a.reportSha256, instanceId: a.instanceId }))
    .sort((a, b) => a.anchorId.localeCompare(b.anchorId));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

const taskRef = (ref) => (typeof ref === 'string' ? ref : ref?.taskId ?? ref?.id) || null;

/**
 * Every task record a gate's independence is judged over: the gate's own tasks plus those of every
 * milestone it transitively depends on, so a builder whose task belongs to an upstream gate is a
 * known worker at the review gate. A reference that cannot be read is reported, never dropped.
 * Pure: no clock, no I/O beyond `lookupTask`.
 *
 * @returns {{ tasks: object[], unresolved: string[] }}
 */
export function collectGateWork(campaign, milestone, lookupTask) {
  const byId = new Map((campaign?.milestones || []).map(m => [m.id, m]));
  const milestoneIds = [];
  const visited = new Set();
  const unresolved = [];
  const visit = (id) => {
    if (!id || visited.has(id)) return;
    visited.add(id);
    const ms = byId.get(id);
    if (!ms) { unresolved.push(`milestone ${id}`); return; }
    for (const dep of ms.blockedBy || []) visit(dep);
    milestoneIds.push(id);
  };
  visit(milestone?.id);
  const taskIds = new Set();
  for (const id of milestoneIds) {
    for (const ref of [...(byId.get(id)?.tasks || []), ...(byId.get(id)?.taskIds || [])]) {
      const taskId = taskRef(ref);
      if (taskId) taskIds.add(taskId);
    }
  }
  const tasks = [];
  for (const taskId of taskIds) {
    let task = null;
    try { task = lookupTask(taskId); } catch { task = null; }
    if (!task) unresolved.push(`task ${taskId}`);
    else tasks.push(task);
  }
  return { tasks, unresolved };
}



function subtaskClaimants(st) {
  const out = [];
  if (Array.isArray(st?.workerHistory)) {
    for (const id of st.workerHistory) {
      if (typeof id === 'string' && id.trim() && !out.includes(id)) out.push(id);
    }
  }
  if (typeof st?.assignee === 'string' && st.assignee.trim() && st.status !== 'queued' && !out.includes(st.assignee)) {
    out.push(st.assignee);
  }
  return out;
}

/** The fail-closed verdict on the work behind a gate, or null when every linked task is complete and attributed. */
function workHold(unresolved, tasks) {
  if (unresolved.length) return { code: 'WORK_UNRESOLVED', detail: `linked work cannot be read: ${unresolved.join(', ')}` };
  if (!tasks.length) return { code: 'WORK_INCOMPLETE', detail: 'no implementing work is recorded behind this gate' };
  const unattributed = [];
  const inFlight = [];
  let implementing = 0;
  for (const task of tasks) {
    if (task.status !== 'done') {
      inFlight.push(task.id);
    }
    const implSubtasks = (Array.isArray(task?.subtasks) ? task.subtasks : [])
      .filter(st => st && subtaskReviewVerdict(st) === null);
    if (!implSubtasks.length) {
      if (task.status === 'done') unattributed.push(task.id);
      else if (!inFlight.includes(task.id)) inFlight.push(task.id);
      continue;
    }
    for (const st of implSubtasks) {
      implementing++;
      const ref = `${task.id}/${st.id}`;
      if (IN_FLIGHT_SUBTASK_STATUSES.has(st.status) || !['done', 'failed', 'cancelled'].includes(st.status)) inFlight.push(ref);
      const hasWorker = subtaskClaimants(st).length > 0;
      if (st.status === 'done' && !hasWorker) unattributed.push(ref);
      else if ((st.status === 'failed' || st.status === 'cancelled') && (st.startedAt || st.claimedAt) && !hasWorker) unattributed.push(ref);
    }
  }
  if (unattributed.length) return { code: 'WORKER_UNATTRIBUTED', detail: `finished work nobody is attributed with: ${unattributed.join(', ')}` };
  if (inFlight.length) return { code: 'WORK_INCOMPLETE', detail: `implementing work is not finished: ${inFlight.join(', ')}` };
  if (!implementing) return { code: 'WORK_INCOMPLETE', detail: 'no implementing work is recorded behind this gate' };
  return null;
}

/**
 * Project a milestone's recorded evidence into the policy's `evidence` input.
 * Pure: no clock, no I/O. Only proofs recorded for the milestone's CURRENT
 * approval request exist as far as this function is concerned.
 *
 * @param {object} milestone
 * @param {object[]} tasks        full task records of the gate and its upstream gates (subtasks included)
 * @param {string[]} [unresolved] references that could not be read (see collectGateWork)
 * @returns {object} evidence for evaluateAutoApprovalPolicy()
 */
export function projectMilestoneEvidence(milestone, tasks = [], unresolved = []) {
  const requestId = milestone?.approvalRequestId ?? null;
  const proofs = (Array.isArray(milestone?.evidence?.proofs) ? milestone.evidence.proofs : [])
    .filter(p => p?.requestId === requestId);
  const declared = Array.isArray(milestone?.requiredAnchors) ? milestone.requiredAnchors : [];
  const requiredAnchors = [...declared, INDEPENDENT_REVIEW_ANCHOR];

  const forAnchor = (anchorId) => proofs.filter(p => p.anchorId === anchorId);
  const checkAnchors = declared.map(anchorId => {
    const proofsForAnchor = forAnchor(anchorId);
    // Exactly one proof per anchor: a missing OR duplicated proof is not a pass.
    const proof = proofsForAnchor.length === 1 ? proofsForAnchor[0] : null;
    return { anchorId, outcome: proof?.outcome ?? 'missing', boundSha: proof?.boundSha ?? null, reportSha256: proof?.reportSha256 ?? null, instanceId: proof?.instanceId ?? null };
  });
  const checkerProofs = forAnchor(INDEPENDENT_REVIEW_ANCHOR);
  const checkerProof = checkerProofs.length === 1 ? checkerProofs[0] : null;
  const checker = checkerProof
    ? {
      agentId: checkerProof.agentId, instanceId: checkerProof.instanceId,
      verdict: checkerProof.outcome === 'passed' ? 'passed' : 'failed',
      boundSha: checkerProof.boundSha, reportSha256: checkerProof.reportSha256,
      freshContext: checkerProof.freshContext === true,
    }
    : null;
  // The policy requires EVERY required anchor (the review included) to carry
  // exactly one proof, so the checker is an anchor like any other.
  const reviewAnchor = checkerProof
    ? { anchorId: INDEPENDENT_REVIEW_ANCHOR, outcome: checkerProof.outcome, boundSha: checkerProof.boundSha, reportSha256: checkerProof.reportSha256, instanceId: checkerProof.instanceId }
    : { anchorId: INDEPENDENT_REVIEW_ANCHOR, outcome: 'missing', boundSha: null, reportSha256: null, instanceId: null };
  const anchors = [...checkAnchors, reviewAnchor];
  // One source tree for every proof: the SHA every required proof binds to, or null.
  const bound = [...checkAnchors.map(a => a.boundSha), checker?.boundSha ?? null];
  const finalSha = bound.length && bound.every(sha => sha === bound[0]) ? bound[0] : null;
  const allPassed = declared.length > 0 && checkAnchors.every(a => a.outcome === 'passed') && checker?.verdict === 'passed';
  const verdict = !declared.length ? 'no-anchors' : !proofs.length ? 'no-evidence' : allPassed ? 'passed' : 'failed';

  // Workers: everyone who ever claimed an implementing subtask, even if later requeued,
  // retried, escalated, or terminalized.
  const workerAgentIds = [];
  const workerInstanceIds = [];
  for (const task of tasks) {
    for (const st of (Array.isArray(task?.subtasks) ? task.subtasks : [])) {
      if (!st || subtaskReviewVerdict(st) !== null) continue;
      for (const agentId of subtaskClaimants(st)) {
        if (workerAgentIds.includes(agentId)) continue;
        workerAgentIds.push(agentId);
        workerInstanceIds.push(`${task.id}/${st.id}`);
      }
    }
  }
  return {
    verdict, finalSha, requiredAnchors, anchors,
    anchorSetSha256: computeMilestoneAnchorSetSha256(anchors),
    checker, workerAgentIds, workerInstanceIds,
    hold: workHold(unresolved, tasks),
    // A gate with no implementing subtask is not PROVEN workerless; the policy holds it.
    workerlessGraph: false,
  };
}

/**
 * Bind a passing evidence bundle to the commit the source tree is actually at.
 * `tip` is that commit (40-hex) or null when it cannot be resolved; either way
 * anything but an exact match with the proofs' SHA holds.
 */
export function bindSourceTip(evidence, tip) {
  if (evidence.hold || evidence.verdict !== 'passed' || !evidence.finalSha) return evidence;
  if (typeof tip !== 'string' || !/^[0-9a-f]{40}$/.test(tip)) {
    return { ...evidence, hold: { code: 'SOURCE_TIP_UNRESOLVED', detail: 'the commit the proofs must be bound to (the campaign branch tip) cannot be resolved' } };
  }
  if (tip !== evidence.finalSha) {
    return { ...evidence, hold: { code: 'SOURCE_TIP_MISMATCH', detail: `proofs are bound to ${evidence.finalSha}, the source tip is ${tip}` } };
  }
  return evidence;
}

/** The commit the campaign's work is on: its own branch when it has one, else the project's base branch. */
function campaignSourceTipResolver({ campaignManager, stateManager }) {
  if (typeof stateManager?.getProject !== 'function') return () => null;
  return (projectId, campaignId) => {
    const project = stateManager.getProject(projectId);
    const repoConfig = stateManager.getProjectRepoConfig?.(projectId) ?? null;
    if (!project?.projectDir || repoConfig?.mode === 'none') return null;
    const branch = campaignManager?.getCampaign?.(projectId, campaignId)?.branch || repoConfig?.branch || 'main';
    return resolveCommitSha(project.projectDir, repoConfig, branch);
  };
}

/** Whether a gate is eligible for the policy path at all (opted in AND explicitly classified). */
export function gateEligibleForPolicy(milestone) {
  return milestone?.autoApproveOnEvidence === true
    && (LOW_BLAST_CLASSES.includes(milestone.blastClass) || HIGH_BLAST_CLASSES.includes(milestone.blastClass));
}

/**
 * @param {object} deps
 * @param {object} deps.campaignManager  getCampaign / listCampaigns / autoApproveMilestone
 * @param {object} deps.taskManager      getTask (full records)
 * @param {object} deps.stateManager     listProjects (startup scan); also names the project tree for the source tip
 * @param {object} [deps.events]         EventBus; receives approval:auto_approved / approval:auto_held
 * @param {object} [deps.config]         config.campaigns.autoApproveOnEvidence (default on)
 * @param {function} [deps.resolveSourceTip]  (projectId, campaignId, milestoneId) => 40-hex commit or null;
 *   defaults to the campaign branch tip of the project's repository
 */
export function createMilestoneAutoApprover({ campaignManager, taskManager, stateManager, events = null, config = null, resolveSourceTip = null }) {
  const enabled = config?.campaigns?.autoApproveOnEvidence !== false;
  const sourceTip = typeof resolveSourceTip === 'function' ? resolveSourceTip : campaignSourceTipResolver({ campaignManager, stateManager });
  const inFlight = new Set();
  const rerun = new Set();     // keys asked to evaluate again while one was in flight

  /**
   * Evaluate one gate. Resolves to { skipped } when nothing was decided, or
   * to the manager's { autoApproved, code, detail }.
   */
  async function evaluate(projectId, campaignId, milestoneId) {
    if (!enabled) return { skipped: 'disabled' };
    const key = `${projectId}\u0000${campaignId}\u0000${milestoneId}`;
    if (inFlight.has(key)) { rerun.add(key); return { skipped: 'in-flight' }; }
    inFlight.add(key);
    try {
      const campaign = campaignManager?.getCampaign?.(projectId, campaignId);
      const milestone = campaign?.milestones?.find(m => m.id === milestoneId);
      if (!milestone) return { skipped: 'missing' };
      if (milestone.status !== 'waiting_approval' || milestone.approvalState !== 'pending') return { skipped: 'not-pending' };
      if (!gateEligibleForPolicy(milestone)) return { skipped: 'not-requested' };
      // Once per request + evidence revision: a hold stands until new evidence
      // is recorded; a grant is final (the gate is no longer pending).
      const decision = milestone.approvalPolicyDecision;
      if (decision && decision.requestId === milestone.approvalRequestId
          && decision.evidenceRevision === (milestone.evidence?.revision || 0)) return { skipped: 'already-decided' };

      const work = collectGateWork(campaign, milestone, (taskId) => taskManager?.getTask(projectId, taskId));
      const evidence = bindSourceTip(projectMilestoneEvidence(milestone, work.tasks, work.unresolved), sourceTip(projectId, campaignId, milestone));
      const result = campaignManager.autoApproveMilestone(projectId, campaignId, milestoneId, evidence, AUTO_APPROVAL_PRINCIPAL);
      const outcome = { projectId, campaignId, milestoneId, blastClass: milestone.blastClass ?? null, ...result };
      log[result.autoApproved ? 'info' : 'warn'](
        result.autoApproved ? 'Milestone auto-approved by policy' : 'Milestone auto-approval held by policy', outcome);
      if (events) await events.emit(result.autoApproved ? 'approval:auto_approved' : 'approval:auto_held', outcome);
      return result;
    } catch (err) {
      log.error('Milestone auto-approval evaluation failed', { projectId, campaignId, milestoneId, error: err.message });
      return { skipped: 'error', error: err.message };
    } finally {
      inFlight.delete(key);
    }
  }

  /**
   * Evaluate one gate; a request that lands while another evaluation of the
   * same gate is in flight is answered by re-reading the gate once that
   * evaluation ends, so evidence recorded in that window is never lost.
   */
  async function evaluateWhenSettled(projectId, campaignId, milestoneId) {
    const key = `${projectId}\u0000${campaignId}\u0000${milestoneId}`;
    let result = await evaluate(projectId, campaignId, milestoneId);
    while (rerun.delete(key)) result = await evaluate(projectId, campaignId, milestoneId);
    return result;
  }

  /** Gates already waiting when the orchestrator started (or after a restart). */
  async function scan() {
    if (!enabled || typeof stateManager?.listProjects !== 'function') return [];
    const out = [];
    for (const project of stateManager.listProjects()) {
      const projectId = project?.id ?? project;
      let campaigns;
      try { campaigns = campaignManager.listCampaigns(projectId); } catch { continue; }
      for (const campaign of campaigns || []) {
        for (const milestone of campaign.milestones || []) {
          if (milestone.status === 'waiting_approval' && gateEligibleForPolicy(milestone)) out.push(evaluate(projectId, campaign.id, milestone.id));
        }
      }
    }
    return Promise.all(out);
  }

  return { evaluate: evaluateWhenSettled, scan, isEnabled: () => enabled };
}
