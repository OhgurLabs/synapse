// test/unit/milestone-auto-approval.test.js
// Milestone approval gate + auto-approval policy (fail-closed), through the real CampaignManager.
// (i) low-blast + all evidence green → auto-approved with a durable audit record
// (ii) low-blast + missing/stale anchor or failed/same-agent checker → held for the operator
// (iii) high-blast + all evidence green → strictly blocked, operator approval remains the only path

import { strict as assert } from 'assert';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { CampaignManager } from '../../src/campaigns.js';
import { StateManager } from '../../src/state.js';
import { AUTO_APPROVAL_POLICY_ID, AUTO_APPROVAL_PRINCIPAL, HIGH_BLAST_CLASSES } from '../../src/auto-approval-policy.js';
import { exactCallConsumeKey } from '../../src/exact-call-consent.js';

const savedLogLevel = process.env.SYNAPSE_LOG_LEVEL;
process.env.SYNAPSE_LOG_LEVEL = 'error';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${name}: ${err.message}`);
    if (err.stack) console.log('    ' + err.stack.split('\n').slice(1, 3).join('\n    '));
  }
}

console.log('test/unit/milestone-auto-approval.test.js');

const PROJECT_ID = 'test-project';
const FINAL_SHA = 'a'.repeat(40);
const STALE_SHA = 'b'.repeat(40);

function setup() {
  const testDir = mkdtempSync(join(tmpdir(), 'milestone-auto-approval-test-'));
  const stateManager = new StateManager(testDir);
  stateManager.init();
  stateManager.createProject(PROJECT_ID, { displayName: 'Test Project' });
  const campaignManager = new CampaignManager(stateManager);
  const cleanup = () => rmSync(testDir, { recursive: true, force: true });
  const events = () => readFileSync(join(stateManager.projectsDir, PROJECT_ID, 'campaign-events.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { campaignManager, stateManager, cleanup, events };
}

/** A gated milestone parked in waiting_approval, exactly as the activation auto-pause leaves it. */
function gatedMilestone(campaignManager, { blastClass = 'tests', autoApproveOnEvidence = true } = {}) {
  const campaign = campaignManager.createCampaign(PROJECT_ID, { title: 'Gated campaign', description: 'c' });
  const milestone = campaignManager.addMilestone(PROJECT_ID, campaign.id, {
    title: 'Add regression tests', requireApproval: true, blastClass, autoApproveOnEvidence,
  });
  campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'activate', 'system');
  return { campaign, milestone };
}

function greenEvidence(overrides = {}) {
  return {
    verdict: 'passed',
    finalSha: FINAL_SHA,
    requiredAnchors: ['unit'],
    anchors: [{ anchorId: 'unit', outcome: 'passed', boundSha: FINAL_SHA }],
    anchorSetSha256: 'e'.repeat(64),
    checker: { agentId: 'reviewer-b', instanceId: 'reviewer-b', verdict: 'passed', boundSha: FINAL_SHA, reportSha256: 'c'.repeat(64), freshContext: true },
    workerAgentIds: ['worker-a'],
    workerInstanceIds: ['worker-a'],
    ...overrides,
  };
}

const milestoneOf = (m, campaignManager, campaign) =>
  campaignManager.getCampaign(PROJECT_ID, campaign.id).milestones.find(x => x.id === m.id);
const campaignOf = (campaign, campaignManager) => campaignManager.getCampaign(PROJECT_ID, campaign.id);

// --- Exact-call frozen consent (Phase 4.2) ---------------------------------
const RAW_SECRET = 'deploy-token-RAW-SECRET-VALUE';
const deployDescriptor = (overrides = {}) => ({
  projectId: PROJECT_ID, target: 'deploy', cwd: '/srv/app',
  env: { NODE_ENV: 'production', DEPLOY_TOKEN: RAW_SECRET },
  operation: 'deploy.sh', args: ['--to', 'prod', '--force'], executableDigest: 'a'.repeat(64),
  secretVersionRefs: ['npm:prod#3'], observedSha: 'f'.repeat(40),
  ...overrides,
});

/** A gated milestone bound to an exact call, parked in waiting_approval. */
function boundGate(campaignManager, { blastClass = 'production_deploy', autoApproveOnEvidence = false, descriptor = deployDescriptor() } = {}) {
  const campaign = campaignManager.createCampaign(PROJECT_ID, { title: 'Bound campaign', description: 'c' });
  const milestone = campaignManager.addMilestone(PROJECT_ID, campaign.id, {
    title: 'Deploy', requireApproval: true, blastClass, autoApproveOnEvidence, exactCallDescriptor: descriptor,
  });
  campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'activate', 'system');
  return { campaign, milestone };
}

const consentFor = (campaignManager, campaign, milestone, { operatorId = 'operator-1', ttlMs = 60_000, nonce = 'nonce-1', issuedAt, expiresAt } = {}) =>
  campaignManager.createMilestoneConsent(PROJECT_ID, campaign.id, milestone.id, { operatorId, expiresAt: expiresAt ?? Date.now() + ttlMs, nonce, ...(issuedAt ? { issuedAt } : {}) });
/** The LIVE descriptor exactly as reviewed (the stored canonical form). */
const liveCall = (campaignManager, campaign, milestone) => ({ ...milestoneOf(milestone, campaignManager, campaign).exactCall.descriptor });
const consented = (consent, live) => ({ consent, liveDescriptor: live });
const held = (campaignManager, campaign, milestone) => {
  const ms = milestoneOf(milestone, campaignManager, campaign);
  assert.equal(ms.status, 'waiting_approval', 'the gate was released');
  assert.equal(ms.approvalState, 'pending', 'the gate was decided');
  assert.ok(!ms.approvalConsent, 'a denied approval left a consent record');
  assert.equal(campaignOf(campaign, campaignManager).status, 'awaiting_approval', 'the campaign was released');
};

async function runTests() {
  await test('addMilestone validates the policy flags at the boundary', () => {
    const { campaignManager, cleanup } = setup();
    try {
      const campaign = campaignManager.createCampaign(PROJECT_ID, { title: 'Validation', description: 'c' });
      assert.throws(() => campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'x', autoApproveOnEvidence: 'yes' }),
        /autoApproveOnEvidence must be a boolean/);
      assert.throws(() => campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'x', blastClass: 'whatever' }),
        /blastClass must be one of/);
      const plain = campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'plain' });
      assert.equal(plain.autoApproveOnEvidence, false, 'auto-approval is opt-in');
      assert.equal(plain.blastClass, null, 'blast class is unclassified by default');
    } finally { cleanup(); }
  });

  await test('(i) low-blast + all evidence green → auto-approved, campaign resumes, audit recorded', async () => {
    const { campaignManager, cleanup, events } = setup();
    try {
      const { campaign, milestone } = gatedMilestone(campaignManager);
      assert.equal(campaignManager.getCampaign(PROJECT_ID, campaign.id).status, 'awaiting_approval');
      assert.equal(milestoneOf(milestone, campaignManager, campaign).status, 'waiting_approval');

      const decision = campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id, greenEvidence(), 'agent-requester');

      assert.equal(decision.autoApproved, true);
      assert.equal(decision.code, 'AUTO_APPROVED');
      const stored = milestoneOf(milestone, campaignManager, campaign);
      assert.equal(stored.status, 'active');
      assert.equal(stored.approvalState, 'approved');
      assert.equal(stored.approverId, AUTO_APPROVAL_PRINCIPAL, 'the policy — never the requesting agent — is the approver of record');
      assert.equal(campaignManager.getCampaign(PROJECT_ID, campaign.id).status, 'active', 'campaign resumes like an operator approval');

      const audit = stored.approvalPolicy;
      assert.equal(audit.policy, AUTO_APPROVAL_POLICY_ID);
      assert.equal(audit.blastClass, 'tests');
      assert.equal(audit.finalSha, FINAL_SHA);
      assert.equal(audit.checker.agentId, 'reviewer-b');
      assert.equal(audit.checker.reportSha256, 'c'.repeat(64));
      assert.match(audit.anchorSetSha256, /^[a-f0-9]{64}$/);
      assert.equal(audit.requestedBy, 'agent-requester');
      assert.deepEqual(decision.audit, audit);

      const granted = events().filter(e => e.action === 'approval_granted' && e.milestoneId === milestone.id);
      assert.equal(granted.length, 1);
      assert.equal(granted[0].agent, AUTO_APPROVAL_PRINCIPAL);
      assert.equal(granted[0].policy.policy, AUTO_APPROVAL_POLICY_ID, 'the durable event log carries the policy decision');
    } finally { cleanup(); }
  });

  await test('(ii) low-blast + stale anchor → held; milestone and campaign untouched; operator can still approve', async () => {
    const { campaignManager, cleanup, events } = setup();
    try {
      const { campaign, milestone } = gatedMilestone(campaignManager);
      const decision = campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id,
        greenEvidence({ anchors: [{ anchorId: 'unit', outcome: 'passed', boundSha: STALE_SHA }] }), 'agent-requester');

      assert.equal(decision.autoApproved, false);
      assert.equal(decision.code, 'ANCHOR_STALE');
      const stored = milestoneOf(milestone, campaignManager, campaign);
      assert.equal(stored.status, 'waiting_approval');
      assert.equal(stored.approvalState, 'pending');
      assert.ok(!stored.approverId, 'no approver of record');
      assert.ok(!stored.approvalPolicy, 'a held decision is never recorded as an approval');
      assert.equal(stored.approvalPolicyDecision.code, 'ANCHOR_STALE');
      assert.equal(campaignManager.getCampaign(PROJECT_ID, campaign.id).status, 'awaiting_approval');
      assert.equal(events().filter(e => e.action === 'approval_granted').length, 0);
      assert.equal(events().filter(e => e.action === 'approval_auto_hold' && e.code === 'ANCHOR_STALE').length, 1);

      // The operator path is unchanged and still works after a hold.
      campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'Operator reviewed it', 'operator-1');
      const approved = milestoneOf(milestone, campaignManager, campaign);
      assert.equal(approved.status, 'active');
      assert.equal(approved.approverId, 'operator-1');
    } finally { cleanup(); }
  });

  await test('(ii) low-blast + missing anchor → held', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const { campaign, milestone } = gatedMilestone(campaignManager);
      const decision = campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id, greenEvidence({ anchors: [] }));
      assert.equal(decision.autoApproved, false);
      assert.equal(decision.code, 'ANCHORS_MISSING');
      assert.equal(milestoneOf(milestone, campaignManager, campaign).status, 'waiting_approval');
    } finally { cleanup(); }
  });

  await test('(ii) low-blast + failed checker → held', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const { campaign, milestone } = gatedMilestone(campaignManager);
      const decision = campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id,
        greenEvidence({ checker: { ...greenEvidence().checker, verdict: 'rejected' } }));
      assert.equal(decision.autoApproved, false);
      assert.equal(decision.code, 'CHECKER_NOT_PASSED');
      assert.equal(milestoneOf(milestone, campaignManager, campaign).status, 'waiting_approval');
    } finally { cleanup(); }
  });

  await test('(ii) low-blast + same agent implemented and checked → held', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const { campaign, milestone } = gatedMilestone(campaignManager);
      const decision = campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id,
        greenEvidence({ checker: { ...greenEvidence().checker, agentId: 'worker-a' } }));
      assert.equal(decision.autoApproved, false);
      assert.equal(decision.code, 'CHECKER_NOT_INDEPENDENT');
      assert.equal(milestoneOf(milestone, campaignManager, campaign).status, 'waiting_approval');
      assert.equal(campaignManager.getCampaign(PROJECT_ID, campaign.id).status, 'awaiting_approval');
    } finally { cleanup(); }
  });

  await test('(iii) every high-blast class with fully green evidence is still blocked for the operator', async () => {
    const { campaignManager, cleanup, events } = setup();
    try {
      for (const blastClass of HIGH_BLAST_CLASSES) {
        const { campaign, milestone } = gatedMilestone(campaignManager, { blastClass });
        const decision = campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id, greenEvidence());
        assert.equal(decision.autoApproved, false, blastClass);
        assert.equal(decision.code, 'HIGH_BLAST_REQUIRES_OPERATOR', blastClass);
        const stored = milestoneOf(milestone, campaignManager, campaign);
        assert.equal(stored.status, 'waiting_approval', blastClass);
        assert.equal(stored.approvalState, 'pending', blastClass);
        assert.ok(!stored.approverId, `${blastClass}: no approver of record`);
        assert.ok(!stored.approvalPolicy, `${blastClass}: no policy approval record`);
        assert.equal(campaignManager.getCampaign(PROJECT_ID, campaign.id).status, 'awaiting_approval', blastClass);
      }
      assert.equal(events().filter(e => e.action === 'approval_granted').length, 0);
    } finally { cleanup(); }
  });

  await test('nothing is auto-approved without the opt-in flag or without an explicit blast class', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const unflagged = gatedMilestone(campaignManager, { autoApproveOnEvidence: false });
      assert.equal(campaignManager.autoApproveMilestone(PROJECT_ID, unflagged.campaign.id, unflagged.milestone.id, greenEvidence()).code,
        'AUTO_APPROVAL_NOT_REQUESTED');
      assert.equal(milestoneOf(unflagged.milestone, campaignManager, unflagged.campaign).status, 'waiting_approval');

      const campaign = campaignManager.createCampaign(PROJECT_ID, { title: 'Unclassified', description: 'c' });
      const milestone = campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'x', requireApproval: true, autoApproveOnEvidence: true });
      campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'activate', 'system');
      assert.equal(campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id, greenEvidence()).code, 'BLAST_CLASS_UNCLASSIFIED');
      assert.equal(campaignManager.getCampaign(PROJECT_ID, campaign.id).status, 'awaiting_approval');
    } finally { cleanup(); }
  });

  await test('auto-approval only applies to a milestone that is actually waiting for approval', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const campaign = campaignManager.createCampaign(PROJECT_ID, { title: 'No gate', description: 'c' });
      const milestone = campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'x', autoApproveOnEvidence: true, blastClass: 'tests' });
      assert.throws(() => campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id, greenEvidence()),
        /is not waiting for approval/);
      assert.equal(campaignManager.getCampaign(PROJECT_ID, campaign.id).status, 'active');
    } finally { cleanup(); }
  });

  // --- Exact-call frozen consent (Phase 4.2) ---------------------------------

  await test('a bound gate freezes blastClass, autoApproveOnEvidence, requestId and exactCallHash on entry; no raw secret is persisted', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager, { blastClass: 'tests', autoApproveOnEvidence: true });
      const stored = milestoneOf(milestone, campaignManager, campaign);
      assert.equal(stored.status, 'waiting_approval');
      assert.equal(stored.exactCall.exactCallHash.length, 64);
      assert.equal(stored.exactCall.descriptor.subjectId, milestone.id, 'the descriptor is bound to this milestone');
      assert.equal(stored.approvalFreeze.exactCallHash, stored.exactCall.exactCallHash);
      assert.equal(stored.approvalFreeze.requestId, stored.approvalRequestId);
      assert.ok(stored.approvalFreeze.requestId);
      assert.equal(stored.approvalFreeze.blastClass, 'tests');
      assert.equal(stored.approvalFreeze.autoApproveOnEvidence, true);
      assert.equal(JSON.stringify(campaignOf(campaign, campaignManager)).includes(RAW_SECRET), false, 'raw environment values never reach the store');
      assert.equal(stored.exactCall.descriptor.envDigests.DEPLOY_TOKEN.length, 64);

      // requestApproval re-opens the review under a fresh request id.
      campaignManager.requestApproval(PROJECT_ID, campaign.id, milestone.id, 're-review', 'operator-1');
      const reopened = milestoneOf(milestone, campaignManager, campaign);
      assert.notEqual(reopened.approvalFreeze.requestId, stored.approvalFreeze.requestId);
      assert.equal(reopened.approvalFreeze.exactCallHash, stored.approvalFreeze.exactCallHash);

      // A descriptor for another project is refused at the boundary.
      const other = campaignManager.createCampaign(PROJECT_ID, { title: 'Mismatch', description: 'c' });
      assert.throws(() => campaignManager.addMilestone(PROJECT_ID, other.id, { title: 'x', exactCallDescriptor: deployDescriptor({ projectId: 'other-project' }) }),
        /does not match milestone project/);
    } finally { cleanup(); }
  });

  await test('legacy unbound approval of a bound gate is rejected (LEGACY_UNBOUND_CONSENT) and the gate stays held', async () => {
    const { campaignManager, cleanup, events } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager);
      assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'looks fine', 'operator-1'),
        (e) => e.code === 'LEGACY_UNBOUND_CONSENT');
      held(campaignManager, campaign, milestone);
      assert.equal(events().filter(e => e.action === 'approval_granted').length, 0);
    } finally { cleanup(); }
  });

  await test('consent + unchanged live call → approved once; operator, nonce and expiry are bound and the consent is consumed', async () => {
    const { campaignManager, cleanup, events } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager);
      const consent = consentFor(campaignManager, campaign, milestone);
      assert.equal(consent.reviewedFields.args.join(' '), '--to prod --force', 'the operator reviews the exact call');
      assert.equal(JSON.stringify(consent).includes(RAW_SECRET), false);

      campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'Reviewed the exact deploy', 'operator-1', consented(consent, liveCall(campaignManager, campaign, milestone)));

      const stored = milestoneOf(milestone, campaignManager, campaign);
      assert.equal(stored.status, 'active');
      assert.equal(stored.approvalState, 'approved');
      assert.equal(stored.approverId, 'operator-1');
      assert.equal(stored.approvalConsent.operatorId, 'operator-1');
      assert.equal(stored.approvalConsent.nonce, 'nonce-1');
      assert.equal(stored.approvalConsent.exactCallHash, stored.approvalFreeze.exactCallHash);
      assert.equal(stored.approvalConsent.requestId, stored.approvalFreeze.requestId);
      assert.equal(stored.approvalConsent.expiresAt, consent.expiresAt);
      assert.ok(stored.approvalConsent.consumedAt >= consent.issuedAt);
      assert.equal(campaignOf(campaign, campaignManager).status, 'active');
      assert.equal(campaignManager._exactCallConsumeStore.has(exactCallConsumeKey(consent)), true, 'the consent is spent');
      const granted = events().filter(e => e.action === 'approval_granted' && e.milestoneId === milestone.id);
      assert.equal(granted.length, 1);
      assert.equal(granted[0].exactCallConsent.nonce, 'nonce-1');

      // The same gate cannot be decided twice, with or without the spent consent.
      assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'again', 'operator-1', consented(consent, liveCall(campaignManager, campaign, milestone))),
        /is not waiting for approval/);
    } finally { cleanup(); }
  });

  await test('changing ANY single live descriptor field is rejected (EXACT_CALL_HASH_MISMATCH) without burning the consent', async () => {
    const { campaignManager, cleanup, events } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager);
      const consent = consentFor(campaignManager, campaign, milestone);
      const mutations = {
        target: { target: 'staging' },
        cwd: { cwd: '/srv/other' },
        env: (d) => ({ env: undefined, envDigests: { ...d.envDigests, DEPLOY_TOKEN: 'c'.repeat(64) } }),
        operation: { operation: 'rollback.sh' },
        args: { args: ['--to', 'staging', '--force'] },
        argsOrder: { args: ['--force', '--to', 'prod'] },
        executableDigest: { executableDigest: 'b'.repeat(64) },
        secretVersionRefs: { secretVersionRefs: ['npm:prod#4'] },
        observedSha: { observedSha: 'e'.repeat(40) },
        projectId: { projectId: 'other-project' },
        subjectVersion: { subjectVersion: 'v2' },
      };
      const reviewed = liveCall(campaignManager, campaign, milestone);
      for (const [name, change] of Object.entries(mutations)) {
        const live = typeof change === 'function' ? change(reviewed) : { ...reviewed, ...change };
        assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, `drift:${name}`, 'operator-1', consented(consent, live)),
          (e) => e.code === 'EXACT_CALL_HASH_MISMATCH', name);
        held(campaignManager, campaign, milestone);
      }
      assert.equal(events().filter(e => e.action === 'approval_granted').length, 0);
      assert.equal(campaignManager._exactCallConsumeStore.has(exactCallConsumeKey(consent)), false, 'a rejected call must not consume the consent');

      // The unchanged call still goes through with the same consent.
      campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'unchanged', 'operator-1', consented(consent, liveCall(campaignManager, campaign, milestone)));
      assert.equal(milestoneOf(milestone, campaignManager, campaign).status, 'active');
    } finally { cleanup(); }
  });

  await test('expired consent is rejected (CONSENT_EXPIRED); a fresh one works', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager);
      const stale = consentFor(campaignManager, campaign, milestone, { nonce: 'stale', issuedAt: Date.now() - 10_000, expiresAt: Date.now() - 1_000 });
      assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'late', 'operator-1', consented(stale, liveCall(campaignManager, campaign, milestone))),
        (e) => e.code === 'CONSENT_EXPIRED');
      held(campaignManager, campaign, milestone);
      campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'on time', 'operator-1', consented(consentFor(campaignManager, campaign, milestone), liveCall(campaignManager, campaign, milestone)));
      assert.equal(milestoneOf(milestone, campaignManager, campaign).status, 'active');
    } finally { cleanup(); }
  });

  await test('the consent is bound to the approving operator and to the current request', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager);
      assert.throws(() => consentFor(campaignManager, campaign, milestone, { operatorId: '' }), (e) => e.code === 'CONSENT_MISSING_OPERATOR');
      const someoneElses = consentFor(campaignManager, campaign, milestone, { operatorId: 'operator-2' });
      assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'not mine', 'operator-1', consented(someoneElses, liveCall(campaignManager, campaign, milestone))),
        (e) => e.code === 'CONSENT_MISSING_OPERATOR');
      held(campaignManager, campaign, milestone);

      // A still-valid consent issued BEFORE the current request was opened approves nothing: a
      // re-request under a fresh request id invalidates what the operator reviewed earlier.
      campaignManager.requestApproval(PROJECT_ID, campaign.id, milestone.id, 're-review', 'operator-1');
      const old = consentFor(campaignManager, campaign, milestone, { nonce: 'old', issuedAt: Date.now() - 3_600_000, expiresAt: Date.now() + 3_600_000 });
      assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'stale review', 'operator-1', consented(old, liveCall(campaignManager, campaign, milestone))),
        (e) => e.code === 'APPROVAL_REQUEST_DRIFT');
      held(campaignManager, campaign, milestone);
      const fresh = consentFor(campaignManager, campaign, milestone, { nonce: 'fresh' });
      campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'fresh review', 'operator-1', consented(fresh, liveCall(campaignManager, campaign, milestone)));
      assert.equal(milestoneOf(milestone, campaignManager, campaign).status, 'active');
    } finally { cleanup(); }
  });

  await test('a consent for a different exact call than the one under review is rejected', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager);
      const campaignB = campaignManager.createCampaign(PROJECT_ID, { title: 'Other', description: 'c' });
      const otherMilestone = campaignManager.addMilestone(PROJECT_ID, campaignB.id, { title: 'Other deploy', requireApproval: true, exactCallDescriptor: deployDescriptor({ args: ['--to', 'staging'] }) });
      campaignManager.updateMilestoneStatus(PROJECT_ID, campaignB.id, otherMilestone.id, 'active', 'activate', 'system');
      const foreign = consentFor(campaignManager, campaignB, otherMilestone, { operatorId: 'operator-1' });
      assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'wrong call', 'operator-1', consented(foreign, liveCall(campaignManager, campaign, milestone))),
        (e) => e.code === 'EXACT_CALL_HASH_MISMATCH');
      held(campaignManager, campaign, milestone);
    } finally { cleanup(); }
  });

  await test('drift of blastClass, autoApproveOnEvidence, requestId or the bound descriptor since the request is rejected (APPROVAL_REQUEST_DRIFT)', async () => {
    const mutations = {
      blastClass: ms => { ms.blastClass = 'tests'; },
      autoApproveOnEvidence: ms => { ms.autoApproveOnEvidence = true; },
      requestId: ms => { ms.approvalRequestId = 'forged-request'; },
      exactCallHash: ms => { ms.exactCall.descriptor.args = ['--to', 'prod', '--force', '--purge']; },
    };
    for (const [field, mutate] of Object.entries(mutations)) {
      const { campaignManager, cleanup } = setup();
      try {
        const { campaign, milestone } = boundGate(campaignManager);
        const consent = consentFor(campaignManager, campaign, milestone);
        campaignManager._saveWithRetry(PROJECT_ID, (d) => { mutate(d.campaigns.find(c => c.id === campaign.id).milestones.find(m => m.id === milestone.id)); return d; });
        assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'drifted', 'operator-1', consented(consent, liveCall(campaignManager, campaign, milestone))),
          (e) => e.code === 'APPROVAL_REQUEST_DRIFT' && e.field === field, field);
        const stored = milestoneOf(milestone, campaignManager, campaign);
        assert.equal(stored.status, 'waiting_approval', field);
        assert.equal(stored.approvalState, 'pending', field);
        assert.equal(campaignManager._exactCallConsumeStore.has(exactCallConsumeKey(consent)), false, field);
      } finally { cleanup(); }
    }
  });

  await test('multi-milestone hold: granting one gate does not release a campaign that still has a gate waiting', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      campaignManager.setOnEvent((type, data) => emitted.push({ type, data }));
      var emitted = [];
      const campaign = campaignManager.createCampaign(PROJECT_ID, { title: 'Two gates', description: 'c' });
      const first = campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'first', requireApproval: true });
      const second = campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'second', requireApproval: true });
      campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, first.id, 'active', 'activate', 'system');
      campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, second.id, 'active', 'activate', 'system');
      assert.equal(campaignOf(campaign, campaignManager).status, 'awaiting_approval');

      campaignManager.approveMilestone(PROJECT_ID, campaign.id, first.id, 'first ok', 'operator-1');
      assert.equal(milestoneOf(first, campaignManager, campaign).status, 'active');
      assert.equal(milestoneOf(second, campaignManager, campaign).status, 'waiting_approval');
      assert.equal(campaignOf(campaign, campaignManager).status, 'awaiting_approval', 'the campaign was released while a gate still waits');
      assert.equal(emitted.filter(e => e.type === 'campaign:status_changed' && e.data.status === 'active').length, 0, 'no phantom active announcement');

      campaignManager.approveMilestone(PROJECT_ID, campaign.id, second.id, 'second ok', 'operator-1');
      assert.equal(campaignOf(campaign, campaignManager).status, 'active');
      assert.equal(emitted.filter(e => e.type === 'campaign:status_changed' && e.data.status === 'active').length, 1);
    } finally { cleanup(); }
  });

  await test('multi-milestone hold on rejection: rejecting one gate keeps the campaign held for the other', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const campaign = campaignManager.createCampaign(PROJECT_ID, { title: 'Reject one', description: 'c' });
      const first = campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'first', requireApproval: true });
      const second = campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'second', requireApproval: true });
      campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, first.id, 'active', 'activate', 'system');
      campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, second.id, 'active', 'activate', 'system');
      campaignManager.rejectMilestone(PROJECT_ID, campaign.id, first.id, 'rework', 'operator-1');
      assert.equal(milestoneOf(first, campaignManager, campaign).status, 'pending');
      assert.equal(campaignOf(campaign, campaignManager).status, 'awaiting_approval');
    } finally { cleanup(); }
  });

  await test('an operator-paused campaign is not released by an approval or a rejection, and no active status is announced', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      campaignManager.setOnEvent((type, data) => emitted.push({ type, data }));
      var emitted = [];
      const campaign = campaignManager.createCampaign(PROJECT_ID, { title: 'Paused', description: 'c' });
      const gated = campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'gated', requireApproval: true });
      const later = campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'later', requireApproval: true });
      campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, gated.id, 'active', 'activate', 'system');
      campaignManager.updateCampaignStatus(PROJECT_ID, campaign.id, 'paused', 'Operator hold', 'operator-1');
      assert.equal(campaignOf(campaign, campaignManager).status, 'paused');

      campaignManager.approveMilestone(PROJECT_ID, campaign.id, gated.id, 'approved while paused', 'operator-1');
      assert.equal(milestoneOf(gated, campaignManager, campaign).status, 'active');
      assert.equal(campaignOf(campaign, campaignManager).status, 'paused', 'an approval lifted the operator pause');
      assert.equal(emitted.filter(e => e.type === 'campaign:status_changed' && e.data.status === 'active').length, 0);

      campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, later.id, 'waiting_approval', 'ask', 'system');
      campaignManager.rejectMilestone(PROJECT_ID, campaign.id, later.id, 'no', 'operator-1');
      assert.equal(campaignOf(campaign, campaignManager).status, 'paused', 'a rejection lifted the operator pause');
      assert.equal(emitted.filter(e => e.type === 'campaign:status_changed' && e.data.status === 'active').length, 0);
    } finally { cleanup(); }
  });

  await test('autoApproveMilestone stays disconnected from exact-call consent: the policy path records no consent', async () => {
    const { campaignManager, cleanup } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager, { blastClass: 'tests', autoApproveOnEvidence: true });
      const decision = campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id, greenEvidence(), 'agent-requester');
      assert.equal(decision.autoApproved, true);
      const stored = milestoneOf(milestone, campaignManager, campaign);
      assert.equal(stored.status, 'active');
      assert.ok(!stored.approvalConsent, 'the policy path never mints or consumes a consent');
      assert.equal(stored.approvalPolicy.policy, AUTO_APPROVAL_POLICY_ID);
    } finally { cleanup(); }
  });

  // --- Round 2: P0 #2 / #3 / #4 + retry outcomes --------------------------------
  /**
   * Make the NEXT `_saveWithRetry` of `campaignManager` lose its first write: after the mutator ran
   * on the loaded snapshot, a second manager (same store) commits `concurrent(other)` and bumps the
   * version, so persistCampaigns throws CAMPAIGN_VERSION_CONFLICT and the CAS loop retries.
   */
  function conflictOnNextSave(campaignManager, stateManager, concurrent) {
    const originalLoad = campaignManager.load.bind(campaignManager);
    let armed = true;
    campaignManager.load = (projectId, options) => {
      const data = originalLoad(projectId, options);
      if (armed) {
        armed = false;
        concurrent(new CampaignManager(stateManager));
      }
      return data;
    };
    return () => { campaignManager.load = originalLoad; };
  }
  const spent = (campaignManager, consent) => campaignManager._exactCallConsumeStore.has(exactCallConsumeKey(consent));
  /**
   * Make the next `_saveWithRetryScoped` call of `campaignManager` lose its FIRST CAS write: the
   * load inside that scoped save happens, then `concurrent(other)` commits and bumps the version,
   * so the mutator runs once on stale data and persistCampaigns throws CAMPAIGN_VERSION_CONFLICT.
   * Loads before the scoped save (e.g. the caller reading the milestone) do not trigger it.
   * Returns `{ restore, loadCount }`.
   */
  function conflictOnNextScopedSave(campaignManager, stateManager, concurrent) {
    const originalLoad = campaignManager.load.bind(campaignManager);
    const originalScoped = campaignManager._saveWithRetryScoped;
    let loads = 0;
    campaignManager._saveWithRetryScoped = function (...args) {
      campaignManager.load = (projectId, options) => {
        const data = originalLoad(projectId, options);
        loads++;
        if (loads === 1) concurrent(new CampaignManager(stateManager));
        return data;
      };
      try { return originalScoped.apply(this, args); } finally {
        campaignManager.load = originalLoad;
        campaignManager._saveWithRetryScoped = originalScoped;
      }
    };
    return { loadCount: () => loads };
  }
  const announcements = (campaignManager) => {
    const emitted = [];
    campaignManager.setOnEvent((type, data) => emitted.push({ type, data }));
    return emitted;
  };

  await test('P0 #2: a bound gate with consent but NO live descriptor stays held and spends nothing (LIVE_DESCRIPTOR_REQUIRED)', async () => {
    const { campaignManager, cleanup, events } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager);
      const consent = consentFor(campaignManager, campaign, milestone);
      assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'consent alone', 'operator-1', { consent }),
        (e) => e.code === 'LIVE_DESCRIPTOR_REQUIRED');
      held(campaignManager, campaign, milestone);
      assert.equal(spent(campaignManager, consent), false, 'a held approval must not spend the consent');
      assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'empty live call', 'operator-1', consented(consent, null)),
        (e) => e.code === 'LIVE_DESCRIPTOR_REQUIRED');
      held(campaignManager, campaign, milestone);
      assert.equal(spent(campaignManager, consent), false);
      assert.equal(events().filter(e => e.action === 'approval_granted').length, 0);
      // The same consent still approves once the executor supplies the live call.
      campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'with live call', 'operator-1', consented(consent, liveCall(campaignManager, campaign, milestone)));
      assert.equal(milestoneOf(milestone, campaignManager, campaign).status, 'active');
    } finally { cleanup(); }
  });

  await test('P0 #2: an incomplete persisted freeze holds a bound gate (operator AND policy path) without spending consent', async () => {
    const breakages = {
      'no freeze': ms => { ms.approvalFreeze = null; },
      'empty freeze hash': ms => { ms.approvalFreeze.exactCallHash = null; },
      'no request id': ms => { ms.approvalRequestId = null; ms.approvalFreeze.requestId = null; },
      'no request time': ms => { delete ms.approvalFreeze.requestedAt; },
      'no milestone identity': ms => { delete ms.approvalFreeze.milestoneId; },
    };
    for (const [name, breakFreeze] of Object.entries(breakages)) {
      const { campaignManager, cleanup, events } = setup();
      try {
        const { campaign, milestone } = boundGate(campaignManager, { blastClass: 'tests', autoApproveOnEvidence: true });
        const consent = consentFor(campaignManager, campaign, milestone);
        campaignManager._saveWithRetry(PROJECT_ID, (d) => { breakFreeze(d.campaigns.find(c => c.id === campaign.id).milestones.find(m => m.id === milestone.id)); return d; });
        assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, name, 'operator-1', consented(consent, liveCall(campaignManager, campaign, milestone))),
          (e) => ['APPROVAL_FREEZE_INCOMPLETE', 'APPROVAL_REQUEST_DRIFT'].includes(e.code), name);
        held(campaignManager, campaign, milestone);
        assert.equal(spent(campaignManager, consent), false, `${name}: consent spent on a held gate`);
        assert.throws(() => campaignManager.autoApproveMilestone(PROJECT_ID, campaign.id, milestone.id, greenEvidence(), 'agent-requester'),
          (e) => ['APPROVAL_FREEZE_INCOMPLETE', 'APPROVAL_REQUEST_DRIFT'].includes(e.code), `${name}: policy path approved an unfrozen gate`);
        held(campaignManager, campaign, milestone);
        assert.equal(events().filter(e => e.action === 'approval_granted').length, 0, name);
      } finally { cleanup(); }
    }
  });

  await test('P0 #3: consent is bound to the pending requestId + milestone; a replacement request at the SAME millisecond rejects stale consent', async () => {
    const { campaignManager, cleanup, events } = setup();
    const RealDate = Date;
    const FIXED = 1_760_000_000_000;
    global.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [FIXED])); }
      static now() { return FIXED; }
    };
    try {
      const { campaign, milestone } = boundGate(campaignManager);
      const firstRequestId = milestoneOf(milestone, campaignManager, campaign).approvalRequestId;
      const reviewed = consentFor(campaignManager, campaign, milestone, { nonce: 'reviewed-first' });
      assert.equal(reviewed.binding.requestId, firstRequestId, 'consent issuance binds the pending request');
      assert.equal(reviewed.binding.milestoneId, milestone.id, 'consent issuance binds the milestone identity');
      assert.equal(reviewed.binding.campaignId, campaign.id);

      // The request is replaced under a fixed clock: same approvalRequestedAt millisecond, new request id.
      campaignManager.requestApproval(PROJECT_ID, campaign.id, milestone.id, 're-review', 'operator-1');
      const replaced = milestoneOf(milestone, campaignManager, campaign);
      assert.notEqual(replaced.approvalRequestId, firstRequestId);
      assert.equal(replaced.approvalRequestedAt, new RealDate(FIXED).toISOString(), 'same millisecond as the reviewed request');
      assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'stale consent', 'operator-1', consented(reviewed, liveCall(campaignManager, campaign, milestone))),
        (e) => e.code === 'APPROVAL_REQUEST_DRIFT' && e.field === 'requestId');
      held(campaignManager, campaign, milestone);
      assert.equal(spent(campaignManager, reviewed), false);
      assert.equal(events().filter(e => e.action === 'approval_granted').length, 0);

      // Fresh consent for the replacement request approves; the record names the request it answered.
      const fresh = consentFor(campaignManager, campaign, milestone, { nonce: 'fresh' });
      campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'fresh review', 'operator-1', consented(fresh, liveCall(campaignManager, campaign, milestone)));
      const stored = milestoneOf(milestone, campaignManager, campaign);
      assert.equal(stored.status, 'active');
      assert.equal(stored.approvalConsent.requestId, replaced.approvalRequestId);
      // Issuance itself refuses to bind to anything but the pending request.
      campaignManager.requestApproval(PROJECT_ID, campaign.id, milestone.id, 'ask again', 'operator-1');
      assert.throws(() => campaignManager.createMilestoneConsent(PROJECT_ID, campaign.id, milestone.id, { operatorId: 'operator-1', expiresAt: FIXED + 1, requestId: firstRequestId }),
        /is not the pending request/);
    } finally {
      global.Date = RealDate;
      cleanup();
    }
  });

  await test('P0 #3: the requestId binding is re-verified on EVERY CAS write attempt (a request replaced mid-write is not approved)', async () => {
    const { campaignManager, stateManager, cleanup, events } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager);
      const consent = consentFor(campaignManager, campaign, milestone);
      // Between the first attempt's load and its persist, the request is replaced by a fresh one.
      const conflict = conflictOnNextScopedSave(campaignManager, stateManager,
        (other) => other.requestApproval(PROJECT_ID, campaign.id, milestone.id, 'operator re-requested', 'operator-9'));
      const live = liveCall(campaignManager, campaign, milestone);
      assert.throws(() => campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'approved a replaced request', 'operator-1', consented(consent, live)),
        (e) => e.code === 'APPROVAL_REQUEST_DRIFT' && e.field === 'requestId');
      assert.equal(conflict.loadCount(), 2, 'the CAS write did not retry on fresh state');
      held(campaignManager, campaign, milestone);
      assert.equal(spent(campaignManager, consent), false, 'the stale consent was spent on the abandoned attempt');
      assert.equal(events().filter(e => e.action === 'approval_granted').length, 0);
    } finally { cleanup(); }
  });

  await test('P0 #4: a version conflict between load and persist still writes ONE complete freeze + waiting_approval/pending + a held campaign', async () => {
    const { campaignManager, stateManager, cleanup } = setup();
    try {
      const campaign = campaignManager.createCampaign(PROJECT_ID, { title: 'Gated', description: 'c' });
      const milestone = campaignManager.addMilestone(PROJECT_ID, campaign.id, { title: 'Deploy', requireApproval: true, exactCallDescriptor: deployDescriptor() });
      const emitted = announcements(campaignManager);
      // The concurrent writer keeps the campaign active (adds a milestone): only the version moves.
      const restore = conflictOnNextSave(campaignManager, stateManager, (other) => other.addMilestone(PROJECT_ID, campaign.id, { title: 'concurrent' }));
      campaignManager.updateMilestoneStatus(PROJECT_ID, campaign.id, milestone.id, 'active', 'activate', 'system');
      restore();
      const stored = milestoneOf(milestone, campaignManager, campaign);
      assert.equal(stored.status, 'waiting_approval', 'the retry lost the approval hold');
      assert.equal(stored.approvalState, 'pending');
      assert.equal(typeof stored.approvalRequestId, 'string');
      assert.ok(stored.approvalRequestId);
      assert.equal(stored.approvalFreeze.requestId, stored.approvalRequestId, 'the freeze names the request it froze');
      assert.equal(stored.approvalFreeze.milestoneId, milestone.id);
      assert.equal(stored.approvalFreeze.exactCallHash, stored.exactCall?.exactCallHash ?? null);
      assert.equal(stored.approvalFreeze.requestedAt, stored.approvalRequestedAt);
      assert.equal(campaignOf(campaign, campaignManager).status, 'awaiting_approval', 'the campaign was not held');
      assert.equal(emitted.filter(e => e.type === 'campaign:status_changed' && e.data.status === 'active').length, 0, 'a phantom active announcement');
      assert.equal(emitted.filter(e => e.type === 'campaign:approval_requested').length, 1, 'exactly one approval request announced');
    } finally { cleanup(); }
  });

  await test('P1 outcomes: an approval and a rejection never announce `active` for a campaign an operator paused mid-write', async () => {
    for (const decide of ['approve', 'reject']) {
      const { campaignManager, stateManager, cleanup } = setup();
      try {
        const { campaign, milestone } = gatedMilestone(campaignManager);
        const emitted = announcements(campaignManager);
        const restore = conflictOnNextSave(campaignManager, stateManager, (other) => other.updateCampaignStatus(PROJECT_ID, campaign.id, 'paused', 'Operator hold', 'operator-2'));
        if (decide === 'approve') campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'ok', 'operator-1');
        else campaignManager.rejectMilestone(PROJECT_ID, campaign.id, milestone.id, 'no', 'operator-1');
        restore();
        assert.equal(campaignOf(campaign, campaignManager).status, 'paused', `${decide}: the stored campaign status`);
        assert.equal(emitted.filter(e => e.type === 'campaign:status_changed' && e.data.status === 'active').length, 0, `${decide}: announced active for a paused campaign`);
      } finally { cleanup(); }
    }
  });

  await test('P1 outcomes: a version conflict after consumption hands the consent back — the retry approves once, no re-review needed', async () => {
    const { campaignManager, stateManager, cleanup, events } = setup();
    try {
      const { campaign, milestone } = boundGate(campaignManager);
      const consent = consentFor(campaignManager, campaign, milestone);
      // An unrelated writer (adds a milestone) commits between the approval's load and its persist.
      const conflict = conflictOnNextScopedSave(campaignManager, stateManager, (other) => other.addMilestone(PROJECT_ID, campaign.id, { title: 'concurrent' }));
      const live = liveCall(campaignManager, campaign, milestone);
      campaignManager.approveMilestone(PROJECT_ID, campaign.id, milestone.id, 'reviewed once', 'operator-1', consented(consent, live));
      assert.equal(conflict.loadCount(), 2, 'the CAS write did not retry on fresh state');
      const stored = milestoneOf(milestone, campaignManager, campaign);
      assert.equal(stored.status, 'active', 'a version conflict cost the operator the review');
      assert.equal(stored.approvalConsent.nonce, consent.nonce);
      assert.equal(campaignOf(campaign, campaignManager).status, 'active', 'the retried approval did not resume the campaign');
      assert.equal(campaignOf(campaign, campaignManager).milestones.some(m => m.title === 'concurrent'), true, 'the retry ran on the concurrent writer\'s state');
      assert.equal(spent(campaignManager, consent), true, 'consumed exactly once');
      assert.equal(events().filter(e => e.action === 'approval_granted').length, 1, 'announced exactly once');
    } finally { cleanup(); }
  });
}

await runTests();

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
