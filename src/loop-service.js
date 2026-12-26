/**
 * Loop & Sub-Project Service Layer (Phase 2B — Stage 4).
 *
 * Single authoritative service shared by BOTH HTTP REST (`/api/loops/*`,
 * `/api/projects/:id/subprojects`) and inbound MCP (`loop.*`, `subproject.*`).
 * Enforces:
 * - Server/token-derived principal identity (never trusted from request payloads)
 * - Scoped project isolation on loops, historical versions, schedules, and per-run history
 * - Immutable Loop scope across versions (409 SCOPE_IMMUTABLE)
 * - Sub-project execution roster chain-down + parent visibility chain-up
 * - Subdir Git write subtree confinement (shared with scheduled admission via LoopEngine)
 * - Exact byte-digest & run/version verification on Evidence Packet responses
 * - Preset schedule compilation (`hourly | daily-at | weekly-at | weekdays-at` + raw cron)
 *   and server-computed next 3 fire slots from the armed pinned version
 */

import { join, resolve, sep } from 'path';
import { randomUUID } from 'crypto';
import { createLogger } from './logger.js';
import { validateId } from './state.js';
import { LoopError, assertSubdirGitConfinement, normalizeSafeRelativePath, selectRunAnchors } from './loops.js';
import { AUTO_APPROVAL_POLICY_ID, AUTO_APPROVAL_PRINCIPAL, evaluateAutoApprovalPolicy } from './auto-approval-policy.js';
import { PrStore } from './pr-store.js';
import { canonicalJson, GIT_SHA_RE, LOOP_ID_RE, SHA256_RE, resolveLoopParams, sha256Buffer, sha256Hex } from './loop-store.js';
import {
  approveLoopRun, buildEvidenceArchive, captureArtifactPacketSnapshot, captureEvidencePacketSnapshot,
  verifyEvidencePacketSnapshot, deriveApprovalDigests, projectRunApprovalEvidence, assertApprovalDigestsMatch,
  resolveEvidencePrivatePaths, formatEvidenceVerifyCommand,
} from './loop-evidence.js';
import {
  cadenceToCron, instanceTimezone, isValidTimezone, nextLoopFires,
  normalizeMissedRunPolicy, normalizeOverlapPolicy, parseCron,
} from './scheduler.js';
import {
  collectRosterAgentIds,
  resolveDescendantVisibility,
} from './roster.js';
import { principalAllowsProject, principalIsUnscoped, projectScopeOf } from './orchestrator/policy.js';

const log = createLogger('loop-service');

/**
 * Principal of the INTERNAL policy trigger: a project-scoped service identity, never an operator. It may only
 * ask the policy to verify evidence; every refusal falls through to the operator check unchanged.
 */
export const POLICY_TRIGGER_PRINCIPAL = 'service:loop-policy-trigger';

/** The trigger identity for one run's project. */
export function policyTriggerIdentity(projectId) {
  return { principalId: POLICY_TRIGGER_PRINCIPAL, role: 'service', scopedProjectId: projectId };
}

/**
 * Service-level opt-in from the environment. DEFAULT OFF. ONLY the exact string `true` enables every project —
 * no padding, no trailing newline, no other casing or type. `projects:<id>[,<id>…]` enables exactly the listed
 * projects: whitespace is allowed only around the commas, and every item must pass the canonical project ID
 * rules (StateManager.validateId); ONE malformed item rejects the entire value. Anything else enables nothing.
 */
const PROJECT_ALLOWLIST_RE = /^projects:([A-Za-z0-9_-]+(?:\s*,\s*[A-Za-z0-9_-]+)*)$/;
export function resolvePolicyAutoApproveOption(raw) {
  if (raw === 'true') return true;
  const listed = typeof raw === 'string' ? PROJECT_ALLOWLIST_RE.exec(raw) : null;
  if (!listed) return false;
  const isProjectId = (id) => {
    try { validateId(id, 'project ID'); return true; } catch { return false; }
  };
  const projectIds = listed[1].split(/\s*,\s*/);
  if (projectIds.some(id => !isProjectId(id))) return false;
  return (run) => projectIds.includes(run?.provenance?.scope?.projectId);
}

function isOperatorIdentity(identity) {
  const role = String(identity?.role || '').toLowerCase();
  return role === 'operator' || role === 'admin';
}

function assertOperator(identity, action = 'loop_action') {
  if (!isOperatorIdentity(identity)) {
    throw new LoopError('FORBIDDEN', `Forbidden: operator role required for ${action}`, { statusCode: 403 });
  }
}

function isNonEmptyId(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim() === value;
}

function normalizeIdentity(raw) {
  return {
    principalId: String(raw?.principalId || raw?.userId || raw?.name || 'operator'),
    role: String(raw?.role || 'viewer'),
    scopedProjectId: raw?.scopedProjectId || null,
    allowedProjects: Array.isArray(raw?.allowedProjects) ? raw.allowedProjects : null,
  };
}

function computeNextSlotsForManifest(manifest, nowDate = new Date(), count = 3) {
  if (!manifest?.schedule?.cadence) return { cron: null, timezone: null, nextFires: [] };
  const tz = manifest.schedule.timezone || instanceTimezone() || 'UTC';
  const cron = cadenceToCron(manifest.schedule.cadence);
  if (parseCron(cron) === null) {
    throw new LoopError('INVALID_SCHEDULE', `Invalid cron expression "${cron}"`, { statusCode: 400 });
  }
  if (!isValidTimezone(tz)) {
    throw new LoopError('INVALID_TIMEZONE', `Invalid IANA timezone "${tz}"`, { statusCode: 400 });
  }
  const fires = nextLoopFires(manifest.schedule.cadence, nowDate, tz, count);
  return {
    cron,
    timezone: tz,
    nextFires: fires.map(d => (d instanceof Date ? d.toISOString() : String(d))),
  };
}

const STRICT_ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function validateIsoTimestamp(raw, label = 'effectiveFrom') {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !STRICT_ISO_DATETIME_RE.test(raw.trim())) {
    throw new LoopError('INVALID_TIMESTAMP', `${label} must be an ISO-8601 datetime string (YYYY-MM-DDTHH:MM[:SS[.sss]]Z|±HH:MM)`, { statusCode: 400 });
  }
  const d = new Date(raw.trim());
  if (!Number.isFinite(d.getTime())) {
    throw new LoopError('INVALID_TIMESTAMP', `${label} is not a valid ISO timestamp: "${raw}"`, { statusCode: 400 });
  }
  return d.toISOString();
}

function attachApprovalSummary(run) {
  if (!run || run.phase !== 'awaiting_approval') return run;
  return { ...run, approvalSummary: deriveApprovalDigests(run) };
}

/**
 * A protected PR target needs a human: a live/deployment branch, an operator-pinned or always-protected project,
 * an unknown target, or a PR that is not eligible for a grant — absent, closed or merged, filed outside the
 * run's authorized execution scope, or not the run's own source branch.
 */
function isProtectedTarget(prStore, run, project) {
  const prId = run?.provenance?.source?.prId;
  if (!prId) return true;
  const projectId = run.provenance?.scope?.projectId || null;
  const pr = prStore?.getPR(projectId, prId);
  if (!pr?.targetBranch) return true;
  if (['merged', 'closed'].includes(pr.status)) return true;
  if (pr.sourceBranch !== run.provenance?.source?.sourceRef) return true;
  if (pr.requiresOperatorApproval === true || ['main', 'master'].includes(pr.targetBranch)) return true;
  return PrStore.computeRequiresOperatorApproval({
    projectId, targetBranch: pr.targetBranch, repoConfig: project?.repoConfig, operatorPinned: false,
  });
}

/** Project the durable attempt history, including older records with optional fields. */
export function projectAttemptLineage(run, manifest = null) {
  const declared = new Map((manifest?.nodes || []).map(node => [node.nodeId, node.kind]));
  const nodeIds = new Set([...declared.keys(), ...Object.keys(run.nodeAttempts || {}), ...Object.keys(run.selectedAttempts || {})]);
  const nodes = [...nodeIds].map(nodeId => ({
    nodeId,
    selectedAttemptId: run.selectedAttempts?.[nodeId] ?? null,
    attempts: (run.nodeAttempts?.[nodeId] || []).map(attempt => ({
      attemptId: attempt.attemptId,
      agentId: attempt.assignment?.agentId ?? attempt.agentId ?? null,
      agentInstanceId: attempt.assignment?.agentInstanceId ?? attempt.agentInstanceId ?? null,
      provider: attempt.assignment?.provider ?? attempt.provider ?? null,
      harness: attempt.assignment?.harness ?? attempt.harness ?? null,
      worktree: attempt._worktreePath ?? attempt.worktreePath ?? attempt.worktree ?? null,
      status: attempt.evictionReason ? 'evicted' : attempt.terminalStatus ?? attempt.status ?? 'running',
      fenceToken: attempt.fenceToken ?? null,
      evictionReason: attempt.evictionReason ?? null,
      checkerVerdict: attempt.checkerVerdict ?? null,
    })),
  }));
  const review = run._checkerReview;
  const checkerNode = nodes.find(node => node.nodeId === (review?.nodeId ?? run._checkerNodeId)) ??
    nodes.find(node => ['check', 'verify'].includes(declared.get(node.nodeId)));
  const checkerId = review?.attemptId ?? checkerNode?.selectedAttemptId;
  const checker = checkerNode?.attempts.find(attempt => attempt.attemptId === checkerId) ??
    (!checkerId ? checkerNode?.attempts.at(-1) : null);
  return {
    nodes,
    checker: review || checker ? {
      nodeId: review?.nodeId ?? checkerNode?.nodeId ?? null,
      attemptId: review?.attemptId ?? checker?.attemptId ?? null,
      agentId: review?.agentId ?? checker?.agentId ?? null,
      agentInstanceId: review?.agentInstanceId ?? checker?.agentInstanceId ?? null,
      provider: review?.provider ?? checker?.provider ?? null,
      verdict: review?.disposition ?? checker?.checkerVerdict ?? null,
      sha256: review?.report?.sha256 ?? null,
    } : null,
  };
}

const comparisonConflict = (code, message) => new LoopError(code, message, { statusCode: 409 });

function comparisonSummary(run, manifest) {
  const incomplete = () => comparisonConflict('RUN_OUTPUTS_NOT_FINALIZED', 'Run outputs are incomplete or invalid');
  if (!run.nodeAttempts || !run.selectedAttempts || !Array.isArray(run.anchors)) throw incomplete();
  const nodes = new Map((manifest.nodes || []).map(node => [node.nodeId, node]));
  const outputs = new Map();
  const selectedWorkers = [];
  let lastAttemptEnd = -Infinity;
  for (const [nodeId, attempts] of Object.entries(run.nodeAttempts)) {
    if (!nodes.has(nodeId) || !Array.isArray(attempts) || !attempts.length) throw incomplete();
    for (const attempt of attempts) {
      const end = Date.parse(attempt?.endedAt);
      if (!['succeeded', 'failed'].includes(attempt?.terminalStatus) ||
          !Number.isFinite(end) || !Array.isArray(attempt.outputs)) throw incomplete();
      lastAttemptEnd = Math.max(lastAttemptEnd, end);
    }
  }
  if (!Number.isFinite(lastAttemptEnd)) throw incomplete();
  const selections = Object.entries(run.selectedAttempts).sort(([a], [b]) => a.localeCompare(b));
  if ((run.phase === 'awaiting_approval' || ['passed', 'completed_unverified'].includes(run.verdict)) &&
      [...nodes.keys()].some(nodeId => !Object.hasOwn(run.selectedAttempts, nodeId))) throw incomplete();
  for (const [nodeId, attemptId] of selections) {
    const matches = run.nodeAttempts[nodeId]?.filter(attempt => attempt.attemptId === attemptId);
    if (matches?.length !== 1 || matches[0].terminalStatus !== 'succeeded') throw incomplete();
    const [attempt] = matches;
    const node = nodes.get(nodeId);
    if (node.kind === 'agent') {
      selectedWorkers.push({
        nodeId, selectedAttemptId: attemptId,
        agentId: attempt.assignment?.agentId ?? attempt.agentId ?? null,
        harness: attempt.assignment?.harness ?? attempt.harness ?? null,
      });
    }
    const paths = new Set();
    for (const output of attempt.outputs) {
      let path;
      try { path = normalizeSafeRelativePath(output?.path); } catch { throw incomplete(); }
      if (typeof output.sha256 !== 'string' || !SHA256_RE.test(output.sha256) || paths.has(path)) throw incomplete();
      paths.add(path);
      if (output.deleted !== true) outputs.set(JSON.stringify([nodeId, path]), { nodeId, path, sha256: output.sha256 });
    }
    if ((node.outputs || []).some(output => !paths.has(normalizeSafeRelativePath(output.path)))) throw incomplete();
  }

  const anchorOutcomes = [];
  const specs = new Map((manifest.anchors || []).map(spec => [spec.anchorId, spec]));
  for (const [nodeId, node] of nodes) {
    if (node.kind !== 'anchor') continue;
    const attemptId = run.selectedAttempts[nodeId] ?? run.nodeAttempts[nodeId]?.at(-1)?.attemptId;
    const anchor = run.anchors.find(a => a.nodeId === nodeId && a.attemptId === attemptId);
    const definition = specs.get(node.anchorId);
    if (!definition || (anchor && (anchor.anchorId !== node.anchorId ||
        anchor.runnerDigest !== definition.implementationDigest ||
        !['passed', 'failed', 'indeterminate'].includes(anchor.outcome)))) {
      throw incomplete();
    }
    if (run.selectedAttempts[nodeId] && !anchor) throw incomplete();
    anchorOutcomes.push({ anchorId: node.anchorId, nodeId, outcome: anchor?.outcome ?? null });
  }
  // Older PR runs only recorded the end of approval on the run itself.
  const started = Date.parse(run.provenance.startedAt);
  const executionEnd = run.provenance.executionEndedAt ??
    (manifest.evidence?.mode !== 'pr' && run.phase === 'terminal' ? run.provenance.endedAt : null);
  const ended = executionEnd == null ? lastAttemptEnd : Date.parse(executionEnd);
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < lastAttemptEnd || ended < started) throw incomplete();
  const worker = selectedWorkers[0];
  return { outputs, summary: {
    runId: run.runId, phase: run.phase, verdict: run.verdict ?? null,
    selectedAttemptId: worker?.selectedAttemptId ?? null, agentId: worker?.agentId ?? null, harness: worker?.harness ?? null,
    selectedWorkers, wallClockMs: ended - started, checker: projectAttemptLineage(run, manifest).checker, anchorOutcomes,
  } };
}

/** Compare finalized records and their pinned manifests without reading artifacts or executing a run. */
export function compareCompletedRuns({ runA, runB, manifestA, manifestB, scopedProjectId = null }) {
  if (!runA || !runB) throw new LoopError('RUN_NOT_FOUND', 'Both Loop runs must exist', { statusCode: 400 });
  const projectA = runA.provenance?.scope?.projectId ?? null;
  const projectB = runB.provenance?.scope?.projectId ?? null;
  if (scopedProjectId && (projectA !== scopedProjectId || projectB !== scopedProjectId)) {
    throw new LoopError('FORBIDDEN', 'Run scope does not match the authorized project', { statusCode: 403 });
  }
  if (!runA.runId || !runB.runId || runA.runId === runB.runId) {
    throw new LoopError('DISTINCT_RUNS_REQUIRED', 'Select two distinct Loop runs', { statusCode: 400 });
  }
  if (projectA !== projectB) throw comparisonConflict('PROJECT_SCOPE_MISMATCH', 'Run project scopes differ');
  for (const run of [runA, runB]) {
    if (!['terminal', 'awaiting_approval'].includes(run.phase) ||
        (run.phase === 'terminal' && (typeof run.verdict !== 'string' || !run.verdict))) {
      throw comparisonConflict('RUN_NOT_COMPLETED', 'Both runs must be terminal or awaiting approval');
    }
  }

  const pinA = runA.pin ?? {};
  const pinB = runB.pin ?? {};
  const baseSha = runA.provenance?.source?.baseSha;
  for (const [a, b, valid, code, label] of [
    [pinA.loopId, pinB.loopId, value => typeof value === 'string' && LOOP_ID_RE.test(value), 'LOOP_ID_MISMATCH', 'Loop IDs'],
    [pinA.loopVersion, pinB.loopVersion, value => Number.isSafeInteger(value) && value > 0, 'LOOP_VERSION_MISMATCH', 'Loop versions'],
    [pinA.manifestHash, pinB.manifestHash, value => typeof value === 'string' && SHA256_RE.test(value), 'MANIFEST_HASH_MISMATCH', 'Manifest digests'],
    [baseSha, runB.provenance?.source?.baseSha, value => typeof value === 'string' && GIT_SHA_RE.test(value), 'BASE_SHA_MISMATCH', 'Base SHAs'],
  ]) {
    if (!valid(a) || a !== b) throw comparisonConflict(code, `${label} are missing or differ`);
  }
  const digestInputs = params => {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw comparisonConflict('INPUTS_MISMATCH', 'Normalized inputs are missing');
    }
    try { return sha256Hex(canonicalJson(params)); }
    catch { throw comparisonConflict('INPUTS_MISMATCH', 'Normalized inputs are invalid'); }
  };
  const inputsDigest = digestInputs(pinA.params);
  if (inputsDigest !== digestInputs(pinB.params)) throw comparisonConflict('INPUTS_MISMATCH', 'Normalized inputs differ');

  if (!manifestA || !manifestB) throw comparisonConflict('PINNED_MANIFEST_UNAVAILABLE', 'A pinned manifest is unavailable');
  const anchorDefinitions = manifestA.anchors ?? [];
  if (!Array.isArray(anchorDefinitions) || canonicalJson(anchorDefinitions) !== canonicalJson(manifestB.anchors ?? [])) {
    throw comparisonConflict('ANCHOR_DEFINITIONS_MISMATCH', 'Pinned Anchor definitions differ');
  }
  if ([manifestA, manifestB].some(manifest => sha256Hex(canonicalJson(manifest)) !== pinA.manifestHash)) {
    throw comparisonConflict('PINNED_MANIFEST_INVALID', 'Pinned manifest digest failed verification');
  }

  const a = comparisonSummary(runA, manifestA);
  const b = comparisonSummary(runB, manifestB);
  const outputDiffs = { added: [], removed: [], changed: [] };
  for (const key of [...new Set([...a.outputs.keys(), ...b.outputs.keys()])].sort()) {
    const before = a.outputs.get(key);
    const after = b.outputs.get(key);
    if (!before) outputDiffs.added.push(after);
    else if (!after) outputDiffs.removed.push(before);
    else if (before.sha256 !== after.sha256) {
      outputDiffs.changed.push({ nodeId: before.nodeId, path: before.path, sha256A: before.sha256, sha256B: after.sha256 });
    }
  }
  return {
    sharedContext: {
      projectId: projectA, loopId: pinA.loopId, loopVersion: pinA.loopVersion, manifestHash: pinA.manifestHash,
      baseSha, inputsDigest, anchorDefinitions: structuredClone(anchorDefinitions),
    },
    runA: a.summary, runB: b.summary,
    anchorDeltas: a.summary.anchorOutcomes.flatMap(({ anchorId, nodeId, outcome }, index) => {
      const other = b.summary.anchorOutcomes[index].outcome;
      return outcome === other ? [] : [{ anchorId, nodeId, outcomeA: outcome, outcomeB: other }];
    }),
    wallClockDeltaMs: b.summary.wallClockMs - a.summary.wallClockMs,
    outputDiffs,
  };
}

export function createLoopService({
  loopStore,
  loopEngine,
  stateManager = null,
  prStore = null,
  agentsMap = {},
  projectDir = null,
  // DEFAULT OFF. `true` enables the internal policy trigger for every project; a predicate `(run) => boolean`
  // enables it per run (see resolvePolicyAutoApproveOption). Anything else is refused at construction.
  enablePolicyAutoApprove = false,
} = {}) {
  if (!loopStore) throw new Error('createLoopService requires loopStore');
  if (!loopEngine) throw new Error('createLoopService requires loopEngine');
  if (enablePolicyAutoApprove !== true && enablePolicyAutoApprove !== false && typeof enablePolicyAutoApprove !== 'function') {
    throw new Error('createLoopService: enablePolicyAutoApprove must be a boolean or a (run) => boolean predicate');
  }

  const getProj = (id) => (id && stateManager ? stateManager.getProject(id) : null);

  /** One in-flight trigger per run: duplicate and concurrent deliveries share a single decision. */
  const policyTriggerInFlight = new Map();

  function policyAutoApproveEnabled(run) {
    if (enablePolicyAutoApprove === true) return true;
    if (typeof enablePolicyAutoApprove === 'function') return enablePolicyAutoApprove(run) === true;
    return false;
  }

  /** A run the trigger may still decide: parked for a decision, or mid-finalization of an interrupted policy grant. */
  function isAwaitingPolicyDecision(run) {
    if (run?.phase === 'awaiting_approval') return true;
    return run?.phase === 'finalizing' && run._approvalPolicy?.policy === AUTO_APPROVAL_POLICY_ID;
  }

  /**
   * Ask the evidence policy to approve a parked run as a project-scoped service identity. Never throws: a
   * refusal (high blast, protected target, stale or missing evidence, storage error) is reported, the run
   * stays exactly as it was, and an explicit operator still owns the decision.
   */
  function maybeAutoApproveRun(runId) {
    const inFlight = policyTriggerInFlight.get(runId);
    if (inFlight) return inFlight;
    const attempt = (async () => {
      try {
        const run = loopStore.getRun(runId);
        if (!run || !isAwaitingPolicyDecision(run)) return { attempted: false, approved: false, code: 'RUN_NOT_AWAITING_APPROVAL' };
        if (!policyAutoApproveEnabled(run)) return { attempted: false, approved: false, code: 'POLICY_AUTO_APPROVE_DISABLED' };
        const projectId = run.provenance?.scope?.projectId || null;
        if (!projectId) return { attempted: true, approved: false, code: 'RUN_SCOPE_MISSING' };
        // Everything the policy needs — opt-in flag, blast class, PR target, durable approvedSourceSha,
        // reviewSha256 and anchorSetSha256 — is re-derived and rechecked under the repository lock in approveRun.
        const out = await approveRun(policyTriggerIdentity(projectId), { runId, autoApprove: true });
        return { attempted: true, approved: true, run: out.run, approval: out.approval };
      } catch (err) {
        const code = err?.details?.policyHold || err?.code || 'POLICY_TRIGGER_ERROR';
        log.warn('Loop policy trigger held run for operator approval', { runId, code, error: err?.message });
        return { attempted: true, approved: false, code };
      }
    })().finally(() => policyTriggerInFlight.delete(runId));
    policyTriggerInFlight.set(runId, attempt);
    return attempt;
  }

  /**
   * Startup/restart recovery: decide every run still parked (or interrupted mid-policy-finalization) once.
   * A trigger that is off outright performs no scan at all — startup never loads a run for it.
   */
  async function recoverPolicyAutoApprovals() {
    if (enablePolicyAutoApprove === false) return [];
    const results = [];
    for (const run of loopStore.listRuns()) {
      if (!isAwaitingPolicyDecision(run)) continue;
      results.push([run.runId, await maybeAutoApproveRun(run.runId)]);
    }
    return results;
  }

  function getAuthorizedProjectIds(identity) {
    if (!stateManager) return null;
    if (principalIsUnscoped(identity)) return null;
    return new Set(projectScopeOf(identity) || []);
  }

  function isProjectScopeAuthorized(identity, projId) {
    if (!identity) return false;
    return principalAllowsProject(identity, projId);
  }

  function isRunAuthorized(identity, run) {
    const runScopeProjId = run?.provenance?.scope?.projectId || null;
    return isProjectScopeAuthorized(identity, runScopeProjId);
  }

  function assertWritable(projectId) {
    if (projectId && stateManager?.projectLifecycle?.isReadOnly(projectId)) {
      throw new LoopError('PROJECT_READ_ONLY', 'This project is read-only', { statusCode: 409 });
    }
  }

  function assertProjectAccess(identity, projectId, { allowNull = true } = {}) {
    if (!projectId) {
      if (!allowNull) {
        throw new LoopError('PROJECT_REQUIRED', 'projectId is required', { statusCode: 400 });
      }
      if (!principalIsUnscoped(identity)) {
        throw new LoopError('FORBIDDEN', 'Scoped token cannot access global scope', { statusCode: 403 });
      }
      return null;
    }
    if (!principalAllowsProject(identity, projectId)) {
      throw new LoopError('FORBIDDEN', `Token cannot access project "${projectId}"`, { statusCode: 403 });
    }
    const proj = getProj(projectId);
    if (stateManager && !proj) {
      throw new LoopError('PROJECT_NOT_FOUND', `Project "${projectId}" not found`, { statusCode: 404 });
    }
    return proj ? { id: projectId, ...proj } : null;
  }

  function isDescendantOf(candidateId, ancestorId) {
    if (!candidateId || !ancestorId || !stateManager) return false;
    if (candidateId === ancestorId) return true;
    try {
      const ancestors = stateManager.getProjectAncestors(candidateId);
      return ancestors.some(a => a.id === ancestorId);
    } catch {
      return false;
    }
  }

  function resolveGitRepoDirForProject(projectId) {
    if (!projectId || !stateManager) return projectDir;
    if (typeof stateManager.resolveGitRepoRoot === 'function') {
      return stateManager.resolveGitRepoRoot(projectId) || projectDir;
    }
    const proj = stateManager.getProject(projectId);
    return proj?.projectDir || projectDir;
  }

  function assertScheduleParamsResolve(manifest, projectId) {
    let ancestorDefaults;
    let projectDefaults;
    if (projectId && stateManager && typeof stateManager.getProjectParamChain === 'function') {
      const chain = stateManager.getProjectParamChain(projectId);
      ancestorDefaults = chain?.ancestorDefaults;
      projectDefaults = chain?.projectDefaults;
    }
    try {
      resolveLoopParams(manifest, {
        ...(ancestorDefaults !== undefined ? { ancestorDefaults } : {}),
        ...(projectDefaults !== undefined ? { projectDefaults } : {}),
        overrides: manifest.schedule?.params || {},
      });
    } catch (err) {
      throw new LoopError(
        'INVALID_SCHEDULE_PARAMS',
        `Schedule params for "${manifest.loopId}" violate paramsSchema: ${err.message}`,
        { statusCode: 400 }
      );
    }
  }

  // The store speaks loopVersion/createdAt. List and detail summaries speak
  // currentVersion/updatedAt. Map once so a published v1 is never a bare "v".
  function loopSummaryFields(ptr) {
    return {
      currentVersion: ptr?.currentVersion ?? ptr?.loopVersion,
      updatedAt: ptr?.updatedAt ?? ptr?.createdAt ?? null,
    };
  }

  function enrichLoopPointer(ptr, identity, nowDate = new Date()) {
    const summaryFields = loopSummaryFields(ptr);
    const latest = loopStore.getLoopVersion(ptr.loopId, summaryFields.currentVersion ?? null);
    const schedule = loopStore.getLoopSchedule(ptr.loopId);
    // P1 #1: Filter runs by EACH run's persisted execution scope BEFORE building summary/lastRun/runCount!
    const visibleRuns = loopStore.listRuns(ptr.loopId).filter(r => isRunAuthorized(identity, r));
    const lastRun = visibleRuns[0] ?? null;

    // P1 #3 & P2 #2: Compute preview from the ARMED PINNED VERSION ONLY if caller is authorized for that version's scope!
    const pinnedSchedManifest = schedule
      ? (loopStore.getLoopVersion(ptr.loopId, schedule.loopVersion)?.manifest || null)
      : null;
    const pinnedSchedAuthorized = !schedule || (
      pinnedSchedManifest !== null
      && isProjectScopeAuthorized(identity, pinnedSchedManifest.scope?.projectId || null)
    );
    const scheduleManifest = schedule
      ? (pinnedSchedAuthorized ? pinnedSchedManifest : null)
      : latest?.manifest || null;

    let schedulePreview = { cron: null, timezone: null, nextFires: [] };
    if (scheduleManifest?.schedule?.cadence) {
      try {
        schedulePreview = computeNextSlotsForManifest(scheduleManifest, nowDate, 3);
      } catch {}
    }

    const scopeProjectId = ptr.projectId || latest?.manifest?.scope?.projectId || null;
    const boundProj = scopeProjectId ? getProj(scopeProjectId) : null;
    return {
      loopId: ptr.loopId,
      projectId: scopeProjectId,
      parentProjectId: boundProj?.parentProjectId || null,
      scopeLabel: scopeProjectId ? (boundProj?.displayName || scopeProjectId) : 'Global',
      currentVersion: summaryFields.currentVersion,
      updatedAt: summaryFields.updatedAt,
      title: latest?.manifest?.title || ptr.loopId,
      description: latest?.manifest?.description || '',
      manifestHash: latest?.manifestHash || null,
      evidenceMode: latest?.manifest?.evidence?.mode || 'artifact',
      nodeCount: latest?.manifest?.nodes?.length || 0,
      anchorCount: latest?.manifest?.anchors?.length || 0,
      schedule: (schedule && pinnedSchedAuthorized) ? {
        ...schedule,
        cron: schedulePreview.cron,
        timezone: schedulePreview.timezone,
        nextFireUtc: schedule.enabled ? (schedulePreview.nextFires[0] || null) : null,
        nextFires: schedule.enabled ? schedulePreview.nextFires : [],
      } : (!schedule && latest?.manifest?.schedule ? {
        scheduleId: `lsched_${ptr.loopId}`,
        loopId: ptr.loopId,
        loopVersion: summaryFields.currentVersion,
        enabled: false,
        cron: schedulePreview.cron,
        timezone: schedulePreview.timezone,
        nextFireUtc: null,
        nextFires: schedulePreview.nextFires,
      } : null),
      lastRun: lastRun ? {
        runId: lastRun.runId,
        loopVersion: lastRun.pin?.loopVersion ?? null,
        phase: lastRun.phase,
        verdict: lastRun.verdict,
        reasonCode: lastRun.reasonCode,
        createdAt: lastRun.provenance?.createdAt || null,
        endedAt: lastRun.provenance?.endedAt || null,
        evidencePacketSha256: lastRun._evidence?.evidencePacketSha256 || null,
      } : null,
      runCount: visibleRuns.length,
    };
  }

  // ─── Loops CRUD / Versioning ──────────────────────────────────────

  function listLoops(rawIdentity, { projectId = undefined, scope = undefined, nowDate = new Date() } = {}) {
    const identity = normalizeIdentity(rawIdentity);
    let filterProjectId = projectId;
    if (scope === 'global') filterProjectId = null;

    if (!principalIsUnscoped(identity)) {
      const allowed = projectScopeOf(identity) || [];
      if (filterProjectId !== undefined && !allowed.includes(filterProjectId)) {
        throw new LoopError('FORBIDDEN', `Scoped token cannot query loops for "${filterProjectId ?? 'global'}"`, { statusCode: 403 });
      }
      if (filterProjectId == null) {
        if (allowed.length === 1) filterProjectId = allowed[0];
        else if (allowed.length === 0) return [];
        else return allowed.flatMap(id => loopStore.listLoops({ projectId: id }).map(p => enrichLoopPointer(p, identity, nowDate)));
      }
    } else if (filterProjectId) {
      assertProjectAccess(identity, filterProjectId, { allowNull: false });
    }

    const pointers = loopStore.listLoops({ projectId: filterProjectId });
    return pointers.map(p => enrichLoopPointer(p, identity, nowDate));
  }

  function getLoop(rawIdentity, loopId, { nowDate = new Date() } = {}) {
    const identity = normalizeIdentity(rawIdentity);
    const latest = loopStore.getLoopVersion(loopId, null);
    if (!latest) {
      throw new LoopError('LOOP_NOT_FOUND', `Loop "${loopId}" not found`, { statusCode: 404 });
    }
    const scopeProjectId = latest.manifest?.scope?.projectId || null;
    assertProjectAccess(identity, scopeProjectId, { allowNull: true });

    const pointers = loopStore.listLoops({ projectId: undefined });
    const ptr = pointers.find(p => p.loopId === loopId) || {
      loopId,
      projectId: scopeProjectId,
      currentVersion: latest.loopVersion,
      updatedAt: latest.createdAt,
    };
    const summary = enrichLoopPointer(ptr, identity, nowDate);
    // P1 #3: Filter historical versions by each version's own scope!
    const versions = loopStore.listLoopVersions(loopId)
      .filter(v => isProjectScopeAuthorized(identity, v.manifest?.scope?.projectId || null))
      .map(v => ({
        loopVersion: v.loopVersion,
        manifestHash: v.manifestHash,
        createdAt: v.createdAt,
        hasSchedule: Boolean(v.manifest?.schedule),
        nodeCount: v.manifest?.nodes?.length || 0,
        anchorCount: v.manifest?.anchors?.length || 0,
      }));
    // P1 #1: Filter runs by each run's persisted scope BEFORE slicing!
    const runs = loopStore.listRuns(loopId)
      .filter(r => isRunAuthorized(identity, r))
      .slice(0, 25)
      .map(attachApprovalSummary);
    return {
      ...summary,
      manifest: latest.manifest,
      versions,
      runs,
    };
  }

  function listLoopVersions(rawIdentity, loopId) {
    const identity = normalizeIdentity(rawIdentity);
    const latest = loopStore.getLoopVersion(loopId, null);
    if (!latest) {
      throw new LoopError('LOOP_NOT_FOUND', `Loop "${loopId}" not found`, { statusCode: 404 });
    }
    assertProjectAccess(identity, latest.manifest?.scope?.projectId || null, { allowNull: true });
    // P1 #3: Only return historical versions authorized for this caller!
    return loopStore.listLoopVersions(loopId).filter(v =>
      isProjectScopeAuthorized(identity, v.manifest?.scope?.projectId || null)
    );
  }

  function getLoopVersion(rawIdentity, loopId, version) {
    const identity = normalizeIdentity(rawIdentity);
    const verNum = Number(version);
    if (!Number.isInteger(verNum) || verNum < 1) {
      throw new LoopError('INVALID_VERSION', `Invalid loop version "${version}"`, { statusCode: 400 });
    }
    const rec = loopStore.getLoopVersion(loopId, verNum);
    if (!rec) {
      throw new LoopError('VERSION_NOT_FOUND', `Loop "${loopId}" version ${verNum} not found`, { statusCode: 404 });
    }
    assertProjectAccess(identity, rec.manifest?.scope?.projectId || null, { allowNull: true });
    return rec;
  }

  function publishLoopVersion(rawIdentity, { loopId = null, baseVersion = 0, manifest, projectId = undefined } = {}) {
    const identity = normalizeIdentity(rawIdentity);
    assertOperator(identity, 'loop_publish');
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw new LoopError('INVALID_MANIFEST', 'manifest object is required', { statusCode: 400 });
    }
    const nextManifest = JSON.parse(JSON.stringify(manifest));
    if (loopId && !nextManifest.loopId) nextManifest.loopId = loopId;
    if (loopId && nextManifest.loopId !== loopId) {
      throw new LoopError('LOOP_ID_MISMATCH', `Manifest loopId "${nextManifest.loopId}" does not match route "${loopId}"`, { statusCode: 400 });
    }
    if (projectId !== undefined) {
      nextManifest.scope = projectId ? { projectId } : null;
    }

    const scopeProjectId = nextManifest.scope?.projectId || null;
    const boundProj = assertProjectAccess(identity, scopeProjectId, { allowNull: true });
    assertWritable(scopeProjectId);
    if (boundProj) {
      const dynSubtree = (boundProj.workspaceMode === 'subdir' && stateManager && typeof stateManager.resolveEffectiveGitWriteSubtree === 'function')
        ? stateManager.resolveEffectiveGitWriteSubtree(scopeProjectId)
        : (boundProj.gitWriteSubtree || null);
      assertSubdirGitConfinement(nextManifest, { ...boundProj, gitWriteSubtree: dynSubtree });
    }

    // Validate schedule policy, cadence, and timezone upfront if present.
    // Invalid overlap/missedRun fails before cadence so a bad policy is not masked.
    if (nextManifest.schedule) {
      const overlap = normalizeOverlapPolicy(nextManifest.schedule.overlap);
      if (!overlap) {
        throw new LoopError('INVALID_SCHEDULE', `Invalid overlap policy "${nextManifest.schedule.overlap}"`, { statusCode: 400 });
      }
      const missedRun = normalizeMissedRunPolicy(nextManifest.schedule.missedRun);
      if (!missedRun) {
        throw new LoopError('INVALID_SCHEDULE', `Invalid missedRun policy "${nextManifest.schedule.missedRun}"`, { statusCode: 400 });
      }
      nextManifest.schedule.overlap = overlap;
      nextManifest.schedule.missedRun = missedRun;
      computeNextSlotsForManifest(nextManifest, new Date(), 1);
    }

    // P1 #3: Enforce IMMUTABLE loop projectId scope across versions!
    const existing = loopStore.getLoopVersion(nextManifest.loopId, null);
    if (existing) {
      const existingScopeProjId = existing.manifest?.scope?.projectId || null;
      assertProjectAccess(identity, existingScopeProjId, { allowNull: true });
      if (existingScopeProjId !== scopeProjectId) {
        throw new LoopError(
          'SCOPE_IMMUTABLE',
          `Loop "${nextManifest.loopId}" scope is immutable ("${existingScopeProjId ?? 'global'}" cannot change to "${scopeProjectId ?? 'global'}")`,
          { statusCode: 409 }
        );
      }
    }

    const baseVerNum = Number(baseVersion ?? 0);
    if (!Number.isInteger(baseVerNum) || baseVerNum < 0) {
      throw new LoopError('INVALID_BASE_VERSION', `Invalid baseVersion "${baseVersion}"`, { statusCode: 400 });
    }

    try {
      const published = loopEngine.publish(nextManifest, { baseVersion: baseVerNum });
      const preview = computeNextSlotsForManifest(published.manifest, new Date(), 3);
      return {
        ...published,
        schedulePreview: preview,
      };
    } catch (err) {
      if (err instanceof LoopError) throw err;
      if (Number.isInteger(err?.statusCode)) {
        throw new LoopError(err.code || 'LOOP_ERROR', err.message, { statusCode: err.statusCode });
      }
      if (/Stale baseVersion|Version conflict/i.test(err?.message || '')) {
        throw new LoopError('STALE_BASE_VERSION', err.message, { statusCode: 409 });
      }
      throw new LoopError('INVALID_MANIFEST', err.message, { statusCode: 400 });
    }
  }

  // ─── Schedules ────────────────────────────────────────────────────

  function getLoopSchedules(rawIdentity, loopId, { nowDate = new Date() } = {}) {
    const identity = normalizeIdentity(rawIdentity);
    const latest = loopStore.getLoopVersion(loopId, null);
    if (!latest) {
      throw new LoopError('LOOP_NOT_FOUND', `Loop "${loopId}" not found`, { statusCode: 404 });
    }
    const armed = loopStore.getLoopSchedule(loopId);
    const activeVersion = armed ? loopStore.getLoopVersion(loopId, armed.loopVersion) : latest;
    // P1 #3: Authorize BOTH the latest manifest AND the actual pinned armed version!
    assertProjectAccess(identity, latest.manifest?.scope?.projectId || null, { allowNull: true });
    if (activeVersion && activeVersion !== latest) {
      assertProjectAccess(identity, activeVersion.manifest?.scope?.projectId || null, { allowNull: true });
    }

    const preview = activeVersion?.manifest?.schedule
      ? computeNextSlotsForManifest(activeVersion.manifest, nowDate, 3)
      : { cron: null, timezone: null, nextFires: [] };

    const scheduleId = armed?.scheduleId || `lsched_${loopId}`;
    const occurrences = loopStore.listScheduleOccurrences(scheduleId).slice(-20);
    const skippedRanges = loopStore.listSkippedRanges(scheduleId).slice(-10);

    return {
      loopId,
      schedule: armed ? {
        ...armed,
        cron: preview.cron,
        timezone: preview.timezone,
        nextFires: armed.enabled ? preview.nextFires : [],
        cadence: activeVersion?.manifest?.schedule?.cadence || null,
        overlap: normalizeOverlapPolicy(activeVersion?.manifest?.schedule?.overlap),
        missedRun: normalizeMissedRunPolicy(activeVersion?.manifest?.schedule?.missedRun),
      } : null,
      preview,
      occurrences,
      skippedRanges,
    };
  }

  function setLoopSchedule(rawIdentity, {
    loopId,
    enabled = true,
    loopVersion = null,
    effectiveFrom = null,
    schedule = null,
    cadence = null,
    timezone = null,
    overlap = null,
    missedRun = null,
    params = null,
    nowDate = new Date(),
  } = {}) {
    const identity = normalizeIdentity(rawIdentity);
    assertOperator(identity, 'loop_schedule');

    // P2 #1: Validate arming inputs BEFORE publishing any new version!
    const validNowDate = nowDate instanceof Date && Number.isFinite(nowDate.getTime()) ? nowDate : new Date();
    const validatedEffFrom = effectiveFrom !== null && effectiveFrom !== undefined
      ? validateIsoTimestamp(effectiveFrom, 'effectiveFrom')
      : validNowDate.toISOString();

    const latest = loopStore.getLoopVersion(loopId, null);
    if (!latest) {
      throw new LoopError('LOOP_NOT_FOUND', `Loop "${loopId}" not found`, { statusCode: 404 });
    }
    assertProjectAccess(identity, latest.manifest?.scope?.projectId || null, { allowNull: true });
    assertWritable(latest.manifest?.scope?.projectId);

    // P1 #3: Also authorize any currently-armed pinned version before altering schedule state
    const currentArmed = loopStore.getLoopSchedule(loopId);
    if (currentArmed) {
      const armedRec = loopStore.getLoopVersion(loopId, currentArmed.loopVersion);
      if (armedRec) {
        assertProjectAccess(identity, armedRec.manifest?.scope?.projectId || null, { allowNull: true });
      }
    }

    if (enabled === false) {
      const targetDisarmVer = loopVersion ?? currentArmed?.loopVersion ?? latest.loopVersion;
      const targetRec = loopStore.getLoopVersion(loopId, targetDisarmVer);
      if (!targetRec) {
        throw new LoopError('VERSION_NOT_FOUND', `Loop "${loopId}" version ${targetDisarmVer} not found`, { statusCode: 404 });
      }
      assertProjectAccess(identity, targetRec.manifest?.scope?.projectId || null, { allowNull: true });
      const disarmed = loopStore.setLoopScheduleArming(loopId, {
        enabled: false,
        loopVersion: targetDisarmVer,
        effectiveFrom: validatedEffFrom,
      });
      return {
        ...disarmed,
        cron: null,
        timezone: null,
        nextFires: [],
      };
    }

    let targetVersion = loopVersion ?? latest.loopVersion;
    let targetRec = loopStore.getLoopVersion(loopId, targetVersion);
    let targetManifest = targetRec?.manifest || null;

    const scheduleInput = schedule || (cadence ? { cadence, timezone, overlap, missedRun, params } : null);
    if (scheduleInput) {
      const nextSchedule = {
        cadence: scheduleInput.cadence,
        timezone: scheduleInput.timezone || instanceTimezone() || 'UTC',
        overlap: scheduleInput.overlap || 'skip',
        missedRun: scheduleInput.missedRun || 'skip',
        ...(scheduleInput.params && typeof scheduleInput.params === 'object' ? { params: scheduleInput.params } : {}),
      };
      // Validate cadence, cron, timezone, overlap, missedRun BEFORE publishing!
      const compiledCron = cadenceToCron(nextSchedule.cadence);
      if (parseCron(compiledCron) === null) {
        throw new LoopError('INVALID_SCHEDULE', `Invalid cron expression "${compiledCron}"`, { statusCode: 400 });
      }
      if (!isValidTimezone(nextSchedule.timezone)) {
        throw new LoopError('INVALID_TIMEZONE', `Invalid IANA timezone "${nextSchedule.timezone}"`, { statusCode: 400 });
      }
      const overlap = normalizeOverlapPolicy(nextSchedule.overlap);
      if (!overlap) {
        throw new LoopError('INVALID_SCHEDULE', `Invalid overlap policy "${nextSchedule.overlap}"`, { statusCode: 400 });
      }
      const missedRun = normalizeMissedRunPolicy(nextSchedule.missedRun);
      if (!missedRun) {
        throw new LoopError('INVALID_SCHEDULE', `Invalid missedRun policy "${nextSchedule.missedRun}"`, { statusCode: 400 });
      }
      nextSchedule.overlap = overlap;
      nextSchedule.missedRun = missedRun;
      const nextManifest = JSON.parse(JSON.stringify(latest.manifest));
      nextManifest.schedule = nextSchedule;
      assertScheduleParamsResolve(nextManifest, latest.manifest.scope?.projectId || null);
      const published = publishLoopVersion(identity, {
        loopId,
        baseVersion: latest.loopVersion,
        manifest: nextManifest,
      });
      targetVersion = published.loopVersion;
      targetManifest = published.manifest;
    } else {
      if (!targetRec) {
        throw new LoopError('VERSION_NOT_FOUND', `Loop "${loopId}" version ${targetVersion} not found`, { statusCode: 404 });
      }
      // P1 #3: Authorize the actual target version being armed!
      assertProjectAccess(identity, targetManifest?.scope?.projectId || null, { allowNull: true });
    }

    if (!targetManifest) {
      throw new LoopError('VERSION_NOT_FOUND', `Loop "${loopId}" version ${targetVersion} not found`, { statusCode: 404 });
    }
    if (!targetManifest.schedule?.cadence) {
      throw new LoopError('SCHEDULE_MISSING', `Loop "${loopId}" v${targetVersion} has no schedule defined; publish a version with schedule or pass cadence`, { statusCode: 400 });
    }
    assertScheduleParamsResolve(targetManifest, targetManifest.scope?.projectId || null);

    const preview = computeNextSlotsForManifest(targetManifest, validNowDate, 3);
    const armed = loopStore.setLoopScheduleArming(loopId, {
      enabled: true,
      loopVersion: targetVersion,
      effectiveFrom: validatedEffFrom,
    });
    return {
      ...armed,
      cron: preview.cron,
      timezone: preview.timezone,
      overlap: normalizeOverlapPolicy(targetManifest.schedule.overlap),
      missedRun: normalizeMissedRunPolicy(targetManifest.schedule.missedRun),
      nextFires: preview.nextFires,
    };
  }

  function deleteLoopSchedule(rawIdentity, scheduleId) {
    const identity = normalizeIdentity(rawIdentity);
    assertOperator(identity, 'loop_schedule_delete');

    let existing = loopStore.getLoopScheduleByScheduleId(scheduleId);
    if (!existing && String(scheduleId).startsWith('lsched_')) {
      existing = loopStore.getLoopSchedule(String(scheduleId).slice('lsched_'.length));
    }
    if (!existing) {
      throw new LoopError('SCHEDULE_NOT_FOUND', `Loop schedule "${scheduleId}" not found`, { statusCode: 404 });
    }
    // P1 #3: Fail closed unless BOTH the current loop version AND the pinned schedule version exist, then authorize BOTH scopes!
    const latestRec = loopStore.getLoopVersion(existing.loopId, null);
    if (!latestRec?.manifest) {
      throw new LoopError('LOOP_NOT_FOUND', `Loop "${existing.loopId}" manifest missing for schedule "${scheduleId}"`, { statusCode: 404 });
    }
    const pinnedRec = loopStore.getLoopVersion(existing.loopId, existing.loopVersion);
    if (!pinnedRec?.manifest) {
      throw new LoopError('VERSION_NOT_FOUND', `Pinned loop version ${existing.loopVersion} missing for schedule "${scheduleId}"`, { statusCode: 404 });
    }
    assertProjectAccess(identity, latestRec.manifest.scope?.projectId || null, { allowNull: true });
    assertProjectAccess(identity, pinnedRec.manifest.scope?.projectId || null, { allowNull: true });
    assertWritable(pinnedRec.manifest.scope?.projectId);

    const disarmed = loopStore.setLoopScheduleArming(existing.loopId, {
      enabled: false,
      loopVersion: existing.loopVersion,
    });
    return { deleted: true, schedule: disarmed };
  }

  // ─── Runs / Approve / Cancel / Evidence ───────────────────────────

  function startAndExecuteRun(rawIdentity, {
    loopId,
    loopVersion = null,
    projectId = null,
    subProjectId = null,
    params = null,
    requestId = null,
    source = null,
    allowQueuedOverlap = false,
    awaitExecution = false,
  } = {}) {
    const identity = normalizeIdentity(rawIdentity);
    assertOperator(identity, 'loop_run');

    const published = loopStore.getLoopVersion(loopId, loopVersion);
    if (!published) {
      throw new LoopError('LOOP_NOT_FOUND', `Loop "${loopId}" version ${loopVersion ?? 'latest'} not found`, { statusCode: 404 });
    }
    const manifestScopeProjId = published.manifest?.scope?.projectId || null;
    const requestedTargetId = subProjectId || projectId || manifestScopeProjId || null;

    // P1 #2: Authorize BOTH the pinned manifest's scope AND the execution target's scope!
    assertProjectAccess(identity, manifestScopeProjId, { allowNull: true });

    if (manifestScopeProjId && requestedTargetId && requestedTargetId !== manifestScopeProjId) {
      if (!isDescendantOf(requestedTargetId, manifestScopeProjId)) {
        throw new LoopError(
          'SCOPE_MISMATCH',
          `Loop "${loopId}" is bound to "${manifestScopeProjId}" and cannot run against unrelated project "${requestedTargetId}"`,
          { statusCode: 400 }
        );
      }
    }

    const boundProj = assertProjectAccess(identity, requestedTargetId, { allowNull: true });
    if (requestedTargetId && [manifestScopeProjId, requestedTargetId].filter(Boolean)
      .some(id => stateManager?.isProjectAdmittedForAutonomousWork?.(id) === false)) {
      throw new LoopError('PROJECT_NOT_ADMITTED', 'The project is outside its execution window or on hold', { statusCode: 409 });
    }
    const dynRunSubtree = (boundProj && boundProj.workspaceMode === 'subdir' && stateManager && typeof stateManager.resolveEffectiveGitWriteSubtree === 'function')
      ? stateManager.resolveEffectiveGitWriteSubtree(requestedTargetId)
      : (boundProj?.gitWriteSubtree || null);
    if (boundProj) {
      assertSubdirGitConfinement(published.manifest, { ...boundProj, gitWriteSubtree: dynRunSubtree });
    }

    // Execution roster chains DOWN + ancestor param defaults chain DOWN
    // (also enforced uniformly inside loopEngine.startRun for scheduled triggers!)
    let ancestorDefaults;
    let projectDefaults;
    let rosterSnapshot;
    let resolvedRosterSource = null;
    if (requestedTargetId && stateManager) {
      const pChain = stateManager.getProjectParamChain(requestedTargetId);
      ancestorDefaults = pChain.ancestorDefaults;
      projectDefaults = pChain.projectDefaults;
      const effRoster = stateManager.getEffectiveProjectRoster(requestedTargetId);
      rosterSnapshot = effRoster.roster;
      resolvedRosterSource = effRoster.sourceProjectId;
    }

    const admitted = loopEngine.startRun({
      loopId,
      loopVersion: published.loopVersion,
      params: params || {},
      ...(ancestorDefaults !== undefined ? { ancestorDefaults } : {}),
      ...(projectDefaults !== undefined ? { projectDefaults } : {}),
      ...(rosterSnapshot !== undefined ? { rosterSnapshot } : {}),
      trigger: {
        kind: 'manual',
        principalId: identity.principalId,
        requestId: requestId || `req_${randomUUID().slice(0, 12)}`,
      },
      source: source || null,
      scope: requestedTargetId
        ? {
            projectId: requestedTargetId,
            ...(boundProj?.workspaceMode === 'subdir' && dynRunSubtree ? { gitWriteSubtree: dynRunSubtree } : {}),
          }
        : null,
      allowQueuedOverlap,
    });

    const runId = admitted.run.runId;
    const runProjectDir = resolveGitRepoDirForProject(requestedTargetId);
    let executionPromise = null;
    if (!admitted.deduplicated && admitted.run.phase === 'queued' && loopEngine.isRunAdmitted?.(admitted.run) !== false) {
      executionPromise = Promise.resolve()
        .then(() => loopEngine.executeRun(runId, { projectDir: runProjectDir }))
        .catch(err => {
          log.warn('Background loop execution failed', { loopId, runId, error: err.message });
          return loopStore.getRun(runId);
        });
    }

    const out = {
      runId,
      deduplicated: admitted.deduplicated,
      run: admitted.run,
      resolvedScope: requestedTargetId ? { projectId: requestedTargetId, displayName: boundProj?.displayName || requestedTargetId } : { projectId: null, displayName: 'Global' },
      resolvedVersion: published.loopVersion,
      resolvedRosterSource,
      executionPromise,
    };
    if (awaitExecution && executionPromise) {
      return executionPromise.then((finalRun) => ({ ...out, run: finalRun || loopStore.getRun(runId) }));
    }
    return out;
  }

  function listRuns(rawIdentity, loopId) {
    const identity = normalizeIdentity(rawIdentity);
    const latest = loopStore.getLoopVersion(loopId, null);
    if (!latest) {
      throw new LoopError('LOOP_NOT_FOUND', `Loop "${loopId}" not found`, { statusCode: 404 });
    }
    assertProjectAccess(identity, latest.manifest?.scope?.projectId || null, { allowNull: true });
    // P1 #1: Filter runs strictly by each run's persisted execution scope!
    return loopStore.listRuns(loopId)
      .filter(r => isRunAuthorized(identity, r))
      .map(attachApprovalSummary);
  }

  function getRun(rawIdentity, runId, { expectedLoopId = null } = {}) {
    const identity = normalizeIdentity(rawIdentity);
    const run = loopStore.getRun(runId);
    if (!run) {
      throw new LoopError('RUN_NOT_FOUND', `LoopRun "${runId}" not found`, { statusCode: 404 });
    }
    if (expectedLoopId && run.pin?.loopId !== expectedLoopId) {
      throw new LoopError('RUN_NOT_FOUND', `LoopRun "${runId}" does not belong to loop "${expectedLoopId}"`, { statusCode: 404 });
    }
    const scopeProjId = run.provenance?.scope?.projectId || null;
    assertProjectAccess(identity, scopeProjId, { allowNull: true });
    return attachApprovalSummary(run);
  }

  function compareRuns(rawIdentity, { runA, runB }) {
    const identity = normalizeIdentity(rawIdentity);
    const a = loopStore.getRun(runA);
    const b = loopStore.getRun(runB);
    for (const run of [a, b]) {
      if (run) assertProjectAccess(identity, run.provenance?.scope?.projectId ?? null);
    }
    const pinnedManifest = run => run?.pin?.loopVersion == null
      ? null : loopStore.getLoopVersion(run.pin.loopId, run.pin.loopVersion)?.manifest;
    return compareCompletedRuns({
      runA: a, runB: b, scopedProjectId: identity.scopedProjectId,
      manifestA: pinnedManifest(a), manifestB: pinnedManifest(b),
    });
  }

  function cancelRun(rawIdentity, runId, { expectedLoopId = null } = {}) {
    const identity = normalizeIdentity(rawIdentity);
    assertOperator(identity, 'loop_cancel');
    const run = getRun(identity, runId, { expectedLoopId });
    if (run.phase === 'queued' || run.phase === 'awaiting_approval') assertWritable(run.provenance?.scope?.projectId);
    return loopEngine.cancelRun(run.runId);
  }

  /**
   * The policy path may only be invoked by an authenticated, named principal that is either an operator or
   * holds a capability scoped to the run's own project. A missing identity, an unscoped viewer, or a scope
   * that does not match the run is refused before the policy is evaluated at all.
   */
  function assertAutoApproveCaller(rawIdentity, run) {
    const explicit = isNonEmptyId(rawIdentity?.principalId);
    const runProjectId = run?.provenance?.scope?.projectId || null;
    // A viewer never triggers the policy, whatever it is scoped to: only an operator, or a named agent/service
    // capability scoped to exactly the run's project, may.
    const scoped = Boolean(runProjectId) && rawIdentity?.scopedProjectId === runProjectId &&
      ['agent', 'service'].includes(String(rawIdentity?.role || '').toLowerCase());
    if (!explicit || !(isOperatorIdentity(rawIdentity) || scoped)) {
      throw new LoopError('FORBIDDEN', 'Forbidden: auto-approval requires an authenticated operator or a capability scoped to the run project', { statusCode: 403 });
    }
  }

  async function approveRun(rawIdentity, {
    runId,
    expectedLoopId = null,
    approvedSourceSha,
    reviewSha256,
    anchorSetSha256,
    approvalEventId = null,
    autoApprove = false,
  } = {}) {
    const identity = normalizeIdentity(rawIdentity);
    const run = getRun(identity, runId, { expectedLoopId });
    const manifest = loopStore.getLoopVersion(run.pin.loopId, run.pin.loopVersion)?.manifest ?? null;
    const scopeProjId = run.provenance?.scope?.projectId || null;

    // Fail closed: the policy may only REMOVE the operator requirement. Every denied request —
    // including every high-blast class and every protected target — falls through to assertOperator below.
    let principalId = identity.principalId;
    let principalKind = 'operator';
    let policyAudit = null;
    let hold = null;
    if (autoApprove === true) {
      assertAutoApproveCaller(rawIdentity, run);
      const priorAudit = run._approvalPolicy?.policy === AUTO_APPROVAL_POLICY_ID ? run._approvalPolicy : null;
      const decision = evaluateAutoApprovalPolicy({
        autoApproveRequested: manifest?.approval?.autoApproveOnEvidence === true,
        blastClass: manifest?.approval?.blastClass,
        protectedTarget: isProtectedTarget(prStore, run, getProj(scopeProjId)),
        evidence: projectRunApprovalEvidence(run, manifest),
        // A retry of an interrupted policy approval re-decides at the ORIGINAL decidedAt, so the audit it
        // re-carries is the one the durable approval already holds.
        ...(priorAudit && Number.isFinite(Date.parse(priorAudit.decidedAt)) ? { now: new Date(priorAudit.decidedAt) } : {}),
      });
      if (decision.autoApproved) {
        ({ approvedSourceSha, reviewSha256, anchorSetSha256 } = deriveApprovalDigests(run));
        principalId = AUTO_APPROVAL_PRINCIPAL;
        principalKind = 'policy';
        policyAudit = decision.audit;
        approvalEventId = null;
      } else {
        hold = { autoApproved: false, code: decision.code, detail: decision.detail, decidedAt: decision.decidedAt };
      }
    }
    /**
     * Re-decides the grant INSIDE the already-held repository mutex, immediately before the finalizer claims
     * the run: the run, its pinned manifest, the project's current write permission and repo configuration
     * and the PR's current record are all re-read from storage. State an operator changed while this grant
     * waited for the lock holds it here, with nothing written.
     */
    const revalidateUnderLock = autoApprove === true ? (lockedRun) => {
      const lockedProjectId = lockedRun.provenance?.scope?.projectId || null;
      assertWritable(lockedProjectId);
      const lockedManifest = loopStore.getLoopVersion(lockedRun.pin.loopId, lockedRun.pin.loopVersion)?.manifest ?? null;
      return evaluateAutoApprovalPolicy({
        autoApproveRequested: lockedManifest?.approval?.autoApproveOnEvidence === true,
        blastClass: lockedManifest?.approval?.blastClass,
        protectedTarget: isProtectedTarget(prStore, lockedRun, getProj(lockedProjectId)),
        evidence: projectRunApprovalEvidence(lockedRun, lockedManifest),
        ...(policyAudit && Number.isFinite(Date.parse(policyAudit.decidedAt)) ? { now: new Date(policyAudit.decidedAt) } : {}),
      });
    } : null;
    // Authorization first: a request that is refused here persists nothing — no hold audit, no event.
    if (!policyAudit && !isOperatorIdentity(identity)) {
      // The policy's reason rides on the refusal so the internal trigger can record WHY it held.
      throw new LoopError('FORBIDDEN', `Forbidden: operator role required for loop_approve`, { statusCode: 403, details: hold ? { policyHold: hold.code } : null });
    }
    // A NEW operator approval carries all three digests explicitly. Only the replay of an interrupted or
    // completed finalization may omit them: approveLoopRun then derives each from the matching durable
    // approval event and refuses a supplied digest that conflicts with it — before any write.
    const digests = [['approvedSourceSha', approvedSourceSha, GIT_SHA_RE], ['reviewSha256', reviewSha256, SHA256_RE], ['anchorSetSha256', anchorSetSha256, SHA256_RE]];
    for (const [label, value, re] of digests) {
      if (value == null) {
        if (['finalizing', 'terminal'].includes(run.phase)) continue;
        throw new LoopError('INVALID_APPROVAL_PAYLOAD', `A new approval requires explicit ${label} (approvedSourceSha 40-hex, reviewSha256 and anchorSetSha256 64-hex)`, { statusCode: 400 });
      }
      if (typeof value !== 'string' || !re.test(value)) {
        throw new LoopError('INVALID_APPROVAL_PAYLOAD', `${label} is not a valid hex digest`, { statusCode: 400 });
      }
    }
    assertWritable(scopeProjId);
    if (!policyAudit) {
      // Locked digests are validated BEFORE anything is persisted: a refused operator request (hold included)
      // leaves no hold audit, no phase change and no approval event.
      assertApprovalDigestsMatch(run, { reviewSha256, anchorSetSha256 });
    }
    if (hold) {
      if (approvedSourceSha != null && approvedSourceSha !== deriveApprovalDigests(run).approvedSourceSha) {
        throw new LoopError('SOURCE_SHA_CHANGED', 'approvedSourceSha does not match the run\'s final source SHA', { statusCode: 409 });
      }
      // A hold is only ever recorded on a run still awaiting a decision; a finalizing run keeps its durable audit.
      if (run.phase === 'awaiting_approval') {
        loopStore.updateRunAtomic(runId, (r) => { r._approvalPolicy = hold; return r; });
      }
    }
    const runProjectDir = resolveGitRepoDirForProject(scopeProjId);
    return approveLoopRun({
      loopStore,
      prStore,
      projectDir: runProjectDir,
      archivePrivatePaths: resolveEvidencePrivatePaths(stateManager, scopeProjId, runProjectDir),
      runId: run.runId,
      principalId, // Strictly server/token derived; the policy principal only when it approved
      approvedSourceSha,
      reviewSha256,
      anchorSetSha256,
      approvalEventId,
      principalKind,
      policyAudit, // persisted on the run together with the approval event inside the finalizing claim
      revalidateUnderLock,
    });
  }

  function captureRunEvidence(run) {
    const ev = run._evidence;
    if (run.phase !== 'terminal' || run.verdict !== 'passed') {
      throw new LoopError('EVIDENCE_NOT_READY', 'Evidence packet is not finalized for this run', { statusCode: 404 });
    }

    let snapshot;
    if (ev) {
      const packetsRoot = resolve(loopStore.packetsDir);
      snapshot = captureEvidencePacketSnapshot(ev.packetDir, { authorizeRoot: dir => dir.startsWith(packetsRoot + sep) });
      const packetBytes = snapshot.memberBuffers.get('evidence-packet.json');
      if (!packetBytes || sha256Buffer(packetBytes) !== ev.evidencePacketSha256 ||
          sha256Buffer(snapshot.sumsBytes) !== ev.checksumManifestSha256) {
        throw new LoopError('EVIDENCE_DIGEST_MISMATCH', 'Evidence packet digests differ from the durable run', { statusCode: 409 });
      }
    } else {
      const pinned = loopStore.getLoopVersion(run.pin.loopId, run.pin.loopVersion);
      if (!pinned || pinned.manifestHash !== run.pin.manifestHash || pinned.manifest.evidence?.mode === 'pr') {
        throw new LoopError('EVIDENCE_NOT_READY', 'Evidence packet is not finalized for this run', { statusCode: 404 });
      }
      snapshot = captureArtifactPacketSnapshot({ loopStore, run, manifest: pinned.manifest });
    }
    const packetBytes = snapshot.memberBuffers.get('evidence-packet.json');
    const evidencePacket = JSON.parse(packetBytes.toString('utf8'));
    if (evidencePacket.run?.runId !== run.runId || evidencePacket.run?.loopId !== run.pin.loopId ||
        evidencePacket.run?.loopVersion !== run.pin.loopVersion ||
        evidencePacket.run?.manifestHash !== run.pin.manifestHash) {
      throw new LoopError('EVIDENCE_IDENTITY_MISMATCH', 'Evidence packet identity differs from the durable run', { statusCode: 409 });
    }
    return { snapshot, evidencePacket };
  }

  function getRunEvidence(rawIdentity, runId, { expectedLoopId = null } = {}) {
    const run = getRun(rawIdentity, runId, { expectedLoopId });
    const { snapshot, evidencePacket } = captureRunEvidence(run);
    const projectId = run.provenance?.scope?.projectId;
    const archivePrivatePaths = resolveEvidencePrivatePaths(stateManager, projectId, resolveGitRepoDirForProject(projectId));
    const verified = verifyEvidencePacketSnapshot(snapshot, { archivePrivatePaths });
    if (!verified.ok) {
      throw new LoopError('EVIDENCE_VERIFICATION_FAILED', 'Evidence packet failed integrity verification', { statusCode: 409 });
    }
    return {
      runId: run.runId,
      loopId: run.pin.loopId,
      loopVersion: run.pin.loopVersion,
      verified: true,
      proofSummary: { ...verified.summary, verifyCommand: formatEvidenceVerifyCommand(run.runId, archivePrivatePaths) },
      evidencePacketSha256: verified.evidencePacketSha256,
      checksumManifestSha256: verified.checksumManifestSha256,
      approvalEventId: run._evidence?.approvalEventId || null,
      packetDir: run._evidence?.packetDir || null,
      evidencePacket,
      checksumManifest: snapshot.sumsBytes.toString('utf8'),
    };
  }

  function getRunEvidenceArchive(rawIdentity, runId) {
    const identity = normalizeIdentity(rawIdentity);
    assertOperator(identity, 'loop_evidence_download');
    const run = getRun(identity, runId);
    const { snapshot } = captureRunEvidence(run);
    const projectId = run.provenance?.scope?.projectId;
    const privatePaths = resolveEvidencePrivatePaths(stateManager, projectId, resolveGitRepoDirForProject(projectId));
    return buildEvidenceArchive(snapshot, { privatePaths });
  }

  // ─── Sub-Projects ─────────────────────────────────────────────────

  function listSubprojects(rawIdentity, parentProjectId) {
    const identity = normalizeIdentity(rawIdentity);
    if (!stateManager) {
      throw new LoopError('STATE_UNAVAILABLE', 'State manager unavailable', { statusCode: 503 });
    }
    const parentProj = assertProjectAccess(identity, parentProjectId, { allowNull: false });
    const authorizedProjectIds = getAuthorizedProjectIds(identity);

    const allLoops = loopStore.listLoops({});
    const loopCountsByProject = {};
    for (const lp of allLoops) {
      if (lp.projectId) {
        loopCountsByProject[lp.projectId] = (loopCountsByProject[lp.projectId] || 0) + 1;
      }
    }

    const visibility = resolveDescendantVisibility(parentProjectId, stateManager.listProjects(), agentsMap, {
      loopCountsByProject,
      authorizedProjectIds,
    });
    const directChildren = visibility.descendants.filter(d => d.parentProjectId === parentProjectId);
    const parentEffRoster = stateManager.getEffectiveProjectRoster(parentProjectId);
    return {
      parentProjectId,
      parentDisplayName: parentProj?.displayName || parentProjectId,
      parentEffectiveRoster: parentEffRoster,
      subprojects: directChildren,
      visibility,
    };
  }

  function createSubproject(rawIdentity, parentProjectId, payload = {}) {
    const identity = normalizeIdentity(rawIdentity);
    assertOperator(identity, 'subproject_create');
    if (!stateManager) {
      throw new LoopError('STATE_UNAVAILABLE', 'State manager unavailable', { statusCode: 503 });
    }
    assertProjectAccess(identity, parentProjectId, { allowNull: false });

    const {
      id = null,
      slug,
      title = null,
      displayName = null,
      params = {},
      roster = undefined,
      workspaceMode = 'subdir',
      channels = ['general'],
      mode = 'static',
      repoConfig = undefined,
    } = payload || {};

    if (!slug) {
      throw new LoopError('INVALID_SLUG', 'slug is required', { statusCode: 400 });
    }

    if (roster !== undefined && roster !== null) {
      const unknownIds = collectRosterAgentIds(roster).filter(a => !agentsMap[a]);
      if (unknownIds.length > 0) {
        throw new LoopError('UNKNOWN_AGENT', `Unknown agent id(s) in roster: ${unknownIds.join(', ')}`, { statusCode: 400 });
      }
    }

    try {
      const created = stateManager.createSubProject(parentProjectId, {
        id,
        slug,
        title,
        displayName,
        params,
        roster,
        workspaceMode,
        channels,
        mode,
        repoConfig,
      });
      const effectiveRoster = stateManager.getEffectiveProjectRoster(created.id);
      return {
        ...created,
        effectiveRoster,
      };
    } catch (err) {
      const msg = String(err?.message || err);
      const isConflict = /already exists|collision/i.test(msg);
      throw new LoopError(isConflict ? 'SUBPROJECT_CONFLICT' : 'INVALID_SUBPROJECT', msg, { statusCode: isConflict ? 409 : 400 });
    }
  }

  return {
    listLoops,
    getLoop,
    listLoopVersions,
    getLoopVersion,
    publishLoopVersion,
    getLoopSchedules,
    setLoopSchedule,
    deleteLoopSchedule,
    startAndExecuteRun,
    listRuns,
    getRun,
    compareRuns,
    cancelRun,
    approveRun,
    maybeAutoApproveRun,
    recoverPolicyAutoApprovals,
    getRunEvidence,
    getRunEvidenceArchive,
    listSubprojects,
    createSubproject,
  };
}
