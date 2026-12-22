// test/unit/milestone-auto-approver.test.js
// Orchestrator wiring for evidence-based milestone auto-approval, through the
// real CampaignManager + TaskManager and the real auto-approval policy.
//
//   (i)  low-blast gate + recorded deterministic anchor + independent Tier-1
//        review (fresh, bound to the same SHA, not a worker) → AUTO-APPROVED,
//        campaign resumes, durable policy audit record
//   (ii) fail-closed holds, each recorded on the milestone + in the event log:
//        high blast, protected target, missing evidence, stale SHA, failed
//        anchor, self-review (checker == worker), non-fresh checker,
//        undeclared anchors
//   (iii) gates that did not opt in are never evaluated; a hold stands until
//         new evidence is recorded; the approval-requested event triggers it.
//
// Run: node test/unit/milestone-auto-approver.test.js

import { strict as assert } from 'assert';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { CampaignManager, INDEPENDENT_REVIEW_ANCHOR } from '../../src/campaigns.js';
import { StateManager } from '../../src/state.js';
import { TaskManager } from '../../src/tasks.js';
import { AUTO_APPROVAL_POLICY_ID, AUTO_APPROVAL_PRINCIPAL } from '../../src/auto-approval-policy.js';
import {
  createMilestoneAutoApprover, gateEligibleForPolicy, projectMilestoneEvidence, computeMilestoneAnchorSetSha256, collectGateWork,
} from '../../src/orchestrator/milestone-auto-approver.js';

process.env.SYNAPSE_LOG_LEVEL = 'error';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; console.log(`  ✗ ${name}: ${err.message}`); if (err.stack) console.log('    ' + err.stack.split('\n').slice(1, 3).join('\n    ')); }
}

console.log('test/unit/milestone-auto-approver.test.js');

const PROJECT_ID = 'gate-project';
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const digest = (ch) => ch.repeat(64);

function setup({ sourceTip = () => SHA } = {}) {
  const testDir = mkdtempSync(join(tmpdir(), 'milestone-auto-approver-'));
  const stateManager = new StateManager(testDir);
  stateManager.init();
  stateManager.createProject(PROJECT_ID, { displayName: 'Gate project' });
  const campaignManager = new CampaignManager(stateManager);
  const taskManager = new TaskManager(stateManager);
  const emitted = [];
  const handlers = new Map();
  // The same two subscriptions orchestrator.js installs.
  const events = {
    on(event, handler) { handlers.set(event, handler); },
    async emit(event, data) { emitted.push({ event, data }); },
  };
  const approver = createMilestoneAutoApprover({ campaignManager, taskManager, stateManager, events, resolveSourceTip: sourceTip });
  const cleanup = () => rmSync(testDir, { recursive: true, force: true });
  const campaignEvents = () => readFileSync(join(stateManager.projectsDir, PROJECT_ID, 'campaign-events.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { campaignManager, taskManager, stateManager, events, handlers, emitted, approver, cleanup, campaignEvents };
}

/** A gate with one implementing task whose subtasks were done by `worker`. */
function gatedGate(ctx, { blastClass = 'tests', autoApproveOnEvidence = true, protectedTarget = false, requiredAnchors = ['deterministic-verify'], worker = 'worker-a' } = {}) {
  const { campaignManager, taskManager } = ctx;
  const campaign = campaignManager.createCampaign(PROJECT_ID, { title: 'Gated', description: 'd' });
  const task = taskManager.createTask(PROJECT_ID, 'general', { title: 'Implement', type: 'task' });
  taskManager.addSubtasks(PROJECT_ID, task.id, [{ text: 'Write the code' }]);
  const sub = taskManager.getTask(PROJECT_ID, task.id).subtasks[0];
  taskManager.claimSubtask(PROJECT_ID, task.id, sub.id, worker);
  for (const status of ['executing', 'done']) {
    taskManager.updateSubtask(PROJECT_ID, task.id, sub.id, { status }, 'system');
  }
  for (const status of ['executing', 'reviewing', 'done']) {
    taskManager.updateTaskStatus(PROJECT_ID, task.id, status, 'system', 'done');
  }
  campaignManager.addMilestone(PROJECT_ID, campaign.id, {
    title: 'Build gate', requireApproval: true, blastClass, autoApproveOnEvidence, protectedTarget, requiredAnchors, tasks: [task.id],
  });
  const milestone = campaignManager.getCampaign(PROJECT_ID, campaign.id).milestones[0];
  campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'activate', 'system');
  return { campaign, milestone: milestoneOf(ctx, campaign, milestone), task };
}
const milestoneOf = (ctx, campaign, milestone) =>
  ctx.campaignManager.getCampaign(PROJECT_ID, campaign.id).milestones.find(m => m.id === milestone.id);
const campaignOf = (ctx, campaign) => ctx.campaignManager.getCampaign(PROJECT_ID, campaign.id);
const taskSubId = (ctx, milestone) => ctx.taskManager.getTask(PROJECT_ID, milestone.tasks[0]).subtasks[0].id;

/** Record green evidence: the declared anchor + the independent review, all bound to `sha`. */
function recordGreen(ctx, campaign, milestone, { sha = SHA, checker = 'reviewer-b', fresh = true, anchorOutcome = 'passed', anchor = 'deterministic-verify', omit = [] } = {}) {
  const proofs = [];
  if (!omit.includes('anchor')) {
    proofs.push(ctx.campaignManager.recordMilestoneEvidence(PROJECT_ID, campaign.id, milestone.id, {
      anchorId: anchor, outcome: anchorOutcome, finalSha: sha, agentId: 'runner', instanceId: 'run-1', reportSha256: digest('1'), freshContext: false,
    }));
  }
  if (!omit.includes('checker')) {
    proofs.push(ctx.campaignManager.recordMilestoneEvidence(PROJECT_ID, campaign.id, milestone.id, {
      anchorId: INDEPENDENT_REVIEW_ANCHOR, outcome: 'passed', finalSha: sha, agentId: checker, instanceId: `${checker}/session-1`, reportSha256: digest('2'), freshContext: fresh,
    }));
  }
  return proofs;
}

/** A task with ONE implementing subtask finished by `worker` (claimed, executed, done). */
function doneTask(ctx, worker, title = 'Implement') {
  const task = ctx.taskManager.createTask(PROJECT_ID, 'general', { title, type: 'task' });
  ctx.taskManager.addSubtasks(PROJECT_ID, task.id, [{ text: 'Write the code' }]);
  const sub = ctx.taskManager.getTask(PROJECT_ID, task.id).subtasks[0];
  ctx.taskManager.claimSubtask(PROJECT_ID, task.id, sub.id, worker);
  for (const status of ['executing', 'done']) ctx.taskManager.updateSubtask(PROJECT_ID, task.id, sub.id, { status }, 'system');
  for (const status of ['executing', 'reviewing', 'done']) ctx.taskManager.updateTaskStatus(PROJECT_ID, task.id, status, 'system', 'done');
  return task;
}

/** Rewrite persisted gate state the way no API can: directly, between the request and the decision. */
const mutateMilestone = (ctx, campaign, milestone, mutate) => ctx.campaignManager._saveWithRetry(PROJECT_ID, (d) => {
  mutate(d.campaigns.find(c => c.id === campaign.id).milestones.find(m => m.id === milestone.id));
  return d;
});

// --- Pure projection ------------------------------------------------------

await test('projection: no declared anchors, no evidence, or mixed SHAs never yields a passing verdict', () => {
  const none = projectMilestoneEvidence({ requiredAnchors: null }, []);
  assert.equal(none.verdict, 'no-anchors');
  assert.equal(none.finalSha, null);
  const empty = projectMilestoneEvidence({ requiredAnchors: ['x'] }, []);
  assert.equal(empty.verdict, 'no-evidence');
  assert.deepEqual(empty.requiredAnchors, ['x', INDEPENDENT_REVIEW_ANCHOR]);
  assert.equal(gateEligibleForPolicy({ autoApproveOnEvidence: true, blastClass: 'made-up' }), false);
  assert.equal(gateEligibleForPolicy({ autoApproveOnEvidence: false, blastClass: 'tests' }), false);
  assert.equal(gateEligibleForPolicy({ autoApproveOnEvidence: true, blastClass: 'tests' }), true);
});

await test('projection: a duplicated anchor proof is not a pass; workers come from done non-review subtasks', () => {
  const proof = (anchorId, extra = {}) => ({ anchorId, requestId: 'req-1', outcome: 'passed', boundSha: SHA, agentId: 'r', instanceId: 'r/1', reportSha256: digest('3'), freshContext: true, ...extra });
  const milestone = { approvalRequestId: 'req-1', requiredAnchors: ['x'], evidence: { proofs: [proof('x'), proof('x', { instanceId: 'r/2' }), proof(INDEPENDENT_REVIEW_ANCHOR)] } };
  const tasks = [{ id: 't', status: 'done', subtasks: [
    { id: 's1', status: 'done', assignee: 'worker-a' },
    { id: 's2', status: 'done', assignee: 'worker-a' },
    { id: 's3', status: 'done', assignee: 'reviewer-b', suggestedRole: 'reviewer', verdict: 'approved' },
    { id: 's4', status: 'executing', assignee: 'worker-c' },
  ] }];
  const evidence = projectMilestoneEvidence(milestone, tasks);
  assert.equal(evidence.anchors[0].outcome, 'missing');
  assert.equal(evidence.verdict, 'failed');
  // Everyone who worked on an implementing subtask counts, finished or not; a review subtask never does.
  assert.deepEqual(evidence.workerAgentIds, ['worker-a', 'worker-c']);
  assert.deepEqual(evidence.workerInstanceIds, ['t/s1', 't/s4']);
  assert.equal(evidence.checker.verdict, 'passed');
  // ...and work still in flight holds the gate before any proof is read.
  assert.equal(evidence.hold.code, 'WORK_INCOMPLETE');
  assert.match(evidence.hold.detail, /t\/s4/);
  assert.match(evidence.anchorSetSha256, /^[0-9a-f]{64}$/);
  assert.equal(evidence.anchorSetSha256, computeMilestoneAnchorSetSha256(evidence.anchors));
});

await test('projection: a proof only exists for the approval request it was recorded against', () => {
  const proof = (anchorId, requestId) => ({ anchorId, requestId, outcome: 'passed', boundSha: SHA, agentId: 'r', instanceId: 'r/1', reportSha256: digest('3'), freshContext: true });
  const milestone = { approvalRequestId: 'req-2', requiredAnchors: ['x'], evidence: { proofs: [proof('x', 'req-1'), proof(INDEPENDENT_REVIEW_ANCHOR, 'req-1')] } };
  assert.equal(projectMilestoneEvidence(milestone, []).verdict, 'no-evidence');
});

// --- Fail-closed holds ----------------------------------------------------

await test('hold: high blast is never auto-approved, even with green evidence', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx, { blastClass: 'production_deploy' });
    // Gate entry already evaluated and held once (no evidence yet).
    await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    recordGreen(ctx, campaign, milestone);
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.autoApproved, false);
    assert.equal(result.code, 'HIGH_BLAST_REQUIRES_OPERATOR');
    const ms = milestoneOf(ctx, campaign, milestone);
    assert.equal(ms.status, 'waiting_approval');
    assert.equal(ms.approvalState, 'pending');
    assert.equal(ms.approvalPolicyDecision.code, 'HIGH_BLAST_REQUIRES_OPERATOR');
    assert.equal(ms.approvalPolicyDecision.protectedTarget, false);
    assert.equal(campaignOf(ctx, campaign).status, 'awaiting_approval');
    assert.ok(ctx.campaignEvents().some(e => e.action === 'approval_auto_hold' && e.code === 'HIGH_BLAST_REQUIRES_OPERATOR'));
  } finally { ctx.cleanup(); }
});

await test('hold: a protected target (publish / merge / self-promotion) needs an operator', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx, { protectedTarget: true });
    await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    recordGreen(ctx, campaign, milestone);
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.code, 'PROTECTED_TARGET_REQUIRES_OPERATOR');
    assert.equal(milestoneOf(ctx, campaign, milestone).approvalPolicyDecision.protectedTarget, true);
    assert.equal(milestoneOf(ctx, campaign, milestone).approvalState, 'pending');
  } finally { ctx.cleanup(); }
});

await test('hold: missing evidence holds once per request and the hold is durable', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx);
    const first = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(first.autoApproved, false);
    assert.equal(first.code, 'VERDICT_NOT_PASSED');
    assert.equal(milestoneOf(ctx, campaign, milestone).approvalPolicyDecision.evidenceRevision, 0);
    const again = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(again.skipped, 'already-decided');
    assert.equal(ctx.campaignEvents().filter(e => e.action === 'approval_auto_hold').length, 1);
  } finally { ctx.cleanup(); }
});

await test('hold: a checker bound to a different SHA than the anchor is stale', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx);
    await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    recordGreen(ctx, campaign, milestone, { omit: ['checker'] });
    ctx.campaignManager.recordMilestoneEvidence(PROJECT_ID, campaign.id, milestone.id, {
      anchorId: INDEPENDENT_REVIEW_ANCHOR, outcome: 'passed', finalSha: OTHER_SHA, agentId: 'reviewer-b', instanceId: 'reviewer-b/1', reportSha256: digest('2'), freshContext: true,
    });
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.autoApproved, false);
    // The projection refuses to name a final SHA the proofs disagree on; either way the gate is held.
    assert.ok(['FINAL_SHA_MISSING', 'CHECKER_STALE'].includes(result.code), result.code);
  } finally { ctx.cleanup(); }
});

await test('hold: a failed deterministic anchor holds', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx);
    await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    recordGreen(ctx, campaign, milestone, { anchorOutcome: 'failed' });
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.ok(['VERDICT_NOT_PASSED', 'ANCHOR_NOT_PASSED'].includes(result.code), result.code);
    assert.equal(milestoneOf(ctx, campaign, milestone).approvalState, 'pending');
  } finally { ctx.cleanup(); }
});

await test('hold: self-review — the checker also implemented the work', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx);
    await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    recordGreen(ctx, campaign, milestone, { checker: 'worker-a' });
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.autoApproved, false);
    assert.equal(result.code, 'CHECKER_NOT_INDEPENDENT');
    assert.match(milestoneOf(ctx, campaign, milestone).approvalPolicyDecision.detail, /also implemented/);
    assert.equal(milestoneOf(ctx, campaign, milestone).approvalState, 'pending');
  } finally { ctx.cleanup(); }
});

await test('hold: a reviewer that shares the worker instance is not independent either', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx);
    await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    ctx.campaignManager.recordMilestoneEvidence(PROJECT_ID, campaign.id, milestone.id, {
      anchorId: 'deterministic-verify', outcome: 'passed', finalSha: SHA, agentId: 'runner', instanceId: 'run-1', reportSha256: digest('1'), freshContext: false,
    });
    ctx.campaignManager.recordMilestoneEvidence(PROJECT_ID, campaign.id, milestone.id, {
      anchorId: INDEPENDENT_REVIEW_ANCHOR, outcome: 'passed', finalSha: SHA, agentId: 'reviewer-b', instanceId: `${milestone.tasks[0]}/${taskSubId(ctx, milestone)}`, reportSha256: digest('2'), freshContext: true,
    });
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.code, 'CHECKER_NOT_INDEPENDENT');
    assert.match(milestoneOf(ctx, campaign, milestone).approvalPolicyDecision.detail, /instance/);
  } finally { ctx.cleanup(); }
});
await test('hold: a review that did not run in a fresh context is not a Tier-1 review', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx);
    await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    recordGreen(ctx, campaign, milestone, { fresh: false });
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.code, 'CHECKER_NOT_FRESH');
  } finally { ctx.cleanup(); }
});

await test('hold: evidence recorded against an older tree cannot approve the current one', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx);
    await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    recordGreen(ctx, campaign, milestone, { omit: ['checker'] });
    ctx.campaignManager.recordMilestoneEvidence(PROJECT_ID, campaign.id, milestone.id, {
      anchorId: INDEPENDENT_REVIEW_ANCHOR, outcome: 'passed', finalSha: OTHER_SHA, agentId: 'reviewer-b', instanceId: 'reviewer-b/2', reportSha256: digest('2'), freshContext: true,
    });
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.autoApproved, false);
    assert.ok(['FINAL_SHA_MISSING', 'CHECKER_STALE', 'ANCHOR_STALE'].includes(result.code), result.code);
  } finally { ctx.cleanup(); }
});

// --- Auto-approve ---------------------------------------------------------

await test('auto-approve: verified low-blast evidence approves the gate, resumes the campaign and records the audit', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx, { blastClass: 'code_change' });
    await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);   // hold: no evidence yet
    recordGreen(ctx, campaign, milestone);
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.autoApproved, true, result.code);
    assert.equal(result.code, 'AUTO_APPROVED');
    const ms = milestoneOf(ctx, campaign, milestone);
    assert.equal(ms.status, 'active');
    assert.equal(ms.approvalState, 'approved');
    assert.equal(ms.approverId, AUTO_APPROVAL_PRINCIPAL);
    assert.equal(ms.approvalPolicy.policy, AUTO_APPROVAL_POLICY_ID);
    assert.equal(ms.approvalPolicy.blastClass, 'code_change');
    assert.equal(ms.approvalPolicy.finalSha, SHA);
    assert.deepEqual(ms.approvalPolicy.workerAgentIds, ['worker-a']);
    assert.equal(ms.approvalPolicy.checker.agentId, 'reviewer-b');
    assert.equal(ms.approvalPolicy.requestedBy, AUTO_APPROVAL_PRINCIPAL);
    assert.equal(campaignOf(ctx, campaign).status, 'active');
    const events = ctx.campaignEvents();
    assert.ok(events.some(e => e.action === 'milestone_evidence_recorded' && e.anchorId === INDEPENDENT_REVIEW_ANCHOR));
    assert.ok(events.some(e => e.action === 'approval_auto_hold'));
    assert.ok(events.some(e => e.action === 'approval_granted' && e.agent === AUTO_APPROVAL_PRINCIPAL));
    assert.deepEqual(ctx.emitted.map(e => e.event), ['approval:auto_held', 'approval:auto_approved']);
    // Final: a granted gate is no longer pending.
    assert.equal((await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id)).skipped, 'not-pending');
  } finally { ctx.cleanup(); }
});

await test('operator path untouched: a gate that did not opt in is never evaluated or recorded', async () => {
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx, { autoApproveOnEvidence: false, blastClass: null });
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.skipped, 'not-requested');
    const ms = milestoneOf(ctx, campaign, milestone);
    assert.equal(ms.approvalPolicyDecision, undefined);
    assert.equal(ms.approvalState, 'pending');
    assert.equal(ctx.campaignEvents().filter(e => /approval_(auto_hold|granted)/.test(e.action)).length, 0);
    assert.equal(ctx.campaignEvents().filter(e => e.action === 'approval_auto_hold').length, 0);
  } finally { ctx.cleanup(); }
});

await test('wiring: the approval-requested event evaluates the gate; re-recorded evidence re-evaluates a hold', async () => {
  const ctx = setup();
  try {
    // Same subscriptions orchestrator.js installs.
    ctx.handlers.set('campaign:approval_requested', d => ctx.approver.evaluate(d.projectId, d.campaignId, d.milestoneId));
    ctx.handlers.set('campaign:milestone_evidence_recorded', d => ctx.approver.evaluate(d.projectId, d.campaignId, d.milestoneId));
    ctx.campaignManager.setOnEvent((event, data) => { const h = ctx.handlers.get(event); if (h) h(data); });
    const { campaign, milestone } = gatedGate(ctx);
    // Gate entry fired approval_requested → one hold (no evidence).
    assert.equal(milestoneOf(ctx, campaign, milestone).approvalPolicyDecision.code, 'VERDICT_NOT_PASSED');
    recordGreen(ctx, campaign, milestone);   // each recording fires the evaluation
    // The evaluations run on the event loop; let the in-flight one settle and re-run.
    await new Promise(resolve => setImmediate(resolve));
    const ms = milestoneOf(ctx, campaign, milestone);
    assert.equal(ms.approvalState, 'approved');
    assert.equal(ms.approverId, AUTO_APPROVAL_PRINCIPAL);
  } finally { ctx.cleanup(); }
});

await test('scan: gates left waiting by a restart are evaluated once', async () => {
  const ctx = setup();
  try {
    const a = gatedGate(ctx);
    const b = gatedGate(ctx);
    recordGreen(ctx, b.campaign, b.milestone);
    const results = await ctx.approver.scan();
    assert.equal(results.length, 2);
    assert.equal(milestoneOf(ctx, a.campaign, a.milestone).approvalPolicyDecision.code, 'VERDICT_NOT_PASSED');
    assert.equal(milestoneOf(ctx, b.campaign, b.milestone).approvalState, 'approved');
    const again = await ctx.approver.scan();
    assert.ok(again.every(r => r.skipped), JSON.stringify(again));
    assert.equal(ctx.campaignEvents().filter(e => e.action === 'approval_auto_hold').length, 1);
  } finally { ctx.cleanup(); }
});

// --- §4 review probes: the gate ALWAYS fails closed -----------------------

await test('B1: a drifted freeze never auto-approves — blast class, protected target, opt-in, missing freeze', async () => {
  const cases = [
    ['blastClass', { blastClass: 'main_merge', protectedTarget: false }, ms => { ms.blastClass = 'code_change'; }],
    ['protectedTarget', { blastClass: 'tests', protectedTarget: true }, ms => { ms.protectedTarget = false; }],
  ];
  for (const [field, gate, drift] of cases) {
    const ctx = setup();
    try {
      const { campaign, milestone } = gatedGate(ctx, gate);
      await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      recordGreen(ctx, campaign, milestone);
      mutateMilestone(ctx, campaign, milestone, drift);
      const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      assert.equal(result.autoApproved, false, field);
      assert.equal(result.code, 'APPROVAL_REQUEST_DRIFT', field);
      const ms = milestoneOf(ctx, campaign, milestone);
      assert.equal(ms.approvalState, 'pending', field);
      assert.match(ms.approvalPolicyDecision.detail, new RegExp(field));
      assert.ok(ctx.campaignEvents().some(e => e.action === 'approval_auto_hold' && e.code === 'APPROVAL_REQUEST_DRIFT'), field);
    } finally { ctx.cleanup(); }
  }
  // The opt-in flag frozen as false means the approver never evaluates the gate at all; asked
  // directly, the manager still refuses the drifted request.
  const ctx = setup();
  try {
    const { campaign, milestone } = gatedGate(ctx, { autoApproveOnEvidence: false, blastClass: 'tests' });
    const evidence = projectMilestoneEvidence({ ...milestoneOf(ctx, campaign, milestone), requiredAnchors: ['deterministic-verify'], evidence: { proofs: [
      { anchorId: 'deterministic-verify', requestId: milestone.approvalRequestId, outcome: 'passed', boundSha: SHA, reportSha256: digest('1') },
      { anchorId: INDEPENDENT_REVIEW_ANCHOR, requestId: milestone.approvalRequestId, outcome: 'passed', boundSha: SHA, agentId: 'reviewer-b', instanceId: 'reviewer-b/1', reportSha256: digest('2'), freshContext: true },
    ] } }, [{ id: 't', status: 'done', subtasks: [{ id: 's', status: 'done', assignee: 'worker-a' }] }]);
    mutateMilestone(ctx, campaign, milestone, ms => { ms.autoApproveOnEvidence = true; });
    const drifted = ctx.campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id, evidence, AUTO_APPROVAL_PRINCIPAL);
    assert.equal(drifted.autoApproved, false);
    assert.equal(drifted.code, 'APPROVAL_REQUEST_DRIFT');
    mutateMilestone(ctx, campaign, milestone, ms => { ms.autoApproveOnEvidence = true; ms.approvalFreeze = null; });
    const unfrozen = ctx.campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id, evidence, AUTO_APPROVAL_PRINCIPAL);
    assert.equal(unfrozen.code, 'APPROVAL_FREEZE_INCOMPLETE');
    assert.equal(milestoneOf(ctx, campaign, milestone).approvalState, 'pending');
  } finally { ctx.cleanup(); }
});

await test('B1: the request and the evidence revision are re-checked inside the approval write', async () => {
  for (const [field, replace] of [
    ['requestId', (ctx, campaign, milestone) => ctx.campaignManager.requestApproval(PROJECT_ID, campaign.id, milestone.id, 'asked again', 'system')],
    ['evidenceRevision', (ctx, campaign, milestone) => mutateMilestone(ctx, campaign, milestone, ms => { ms.evidence.revision += 1; })],
  ]) {
    const ctx = setup();
    try {
      const { campaign, milestone } = gatedGate(ctx, { blastClass: 'code_change' });
      await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      recordGreen(ctx, campaign, milestone);
      // The decision was made on the snapshot above; the gate changes before the write lands.
      const grant = ctx.campaignManager._grantMilestoneApproval.bind(ctx.campaignManager);
      ctx.campaignManager._grantMilestoneApproval = (...args) => { replace(ctx, campaign, milestone); return grant(...args); };
      const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      assert.equal(result.autoApproved, false, field);
      assert.equal(result.code, 'APPROVAL_REQUEST_DRIFT', field);
      assert.equal(milestoneOf(ctx, campaign, milestone).approvalState, 'pending', field);
    } finally { ctx.cleanup(); }
  }
});

await test('B2: the builder is a known worker at a downstream review gate (transitive blockedBy)', async () => {
  const chain = (ctx) => {
    const campaign = ctx.campaignManager.createCampaign(PROJECT_ID, { title: 'Chained', description: 'd' });
    const buildTask = doneTask(ctx, 'worker-a', 'Build');
    const build = ctx.campaignManager.addMilestone(PROJECT_ID, campaign.id, {
      title: 'Build gate', requireApproval: true, blastClass: 'code_change', autoApproveOnEvidence: true, requiredAnchors: ['deterministic-verify'], tasks: [buildTask.id],
    });
    const reviewTask = doneTask(ctx, 'reviewer-a', 'Review');
    const review = ctx.campaignManager.addMilestone(PROJECT_ID, campaign.id, {
      title: 'Independent review gate', requireApproval: true, blastClass: 'analysis', autoApproveOnEvidence: true, requiredAnchors: ['review-quorum'], tasks: [reviewTask.id],
    });
    ctx.campaignManager.setMilestoneDependencies(PROJECT_ID, campaign.id, review.id, [build.id]);
    ctx.campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, review.id, 'active', 'activate', 'system');
    return { campaign, review: milestoneOf(ctx, campaign, review), work: collectGateWork(ctx.campaignManager.getCampaign(PROJECT_ID, campaign.id), milestoneOf(ctx, campaign, review), id => ctx.taskManager.getTask(PROJECT_ID, id)) };
  };
  const selfReview = setup();
  try {
    const { campaign, review, work } = chain(selfReview);
    assert.deepEqual(work.unresolved, []);
    assert.equal(work.tasks.length, 2, 'the review gate is judged over its own task AND the upstream gate\'s task');
    recordGreen(selfReview, campaign, review, { anchor: 'review-quorum', checker: 'worker-a' });
    const result = await selfReview.approver.evaluate(PROJECT_ID, campaign.id, review.id);
    assert.equal(result.autoApproved, false);
    assert.equal(result.code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(milestoneOf(selfReview, campaign, review).approvalState, 'pending');
  } finally { selfReview.cleanup(); }
  const control = setup();
  try {
    const { campaign, review } = chain(control);
    recordGreen(control, campaign, review, { anchor: 'review-quorum', checker: 'architect-a' });
    const result = await control.approver.evaluate(PROJECT_ID, campaign.id, review.id);
    assert.equal(result.autoApproved, true, result.code);
    assert.deepEqual(milestoneOf(control, campaign, review).approvalPolicy.workerAgentIds, ['worker-a', 'reviewer-a']);
  } finally { control.cleanup(); }
});

await test('B3: unreadable, unattributed or unfinished work holds the gate', async () => {
  const hold = async (name, build, code) => {
    const ctx = setup();
    try {
      const { campaign, milestone } = gatedGate(ctx, { blastClass: 'code_change' });
      await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      recordGreen(ctx, campaign, milestone);
      await build(ctx, campaign, milestone);
      const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      assert.equal(result.autoApproved, false, name);
      assert.equal(result.code, code, name);
      const ms = milestoneOf(ctx, campaign, milestone);
      assert.equal(ms.approvalState, 'pending', name);
      assert.equal(ms.approvalPolicyDecision.code, code, name);
    } finally { ctx.cleanup(); }
  };
  // A linked task whose record cannot be read is not silently dropped.
  await hold('missing task', (ctx, campaign, milestone) => mutateMilestone(ctx, campaign, milestone, ms => { ms.tasks.push('task_gone'); }), 'WORK_UNRESOLVED');
  // Finished work nobody is attributed with.
  await hold('unattributed', async (ctx, campaign, milestone) => {
    const task = ctx.taskManager.createTask(PROJECT_ID, 'general', { title: 'Orphan', type: 'task' });
    ctx.taskManager.addSubtasks(PROJECT_ID, task.id, [{ text: 'Write the code' }]);
    const sub = ctx.taskManager.getTask(PROJECT_ID, task.id).subtasks[0];
    ctx.taskManager.updateSubtask(PROJECT_ID, task.id, sub.id, { status: 'done' }, 'system');
    for (const st of ['executing', 'reviewing', 'done']) ctx.taskManager.updateTaskStatus(PROJECT_ID, task.id, st, 'system', 'done');
    ctx.campaignManager.linkTaskToMilestone(PROJECT_ID, campaign.id, milestone.id, task.id);
  }, 'WORKER_UNATTRIBUTED');
  // The reviewer also has an implementing subtask still executing: unfinished work, never a pass.
  await hold('checker mid-implementation', async (ctx, campaign, milestone) => {
    const task = ctx.taskManager.createTask(PROJECT_ID, 'general', { title: 'Second half', type: 'task' });
    ctx.taskManager.addSubtasks(PROJECT_ID, task.id, [{ text: 'Second half' }]);
    ctx.taskManager.updateTaskStatus(PROJECT_ID, task.id, 'executing', 'system', 'start');
    const sub = ctx.taskManager.getTask(PROJECT_ID, task.id).subtasks[0];
    ctx.taskManager.claimSubtask(PROJECT_ID, task.id, sub.id, 'reviewer-b');
    ctx.taskManager.updateSubtask(PROJECT_ID, task.id, sub.id, { status: 'executing' }, 'system');
    ctx.campaignManager.linkTaskToMilestone(PROJECT_ID, campaign.id, milestone.id, task.id);
  }, 'WORK_INCOMPLETE');
});

await test('B4: evidence from before a rejection never approves the re-requested gate', async () => {
  const ctx = setup();
  try {
    const campaign = ctx.campaignManager.createCampaign(PROJECT_ID, { title: 'Rework', description: 'd' });
    const task = ctx.taskManager.createTask(PROJECT_ID, 'general', { title: 'Implement', type: 'task' });
    ctx.taskManager.addSubtasks(PROJECT_ID, task.id, [{ text: 'Write the code' }]);
    const sub = ctx.taskManager.getTask(PROJECT_ID, task.id).subtasks[0];
    ctx.taskManager.claimSubtask(PROJECT_ID, task.id, sub.id, 'worker-a');
    ctx.taskManager.updateSubtask(PROJECT_ID, task.id, sub.id, { status: 'executing' }, 'system');
    ctx.taskManager.updateTaskStatus(PROJECT_ID, task.id, 'executing', 'system', 'start');
    const milestone = ctx.campaignManager.addMilestone(PROJECT_ID, campaign.id, {
      title: 'Build gate', requireApproval: true, blastClass: 'code_change', autoApproveOnEvidence: true, requiredAnchors: ['deterministic-verify'], tasks: [task.id],
    });
    ctx.campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'activate', 'system');
    const gate = () => milestoneOf(ctx, campaign, milestone);
    // Proofs recorded before any work exists: held, because the work is unfinished.
    const firstRequest = gate().approvalRequestId;
    recordGreen(ctx, campaign, milestone);
    assert.ok((await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id)).code.match(/WORK_INCOMPLETE|VERDICT_NOT_PASSED/));
    ctx.campaignManager.rejectMilestone(PROJECT_ID, campaign.id, milestone.id, 'not finished', 'operator');
    assert.equal(gate().evidence ?? null, null, 'a rejected request takes its evidence with it');
    // The worker finishes; the gate is asked again with NO new evidence.
    ctx.taskManager.updateSubtask(PROJECT_ID, task.id, sub.id, { status: 'done' }, 'system');
    for (const st of ['reviewing', 'done']) ctx.taskManager.updateTaskStatus(PROJECT_ID, task.id, st, 'system', 'done');
    ctx.campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 're-activate', 'system');
    assert.equal(gate().status, 'waiting_approval');
    assert.notEqual(gate().approvalRequestId, firstRequest);
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.autoApproved, false);
    assert.equal(result.code, 'VERDICT_NOT_PASSED');
    assert.equal(gate().approvalState, 'pending');
    // Only proofs recorded for THIS request count.
    recordGreen(ctx, campaign, milestone);
    assert.equal((await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id)).autoApproved, true);
    assert.equal(gate().approvalPolicy.finalSha, SHA);
  } finally { ctx.cleanup(); }
});

await test('B4: proofs must be bound to the commit the campaign is actually at', async () => {
  const mismatch = setup({ sourceTip: () => OTHER_SHA });
  try {
    const { campaign, milestone } = gatedGate(mismatch, { blastClass: 'code_change' });
    recordGreen(mismatch, campaign, milestone);
    const result = await mismatch.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.autoApproved, false);
    assert.equal(result.code, 'SOURCE_TIP_MISMATCH');
    assert.equal(milestoneOf(mismatch, campaign, milestone).approvalState, 'pending');
  } finally { mismatch.cleanup(); }
  const unresolved = setup({ sourceTip: () => null });
  try {
    const { campaign, milestone } = gatedGate(unresolved, { blastClass: 'code_change' });
    recordGreen(unresolved, campaign, milestone);
    const result = await unresolved.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
    assert.equal(result.code, 'SOURCE_TIP_UNRESOLVED');
    assert.equal(milestoneOf(unresolved, campaign, milestone).approvalState, 'pending');
  } finally { unresolved.cleanup(); }
});

await test('B3 (requeue/fail/subtaskless): prior worker cannot review after retry, escalate or failed task; subtaskless tasks hold', async () => {
  // (1) retrySubtask clears assignee; worker-a still counts as a worker and cannot review.
  {
    const ctx = setup();
    try {
      const { campaign, milestone, task } = gatedGate(ctx, { blastClass: 'code_change', worker: 'worker-a' });
      const second = ctx.taskManager.createTask(PROJECT_ID, 'general', { title: 'Rework', type: 'task' });
      ctx.taskManager.addSubtasks(PROJECT_ID, second.id, [{ text: 'Attempt' }]);
      let sub = ctx.taskManager.getTask(PROJECT_ID, second.id).subtasks[0];
      ctx.taskManager.claimSubtask(PROJECT_ID, second.id, sub.id, 'worker-a');
      ctx.taskManager.updateSubtask(PROJECT_ID, second.id, sub.id, { status: 'executing' }, 'system');
      assert.equal(ctx.taskManager.retrySubtask(PROJECT_ID, second.id, sub.id, { agentId: 'worker-a', reason: 'timeout' }), true);
      sub = ctx.taskManager.getTask(PROJECT_ID, second.id).subtasks[0];
      assert.equal(sub.assignee, null);
      ctx.taskManager.claimSubtask(PROJECT_ID, second.id, sub.id, 'worker-z');
      for (const status of ['executing', 'done']) ctx.taskManager.updateSubtask(PROJECT_ID, second.id, sub.id, { status }, 'system');
      for (const st of ['executing', 'reviewing', 'done']) ctx.taskManager.updateTaskStatus(PROJECT_ID, second.id, st, 'system', 'done');
      ctx.campaignManager.linkTaskToMilestone(PROJECT_ID, campaign.id, milestone.id, second.id);
      recordGreen(ctx, campaign, milestone, { checker: 'worker-a' });
      const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      assert.equal(result.autoApproved, false);
      assert.equal(result.code, 'CHECKER_NOT_INDEPENDENT');
    } finally { ctx.cleanup(); }
  }
  // (2) escalateSubtask clears assignee; worker-a still counts as a worker and cannot review.
  {
    const ctx = setup();
    try {
      const { campaign, milestone } = gatedGate(ctx, { blastClass: 'code_change', worker: 'worker-a' });
      const second = ctx.taskManager.createTask(PROJECT_ID, 'general', { title: 'Escalated', type: 'task' });
      ctx.taskManager.addSubtasks(PROJECT_ID, second.id, [{ text: 'Attempt', complexity: 'low' }]);
      let sub = ctx.taskManager.getTask(PROJECT_ID, second.id).subtasks[0];
      ctx.taskManager.claimSubtask(PROJECT_ID, second.id, sub.id, 'worker-a');
      ctx.taskManager.updateSubtask(PROJECT_ID, second.id, sub.id, { status: 'executing' }, 'system');
      assert.ok(ctx.taskManager.escalateSubtask(PROJECT_ID, second.id, sub.id, 'stuck'));
      sub = ctx.taskManager.getTask(PROJECT_ID, second.id).subtasks[0];
      assert.equal(sub.assignee, null);
      ctx.taskManager.claimSubtask(PROJECT_ID, second.id, sub.id, 'worker-z');
      for (const status of ['executing', 'done']) ctx.taskManager.updateSubtask(PROJECT_ID, second.id, sub.id, { status }, 'system');
      for (const st of ['executing', 'reviewing', 'done']) ctx.taskManager.updateTaskStatus(PROJECT_ID, second.id, st, 'system', 'done');
      ctx.campaignManager.linkTaskToMilestone(PROJECT_ID, campaign.id, milestone.id, second.id);
      recordGreen(ctx, campaign, milestone, { checker: 'worker-a' });
      const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      assert.equal(result.autoApproved, false);
      assert.equal(result.code, 'CHECKER_NOT_INDEPENDENT');
    } finally { ctx.cleanup(); }
  }
  // (3) worker-a is executing when the second task is marked failed; holds (never auto-approves) and worker-a is recorded.
  {
    const ctx = setup();
    try {
      const { campaign, milestone } = gatedGate(ctx, { blastClass: 'code_change', worker: 'worker-a' });
      const second = ctx.taskManager.createTask(PROJECT_ID, 'general', { title: 'Failed task', type: 'task' });
      ctx.taskManager.addSubtasks(PROJECT_ID, second.id, [{ text: 'Attempt' }]);
      const sub = ctx.taskManager.getTask(PROJECT_ID, second.id).subtasks[0];
      ctx.taskManager.claimSubtask(PROJECT_ID, second.id, sub.id, 'worker-a');
      ctx.taskManager.updateSubtask(PROJECT_ID, second.id, sub.id, { status: 'executing' }, 'system');
      ctx.taskManager.updateTaskStatus(PROJECT_ID, second.id, 'failed', 'system', 'boom');
      ctx.campaignManager.linkTaskToMilestone(PROJECT_ID, campaign.id, milestone.id, second.id);
      recordGreen(ctx, campaign, milestone, { checker: 'worker-a' });
      const ev = projectMilestoneEvidence(milestoneOf(ctx, campaign, milestone), [
        ctx.taskManager.getTask(PROJECT_ID, milestone.tasks[0]),
        ctx.taskManager.getTask(PROJECT_ID, second.id),
      ]);
      assert.ok(ev.workerAgentIds.includes('worker-a'), 'failed executing claimant survives terminalization');
      const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      assert.equal(result.autoApproved, false);
    } finally { ctx.cleanup(); }
  }
  // (4) Second task done with no subtasks -> WORKER_UNATTRIBUTED.
  {
    const ctx = setup();
    try {
      const { campaign, milestone } = gatedGate(ctx, { blastClass: 'code_change', worker: 'worker-a' });
      const second = ctx.taskManager.createTask(PROJECT_ID, 'general', { title: 'Done empty', type: 'task' });
      for (const st of ['executing', 'reviewing', 'done']) ctx.taskManager.updateTaskStatus(PROJECT_ID, second.id, st, 'system', 'finished');
      ctx.campaignManager.linkTaskToMilestone(PROJECT_ID, campaign.id, milestone.id, second.id);
      recordGreen(ctx, campaign, milestone);
      const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      assert.equal(result.autoApproved, false);
      assert.equal(result.code, 'WORKER_UNATTRIBUTED');
    } finally { ctx.cleanup(); }
  }
  // (5) Second task queued with no subtasks -> WORK_INCOMPLETE.
  {
    const ctx = setup();
    try {
      const { campaign, milestone } = gatedGate(ctx, { blastClass: 'code_change', worker: 'worker-a' });
      const second = ctx.taskManager.createTask(PROJECT_ID, 'general', { title: 'Queued empty', type: 'task' });
      ctx.campaignManager.linkTaskToMilestone(PROJECT_ID, campaign.id, milestone.id, second.id);
      recordGreen(ctx, campaign, milestone);
      const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      assert.equal(result.autoApproved, false);
      assert.equal(result.code, 'WORK_INCOMPLETE');
    } finally { ctx.cleanup(); }
  }
  // (6) Second task in queued / deferred / sleeping with done subtasks -> WORK_INCOMPLETE.
  for (const status of ['queued', 'deferred', 'sleeping']) {
    const ctx = setup();
    try {
      const { campaign, milestone } = gatedGate(ctx, { blastClass: 'code_change', worker: 'worker-a' });
      const second = ctx.taskManager.createTask(PROJECT_ID, 'general', { title: `Non-done ${status}`, type: 'task' });
      ctx.taskManager.addSubtasks(PROJECT_ID, second.id, [{ text: 'Attempt' }]);
      const sub = ctx.taskManager.getTask(PROJECT_ID, second.id).subtasks[0];
      ctx.taskManager.claimSubtask(PROJECT_ID, second.id, sub.id, 'worker-z');
      for (const s of ['executing', 'done']) ctx.taskManager.updateSubtask(PROJECT_ID, second.id, sub.id, { status: s }, 'system');
      if (status !== 'queued') {
        ctx.taskManager._saveWithRetry(PROJECT_ID, (d) => {
          d.tasks.find(t => t.id === second.id).status = status;
          return d;
        });
      }
      ctx.campaignManager.linkTaskToMilestone(PROJECT_ID, campaign.id, milestone.id, second.id);
      recordGreen(ctx, campaign, milestone);
      const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, milestone.id);
      assert.equal(result.autoApproved, false, status);
      assert.equal(result.code, 'WORK_INCOMPLETE', status);
    } finally { ctx.cleanup(); }
  }
});

await test('H1: blockedBy and upstream tasks are frozen; dropping blockedBy holds with APPROVAL_REQUEST_DRIFT', async () => {
  const ctx = setup();
  try {
    const campaign = ctx.campaignManager.createCampaign(PROJECT_ID, { title: 'Chained freeze', description: 'd' });
    const buildTask = doneTask(ctx, 'worker-a', 'Build');
    const build = ctx.campaignManager.addMilestone(PROJECT_ID, campaign.id, {
      title: 'Build gate', requireApproval: true, blastClass: 'code_change', autoApproveOnEvidence: true, requiredAnchors: ['deterministic-verify'], tasks: [buildTask.id],
    });
    const reviewTask = doneTask(ctx, 'reviewer-a', 'Review');
    const review = ctx.campaignManager.addMilestone(PROJECT_ID, campaign.id, {
      title: 'Review gate', requireApproval: true, blastClass: 'analysis', autoApproveOnEvidence: true, requiredAnchors: ['review-quorum'], tasks: [reviewTask.id],
    });
    ctx.campaignManager.setMilestoneDependencies(PROJECT_ID, campaign.id, review.id, [build.id]);
    ctx.campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, review.id, 'active', 'activate', 'system');
    recordGreen(ctx, campaign, review, { anchor: 'review-quorum', checker: 'worker-a' });
    // Dropping blockedBy on the waiting review gate must not let worker-a self-approve.
    mutateMilestone(ctx, campaign, review, ms => { ms.blockedBy = []; });
    const result = await ctx.approver.evaluate(PROJECT_ID, campaign.id, review.id);
    assert.equal(result.autoApproved, false);
    assert.equal(result.code, 'APPROVAL_REQUEST_DRIFT');
    assert.equal(milestoneOf(ctx, campaign, review).approvalState, 'pending');
  } finally { ctx.cleanup(); }
});

await test('disabled by config: nothing is evaluated', async () => {
  const ctx = setup();
  try {
    const approver = createMilestoneAutoApprover({ ...ctx, config: { campaigns: { autoApproveOnEvidence: false } } });
    const { campaign, milestone } = gatedGate(ctx);
    recordGreen(ctx, campaign, milestone);
    assert.equal((await approver.evaluate(PROJECT_ID, campaign.id, milestone.id)).skipped, 'disabled');
    assert.equal(milestoneOf(ctx, campaign, milestone).approvalState, 'pending');
  } finally { ctx.cleanup(); }
});

console.log(`\n${passed} tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
