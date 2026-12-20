// test/unit/auto-approval-policy.test.js
// Unit tests for evaluateAutoApprovalPolicy — the deterministic, fail-closed gate that decides
// whether an agent-supplied evidence bundle may replace an operator approval.

import { strict as assert } from 'assert';
import {
  AUTO_APPROVAL_POLICY_ID, AUTO_APPROVAL_PRINCIPAL, HIGH_BLAST_CLASSES, LOW_BLAST_CLASSES,
  evaluateAutoApprovalPolicy,
} from '../../src/auto-approval-policy.js';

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
  }
}

console.log('test/unit/auto-approval-policy.test.js');

const FINAL_SHA = 'a'.repeat(40);
const STALE_SHA = 'b'.repeat(40);

/** A fully green evidence bundle: passed verdict, both anchors bound to the final SHA, independent fresh checker. */
function greenEvidence(overrides = {}) {
  return {
    verdict: 'passed',
    finalSha: FINAL_SHA,
    requiredAnchors: ['unit', 'e2e'],
    anchors: [
      { anchorId: 'unit', outcome: 'passed', boundSha: FINAL_SHA },
      { anchorId: 'e2e', outcome: 'passed', boundSha: FINAL_SHA },
    ],
    anchorSetSha256: 'e'.repeat(64),
    checker: { agentId: 'reviewer-b', instanceId: 'reviewer-b', verdict: 'passed', boundSha: FINAL_SHA, reportSha256: 'c'.repeat(64), freshContext: true },
    workerAgentIds: ['worker-a'],
    workerInstanceIds: ['worker-a'],
    workerlessGraph: false,
    ...overrides,
  };
}

const lowBlast = (evidence = {}, extra = {}) => evaluateAutoApprovalPolicy({
  autoApproveRequested: true, blastClass: 'tests', evidence, ...extra,
});

async function runTests() {
  await test('exports a disjoint, explicit blast-class taxonomy', () => {
    for (const cls of HIGH_BLAST_CLASSES) assert.ok(!LOW_BLAST_CLASSES.includes(cls), `${cls} is both high and low`);
    for (const cls of ['production_deploy', 'main_merge', 'data_migration', 'data_deletion', 'schema_change',
      'breaking_api_change', 'external_send', 'auth_permissions_tos', 'billing_payment']) {
      assert.ok(HIGH_BLAST_CLASSES.includes(cls), `missing high-blast class ${cls}`);
    }
    assert.equal(AUTO_APPROVAL_PRINCIPAL, 'policy:auto-approval');
    assert.equal(AUTO_APPROVAL_POLICY_ID, 'auto-approval-evidence-v1');
  });

  await test('(i) low-blast + all evidence green → auto-approved with a complete audit record', () => {
    const decision = lowBlast(greenEvidence());
    assert.equal(decision.autoApproved, true);
    assert.equal(decision.code, 'AUTO_APPROVED');
    assert.equal(decision.audit.policy, AUTO_APPROVAL_POLICY_ID);
    assert.equal(decision.audit.blastClass, 'tests');
    assert.equal(decision.audit.finalSha, FINAL_SHA);
    assert.equal(decision.audit.checker.agentId, 'reviewer-b');
    assert.equal(decision.audit.checker.reportSha256, 'c'.repeat(64));
    assert.equal(decision.audit.checker.boundSha, FINAL_SHA);
    assert.deepEqual(decision.audit.anchors, [{ anchorId: 'unit', boundSha: FINAL_SHA }, { anchorId: 'e2e', boundSha: FINAL_SHA }]);
    assert.equal(decision.audit.anchorSetSha256, 'e'.repeat(64), 'the audit carries the canonical anchor-set digest');
    assert.deepEqual(decision.audit.workerAgentIds, ['worker-a']);
    assert.deepEqual(decision.audit.workerInstanceIds, ['worker-a']);
    assert.ok(Number.isFinite(Date.parse(decision.audit.decidedAt)));
  });

  await test('the audit requires the canonical anchor-set digest — an approval without it is never granted', () => {
    assert.equal(lowBlast(greenEvidence({ anchorSetSha256: undefined })).code, 'ANCHOR_SET_DIGEST_MISSING');
    for (const bad of [null, '', 'abc', 'E'.repeat(64), `${'e'.repeat(64)} `, 42]) {
      assert.equal(lowBlast(greenEvidence({ anchorSetSha256: bad })).code, 'ANCHOR_SET_DIGEST_MISSING', `digest ${String(bad)}`);
    }
    // Anchor identities still bind the decision even when the digest is supplied.
    assert.equal(lowBlast(greenEvidence({ anchors: [{ anchorId: 'e2e', outcome: 'passed', boundSha: FINAL_SHA }] })).code, 'ANCHORS_MISSING');
  });

  await test('(ii) low-blast + a required anchor is missing → held, no audit approval record', () => {
    const decision = lowBlast(greenEvidence({ anchors: [{ anchorId: 'unit', outcome: 'passed', boundSha: FINAL_SHA }] }));
    assert.equal(decision.autoApproved, false);
    assert.equal(decision.code, 'ANCHORS_MISSING');
    assert.equal(decision.audit, null);
  });

  await test('(ii) low-blast + no required anchors declared at all → held', () => {
    assert.equal(lowBlast(greenEvidence({ requiredAnchors: [] })).code, 'ANCHORS_MISSING');
    assert.equal(lowBlast(greenEvidence({ requiredAnchors: undefined })).code, 'ANCHORS_MISSING');
  });

  await test('(ii) low-blast + a required anchor bound to a stale SHA → held', () => {
    const decision = lowBlast(greenEvidence({ anchors: [
      { anchorId: 'unit', outcome: 'passed', boundSha: STALE_SHA },
      { anchorId: 'e2e', outcome: 'passed', boundSha: FINAL_SHA },
    ] }));
    assert.equal(decision.autoApproved, false);
    assert.equal(decision.code, 'ANCHOR_STALE');
    assert.equal(decision.audit, null);
  });

  await test('(ii) low-blast + an anchor that did not pass → held', () => {
    assert.equal(lowBlast(greenEvidence({ anchors: [
      { anchorId: 'unit', outcome: 'failed', boundSha: FINAL_SHA },
      { anchorId: 'e2e', outcome: 'passed', boundSha: FINAL_SHA },
    ] })).code, 'ANCHOR_NOT_PASSED');
    assert.equal(lowBlast(greenEvidence({ anchors: [
      { anchorId: 'unit', outcome: 'indeterminate', boundSha: FINAL_SHA },
      { anchorId: 'e2e', outcome: 'passed', boundSha: FINAL_SHA },
    ] })).code, 'ANCHOR_NOT_PASSED');
  });

  await test('(ii) low-blast + duplicate proofs for one anchor → held', () => {
    const decision = lowBlast(greenEvidence({ anchors: [
      { anchorId: 'unit', outcome: 'passed', boundSha: FINAL_SHA },
      { anchorId: 'unit', outcome: 'passed', boundSha: FINAL_SHA },
      { anchorId: 'e2e', outcome: 'passed', boundSha: FINAL_SHA },
    ] }));
    assert.equal(decision.autoApproved, false);
    assert.equal(decision.code, 'ANCHORS_MISSING');
  });

  await test('(ii) low-blast + verdict not passed → held even with perfect anchors', () => {
    for (const verdict of ['failed', 'flagged', null, undefined, 'Passed']) {
      assert.equal(lowBlast(greenEvidence({ verdict })).code, 'VERDICT_NOT_PASSED', `verdict ${verdict}`);
    }
  });

  await test('(ii) low-blast + checker rejected → held', () => {
    const decision = lowBlast(greenEvidence({ checker: { ...greenEvidence().checker, verdict: 'rejected' } }));
    assert.equal(decision.autoApproved, false);
    assert.equal(decision.code, 'CHECKER_NOT_PASSED');
    assert.equal(lowBlast(greenEvidence({ checker: null })).code, 'CHECKER_NOT_PASSED');
  });

  await test('(ii) low-blast + checker proof bound to a stale SHA → held', () => {
    assert.equal(lowBlast(greenEvidence({ checker: { ...greenEvidence().checker, boundSha: STALE_SHA } })).code, 'CHECKER_STALE');
  });

  await test('(ii) low-blast + same agent implemented and checked → held', () => {
    const decision = lowBlast(greenEvidence({ checker: { ...greenEvidence().checker, agentId: 'worker-a' } }));
    assert.equal(decision.autoApproved, false);
    assert.equal(decision.code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(decision.audit, null);
  });

  await test('(ii) low-blast + checker identity cannot be established → held', () => {
    assert.equal(lowBlast(greenEvidence({ checker: { ...greenEvidence().checker, agentId: null } })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ checker: { ...greenEvidence().checker, agentId: '' } })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ workerAgentIds: ['worker-a', null] })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ workerAgentIds: 'worker-a' })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ workerAgentIds: undefined })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ checker: { ...greenEvidence().checker, instanceId: 'shared-instance' }, workerInstanceIds: ['shared-instance'] })).code,
      'CHECKER_NOT_INDEPENDENT');
  });

  await test('(P1) identities must be real: instance IDs, worker instance IDs, and whitespace-only values', () => {
    const base = greenEvidence();
    assert.equal(lowBlast(greenEvidence({ checker: { ...base.checker, instanceId: null } })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ checker: { ...base.checker, instanceId: '  ' } })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ checker: { ...base.checker, instanceId: 'reviewer-b ' } })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ workerInstanceIds: undefined })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ workerInstanceIds: [] })).code, 'CHECKER_NOT_INDEPENDENT', 'one identity per worker');
    assert.equal(lowBlast(greenEvidence({ workerInstanceIds: [null] })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ workerAgentIds: [' worker-a'], workerInstanceIds: ['worker-a'] })).code, 'CHECKER_NOT_INDEPENDENT');
    assert.equal(lowBlast(greenEvidence({ workerAgentIds: ['worker-a'], workerInstanceIds: ['worker-a\t'] })).code, 'CHECKER_NOT_INDEPENDENT');
  });

  await test('(P1) an empty worker list only passes for a proven workerless graph', () => {
    const workerless = greenEvidence({ workerAgentIds: [], workerInstanceIds: [] });
    assert.equal(lowBlast(workerless).code, 'CHECKER_NOT_INDEPENDENT', 'an identified checker with no recorded workers does not prove independence');
    assert.equal(lowBlast({ ...workerless, workerlessGraph: true }).autoApproved, true);
  });

  await test('(P1) SHA and digest strings must be well-formed, not merely non-empty', () => {
    assert.equal(lowBlast(greenEvidence({ finalSha: 'a'.repeat(39) })).code, 'FINAL_SHA_INVALID');
    assert.equal(lowBlast(greenEvidence({ finalSha: 'Z'.repeat(40) })).code, 'FINAL_SHA_INVALID');
    assert.equal(lowBlast(greenEvidence({ checker: { ...greenEvidence().checker, reportSha256: 'not-a-digest' } })).code, 'CHECKER_REPORT_MISSING');
    assert.equal(lowBlast(greenEvidence({ checker: { ...greenEvidence().checker, reportSha256: 'c'.repeat(63) } })).code, 'CHECKER_REPORT_MISSING');
  });

  await test('a protected target always requires an operator, whatever the blast label or evidence', () => {
    const decision = lowBlast(greenEvidence(), { protectedTarget: true });
    assert.equal(decision.autoApproved, false);
    assert.equal(decision.code, 'PROTECTED_TARGET_REQUIRES_OPERATOR');
    assert.equal(decision.audit, null);
    assert.equal(lowBlast(greenEvidence(), { protectedTarget: false }).autoApproved, true);
    // A high-blast label on a protected target is still reported as high-blast (decided first).
    assert.equal(lowBlast(greenEvidence(), { blastClass: 'billing_payment', protectedTarget: true }).code, 'HIGH_BLAST_REQUIRES_OPERATOR');
  });

  await test('(ii) low-blast + checker ran in a non-fresh context → held', () => {
    for (const freshContext of [false, undefined, 'yes', null]) {
      assert.equal(lowBlast(greenEvidence({ checker: { ...greenEvidence().checker, freshContext } })).code, 'CHECKER_NOT_FRESH');
    }
  });

  await test('(ii) low-blast + checker report digest missing → held', () => {
    assert.equal(lowBlast(greenEvidence({ checker: { ...greenEvidence().checker, reportSha256: null } })).code, 'CHECKER_REPORT_MISSING');
  });

  await test('(ii) low-blast + missing final SHA → held', () => {
    assert.equal(lowBlast(greenEvidence({ finalSha: null })).code, 'FINAL_SHA_MISSING');
    assert.equal(lowBlast(greenEvidence({ finalSha: '' })).code, 'FINAL_SHA_MISSING');
  });

  await test('every high-blast class fails closed to the operator even with fully green evidence', () => {
    for (const cls of HIGH_BLAST_CLASSES) {
      const decision = evaluateAutoApprovalPolicy({ autoApproveRequested: true, blastClass: cls, evidence: greenEvidence() });
      assert.equal(decision.autoApproved, false, cls);
      assert.equal(decision.code, 'HIGH_BLAST_REQUIRES_OPERATOR', cls);
      assert.equal(decision.audit, null, `${cls} must not produce an approval record`);
    }
  });

  await test('high-blast is decided before any evidence is even looked at', () => {
    const decision = evaluateAutoApprovalPolicy({ autoApproveRequested: true, blastClass: 'production_deploy', evidence: null });
    assert.equal(decision.code, 'HIGH_BLAST_REQUIRES_OPERATOR');
  });

  await test('an unclassified blast class is never auto-approved', () => {
    for (const blastClass of [null, undefined, '', 'tests ', 'TESTS', 'low', 'unknown_class', 42, {}]) {
      const decision = evaluateAutoApprovalPolicy({ autoApproveRequested: true, blastClass, evidence: greenEvidence() });
      assert.equal(decision.autoApproved, false, `class ${String(blastClass)}`);
      assert.equal(decision.code, 'BLAST_CLASS_UNCLASSIFIED', `class ${String(blastClass)}`);
    }
  });

  await test('auto-approve must be explicitly requested — nothing is approved by default', () => {
    for (const autoApproveRequested of [false, undefined, null, 'true', 1]) {
      const decision = evaluateAutoApprovalPolicy({ autoApproveRequested, blastClass: 'tests', evidence: greenEvidence() });
      assert.equal(decision.autoApproved, false);
      assert.equal(decision.code, 'AUTO_APPROVAL_NOT_REQUESTED');
    }
    const absent = evaluateAutoApprovalPolicy({ blastClass: 'tests', evidence: greenEvidence() });
    assert.equal(absent.autoApproved, false);
    assert.equal(absent.code, 'AUTO_APPROVAL_NOT_REQUESTED');
  });

  await test('a missing or malformed evidence object holds', () => {
    assert.equal(lowBlast(null).autoApproved, false);
    assert.equal(lowBlast(undefined).autoApproved, false);
    assert.equal(lowBlast('passed').autoApproved, false);
    assert.equal(lowBlast({ ...greenEvidence(), anchors: 'yes' }).autoApproved, false);
  });
}

await runTests();

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
