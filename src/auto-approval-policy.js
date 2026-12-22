/**
 * Auto-approval policy for low-blast evidence gates (campaign milestones and Loop run promotion).
 *
 * Both gates stay operator-only unless the gate opted in (`autoApproveOnEvidence`) AND this policy
 * says yes. The policy is deterministic and fail-closed: every missing, malformed or stale input
 * holds the gate, and every high-blast class falls through to the operator check before any
 * evidence is even looked at.
 *
 * A gate MAY be auto-approved only when ALL of these hold:
 *   - auto-approval was explicitly requested on the gate (opt-in flag),
 *   - the blast class is an explicitly classified LOW-blast class,
 *   - the gate is not a protected target (a protected PR branch always needs an operator),
 *   - the verification verdict is exactly 'passed',
 *   - a final source SHA exists and EVERY required anchor proof is present exactly once,
 *     passed, and bound to that SHA, and the caller supplied the canonical anchor-set digest,
 *   - an independent checker passed, bound its proof to the same SHA, produced a report digest,
 *     ran in a fresh context, and is a different agent/instance from every implementing worker.
 */

const GIT_SHA_RE = /^[0-9a-f]{40}$/,
  SHA256_RE = /^[0-9a-f]{64}$/;

export const AUTO_APPROVAL_POLICY_ID = 'auto-approval-evidence-v1';

/** Principal of record for every policy approval — never the requesting agent or operator. */
export const AUTO_APPROVAL_PRINCIPAL = 'policy:auto-approval';

/** Blast classes that always require an operator, regardless of evidence. */
export const HIGH_BLAST_CLASSES = Object.freeze([
  'production_deploy',
  'main_merge',
  'data_migration',
  'data_deletion',
  'schema_change',
  'breaking_api_change',
  'external_send',
  'auth_permissions_tos',
  'billing_payment',
]);

/** The only classes eligible for auto-approval. Anything else is unclassified and holds. */
export const LOW_BLAST_CLASSES = Object.freeze([
  'code_change',
  'tests',
  'documentation',
  'analysis',
  'refactor',
  'tooling',
]);

export function isKnownBlastClass(blastClass) {
  return typeof blastClass === 'string' && (HIGH_BLAST_CLASSES.includes(blastClass) || LOW_BLAST_CLASSES.includes(blastClass));
}

function isId(value) {
  // An identity is a non-empty string with no surrounding whitespace; padded or blank values are not identities.
  return typeof value === 'string' && value.trim().length > 0 && value.trim() === value;
}

/**
 * @param {object} input
 * @param {boolean} input.autoApproveRequested  the gate's opt-in flag (not the caller's wish alone)
 * @param {string|null} input.blastClass        the gate's explicit blast classification
 * @param {boolean} [input.protectedTarget]     the gate protects a target that needs a human (e.g. a protected PR branch)
 * @param {object} input.evidence
 *   { verdict, finalSha, requiredAnchors: string[], anchorSetSha256,
 *     anchors: [{anchorId, outcome, boundSha}],
 *     checker: {agentId, instanceId, verdict, boundSha, reportSha256, freshContext},
 *     workerAgentIds: string[], workerInstanceIds: string[], workerlessGraph: boolean,
 *     sessionBinding: string|null, hold: {code, detail}|null }  `hold` is the caller's own fail-closed
 *   verdict on the work (campaign gates: unfinished, unattributed or unreadable work, a source tip the
 *   proofs are not bound to); it decides before any proof is read.
 *   `sessionBinding` (loop runs) is the first defect in the checker/worker
 *   session history, or null when complete; it is absent for gates whose caller evidence is trusted as-is.
 *   `anchorSetSha256` is the canonical digest over the selected anchor proofs
 *   (loop-evidence.js computeAnchorSetSha256); an offline verifier recomputes it from the packet.
 * @param {Date} [input.now]
 * @returns {{ autoApproved: boolean, code: string, detail: string|null, decidedAt: string,
 *            audit: object|null }}  `audit` is the durable approval record; it is null unless approved.
 */
export function evaluateAutoApprovalPolicy({
  autoApproveRequested = false, blastClass = null, protectedTarget = false, evidence = {}, now = new Date(),
} = {}) {
  const decidedAt = now.toISOString();
  const hold = (code, detail = null) => ({ autoApproved: false, code, detail, decidedAt, audit: null });

  if (autoApproveRequested !== true) return hold('AUTO_APPROVAL_NOT_REQUESTED');
  if (!isKnownBlastClass(blastClass)) return hold('BLAST_CLASS_UNCLASSIFIED', `blast class "${blastClass}" is not an explicit low- or high-blast class`);
  // Decided before any evidence is read: a green bundle never upgrades a high-blast gate.
  if (HIGH_BLAST_CLASSES.includes(blastClass)) return hold('HIGH_BLAST_REQUIRES_OPERATOR', `blast class "${blastClass}" always requires an operator`);
  if (protectedTarget === true) return hold('PROTECTED_TARGET_REQUIRES_OPERATOR', 'a protected target always requires an operator');

  const source = evidence && typeof evidence === 'object' && !Array.isArray(evidence) ? evidence : {};
  const {
    verdict, finalSha, requiredAnchors, anchors, anchorSetSha256, checker, workerAgentIds, workerInstanceIds, workerlessGraph,
    sessionBinding, hold: callerHold,
  } = source;

  // The caller's own fail-closed verdict on the work the evidence is about (unresolved, unfinished
  // or unattributed work, a source tip the proofs are not bound to): final, never outvoted by proofs.
  if (callerHold && typeof callerHold === 'object' && typeof callerHold.code === 'string') {
    return hold(callerHold.code, typeof callerHold.detail === 'string' ? callerHold.detail : null);
  }
  if (verdict !== 'passed') return hold('VERDICT_NOT_PASSED', `verdict is "${verdict}", not "passed"`);
  if (!isId(finalSha)) return hold('FINAL_SHA_MISSING', 'no final source SHA to bind proofs to');
  if (!GIT_SHA_RE.test(finalSha)) return hold('FINAL_SHA_INVALID', `final source SHA "${finalSha}" is not a 40-hex Git SHA`);

  if (!Array.isArray(anchors) || !Array.isArray(requiredAnchors) || requiredAnchors.length === 0) {
    return hold('ANCHORS_MISSING', 'no required anchors were declared');
  }
  if (typeof anchorSetSha256 !== 'string' || !SHA256_RE.test(anchorSetSha256)) {
    return hold('ANCHOR_SET_DIGEST_MISSING', 'the canonical digest of the selected anchor proofs is missing or malformed');
  }
  const anchorsById = new Map();
  for (const anchor of anchors) {
    const list = anchorsById.get(anchor?.anchorId) || [];
    list.push(anchor);
    anchorsById.set(anchor?.anchorId, list);
  }
  for (const anchorId of requiredAnchors) {
    const proofs = anchorsById.get(anchorId) || [];
    if (proofs.length !== 1) return hold('ANCHORS_MISSING', `anchor "${anchorId}" has ${proofs.length} proofs, expected exactly 1`);
    const [proof] = proofs;
    if (proof.outcome !== 'passed') return hold('ANCHOR_NOT_PASSED', `anchor "${anchorId}" outcome is "${proof.outcome}"`);
    if (proof.boundSha !== finalSha) return hold('ANCHOR_STALE', `anchor "${anchorId}" is bound to ${proof.boundSha}, final SHA is ${finalSha}`);
  }

  if (!checker || checker.verdict !== 'passed') return hold('CHECKER_NOT_PASSED', 'the independent checker did not pass');
  if (checker.boundSha !== finalSha) return hold('CHECKER_STALE', `checker proof is bound to ${checker.boundSha}, final SHA is ${finalSha}`);
  if (typeof checker.reportSha256 !== 'string' || !SHA256_RE.test(checker.reportSha256)) {
    return hold('CHECKER_REPORT_MISSING', 'the checker produced no valid report digest');
  }
  if (typeof sessionBinding === 'string') {
    return hold(sessionBinding, 'the checker review is not bound to a recorded session no worker attempt shares');
  }
  if (checker.freshContext !== true) return hold('CHECKER_NOT_FRESH', 'the checker did not run in a fresh context');
  if (!isId(checker.agentId) || !isId(checker.instanceId) || !Array.isArray(workerAgentIds) || !Array.isArray(workerInstanceIds) ||
      workerInstanceIds.length !== workerAgentIds.length) {
    return hold('CHECKER_NOT_INDEPENDENT', 'checker or worker identities are not recorded');
  }
  if (workerAgentIds.length === 0 && workerlessGraph !== true) {
    return hold('CHECKER_NOT_INDEPENDENT', 'no implementing worker is recorded and the graph is not proven workerless');
  }
  if (workerAgentIds.some(id => !isId(id)) || workerInstanceIds.some(id => !isId(id))) {
    return hold('CHECKER_NOT_INDEPENDENT', 'a worker identity is not recorded');
  }
  if (workerAgentIds.includes(checker.agentId)) return hold('CHECKER_NOT_INDEPENDENT', `checker "${checker.agentId}" also implemented the work`);
  if (workerInstanceIds.includes(checker.instanceId)) {
    return hold('CHECKER_NOT_INDEPENDENT', `checker instance "${checker.instanceId}" also implemented the work`);
  }

  const auditAnchors = anchors.map(a => ({ anchorId: a.anchorId, boundSha: a.boundSha }));
  return {
    autoApproved: true,
    code: 'AUTO_APPROVED',
    detail: null,
    decidedAt,
    audit: {
      policy: AUTO_APPROVAL_POLICY_ID,
      decidedAt,
      blastClass,
      finalSha,
      requiredAnchors: [...requiredAnchors],
      anchors: auditAnchors,
      // The one canonical anchor-set digest (loop-evidence.js computeAnchorSetSha256 over the selected anchors).
      anchorSetSha256,
      checker: { agentId: checker.agentId, instanceId: checker.instanceId, reportSha256: checker.reportSha256, boundSha: checker.boundSha },
      workerAgentIds: [...workerAgentIds],
      workerInstanceIds: [...workerInstanceIds],
    },
  };
}
