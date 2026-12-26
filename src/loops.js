/**
 * Phase 2A — Static Loop Engine (Hardened per GPT-6.2 Sol #88 Review).
 *
 * Implements:
 *  - validateLoopDAG: static topology (duplicate deps rejected), placeholder checks,
 *    source-bound reducer/effect/anchor digests, concurrent output-collision audit
 *  - renderLoopPrompt: single-pass UTF-8 {{params.name}} rendering (fresh Buffer copy per attempt)
 *  - validateFanIn: identity-aware + transitive-parent selected/succeeded barrier
 *  - executeReduce: allowlisted plain-code transforms (artifact-index@1, evidence-summary@1 — ZERO LLM,
 *    real source-code SHA-256 digests, node-namespaced output digests)
 *  - resolveChecker: fresh-context cross-agent/cross-provider independent checker
 *    (reconstructed exclusions on resume; excludes workers, aliases, instances & governor)
 *  - runAnchor: argv-only subprocess Anchor runner against an ISOLATED detached checkout of pinned commit SHA
 *  - createLoopEngine: single-owner run claim, Promise.allSettled quiescence, fenced terminal transitions,
 *    crash-safe single-send reservation guard, full-diff + symlink-mode worktree write audit,
 *    leaf Git worktree flush + multi-batch dynamic base SHA + crash ancestry recovery.
 *
 *  Graph & Loops PR 2:
 *   - Durable & clean cancellation: phase !== 'running' fences (cross-process cancels are never missed),
 *     user-cancel vs sibling-batch-failure abort hubs (a cancel is always recorded as cancelled),
 *     engine-level timeoutMs enforcement, process-group teardown for Anchor runners, and remote-owner
 *     aware cancelRun.
 *   - Canonical selected-evidence: selectRunAnchors() is the ONE selected-anchor set every digest and
 *     gate hashes/validates, and validateFinalProofBinding() rejects proofs bound to an earlier SHA.
 *   - Run-private Git ref promotion fence: worktree commits are staged on refs/heads/synapse/loop-stage/<runId>
 *     and the live destination ref is advanced only after verification passes AND the final cancellation
 *     fence holds; hoisted per-attempt worktree cleanup so failed/errored/timed-out attempts never leak.
 */

import Ajv from 'ajv';
import { execFileSync, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join, relative, resolve as pathResolve, sep } from 'path';
import { validateGraphDAG } from './workflow-dag.js';
import {
  DEFAULT_MAX_ARTIFACT_BYTES,
  LOOP_ID_RE,
  SHA256_RE,
  buildModelQuantEntry,
  canonicalJson,
  resolveLoopParams,
  sha256Buffer,
  sha256Hex,
} from './loop-store.js';
import { modelClass, rosterAllowsAgentAnyRole } from './roster.js';
import { classifyExitSignal } from './orchestrator/execution-exit.js';
import { LoopRouteDeferredError, providerRouteAllowed as defaultProviderRouteAllowed } from './orchestrator/provider-route.js';
import { createLogger, redactSensitive } from './logger.js';
import { FIXED_CHILD_ENV, readVerifiedBytes, VerifiedExecError } from './verified-exec.js';
import { extractWorktreeAttemptId, prepareContainedSpawn } from './containment.js';
import { casUpdateRef, normalizeRepoPrecondition, RepoPreconditionError, resolveRepoIdentity, sameRepoIdentity, validateMutatingRepoPrecondition } from './repo-precondition.js';

const log = createLogger('loops');
const ajv = new Ajv({ allErrors: true, strict: false });

export const VALID_LOOP_NODE_KINDS = new Set([
  'agent', 'check', 'verify', 'reduce', 'anchor', 'http', 'webhook', 'shell',
]);

export const VALID_WORKSPACES = new Set(['shared', 'node-dir', 'worktree', 'read-only']);
export const VALID_EFFECTS = new Set(['read-only', 'idempotency-key', 'single-send']);

export class LoopError extends Error {
  constructor(code, message, { statusCode = 400, details = null } = {}) {
    super(message);
    this.name = 'LoopError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

// Journal detail for a sub-second CLI death. exitCode is a process status
// (0–255) or null — never an unbounded string. The message is redacted, control
// characters stripped, and cut so a persona-sized stderr cannot flood journald.
const EXECUTION_ERROR_DETAIL_MAX = 480;

function boundedProcessExitCode(err) {
  const classified = classifyExitSignal(err);
  let code = classified.exitCode;
  if (typeof code !== 'number') {
    const msg = err instanceof Error ? err.message : '';
    const matched = /^\s*exit(?:\s+code)?\s*[:=]?\s*(\d{1,3})\b/i.exec(msg);
    if (matched) code = Number(matched[1]);
  }
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > 255) return null;
  return code;
}

function sanitizedAttemptDetail(err) {
  const message = err instanceof Error
    ? err.message
    : (err && typeof err === 'object' && typeof err.message === 'string' ? err.message : '');
  const stderr = err && typeof err === 'object' && typeof err.stderr === 'string' ? err.stderr : '';
  const raw = message || stderr || (err == null ? '' : String(err));
  const cleaned = String(redactSensitive(raw))
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= EXECUTION_ERROR_DETAIL_MAX) return cleaned;
  return `${cleaned.slice(0, EXECUTION_ERROR_DETAIL_MAX)}…`;
}

// ─── Allowlisted Plain-Code Reducers (ZERO LLM, source-bound digests) ───

function runArtifactIndexReducer({ node, inputs, run }) {
  const workers = [...inputs]
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
    .map(att => ({
      nodeId: att.nodeId,
      attemptId: att.attemptId,
      ordinal: att.ordinal,
      commitSha: att.commitSha || null,
      outputs: [...(att.outputs || [])].sort((x, y) => x.path.localeCompare(y.path)),
    }));
  const fileDigests = {};
  const fileDigestsByNode = {};
  for (const w of workers) {
    fileDigestsByNode[w.nodeId] = { attemptId: w.attemptId, files: {} };
    for (const out of w.outputs) {
      fileDigestsByNode[w.nodeId].files[out.path] = out.sha256;
      const key = Object.prototype.hasOwnProperty.call(fileDigests, out.path)
        ? `${w.nodeId}:${out.path}`
        : out.path;
      fileDigests[key] = out.sha256;
    }
  }
  const payload = {
    schemaVersion: 1,
    transformId: 'artifact-index@1',
    runId: run.runId,
    nodeId: node.nodeId,
    promotedHeadSha: run.provenance?.source?.postIntegrationHeadSha || null,
    workers,
    fileDigests,
    fileDigestsByNode,
  };
  const outPath = (node.outputs && node.outputs[0]?.path) || 'build-index.json';
  return [{ path: outPath, content: Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8') }];
}

function runEvidenceSummaryReducer({ node, inputs, run }) {
  const anchorOutcomes = (run.anchors || []).map(a => ({
    anchorId: a.anchorId,
    nodeId: a.nodeId,
    attemptId: a.attemptId,
    subjectSha: a.subjectSha,
    outcome: a.outcome,
  }));
  const checkerNodeId = run._checkerNodeId || null;
  const payload = {
    schemaVersion: 1,
    transformId: 'evidence-summary@1',
    runId: run.runId,
    loopId: run.pin.loopId,
    loopVersion: run.pin.loopVersion,
    manifestHash: run.pin.manifestHash,
    promotedHeadSha: run.provenance?.source?.postIntegrationHeadSha || null,
    checkerNodeId,
    anchorOutcomes,
    inputs: [...inputs]
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .map(att => ({
        nodeId: att.nodeId,
        attemptId: att.attemptId,
        outputs: att.outputs || [],
      })),
  };
  const outPath = (node.outputs && node.outputs[0]?.path) || 'summary.json';
  return [{ path: outPath, content: Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8') }];
}

// P2 #4: Hash actual reducer function source code so ANY implementation change invalidates stale pins!
export const REDUCER_REGISTRY = Object.freeze({
  'artifact-index@1': {
    id: 'artifact-index@1',
    digest: sha256Hex(`artifact-index@1\n${runArtifactIndexReducer.toString()}`),
    execute: runArtifactIndexReducer,
  },
  'evidence-summary@1': {
    id: 'evidence-summary@1',
    digest: sha256Hex(`evidence-summary@1\n${runEvidenceSummaryReducer.toString()}`),
    execute: runEvidenceSummaryReducer,
  },
});

export function getReducerDigest(transformId) {
  return REDUCER_REGISTRY[transformId]?.digest || null;
}

// ─── Safe Relative Path Normalization & Collision Audit ────────────────

export function normalizeSafeRelativePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new LoopError('INVALID_OUTPUT_PATH', 'Output path must be a non-empty relative string');
  }
  if (/[\u0000-\u001F\u007F]/.test(rawPath)) {
    throw new LoopError('INVALID_OUTPUT_PATH', `Output path contains control characters: "${rawPath}"`);
  }
  const unix = rawPath.replace(/\\/g, '/');
  if (unix.startsWith('/') || /^[a-zA-Z]:/.test(unix)) {
    throw new LoopError('INVALID_OUTPUT_PATH', `Absolute output path prohibited: "${rawPath}"`);
  }
  const parts = unix.split('/');
  if (parts.some(p => p === '..')) {
    throw new LoopError('INVALID_OUTPUT_PATH', `Path traversal prohibited in output path: "${rawPath}"`);
  }
  const cleaned = parts.filter(p => p && p !== '.').join('/');
  if (!cleaned) {
    throw new LoopError('INVALID_OUTPUT_PATH', `Output path resolves to root: "${rawPath}"`);
  }
  return cleaned;
}

function pathsCollide(pathA, pathB) {
  if (pathA === pathB) return true;
  if (pathA.startsWith(pathB + '/') || pathB.startsWith(pathA + '/')) return true;
  return false;
}

/**
 * P1 #5 & #6: Enforce subdir sub-project Git write subtree confinement across both
 * manifest publication, manual/scheduled run admission, and runtime Git commit audit.
 */
export function assertSubdirGitConfinement(manifest, project) {
  if (!project || project.workspaceMode !== 'subdir' || !project.gitWriteSubtree) return;
  const prefix = normalizeSafeRelativePath(project.gitWriteSubtree);
  for (const node of (manifest.nodes || [])) {
    for (const out of (node.outputs || [])) {
      if (out.storage !== 'git') continue;
      const norm = normalizeSafeRelativePath(out.path);
      if (norm !== prefix && !norm.startsWith(`${prefix}/`)) {
        throw new LoopError(
          'SUBTREE_VIOLATION',
          `Subdir sub-project "${project.id || project.name}" restricts Git writes to "${prefix}/" (got "${norm}" in node "${node.nodeId}")`,
          { statusCode: 400 }
        );
      }
    }
  }
}

export function extractPromptParamNames(template) {
  if (typeof template !== 'string') return [];
  const names = new Set();
  const re = /\{\{params\.([a-zA-Z0-9_]+)\}\}/g;
  let m;
  while ((m = re.exec(template)) !== null) {
    names.add(m[1]);
  }
  return [...names];
}

export function renderLoopPrompt(template, params = {}) {
  if (typeof template !== 'string') {
    throw new LoopError('INVALID_PROMPT', 'Loop node prompt must be a string');
  }
  const rendered = template.replace(/\{\{params\.([a-zA-Z0-9_]+)\}\}/g, (match, name) => {
    if (!Object.prototype.hasOwnProperty.call(params, name) || params[name] === undefined) {
      throw new LoopError('UNKNOWN_PROMPT_PARAM', `Prompt references unknown parameter "${name}"`);
    }
    const val = params[name];
    return typeof val === 'string' ? val : canonicalJson(val);
  });
  return Buffer.from(rendered, 'utf8');
}

// ─── Static Loop Manifest & DAG Validation ─────────────────────────────

export function validateLoopDAG(manifest, registries = {}) {
  if (!manifest || typeof manifest !== 'object') {
    throw new LoopError('INVALID_MANIFEST', 'LoopManifest must be an object');
  }
  if (manifest.schemaVersion !== 1) {
    throw new LoopError('INVALID_MANIFEST', `Unsupported LoopManifest schemaVersion: ${manifest.schemaVersion}`);
  }
  if (!LOOP_ID_RE.test(String(manifest.loopId || ''))) {
    throw new LoopError('INVALID_MANIFEST', `Invalid loopId "${manifest.loopId}"`);
  }
  if (!Array.isArray(manifest.nodes) || manifest.nodes.length === 0) {
    throw new LoopError('INVALID_MANIFEST', 'LoopManifest must declare at least one node');
  }

  const graph = validateGraphDAG(manifest.nodes, {
    idField: 'nodeId',
    depsField: 'dependsOn',
    emptyError: 'Loop must have at least one node',
    duplicateError: 'Duplicate nodeId in LoopManifest',
    cycleError: 'LoopManifest contains a cycle',
    stableOrder: true,
    requireStringIds: true,
    rejectDuplicateDeps: true,
  });
  if (!graph.valid) {
    throw new LoopError('INVALID_DAG', graph.error);
  }

  const schemaProps = manifest.paramsSchema?.properties || {};
  const anchorMap = new Map();
  for (const spec of (manifest.anchors || [])) {
    if (!spec || !LOOP_ID_RE.test(String(spec.anchorId || ''))) {
      throw new LoopError('INVALID_ANCHOR_SPEC', `Invalid anchorId "${spec?.anchorId}"`);
    }
    if (anchorMap.has(spec.anchorId)) {
      throw new LoopError('INVALID_ANCHOR_SPEC', `Duplicate anchorId "${spec.anchorId}"`);
    }
    if (!SHA256_RE.test(String(spec.implementationDigest || ''))) {
      throw new LoopError('INVALID_ANCHOR_SPEC', `Anchor "${spec.anchorId}" requires a 64-hex implementationDigest`);
    }
    if (!Array.isArray(spec.requiredAssertions) || spec.requiredAssertions.length === 0) {
      throw new LoopError('INVALID_ANCHOR_SPEC', `Anchor "${spec.anchorId}" must declare non-empty requiredAssertions`);
    }
    if (registries?.anchors && registries.anchors[spec.runnerId]) {
      const reg = registries.anchors[spec.runnerId];
      if (reg.digest && reg.digest !== spec.implementationDigest) {
        throw new LoopError('DIGEST_MISMATCH', `Anchor "${spec.anchorId}" digest does not match registered runner "${spec.runnerId}"`);
      }
    }
    anchorMap.set(spec.anchorId, spec);
  }

  const nodeMap = new Map();
  const normalizedOutputsByNode = new Map();
  const referencedAnchors = new Set();

  for (const node of manifest.nodes) {
    if (!LOOP_ID_RE.test(String(node.nodeId || ''))) {
      throw new LoopError('INVALID_NODE_ID', `Invalid nodeId "${node.nodeId}"`);
    }
    if (!VALID_LOOP_NODE_KINDS.has(node.kind)) {
      throw new LoopError('INVALID_NODE_KIND', `Invalid node kind "${node.kind}" on "${node.nodeId}"`);
    }
    if (!VALID_WORKSPACES.has(node.workspace)) {
      throw new LoopError('INVALID_WORKSPACE', `Invalid workspace "${node.workspace}" on "${node.nodeId}"`);
    }
    const isCheckerNode = node.kind === 'check' || node.kind === 'verify';
    if (isCheckerNode && node.workspace !== 'read-only') {
      throw new LoopError(
        'INVALID_CHECKER_WORKSPACE',
        `Checker node "${node.nodeId}" MUST use workspace="read-only" (got "${node.workspace}")`
      );
    }
    if (node.kind !== 'agent' && node.workspace === 'worktree') {
      throw new LoopError(
        'INVALID_WORKSPACE',
        `workspace="worktree" is only supported on agent nodes ("${node.nodeId}" is kind="${node.kind}")`
      );
    }
    if (!Number.isFinite(Number(node.timeoutMs)) || Number(node.timeoutMs) <= 0) {
      throw new LoopError('INVALID_TIMEOUT', `Node "${node.nodeId}" requires positive timeoutMs`);
    }

    const normOuts = [];
    for (const out of (node.outputs || [])) {
      const normPath = normalizeSafeRelativePath(out.path);
      if (out.storage !== 'artifact' && out.storage !== 'git') {
        throw new LoopError('INVALID_OUTPUT_STORAGE', `Invalid output storage "${out.storage}" on "${node.nodeId}"`);
      }
      if (out.storage === 'git' && (node.workspace !== 'worktree' || node.kind !== 'agent')) {
        throw new LoopError(
          'INVALID_GIT_WORKSPACE',
          `Git-writing node "${node.nodeId}" MUST be an agent node with workspace="worktree"`
        );
      }
      normOuts.push({ path: normPath, storage: out.storage });
    }
    normalizedOutputsByNode.set(node.nodeId, normOuts);

    if (node.kind === 'agent' || node.kind === 'check' || node.kind === 'verify') {
      if (typeof node.prompt !== 'string' || node.prompt.length === 0) {
        throw new LoopError('INVALID_PROMPT', `Node "${node.nodeId}" requires a non-empty prompt`);
      }
      for (const paramName of extractPromptParamNames(node.prompt)) {
        if (!Object.prototype.hasOwnProperty.call(schemaProps, paramName)) {
          throw new LoopError('UNKNOWN_PROMPT_PARAM', `Node "${node.nodeId}" prompt references undeclared param "${paramName}"`);
        }
      }
      if (node.kind === 'check' || node.kind === 'verify') {
        if (node.modelSeparation !== 'prefer-different-class' && node.modelSeparation !== 'require-different-provider') {
          throw new LoopError('INVALID_CHECKER', `Checker node "${node.nodeId}" requires valid modelSeparation`);
        }
      }
    } else if (node.kind === 'reduce') {
      const reducer = registries?.reducers?.[node.transformId] || REDUCER_REGISTRY[node.transformId];
      if (!reducer) {
        throw new LoopError('UNALLOWLISTED_REDUCER', `Reduce node "${node.nodeId}" uses unallowlisted transformId "${node.transformId}"`);
      }
      if (node.implementationDigest !== reducer.digest) {
        throw new LoopError('DIGEST_MISMATCH', `Reduce node "${node.nodeId}" implementationDigest mismatch for "${node.transformId}"`);
      }
    } else if (node.kind === 'anchor') {
      if (!anchorMap.has(node.anchorId)) {
        throw new LoopError('UNKNOWN_ANCHOR', `Anchor node "${node.nodeId}" references undeclared anchorId "${node.anchorId}"`);
      }
      if (referencedAnchors.has(node.anchorId)) {
        throw new LoopError('DUPLICATE_ANCHOR_ID', `Anchor "${node.anchorId}" is wired to multiple anchor nodes (duplicate on "${node.nodeId}")`);
      }
      referencedAnchors.add(node.anchorId);
    } else if (node.kind === 'http' || node.kind === 'webhook' || node.kind === 'shell') {
      if (!VALID_EFFECTS.has(node.effect)) {
        throw new LoopError('INVALID_EFFECT', `Effect node "${node.nodeId}" requires effect in read-only|idempotency-key|single-send`);
      }
      if (!SHA256_RE.test(String(node.implementationDigest || ''))) {
        throw new LoopError('INVALID_DIGEST', `Effect node "${node.nodeId}" requires 64-hex implementationDigest`);
      }
      if (registries?.effects && registries.effects[node.operationId]) {
        const regEff = registries.effects[node.operationId];
        if (regEff.digest && regEff.digest !== node.implementationDigest) {
          throw new LoopError('DIGEST_MISMATCH', `Effect node "${node.nodeId}" digest mismatch for operation "${node.operationId}"`);
        }
      }
    }

    nodeMap.set(node.nodeId, node);
  }

  for (const spec of (manifest.anchors || [])) {
    if (!referencedAnchors.has(spec.anchorId)) {
      throw new LoopError('UNREACHABLE_ANCHOR', `Declared anchor "${spec.anchorId}" is not wired to any anchor node`);
    }
  }

  for (const [outKey, ref] of Object.entries(manifest.outputs || {})) {
    if (!ref || !nodeMap.has(ref.nodeId)) {
      throw new LoopError('INVALID_MANIFEST_OUTPUT', `Manifest output "${outKey}" references unknown node "${ref?.nodeId}"`);
    }
    const normRefPath = normalizeSafeRelativePath(ref.path);
    const nodeOuts = normalizedOutputsByNode.get(ref.nodeId) || [];
    if (!nodeOuts.some(o => o.path === normRefPath)) {
      throw new LoopError('INVALID_MANIFEST_OUTPUT', `Manifest output "${outKey}" path "${ref.path}" not declared on node "${ref.nodeId}"`);
    }
  }

  if (manifest.evidence?.checkerNodeId !== undefined) {
    const checker = nodeMap.get(manifest.evidence.checkerNodeId);
    if (!checker || (checker.kind !== 'check' && checker.kind !== 'verify')) {
      throw new LoopError('INVALID_EVIDENCE_CONFIG', `evidence.checkerNodeId "${manifest.evidence.checkerNodeId}" must reference a check/verify node`);
    }
  }
  for (const spec of manifest.anchors || []) {
    // An anchor that binds to a receipt reruns against the EXACT committed stdout of an upstream effect node.
    if (spec.receiptNodeId === undefined) continue;
    const anchorNode = nodeMap.get(manifest.nodes.find(n => n.anchorId === spec.anchorId)?.nodeId);
    const bound = nodeMap.get(spec.receiptNodeId);
    if (!bound || !['http', 'webhook', 'shell'].includes(bound.kind) || !anchorNode?.dependsOn?.includes(spec.receiptNodeId)) {
      throw new LoopError('INVALID_MANIFEST_ANCHOR', `anchor "${spec.anchorId}" receiptNodeId "${spec.receiptNodeId}" must be an effect node the anchor node depends on`);
    }
  }

  const nodeIds = graph.order;
  for (let i = 0; i < nodeIds.length; i++) {
    for (let j = i + 1; j < nodeIds.length; j++) {
      const idA = nodeIds[i];
      const idB = nodeIds[j];
      const ordered = graph.predecessors.get(idA).has(idB) || graph.predecessors.get(idB).has(idA);
      if (ordered) continue;

      const nodeA = nodeMap.get(idA);
      const nodeB = nodeMap.get(idB);
      const outsA = normalizedOutputsByNode.get(idA) || [];
      const outsB = normalizedOutputsByNode.get(idB) || [];

      for (const oA of outsA) {
        for (const oB of outsB) {
          const sameSharedNs =
            (oA.storage === 'git' && oB.storage === 'git')
            || (oA.storage === 'artifact' && oB.storage === 'artifact' && nodeA.workspace === 'shared' && nodeB.workspace === 'shared');
          if (sameSharedNs && pathsCollide(oA.path, oB.path)) {
            throw new LoopError(
              'OUTPUT_PATH_COLLISION',
              `Concurrent nodes "${idA}" ("${oA.path}") and "${idB}" ("${oB.path}") collide in shared namespace`,
              { details: { nodeA: idA, pathA: oA.path, nodeB: idB, pathB: oB.path } }
            );
          }
        }
      }
    }
  }

  if (manifest.defaults && typeof manifest.defaults === 'object' && Object.keys(manifest.defaults).length > 0) {
    const partialSchema = { ...(manifest.paramsSchema || { type: 'object' }) };
    delete partialSchema.required;
    const validateDefaults = ajv.compile(partialSchema);
    if (!validateDefaults(manifest.defaults)) {
      const detail = (validateDefaults.errors || []).map(e => `${e.instancePath || '/'} ${e.message}`).join('; ');
      throw new LoopError('INVALID_DEFAULTS', `Manifest defaults violate paramsSchema: ${detail}`);
    }
  }

  return {
    valid: true,
    order: graph.order,
    predecessors: graph.predecessors,
    descendants: graph.descendants,
    nodeMap,
    anchorMap,
    normalizedOutputsByNode,
  };
}

// ─── Dependency Version & Identity-Aware Fan-In ────────────────────────

export function computeDependencyVersion({ manifestHash, nodeId, upstreamAttempts = [], sourceSha = null }) {
  const canonicalUpstreams = [...upstreamAttempts]
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
    .map(u => ({
      nodeId: u.nodeId,
      attemptId: u.attemptId,
      dependencyVersion: u.dependencyVersion || null,
      outputs: [...(u.outputs || [])]
        .sort((x, y) => x.path.localeCompare(y.path))
        .map(o => ({ path: o.path, sha256: o.sha256, bytes: o.bytes })),
      commitSha: u.commitSha || null,
    }));
  return sha256Hex(canonicalJson({
    manifestHash,
    nodeId,
    sourceSha: sourceSha || null,
    upstreams: canonicalUpstreams,
  }));
}

export function validateFanIn(run, node, expectedNodeIds, { loopStore = null, manifest = null, sourceSha = null } = {}) {
  const expected = Array.isArray(expectedNodeIds) ? expectedNodeIds : (node.dependsOn || []);
  const uniqueExpected = new Set(expected);
  if (uniqueExpected.size !== expected.length) {
    throw new LoopError('FAN_IN_SHORTFALL', `Duplicate upstream node ID in expectedNodeIds for "${node.nodeId}"`);
  }

  const selected = [];
  const manifestNodeMap = new Map((manifest?.nodes || []).map(n => [n.nodeId, n]));
  const verifiedMemo = new Map();
  const visiting = new Set();

  const verifyNodeAttemptRecursive = (depId, expectedAttemptId = null, requireExpectedAttemptId = false) => {
    const selectedAttemptId = run.selectedAttempts?.[depId];
    if (!selectedAttemptId) {
      throw new LoopError('FAN_IN_SHORTFALL', `Missing selected attempt for upstream "${depId}" before "${node.nodeId}"`);
    }
    if (requireExpectedAttemptId) {
      if (typeof expectedAttemptId !== 'string' || expectedAttemptId.length === 0) {
        throw new LoopError('FAN_IN_SHORTFALL', `Missing or empty ancestor attemptId for upstream "${depId}"`);
      }
      if (selectedAttemptId !== expectedAttemptId) {
        throw new LoopError('FAN_IN_SHORTFALL', `Stale non-selected ancestor "${depId}:${expectedAttemptId}" (selected is "${selectedAttemptId}")`);
      }
    } else if (expectedAttemptId !== null && selectedAttemptId !== expectedAttemptId) {
      throw new LoopError('FAN_IN_SHORTFALL', `Stale non-selected ancestor "${depId}:${expectedAttemptId}" (selected is "${selectedAttemptId}")`);
    }
    if (verifiedMemo.has(depId)) return verifiedMemo.get(depId);
    if (visiting.has(depId)) {
      throw new LoopError('FAN_IN_SHORTFALL', `Cycle detected in ancestor attempts at "${depId}"`);
    }
    visiting.add(depId);

    const attempts = run.nodeAttempts?.[depId] || [];
    const attempt = attempts.find(a => a.attemptId === selectedAttemptId);
    if (!attempt) {
      throw new LoopError('FAN_IN_SHORTFALL', `Selected attempt "${selectedAttemptId}" not found for upstream "${depId}"`);
    }
    if (attempt.runId !== run.runId) {
      throw new LoopError('FAN_IN_SHORTFALL', `Foreign runId "${attempt.runId}" on upstream "${depId}" (expected "${run.runId}")`);
    }
    if (attempt.nodeId !== depId) {
      throw new LoopError('FAN_IN_SHORTFALL', `Mismatched nodeId "${attempt.nodeId}" in slot "${depId}"`);
    }
    if (attempt.terminalStatus !== 'succeeded') {
      throw new LoopError('FAN_IN_SHORTFALL', `Upstream "${depId}" attempt "${selectedAttemptId}" has terminalStatus="${attempt.terminalStatus}" (must be "succeeded")`);
    }

    const depNodeDef = manifestNodeMap.get(depId);
    const declaredParentIds = [...new Set(depNodeDef?.dependsOn || [])].sort();
    const recordedParentIds = (attempt.inputs || []).map(i => i.nodeId).sort();
    if (depNodeDef && JSON.stringify(declaredParentIds) !== JSON.stringify(recordedParentIds)) {
      throw new LoopError('FAN_IN_SHORTFALL', `Upstream "${depId}" recorded inputs [${recordedParentIds}] do not match declared dependsOn [${declaredParentIds}]`);
    }

    const upstreamSourceSha = attempt.inputsSourceSha !== undefined ? attempt.inputsSourceSha : (sourceSha ?? run.provenance?.source?.baseSha ?? null);
    const depInputsResolved = (attempt.inputs || []).map(inp => {
      const parentAtt = verifyNodeAttemptRecursive(inp.nodeId, inp.attemptId, true);
      if (parentAtt.dependencyVersion !== inp.dependencyVersion) {
        throw new LoopError('FAN_IN_SHORTFALL', `Stale dependencyVersion on parent "${inp.nodeId}" for "${depId}"`);
      }
      return parentAtt;
    });

    const recomputedDepVer = computeDependencyVersion({
      manifestHash: run.pin.manifestHash,
      nodeId: depId,
      upstreamAttempts: depInputsResolved,
      sourceSha: upstreamSourceSha,
    });
    if (attempt.dependencyVersion !== recomputedDepVer) {
      throw new LoopError(
        'FAN_IN_SHORTFALL',
        `Dependency version mismatch on upstream "${depId}" (recorded ${attempt.dependencyVersion}, expected ${recomputedDepVer})`
      );
    }

    const declaredPaths = (depNodeDef?.outputs || []).map(o => normalizeSafeRelativePath(o.path));
    const outputMap = new Map((attempt.outputs || []).map(o => [normalizeSafeRelativePath(o.path), o]));
    for (const reqPath of declaredPaths) {
      const ref = outputMap.get(reqPath);
      if (!ref) {
        throw new LoopError('FAN_IN_SHORTFALL', `Upstream "${depId}" missing required output "${reqPath}"`);
      }
      if (loopStore && !loopStore.verifyFileRef(ref)) {
        throw new LoopError('FAN_IN_SHORTFALL', `Upstream "${depId}" output "${reqPath}" failed digest verification`);
      }
    }

    visiting.delete(depId);
    verifiedMemo.set(depId, attempt);
    return attempt;
  };

  for (const depId of [...uniqueExpected].sort()) {
    selected.push(verifyNodeAttemptRecursive(depId, null));
  }

  return selected;
}

// ─── Canonical Selected Evidence & Final-SHA Proof Binding (PR 2) ──────

/**
 * The ONE selected-anchor set of a run: AnchorResults whose attempt is the node's selected attempt.
 * Every anchorSetSha256 digest (UI summary, approval, evidence packet) and every proof gate hashes or
 * validates exactly this set — never "all anchors" in one place and "selected anchors" in another.
 */
export function selectRunAnchors(run) {
  const selected = run?.selectedAttempts || {};
  return (run?.anchors || []).filter(a => a && selected[a.nodeId] === a.attemptId);
}

/**
 * The source SHA a node must be exercised against: the run-private staging tip once any Git batch has
 * been staged, else the promoted head, else the pinned base.
 */
export function resolveEffectiveSourceSha(run) {
  const source = run?.provenance?.source;
  if (!source) return null;
  return source.stagedHeadSha || source.postIntegrationHeadSha || source.baseSha || null;
}

/**
 * Proof integrity gate: every SELECTED Anchor proof and the designated PR checker proof must bind to the
 * FINAL source SHA that verification is about to pass (and promotion is about to publish). A proof
 * produced against an earlier SHA — e.g. an Anchor exercised before a later Git batch was staged — can
 * never let a run pass verification or enter approval.
 */
export function validateFinalProofBinding(run, { finalSha = null, manifest = null } = {}) {
  if (!run) throw new LoopError('RUN_NOT_FOUND', 'Run record is required to validate proof binding', { statusCode: 404 });
  const selectedAnchors = selectRunAnchors(run);
  const seenAnchorIds = new Set();
  const stale = [];
  for (const a of selectedAnchors) {
    if (seenAnchorIds.has(a.anchorId)) {
      throw new LoopError('DUPLICATE_ANCHOR_PROOF', `Multiple selected anchor proofs exist for anchorId "${a.anchorId}"`, { statusCode: 409 });
    }
    seenAnchorIds.add(a.anchorId);
    if (a.subjectSha !== finalSha) {
      stale.push({ kind: 'anchor', anchorId: a.anchorId, nodeId: a.nodeId, attemptId: a.attemptId, proofSha: a.subjectSha || null });
    }
  }
  const checkerNodeId = manifest?.evidence?.mode === 'pr' ? manifest.evidence.checkerNodeId : null;
  if (checkerNodeId) {
    const review = run._checkerReview;
    const selectedAttemptId = run.selectedAttempts?.[checkerNodeId] ?? null;
    if (!review || review.nodeId !== checkerNodeId || review.attemptId !== selectedAttemptId) {
      throw new LoopError('PR_EVIDENCE_INCOMPLETE', 'Designated checker review missing or mismatched', { statusCode: 409 });
    }
    if (review.reviewedSourceSha !== finalSha) {
      stale.push({ kind: 'checker', nodeId: checkerNodeId, attemptId: review.attemptId, proofSha: review.reviewedSourceSha || null });
    }
  }
  if (stale.length > 0) {
    const first = stale[0];
    const subject = first.kind === 'anchor' ? `Anchor "${first.anchorId}"` : `Checker "${first.nodeId}"`;
    throw new LoopError(
      first.kind === 'anchor' ? 'STALE_ANCHOR_PROOF' : 'STALE_CHECKER_PROOF',
      `${subject} proof binds to ${first.proofSha} but the final source SHA is ${finalSha}`,
      { statusCode: 409, details: { finalSha, stale } }
    );
  }
  return { finalSha, selectedAnchors: selectRunAnchors(run) };
}

// ─── Plain-Code Reduce Execution ───────────────────────────────────────

export function executeReduce(node, inputs, { loopStore, stagingDir, run, reducers = {} }) {
  const reducer = reducers?.[node.transformId] || REDUCER_REGISTRY[node.transformId];
  if (!reducer) {
    throw new LoopError('UNALLOWLISTED_REDUCER', `Unallowlisted reduce transform "${node.transformId}"`);
  }
  if (node.implementationDigest !== reducer.digest) {
    throw new LoopError('DIGEST_MISMATCH', `Reduce "${node.nodeId}" digest mismatch`);
  }

  const declaredPaths = new Set((node.outputs || []).map(o => normalizeSafeRelativePath(o.path)));
  const produced = reducer.execute({ node, inputs, run });
  const refs = [];

  const canonicalStaging = stagingDir ? (mkdirSync(stagingDir, { recursive: true }), realpathSync(stagingDir)) : null;

  for (const item of produced) {
    const normPath = normalizeSafeRelativePath(item.path);
    if (declaredPaths.size > 0 && !declaredPaths.has(normPath)) {
      throw new LoopError('UNDECLARED_WRITE', `Reduce "${node.nodeId}" attempted undeclared output "${normPath}"`);
    }
    if (canonicalStaging) {
      const target = pathResolve(canonicalStaging, normPath);
      if (!target.startsWith(canonicalStaging + sep)) {
        throw new LoopError('PATH_ESCAPE', `Reduce output escapes staging dir: "${normPath}"`);
      }
      mkdirSync(dirname(target), { recursive: true });
      if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
        throw new LoopError('SYMLINK_ESCAPE', `Reduce output target is a symlink: "${normPath}"`);
      }
      writeFileSync(target, item.content);
    }
    const ref = loopStore.writeArtifactBytes(normPath, item.content);
    refs.push(ref);
  }

  return refs;
}

// ─── Independent Fresh-Context Checker Resolution ──────────────────────

export function resolveChecker(node, roster, workerAssignments = [], { agentsMap = {}, priorSessionIds = new Set() } = {}) {
  const workerAgentIds = new Set();
  const workerInstanceIds = new Set();
  const workerProviders = new Set();
  const workerClasses = new Set();

  for (const wa of workerAssignments) {
    if (!wa) continue;
    if (wa.agentId) workerAgentIds.add(String(wa.agentId));
    if (wa.agentInstanceId) workerInstanceIds.add(String(wa.agentInstanceId));
    if (wa.provider) workerProviders.add(String(wa.provider));
    if (wa.modelClass) workerClasses.add(String(wa.modelClass));
    else if (wa.model) workerClasses.add(modelClass(wa.model) || String(wa.model).toLowerCase());
    const def = agentsMap[wa.agentId];
    if (Array.isArray(def?.aliases)) {
      for (const alias of def.aliases) workerAgentIds.add(String(alias));
    }
  }

  const selector = node?.selector || {};
  const candidates = [];

  for (const [id, def] of Object.entries(agentsMap)) {
    if (!def) continue;
    if (String(def.role || '').toLowerCase() === 'governor') continue;
    if (roster && !rosterAllowsAgentAnyRole(roster, id, def)) continue;
    if (selector.agentId && selector.agentId !== id) continue;
    if (selector.role && def.role !== selector.role) continue;
    const candClass = modelClass(def.model) || String(def.model || '').toLowerCase();
    if (selector.modelClass && candClass !== selector.modelClass.toLowerCase()) continue;

    const entry = buildModelQuantEntry(id, def);
    const aliases = Array.isArray(def.aliases) ? def.aliases.map(String) : [];

    if (workerAgentIds.has(id) || workerInstanceIds.has(entry.agentInstanceId) || aliases.some(a => workerAgentIds.has(a))) {
      continue;
    }

    if (node.modelSeparation === 'require-different-provider' && workerProviders.has(entry.provider)) {
      continue;
    }

    const diffProvider = !workerProviders.has(entry.provider);
    const diffClass = !workerClasses.has(entry.modelClass);
    candidates.push({ entry, diffProvider, diffClass });
  }

  if (candidates.length === 0) {
    throw new LoopError(
      'INDEPENDENCE_UNAVAILABLE',
      `No independent checker available for node "${node.nodeId}" (separation=${node.modelSeparation})`,
      { statusCode: 409 }
    );
  }

  candidates.sort((a, b) => {
    if (a.diffClass !== b.diffClass) return a.diffClass ? -1 : 1;
    if (a.diffProvider !== b.diffProvider) return a.diffProvider ? -1 : 1;
    return a.entry.agentId.localeCompare(b.entry.agentId);
  });

  let sessionId = randomUUID();
  while (priorSessionIds.has(sessionId)) {
    sessionId = randomUUID();
  }

  return {
    ...candidates[0].entry,
    sessionId,
    readOnly: true,
    freshSession: true,
  };
}

// ─── Cancellation & Timeout Primitives (Graph & Loops PR 2) ─────────────

/** How often a running Loop re-reads its durable phase so a cancel recorded by another process is observed. */
const CANCEL_POLL_MS = 250;
/** Grace window between SIGTERM and SIGKILL when tearing down an Anchor runner's process group. */
const ANCHOR_KILL_GRACE_MS = 2_000;
/** Default streaming cap per Anchor stdout/stderr stream before artifact persistence. */
export const DEFAULT_ANCHOR_MAX_OUTPUT_BYTES = DEFAULT_MAX_ARTIFACT_BYTES;

function cancelledError(message) {
  return new LoopError('CANCELLED', message, { statusCode: 409 });
}

/**
 * An AbortHub fans ONE durable abort source (user cancel, sibling batch failure) out to any number of
 * in-flight attempt signals while registering exactly one listener on the source itself, so wide DAG
 * batches never trip EventTarget MaxListeners warnings and every attempt can detach cleanly.
 */
function createAbortHub() {
  const controller = new AbortController();
  const members = new Set();
  const reason = () => controller.signal.reason ?? cancelledError('Run cancelled');
  controller.signal.addEventListener('abort', () => {
    for (const member of members) {
      if (!member.signal.aborted) member.abort(reason());
    }
    members.clear();
  }, { once: true });
  return {
    signal: controller.signal,
    get aborted() { return controller.signal.aborted; },
    reason,
    abort(why) {
      if (!controller.signal.aborted) controller.abort(why ?? cancelledError('Run cancelled'));
    },
    join(child) {
      if (controller.signal.aborted) {
        if (!child.signal.aborted) child.abort(reason());
        return;
      }
      members.add(child);
    },
    unjoin(child) { members.delete(child); },
  };
}

/**
 * Fork the per-attempt signal handed to adapters: it fires as soon as the user-cancel hub, the sibling
 * batch-failure hub, or the per-attempt timeout fires — whichever happens first — and detaches from all
 * of them on dispose() so a settled attempt never leaks listeners.
 */
function forkAttemptSignal(hubs, extraSignals = []) {
  const child = new AbortController();
  for (const hub of hubs) hub.join(child);
  const detach = [];
  for (const src of extraSignals) {
    if (!src) continue;
    if (src.aborted) {
      if (!child.signal.aborted) child.abort(src.reason);
      continue;
    }
    const handler = () => { if (!child.signal.aborted) child.abort(src.reason); };
    src.addEventListener('abort', handler, { once: true });
    detach.push(() => src.removeEventListener('abort', handler));
  }
  return {
    signal: child.signal,
    dispose() {
      for (const hub of hubs) hub.unjoin(child);
      for (const fn of detach) fn();
      detach.length = 0;
    },
  };
}

/**
 * Engine-level timeoutMs enforcement: the engine itself never waits longer than timeoutMs for an adapter.
 * The adapter's attempt signal fires when the deadline passes so cooperative adapters can stop early, and
 * the race rejects with NODE_TIMEOUT even when an adapter ignores its signal entirely.
 */
async function raceAttemptTimeout(start, { timeoutMs, attemptTimeout, nodeId, attemptId, signal }) {
  const limit = Number(timeoutMs);
  const hasLimit = Number.isFinite(limit) && limit > 0;
  if (!hasLimit && !signal) return start(signal);
  let timer = null;
  let onAbort = null;
  const racers = [Promise.resolve().then(() => start(signal))];
  if (hasLimit) {
    racers.push(new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new LoopError('NODE_TIMEOUT', `Node "${nodeId}" attempt "${attemptId}" exceeded timeoutMs=${limit}`);
        attemptTimeout.abort(err);
        reject(err);
      }, limit);
    }));
  }
  if (signal) {
    racers.push(new Promise((_, reject) => {
      const fail = () => reject(signal.reason || cancelledError(`Node "${nodeId}" attempt "${attemptId}" cancelled`));
      if (signal.aborted) { fail(); return; }
      onAbort = fail;
      signal.addEventListener('abort', onAbort, { once: true });
    }));
  }
  try {
    return await Promise.race(racers);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} }
  }
}

/** Run-private ref holding a Loop run's intermediate worktree integration commits until promotion. */
function runStagingRef(runId) {
  const stagingBranch = `synapse/loop-stage/${runId}`;
  return { stagingBranch, stagingRef: `refs/heads/${stagingBranch}` };
}

// ─── Exercised Anchor Subprocess Runner ────────────────────────────────

/**
 * Durable receipt state of a node's upstream effect attempts: what the engine hands a checker and an anchor
 * so both can bind to the EXACT committed report (`stdoutSha256`) instead of trusting a later re-read.
 */
function collectUpstreamReceipts(store, run, upstreamAttempts) {
  return upstreamAttempts.map((u) => {
    const att = (run?.nodeAttempts?.[u.nodeId] || []).find(a => a.attemptId === u.attemptId) || null;
    const receipt = att?.sideEffectKey ? store.getEffectReceipt(att.sideEffectKey) : null;
    const response = receipt?.status === 'committed' ? receipt.response : null;
    return {
      nodeId: u.nodeId,
      attemptId: u.attemptId,
      sideEffectKey: att?.sideEffectKey ?? null,
      status: receipt?.status ?? null,
      requestDigest: receipt?.requestDigest ?? null,
      stdoutSha256: typeof response?.stdout === 'string' ? sha256Hex(response.stdout) : null,
    };
  });
}


/**
 * The selected upstream attempts' committed artifacts, aligned with collectUpstreamReceipts: what the check
 * dispatcher loads and verifies against each receipt's `stdoutSha256` before delivering any report bytes.
 */
function collectUpstreamArtifacts(loopStore, run, upstreamAttempts) {
  return upstreamAttempts.map((u) => {
    const att = (run?.nodeAttempts?.[u.nodeId] || []).find(a => a.attemptId === u.attemptId) || null;
    const ref = att?.outputs?.[0] || null;
    return { nodeId: u.nodeId, attemptId: u.attemptId, path: ref?.path ?? null, ref };
  });
}

export async function runAnchor(spec, {
  nodeId,
  attemptId,
  runnerPath,
  subjectDir,
  subjectSha = null,
  args = [],
  timeoutMs = 15_000,
  signal = null,
  loopStore,
  killGraceMs = ANCHOR_KILL_GRACE_MS,
  maxOutputBytes = null,
  prepareContainedSpawn: prepareContainedSpawnOpt = prepareContainedSpawn,
} = {}) {
  const effectiveMaxOutputBytes = (() => {
    const explicit = Number(maxOutputBytes);
    if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
    const storeCap = Number(loopStore?.maxArtifactBytes);
    if (Number.isFinite(storeCap) && storeCap > 0) return Math.floor(storeCap);
    return DEFAULT_ANCHOR_MAX_OUTPUT_BYTES;
  })();
  const startedAt = new Date().toISOString();
  if (!runnerPath || !existsSync(runnerPath)) {
    throw new LoopError('ANCHOR_RUNNER_MISSING', `Anchor runner not found: ${runnerPath}`);
  }
  // The runner is read ONCE as verified bytes (regular file, no symlink, bounded) and the engine executes a
  // private read-only copy of exactly those bytes — the original path is never reopened for execution.
  let runnerBytes;
  try {
    runnerBytes = readVerifiedBytes(runnerPath, { digest: spec.implementationDigest, label: 'anchor runner' });
  } catch (err) {
    if (!(err instanceof VerifiedExecError)) throw err;
    if (err.code === 'EXEC_DIGEST_MISMATCH') {
      throw new LoopError('ANCHOR_DIGEST_MISMATCH', `Anchor "${spec.anchorId}" runner digest mismatch: ${err.message}`);
    }
    throw new LoopError('ANCHOR_RUNNER_INVALID', `Anchor "${spec.anchorId}" runner is not a verifiable regular file: ${err.message}`);
  }
  const runnerSourceDir = dirname(realpathSync(runnerPath));
  const runnerDir = mkdtempSync(join(tmpdir(), 'synapse-anchor-runner-'));
  const runnerCopy = join(runnerDir, 'runner.mjs');
  writeFileSync(runnerCopy, runnerBytes, { mode: 0o500 });
  chmodSync(runnerCopy, 0o500);

  const inputSha256 = sha256Hex(canonicalJson({
    anchorId: spec.anchorId,
    subjectSha,
    args: (args || []).map(String),
  }));

  const execRes = await new Promise((resolve) => {
    // PR2: on POSIX the runner leads its own session/process group so an abort or timeout tears down the
    // WHOLE subtree — runners that spawn build tools or test runners cannot leak them past the engine.
    // Routed through 3-tier containment (cgroup v2 -> subreaper shim -> proc reaper) while preserving
    // FIXED_CHILD_ENV and existing abort/timeout settlement semantics.
    const processGroup = process.platform !== 'win32';
    const graceMs = Math.max(0, Number(killGraceMs) || 0);
    const worktreePath = subjectDir && extractWorktreeAttemptId(subjectDir) ? subjectDir : null;
    const containment = prepareContainedSpawnOpt(
      process.execPath,
      [runnerCopy, ...(args || []).map(String)],
      {
        env: {
          ...FIXED_CHILD_ENV,
          SYNAPSE_ANCHOR_RUNNER_SOURCE_DIR: runnerSourceDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        attemptId: attemptId ? `anchor-${spec.anchorId}-${attemptId}` : `anchor-${spec.anchorId}`,
        worktreePath,
        graceMs,
      },
    );

    let child;
    try {
      child = spawn(containment.cmd, containment.args, {
        cwd: subjectDir,
        stdio: containment.stdio,
        env: containment.env,
        detached: processGroup,
      });
    } catch (err) {
      Promise.resolve(containment.teardown?.({ reason: 'spawn_throw', waitTimeoutMs: Math.max(graceMs + 500, 1000) }))
        .catch(() => {})
        .finally(() => resolve({
          exitCode: null,
          signal: 'SPAWN_ERROR',
          stdoutBuf: Buffer.alloc(0),
          stderrBuf: Buffer.from(`${err.message}\n`, 'utf8'),
          timedOut: false,
          aborted: false,
        }));
      return;
    }
    containment.attachChild?.(child);

    const makeBoundedCollector = (limit) => {
      const chunks = [];
      let bytes = 0;
      let truncated = false;
      return {
        push(chunk) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (bytes >= limit) {
            truncated = true;
            return;
          }
          const remaining = limit - bytes;
          if (buf.length > remaining) {
            // Copy kept bytes so a large incoming chunk's ArrayBuffer is not pinned in memory.
            chunks.push(Buffer.from(buf.subarray(0, remaining)));
            bytes += remaining;
            truncated = true;
          } else {
            chunks.push(buf);
            bytes += buf.length;
          }
        },
        toBuffer() { return Buffer.concat(chunks); },
        get truncated() { return truncated; },
      };
    };
    const outCollector = makeBoundedCollector(effectiveMaxOutputBytes);
    const errCollector = makeBoundedCollector(effectiveMaxOutputBytes);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let settling = false;
    let terminating = false;
    let timer = null;
    let graceTimer = null;
    let pipeFallbackTimer = null;

    child.stdout?.on('data', d => outCollector.push(d));
    child.stderr?.on('data', d => errCollector.push(d));

    const signalTree = (sig) => {
      if (!child.pid) return;
      if (processGroup && child.pid > 1 && child.pid !== process.pid && child.pid !== process.ppid) {
        try { process.kill(-child.pid, sig); return; } catch (err) { if (err?.code === 'ESRCH') return; }
      }
      try { child.kill(sig); } catch {}
    };
    const detach = () => {
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch {} }
    };
    let teardownPromise = null;
    const runTeardownBounded = (reason) => {
      if (teardownPromise) return teardownPromise;
      if (!containment || typeof containment.teardown !== 'function') {
        teardownPromise = Promise.resolve();
        return teardownPromise;
      }
      const waitTimeoutMs = Math.max(graceMs + 500, 1000);
      teardownPromise = new Promise((done) => {
        const t = setTimeout(done, waitTimeoutMs);
        t.unref?.();
        Promise.resolve(containment.teardown({ reason, waitTimeoutMs }))
          .catch(() => {})
          .finally(() => { clearTimeout(t); done(); });
      });
      return teardownPromise;
    };
    let sigkillSent = false;
    let pendingClose = null;
    const isGroupGone = () => {
      if (!processGroup || !child.pid || child.pid <= 1) return true;
      try { process.kill(-child.pid, 0); return false; } catch (err) { return err?.code === 'ESRCH'; }
    };
    const settle = (code, sig) => {
      if (settled || settling) return;
      // On abort/timeout, wait until process group is gone or SIGKILL has been sent so grandchildren cannot outlive settlement.
      if ((timedOut || aborted) && !sigkillSent && !isGroupGone()) {
        pendingClose = { code, sig };
        return;
      }
      settling = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      clearTimeout(pipeFallbackTimer);
      detach();
      const reason = timedOut ? 'timeout' : (aborted ? 'abort' : 'exit');
      void runTeardownBounded(reason).finally(() => {
        if (settled) return;
        settled = true;
        resolve({
          exitCode: code,
          signal: sig || (timedOut ? 'TIMEOUT' : (aborted ? 'ABORTED' : null)),
          stdoutBuf: outCollector.toBuffer(),
          stderrBuf: errCollector.toBuffer(),
          stdoutTruncated: outCollector.truncated,
          stderrTruncated: errCollector.truncated,
          timedOut,
          aborted,
        });
      });
    };
    // SIGTERM the whole group first so runners can flush proof output, then escalate to SIGKILL after the grace window (kept referenced).
    // Guarded with `terminating` so concurrent timeout + abort cannot overwrite graceTimer, leak timers, or send duplicate SIGTERMs.
    const terminateTree = () => {
      if (terminating || settled || settling) return;
      terminating = true;
      clearTimeout(timer);
      timer = null;
      const reason = timedOut ? 'timeout' : 'abort';
      void runTeardownBounded(reason);
      signalTree('SIGTERM');
      graceTimer = setTimeout(() => {
        if (settled || settling) return;
        signalTree('SIGKILL');
        sigkillSent = true;
        if (pendingClose) {
          settle(pendingClose.code, pendingClose.sig || 'SIGKILL');
          return;
        }
        // A descendant that escaped the group could still hold the stdio pipes open: never block the engine on it.
        pipeFallbackTimer = setTimeout(() => settle(null, 'SIGKILL'), 1_000);
      }, graceMs);
    };

    timer = setTimeout(() => {
      timedOut = true;
      terminateTree();
    }, Math.max(100, Number(timeoutMs) || 15_000));
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      terminateTree();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('close', (code, sig) => settle(code, sig));

    child.on('error', (err) => {
      if (settled || settling) return;
      settling = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      clearTimeout(pipeFallbackTimer);
      detach();
      void runTeardownBounded('spawn_error').finally(() => {
        if (settled) return;
        settled = true;
        errCollector.push(Buffer.from(err.message + '\n', 'utf8'));
        resolve({
          exitCode: null,
          signal: 'SPAWN_ERROR',
          stdoutBuf: outCollector.toBuffer(),
          stderrBuf: errCollector.toBuffer(),
          stdoutTruncated: outCollector.truncated,
          stderrTruncated: errCollector.truncated,
          timedOut: false,
          aborted: false,
        });
      });
    });
  });

  rmSync(runnerDir, { recursive: true, force: true });

  const endedAt = new Date().toISOString();
  const stdoutRef = loopStore.writeArtifactBytes(`anchors/${spec.anchorId}/${attemptId}.stdout`, execRes.stdoutBuf, { maxBytes: effectiveMaxOutputBytes });
  const stderrRef = loopStore.writeArtifactBytes(`anchors/${spec.anchorId}/${attemptId}.stderr`, execRes.stderrBuf, { maxBytes: effectiveMaxOutputBytes });

  let proof = null;
  let outcome = 'indeterminate';

  if (execRes.timedOut || execRes.aborted || execRes.signal !== null || execRes.stdoutTruncated) {
    outcome = 'indeterminate';
  } else if (execRes.exitCode !== 0) {
    try { proof = JSON.parse(execRes.stdoutBuf.toString('utf8')); } catch { proof = null; }
    outcome = 'failed';
  } else {
    let parsed = null;
    try { parsed = JSON.parse(execRes.stdoutBuf.toString('utf8')); } catch { parsed = null; }
    if (parsed && typeof parsed === 'object') {
      const validateProof = ajv.compile(spec.proofSchema || { type: 'object' });
      if (validateProof(parsed)) {
        proof = parsed;
        const assertionMap = new Map(
          (Array.isArray(parsed.assertions) ? parsed.assertions : []).map(a => [a?.id, a])
        );
        const missing = [];
        const failedIds = [];
        for (const reqId of spec.requiredAssertions) {
          const item = assertionMap.get(reqId);
          if (!item) missing.push(reqId);
          else if (item.passed !== true) failedIds.push(reqId);
        }
        if (missing.length > 0) outcome = 'indeterminate';
        else if (failedIds.length > 0) outcome = 'failed';
        else outcome = 'passed';
      } else {
        outcome = 'indeterminate';
      }
    } else {
      outcome = 'indeterminate';
    }
  }

  return {
    anchorId: spec.anchorId,
    nodeId,
    attemptId,
    subjectSha,
    inputSha256,
    runnerDigest: spec.implementationDigest,
    startedAt,
    endedAt,
    exitCode: execRes.exitCode,
    signal: execRes.signal,
    proof,
    stdout: stdoutRef,
    stderr: stderrRef,
    outcome,
    ...(execRes.stdoutTruncated ? { stdoutTruncated: true } : {}),
    ...(execRes.stderrTruncated ? { stderrTruncated: true } : {}),
  };
}

// ─── Runtime Workspace & Full-Commit Worktree Audit ────────────────────

function scanRelativeFiles(rootDir) {
  const found = [];
  if (!existsSync(rootDir)) return found;
  const canonicalRoot = realpathSync(rootDir);
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const full = join(dir, ent.name);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new LoopError('SYMLINK_ESCAPE', `Symlink prohibited in Loop node workspace: "${relative(canonicalRoot, full)}"`);
      }
      if (lst.isDirectory()) walk(full);
      else if (lst.isFile()) {
        const real = realpathSync(full);
        if (!real.startsWith(canonicalRoot + sep)) {
          throw new LoopError('PATH_ESCAPE', `Workspace file escapes root: "${full}"`);
        }
        found.push(relative(canonicalRoot, real).replace(/\\/g, '/'));
      }
    }
  };
  walk(canonicalRoot);
  return found.sort();
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitIsAncestor(cwd, ancestorSha, descendantRef) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestorSha, descendantRef], {
      cwd,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

function auditWorktreeCommitAgainstDeclared(workingDir, workerBaseSha, declaredSet, nodeId, gitWriteSubtree = null) {
  // P1 #10: Parse raw -z output handling R/C records (which carry TWO NUL-separated paths: old + new)
  const deletedOrRenamedSources = new Set();
  const diffRawBuf = execFileSync('git', ['diff', '--raw', '-z', `${workerBaseSha}..HEAD`], {
    cwd: workingDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tokens = diffRawBuf.toString('utf8').split('\0');
  let i = 0;
  while (i < tokens.length) {
    const meta = tokens[i++];
    if (!meta) continue;
    const fields = meta.replace(/^:/, '').split(/\s+/);
    const oldMode = fields[0] || '';
    const newMode = fields[1] || '';
    const status = fields[4] || '';
    const isRenameOrCopy = status.startsWith('R') || status.startsWith('C');
    const pathA = tokens[i++] || '';
    const pathB = isRenameOrCopy ? (tokens[i++] || '') : null;
    if ((status.startsWith('D') || status.startsWith('R')) && pathA) {
      deletedOrRenamedSources.add(normalizeSafeRelativePath(pathA));
    }
    const touchedPaths = pathB !== null ? [pathA, pathB] : [pathA];
    for (const relPath of touchedPaths) {
      if (!relPath) continue;
      if (oldMode === '120000' || newMode === '120000') {
        throw new LoopError('SYMLINK_ESCAPE', `Worker "${nodeId}" committed symlink "${relPath}"`);
      }
      const normRel = normalizeSafeRelativePath(relPath);
      if (!declaredSet.has(normRel)) {
        throw new LoopError('UNDECLARED_WRITE', `Worker "${nodeId}" committed undeclared path "${normRel}"`);
      }
      if (gitWriteSubtree && normRel !== gitWriteSubtree && !normRel.startsWith(`${gitWriteSubtree}/`)) {
        throw new LoopError('SUBTREE_VIOLATION', `Worker "${nodeId}" committed path "${normRel}" outside subdir subtree "${gitWriteSubtree}/"`);
      }
    }
  }
  // Merge-aware NUL-delimited history pass (no .trim() mangling filenames with leading/trailing spaces)
  const logRawBuf = execFileSync('git', ['log', '-m', '--format=', '--name-only', '-z', `${workerBaseSha}..HEAD`], {
    cwd: workingDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const rawPath of logRawBuf.toString('utf8').split('\0')) {
    if (!rawPath) continue;
    const normRel = normalizeSafeRelativePath(rawPath);
    if (!declaredSet.has(normRel)) {
      throw new LoopError('UNDECLARED_WRITE', `Worker "${nodeId}" touched undeclared path in history: "${normRel}"`);
    }
    if (gitWriteSubtree && normRel !== gitWriteSubtree && !normRel.startsWith(`${gitWriteSubtree}/`)) {
      throw new LoopError('SUBTREE_VIOLATION', `Worker "${nodeId}" touched path "${normRel}" in history outside subdir subtree "${gitWriteSubtree}/"`);
    }
  }
  return { deletedOrRenamedSources };
}

// ─── Loop Engine Factory ───────────────────────────────────────────────

export function createLoopEngine({
  loopStore,
  agentsMap = {},
  prStore = null,
  stateManager = null,
  councilService = null,
  poolArbiter = null,
  harnessRegistry = null,
  resolveVerifiedRuntime = null,
  spawnNativeProcess = null,
  dispatchVerbatim = null,
  providerRouteAllowed = defaultProviderRouteAllowed,
  executeEffect = null,
  effectRegistry = {},
  anchorRunners = {},
  reducers = {},
  resolveRunContext = null,
  // Awaited once when an execution parks a run in awaiting_approval. Errors are contained by the engine.
  onRunAwaitingApproval = null,
  // Optional callback awaited when an independent-triage check node approves, before selecting the attempt.
  onTriageComplete = null,
  engineBuild = 'synapse-phase2a',
} = {}) {
  if (!loopStore) throw new Error('createLoopEngine requires loopStore');

  // PR2: runId → user-cancel hub. Sibling batch-failure hubs are run-private (never consulted by cancelRun).
  const activeCancelHubs = new Map();
  const activeRunPromises = new Map();

  function publish(manifest, { baseVersion = 0 } = {}) {
    return loopStore.publishLoopVersion({
      manifest,
      baseVersion,
      validateManifestFn: (m) => validateLoopDAG(m, { anchors: anchorRunners, effects: effectRegistry, reducers }),
    });
  }

  function resolveAdmissionPins(manifest, rosterSnapshot = null) {
    const modelQuantRecord = {};
    for (const node of manifest.nodes) {
      if (node.kind !== 'agent') continue;
      const sel = node.selector || {};
      let chosenId = null;
      if (sel.agentId) {
        const explicitDef = agentsMap[sel.agentId];
        if (!explicitDef) {
          throw new LoopError('AGENT_NOT_FOUND', `Pinned agent "${sel.agentId}" for node "${node.nodeId}" not found`);
        }
        if (String(explicitDef.role || '').toLowerCase() === 'governor') {
          throw new LoopError('GOVERNOR_EXCLUDED', `Governor agent "${sel.agentId}" cannot be assigned to Loop node "${node.nodeId}"`);
        }
        if (rosterSnapshot && !rosterAllowsAgentAnyRole(rosterSnapshot, sel.agentId, explicitDef)) {
          throw new LoopError('ROSTER_VIOLATION', `Agent "${sel.agentId}" not allowed by project roster`);
        }
        chosenId = sel.agentId;
      } else {
        const eligible = Object.entries(agentsMap)
          .filter(([id, def]) => {
            if (!def || String(def.role || '').toLowerCase() === 'governor') return false;
            if (rosterSnapshot && !rosterAllowsAgentAnyRole(rosterSnapshot, id, def)) return false;
            if (sel.role && def.role !== sel.role) return false;
            if (sel.modelClass && (modelClass(def.model) || '').toLowerCase() !== sel.modelClass.toLowerCase()) return false;
            return true;
          })
          .sort(([a], [b]) => a.localeCompare(b));
        if (eligible.length === 0) {
          throw new LoopError('NO_ELIGIBLE_AGENT', `No eligible agent for node "${node.nodeId}"`);
        }
        chosenId = eligible[0][0];
      }
      modelQuantRecord[node.nodeId] = buildModelQuantEntry(chosenId, agentsMap[chosenId]);
    }
    return modelQuantRecord;
  }

  function startRun({
    loopId,
    loopVersion = null,
    params = null,
    ancestorDefaults = undefined,
    projectDefaults = undefined,
    rosterSnapshot = undefined,
    trigger = { kind: 'manual', principalId: 'operator', requestId: `req_${randomUUID().slice(0, 8)}` },
    source = null,
    scope = undefined,
    allowQueuedOverlap = false,
  } = {}) {
    const published = loopStore.getLoopVersion(loopId, loopVersion);
    if (!published) {
      throw new LoopError('LOOP_NOT_FOUND', `Loop "${loopId}" version ${loopVersion ?? 'latest'} not found`, { statusCode: 404 });
    }
    const manifest = published.manifest;

    const requestId = trigger?.kind === 'manual' ? (trigger.requestId || null) : null;
    const occurrenceKey = trigger?.kind === 'schedule' ? (trigger.occurrenceKey || null) : null;

    if (requestId) {
      const existing = loopStore.listRuns(loopId).find(r => r.provenance?.trigger?.requestId === requestId);
      if (existing) return { deduplicated: true, run: existing };
    }

    if (!allowQueuedOverlap && trigger?.kind === 'manual') {
      const active = loopStore.listActiveRuns(loopId);
      if (active.length > 0) {
        throw new LoopError('LOOP_ALREADY_ACTIVE', `Loop "${loopId}" already has an active run (${active[0].runId})`, { statusCode: 409 });
      }
    }

    // P1 #5 & #6: Single shared admission-time sub-project resolution & confinement
    // applied identically to BOTH manual AND scheduled triggers!
    const effectiveScope = scope !== undefined ? scope : (manifest.scope ?? null);
    const effectiveProjectId = effectiveScope?.projectId || null;
    let resolvedAncestorDefaults = ancestorDefaults !== undefined ? ancestorDefaults : [];
    let resolvedProjectDefaults = projectDefaults !== undefined ? projectDefaults : null;
    let resolvedRosterSnapshot = rosterSnapshot !== undefined ? rosterSnapshot : null;
    let resolvedGitWriteSubtree = effectiveScope?.gitWriteSubtree || null;

    if (stateManager && effectiveProjectId) {
      const boundProj = stateManager.getProject(effectiveProjectId);
      if (!boundProj) {
        throw new LoopError('PROJECT_NOT_FOUND', `Project "${effectiveProjectId}" not found for Loop admission`, { statusCode: 404 });
      }
      if (stateManager.isProjectAdmittedForAutonomousWork?.(effectiveProjectId) === false) {
        throw new LoopError('PROJECT_NOT_ADMITTED', 'The project is outside its execution window or on hold', { statusCode: 409 });
      }
      const dynamicSubtree = (boundProj.workspaceMode === 'subdir' && typeof stateManager.resolveEffectiveGitWriteSubtree === 'function')
        ? stateManager.resolveEffectiveGitWriteSubtree(effectiveProjectId)
        : (boundProj.gitWriteSubtree || null);
      assertSubdirGitConfinement(manifest, {
        id: effectiveProjectId,
        ...boundProj,
        gitWriteSubtree: dynamicSubtree,
      });
      if (ancestorDefaults === undefined || projectDefaults === undefined) {
        const pChain = stateManager.getProjectParamChain(effectiveProjectId);
        if (ancestorDefaults === undefined) resolvedAncestorDefaults = pChain.ancestorDefaults;
        if (projectDefaults === undefined) resolvedProjectDefaults = pChain.projectDefaults;
      }
      if (rosterSnapshot === undefined) {
        resolvedRosterSnapshot = stateManager.getEffectiveProjectRoster(effectiveProjectId).roster;
      }
      if (boundProj.workspaceMode === 'subdir' && dynamicSubtree) {
        resolvedGitWriteSubtree = normalizeSafeRelativePath(dynamicSubtree);
      }
    }

    const resolvedParams = resolveLoopParams(manifest, {
      ancestorDefaults: resolvedAncestorDefaults,
      projectDefaults: resolvedProjectDefaults,
      overrides: params,
    });

    const modelQuantRecord = resolveAdmissionPins(manifest, resolvedRosterSnapshot);
    const now = new Date().toISOString();
    const runId = `lrun_${Date.now()}_${randomUUID().slice(0, 8)}`;

    const persistedScope = effectiveScope
      ? {
          ...effectiveScope,
          ...(resolvedGitWriteSubtree ? { gitWriteSubtree: resolvedGitWriteSubtree } : {}),
        }
      : null;

    const run = {
      runId,
      pin: {
        loopId: published.loopId,
        loopVersion: published.loopVersion,
        manifestHash: published.manifestHash,
        params: resolvedParams,
        modelQuantRecord,
      },
      provenance: {
        engineBuild,
        scope: persistedScope,
        rosterSnapshot: resolvedRosterSnapshot ?? null,
        trigger,
        source: source ? {
          repoId: source.repoId || 'default',
          baseSha: source.baseSha,
          sourceRef: source.sourceRef,
          prId: source.prId || null,
          postIntegrationHeadSha: null,
        } : null,
        createdAt: now,
        startedAt: null,
        endedAt: null,
      },
      phase: 'queued',
      nodeAttempts: {},
      selectedAttempts: {},
      anchors: [],
      verdict: null,
      reasonCode: null,
      _checkerNodeId: manifest.evidence?.mode === 'pr' ? manifest.evidence.checkerNodeId : null,
      _checkerReview: null,
      _claimGenerations: {},
    };

    // P1 #4: Mark adopted existing PR durably loopManaged=true BEFORE admitting the run,
    // failing closed if marking fails so no admitted run can ever adopt an unmarked PR.
    if (prStore && source?.prId) {
      const prProjId = (scope !== undefined ? scope?.projectId : manifest.scope?.projectId) || 'default';
      prStore.markLoopManaged(prProjId, source.prId, { loopId: published.loopId });
    }
    const admitted = loopStore.admitRun(run, { requestId, occurrenceKey, allowQueuedOverlap });
    if (admitted?.code === 'LOOP_ALREADY_ACTIVE') {
      throw new LoopError(
        'LOOP_ALREADY_ACTIVE',
        admitted.error || `Loop "${loopId}" already has an active run (${admitted.activeRunId || 'active'})`,
        { statusCode: admitted.statusCode || 409 },
      );
    }
    return admitted;
  }

  function selectAttemptFenced(runId, nodeId, attemptId, claimGen) {
    return loopStore.updateRunAtomic(runId, (r) => {
      // PR2 durable fence: anything other than a live 'running' phase (cancelling — including a cancel
      // recorded by another process — or terminal) fences the late completion.
      if (r.phase !== 'running') {
        const att = (r.nodeAttempts[nodeId] || []).find(a => a.attemptId === attemptId);
        if (att) att.terminalStatus = 'fenced';
        return r;
      }
      const curGen = r._claimGenerations?.[nodeId] || 0;
      if (claimGen < curGen) {
        const att = (r.nodeAttempts[nodeId] || []).find(a => a.attemptId === attemptId);
        if (att) att.terminalStatus = 'fenced';
        return r;
      }
      r.selectedAttempts[nodeId] = attemptId;
      return r;
    });
  }

  /**
   * Retire the run-private staging ref once it is obsolete (promoted, or the run terminalized without
   * promoting): restore the destination checkout if integration left HEAD on the staging branch and
   * delete the branch. Best-effort — a missing branch is not an error.
   */
  function releaseRunStagingRef(runId, projectDir) {
    if (!projectDir) return;
    const source = loopStore.getRun(runId)?.provenance?.source;
    if (!source?.stagedRef) return;
    const { stagingBranch } = runStagingRef(runId);
    try {
      const curBranch = runGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (curBranch === stagingBranch && source.sourceRef) {
        runGit(projectDir, ['checkout', source.sourceRef.replace(/^refs\/heads\//, '')]);
      }
      runGit(projectDir, ['branch', '-D', stagingBranch]);
    } catch {}
  }

  // Checkout of the live destination ref mutates the shared campaign checkout.
  // Callers already inside withRepoIntegrationLock must use releaseRunStagingRef directly.
  async function releaseRunStagingRefLocked(runId, projectDir) {
    if (!projectDir) {
      releaseRunStagingRef(runId, projectDir);
      return;
    }
    const { withRepoIntegrationLock } = await import('./orchestrator/git-worktrees.js');
    await withRepoIntegrationLock(projectDir, async () => {
      releaseRunStagingRef(runId, projectDir);
    });
  }

  /**
   * PR2 promotion fence — STAGE ONLY. Every worktree integration commit lands on the run-private ref
   * (refs/heads/synapse/loop-stage/<runId>); the live destination branch is never touched here. Anchors
   * and checkers bind to the persisted staging tip, and only promoteStagedRun() may publish it.
   */
  async function integrateGitGroup(runId, gitNodesOrdered, { projectDir, checkFence, crashAfterFirstMerge = false }) {
    const run = loopStore.getRun(runId);
    const source = run.provenance?.source;
    if (!source?.baseSha || !source?.sourceRef) {
      throw new LoopError('MISSING_SOURCE_CONFIG', 'Git integration requires provenance.source.{baseSha, sourceRef}');
    }
    // The staging base is frozen on the first batch: it is the destination SHA the run-private ref was
    // built on AND the CAS expectation the final promotion must still meet.
    const expectedBaseSha = source.stagedBaseSha || source.postIntegrationHeadSha || source.baseSha;
    const { stagingBranch, stagingRef } = runStagingRef(runId);
    const fullSourceRef = source.sourceRef.startsWith('refs/') ? source.sourceRef : `refs/heads/${source.sourceRef}`;

    const { discardSubtaskWorktree, integrateSubtaskWorktree, withRepoIntegrationLock } =
      await import('./orchestrator/git-worktrees.js');
    return withRepoIntegrationLock(projectDir, async () => {
      // P1 #9 & New P1: Only treat fullSourceRef as already-promoted if liveSourceSha EQUALS
      // the EXACT journaled stagingTipSha recorded before CAS (NEVER loose ancestry that could adopt an unrelated commit!).
      const liveSourceSha = runGit(projectDir, ['rev-parse', fullSourceRef]);
      const batchIntents = gitNodesOrdered.map(g => loopStore.getIntegrationIntent(runId, g.nodeId, g.attemptId));
      const journaledTipSha = batchIntents.length > 0 && batchIntents.every(i => i && (i.status === 'staging_complete' || i.status === 'promoted') && i.postIntegrationHeadSha)
        ? batchIntents[batchIntents.length - 1].postIntegrationHeadSha
        : null;
      if (journaledTipSha && liveSourceSha === journaledTipSha) {
        for (const g of gitNodesOrdered) {
          if (g.worktreePath && existsSync(g.worktreePath)) {
            try { discardSubtaskWorktree({ projectDir, worktreePath: g.worktreePath, subtaskBranch: g.subtaskBranch }); } catch {}
          }
        }
        loopStore.commitPromotedBatchAtomic({
          runId,
          stagingRef,
          postIntegrationHeadSha: journaledTipSha,
          entries: gitNodesOrdered.map((g, idx) => ({
            nodeId: g.nodeId,
            attemptId: g.attemptId,
            preparedCommitSha: batchIntents[idx]?.preparedCommitSha || g.commitSha || null,
          })),
        });
        // The destination ref already carries the journaled tip (the promotion CAS landed before a crash).
        releaseRunStagingRef(runId, projectDir);
        return journaledTipSha;
      }

      let stagingExists = false;
      try {
        runGit(projectDir, ['rev-parse', '--verify', stagingRef]);
        stagingExists = true;
      } catch {}
      if (!stagingExists) {
        runGit(projectDir, ['branch', stagingBranch, expectedBaseSha]);
      } else if (!gitIsAncestor(projectDir, expectedBaseSha, stagingRef)) {
        runGit(projectDir, ['branch', '-f', stagingBranch, expectedBaseSha]);
      }

      let latestPostHead = runGit(projectDir, ['rev-parse', stagingRef]);

      for (let idx = 0; idx < gitNodesOrdered.length; idx++) {
        const { nodeId, attemptId, worktreePath, subtaskBranch, commitSha } = gitNodesOrdered[idx];
        const existingIntent = loopStore.getIntegrationIntent(runId, nodeId, attemptId);

        const candidateSha = existingIntent?.preparedCommitSha || commitSha || null;
        if (candidateSha && gitIsAncestor(projectDir, candidateSha, stagingRef)) {
          latestPostHead = runGit(projectDir, ['rev-parse', stagingRef]);
          loopStore.recordIntegrationIntent({
            runId, nodeId, attemptId, stagingRef,
            preparedCommitSha: candidateSha,
            postIntegrationHeadSha: latestPostHead,
            status: 'integrated',
          });
          if (worktreePath && existsSync(worktreePath)) {
            try { discardSubtaskWorktree({ projectDir, worktreePath, subtaskBranch }); } catch {}
          }
          continue;
        }

        const res = await integrateSubtaskWorktree({
          projectDir,
          worktreePath,
          subtaskBranch,
          campaignBranch: stagingBranch,
          attemptId,
          commitMessage: `loop(${runId}): integrate ${nodeId} (${attemptId})`,
          checkFence,
          skipLock: true,
          onPreparedCommit: (prepSha) => {
            loopStore.recordIntegrationIntent({
              runId, nodeId, attemptId, stagingRef,
              preparedCommitSha: prepSha,
              status: 'prepared',
            });
          },
        });

        if (!res.ok) {
          if (res.fenced) throw new LoopError('ATTEMPT_FENCED', `Integration fenced for ${nodeId}`);
          if (res.conflict) throw new LoopError('INTEGRATION_CONFLICT', res.error || `Merge conflict integrating ${nodeId}`);
          throw new LoopError('INTEGRATION_FAILED', res.error || `Integration failed for ${nodeId}`);
        }

        latestPostHead = res.postIntegrationHeadSha;
        if (crashAfterFirstMerge && idx === 0) {
          throw new LoopError('SIMULATED_CRASH_POST_MERGE', 'Simulated crash after merge before receipt persistence');
        }

        loopStore.recordIntegrationIntent({
          runId, nodeId, attemptId, stagingRef,
          preparedCommitSha: res.preparedCommitSha || candidateSha,
          postIntegrationHeadSha: latestPostHead,
          status: 'integrated',
        });
      }

      // Journal exact stagingTipSha BEFORE promotion so post-CAS crash recovery verifies exact SHA equality!
      for (const g of gitNodesOrdered) {
        const intent = loopStore.getIntegrationIntent(runId, g.nodeId, g.attemptId);
        const prepSha = intent?.preparedCommitSha || g.commitSha || null;
        loopStore.recordIntegrationIntent({
          runId, nodeId: g.nodeId, attemptId: g.attemptId, stagingRef,
          preparedCommitSha: prepSha,
          postIntegrationHeadSha: latestPostHead,
          status: 'staging_complete',
        });
      }

      // Persist the run-private staging tip: Anchors/checkers bind to THIS SHA and only promoteStagedRun()
      // may move the live destination ref to it (after verification AND the final cancellation fence).
      loopStore.updateRunAtomic(runId, (r) => {
        r.provenance.source.stagedRef = stagingRef;
        r.provenance.source.stagedHeadSha = latestPostHead;
        r.provenance.source.stagedBaseSha = expectedBaseSha;
        return r;
      });

      return latestPostHead;
    });
  }

  /**
   * PR2 promotion fence — PUBLISH. Move the live destination ref to the run-private staging tip ONLY
   * after the caller's verification passed, under the repo lock, with the final cancellation fence
   * re-checked right before the compare-and-swap. A cancelled run therefore never advances the
   * destination branch, and a drifted destination fails closed with STALE_SOURCE_SHA.
   */
  async function promoteStagedRun(runId, { projectDir, checkFence = () => true } = {}) {
    const run = loopStore.getRun(runId);
    const source = run?.provenance?.source;
    const stagedHeadSha = source?.stagedHeadSha || null;
    if (!stagedHeadSha) return null;
    if (!source?.sourceRef || !source?.baseSha) {
      throw new LoopError('MISSING_SOURCE_CONFIG', 'Git promotion requires provenance.source.{baseSha, sourceRef}');
    }
    const expectedBaseSha = source.stagedBaseSha || source.postIntegrationHeadSha || source.baseSha;
    const { stagingRef } = runStagingRef(runId);
    const fullSourceRef = source.sourceRef.startsWith('refs/') ? source.sourceRef : `refs/heads/${source.sourceRef}`;

    const { withRepoIntegrationLock } = await import('./orchestrator/git-worktrees.js');
    return withRepoIntegrationLock(projectDir, async () => {
      // Atomically claim promotion inside SQLite BEFORE Git CAS so a concurrent cancelRun competes on this fence.
      loopStore.updateRunAtomic(runId, (r) => {
        if (r.phase !== 'running' || !checkFence()) {
          throw cancelledError(`Run "${runId}" was cancelled before promotion of ${fullSourceRef}`);
        }
        r._promotionClaimed = true;
        return r;
      });
      try {
      const liveSourceSha = runGit(projectDir, ['rev-parse', fullSourceRef]);
      if (liveSourceSha !== stagedHeadSha) {
        try {
          runGit(projectDir, ['update-ref', fullSourceRef, stagedHeadSha, expectedBaseSha]);
        } catch (casErr) {
          throw new LoopError('STALE_SOURCE_SHA', `CAS advance of ${fullSourceRef} failed (expected ${expectedBaseSha}, live ${liveSourceSha}): ${casErr.message}`);
        }
      }

      // Atomically mark intents promoted AND persist run.provenance.source.postIntegrationHeadSha in ONE transaction!
      loopStore.commitPromotedBatchAtomic({
        runId,
        stagingRef,
        postIntegrationHeadSha: stagedHeadSha,
        entries: loopStore.listIntegrationIntents(runId)
          .filter(i => i.status === 'staging_complete')
          .map(i => ({ nodeId: i.nodeId, attemptId: i.attemptId, preparedCommitSha: i.preparedCommitSha || null })),
      });

      releaseRunStagingRef(runId, projectDir);
      return stagedHeadSha;
      } finally {
        try {
          loopStore.updateRunAtomic(runId, (r) => {
            if (r._promotionClaimed) delete r._promotionClaimed;
            return r;
          });
        } catch {}
      }
    });
  }

  /** Durable execution owner of a run regardless of phase (null when unowned). */
  function resolveExecutionOwner(runId) {
    if (typeof loopStore.listRunningRunOwners === 'function') {
      const row = loopStore.listRunningRunOwners().find(r => r.runId === runId);
      if (row?.executionOwner) return row.executionOwner;
    }
    // The owner of a run another process already marked 'cancelling' is not surfaced by listRunningRunOwners.
    try {
      return loopStore.db?.prepare?.('SELECT execution_owner AS owner FROM loop_runs WHERE run_id = ?')?.get?.(runId)?.owner ?? null;
    } catch {
      return null;
    }
  }

  function resolveRunChecker(run, node, { nodeMap, predecessors }, priorSessionIds) {
    const workers = [];
    for (const id of predecessors.get(node.nodeId)) {
      if (nodeMap.get(id).kind !== 'agent') continue;
      const selectedId = run.selectedAttempts?.[id];
      const selected = run.nodeAttempts?.[id]?.find(attempt => attempt.attemptId === selectedId);
      const assignment = selected?.assignment || run.pin.modelQuantRecord[id];
      if (assignment) workers.push(assignment);
    }
    return resolveChecker(node, run.provenance?.rosterSnapshot, workers, { agentsMap, priorSessionIds });
  }

  function isRunAdmitted(run) {
    const projectId = run.provenance?.scope?.projectId ?? null;
    if (projectId && stateManager?.isProjectAdmittedForAutonomousWork?.(projectId) === false) return false;
    const manifest = loopStore.getLoopVersion(run.pin?.loopId, run.pin?.loopVersion)?.manifest;
    const checkers = manifest?.nodes.filter(node => node.kind === 'check' || node.kind === 'verify') ?? [];
    const checkerIds = new Set(checkers.map(node => node.nodeId));
    const allowed = assignment => providerRouteAllowed(stateManager, projectId,
      agentsMap[assignment.agentId] || assignment, 'autonomous');

    for (const [id, assignment] of Object.entries(run.pin?.modelQuantRecord ?? {})) {
      if (!run.selectedAttempts?.[id] && !checkerIds.has(id) && !allowed(assignment)) return false;
    }
    if (checkers.length === 0) return true;

    const graph = validateGraphDAG(manifest.nodes, { idField: 'nodeId' });
    if (!graph.valid) return true; // Execution reports invalid manifests.
    const nodeMap = new Map(manifest.nodes.map(node => [node.nodeId, node]));
    for (const node of checkers) {
      if (run.selectedAttempts?.[node.nodeId]) continue;
      try {
        const checker = resolveRunChecker(run, node, { nodeMap, predecessors: graph.predecessors });
        if (!allowed(checker)) return false;
      } catch (err) {
        // Execution reports missing independent checkers as a configuration error.
        if (err.code !== 'INDEPENDENCE_UNAVAILABLE') throw err;
      }
    }
    return true;
  }

  async function executeRun(runId, opts = {}) {
    if (activeRunPromises.has(runId)) {
      throw new LoopError('RUN_ALREADY_EXECUTING', `Run "${runId}" is already executing`, { statusCode: 409 });
    }

    const queuedRun = loopStore.getRun(runId);
    if (queuedRun?.phase === 'queued' && !isRunAdmitted(queuedRun)) {
      throw new LoopError('PROJECT_NOT_ADMITTED', 'The queued run remains on hold', { statusCode: 409 });
    }

    const executionOwnerToken = `${process.pid}:${randomUUID().slice(0, 12)}`;
    const claimRes = loopStore.claimRunExecution(runId, executionOwnerToken);
    if (!claimRes.found) throw new LoopError('RUN_NOT_FOUND', `Run "${runId}" not found`, { statusCode: 404 });
    if (claimRes.terminal) return claimRes.run;
    if (!claimRes.claimed) {
      throw new LoopError('RUN_ALREADY_EXECUTING', `Run "${runId}" is already claimed by owner "${claimRes.owner}"`, { statusCode: 409 });
    }
    const initialRun = claimRes.run;

    let cancelHub = null;
    let cancelWatch = null;
    let runPromise = null;
    let runSettled = false;
    let ownershipReleased = false;
    const cleanupExecutionResources = () => {
      runSettled = true;
      if (cancelWatch !== null) {
        clearInterval(cancelWatch);
        cancelWatch = null;
      }
      if (cancelHub !== null && activeCancelHubs.get(runId) === cancelHub) {
        activeCancelHubs.delete(runId);
      }
      if (runPromise !== null && activeRunPromises.get(runId) === runPromise) {
        activeRunPromises.delete(runId);
      }
      if (!ownershipReleased) {
        ownershipReleased = true;
        try { loopStore.releaseRunExecution(runId, executionOwnerToken); } catch {}
      }
    };

    try {
      let projectDir, runsBaseDir, anchorArgsBuilder, simulateCrashAfterMerge, manifest, compiled, startState;
      let createSubtaskWorktree, discardSubtaskWorktree;
      try {
        const resolvedCtx = typeof resolveRunContext === 'function' ? (resolveRunContext(initialRun) || {}) : {};
        projectDir = opts.projectDir ?? resolvedCtx.projectDir ?? null;
        runsBaseDir = opts.runsBaseDir ?? resolvedCtx.runsBaseDir ?? null;
        anchorArgsBuilder = opts.anchorArgsBuilder ?? resolvedCtx.anchorArgsBuilder ?? null;
        simulateCrashAfterMerge = Boolean(opts.simulateCrashAfterMerge);

        const published = loopStore.getLoopVersion(initialRun.pin.loopId, initialRun.pin.loopVersion);
        if (!published || published.manifestHash !== initialRun.pin.manifestHash) {
          throw new LoopError('MANIFEST_PIN_MISMATCH', 'Pinned LoopManifest no longer matches stored hash');
        }
        manifest = published.manifest;
        compiled = validateLoopDAG(manifest, { anchors: anchorRunners, effects: effectRegistry, reducers });
        if (manifest.nodes.some(node => node.workspace === 'worktree')) {
          ({ createSubtaskWorktree, discardSubtaskWorktree } = await import('./orchestrator/git-worktrees.js'));
        }
        startState = loopStore.updateRunAtomic(runId, (r) => {
          // PR2 durable fence: only a live 'running' run may start executing (claimRunExecution already moved queued → running).
          if (r.phase !== 'running') return r;
          r.provenance.startedAt = r.provenance.startedAt || new Date().toISOString();
          if (r.reasonCode === 'LOOP_ROUTE_DEFERRED') r.reasonCode = null;
          return r;
        });
      } catch (setupErr) {
        try {
          loopStore.updateRunAtomic(runId, (r) => {
            if (r.phase !== 'running') return r;
            r.phase = 'terminal';
            r.verdict = 'failed';
            r.reasonCode = setupErr?.code || 'SETUP_FAILED';
            r.provenance.endedAt = new Date().toISOString();
            return r;
          });
        } catch {}
        throw setupErr;
      }
      if (startState.phase !== 'running') {
        cleanupExecutionResources();
        return startState.phase === 'terminal' ? startState : await cancelRun(runId);
      }

      // PR2: user/remote cancellation and sibling batch failure are DISTINCT abort sources so a cancel can
      // never be misread as (or masked by) a node failure, and vice versa.
      cancelHub = createAbortHub();
      const batchFailHub = createAbortHub();
      activeCancelHubs.set(runId, cancelHub);
      // PR2 durable cancel fence: a cancel recorded by ANOTHER process (phase !== 'running') is observed within
      // CANCEL_POLL_MS even while an adapter is mid-flight — the local signal alone could never carry it.
      cancelWatch = setInterval(() => {
        if (runSettled) return;
        try {
          const live = loopStore.getRun(runId);
          if (live && live.phase !== 'running' && !cancelHub.aborted) {
            cancelHub.abort(cancelledError(`Run "${runId}" observed phase "${live.phase}" (cross-process cancellation)`));
          }
        } catch {}
      }, CANCEL_POLL_MS);
      cancelWatch.unref?.();

      runPromise = (async () => {
        let preLoopSucceeded = false;
        try {
          const baseRunsDir = runsBaseDir || join(loopStore.synapseDir, 'runs');
      const scopeDirName = manifest.scope?.projectId || 'global';
      const completedNodes = new Set();
      const pendingGitWorktrees = new Map();
      const priorSessionIds = new Set();

      const currentSnapshot = loopStore.getRun(runId);
      const allIntents = loopStore.listIntegrationIntents(runId);
      const intentsByAttempt = new Map(allIntents.map(i => [`${i.nodeId}:${i.attemptId}`, i]));

      // P1 #9: Reconcile postIntegrationHeadSha from latest promoted intent whenever stored value is missing or stale
      const latestPromoted = [...allIntents].reverse().find(i => i.status === 'promoted' && i.postIntegrationHeadSha);
      if (latestPromoted && currentSnapshot.provenance?.source && currentSnapshot.provenance.source.postIntegrationHeadSha !== latestPromoted.postIntegrationHeadSha) {
        loopStore.updateRunAtomic(runId, (r) => {
          if (r.provenance?.source && r.provenance.source.postIntegrationHeadSha !== latestPromoted.postIntegrationHeadSha) {
            r.provenance.source.postIntegrationHeadSha = latestPromoted.postIntegrationHeadSha;
          }
          return r;
        });
      }

      for (const nId of compiled.order) {
        const nodeDef = compiled.nodeMap.get(nId);
        for (const a of (currentSnapshot.nodeAttempts?.[nId] || [])) {
          if (a.sessionId) priorSessionIds.add(a.sessionId);
        }
        const selId = currentSnapshot.selectedAttempts?.[nId];
        if (selId) {
          const att = (currentSnapshot.nodeAttempts?.[nId] || []).find(a => a.attemptId === selId);
          if (att?.terminalStatus === 'succeeded') {
            completedNodes.add(nId);
            if (nodeDef.workspace === 'worktree') {
              const intent = intentsByAttempt.get(`${nId}:${selId}`);
              if (!intent || intent.status !== 'promoted') {
                pendingGitWorktrees.set(nId, {
                  nodeId: nId,
                  attemptId: selId,
                  worktreePath: att._worktreePath || null,
                  subtaskBranch: att._subtaskBranch || null,
                  commitSha: att.commitSha || intent?.preparedCommitSha || null,
                });
              }
            }
          }
        }
      }

      const failOrFlagRun = (verdict, reasonCode) => {
        return loopStore.updateRunAtomic(runId, (r) => {
          if (r.phase === 'terminal') return r;
          if (cancelHub.aborted || r.phase !== 'running') {
            // PR2: a cancel — observed via the local signal OR the durable phase fence (cross-process) —
            // ALWAYS terminalizes as cancelled, never as flagged/failed.
            r.phase = 'terminal';
            r.verdict = 'cancelled';
            r.reasonCode = 'CANCELLED';
          } else {
            r.phase = 'terminal';
            r.verdict = verdict;
            r.reasonCode = reasonCode;
          }
          r.provenance.endedAt = new Date().toISOString();
          return r;
        });
      };

      // PR2 hoisted cleanup: every terminal outcome releases worktrees still held for integration, and a
      // cancelled run also retires its run-private staging ref (its work must never be promoted).
      const discardPendingWorktrees = () => {
        for (const wt of pendingGitWorktrees.values()) {
          if (projectDir && discardSubtaskWorktree && wt.worktreePath && existsSync(wt.worktreePath)) {
            try { discardSubtaskWorktree({ projectDir, worktreePath: wt.worktreePath, subtaskBranch: wt.subtaskBranch }); } catch {}
          }
        }
        pendingGitWorktrees.clear();
      };
      const cleanupTerminalRun = async (finalRun) => {
        if (finalRun?.phase !== 'terminal') return finalRun;
        discardPendingWorktrees();
        if (finalRun.verdict === 'cancelled') await releaseRunStagingRefLocked(runId, projectDir);
        return finalRun;
      };
      const terminalize = (verdict, reasonCode) => cleanupTerminalRun(failOrFlagRun(verdict, reasonCode));

      const flushPendingGitWorktrees = async (targetIds, barrierNode = null) => {
        if (targetIds.length === 0) return;
        const orderedIds = [...targetIds].sort((a, b) => compiled.order.indexOf(a) - compiled.order.indexOf(b));
        const runForBarrier = loopStore.getRun(runId);
        if (barrierNode) {
          validateFanIn(runForBarrier, barrierNode, orderedIds, {
            loopStore,
            manifest,
            sourceSha: runForBarrier.provenance?.source?.baseSha || null,
          });
        }
        const gitBatch = orderedIds.map(id => pendingGitWorktrees.get(id)).filter(Boolean);
        await integrateGitGroup(runId, gitBatch, {
          projectDir,
          checkFence: () => !cancelHub.aborted && !batchFailHub.aborted && loopStore.getRun(runId).phase === 'running',
          crashAfterFirstMerge: simulateCrashAfterMerge,
        });
        for (const id of orderedIds) pendingGitWorktrees.delete(id);
      };

      preLoopSucceeded = true;
      try {
        while (completedNodes.size < compiled.order.length) {
          const snap = loopStore.getRun(runId);
          // PR2 durable fence: phase !== 'running' catches cancels recorded by any process, not just our own signal.
          if (cancelHub.aborted || snap.phase !== 'running') {
            return terminalize('cancelled', 'CANCELLED');
          }

          const ready = compiled.order.filter(id =>
            !completedNodes.has(id)
            && (compiled.nodeMap.get(id).dependsOn || []).every(d => completedNodes.has(d))
          );

          if (ready.length === 0) {
            return terminalize('flagged', 'FAN_IN_SHORTFALL');
          }

          const neededGitIds = [];
          for (const id of ready) {
            const node = compiled.nodeMap.get(id);
            for (const dep of (node.dependsOn || [])) {
              if (pendingGitWorktrees.has(dep) && !neededGitIds.includes(dep)) {
                neededGitIds.push(dep);
              }
            }
          }
          if (neededGitIds.length > 0) {
            await flushPendingGitWorktrees(neededGitIds, compiled.nodeMap.get(ready[0]));
          }

          const executeSingleNode = async (nodeId) => {
            const node = compiled.nodeMap.get(nodeId);
            const runSnap = loopStore.getRun(runId);

            let upstreamAttempts = [];
            if ((node.dependsOn || []).length > 0) {
              upstreamAttempts = validateFanIn(runSnap, node, node.dependsOn, {
                loopStore,
                manifest,
                sourceSha: runSnap.provenance?.source?.baseSha || null,
              });
            }

            // PR2: nodes are exercised against the run-private staging tip once any Git batch is staged
            // (the SHA promotion will publish), else the promoted head, else the pinned base.
            const currentSourceSha = resolveEffectiveSourceSha(runSnap);
            const depVer = computeDependencyVersion({
              manifestHash: runSnap.pin.manifestHash,
              nodeId,
              upstreamAttempts,
              sourceSha: currentSourceSha,
            });

            let promptBytes = null;
            let promptSha256 = null;
            if (node.kind === 'agent' || node.kind === 'check' || node.kind === 'verify') {
              promptBytes = renderLoopPrompt(node.prompt, runSnap.pin.params);
              const promptRef = loopStore.writeArtifactBytes(`prompts/${runId}/${nodeId}.txt`, promptBytes);
              promptSha256 = promptRef.sha256;
            }

            let lastErr = null;
            for (let ordinal = 1; ordinal <= 2; ordinal++) {
              // PR2 durable fences: a cancel (own signal, another process, or durable phase) stops before a
              // new attempt is claimed; a sibling batch failure stops retrying work the batch already doomed.
              if (cancelHub.aborted || loopStore.getRun(runId).phase !== 'running') {
                throw cancelledError('Run cancelled');
              }
              if (batchFailHub.aborted) {
                throw new LoopError('SIBLING_FAILED', `A sibling node in the batch failed; "${nodeId}" is not retried`);
              }

              const attemptId = `att_${nodeId}_${ordinal}_${randomUUID().slice(0, 6)}`;
              let claimGen = 0;
              // PR2 hoisted per-attempt worktree handle: ANY non-success outcome of this attempt (error,
              // timeout, cancel) discards its worktree before the retry starts, so nothing leaks on retry.
              let worktreeObj = null;
              let worktreeRetained = false;
              // Per-attempt timeout source; the adapter signal forks it together with both run-level hubs.
              const attemptTimeout = new AbortController();
              const attemptSignal = forkAttemptSignal([cancelHub, batchFailHub], [attemptTimeout.signal]);
              // Attempt-fenced CAS token: the repo-bound commit handle only works while THIS attempt is live.
              // Revoked in the attempt's `finally` — settlement, timeout, abort or supersession all pass through it.
              let casActive = true;
              const runAttempt = (start) => raceAttemptTimeout(start, {
                timeoutMs: node.timeoutMs, attemptTimeout, nodeId, attemptId, signal: attemptSignal.signal,
              });
              loopStore.updateRunAtomic(runId, (r) => {
                r._claimGenerations = r._claimGenerations || {};
                claimGen = (r._claimGenerations[nodeId] || 0) + 1;
                r._claimGenerations[nodeId] = claimGen;
                r.nodeAttempts[nodeId] = r.nodeAttempts[nodeId] || [];
                r.nodeAttempts[nodeId].push({
                  nodeId,
                  attemptId,
                  ordinal,
                  runId,
                  kind: node.kind,
                  fenceToken: claimGen,
                  dependencyVersion: depVer,
                  inputsSourceSha: currentSourceSha,
                  terminalStatus: null,
                  startedAt: new Date().toISOString(),
                  endedAt: null,
                  inputs: upstreamAttempts.map(u => ({
                    nodeId: u.nodeId,
                    attemptId: u.attemptId,
                    dependencyVersion: u.dependencyVersion,
                  })),
                  outputs: [],
                  ...(promptSha256 ? { promptSha256 } : {}),
                });
                return r;
              });

              const updateAttempt = (extra) => {
                loopStore.updateRunAtomic(runId, (r) => {
                  const att = (r.nodeAttempts[nodeId] || []).find(a => a.attemptId === attemptId);
                  if (att) Object.assign(att, extra);
                  return r;
                });
              };
              const finishAttempt = (status, extra = {}) => updateAttempt({
                terminalStatus: status, endedAt: new Date().toISOString(), ...extra,
              });

              try {
                if (node.kind === 'agent' || node.kind === 'check' || node.kind === 'verify') {
                  if (typeof dispatchVerbatim !== 'function') {
                    throw new LoopError('NO_DISPATCH_ADAPTER', 'No verbatim provider dispatch adapter configured');
                  }
                  let assignment;
                  let sessionId = null;
                  let readOnly = node.workspace === 'read-only';

                  if (node.kind === 'agent') {
                    assignment = runSnap.pin.modelQuantRecord[nodeId];
                    if (!assignment) throw new LoopError('PIN_MISSING', `No pinned assignment for agent node "${nodeId}"`);
                    const liveDef = agentsMap[assignment.agentId];
                    if (liveDef && (liveDef.provider !== assignment.provider || liveDef.model !== assignment.model)) {
                      throw new LoopError('PIN_VIOLATED', `Agent "${assignment.agentId}" drifted from pinned ${assignment.provider}/${assignment.model}`);
                    }
                    sessionId = randomUUID();
                    priorSessionIds.add(sessionId);
                  } else {
                    let checker;
                    try {
                      checker = resolveRunChecker(runSnap, node, compiled, priorSessionIds);
                    } catch (err) {
                      if (err?.code === 'INDEPENDENCE_UNAVAILABLE') {
                        log.warn('Loop check failed: INDEPENDENCE_UNAVAILABLE', {
                          errorCode: 'INDEPENDENCE_UNAVAILABLE',
                          loopId: manifest.loopId,
                          runId,
                          nodeId,
                          attemptId,
                          detail: err.message,
                        });
                      }
                      throw err;
                    }
                    assignment = checker;
                    sessionId = checker.sessionId;
                    priorSessionIds.add(sessionId);
                    readOnly = true;
                    loopStore.updateRunAtomic(runId, (r) => {
                      r.pin.modelQuantRecord[nodeId] = {
                        agentId: checker.agentId,
                        agentInstanceId: checker.agentInstanceId,
                        provider: checker.provider,
                        model: checker.model,
                        modelClass: checker.modelClass,
                        quant: checker.quant,
                      };
                      return r;
                    });
                  }

                  const agent = agentsMap[assignment.agentId];
                  const projectId = runSnap.provenance?.scope?.projectId ?? null;
                  if (!providerRouteAllowed(stateManager, projectId, agent || assignment, 'autonomous')) {
                    throw new LoopRouteDeferredError(assignment.agentId);
                  }
                  updateAttempt({
                    assignment: {
                      agentId: assignment.agentId,
                      agentInstanceId: assignment.agentInstanceId || assignment.agentId,
                      provider: assignment.provider,
                      model: assignment.model,
                      quant: assignment.quant ?? null,
                      harness: agent?.harness ?? agent?.harnessId ?? null,
                    },
                  });
                  let workingDir;
                  const workerBaseSha = currentSourceSha || 'HEAD';
                  if (node.workspace === 'worktree') {
                    if (!projectDir) {
                      throw new LoopError('WORKTREE_UNAVAILABLE', `Worktree workspace requested for "${nodeId}" without projectDir`);
                    }
                    worktreeObj = createSubtaskWorktree({
                      projectDir,
                      subtaskId: `${runId}-${nodeId}`,
                      attemptId,
                      baseSha: workerBaseSha,
                    });
                    workingDir = worktreeObj.worktreePath;
                  } else if (node.workspace === 'node-dir') {
                    workingDir = join(baseRunsDir, scopeDirName, runId, nodeId, attemptId);
                    mkdirSync(workingDir, { recursive: true });
                  } else if (node.workspace === 'shared') {
                    workingDir = join(baseRunsDir, scopeDirName, runId, 'shared');
                    mkdirSync(workingDir, { recursive: true });
                  } else {
                    if (currentSourceSha) {
                      if (!projectDir || !existsSync(join(projectDir, '.git'))) {
                        throw new LoopError('CHECKER_REPO_MISSING', `Read-only checker "${nodeId}" requires Git repo for pinned SHA ${currentSourceSha}`);
                      }
                      workingDir = mkdtempSync(join(tmpdir(), `synapse-checker-${nodeId}-`));
                      runGit(projectDir, ['worktree', 'add', '--detach', workingDir, currentSourceSha]);
                    } else {
                      workingDir = projectDir || join(baseRunsDir, scopeDirName, runId, 'readonly');
                    }
                  }

                  if (worktreeObj || (node.workspace === 'read-only' && currentSourceSha)) {
                    updateAttempt({ _worktreePath: workingDir });
                  }

                  const beforeFiles = (node.workspace === 'shared') ? new Set(scanRelativeFiles(workingDir)) : new Set();

                  let dispatchRes;
                  const cleanupIsolatedChecker = Boolean(node.workspace === 'read-only' && currentSourceSha && projectDir && workingDir !== projectDir);
                  try {
                    let nativeHandled = false;
                    if (node.kind === 'agent' && node.nativeDelegation && typeof node.nativeDelegation === 'object' && node.workspace === 'worktree' && projectDir) {
                      const liveDef = agentsMap[assignment.agentId];
                      const { executeNativeDelegation } = await import('./orchestrator/native-delegation.js');
                      const resolvedHarnessReg = harnessRegistry || await import('./harnesses/registry.js');
                      const nativeRes = await runAttempt(signal => executeNativeDelegation(
                        {
                          request: {
                            mode: node.nativeDelegation.mode,
                            maxWorkers: node.nativeDelegation.maxWorkers,
                            prompt: promptBytes.toString('utf8'),
                            subtaskId: `${runId}-${nodeId}`,
                            projectId: runSnap.provenance?.scope?.projectId || null,
                          },
                          attempt: { attemptId, subtaskId: `${runId}-${nodeId}`, agentId: assignment.agentId, projectId: runSnap.provenance?.scope?.projectId || null },
                          signal,
                        },
                        {
                          poolArbiter,
                          spawnNativeProcess,
                          projectDir,
                          targetBranch: workerBaseSha,
                          integrate: false,
                          checkFence: () => loopStore.getRun(runId)?.phase === 'running',
                          resolveAgent: () => liveDef ? { id: assignment.agentId, ...liveDef } : null,
                          harnessRegistry: resolvedHarnessReg,
                          resolveVerifiedRuntime,
                          runContext: {
                            runKind: 'loop_node',
                            nodeKind: node.kind,
                            isLeaf: true,
                            staticSchedulerProvenance: true,
                            loopId: manifest.loopId,
                            nodeId,
                            delegationDepth: 0,
                            fromPromptText: false,
                            gitWriteSubtree: runSnap.provenance?.scope?.gitWriteSubtree || null,
                          },
                          projectRoster: runSnap.provenance?.rosterSnapshot || null,
                          projectPolicy: (() => {
                            // P1 #6: Resolve project from top-level projectId OR provenance.scope.projectId and FAIL CLOSED if missing!
                            const sp = runSnap.projectId || runSnap.provenance?.scope?.projectId || null;
                            const pc = sp && stateManager?.getProject ? stateManager.getProject(sp) : null;
                            return pc
                              ? { allowNativeDelegation: pc.allowNativeDelegation !== false }
                              : { allowNativeDelegation: false };
                          })(),
                        }
                      ));
                      if (nativeRes.kind === 'succeeded') {
                        dispatchRes = { text: `native_delegation:${nativeRes.nativeHeadSha}`, nativeDelegation: nativeRes };
                        nativeHandled = true;
                      } else if (nativeRes.kind === 'stopped') {
                        throw new LoopError(nativeRes.code || 'NATIVE_DELEGATION_STOPPED', nativeRes.message || `Native delegation stopped (${nativeRes.code})`);
                      }
                      // kind === 'fallback' falls through cleanly to standard Synapse dispatchVerbatim
                    }
                    if (!nativeHandled) {
                      dispatchRes = await runAttempt(signal => dispatchVerbatim({
                        projectId,
                        runId,
                        nodeId,
                        nodeKind: node.kind,
                        attemptId,
                        ordinal,
                        assignment,
                        promptBytes: Buffer.from(promptBytes),
                        promptSha256,
                        workingDir,
                        sessionId,
                        readOnly,
                        timeoutMs: node.timeoutMs,
                        signal,
                        inputs: upstreamAttempts,
                        upstreamReceipts: collectUpstreamReceipts(loopStore, loopStore.getRun(runId), upstreamAttempts),
                        upstreamArtifacts: collectUpstreamArtifacts(loopStore, loopStore.getRun(runId), upstreamAttempts),
                        sourceSha: currentSourceSha,
                      }));
                    }
                  } catch (err) {
                    // Worktree cleanup is hoisted to the attempt-level catch below so EVERY failure path
                    // (error, timeout, cancel, deferred route) discards the unselected worktree exactly once.
                    throw err;
                  } finally {
                    if (cleanupIsolatedChecker) {
                      try { runGit(projectDir, ['worktree', 'remove', '--force', workingDir]); } catch {}
                      try { rmSync(workingDir, { recursive: true, force: true }); } catch {}
                    }
                  }

                  const declaredOuts = (node.outputs || []).map(o => ({
                    path: normalizeSafeRelativePath(o.path),
                    storage: o.storage,
                  }));
                  const declaredSet = new Set(declaredOuts.map(o => o.path));
                  const recordedRefs = [];
                  let commitSha = null;
                  let checkerReportRef = null;
                  let triageArtifactBytes = null;

                  if (node.workspace === 'worktree') {
                    try {
                      // P1 #10: Parse NUL-delimited status --porcelain -z -uall so R/C renames (2 paths) and special filenames are handled safely
                      const statusRaw = execFileSync('git', ['status', '--porcelain', '-z', '-uall'], {
                        cwd: workingDir,
                        stdio: ['ignore', 'pipe', 'pipe'],
                      }).toString('utf8');
                      const statusTokens = statusRaw.split('\0');
                      const touched = [];
                      for (let si = 0; si < statusTokens.length; si++) {
                        const entry = statusTokens[si];
                        if (!entry || entry.length < 4) continue;
                        const xy = entry.slice(0, 2);
                        const path1 = entry.slice(3);
                        touched.push(path1);
                        if (xy.includes('R') || xy.includes('C')) {
                          const path2 = statusTokens[++si];
                          if (path2) touched.push(path2);
                        }
                      }
                      for (const rel of touched) {
                        const full = join(workingDir, rel);
                        if (existsSync(full) && lstatSync(full).isSymbolicLink()) {
                          throw new LoopError('SYMLINK_ESCAPE', `Worker "${nodeId}" created symlink "${rel}"`);
                        }
                        const normRel = normalizeSafeRelativePath(rel);
                        if (!declaredSet.has(normRel)) {
                          throw new LoopError('UNDECLARED_WRITE', `Worker "${nodeId}" wrote undeclared path "${normRel}"`);
                        }
                        const runSubtree = runSnap.provenance?.scope?.gitWriteSubtree || null;
                        if (runSubtree && normRel !== runSubtree && !normRel.startsWith(`${runSubtree}/`)) {
                          throw new LoopError('SUBTREE_VIOLATION', `Worker "${nodeId}" wrote path "${normRel}" outside subdir subtree "${runSubtree}/"`);
                        }
                      }
                      runGit(workingDir, ['add', '-A']);
                      let hasStaged = false;
                      try {
                        execFileSync('git', ['diff', '--cached', '--quiet'], { cwd: workingDir, stdio: 'ignore' });
                      } catch {
                        hasStaged = true;
                      }
                      if (hasStaged) {
                        runGit(workingDir, ['commit', '-m', `loop(${runId}): ${nodeId} ${attemptId}`]);
                      }
                      const auditRes = auditWorktreeCommitAgainstDeclared(
                        workingDir,
                        workerBaseSha,
                        declaredSet,
                        nodeId,
                        runSnap.provenance?.scope?.gitWriteSubtree || null
                      );

                      for (const o of declaredOuts) {
                        const abs = join(workingDir, o.path);
                        if (!existsSync(abs)) {
                          if (auditRes.deletedOrRenamedSources.has(o.path)) {
                            recordedRefs.push({ ...loopStore.writeArtifactBytes(o.path, Buffer.alloc(0)), deleted: true });
                            continue;
                          }
                          throw new LoopError('MISSING_OUTPUT', `Worker "${nodeId}" did not create declared output "${o.path}"`);
                        }
                        if (lstatSync(abs).isSymbolicLink()) {
                          throw new LoopError('SYMLINK_ESCAPE', `Worker "${nodeId}" declared output is a symlink: "${o.path}"`);
                        }
                        recordedRefs.push(loopStore.writeArtifactBytes(o.path, readFileSync(abs)));
                      }
                      commitSha = runGit(workingDir, ['rev-parse', 'HEAD']);
                    } catch (wtAuditErr) {
                      const failedBranch = worktreeObj.subtaskBranch;
                      worktreeObj = null; // discarded here; the hoisted attempt-level cleanup must not repeat it
                      discardSubtaskWorktree({ projectDir, worktreePath: workingDir, subtaskBranch: failedBranch });
                      throw wtAuditErr;
                    }

                    pendingGitWorktrees.set(nodeId, {
                      nodeId,
                      attemptId,
                      worktreePath: workingDir,
                      subtaskBranch: worktreeObj.subtaskBranch,
                      commitSha,
                    });
                    // Ownership of this worktree passes to pendingGitWorktrees (released after staging, or by the terminal cleanup).
                    worktreeRetained = true;
                    loopStore.recordIntegrationIntent({
                      runId, nodeId, attemptId,
                      stagingRef: runStagingRef(runId).stagingRef,
                      preparedCommitSha: commitSha,
                      status: 'pending_integration',
                    });
                  } else if (node.workspace === 'node-dir' || node.workspace === 'shared') {
                    const afterFiles = scanRelativeFiles(workingDir);
                    const written = node.workspace === 'shared'
                      ? afterFiles.filter(f => !beforeFiles.has(f))
                      : afterFiles;
                    for (const rel of written) {
                      if (!declaredSet.has(rel)) {
                        throw new LoopError('UNDECLARED_WRITE', `Node "${nodeId}" wrote undeclared file "${rel}"`);
                      }
                    }
                    for (const o of declaredOuts) {
                      const abs = join(workingDir, o.path);
                      if (!existsSync(abs)) {
                        throw new LoopError('MISSING_OUTPUT', `Node "${nodeId}" missing declared output "${o.path}"`);
                      }
                      const outBytes = readFileSync(abs);
                      if (o.path === 'triage.json') triageArtifactBytes = outBytes;
                      recordedRefs.push(loopStore.writeArtifactBytes(o.path, outBytes));
                    }
                  } else if (node.workspace === 'read-only') {
                    const reportObj = dispatchRes?.review || dispatchRes?.json || dispatchRes;
                    const reportPath = declaredOuts[0]?.path || `${nodeId}-report.json`;
                    const reportBuf = Buffer.from(JSON.stringify(reportObj, null, 2) + '\n', 'utf8');
                    if (reportPath === 'triage.json') triageArtifactBytes = reportBuf;
                    checkerReportRef = loopStore.writeArtifactBytes(reportPath, reportBuf);
                    recordedRefs.push(checkerReportRef);
                  }

                  if (node.kind === 'check' || node.kind === 'verify') {
                    const reportObj = dispatchRes?.review || dispatchRes?.json || dispatchRes;
                    const disposition = reportObj?.disposition;
                    const reviewedSourceSha = reportObj?.reviewedSourceSha;
                    if (disposition !== 'approve') {
                      log.warn('Loop check failed: CHECKER_REJECTED', {
                        errorCode: 'CHECKER_REJECTED',
                        loopId: manifest.loopId,
                        runId,
                        nodeId,
                        attemptId,
                        agentId: assignment?.agentId ?? null,
                        disposition: disposition ?? null,
                      });
                      finishAttempt('failed', { sessionId, outputs: recordedRefs, errorCode: 'CHECKER_REJECTED', checkerVerdict: 'rejected' });
                      throw new LoopError('CHECKER_REJECTED', `Checker "${nodeId}" returned disposition="${disposition}"`, { statusCode: 409 });
                    }
                    const requireExplicitSha = Boolean(currentSourceSha) || (manifest.evidence?.mode === 'pr' && nodeId === manifest.evidence.checkerNodeId);
                    if (requireExplicitSha) {
                      if (!currentSourceSha || typeof reviewedSourceSha !== 'string' || reviewedSourceSha !== currentSourceSha) {
                        finishAttempt('failed', { sessionId, outputs: recordedRefs, errorCode: 'REVIEW_SHA_MISMATCH', checkerVerdict: 'sha_mismatch' });
                        throw new LoopError('REVIEW_SHA_MISMATCH', `Checker "${nodeId}" reviewedSourceSha "${reviewedSourceSha}" != "${currentSourceSha}"`);
                      }
                    }
                    // The designated evidence checker reviews the EXACT committed report of every upstream effect
                    // node: its review must carry the SHA-256 of that report's decoded stdout, read from the
                    // durable receipt — never a copy the checker (or dispatch) produced on its own.
                    const boundReport = nodeId === manifest.evidence?.checkerNodeId
                      ? collectUpstreamReceipts(loopStore, loopStore.getRun(runId), upstreamAttempts)
                        .filter(r => ['http', 'webhook', 'shell'].includes(manifest.nodes.find(n => n.nodeId === r.nodeId)?.kind))
                      : [];
                    if (boundReport.length > 0) {
                      const mismatch = boundReport.filter(r => r.status !== 'committed' || !r.stdoutSha256 || reportObj.reportSha256 !== r.stdoutSha256);
                      if (mismatch.length > 0) {
                        const detail = mismatch.map(r => `${r.nodeId}: receipt ${r.status}, report ${r.stdoutSha256 || 'n/a'}, checker ${reportObj.reportSha256 ?? 'n/a'}`).join('; ');
                        finishAttempt('failed', { sessionId, outputs: recordedRefs, errorCode: 'CHECKER_REPORT_MISMATCH', checkerVerdict: 'report_mismatch' });
                        throw new LoopError('CHECKER_REPORT_MISMATCH', `Checker "${nodeId}" did not review the committed upstream report (${detail})`, { statusCode: 409 });
                      }
                    }
                    if (node.kind === 'check' && nodeId === 'independent-triage' && typeof onTriageComplete === 'function') {
                      let rawTriageBytes = triageArtifactBytes;
                      if (!rawTriageBytes && recordedRefs.length > 0) {
                        const triageRef = recordedRefs.find(r => r.path === 'triage.json') || checkerReportRef;
                        if (triageRef && typeof loopStore.readArtifactBytes === 'function') {
                          try { rawTriageBytes = loopStore.readArtifactBytes(triageRef.sha256); } catch { rawTriageBytes = null; }
                        }
                      }
                      let triagePayload = null;
                      if (rawTriageBytes) {
                        try {
                          const parsed = JSON.parse(rawTriageBytes.toString('utf8'));
                          if (parsed && typeof parsed === 'object') triagePayload = parsed;
                        } catch (parseErr) {
                          log.warn('Failed to parse independent-triage artifact JSON', {
                            runId, nodeId, attemptId, error: parseErr.message,
                          });
                        }
                      }
                      const runForTriage = loopStore.getRun(runId);
                      const projectId = runForTriage?.provenance?.scope?.projectId || runForTriage?.projectId || null;
                      // A05/D10: credential-derived provider from attempt assignment only, never payload-asserted.
                      const credentialTriageProvider = typeof assignment?.provider === 'string' && assignment.provider.trim()
                        ? assignment.provider.trim()
                        : null;
                      try {
                        await onTriageComplete({
                          run: runForTriage,
                          projectId,
                          nodeId,
                          attemptId,
                          triageProvider: credentialTriageProvider,
                          triage: triagePayload,
                          triageBytes: rawTriageBytes,
                        });
                      } catch (triageErr) {
                        const code = triageErr?.code || 'TRIAGE_WRITEBACK_FAILED';
                        log.warn('Independent triage writeback failed', {
                          errorCode: code,
                          loopId: manifest.loopId,
                          runId,
                          nodeId,
                          attemptId,
                          agentId: assignment?.agentId ?? null,
                          error: triageErr?.message || String(triageErr),
                        });
                        finishAttempt('failed', { sessionId, outputs: recordedRefs, errorCode: code, checkerVerdict: 'rejected' });
                        throw triageErr instanceof LoopError
                          ? triageErr
                          : new LoopError(code, triageErr?.message || 'Independent triage writeback failed', { statusCode: 409 });
                      }
                    }
                    updateAttempt({ checkerVerdict: 'approve' });
                    if (nodeId === manifest.evidence?.checkerNodeId) {
                      if (!checkerReportRef) {
                        checkerReportRef = loopStore.writeArtifactBytes(
                          declaredOuts[0]?.path || `${nodeId}-report.json`,
                          Buffer.from(JSON.stringify(reportObj, null, 2) + '\n', 'utf8')
                        );
                        recordedRefs.push(checkerReportRef);
                      }
                      loopStore.updateRunAtomic(runId, (r) => {
                        r._checkerReview = {
                          nodeId,
                          attemptId,
                          sessionId,
                          agentId: assignment.agentId,
                          agentInstanceId: assignment.agentInstanceId,
                          provider: assignment.provider,
                          model: assignment.model,
                          reviewedSourceSha,
                          reportSha256: boundReport.map(r => r.stdoutSha256),
                          receiptSideEffectKeys: boundReport.map(r => r.sideEffectKey),
                          disposition: 'approve',
                          report: checkerReportRef,
                        };
                        return r;
                      });
                    }
                  }

                  finishAttempt('succeeded', {
                    sessionId,
                    outputs: recordedRefs,
                    ...(commitSha ? { commitSha } : {}),
                    ...(worktreeObj ? { _worktreePath: worktreeObj.worktreePath, _subtaskBranch: worktreeObj.subtaskBranch } : {}),
                  });
                  selectAttemptFenced(runId, nodeId, attemptId, claimGen);
                  return;
                }

                if (node.kind === 'reduce') {
                  const stagingDir = join(baseRunsDir, scopeDirName, runId, nodeId, attemptId);
                  const refs = executeReduce(node, upstreamAttempts, {
                    loopStore,
                    stagingDir,
                    run: loopStore.getRun(runId),
                    reducers,
                  });
                  finishAttempt('succeeded', { outputs: refs });
                  selectAttemptFenced(runId, nodeId, attemptId, claimGen);
                  return;
                }

                if (node.kind === 'anchor') {
                  const spec = compiled.anchorMap.get(node.anchorId);
                  const reg = anchorRunners[spec.runnerId];
                  if (!reg?.runnerPath) {
                    throw new LoopError('ANCHOR_RUNNER_MISSING', `No runner registered for "${spec.runnerId}"`);
                  }

                  let anchorSubjectDir = projectDir || baseRunsDir;
                  let isolatedAnchorDir = null;
                  if (currentSourceSha) {
                    if (!projectDir || !existsSync(join(projectDir, '.git'))) {
                      throw new LoopError('ANCHOR_REPO_MISSING', `Anchor "${spec.anchorId}" cannot verify pinned SHA ${currentSourceSha} without a Git repository`);
                    }
                    isolatedAnchorDir = mkdtempSync(join(tmpdir(), `synapse-anchor-${nodeId}-`));
                    runGit(projectDir, ['worktree', 'add', '--detach', isolatedAnchorDir, currentSourceSha]);
                    anchorSubjectDir = isolatedAnchorDir;
                  }

                  // An anchor bound to a receipt (spec.receiptNodeId) reruns against that receipt's exact committed
                  // stdout: the digest is handed to the runner and the proof must carry it back unchanged.
                  const upstreamReceipts = collectUpstreamReceipts(loopStore, loopStore.getRun(runId), upstreamAttempts);
                  const boundReceipt = spec.receiptNodeId ? upstreamReceipts.find(r => r.nodeId === spec.receiptNodeId) : null;
                  if (spec.receiptNodeId && !(boundReceipt?.status === 'committed' && boundReceipt.stdoutSha256)) {
                    const detail = `Anchor "${spec.anchorId}" requires a committed receipt with report stdout for "${spec.receiptNodeId}" (found ${boundReceipt?.status || 'nothing'})`;
                    finishAttempt('failed', { errorCode: 'ANCHOR_RECEIPT_MISSING' });
                    throw new LoopError('ANCHOR_RECEIPT_MISSING', detail, { statusCode: 409 });
                  }

                  let anchorRes;
                  try {
                    const anchorArgs = typeof anchorArgsBuilder === 'function'
                      ? anchorArgsBuilder({ spec, node, run: loopStore.getRun(runId), projectDir: anchorSubjectDir, subjectDir: anchorSubjectDir, upstreamReceipts })
                      : (reg.defaultArgs || []);

                    anchorRes = await runAnchor(spec, {
                      nodeId,
                      attemptId,
                      runnerPath: reg.runnerPath,
                      subjectDir: anchorSubjectDir,
                      subjectSha: currentSourceSha,
                      args: anchorArgs,
                      timeoutMs: node.timeoutMs,
                      signal: attemptSignal.signal,
                      loopStore,
                    });
                  } finally {
                    if (isolatedAnchorDir) {
                      try { runGit(projectDir, ['worktree', 'remove', '--force', isolatedAnchorDir]); } catch {}
                      try { rmSync(isolatedAnchorDir, { recursive: true, force: true }); } catch {}
                    }
                  }

                  if (boundReceipt) {
                    const unbound = anchorRes.outcome === 'passed' && anchorRes.proof?.reportSha256 !== boundReceipt.stdoutSha256;
                    anchorRes = {
                      ...anchorRes,
                      receipt: { nodeId: boundReceipt.nodeId, sideEffectKey: boundReceipt.sideEffectKey, requestDigest: boundReceipt.requestDigest, reportSha256: boundReceipt.stdoutSha256 },
                      ...(unbound ? { outcome: 'failed', errorCode: 'ANCHOR_RECEIPT_UNBOUND' } : {}),
                    };
                  }

                  loopStore.updateRunAtomic(runId, (r) => {
                    r.anchors.push(anchorRes);
                    return r;
                  });

                  const emitCouncilLoopAnchor = (verdict) => {
                    const cSessId = runSnap.params?.councilSessionId || runSnap.provenance?.councilSessionId || null;
                    const cSynthDigest = runSnap.params?.councilSynthesisDigest || runSnap.provenance?.councilSynthesisDigest || null;
                    const cProjId = runSnap.projectId || runSnap.provenance?.scope?.projectId || null;
                    const aDigest = anchorRes.stdout?.sha256 || anchorRes.digest || null;
                    if (councilService?.recordAnchorOutcome && cProjId && cSessId && cSynthDigest && aDigest) {
                      try {
                        councilService.recordAnchorOutcome({
                          projectId: cProjId,
                          sessionId: cSessId,
                          synthesisDigest: cSynthDigest,
                          runKind: 'loop',
                          runId,
                          attemptId,
                          selectedAttemptId: attemptId,
                          anchorId: spec.anchorId,
                          evidenceRef: `loop:${runId}:anchor:${spec.anchorId}:${attemptId}`,
                          artifactDigest: aDigest,
                          verdict,
                        });
                      } catch {
                        // Non-blocking: anchor proof already persisted in LoopStore
                      }
                    }
                  };

                  if (anchorRes.outcome === 'passed') {
                    finishAttempt('succeeded', { outputs: [anchorRes.stdout] });
                    selectAttemptFenced(runId, nodeId, attemptId, claimGen);
                    emitCouncilLoopAnchor('pass');
                    return;
                  }
                  if (anchorRes.outcome === 'failed') {
                    finishAttempt('failed', { outputs: [anchorRes.stdout, anchorRes.stderr], errorCode: anchorRes.errorCode || 'ANCHOR_ASSERTION_FAILED' });
                    emitCouncilLoopAnchor('fail');
                    if (anchorRes.errorCode === 'ANCHOR_RECEIPT_UNBOUND') {
                      throw new LoopError('ANCHOR_RECEIPT_UNBOUND', `Anchor "${spec.anchorId}" proof did not bind to the committed report digest of "${spec.receiptNodeId}"`);
                    }
                    throw new LoopError('ANCHOR_ASSERTION_FAILED', `Anchor "${spec.anchorId}" failed assertions (exit=${anchorRes.exitCode})`);
                  }
                  finishAttempt('failed', { outputs: [anchorRes.stdout, anchorRes.stderr], errorCode: 'ANCHOR_INDETERMINATE' });
                  throw new LoopError('ANCHOR_INDETERMINATE', `Anchor "${spec.anchorId}" outcome indeterminate (signal=${anchorRes.signal})`);
                }

                if (node.kind === 'http' || node.kind === 'webhook' || node.kind === 'shell') {
                  if (typeof executeEffect !== 'function') {
                    throw new LoopError('NO_EFFECT_ADAPTER', `No effect adapter configured for "${node.operationId}"`);
                  }
                  if (effectRegistry[node.operationId]?.digest && effectRegistry[node.operationId].digest !== node.implementationDigest) {
                    throw new LoopError('DIGEST_MISMATCH', `Effect "${node.operationId}" digest mismatch`);
                  }
                  // ── Observation-Bound Action (Control 2): any effect that is not read-only must bind the Git state it
                  // was approved against — (repoDir, targetRef, expectedHeadSha) — and that triple is part of the
                  // requestDigest, hence of the stable sideEffectKey and the durable receipt. The key is derived from
                  // the LOGICAL request only (never from a freshly probed directory identity), so every attempt and
                  // every recovery of the same logical effect resolves to the same key and the same receipt.
                  // Read-only effects are untouched (their digest is byte-identical to before). ──
                  let repoPrecondition = null;
                  if (node.effect !== 'read-only') {
                    repoPrecondition = normalizeRepoPrecondition(node.config?.repoPrecondition);
                  }
                  const requestDigest = sha256Hex(canonicalJson({
                    operationId: node.operationId,
                    config: node.config || {},
                    params: runSnap.pin.params,
                    inputs: upstreamAttempts.map(u => ({ nodeId: u.nodeId, attemptId: u.attemptId })),
                    ...(repoPrecondition ? { repoPrecondition } : {}),
                  }));
                  const sideEffectKey = sha256Hex(canonicalJson({
                    runId,
                    nodeId,
                    operationId: node.operationId,
                    requestDigest,
                  }));
                  const owner = { sideEffectKey, runId, nodeId, operationId: node.operationId, requestDigest };
                  const attemptRef = { sideEffectKey };
                  const failClaim = (errorCode, message, receiptStatus) => {
                    if (receiptStatus) {
                      loopStore.updateEffectReceipt(sideEffectKey, receiptStatus, { error: message }, { ...owner, status: 'reserved' });
                    }
                    finishAttempt('failed', { ...attemptRef, errorCode });
                    throw new LoopError(errorCode, message, { statusCode: 409 });
                  };
                  const failPrecondition = (err) => {
                    finishAttempt('failed', { errorCode: err.code });
                    throw new LoopError(err.code, err.message, { statusCode: 409, details: err.details || null });
                  };
                  let repoIdentity = null;
                  if (repoPrecondition) {
                    // ── Persisted repository binding (Control 2, round 3). The receipt of THIS logical effect — if it
                    // exists — carries the identity the repository was FIRST verified as. It is retrieved by the
                    // stable key, before anything is probed, and it is the ONLY identity this effect may ever write
                    // to: a retry or a fresh-store recovery never re-binds to whatever directory sits at `repoDir`
                    // now. ──
                    const prior = loopStore.getEffectReceipt(sideEffectKey);
                    const own = !!prior && prior.runId === runId && prior.nodeId === nodeId
                      && prior.operationId === node.operationId && prior.requestDigest === requestDigest;
                    const unresolved = own && (prior.status === 'reserved' || prior.status === 'ambiguous');
                    const binding = own ? prior.binding : null;
                    // A `committed` receipt for exactly this request is replayed below from its durable response:
                    // nothing is dispatched, so the repository is NOT probed — a workspace cleaned up or replaced
                    // after the commit cannot break an idempotent replay.
                    if (!(own && prior.status === 'committed')) {
                      // The repository is PINNED: real work-tree root, real `.git` directory, `(dev, ino)` of both. A
                      // symbolic-link alias or a subdirectory is refused here (0 dispatches, no receipt).
                      let current;
                      try {
                        current = await runAttempt(() => resolveRepoIdentity(repoPrecondition.repoDir));
                      } catch (idErr) {
                        if (!(idErr instanceof RepoPreconditionError)) throw idErr;
                        if (unresolved) {
                          failClaim(
                            'EFFECT_OUTCOME_UNKNOWN',
                            `Effect "${nodeId}" has an unresolved prior reservation (${prior.status}) and its pinned repository is no longer resolvable (${idErr.message}) — blocking replay`,
                            prior.status === 'reserved' ? 'ambiguous' : null,
                          );
                        }
                        failPrecondition(idErr);
                      }
                      if (binding && !sameRepoIdentity(current, binding)) {
                        const moved = new RepoPreconditionError(
                          'REPO_IDENTITY_MISMATCH',
                          `Effect "${nodeId}" is bound to repository ${binding.repoDir} (${binding.gitId}); "${repoPrecondition.repoDir}" is now another repository (${current.gitId})`,
                          { pinned: binding, actual: current },
                        );
                        if (unresolved) {
                          // An earlier attempt of this key may already have written the ORIGINAL repository: never
                          // dispatch to the replacement, never re-key; reconcile the original claim.
                          failClaim(
                            'EFFECT_OUTCOME_UNKNOWN',
                            `Effect "${nodeId}" has an unresolved prior reservation (${prior.status}) and ${moved.message} — blocking replay`,
                            prior.status === 'reserved' ? 'ambiguous' : null,
                          );
                        }
                        failPrecondition(moved);
                      }
                      repoIdentity = binding || current;
                      if (!own) {
                        // Nothing persisted yet: the binding is stored WITH the reservation, before any dispatch.
                        // (`reserveEffectReceipt` below creates the row with it.)
                      } else if (!binding) {
                        // A reservation that predates the binding (or was pre-inserted): bind it exactly once.
                        if (!loopStore.bindEffectReceipt(owner, current)) {
                          failClaim('EFFECT_RECEIPT_CONFLICT', `Effect "${nodeId}" receipt ${sideEffectKey} could not be bound to its pinned repository`);
                        }
                      }
                      // The ref is RE-READ under the per-(repo, ref) lock BEFORE a receipt is reserved or anything is
                      // dispatched, against the persisted binding.
                        try {
                          await runAttempt(() => validateMutatingRepoPrecondition({
                            repoDir: repoPrecondition.repoDir, targetRef: repoPrecondition.targetRef,
                            expectedHeadSha: repoPrecondition.expectedHeadSha, repoIdentity,
                          }));
                        } catch (preErr) {
                          if (!(preErr instanceof RepoPreconditionError)) throw preErr;
                          if (!unresolved) failPrecondition(preErr);
                          failClaim('EFFECT_OUTCOME_UNKNOWN',
                            `Effect "${nodeId}" has an unresolved prior reservation (${prior.status}) and ${preErr.message} — blocking replay`,
                            prior.status === 'reserved' ? 'ambiguous' : null);
                      }
                      }
                  }

                  // ── Reconciliation Instead of Replay (Control 3): the durable receipt is consulted for EVERY
                  // effect class before anything is dispatched, and no transition is unconditional. ──
                  const { existed, receipt } = loopStore.reserveEffectReceipt({ ...owner, binding: repoIdentity });
                  updateAttempt(attemptRef);
                  // Defense in depth: the row the store just handed back is bound to the repository probed above —
                  // no other process re-bound this key in between. A row bound elsewhere is never dispatched to.
                  if (repoPrecondition && existed && repoIdentity && receipt.binding && !sameRepoIdentity(repoIdentity, receipt.binding)) {
                    finishAttempt('failed', { errorCode: 'REPO_IDENTITY_MISMATCH' });
                    throw new LoopError('REPO_IDENTITY_MISMATCH', `Effect "${nodeId}" receipt ${sideEffectKey} is bound to another repository (${receipt.binding.repoDir} ${receipt.binding.gitId}) than the pinned one`, { statusCode: 409 });
                  }
                  // True only when this attempt itself created the reservation (brand-new row, or a row a proven
                  // non-dispatch had released to `absent`). A row inherited from an earlier attempt is not ours to release.
                  const freshReservation = !existed || receipt.status === 'absent';

                  if (existed) {
                    // A stored row must be THIS effect's row: same owner and same request digest, whatever its status.
                    if (receipt.runId !== runId || receipt.nodeId !== nodeId || receipt.operationId !== node.operationId || receipt.requestDigest !== requestDigest) {
                      loopStore.updateRunAtomic(runId, (r) => {
                        const att = (r.nodeAttempts[nodeId] || []).find(a => a.attemptId === attemptId);
                        if (att) delete att.sideEffectKey;
                        return r;
                      });
                      const detail = `Effect "${nodeId}" receipt ${sideEffectKey} is owned by ${receipt.runId}/${receipt.nodeId}/${receipt.operationId} (request ${receipt.requestDigest}), not this request`;
                      finishAttempt('failed', { errorCode: 'EFFECT_RECEIPT_MISMATCH' });
                      throw new LoopError('EFFECT_RECEIPT_MISMATCH', detail, { statusCode: 409 });
                    }
                    if (receipt.status === 'committed') {
                      // Committed work is never repeated: the durable response IS the node result.
                      const replayed = receipt.response ?? { ok: true };
                      const outRef = loopStore.writeArtifactBytes(
                        (node.outputs?.[0]?.path) || `${nodeId}-result.json`,
                        Buffer.from(JSON.stringify(replayed), 'utf8')
                      );
                      finishAttempt('succeeded', { ...attemptRef, outputs: [outRef] });
                      selectAttemptFenced(runId, nodeId, attemptId, claimGen);
                      return;
                    }
                    // An idempotency-key operation owns its stable key: a retry after a crash re-sends the SAME key and
                    // the receiver dedups (the adapter is registered with documented deduplication), so its own
                    // `reserved` claim is re-usable. Nothing else may dispatch over an unresolved claim. For a
                    // repo-bound effect this is NOT a blind replay: the ref was re-observed above and an unresolved
                    // claim whose ref already moved is refused there.
                    const replayWithKey = node.effect === 'idempotency-key' && receipt.status === 'reserved';
                    if (!replayWithKey && (receipt.status === 'reserved' || receipt.status === 'ambiguous')) {
                      // A prior reservation this process cannot prove ended without effect (crash, kill, unknown
                      // outcome): never dispatch again — the claim stays for reconciliation.
                      failClaim(
                        'EFFECT_OUTCOME_UNKNOWN',
                        `Effect "${nodeId}" has an unresolved prior reservation (${receipt.status}) — blocking replay`,
                        receipt.status === 'reserved' ? 'ambiguous' : null,
                      );
                    }
                    if (!replayWithKey && !loopStore.reserveReleasedEffectReceipt(owner)) {
                      // `absent`: a proven non-dispatch released it. Re-reserve atomically; another owner moving the
                      // row first means nothing is dispatched here.
                      failClaim('EFFECT_RECEIPT_CONFLICT', `Effect "${nodeId}" receipt ${sideEffectKey} changed before it could be re-reserved`);
                    }
                  }

                  // Fence checked INSIDE the ref lock immediately before `update-ref`: the attempt token is live,
                  // neither the attempt signal nor the run is aborted, the run is still running, and the receipt
                  // is still THIS request's `reserved` row. Anything else → CAS_HANDLE_REVOKED, 0 ref writes.
                  const authorizeCas = () => {
                    const liveRun = loopStore.getRun(runId);
                    const receipt = loopStore.getEffectReceipt(sideEffectKey);
                    const ownsReceipt = receipt?.status === 'reserved' && receipt.runId === runId && receipt.nodeId === nodeId
                      && receipt.operationId === node.operationId && receipt.requestDigest === requestDigest;
                    // The stored claim generation must still be THIS attempt's: a superseded generation revokes the
                    // handle even while the run and the reservation are live.
                    const generationLive = (liveRun?._claimGenerations?.[nodeId] || 0) === claimGen;
                    if (!casActive || attemptSignal.signal.aborted || cancelHub.aborted || liveRun?.phase !== 'running' || !ownsReceipt || !generationLive) {
                      throw new RepoPreconditionError(
                        'CAS_HANDLE_REVOKED',
                        `CAS handle for effect "${nodeId}" attempt "${attemptId}" is no longer live (settled, timed out, cancelled or superseded): no ref was written`,
                      );
                    }
                  };
                  let effRes;
                  try {
                    effRes = await runAttempt(signal => executeEffect({
                      runId,
                      nodeId,
                      attemptId,
                      ordinal,
                      operationId: node.operationId,
                      effect: node.effect,
                      sideEffectKey,
                      requestDigest,
                      config: node.config || {},
                      timeoutMs: node.timeoutMs,
                      signal,
                      // Control 2: the approved observation and a commit handle that can ONLY advance that exact ref
                      // from that exact SHA (expected-old-value CAS); absent for read-only effects.
                      ...(repoPrecondition ? {
                        repoPrecondition: { repoDir: repoPrecondition.repoDir, targetRef: repoPrecondition.targetRef, expectedHeadSha: repoPrecondition.expectedHeadSha },
                        // The handle is bound to the PERSISTED binding (the repository this effect was first pinned
                        // to) and to this attempt: it pins `.git` by descriptor and re-checks the attempt fence,
                        // the reservation and the claim generation inside the lock, immediately before writing.
                        casUpdateRef: (newSha, reason) => casUpdateRef({
                          repoDir: repoIdentity.repoDir, targetRef: repoPrecondition.targetRef,
                          expectedOldSha: repoPrecondition.expectedHeadSha, newSha, reason: reason ?? null,
                          repoIdentity, authorize: authorizeCas,
                        }),
                      } : {}),
                    }));
                  } catch (effErr) {
                    // A simulated process death between dispatch and commit: nothing is reconciled, the claim stays
                    // exactly as a real crash would leave it (`reserved`), and the failure is not classified.
                    if (effErr?.simulatedCrash === true) {
                      finishAttempt('failed', { ...attemptRef, errorCode: 'SIMULATED_CRASH' });
                      throw effErr;
                    }
                    const provenAbsent = effErr?.dispatchProvenAbsent === true;
                    if (provenAbsent && !freshReservation) {
                      // Refused before any child existed — but THIS attempt dispatched over an unresolved claim an
                      // EARLIER attempt left behind. A refusal on attempt two proves nothing about attempt one:
                      // the prior claim is preserved untouched for reconciliation and nothing is downgraded.
                      finishAttempt('failed', { ...attemptRef, errorCode: 'EFFECT_OUTCOME_UNKNOWN' });
                      throw new LoopError(
                        'EFFECT_OUTCOME_UNKNOWN',
                        `Effect "${nodeId}" retry was refused before dispatch (${effErr.message}) but an earlier attempt of this key has an unresolved ${loopStore.getEffectReceipt(sideEffectKey)?.status} claim`,
                        { statusCode: 409 },
                      );
                    }
                    if (provenAbsent) {
                      // Refused before any child existed, for any effect class: release the claim (only while it is
                      // still this request's `reserved` row) so a corrected retry is admitted.
                      loopStore.updateEffectReceipt(sideEffectKey, 'absent', { error: effErr.message }, { ...owner, status: 'reserved' });
                      finishAttempt('failed', { ...attemptRef, errorCode: node.effect === 'single-send' ? 'EFFECT_ABSENT' : (effErr.code || 'EFFECT_ABSENT') });
                      throw effErr;
                    }
                    if (node.effect === 'idempotency-key') {
                      // The stable key carries the retry: whatever happened, the claim stays `reserved` for the
                      // same-key replay and the adapter's receiver-side deduplication.
                      finishAttempt('failed', { ...attemptRef, errorCode: effErr?.simulatedCrashBeforeReceipt ? 'CRASH_BEFORE_RECEIPT' : (effErr.code || 'EFFECT_FAILED') });
                      throw effErr;
                    }
                    // Anything else happened AFTER a process existed (or cannot be proven not to have): a child killed by
                    // a signal, a node timeout, an abort, a spawn the adapter could not confirm — or the engine losing
                    // the timeout race before the adapter reported at all. `absent` is reserved for the proven
                    // pre-spawn refusal above; a read-only child that started is no more provably effect-free than
                    // any other, so its claim becomes `ambiguous` (only while it is still this request's `reserved`
                    // row), retries stop, and the scheduler stays blocked until an operator reconciles it.
                    failClaim(
                      'EFFECT_OUTCOME_UNKNOWN',
                      `${node.effect === 'single-send' ? 'Single-send' : node.effect} effect "${nodeId}" outcome unknown: ${effErr.message}`,
                      'ambiguous',
                    );
                  }

                  // The effect returned: commit the response ONCE, only while the row is still this request's
                  // `reserved` one. Everything after a successful commit is durable replay — no later failure
                  // (artifact write, attempt completion, selection) may touch the committed receipt.
                  if (!loopStore.updateEffectReceipt(sideEffectKey, 'committed', effRes ?? { ok: true }, { ...owner, status: 'reserved' })) {
                    failClaim('EFFECT_RECEIPT_CONFLICT', `Effect "${nodeId}" receipt ${sideEffectKey} was no longer reserved by this request at commit`);
                  }
                  const outRef = loopStore.writeArtifactBytes(
                    (node.outputs?.[0]?.path) || `${nodeId}-result.json`,
                    Buffer.from(JSON.stringify(effRes ?? { ok: true }), 'utf8')
                  );
                  finishAttempt('succeeded', { ...attemptRef, outputs: [outRef] });
                  selectAttemptFenced(runId, nodeId, attemptId, claimGen);
                  return;
                }
              } catch (attemptErr) {
                // PR2 hoisted cleanup: this attempt did NOT hand its worktree to integration, so discard it
                // now — before any retry — whether it errored, timed out, was cancelled, or deferred its route.
                if (worktreeObj && !worktreeRetained) {
                  const orphan = worktreeObj;
                  worktreeObj = null;
                  if (projectDir && discardSubtaskWorktree) {
                    try { discardSubtaskWorktree({ projectDir, worktreePath: orphan.worktreePath, subtaskBranch: orphan.subtaskBranch }); } catch {}
                  }
                }
                if (attemptErr instanceof LoopRouteDeferredError) {
                  finishAttempt('deferred', { errorCode: attemptErr.code });
                  throw attemptErr;
                }
                lastErr = attemptErr;
                const postSnap = loopStore.getRun(runId);
                const att = (postSnap.nodeAttempts?.[nodeId] || []).find(a => a.attemptId === attemptId);
                if (att && !att.terminalStatus) {
                  const errorCode = attemptErr.code || 'EXECUTION_ERROR';
                  const evictionReason = errorCode === 'POOL_EVICTED' || errorCode === 'pool_eviction_tripped'
                    ? errorCode : classifyExitSignal(attemptErr).isExit143 ? 'exit_143' : null;
                  const terminal = (errorCode === 'RUN_CANCELLED' || cancelHub.aborted || postSnap.phase !== 'running') ? 'fenced' : 'failed';
                  if (terminal === 'failed' && errorCode === 'EXECUTION_ERROR' && (node.kind === 'agent' || node.kind === 'check' || node.kind === 'verify')) {
                    log.warn('Loop attempt failed: EXECUTION_ERROR', {
                      errorCode,
                      loopId: manifest.loopId,
                      runId,
                      nodeId,
                      attemptId,
                      kind: node.kind,
                      agentId: att.assignment?.agentId ?? postSnap.pin?.modelQuantRecord?.[nodeId]?.agentId ?? null,
                      exitCode: boundedProcessExitCode(attemptErr),
                      detail: sanitizedAttemptDetail(attemptErr),
                    });
                  }
                  finishAttempt(terminal, { errorCode, ...(evictionReason ? { evictionReason } : {}) });
                }

                const nonRetryable = new Set([
                  'FAN_IN_SHORTFALL',
                  'INDEPENDENCE_UNAVAILABLE',
                  'SAME_PROVIDER_TRIAGE',
                  'CHECKER_REJECTED',
                  'PERSONA_TAMPERED',
                  'REVIEW_SHA_MISMATCH',
                  'ANCHOR_ASSERTION_FAILED',
                  'ANCHOR_INDETERMINATE',
                  'ANCHOR_DIGEST_MISMATCH',
                  'ANCHOR_RUNNER_INVALID',
                  'ANCHOR_RECEIPT_MISSING',
                  'ANCHOR_RECEIPT_UNBOUND',
                  'CHECKER_REPORT_MISMATCH',
                  'EFFECT_OUTCOME_UNKNOWN',
                  'EFFECT_RECEIPT_MISMATCH',
                  'REPO_PRECONDITION_MISSING',
                  'REPO_PRECONDITION_INVALID',
                  'REPO_HEAD_DRIFT',
                  'REPO_IDENTITY_MISMATCH',
                  'SIMULATED_CRASH',
                  'UNDECLARED_WRITE',
                  'SYMLINK_ESCAPE',
                  'PATH_ESCAPE',
                  'PIN_VIOLATED',
                  'INTEGRATION_CONFLICT',
                  'STALE_SOURCE_SHA',
                  'SIMULATED_CRASH_POST_MERGE',
                  'CANCELLED',
                  'DIGEST_MISMATCH',
                ]);
                if (nonRetryable.has(attemptErr.code) || ordinal === 2) {
                  throw attemptErr;
                }
              } finally {
                attemptSignal.dispose();
                casActive = false;
              }
            }
            throw lastErr;
          };

          let batchFirstErr = null;
          const results = await Promise.allSettled(ready.map(async (id) => {
            try {
              await executeSingleNode(id);
              completedNodes.add(id);
            } catch (e) {
              // PR2: only a GENUINE node failure trips the sibling batch-failure hub. Once the user-cancel
              // hub has fired, every error is a consequence of the cancel — never a batch failure.
              if (!(e instanceof LoopRouteDeferredError) && !cancelHub.aborted && !batchFirstErr) {
                batchFirstErr = e;
                batchFailHub.abort(e);
              }
              throw e;
            }
          }));

          // PR2: a cancel (own signal or durable phase) always terminalizes as cancelled BEFORE any batch error is classified.
          if (cancelHub.aborted || loopStore.getRun(runId).phase !== 'running') {
            return terminalize('cancelled', 'CANCELLED');
          }

          const rejected = results.find(r => r.status === 'rejected');
          if (rejected) {
            throw batchFirstErr || rejected.reason;
          }
        }

        if (pendingGitWorktrees.size > 0) {
          await flushPendingGitWorktrees([...pendingGitWorktrees.keys()], null);
        }

        // ── PR2 promotion fence: final cancellation check BEFORE any verification verdict or live-ref promotion ──
        const finalSnap = loopStore.getRun(runId);
        if (cancelHub.aborted || finalSnap.phase !== 'running') {
          return terminalize('cancelled', 'CANCELLED');
        }

        const declaredAnchors = manifest.anchors || [];
        const finalSha = resolveEffectiveSourceSha(finalSnap);
        if (declaredAnchors.length > 0) {
          // Canonical selected-anchor set: identical to the set approveLoopRun and the UI summary hash.
          const passedAnchorIds = new Set(
            selectRunAnchors(finalSnap).filter(a => a.outcome === 'passed').map(a => a.anchorId)
          );
          for (const spec of declaredAnchors) {
            if (!passedAnchorIds.has(spec.anchorId)) {
              return terminalize('flagged', 'MISSING_ANCHOR_PROOF');
            }
          }
          // PR2 proof integrity: every selected Anchor / designated checker proof must bind to the FINAL source
          // SHA — a proof from an earlier SHA (before a later Git batch was staged) can never pass verification.
          try {
            validateFinalProofBinding(finalSnap, { finalSha, manifest });
          } catch (bindErr) {
            return terminalize('flagged', bindErr.code);
          }
        }

        // ── PR2: the live destination ref advances ONLY now — verification passed and the run was not cancelled ──
        await promoteStagedRun(runId, {
          projectDir,
          checkFence: () => !cancelHub.aborted && !batchFailHub.aborted && loopStore.getRun(runId)?.phase === 'running',
        });

        if (declaredAnchors.length === 0) {
          return terminalize('completed_unverified', 'NO_ANCHORS_DECLARED');
        }

        if (manifest.evidence?.mode === 'pr') {
          return cleanupTerminalRun(loopStore.updateRunAtomic(runId, (r) => {
            if (cancelHub.aborted || r.phase !== 'running') {
              r.phase = 'terminal'; r.verdict = 'cancelled'; r.reasonCode = 'CANCELLED';
              r.provenance.endedAt = new Date().toISOString();
              return r;
            }
            r.phase = 'awaiting_approval';
            r.provenance.executionEndedAt = new Date().toISOString();
            r.verdict = null;
            r.reasonCode = null;
            return r;
          }));
        }

        // Non-PR evidence still needs its mandatory independent check: the designated checker's durable review
        // must be bound to the SELECTED, succeeded checker attempt in a recorded session.
        const evidenceCheckerId = manifest.evidence?.checkerNodeId ?? null;
        if (evidenceCheckerId) {
          const review = finalSnap._checkerReview;
          const selected = (finalSnap.nodeAttempts?.[evidenceCheckerId] || []).find(a => a.attemptId === finalSnap.selectedAttempts?.[evidenceCheckerId]) || null;
          const bound = review && review.nodeId === evidenceCheckerId && review.attemptId === selected?.attemptId
            && typeof review.sessionId === 'string' && review.sessionId.trim().length > 0 && selected.terminalStatus === 'succeeded';
          if (!bound) return terminalize('flagged', 'EVIDENCE_INCOMPLETE');
        }

        return terminalize('passed', null);
      } catch (err) {
        if (err.code === 'SIMULATED_CRASH_POST_MERGE' || err.code === 'SIMULATED_CRASH') {
          throw err;
        }
        const routeDeferred = err instanceof LoopRouteDeferredError;
        if (routeDeferred && loopStore.getRun(runId).phase === 'running') {
          return loopStore.updateRunAtomic(runId, (r) => {
            if (r.phase === 'running') {
              r.phase = 'queued';
              r.reasonCode = err.code;
            }
            return r;
          });
        }
        // PR2: cancellation wins over every error classification — observed via the local cancel hub OR the
        // durable phase fence (cross-process) — so a user cancel is never recorded as flagged/failed.
        if (cancelHub.aborted || loopStore.getRun(runId).phase !== 'running' || err.code === 'CANCELLED' || routeDeferred) {
          return terminalize('cancelled', 'CANCELLED');
        }
        const definitiveFailCodes = new Set([
          'ANCHOR_ASSERTION_FAILED',
          'CHECKER_REJECTED',
          'SAME_PROVIDER_TRIAGE',
          'INTEGRATION_CONFLICT',
          'UNDECLARED_WRITE',
          'SYMLINK_ESCAPE',
          'PATH_ESCAPE',
        ]);
        if (definitiveFailCodes.has(err.code)) {
          return terminalize('failed', err.code);
        }
        return terminalize('flagged', err.code || 'RETRY_EXHAUSTED');
      }
        } finally {
          cleanupExecutionResources();
          // The run is durably parked before the hook runs, so an interrupted hook is recoverable by a rescan.
          if (preLoopSucceeded && typeof onRunAwaitingApproval === 'function') {
            try {
              const parked = loopStore.getRun(runId);
              if (parked?.phase === 'awaiting_approval') await onRunAwaitingApproval(parked);
            } catch {}
          }
        }
      })();

      activeRunPromises.set(runId, runPromise);
      // The awaiting-approval hook may finalize the run (policy grant) after this promise's value was chosen:
      // an awaited caller gets the settled run, exactly as storage now holds it.
      const settled = await runPromise;
      const stored = loopStore.getRun(runId);
      return stored && settled && stored.phase !== settled.phase ? stored : settled;
    } finally {
      cleanupExecutionResources();
    }
  }

  /**
   * Cancel a run durably and cleanly.
   *  - Locally executing run: abort its cancel hub, wait for the owner to quiesce (it discards worktrees and
   *    the run-private staging ref itself), then finalize.
   *  - Owned by a LIVE remote process (no local promise): leave phase='cancelling' so the remote owner
   *    observes phase !== 'running' at its next fence / cancel poll and finalizes cleanly.
   *  - Unowned (queued, awaiting approval, or orphaned by a dead owner): finalize immediately.
   */
  async function cancelRun(runId) {
    if (!loopStore.getRun(runId)) throw new LoopError('RUN_NOT_FOUND', `Run "${runId}" not found`, { statusCode: 404 });
    const localPromise = activeRunPromises.get(runId) || null;
    let ownedByLiveRemote = false;
    let alreadyTerminal = null;

    // Read phase, promotion claim, and remote execution_owner INSIDE the atomic immediate transaction (zero TOCTOU).
    loopStore.updateRunAtomic(runId, (r) => {
      if (r.phase === 'terminal') {
        alreadyTerminal = r;
        return r;
      }
      if (r._promotionClaimed) {
        throw new LoopError('PROMOTION_IN_PROGRESS', `Run "${runId}" is actively promoting Git changes and cannot be cancelled mid-CAS`, { statusCode: 409 });
      }
      if (r.phase === 'finalizing') {
        throw new LoopError('FINALIZATION_IN_PROGRESS', `Run "${runId}" is actively finalizing approval/evidence and cannot be cancelled`, { statusCode: 409 });
      }
      if (!localPromise && r.phase !== 'queued' && r.phase !== 'awaiting_approval') {
        const owner = resolveExecutionOwner(runId);
        ownedByLiveRemote = Boolean(owner)
          && (typeof loopStore.isExecutionOwnerAlive === 'function' ? loopStore.isExecutionOwnerAlive(owner) : true);
      }
      r.phase = 'cancelling';
      return r;
    });
    if (alreadyTerminal) return alreadyTerminal;

    const cancelHub = activeCancelHubs.get(runId);
    if (cancelHub) cancelHub.abort(cancelledError(`Run "${runId}" cancelled`));

    if (localPromise) {
      try { await localPromise; } catch {}
      return finalizeCancelledRun(runId);
    }
    if (ownedByLiveRemote) {
      return loopStore.getRun(runId);
    }
    return finalizeCancelledRun(runId);
  }

  async function finalizeCancelledRun(runId) {
    let flipped = false;
    const finalRun = loopStore.updateRunAtomic(runId, (r) => {
      if (r._promotionClaimed) {
        throw new LoopError('PROMOTION_IN_PROGRESS', `Run "${runId}" is actively promoting Git changes and cannot be cancelled mid-CAS`, { statusCode: 409 });
      }
      if (r.phase === 'finalizing') {
        throw new LoopError('FINALIZATION_IN_PROGRESS', `Run "${runId}" is actively finalizing approval/evidence and cannot be cancelled`, { statusCode: 409 });
      }
      if (r.phase !== 'terminal') {
        r.phase = 'terminal';
        r.verdict = 'cancelled';
        r.reasonCode = 'CANCELLED';
        r.provenance.endedAt = new Date().toISOString();
        flipped = true;
      }
      return r;
    });
    if (flipped && finalRun.provenance?.source?.stagedRef) {
      await releaseRunStagingRefLocked(
        runId,
        (typeof resolveRunContext === 'function' ? resolveRunContext(finalRun) : null)?.projectDir ?? null,
      );
    }
    return finalRun;
  }

  return {
    publish,
    startRun,
    executeRun,
    isRunAdmitted,
    cancelRun,
    selectAttemptFenced,
    integrateGitGroup,
    promoteStagedRun,
  };
}
