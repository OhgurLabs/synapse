// Approval timeout resolution against the REAL CampaignManager (no call-recording mocks).
// P0 #2: an expired approval request is resolved in ONE atomic, request-specific write. A high-blast or
// unclassified gate is escalated and stays held (never resumed by the clock); only an explicitly low-blast
// gate is resumed. The persisted state and the durable event log are what the watcher announced.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CampaignManager } from '../../src/campaigns.js';
import { StateManager } from '../../src/state.js';
import { createApprovalTimeoutWatcher } from '../../src/orchestrator/approval-timeout-watcher.js';

process.env.SYNAPSE_LOG_LEVEL = 'error';

const PROJECT_ID = 'timeout-real-manager';
const TIMEOUT_MS = 60 * 60 * 1000;

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-approval-timeout-real-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateManager = new StateManager(dir);
  stateManager.init();
  stateManager.createProject(PROJECT_ID, { displayName: 'Timeout gates' });
  const campaignManager = new CampaignManager(stateManager);
  const managerEvents = [];
  campaignManager.setOnEvent((type, data) => managerEvents.push({ type, data }));
  const watcherEvents = [];
  const events = {
    emit: (event, data) => watcherEvents.push({ event, data }),
    emitMessage: (msg) => watcherEvents.push({ type: 'message', msg }),
  };
  const watcher = createApprovalTimeoutWatcher({ campaignManager, stateManager, events, config: { campaigns: { approvalTimeoutMs: TIMEOUT_MS } } });
  const logEvents = () => readFileSync(join(stateManager.projectsDir, PROJECT_ID, 'campaign-events.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { campaignManager, stateManager, watcher, watcherEvents, managerEvents, logEvents };
}

/** A gated milestone parked in waiting_approval/pending, exactly as the activation auto-pause leaves it. */
function gate(campaignManager, campaignId, { blastClass = null, title = 'gate' } = {}) {
  const milestone = campaignManager.addMilestone(PROJECT_ID, campaignId, { title, requireApproval: true, blastClass });
  campaignManager.updateMilestoneStatus(PROJECT_ID, campaignId, milestone.id, 'active', 'activate', 'system');
  return milestone;
}

/** Backdate the persisted approval request so the watcher's scan sees it as expired. */
function expire(campaignManager, campaignId, milestoneId, ageMs = TIMEOUT_MS + 60_000) {
  const at = new Date(Date.now() - ageMs).toISOString();
  campaignManager._saveWithRetry(PROJECT_ID, (d) => {
    d.campaigns.find(c => c.id === campaignId).milestones.find(m => m.id === milestoneId).approvalRequestedAt = at;
    return d;
  });
  return at;
}

const state = (campaignManager, campaignId, milestoneId) => {
  const campaign = campaignManager.getCampaign(PROJECT_ID, campaignId);
  return { campaign, milestone: campaign.milestones.find(m => m.id === milestoneId) };
};

test('P0 #2 (red at 9fb8ae21): a deploy gate (high blast) that times out is escalated in one write and STAYS held', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Deploy', description: 'd' });
  const milestone = gate(fx.campaignManager, campaign.id, { blastClass: 'production_deploy' });
  const requestedAt = expire(fx.campaignManager, campaign.id, milestone.id);

  await fx.watcher.scan();

  const { campaign: after, milestone: ms } = state(fx.campaignManager, campaign.id, milestone.id);
  assert.equal(ms.status, 'waiting_approval', 'the deploy gate was resumed by the clock');
  assert.equal(ms.approvalState, 'pending', 'the gate is still pending for an operator');
  assert.equal(ms.approvalRequestedAt, requestedAt, 'the request timestamp was not reset');
  assert.equal(after.status, 'awaiting_approval', 'the campaign was resumed without an approval');
  assert.equal(ms.approvalTimeout.resolution, 'escalated');
  assert.equal(ms.approvalTimeout.blastClass, 'production_deploy');
  assert.equal(ms.approvalTimeout.requestedAt, requestedAt, 'the escalation is bound to the exact request');

  // Announcements match the persisted outcome.
  assert.equal(fx.watcherEvents.filter(e => e.event === 'approval:timeout_autoresume').length, 0, 'no phantom resume was announced');
  assert.equal(fx.watcherEvents.filter(e => e.event === 'approval:timeout_escalated').length, 1);
  assert.equal(fx.managerEvents.filter(e => e.type === 'campaign:status_changed' && e.data.status === 'active').length, 0, 'no active announcement');
  const escalated = fx.logEvents().filter(e => e.action === 'approval_timeout_escalated' && e.milestoneId === milestone.id);
  assert.equal(escalated.length, 1, 'the escalation is in the durable event log');
  assert.equal(fx.logEvents().filter(e => e.action === 'approval_timeout_resolved').length, 0);

  // The held gate is not stranded: an operator can still grant or reject it afterwards.
  fx.campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'operator disposition', 'op');
  const granted = state(fx.campaignManager, campaign.id, milestone.id);
  assert.equal(granted.milestone.status, 'active');
  assert.equal(granted.milestone.approverId, 'op');
  assert.equal(granted.campaign.status, 'active');
});

test('P0 #2: an UNCLASSIFIED gate (every pre-existing milestone) times out to an escalation, not a silent resume', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Legacy gate', description: 'd' });
  const milestone = gate(fx.campaignManager, campaign.id);
  expire(fx.campaignManager, campaign.id, milestone.id);

  await fx.watcher.scan();

  const { milestone: ms } = state(fx.campaignManager, campaign.id, milestone.id);
  assert.equal(ms.status, 'waiting_approval', 'an unclassified gate must not be auto-resumed');
  assert.equal(ms.approvalState, 'pending');
  assert.equal(ms.approvalTimeout.resolution, 'escalated');
  assert.equal(ms.approvalTimeout.blastClass, null);
  assert.equal(fx.watcherEvents.filter(e => e.event === 'approval:timeout_autoresume').length, 0);
  const message = fx.watcherEvents.find(e => e.type === 'message');
  assert.ok(/NOT resumed/.test(message.msg.content), 'the operator is told the gate is held');
});

test('P0 #2: an explicitly low-blast gate is resumed by ONE write, with the campaign released only when no other gate waits', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Tests', description: 'd' });
  const solo = gate(fx.campaignManager, campaign.id, { blastClass: 'tests', title: 'solo' });
  expire(fx.campaignManager, campaign.id, solo.id);
  await fx.watcher.scan();

  const soloState = state(fx.campaignManager, campaign.id, solo.id);
  assert.equal(soloState.milestone.status, 'active', 'the low-blast gate resumed');
  assert.equal(soloState.milestone.approvalState, 'timeout');
  assert.equal(soloState.milestone.approverId, 'system:approval-timeout');
  assert.equal(soloState.milestone.approvalTimeout.resolution, 'auto_resume');
  assert.equal(soloState.campaign.status, 'active');
  assert.equal(fx.watcherEvents.filter(e => e.event === 'approval:timeout_autoresume').length, 1, 'a confirmed resume is announced');
  assert.equal(fx.logEvents().filter(e => e.action === 'approval_timeout_resolved' && e.resolution === 'resumed').length, 1);

  // Two gates in one campaign: resolving one leaves the campaign held by the other.
  const second = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Two gates', description: 'd' });
  const a = gate(fx.campaignManager, second.id, { blastClass: 'tests', title: 'a' });
  const b = gate(fx.campaignManager, second.id, { title: 'b' });
  expire(fx.campaignManager, second.id, a.id);
  expire(fx.campaignManager, second.id, b.id, TIMEOUT_MS / 2); // b is still inside its window
  await fx.watcher.scan();

  const two = state(fx.campaignManager, second.id, a.id);
  assert.equal(two.milestone.status, 'active');
  assert.equal(two.campaign.status, 'awaiting_approval', 'the campaign stays held while another gate is pending');
  assert.equal(state(fx.campaignManager, second.id, b.id).milestone.status, 'waiting_approval');
});

test('§4 B5: a low-blast gate that opted into evidence approval is ESCALATED at timeout, never resumed by the clock', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Evidence gate', description: 'd' });
  // The same shape as the template gates: a held self-review (CHECKER_NOT_INDEPENDENT) left for the operator.
  const milestone = fx.campaignManager.addMilestone(PROJECT_ID, campaign.id, {
    title: 'Build gate', requireApproval: true, blastClass: 'code_change', autoApproveOnEvidence: true, requiredAnchors: ['deterministic-verify'],
  });
  fx.campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'activate', 'system');
  fx.campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id, {
    verdict: 'passed', finalSha: 'a'.repeat(40), requiredAnchors: ['deterministic-verify', 'independent-review'], anchorSetSha256: 'b'.repeat(64),
    anchors: [{ anchorId: 'deterministic-verify', outcome: 'passed', boundSha: 'a'.repeat(40) }],
    checker: { agentId: 'builder', instanceId: 'builder/1', verdict: 'passed', boundSha: 'a'.repeat(40), reportSha256: 'c'.repeat(64), freshContext: true },
    workerAgentIds: ['builder'], workerInstanceIds: ['t/s1'], workerlessGraph: false,
  }, 'policy:auto-approval');
  expire(fx.campaignManager, campaign.id, milestone.id);

  await fx.watcher.scan();

  const { campaign: after, milestone: ms } = state(fx.campaignManager, campaign.id, milestone.id);
  assert.equal(ms.status, 'waiting_approval', 'an evidence gate must not be released by the clock');
  assert.equal(ms.approvalState, 'pending');
  assert.notEqual(ms.approverId, 'system:approval-timeout', 'the clock is never the approver of an evidence gate');
  assert.equal(ms.approvalTimeout.resolution, 'escalated');
  assert.equal(ms.approvalTimeout.autoApproveOnEvidence, true);
  assert.equal(after.status, 'awaiting_approval');
  assert.equal(fx.watcherEvents.filter(e => e.event === 'approval:timeout_autoresume').length, 0);
  assert.ok(fx.watcherEvents.some(e => e.event === 'approval:timeout_escalated' && e.data.blastClass === 'code_change'));
});

test('P0 #2: the decision is rechecked on reload — a request answered between scan and write is skipped, not overwritten', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Race', description: 'd' });
  const milestone = gate(fx.campaignManager, campaign.id, { blastClass: 'tests' });
  const requestedAt = expire(fx.campaignManager, campaign.id, milestone.id);

  // The watcher scanned this candidate … then the operator answered before the resolving write.
  fx.campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'approved by a human', 'op');
  const result = fx.campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'Auto-resumed after approval timeout', 'system',
    { approvalTimeout: { timeoutMs: TIMEOUT_MS, requestedAt, now: Date.now() } });

  assert.equal(result.approvalTimeoutResult, 'skipped');
  const { milestone: ms, campaign: c } = state(fx.campaignManager, campaign.id, milestone.id);
  assert.equal(ms.approverId, 'op', 'the operator grant was not overwritten by the timeout');
  assert.equal(ms.approvalState, 'approved');
  assert.equal(ms.approvalTimeout, undefined, 'no timeout record is written for an answered request');
  assert.equal(c.status, 'active');
  assert.equal(fx.logEvents().filter(e => e.action === 'approval_timeout_resolved').length, 0);

  // A refreshed request (new timestamp, not yet expired) is skipped as well.
  const campaign2 = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Refreshed', description: 'd' });
  const m2 = gate(fx.campaignManager, campaign2.id, { blastClass: 'tests' });
  const stale = new Date(Date.now() - TIMEOUT_MS - 1000).toISOString();
  const refreshed = fx.campaignManager.updateMilestoneStatus(PROJECT_ID, campaign2.id, m2.id, 'active', 'Auto-resumed', 'system',
    { approvalTimeout: { timeoutMs: TIMEOUT_MS, requestedAt: stale, now: Date.now() } });
  assert.equal(refreshed.approvalTimeoutResult, 'skipped');
  assert.equal(state(fx.campaignManager, campaign2.id, m2.id).milestone.status, 'waiting_approval');
});

test('P0 #2: an escalated request is resolved once — later scans neither re-escalate nor announce again', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Once', description: 'd' });
  const milestone = gate(fx.campaignManager, campaign.id, { blastClass: 'main_merge' });
  expire(fx.campaignManager, campaign.id, milestone.id);
  await fx.watcher.scan();
  await fx.watcher.scan();
  await fx.watcher.scan();

  assert.equal(fx.watcherEvents.filter(e => e.event === 'approval:timeout_escalated').length, 1, 'one escalation, not one per scan');
  assert.equal(fx.logEvents().filter(e => e.action === 'approval_timeout_escalated').length, 1);
  assert.equal(state(fx.campaignManager, campaign.id, milestone.id).milestone.status, 'waiting_approval');
});

test('P1 #2 — an escalation is logged as a HOLD, never as "Auto-resumed"', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Escalation wording', description: 'd' });
  const milestone = gate(fx.campaignManager, campaign.id, { blastClass: 'production_deploy' });
  expire(fx.campaignManager, campaign.id, milestone.id);

  await fx.watcher.scan();

  const escalations = fx.logEvents().filter(e => e.action === 'approval_timeout_escalated');
  assert.equal(escalations.length, 1);
  assert.equal(/Auto-resumed/.test(escalations[0].reason), false, `the escalation log says "${escalations[0].reason}"`);
  assert.match(escalations[0].reason, /held for operator disposition/);
});

test('P1 #2 — a duplicate delivery of the same expired request escalates once: the decision is rechecked on every retry', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Duplicate delivery', description: 'd' });
  const milestone = gate(fx.campaignManager, campaign.id, { blastClass: 'main_merge' });
  const requestedAt = expire(fx.campaignManager, campaign.id, milestone.id);

  // The watcher scans one candidate and resolves it; the same candidate is delivered again (retry, redeploy).
  for (let delivery = 0; delivery < 3; delivery++) {
    const result = fx.campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'Auto-resumed after approval timeout (1h)', 'system',
      { approvalTimeout: { timeoutMs: TIMEOUT_MS, requestedAt, now: Date.now() } });
    if (delivery === 0) assert.equal(result.approvalTimeoutResult, 'escalated');
    else assert.equal(result.approvalTimeoutResult, 'skipped', 'an already-escalated request is decided again');
  }
  assert.equal(fx.logEvents().filter(e => e.action === 'approval_timeout_escalated').length, 1, 'one escalation, not one per delivery');
  assert.equal(state(fx.campaignManager, campaign.id, milestone.id).milestone.status, 'waiting_approval');
});

test('P1 #2 — a campaign an operator PAUSED is not released by the clock: a low-blast gate that times out while paused stays held', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Paused', description: 'd' });
  const milestone = gate(fx.campaignManager, campaign.id, { blastClass: 'tests' });
  const requestedAt = expire(fx.campaignManager, campaign.id, milestone.id);
  // The operator pauses the campaign while the gate is pending (campaign.status: awaiting_approval → paused).
  fx.campaignManager._saveWithRetry(PROJECT_ID, (d) => {
    d.campaigns.find(c => c.id === campaign.id).status = 'paused';
    return d;
  });

  // The scanned candidate is delivered to the manager after the pause (the scan itself skips paused campaigns).
  const delivered = fx.campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'Auto-resumed after approval timeout (1h)', 'system',
    { approvalTimeout: { timeoutMs: TIMEOUT_MS, requestedAt, now: Date.now() } });
  assert.equal(delivered.approvalTimeoutResult, 'skipped', 'the clock resolved a gate of a paused campaign');

  const { campaign: after, milestone: ms } = state(fx.campaignManager, campaign.id, milestone.id);
  assert.equal(ms.status, 'waiting_approval', 'the clock activated a milestone of a paused campaign');
  assert.equal(ms.approvalState, 'pending');
  assert.equal(after.status, 'paused');
  assert.equal(fx.watcherEvents.filter(e => e.event === 'approval:timeout_autoresume').length, 0, 'a resume was announced for a paused campaign');
  assert.equal(fx.logEvents().filter(e => e.action === 'approval_timeout_resolved').length, 0);
});

// --- Exact-call bound gates keep the 76d7409ca timeout behaviour (Phase 4.2) ---
const deployDescriptor = () => ({
  projectId: PROJECT_ID, target: 'deploy', cwd: '/srv/app', env: { DEPLOY_TOKEN: 'raw-secret-value' },
  operation: 'deploy.sh', args: ['--to', 'prod'], executableDigest: 'a'.repeat(64), secretVersionRefs: [], observedSha: 'f'.repeat(40),
});

function boundGate(campaignManager, campaignId, { blastClass }) {
  const milestone = campaignManager.addMilestone(PROJECT_ID, campaignId, { title: 'bound gate', requireApproval: true, blastClass, exactCallDescriptor: deployDescriptor() });
  campaignManager.updateMilestoneStatus(PROJECT_ID, campaignId, milestone.id, 'active', 'activate', 'system');
  return milestone;
}

test('a bound HIGH-blast gate that times out stays held: escalated, freeze intact, no consent consumed, legacy approval refused', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Bound deploy', description: 'd' });
  const milestone = boundGate(fx.campaignManager, campaign.id, { blastClass: 'main_merge' });
  const frozen = state(fx.campaignManager, campaign.id, milestone.id).milestone.approvalFreeze;
  expire(fx.campaignManager, campaign.id, milestone.id);

  await fx.watcher.scan();

  const { campaign: after, milestone: ms } = state(fx.campaignManager, campaign.id, milestone.id);
  assert.equal(ms.status, 'waiting_approval', 'the bound deploy gate was resumed by the clock');
  assert.equal(ms.approvalState, 'pending');
  assert.equal(ms.approvalTimeout.resolution, 'escalated');
  assert.equal(after.status, 'awaiting_approval');
  assert.deepEqual(ms.approvalFreeze, frozen, 'a timeout does not disturb the frozen review');
  assert.ok(!ms.approvalConsent);
  assert.equal(JSON.stringify(after).includes('raw-secret-value'), false);
  assert.equal(fx.watcherEvents.filter(e => e.event === 'approval:timeout_autoresume').length, 0);

  // Still operator-only afterwards: an unbound approval is refused, a consented one disposes the gate.
  assert.throws(() => fx.campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'legacy', 'op'),
    (e) => e.code === 'LEGACY_UNBOUND_CONSENT');
  assert.equal(state(fx.campaignManager, campaign.id, milestone.id).milestone.status, 'waiting_approval');
  const consent = fx.campaignManager.createMilestoneConsent(PROJECT_ID, campaign.id, milestone.id, { operatorId: 'op', expiresAt: Date.now() + 60_000, nonce: 'n1' });
  // The live call carries raw environment values and the milestone's subject id; it hashes to the reviewed call.
  const liveDescriptor = { ...deployDescriptor(), subjectId: milestone.id };
  fx.campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'operator disposition', 'op', { consent, liveDescriptor });
  const granted = state(fx.campaignManager, campaign.id, milestone.id);
  assert.equal(granted.milestone.status, 'active');
  assert.equal(granted.milestone.approvalConsent.nonce, 'n1');
  assert.equal(granted.campaign.status, 'active');
});

test('a bound LOW-blast gate that times out is auto-resumed by the clock exactly like an unbound one', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Bound tests', description: 'd' });
  const milestone = boundGate(fx.campaignManager, campaign.id, { blastClass: 'tests' });
  expire(fx.campaignManager, campaign.id, milestone.id);

  await fx.watcher.scan();

  const { campaign: after, milestone: ms } = state(fx.campaignManager, campaign.id, milestone.id);
  assert.equal(ms.status, 'active');
  assert.equal(ms.approvalState, 'timeout');
  assert.equal(ms.approvalTimeout.resolution, 'auto_resume');
  assert.equal(after.status, 'active');
  assert.ok(!ms.approvalConsent, 'the clock is not an operator and consumes no consent');
  assert.equal(fx.watcherEvents.filter(e => e.event === 'approval:timeout_autoresume').length, 1);
});

test('a bound gate of an operator-paused campaign is not released by the clock', async (t) => {
  const fx = setup(t);
  const campaign = fx.campaignManager.createCampaign(PROJECT_ID, { title: 'Bound paused', description: 'd' });
  const milestone = boundGate(fx.campaignManager, campaign.id, { blastClass: 'tests' });
  const requestedAt = expire(fx.campaignManager, campaign.id, milestone.id);
  fx.campaignManager._saveWithRetry(PROJECT_ID, (d) => {
    d.campaigns.find(c => c.id === campaign.id).status = 'paused';
    return d;
  });

  const delivered = fx.campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'Auto-resumed', 'system',
    { approvalTimeout: { timeoutMs: TIMEOUT_MS, requestedAt, now: Date.now() } });
  assert.equal(delivered.approvalTimeoutResult, 'skipped');
  const { campaign: after, milestone: ms } = state(fx.campaignManager, campaign.id, milestone.id);
  assert.equal(ms.status, 'waiting_approval');
  assert.equal(after.status, 'paused');
});
