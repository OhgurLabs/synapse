/**
 * Configurable Cross-Ecosystem Swarm Coordinator & Serialized Store.
 *
 * Single source of truth shared by BOTH REST (/api/swarms/*) and MCP (swarm.*)
 * so REST and MCP never diverge on CAS fencing, hop budgets, or RBAC.
 *
 * Hardened v1 invariants (4-model council + Sol 6.2 & GLM 5.4 cross-audit):
 *  1. Monotonic fencing `generation` + positive lease TTL on every slice; renewals
 *     require matching integer `expectedGeneration` and preserve generation; expired
 *     owners must renew before handoff/complete; stale writers are fenced on reclaim.
 *  2. Atomic hop budget shared per swarm, decremented before peer wakeups and
 *     handoffs; hitting 0 fails closed (409) without stranding a slice ownerless;
 *     only an operator may refill hops; global `enabled: false` kill-switch overrides
 *     project config and halts active mutations/wakeups immediately.
 *  3. Credential-derived `actor` & resolved role (never defaults to operator;
 *     `viewer` denied all mutations) + strict `scopedProjectId` isolation +
 *     fail-closed per-swarm ACL on reads and writes + canonical recipient casing +
 *     no self-handoff + no speaker spoofing by non-operators.
 *  4. Own-key bounded `opLog` keyed by (actor, op, opId) with argument-fingerprint
 *     conflict detection (409) + crash-durable fsync+rename persistence (fails closed
 *     on corrupt store) + acknowledged transactional wakeup outbox with startup drain.
 *  5. Optional slice DAG (`dependsOn` / `quorumFrom`), blind write-only visibility,
 *     immutable completion verdicts, and reusable graph templates. Dependency and
 *     quorum gates fail closed: `ready` and claims require a reached quorum unless
 *     `requireQuorum` is false, and only an operator may claim an unreached quorum
 *     with `allowUnreachedQuorum`. Active blind-slice owners cannot read the board,
 *     peer verdicts/summaries/quorum tallies (status and list), or mention-wakeup
 *     previews. Only `role === 'operator'` bypasses blind board reads.
 */

import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync,
  readFileSync, renameSync, writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { assertSafeId, assertSafeProjectId } from '../safe-id.js';
import { principalAllowsProject, principalIsUnscoped } from './policy.js';

export class SwarmError extends Error {
  constructor(message, { status = 400, code = 'SWARM_ERROR', details = null } = {}) {
    super(message);
    this.name = 'SwarmError';
    this.status = status;
    this.code = code;
    if (details !== null) this.details = details;
  }
}

export const DEFAULT_SWARM_CONFIG = Object.freeze({
  enabled: true,
  maxSwarmHops: 12,
  maxMentionsPerPost: 3,
  maxActiveSwarmsPerProject: 3,
  defaultLeaseSec: 600,
  wakeMentionedPeers: true,
  injectDiscoveryEnv: true,
  allowExternalMcpPeers: true,
});

const VALID_SWARM_STATUSES = new Set(['active', 'paused', 'completed', 'cancelled']);
const ALLOWED_GLOBAL_KEYS = new Set(Object.keys(DEFAULT_SWARM_CONFIG));
const ALLOWED_PROJECT_KEYS = new Set([
  'enabled', 'maxSwarmHops', 'maxMentionsPerPost', 'maxActiveSwarmsPerProject',
  'defaultLeaseSec', 'wakeMentionedPeers', 'injectDiscoveryEnv',
  'allowExternalMcpPeers', 'externalPeers', 'autoInjectAgentsMd',
]);
const MAX_OPLOG_PER_SLICE = 64;
const MAX_BOARD_HISTORY = 500;
const MAX_DELIVERED_WAKEUPS_RETAINED = 200;
const MAX_BOARD_POST_CHARS = 16384;
const MAX_VERDICT_CHARS = 128;
const MAX_ROLE_TYPE_CHARS = 64;
const MAX_STAGE_STRING_CHARS = 64;
const VALID_SLICE_VISIBILITY = new Set(['board', 'blind']);
const RESERVED_SLICE_IDS = new Set(['__proto__', 'constructor', 'prototype']);

function assertSliceId(id) {
  const sid = assertSafeId(id, 'sliceId');
  if (RESERVED_SLICE_IDS.has(sid)) {
    throw new SwarmError(`Slice id "${sid}" is reserved`, {
      status: 400,
      code: 'INVALID_SLICE_ID',
      details: { sliceId: sid },
    });
  }
  return sid;
}

function asNullProtoMap(obj) {
  const out = Object.create(null);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const key of Object.getOwnPropertyNames(obj)) out[key] = obj[key];
  return out;
}

function serializeQuorumCounts(tally) {
  const internal = Object.create(null);
  for (const key of [...tally.keys()].sort()) internal[key] = tally.get(key);
  const counts = {};
  for (const key of Object.keys(internal)) {
    Object.defineProperty(counts, key, {
      value: internal[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return counts;
}

function coerceCompletionText(raw, field, max) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new SwarmError(`${field} must be a string`, {
      status: 400,
      code: 'INVALID_COMPLETION',
      details: { field },
    });
  }
  return raw.slice(0, max);
}

function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const payload = Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8');
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, payload, 0, payload.length, 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, filePath);
}

function readJsonStrict(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  const raw = readFileSync(filePath, 'utf8');
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('root must be a JSON object');
    }
    return parsed;
  } catch (err) {
    throw new SwarmError(`Corrupt swarm store at ${filePath}: ${err.message}`, {
      status: 500,
      code: 'SWARM_STORE_CORRUPT',
    });
  }
}

function isOperator(identity) {
  const r = identity?.role;
  return r === 'operator' || r === 'admin';
}

function assertPeerWriteRole(identity) {
  const r = identity?.role;
  if (r === 'admin' || r === 'operator' || r === 'reviewer' || r === 'agent' || r === 'agent_operator') {
    return;
  }
  throw new SwarmError(`Forbidden: role "${r || 'none'}" cannot mutate swarms`, {
    status: 403,
    code: 'FORBIDDEN_ROLE',
  });
}

function validateConfigPatch(patch, allowedKeys) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new SwarmError('Config payload must be a JSON object', { status: 400, code: 'INVALID_CONFIG' });
  }
  const clean = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!allowedKeys.has(k)) {
      throw new SwarmError(`Unknown swarm config field: ${k}`, { status: 400, code: 'INVALID_CONFIG' });
    }
    if (['enabled', 'wakeMentionedPeers', 'injectDiscoveryEnv', 'allowExternalMcpPeers', 'autoInjectAgentsMd'].includes(k)) {
      if (typeof v !== 'boolean') throw new SwarmError(`${k} must be a boolean`, { status: 400, code: 'INVALID_CONFIG' });
      clean[k] = v;
    } else if (k === 'defaultLeaseSec') {
      if (!Number.isInteger(v) || v < 30 || v > 86400) {
        throw new SwarmError('defaultLeaseSec must be an integer between 30 and 86400', { status: 400, code: 'INVALID_CONFIG' });
      }
      clean[k] = v;
    } else if (['maxSwarmHops', 'maxMentionsPerPost', 'maxActiveSwarmsPerProject'].includes(k)) {
      if (!Number.isInteger(v) || v < 0 || v > 1000) {
        throw new SwarmError(`${k} must be an integer between 0 and 1000`, { status: 400, code: 'INVALID_CONFIG' });
      }
      clean[k] = v;
    } else if (k === 'externalPeers') {
      if (!Array.isArray(v) || v.length > 64 || v.some(x => typeof x !== 'string' || !x.trim() || x.trim().length > 64)) {
        throw new SwarmError('externalPeers must be an array of up to 64 non-empty strings (max 64 chars)', { status: 400, code: 'INVALID_CONFIG' });
      }
      clean[k] = [...new Set(v.map(x => x.trim()))];
    }
  }
  return clean;
}

function extractMentions(text) {
  const found = new Set();
  const re = /(?:^|[\s(,])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,47})\b/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    found.add(m[1].toLowerCase());
  }
  return [...found];
}

function normalizeRoster(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return [...new Set(raw.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()).slice(0, 64))];
  if (typeof raw === 'object' && Array.isArray(raw.agents)) {
    return [...new Set(raw.agents.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()).slice(0, 64))];
  }
  return [];
}

function opFingerprint(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

function checkOpReplay(slice, actor, op, opId, fingerprint) {
  if (!opId) return null;
  const log = slice.opLog;
  if (!log || typeof log !== 'object') return null;
  const key = `${actor.toLowerCase()}:${op}:${opId}`;
  if (!Object.hasOwn(log, key)) return null;
  const entry = log[key];
  if (entry.fingerprint && entry.fingerprint !== fingerprint) {
    throw new SwarmError(`opId "${opId}" already used with different arguments`, {
      status: 409,
      code: 'IDEMPOTENCY_CONFLICT',
    });
  }
  return { ...entry.result, idempotentReplay: true };
}

function recordOpReplay(slice, actor, op, opId, fingerprint, result) {
  if (!opId) return;
  if (!slice.opLog || typeof slice.opLog !== 'object') slice.opLog = Object.create(null);
  const key = `${actor.toLowerCase()}:${op}:${opId}`;
  slice.opLog[key] = { fingerprint, result };
  const keys = Object.keys(slice.opLog);
  if (keys.length > MAX_OPLOG_PER_SLICE) {
    for (const oldKey of keys.slice(0, keys.length - MAX_OPLOG_PER_SLICE)) {
      delete slice.opLog[oldKey];
    }
  }
}
function unmetDependencyIds(swarm, slice) {
  const deps = Array.isArray(slice?.dependsOn) ? slice.dependsOn : [];
  const slices = swarm?.slices || {};
  const unmet = [];
  for (const id of deps) {
    const dep = Object.hasOwn(slices, id) ? slices[id] : null;
    if (!dep || dep.state !== 'completed') unmet.push(id);
  }
  return unmet;
}

function computeQuorum(swarm, slice) {
  const ballots = Array.isArray(slice?.quorumFrom) ? slice.quorumFrom : [];
  if (ballots.length === 0) return null;
  const threshold = Number.isInteger(slice.quorumThreshold)
    ? slice.quorumThreshold
    : Math.ceil(ballots.length / 2);
  const tally = new Map();
  const slicesForVerdict = new Map();
  let completedBallots = 0;
  const slices = swarm?.slices || {};
  for (const id of ballots) {
    const ballot = Object.hasOwn(slices, id) ? slices[id] : null;
    if (!ballot || ballot.state !== 'completed') continue;
    completedBallots += 1;
    const verdict = typeof ballot.verdict === 'string' ? ballot.verdict.trim() : '';
    if (!verdict) continue;
    tally.set(verdict, (tally.get(verdict) || 0) + 1);
    if (!slicesForVerdict.has(verdict)) slicesForVerdict.set(verdict, []);
    slicesForVerdict.get(verdict).push(id);
  }
  const counts = serializeQuorumCounts(tally);
  const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = ranked[0] || null;
  const secondCount = ranked[1] ? ranked[1][1] : 0;
  const allCompleted = completedBallots === ballots.length;
  const winner = allCompleted && top && top[0] && top[1] >= threshold && top[1] > secondCount
    ? top[0]
    : null;
  return {
    counts,
    totalBallots: ballots.length,
    completedBallots,
    threshold,
    reached: winner !== null,
    winner,
    winningSlices: winner ? [...slicesForVerdict.get(winner)] : [],
  };
}

function serializeSlice(swarm, slice, ts) {
  const unmetDependencies = unmetDependencyIds(swarm, slice);
  const hasQuorum = Array.isArray(slice.quorumFrom) && slice.quorumFrom.length > 0;
  const requireQuorum = hasQuorum && slice.requireQuorum !== false;
  const quorum = hasQuorum ? computeQuorum(swarm, slice) : null;
  const ready = unmetDependencies.length === 0 && (!requireQuorum || quorum.reached === true);
  const serialized = {
    id: slice.id,
    title: slice.title,
    files: slice.files || [],
    dependsOn: Array.isArray(slice.dependsOn) ? [...slice.dependsOn] : [],
    visibility: slice.visibility === 'blind' ? 'blind' : 'board',
    stage: slice.stage ?? null,
    roleType: slice.roleType ?? null,
    state: slice.state,
    owner: slice.owner,
    generation: slice.generation,
    leaseExpiresAt: slice.leaseExpiresAt,
    leaseExpired: Boolean(slice.state === 'claimed' && slice.leaseExpiresAt && Date.parse(slice.leaseExpiresAt) <= ts),
    summary: slice.summary || null,
    artifactRef: slice.artifactRef || null,
    verification: slice.verification || null,
    verdict: typeof slice.verdict === 'string' && slice.verdict ? slice.verdict : null,
    ready,
    unmetDependencies,
    updatedAt: slice.updatedAt,
  };
  if (hasQuorum) {
    serialized.quorumFrom = [...slice.quorumFrom];
    serialized.quorumThreshold = Number.isInteger(slice.quorumThreshold)
      ? slice.quorumThreshold
      : Math.ceil(slice.quorumFrom.length / 2);
    serialized.requireQuorum = slice.requireQuorum !== false;
    serialized.quorum = quorum;
  }
  return serialized;
}

function normalizeSliceRefList(raw, field, ownerId, idSet) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new SwarmError(`${field} must be an array of slice IDs`, {
      status: 400,
      code: 'INVALID_SLICE',
      details: { sliceId: ownerId, field },
    });
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new SwarmError(`${field} entries must be non-empty slice ID strings`, {
        status: 400,
        code: 'INVALID_SLICE',
        details: { sliceId: ownerId, field },
      });
    }
    const id = item.trim();
    if (id === ownerId) {
      throw new SwarmError(`Slice "${ownerId}" cannot reference itself in ${field}`, {
        status: 400,
        code: 'SWARM_SELF_DEPENDENCY',
        details: { sliceId: ownerId, field },
      });
    }
    if (!idSet.has(id)) {
      throw new SwarmError(`${field} references unknown slice "${id}"`, {
        status: 400,
        code: 'SWARM_UNKNOWN_DEPENDENCY',
        details: { sliceId: ownerId, dependency: id, field },
      });
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function mergeDependsOn(dependsOn, quorumFrom) {
  const out = [...dependsOn];
  const seen = new Set(out);
  for (const id of quorumFrom) {
    if (!seen.has(id)) {
      out.push(id);
      seen.add(id);
    }
  }
  return out;
}

function assertDagAcyclic(ids, depsById) {
  const indegree = new Map();
  const dependents = new Map();
  for (const id of ids) {
    indegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const id of ids) {
    for (const dep of depsById.get(id) || []) {
      if (!indegree.has(dep)) {
        throw new SwarmError(`dependsOn references unknown slice "${dep}"`, {
          status: 400,
          code: 'SWARM_UNKNOWN_DEPENDENCY',
          details: { sliceId: id, dependency: dep },
        });
      }
      indegree.set(id, indegree.get(id) + 1);
      dependents.get(dep).push(id);
    }
  }
  const queue = [];
  for (const [id, deg] of indegree) {
    if (deg === 0) queue.push(id);
  }
  let seen = 0;
  while (queue.length > 0) {
    const id = queue.shift();
    seen += 1;
    for (const child of dependents.get(id)) {
      const next = indegree.get(child) - 1;
      indegree.set(child, next);
      if (next === 0) queue.push(child);
    }
  }
  if (seen !== ids.length) {
    throw new SwarmError('Slice dependency graph contains a cycle', {
      status: 400,
      code: 'SWARM_DAG_CYCLE',
    });
  }
}

function normalizeVisibility(raw, sliceId) {
  if (raw === undefined || raw === null || raw === '') return 'board';
  if (!VALID_SLICE_VISIBILITY.has(raw)) {
    throw new SwarmError(`Slice "${sliceId}" visibility must be "board" or "blind"`, {
      status: 400,
      code: 'SWARM_INVALID_VISIBILITY',
      details: { sliceId },
    });
  }
  return raw;
}

function normalizeStage(raw, sliceId) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) {
      throw new SwarmError(`Slice "${sliceId}" stage must be an integer or string`, {
        status: 400,
        code: 'INVALID_SLICE',
        details: { sliceId },
      });
    }
    return raw;
  }
  if (typeof raw === 'string') {
    const stage = raw.trim();
    if (!stage) return null;
    if (stage.length > MAX_STAGE_STRING_CHARS) {
      throw new SwarmError(`Slice "${sliceId}" stage string is too long`, {
        status: 400,
        code: 'INVALID_SLICE',
        details: { sliceId },
      });
    }
    return stage;
  }
  throw new SwarmError(`Slice "${sliceId}" stage must be an integer or string`, {
    status: 400,
    code: 'INVALID_SLICE',
    details: { sliceId },
  });
}

function normalizeRoleType(raw, sliceId) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new SwarmError(`Slice "${sliceId}" roleType must be a short string`, {
      status: 400,
      code: 'INVALID_SLICE',
      details: { sliceId },
    });
  }
  const roleType = raw.trim();
  if (!roleType) return null;
  if (roleType.length > MAX_ROLE_TYPE_CHARS) {
    throw new SwarmError(`Slice "${sliceId}" roleType must be a short string`, {
      status: 400,
      code: 'INVALID_SLICE',
      details: { sliceId },
    });
  }
  return roleType;
}

function resolveQuorumThreshold(raw, quorumFrom, sliceId) {
  if (quorumFrom.length === 0) {
    if (raw !== undefined && raw !== null) {
      throw new SwarmError(`Slice "${sliceId}" quorumThreshold requires quorumFrom`, {
        status: 400,
        code: 'SWARM_INVALID_QUORUM',
        details: { sliceId },
      });
    }
    return null;
  }
  if (raw === undefined || raw === null) return Math.ceil(quorumFrom.length / 2);
  if (!Number.isInteger(raw) || raw < 1 || raw > quorumFrom.length) {
    throw new SwarmError(`Slice "${sliceId}" quorumThreshold must be a positive integer <= quorumFrom.length (${quorumFrom.length})`, {
      status: 400,
      code: 'SWARM_INVALID_QUORUM',
      details: { sliceId, quorumFrom: quorumFrom.length },
    });
  }
  return raw;
}

function normalizeRequireQuorum(raw, sliceId) {
  if (raw === undefined || raw === null) return true;
  if (typeof raw !== 'boolean') {
    throw new SwarmError(`Slice "${sliceId}" requireQuorum must be a boolean`, {
      status: 400,
      code: 'SWARM_INVALID_QUORUM',
      details: { sliceId },
    });
  }
  return raw;
}

function normalizeVerdict(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new SwarmError('verdict must be a string', { status: 400, code: 'INVALID_VERDICT' });
  }
  const verdict = raw.trim();
  if (!verdict) return null;
  if (verdict.length > MAX_VERDICT_CHARS) {
    throw new SwarmError(`verdict must be at most ${MAX_VERDICT_CHARS} characters`, {
      status: 400,
      code: 'INVALID_VERDICT',
    });
  }
  return verdict;
}

function freezeSlice(slice) {
  if (slice.dependsOn) Object.freeze(slice.dependsOn);
  if (slice.quorumFrom) Object.freeze(slice.quorumFrom);
  if (slice.files) Object.freeze(slice.files);
  return Object.freeze(slice);
}

function freezeTemplate(tpl) {
  for (const slice of tpl.slices) freezeSlice(slice);
  Object.freeze(tpl.slices);
  return Object.freeze(tpl);
}

function buildDiagnosticDagSlices() {
  const facts = Array.from({ length: 8 }, (_, i) => ({
    id: `fact-${i + 1}`,
    title: `Stage-1 fact ${i + 1}`,
    visibility: 'blind',
    stage: 1,
    roleType: 'fact',
    dependsOn: [],
    files: [],
  }));
  const factIds = facts.map(s => s.id);
  const stage2 = [
    ['steelman-1', 'steelman', 'Stage-2 steelman 1'],
    ['steelman-2', 'steelman', 'Stage-2 steelman 2'],
    ['auditor-1', 'auditor', 'Stage-2 auditor 1'],
    ['auditor-2', 'auditor', 'Stage-2 auditor 2'],
  ].map(([id, roleType, title]) => ({
    id,
    title,
    visibility: 'board',
    stage: 2,
    roleType,
    dependsOn: [...factIds],
    files: [],
  }));
  const stage2Ids = stage2.map(s => s.id);
  const stage3 = [1, 2].map(n => ({
    id: `soundness-${n}`,
    title: `Stage-3 soundness ${n}`,
    visibility: 'board',
    stage: 3,
    roleType: 'soundness',
    dependsOn: [...stage2Ids],
    files: [],
  }));
  const stage3Ids = stage3.map(s => s.id);
  const judges = [1, 2, 3].map(n => ({
    id: `judge-${n}`,
    title: `Stage-4 judge ${n}`,
    visibility: 'blind',
    stage: 4,
    roleType: 'judge',
    dependsOn: [...stage3Ids],
    files: [],
  }));
  const merger = {
    id: 'panel-merger',
    title: 'Stage-5 panel merger',
    visibility: 'board',
    stage: 5,
    roleType: 'merger',
    dependsOn: [],
    quorumFrom: judges.map(s => s.id),
    quorumThreshold: 2,
    files: [],
  };
  return [...facts, ...stage2, ...stage3, ...judges, merger];
}

function buildVerifyDagSlices() {
  return [
    { id: 'plan', title: 'Plan', visibility: 'board', stage: 1, roleType: 'plan', dependsOn: [], files: [] },
    { id: 'build-a', title: 'Build A', visibility: 'board', stage: 2, roleType: 'build', dependsOn: ['plan'], files: [] },
    { id: 'build-b', title: 'Build B', visibility: 'board', stage: 2, roleType: 'build', dependsOn: ['plan'], files: [] },
    { id: 'verify', title: 'Verify', visibility: 'board', stage: 3, roleType: 'verify', dependsOn: ['build-a', 'build-b'], files: [] },
    { id: 'merge', title: 'Merge', visibility: 'board', stage: 4, roleType: 'merge', dependsOn: ['verify'], files: [] },
  ];
}

export const SWARM_TEMPLATES = Object.freeze({
  'diagnostic-dag': freezeTemplate({
    id: 'diagnostic-dag',
    title: 'Diagnostic DAG',
    description: '18-slice diagnostic panel: 8 blind stage-1 fact slices, 4 stage-2 steelman/auditor slices, 2 stage-3 soundness slices, 3 blind stage-4 judge slices, and a stage-5 panel-merger quorum gate (2 of 3).',
    slices: buildDiagnosticDagSlices(),
  }),
  'build-verify-dag': freezeTemplate({
    id: 'build-verify-dag',
    title: 'Build-Verify DAG',
    description: '5-slice pipeline: plan, parallel build-a and build-b, verify, then merge.',
    slices: buildVerifyDagSlices(),
  }),
});

export function listSwarmTemplates() {
  return Object.values(SWARM_TEMPLATES).map(tpl => ({
    id: tpl.id,
    title: tpl.title,
    description: tpl.description,
    sliceCount: tpl.slices.length,
    slices: tpl.slices.map(s => {
      const quorumFrom = Array.isArray(s.quorumFrom) ? [...s.quorumFrom] : [];
      const out = {
        id: s.id,
        title: s.title,
        files: [...(s.files || [])],
        dependsOn: mergeDependsOn([...(s.dependsOn || [])], quorumFrom),
        visibility: s.visibility || 'board',
        stage: s.stage ?? null,
        roleType: s.roleType ?? null,
      };
      if (quorumFrom.length > 0) {
        out.quorumFrom = quorumFrom;
        out.quorumThreshold = s.quorumThreshold ?? Math.ceil(quorumFrom.length / 2);
      }
      return out;
    }),
  }));
}

function resolveTemplateId(payload) {
  if (payload?.template === undefined || payload.template === null || payload.template === '') return null;
  if (typeof payload.template !== 'string' || !payload.template.trim() || !Object.hasOwn(SWARM_TEMPLATES, payload.template.trim())) {
    const label = typeof payload.template === 'string' ? payload.template.trim() : String(payload.template);
    throw new SwarmError(`Unknown swarm template "${label}"`, { status: 400, code: 'SWARM_UNKNOWN_TEMPLATE' });
  }
  return payload.template.trim();
}

function cloneTemplateSlices(tpl) {
  return tpl.slices.map(s => ({
    ...s,
    files: [...(s.files || [])],
    dependsOn: [...(s.dependsOn || [])],
    ...(s.quorumFrom ? { quorumFrom: [...s.quorumFrom] } : {}),
  }));
}

function resolveCreateSlices(payload) {
  const templateId = resolveTemplateId(payload);
  const hasSlices = Array.isArray(payload?.slices) && payload.slices.length > 0;
  if (!hasSlices && templateId) {
    return { templateId, slices: cloneTemplateSlices(SWARM_TEMPLATES[templateId]) };
  }
  return { templateId: null, slices: Array.isArray(payload?.slices) ? payload.slices : [] };
}


export function createSwarmService(deps) {
  const {
    dataDir,
    stateManager,
    getAgents = () => ({}),
    isAgentPaused = () => false,
    onWakeup = null,
    now = () => Date.now(),
  } = deps;

  const configPath = join(dataDir, 'swarm-config.json');
  const storePath = join(dataDir, 'swarms.json');

  let globalConfig = { ...DEFAULT_SWARM_CONFIG, ...readJsonStrict(configPath, {}) };
  let state = readJsonStrict(storePath, { version: 1, swarms: {} });
  if (!state.swarms || typeof state.swarms !== 'object' || Array.isArray(state.swarms)) {
    throw new SwarmError(`Invalid swarm store schema at ${storePath}`, { status: 500, code: 'SWARM_STORE_CORRUPT' });
  }
  for (const swarm of Object.values(state.swarms)) {
    if (swarm && typeof swarm.slices === 'object' && swarm.slices) {
      swarm.slices = asNullProtoMap(swarm.slices);
    }
  }

  function persistConfig() {
    atomicWriteJson(configPath, globalConfig);
  }

  function persistState() {
    atomicWriteJson(storePath, state);
  }

  function requireProject(projectId) {
    const safe = assertSafeProjectId(projectId);
    const proj = stateManager?.getProject?.(safe);
    if (!proj) throw new SwarmError(`Project "${safe}" not found`, { status: 404, code: 'PROJECT_NOT_FOUND' });
    return { projectId: safe, project: proj };
  }

  function enforceProjectScope(identity, projectId) {
    if (identity && !principalAllowsProject(identity, projectId)) {
      throw new SwarmError('Forbidden: credential is scoped to another project', { status: 403, code: 'FORBIDDEN_SCOPE' });
    }
  }

  function effectiveProjectConfig(projectId) {
    const proj = stateManager?.getProject?.(projectId);
    const overrides = (proj && typeof proj.swarmConfig === 'object' && proj.swarmConfig) ? proj.swarmConfig : {};
    const merged = { ...globalConfig, ...overrides };
    if (globalConfig.enabled === false) merged.enabled = false;
    if (globalConfig.allowExternalMcpPeers === false) merged.allowExternalMcpPeers = false;
    return merged;
  }

  function assertSwarmsEnabled(projectId) {
    const cfg = effectiveProjectConfig(projectId);
    if (!cfg.enabled) {
      throw new SwarmError('Swarms are disabled for this project or instance', { status: 409, code: 'SWARMS_DISABLED' });
    }
    return cfg;
  }

  function getSwarmRecord(swarmId, identity) {
    const safeId = assertSafeId(swarmId, 'swarmId');
    const swarm = Object.hasOwn(state.swarms, safeId) ? state.swarms[safeId] : null;
    if (!swarm) throw new SwarmError(`Swarm "${safeId}" not found`, { status: 404, code: 'SWARM_NOT_FOUND' });
    enforceProjectScope(identity, swarm.projectId);
    return swarm;
  }

  function swarmAclSet(swarm) {
    return new Set([...(swarm.roster || []), ...(swarm.externalPeers || [])].map(s => String(s).toLowerCase()));
  }

  function isActorInSwarmAcl(swarm, identity) {
    if (isOperator(identity)) return true;
    const actor = String(identity?.principalId || '').trim().toLowerCase();
    if (!actor) return false;
    const acl = swarmAclSet(swarm);
    return acl.size > 0 && acl.has(actor);
  }

  function assertActorAllowed(swarm, identity, { requireOperator = false, write = true } = {}) {
    if (requireOperator) {
      if (!isOperator(identity)) {
        throw new SwarmError('Forbidden: operator role required', { status: 403, code: 'FORBIDDEN_ROLE' });
      }
      return;
    }
    if (write) assertPeerWriteRole(identity);
    if (isOperator(identity)) return;
    const actor = String(identity?.principalId || '').trim().toLowerCase();
    if (!actor) throw new SwarmError('Authenticated principal required', { status: 401, code: 'UNAUTHENTICATED' });
    const acl = swarmAclSet(swarm);
    if (acl.size === 0 || !acl.has(actor)) {
      throw new SwarmError(`Principal "${identity.principalId}" is not in swarm ACL`, { status: 403, code: 'NOT_IN_SWARM_ACL' });
    }
  }

  function getActorId(identity) {
    const id = String(identity?.principalId || '').trim();
    if (!id) throw new SwarmError('Authenticated principal required', { status: 401, code: 'UNAUTHENTICATED' });
    return id;
  }

  function resolveSpeaker(identity, actor, rawSpeaker) {
    if (isOperator(identity) && rawSpeaker && String(rawSpeaker).trim()) {
      return String(rawSpeaker).trim().slice(0, 64);
    }
    return actor;
  }

  function resolveCanonicalAclMember(swarm, candidate) {
    const lc = String(candidate || '').trim().toLowerCase();
    if (!lc) return null;
    const liveAgents = getAgents() || {};
    const liveKey = Object.keys(liveAgents).find(k => k.toLowerCase() === lc);
    const combined = [...(swarm.roster || []), ...(swarm.externalPeers || [])];
    const aclMatch = combined.find(x => String(x).toLowerCase() === lc);
    if (!aclMatch) return null;
    return liveKey || aclMatch;
  }

  function isSamePrincipal(a, b) {
    return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  }

  function ownsActiveClaimedBlindSlice(swarm, principal) {
    const actor = String(principal || '').trim();
    if (!actor) return false;
    for (const slice of Object.values(swarm.slices || {})) {
      if (slice?.state === 'claimed' && slice.visibility === 'blind' && isSamePrincipal(slice.owner, actor)) {
        return true;
      }
    }
    return false;
  }

  function ownsClaimedBlindSlice(swarm, identity) {
    if (identity?.role === 'operator') return false;
    return ownsActiveClaimedBlindSlice(swarm, identity?.principalId);
  }

  function redactPeerSlice(serialized) {
    return {
      ...serialized,
      summary: null,
      verdict: null,
      verification: null,
      artifactRef: null,
      quorum: null,
    };
  }

  function appendBoardMessage(swarm, { actor, speaker, text, kind = 'message', sliceId = null, mentions = [] }) {
    const seq = (swarm.nextSeq || 1);
    swarm.nextSeq = seq + 1;
    const entry = {
      seq,
      at: new Date(now()).toISOString(),
      actor,
      speaker: speaker || actor,
      kind,
      sliceId,
      mentions,
      text: String(text || '').slice(0, MAX_BOARD_POST_CHARS),
    };
    swarm.board.push(entry);
    if (swarm.board.length > MAX_BOARD_HISTORY) {
      swarm.board.splice(0, swarm.board.length - MAX_BOARD_HISTORY);
    }
    return entry;
  }

  function enqueueWakeups(swarm, targets, seq, actor, text) {
    const cfg = effectiveProjectConfig(swarm.projectId);
    if (!cfg.enabled || !cfg.wakeMentionedPeers) return [];
    const rosterSet = new Set((swarm.roster || []).map(s => String(s).toLowerCase()));
    const proj = stateManager?.getProject?.(swarm.projectId);
    const projRoster = normalizeRoster(proj?.agents);
    const projRosterSet = projRoster.length > 0 ? new Set(projRoster.map(s => s.toLowerCase())) : null;
    const liveAgents = getAgents() || {};
    const queued = [];
    for (const rawTarget of targets) {
      const target = String(rawTarget || '').trim().toLowerCase();
      if (!target || target === 'all' || target === actor.toLowerCase()) continue;
      const agentKey = Object.keys(liveAgents).find(k => k.toLowerCase() === target);
      if (!agentKey) continue;
      if (!rosterSet.has(agentKey.toLowerCase())) continue;
      if (projRosterSet && !projRosterSet.has(agentKey.toLowerCase())) continue;
      const dedupeKey = `${swarm.id}:${agentKey}:${seq}`;
      if (swarm.pendingWakeups.some(w => w.dedupeKey === dedupeKey)) continue;
      const item = {
        id: `wake_${now()}_${randomBytes(3).toString('hex')}`,
        dedupeKey,
        swarmId: swarm.id,
        projectId: swarm.projectId,
        targetAgent: agentKey,
        fromActor: actor,
        seq,
        preview: String(text || '').slice(0, 300),
        createdAt: new Date(now()).toISOString(),
        inflightAt: null,
        deliveredAt: null,
        skippedReason: null,
        attempts: 0,
      };
      swarm.pendingWakeups.push(item);
      queued.push(item);
    }
    const done = swarm.pendingWakeups.filter(w => w.deliveredAt || w.skippedReason);
    if (done.length > MAX_DELIVERED_WAKEUPS_RETAINED) {
      const dropIds = new Set(done.slice(0, done.length - MAX_DELIVERED_WAKEUPS_RETAINED).map(w => w.id));
      swarm.pendingWakeups = swarm.pendingWakeups.filter(w => !dropIds.has(w.id));
    }
    return queued;
  }

  function dispatchOutboxBestEffort(swarm) {
    if (typeof onWakeup !== 'function') return;
    const cfg = effectiveProjectConfig(swarm.projectId);
    if (!cfg.enabled || !cfg.wakeMentionedPeers) return;
    const liveAgents = getAgents() || {};
    let mutated = false;
    for (const w of swarm.pendingWakeups) {
      if (w.deliveredAt || w.skippedReason || w.inflightAt) continue;
      if (swarm.status !== 'active') {
        w.skippedReason = 'swarm_not_active';
        mutated = true;
        continue;
      }
      if (!liveAgents[w.targetAgent]) {
        w.skippedReason = 'agent_not_found';
        mutated = true;
        continue;
      }
      if (isAgentPaused(w.targetAgent)) {
        w.skippedReason = 'agent_paused';
        mutated = true;
        continue;
      }
      w.inflightAt = new Date(now()).toISOString();
      w.attempts = (w.attempts || 0) + 1;
      mutated = true;
      try {
        Promise.resolve(onWakeup({ ...w, swarmGoal: swarm.goal }))
          .then((accepted) => {
            w.inflightAt = null;
            if (accepted === false) {
              w.skippedReason = 'dispatch_declined';
            } else {
              w.deliveredAt = new Date(now()).toISOString();
            }
            try { persistState(); } catch {}
          })
          .catch((err) => {
            w.inflightAt = null;
            w.lastError = String(err?.message || err || 'wakeup_failed').slice(0, 200);
            if (w.attempts >= 3) w.skippedReason = 'max_attempts_exceeded';
            try { persistState(); } catch {}
          });
      } catch (err) {
        w.inflightAt = null;
        w.lastError = String(err?.message || err || 'wakeup_failed').slice(0, 200);
        if (w.attempts >= 3) w.skippedReason = 'max_attempts_exceeded';
      }
    }
    if (mutated) persistState();
  }

  function drainPendingWakeups() {
    for (const swarm of Object.values(state.swarms)) {
      if (swarm.status === 'active' && Array.isArray(swarm.pendingWakeups)) {
        for (const w of swarm.pendingWakeups) {
          if (w.inflightAt && !w.deliveredAt && !w.skippedReason) w.inflightAt = null;
        }
        dispatchOutboxBestEffort(swarm);
      }
    }
  }

  function serializeSwarm(swarm, identity = null) {
    const liveAgents = getAgents() || {};
    const rosterStatus = (swarm.roster || []).map(id => ({
      id,
      harness: liveAgents[id]?.harness || liveAgents[id]?.descriptor?.id || null,
      provider: liveAgents[id]?.provider || null,
      model: liveAgents[id]?.model || null,
      role: liveAgents[id]?.role || null,
      paused: Boolean(isAgentPaused(id)),
    }));
    const ts = now();
    let slices = Object.values(swarm.slices || {}).map(s => serializeSlice(swarm, s, ts));
    if (identity && !isOperator(identity) && ownsClaimedBlindSlice(swarm, identity)) {
      const actor = identity.principalId;
      slices = slices.map((serialized) => (
        isSamePrincipal(serialized.owner, actor) ? serialized : redactPeerSlice(serialized)
      ));
    }
    return {
      id: swarm.id,
      projectId: swarm.projectId,
      goal: swarm.goal,
      status: swarm.status,
      coordinator: swarm.coordinator,
      createdBy: swarm.createdBy,
      createdAt: swarm.createdAt,
      updatedAt: swarm.updatedAt,
      roster: rosterStatus,
      externalPeers: swarm.externalPeers || [],
      hopsUsed: swarm.hopsUsed,
      maxHops: swarm.maxHops,
      hopsRemaining: Math.max(0, swarm.maxHops - swarm.hopsUsed),
      maxMentionsPerPost: swarm.maxMentionsPerPost,
      defaultLeaseSec: swarm.defaultLeaseSec,
      latestSeq: (swarm.nextSeq || 1) - 1,
      template: swarm.template || null,
      slices,
    };
  }

  // ─── Config API ───────────────────────────────────────────────────────────

  function getGlobalConfig(identity) {
    if (identity && !principalIsUnscoped(identity)) {
      throw new SwarmError('Forbidden: global swarm config requires an unscoped credential', { status: 403, code: 'FORBIDDEN_SCOPE' });
    }
    return { ...globalConfig };
  }

  function updateGlobalConfig(identity, patch) {
    if ((identity && !principalIsUnscoped(identity)) || !isOperator(identity)) {
      throw new SwarmError('Forbidden: updating global swarm config requires an unscoped operator credential', { status: 403, code: 'FORBIDDEN_ROLE' });
    }
    const clean = validateConfigPatch(patch, ALLOWED_GLOBAL_KEYS);
    const nextConfig = { ...globalConfig, ...clean };
    atomicWriteJson(configPath, nextConfig);
    globalConfig = nextConfig;
    return { ...globalConfig };
  }

  function getProjectConfig(identity, projectId) {
    const { projectId: pid, project } = requireProject(projectId);
    enforceProjectScope(identity, pid);
    return {
      projectId: pid,
      overrides: (project.swarmConfig && typeof project.swarmConfig === 'object') ? { ...project.swarmConfig } : {},
      effective: effectiveProjectConfig(pid),
    };
  }

  function updateProjectConfig(identity, projectId, patch) {
    const { projectId: pid, project } = requireProject(projectId);
    enforceProjectScope(identity, pid);
    if (!isOperator(identity)) {
      throw new SwarmError('Forbidden: operator role required', { status: 403, code: 'FORBIDDEN_ROLE' });
    }
    const clean = validateConfigPatch(patch, ALLOWED_PROJECT_KEYS);
    project.swarmConfig = { ...(project.swarmConfig || {}), ...clean };
    stateManager._saveProjectConfig?.(pid);
    return getProjectConfig(identity, pid);
  }

  // ─── Swarm Lifecycle API ──────────────────────────────────────────────────

  function listProjectSwarms(identity, projectId, { status = null } = {}) {
    const { projectId: pid } = requireProject(projectId);
    enforceProjectScope(identity, pid);
    let items = Object.values(state.swarms).filter(s => s.projectId === pid && isActorInSwarmAcl(s, identity));
    if (status) items = items.filter(s => s.status === status);
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { projectId: pid, swarms: items.map((swarm) => serializeSwarm(swarm, identity)) };
  }

  function getActiveSwarmForProject(identity, projectId) {
    const { projectId: pid } = requireProject(projectId);
    enforceProjectScope(identity, pid);
    const items = Object.values(state.swarms)
      .filter(s => s.projectId === pid && s.status === 'active' && isActorInSwarmAcl(s, identity));
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return items[0] || null;
  }

  function createSwarm(identity, projectId, payload = {}) {
    const { projectId: pid, project } = requireProject(projectId);
    enforceProjectScope(identity, pid);
    assertPeerWriteRole(identity);
    const actor = getActorId(identity);
    const cfg = assertSwarmsEnabled(pid);
    const activeCount = Object.values(state.swarms).filter(s => s.projectId === pid && s.status === 'active').length;
    if (activeCount >= cfg.maxActiveSwarmsPerProject) {
      throw new SwarmError(`Active swarm limit (${cfg.maxActiveSwarmsPerProject}) reached for project "${pid}"`, { status: 409, code: 'SWARM_LIMIT_REACHED' });
    }
    const goal = String(payload.goal || '').trim();
    if (!goal || goal.length < 3 || goal.length > 2000) {
      throw new SwarmError('goal is required (3 to 2000 characters)', { status: 400, code: 'INVALID_GOAL' });
    }
    const liveAgents = getAgents() || {};
    const projectRoster = normalizeRoster(project.agents);
    const requestedRoster = payload.roster !== undefined ? normalizeRoster(payload.roster) : projectRoster;
    let baseRoster = requestedRoster;
    if (!isOperator(identity)) {
      const allowedInternal = projectRoster.length > 0
        ? new Set(projectRoster.map(x => x.toLowerCase()))
        : new Set(Object.keys(liveAgents).map(x => x.toLowerCase()));
      for (const r of baseRoster) {
        if (!allowedInternal.has(r.toLowerCase())) {
          throw new SwarmError(`Roster member "${r}" is not an authorized internal project agent`, { status: 403, code: 'INVALID_ROSTER_MEMBER' });
        }
      }
    }
    const externalPeers = Array.isArray(payload.externalPeers)
      ? [...new Set(payload.externalPeers.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 64)).slice(0, 64))]
      : (Array.isArray(cfg.externalPeers) ? [...cfg.externalPeers] : []);
    if (!cfg.allowExternalMcpPeers && externalPeers.length > 0) {
      throw new SwarmError('External MCP peers are disabled by swarm config', { status: 403, code: 'EXTERNAL_PEERS_DISABLED' });
    }
    if (!isOperator(identity) && payload.externalPeers !== undefined) {
      const cfgAllowed = new Set((cfg.externalPeers || []).map(x => x.toLowerCase()));
      for (const ep of externalPeers) {
        if (!cfgAllowed.has(ep.toLowerCase())) {
          throw new SwarmError(`Non-operators may not add external peer "${ep}" outside project externalPeers allowlist`, { status: 403, code: 'FORBIDDEN_EXTERNAL_PEER' });
        }
      }
    }
    let maxHops = cfg.maxSwarmHops;
    if (payload.maxHops !== undefined) {
      const upper = isOperator(identity) ? 200 : cfg.maxSwarmHops;
      if (!Number.isInteger(payload.maxHops) || payload.maxHops < 0 || payload.maxHops > upper) {
        throw new SwarmError(`maxHops must be an integer between 0 and ${upper}`, { status: 400, code: 'INVALID_MAX_HOPS' });
      }
      maxHops = payload.maxHops;
    }

    const { templateId, slices: rawSlices } = resolveCreateSlices(payload);
    if (rawSlices.length > 64) {
      throw new SwarmError('At most 64 slices allowed per swarm', { status: 400, code: 'TOO_MANY_SLICES' });
    }
    const createdIso = new Date(now()).toISOString();
    const prepared = [];
    const idSet = new Set();
    for (let i = 0; i < rawSlices.length; i++) {
      const s = rawSlices[i];
      if (!s || typeof s !== 'object' || Array.isArray(s)) throw new SwarmError(`Invalid slice at index ${i}`, { status: 400, code: 'INVALID_SLICE' });
      const sid = assertSliceId(String(s.id || `slice-${i + 1}`));
      if (idSet.has(sid)) throw new SwarmError(`Duplicate slice id "${sid}"`, { status: 400, code: 'DUPLICATE_SLICE' });
      idSet.add(sid);
      prepared.push({
        raw: s,
        sid,
        title: String(s.title || sid).trim().slice(0, 200),
        files: Array.isArray(s.files) ? s.files.filter(f => typeof f === 'string' && f.trim()).slice(0, 50) : [],
        visibility: normalizeVisibility(s.visibility, sid),
        stage: normalizeStage(s.stage, sid),
        roleType: normalizeRoleType(s.roleType, sid),
      });
    }
    const depsById = new Map();
    const slicesObj = Object.create(null);
    for (const p of prepared) {
      const quorumFrom = normalizeSliceRefList(p.raw.quorumFrom, 'quorumFrom', p.sid, idSet);
      const dependsOn = mergeDependsOn(normalizeSliceRefList(p.raw.dependsOn, 'dependsOn', p.sid, idSet), quorumFrom);
      depsById.set(p.sid, dependsOn);
      slicesObj[p.sid] = {
        id: p.sid,
        title: p.title,
        files: p.files,
        dependsOn,
        visibility: p.visibility,
        stage: p.stage,
        roleType: p.roleType,
        quorumFrom: quorumFrom.length > 0 ? quorumFrom : null,
        quorumThreshold: resolveQuorumThreshold(p.raw.quorumThreshold, quorumFrom, p.sid),
        requireQuorum: normalizeRequireQuorum(p.raw.requireQuorum, p.sid),
        state: 'open',
        owner: null,
        generation: 0,
        leaseExpiresAt: null,
        summary: null,
        artifactRef: null,
        verdict: null,
        opLog: {},
        updatedAt: createdIso,
      };
    }
    assertDagAcyclic([...idSet], depsById);

    const swarmId = `swarm_${now()}_${randomBytes(4).toString('hex')}`;
    const swarm = {
      id: swarmId,
      projectId: pid,
      goal,
      status: 'active',
      coordinator: isOperator(identity) ? String(payload.coordinator || actor).trim().slice(0, 64) : actor,
      createdBy: actor,
      createdAt: createdIso,
      updatedAt: createdIso,
      roster: baseRoster,
      externalPeers,
      hopsUsed: 0,
      maxHops,
      maxMentionsPerPost: cfg.maxMentionsPerPost,
      defaultLeaseSec: Math.max(30, cfg.defaultLeaseSec),
      nextSeq: 1,
      slices: slicesObj,
      template: templateId,
      board: [],
      pendingWakeups: [],
    };

    appendBoardMessage(swarm, {
      actor,
      speaker: resolveSpeaker(identity, actor, payload.speaker),
      kind: 'swarm_created',
      text: `Swarm started: ${goal} (${Object.keys(slicesObj).length} slice(s), roster: ${baseRoster.join(', ') || 'none'})`,
    });

    state.swarms[swarmId] = swarm;
    persistState();
    return serializeSwarm(swarm, identity);
  }

  function getSwarmStatus(identity, swarmId) {
    const swarm = getSwarmRecord(swarmId, identity);
    assertActorAllowed(swarm, identity, { write: false });
    return serializeSwarm(swarm, identity);
  }

  function updateSwarm(identity, swarmId, patch = {}) {
    const swarm = getSwarmRecord(swarmId, identity);
    assertActorAllowed(swarm, identity, { requireOperator: true });
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new SwarmError('Patch payload must be a JSON object', { status: 400, code: 'INVALID_PATCH' });
    }
    let nextStatus = swarm.status;
    let nextGoal = swarm.goal;
    let nextMaxHops = swarm.maxHops;
    if (patch.status !== undefined) {
      if (!VALID_SWARM_STATUSES.has(patch.status)) {
        throw new SwarmError(`Invalid swarm status "${patch.status}"`, { status: 400, code: 'INVALID_STATUS' });
      }
      nextStatus = patch.status;
    }
    if (patch.goal !== undefined) {
      if (typeof patch.goal !== 'string' || patch.goal.trim().length < 3 || patch.goal.trim().length > 2000) {
        throw new SwarmError('goal must be 3 to 2000 characters', { status: 400, code: 'INVALID_GOAL' });
      }
      nextGoal = patch.goal.trim();
    }
    if (patch.maxHops !== undefined) {
      if (!Number.isInteger(patch.maxHops) || patch.maxHops < swarm.hopsUsed || patch.maxHops > 500) {
        throw new SwarmError(`maxHops must be an integer between ${swarm.hopsUsed} and 500`, { status: 400, code: 'INVALID_MAX_HOPS' });
      }
      nextMaxHops = patch.maxHops;
    }
    if (patch.refillHops !== undefined) {
      if (!Number.isInteger(patch.refillHops) || patch.refillHops < 1 || patch.refillHops > 200) {
        throw new SwarmError('refillHops must be an integer between 1 and 200', { status: 400, code: 'INVALID_REFILL' });
      }
      nextMaxHops += patch.refillHops;
    }

    swarm.status = nextStatus;
    swarm.goal = nextGoal;
    swarm.maxHops = nextMaxHops;
    swarm.updatedAt = new Date(now()).toISOString();
    persistState();
    return serializeSwarm(swarm, identity);
  }

  function closeSwarm(identity, swarmId, { status = 'completed', summary = '' } = {}) {
    const swarm = getSwarmRecord(swarmId, identity);
    assertActorAllowed(swarm, identity, { requireOperator: true });
    const finalStatus = status === 'cancelled' ? 'cancelled' : 'completed';
    swarm.status = finalStatus;
    swarm.updatedAt = new Date(now()).toISOString();
    appendBoardMessage(swarm, {
      actor: getActorId(identity),
      kind: 'swarm_closed',
      text: summary ? `Swarm ${finalStatus}: ${String(summary).slice(0, 1000)}` : `Swarm ${finalStatus}.`,
    });
    persistState();
    return serializeSwarm(swarm, identity);
  }

  // ─── Board API ────────────────────────────────────────────────────────────

  function readBoard(identity, swarmId, { since = 0, limit = 50 } = {}) {
    const swarm = getSwarmRecord(swarmId, identity);
    assertActorAllowed(swarm, identity, { write: false });
    if (ownsClaimedBlindSlice(swarm, identity)) {
      throw new SwarmError('Blind slice owners cannot read the swarm board while a blind slice is claimed', {
        status: 403,
        code: 'SWARM_BLIND_SLICE_READ_DENIED',
      });
    }
    const sinceNum = Number.isFinite(Number(since)) ? Math.max(0, Math.floor(Number(since))) : 0;
    const lim = Number.isFinite(Number(limit)) ? Math.min(200, Math.max(1, Math.floor(Number(limit)))) : 50;
    const messages = swarm.board.filter(m => m.seq > sinceNum).slice(0, lim);
    return {
      swarmId: swarm.id,
      projectId: swarm.projectId,
      status: swarm.status,
      latestSeq: (swarm.nextSeq || 1) - 1,
      hopsRemaining: Math.max(0, swarm.maxHops - swarm.hopsUsed),
      messages,
    };
  }

  function postBoard(identity, swarmId, payload = {}) {
    const swarm = getSwarmRecord(swarmId, identity);
    assertActorAllowed(swarm, identity, { write: true });
    assertSwarmsEnabled(swarm.projectId);
    if (swarm.status !== 'active') {
      throw new SwarmError(`Swarm "${swarm.id}" is ${swarm.status}, not active`, { status: 409, code: 'SWARM_NOT_ACTIVE' });
    }
    const actor = getActorId(identity);
    const text = String(payload.text || '').trim();
    if (!text) throw new SwarmError('text is required', { status: 400, code: 'INVALID_TEXT' });
    if (text.length > MAX_BOARD_POST_CHARS) {
      throw new SwarmError(`text exceeds ${MAX_BOARD_POST_CHARS} characters`, {
        status: 400,
        code: 'TEXT_TOO_LONG',
        details: { maxChars: MAX_BOARD_POST_CHARS, length: text.length },
      });
    }

    const explicitMentions = Array.isArray(payload.mentions)
      ? payload.mentions.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().replace(/^@/, '').toLowerCase())
      : [];
    const mentions = [...new Set([...explicitMentions, ...extractMentions(text)])];
    const wakeTargets = mentions.filter(m => m !== 'all' && m !== actor.toLowerCase());

    if (wakeTargets.length > swarm.maxMentionsPerPost) {
      throw new SwarmError(`Mention fan-out (${wakeTargets.length}) exceeds maxMentionsPerPost (${swarm.maxMentionsPerPost})`, {
        status: 400, code: 'MENTION_FANOUT_EXCEEDED',
      });
    }

    const operatorTurn = isOperator(identity);
    const hopCost = (!operatorTurn && wakeTargets.length > 0) ? 1 : 0;
    if (hopCost > 0 && swarm.hopsUsed + hopCost > swarm.maxHops) {
      throw new SwarmError('Swarm hop budget exhausted — escalate to operator to refill hops', {
        status: 409, code: 'HOP_BUDGET_EXHAUSTED', details: { hopsUsed: swarm.hopsUsed, maxHops: swarm.maxHops },
      });
    }

    swarm.hopsUsed += hopCost;
    const entry = appendBoardMessage(swarm, {
      actor,
      speaker: resolveSpeaker(identity, actor, payload.speaker),
      kind: 'message',
      sliceId: payload.sliceId ? String(payload.sliceId).slice(0, 64) : null,
      mentions,
      text,
    });
    // Active blind-slice owners must not receive board text via mention wakeup previews.
    const wakeups = enqueueWakeups(
      swarm,
      wakeTargets.filter((target) => !ownsActiveClaimedBlindSlice(swarm, target)),
      entry.seq,
      actor,
      text,
    );
    swarm.updatedAt = entry.at;
    persistState();
    dispatchOutboxBestEffort(swarm);

    return {
      swarmId: swarm.id,
      message: entry,
      hopsUsed: swarm.hopsUsed,
      hopsRemaining: Math.max(0, swarm.maxHops - swarm.hopsUsed),
      wakeupsQueued: wakeups.map(w => ({ id: w.id, targetAgent: w.targetAgent, deliveredAt: w.deliveredAt, skippedReason: w.skippedReason })),
    };
  }

  // ─── Slice CAS Operations (Claim / Handoff / Complete) ────────────────────

  function getSlice(swarm, sliceId) {
    const sid = assertSliceId(sliceId);
    const slice = Object.hasOwn(swarm.slices, sid) ? swarm.slices[sid] : null;
    if (!slice) throw new SwarmError(`Slice "${sid}" not found in swarm "${swarm.id}"`, { status: 404, code: 'SLICE_NOT_FOUND' });
    return slice;
  }

  function claimSlice(identity, swarmId, sliceId, payload = {}) {
    const swarm = getSwarmRecord(swarmId, identity);
    assertActorAllowed(swarm, identity, { write: true });
    assertSwarmsEnabled(swarm.projectId);
    if (swarm.status !== 'active') {
      throw new SwarmError(`Swarm "${swarm.id}" is ${swarm.status}`, { status: 409, code: 'SWARM_NOT_ACTIVE' });
    }
    const actor = getActorId(identity);
    const slice = getSlice(swarm, sliceId);
    const opId = payload.opId ? String(payload.opId).slice(0, 128) : null;
    const fp = opFingerprint({ expectedGeneration: payload.expectedGeneration ?? null, leaseSec: payload.leaseSec ?? null });
    const replay = checkOpReplay(slice, actor, 'claim', opId, fp);
    if (replay) return replay;

    if (slice.state === 'completed') {
      throw new SwarmError(`Slice "${slice.id}" is already completed (terminal)`, { status: 409, code: 'SLICE_COMPLETED' });
    }

    const unmetDependencies = unmetDependencyIds(swarm, slice);
    if (unmetDependencies.length > 0) {
      throw new SwarmError(`Slice "${slice.id}" has unmet dependencies: ${unmetDependencies.join(', ')}`, {
        status: 409,
        code: 'SWARM_DEPENDENCY_UNMET',
        details: { unmetDependencies },
      });
    }

    if (Array.isArray(slice.quorumFrom) && slice.quorumFrom.length > 0 && slice.requireQuorum !== false) {
      const quorum = computeQuorum(swarm, slice);
      if (!quorum || quorum.reached !== true) {
        if (!(isOperator(identity) && payload.allowUnreachedQuorum === true)) {
          throw new SwarmError(`Slice "${slice.id}" quorum has not been reached`, {
            status: 409,
            code: 'SWARM_QUORUM_UNREACHED',
            details: { quorum },
          });
        }
      }
    }

    const expectedGen = payload.expectedGeneration;
    if (expectedGen !== undefined && expectedGen !== null) {
      if (!Number.isInteger(expectedGen) || expectedGen !== slice.generation) {
        throw new SwarmError(`Stale generation: expected ${expectedGen}, current ${slice.generation}`, {
          status: 409, code: 'STALE_GENERATION', details: { currentGeneration: slice.generation, owner: slice.owner },
        });
      }
    }

    const ts = now();
    const leaseSec = Number.isInteger(payload.leaseSec) && payload.leaseSec >= 30 && payload.leaseSec <= 7200
      ? payload.leaseSec
      : Math.max(30, swarm.defaultLeaseSec);
    const leaseExpiresAt = new Date(ts + leaseSec * 1000).toISOString();
    const expired = slice.state === 'claimed' && slice.leaseExpiresAt && Date.parse(slice.leaseExpiresAt) <= ts;

    let action = 'claimed';
    if (slice.state === 'claimed' && !expired) {
      if (!isSamePrincipal(slice.owner, actor)) {
        throw new SwarmError(`Slice "${slice.id}" is currently claimed by "${slice.owner}" (generation ${slice.generation})`, {
          status: 409, code: 'SLICE_ALREADY_CLAIMED', details: { owner: slice.owner, generation: slice.generation, leaseExpiresAt: slice.leaseExpiresAt },
        });
      }
      if (!Number.isInteger(expectedGen) || expectedGen !== slice.generation) {
        throw new SwarmError(`Renewal requires matching integer expectedGeneration (current ${slice.generation})`, {
          status: 409, code: 'STALE_GENERATION', details: { currentGeneration: slice.generation, owner: slice.owner },
        });
      }
      action = 'renewed';
      slice.leaseExpiresAt = leaseExpiresAt;
    } else {
      action = expired ? 'reclaimed' : 'claimed';
      slice.state = 'claimed';
      slice.owner = resolveCanonicalAclMember(swarm, actor) || actor;
      slice.generation += 1;
      slice.leaseExpiresAt = leaseExpiresAt;
    }

    const iso = new Date(ts).toISOString();
    slice.updatedAt = iso;
    swarm.updatedAt = iso;
    const boardEvent = appendBoardMessage(swarm, {
      actor,
      speaker: resolveSpeaker(identity, actor, payload.speaker),
      kind: `slice_${action}`,
      sliceId: slice.id,
      text: `Slice "${slice.id}" ${action} by ${actor} (gen=${slice.generation}, lease until ${leaseExpiresAt})`,
    });

    const serialized = serializeSlice(swarm, slice, ts);
    const result = {
      ok: true,
      action,
      swarmId: swarm.id,
      sliceId: slice.id,
      owner: slice.owner,
      generation: slice.generation,
      leaseExpiresAt: slice.leaseExpiresAt,
      seq: boardEvent.seq,
      ready: serialized.ready,
      unmetDependencies: serialized.unmetDependencies,
      ...(serialized.quorum ? { quorum: serialized.quorum } : {}),
    };
    recordOpReplay(slice, actor, 'claim', opId, fp, result);
    persistState();
    return result;
  }

  function handoffSlice(identity, swarmId, sliceId, payload = {}) {
    const swarm = getSwarmRecord(swarmId, identity);
    assertActorAllowed(swarm, identity, { write: true });
    assertSwarmsEnabled(swarm.projectId);
    if (swarm.status !== 'active') {
      throw new SwarmError(`Swarm "${swarm.id}" is ${swarm.status}`, { status: 409, code: 'SWARM_NOT_ACTIVE' });
    }
    const actor = getActorId(identity);
    const slice = getSlice(swarm, sliceId);
    const rawTo = String(payload.toAgent || '').trim();
    const opId = payload.opId ? String(payload.opId).slice(0, 128) : null;
    const fp = opFingerprint({ toAgent: rawTo.toLowerCase(), expectedGeneration: payload.expectedGeneration ?? null });
    const replay = checkOpReplay(slice, actor, 'handoff', opId, fp);
    if (replay) return replay;

    if (slice.state === 'completed') {
      throw new SwarmError(`Slice "${slice.id}" is already completed (terminal)`, { status: 409, code: 'SLICE_COMPLETED' });
    }
    if (slice.state !== 'claimed') {
      throw new SwarmError(`Slice "${slice.id}" is not currently claimed`, { status: 409, code: 'SLICE_NOT_CLAIMED' });
    }
    const ts = now();
    if (!isOperator(identity)) {
      if (!isSamePrincipal(slice.owner, actor)) {
        throw new SwarmError(`Only current owner "${slice.owner}" (or operator) may hand off slice "${slice.id}"`, { status: 403, code: 'NOT_SLICE_OWNER' });
      }
      if (slice.leaseExpiresAt && Date.parse(slice.leaseExpiresAt) <= ts) {
        throw new SwarmError(`Lease expired for slice "${slice.id}" — renew lease before handoff`, {
          status: 409, code: 'LEASE_EXPIRED', details: { leaseExpiresAt: slice.leaseExpiresAt, generation: slice.generation },
        });
      }
    }
    const expectedGen = payload.expectedGeneration;
    if (!Number.isInteger(expectedGen) || expectedGen !== slice.generation) {
      throw new SwarmError(`Stale or missing expectedGeneration: got ${expectedGen}, current ${slice.generation}`, {
        status: 409, code: 'STALE_GENERATION', details: { currentGeneration: slice.generation, owner: slice.owner },
      });
    }
    if (!rawTo) throw new SwarmError('toAgent is required', { status: 400, code: 'INVALID_RECIPIENT' });
    const canonicalRecipient = resolveCanonicalAclMember(swarm, rawTo);
    if (!canonicalRecipient) {
      throw new SwarmError(`Recipient "${rawTo}" is not in swarm ACL`, { status: 403, code: 'RECIPIENT_NOT_IN_ACL' });
    }
    if (isSamePrincipal(canonicalRecipient, actor) || isSamePrincipal(canonicalRecipient, slice.owner)) {
      throw new SwarmError('Self-handoff is prohibited (GLM 5.4 invariant)', { status: 400, code: 'SELF_HANDOFF_FORBIDDEN' });
    }

    const hopCost = isOperator(identity) ? 0 : 1;
    if (hopCost > 0 && swarm.hopsUsed + hopCost > swarm.maxHops) {
      throw new SwarmError('Swarm hop budget exhausted — handoff rejected (slice remains with current owner)', {
        status: 409, code: 'HOP_BUDGET_EXHAUSTED', details: { hopsUsed: swarm.hopsUsed, maxHops: swarm.maxHops, owner: slice.owner },
      });
    }

    const iso = new Date(ts).toISOString();
    const leaseExpiresAt = new Date(ts + Math.max(30, swarm.defaultLeaseSec) * 1000).toISOString();
    const prevOwner = slice.owner;
    swarm.hopsUsed += hopCost;
    slice.owner = canonicalRecipient;
    slice.generation += 1;
    slice.leaseExpiresAt = leaseExpiresAt;
    slice.summary = payload.summary ? String(payload.summary).slice(0, 2000) : slice.summary;
    slice.artifactRef = payload.artifactRef ? String(payload.artifactRef).slice(0, 500) : slice.artifactRef;
    slice.updatedAt = iso;
    swarm.updatedAt = iso;

    const text = `Handoff of slice "${slice.id}" from ${prevOwner} -> @${canonicalRecipient} (gen=${slice.generation})${payload.summary ? `: ${payload.summary}` : ''}`;
    const boardEvent = appendBoardMessage(swarm, {
      actor,
      speaker: resolveSpeaker(identity, actor, payload.speaker),
      kind: 'slice_handoff',
      sliceId: slice.id,
      mentions: [canonicalRecipient.toLowerCase()],
      text,
    });
    const wakeups = enqueueWakeups(swarm, [canonicalRecipient], boardEvent.seq, actor, text);

    const result = {
      ok: true,
      swarmId: swarm.id,
      sliceId: slice.id,
      fromOwner: prevOwner,
      owner: slice.owner,
      generation: slice.generation,
      leaseExpiresAt: slice.leaseExpiresAt,
      hopsUsed: swarm.hopsUsed,
      hopsRemaining: Math.max(0, swarm.maxHops - swarm.hopsUsed),
      seq: boardEvent.seq,
      wakeupsQueued: wakeups.length,
    };
    recordOpReplay(slice, actor, 'handoff', opId, fp, result);
    persistState();
    dispatchOutboxBestEffort(swarm);
    return result;
  }

  function completeSlice(identity, swarmId, sliceId, payload = {}) {
    const swarm = getSwarmRecord(swarmId, identity);
    assertActorAllowed(swarm, identity, { write: true });
    assertSwarmsEnabled(swarm.projectId);
    if (swarm.status !== 'active') {
      throw new SwarmError(`Swarm "${swarm.id}" is ${swarm.status}`, { status: 409, code: 'SWARM_NOT_ACTIVE' });
    }
    const actor = getActorId(identity);
    const slice = getSlice(swarm, sliceId);
    const opId = payload.opId ? String(payload.opId).slice(0, 128) : null;
    const summaryText = coerceCompletionText(payload.summary, 'summary', 2000);
    const artifactText = coerceCompletionText(payload.artifactRef, 'artifactRef', 500);
    const verificationText = coerceCompletionText(payload.verification, 'verification', 2000);
    const verdict = normalizeVerdict(payload.verdict);
    const fpFields = { expectedGeneration: payload.expectedGeneration ?? null, summary: payload.summary ?? null };
    if (verdict) fpFields.verdict = verdict;
    const fp = opFingerprint(fpFields);
    const replay = checkOpReplay(slice, actor, 'complete', opId, fp);
    if (replay) return replay;

    if (slice.state === 'completed') {
      throw new SwarmError(`Slice "${slice.id}" is already completed (terminal)`, { status: 409, code: 'SLICE_COMPLETED' });
    }
    const ts = now();
    if (!isOperator(identity)) {
      if (slice.state !== 'claimed' || !isSamePrincipal(slice.owner, actor)) {
        throw new SwarmError(`Only current owner "${slice.owner || 'none'}" (or operator) may complete slice "${slice.id}"`, { status: 403, code: 'NOT_SLICE_OWNER' });
      }
      if (slice.leaseExpiresAt && Date.parse(slice.leaseExpiresAt) <= ts) {
        throw new SwarmError(`Lease expired for slice "${slice.id}" — renew lease before completing`, {
          status: 409, code: 'LEASE_EXPIRED', details: { leaseExpiresAt: slice.leaseExpiresAt, generation: slice.generation },
        });
      }
    }
    const expectedGen = payload.expectedGeneration;
    if (!Number.isInteger(expectedGen) || expectedGen !== slice.generation) {
      throw new SwarmError(`Stale or missing expectedGeneration: got ${expectedGen}, current ${slice.generation}`, {
        status: 409, code: 'STALE_GENERATION', details: { currentGeneration: slice.generation, owner: slice.owner },
      });
    }

    const summaryValue = summaryText || 'Completed';
    const artifactValue = artifactText || slice.artifactRef;
    const verificationValue = verificationText || null;
    const iso = new Date(ts).toISOString();
    slice.state = 'completed';
    slice.generation += 1;
    slice.leaseExpiresAt = null;
    slice.summary = summaryValue;
    slice.artifactRef = artifactValue;
    slice.verification = verificationValue;
    slice.verdict = verdict;
    slice.updatedAt = iso;
    swarm.updatedAt = iso;

    const completionText = `Slice "${slice.id}" completed by ${actor} (gen=${slice.generation}): ${slice.summary}${verdict ? ` [verdict=${verdict}]` : ''}`;
    const boardEvent = appendBoardMessage(swarm, {
      actor,
      speaker: resolveSpeaker(identity, actor, payload.speaker),
      kind: 'slice_completed',
      sliceId: slice.id,
      text: completionText,
    });

    const result = {
      ok: true,
      swarmId: swarm.id,
      sliceId: slice.id,
      state: slice.state,
      owner: slice.owner,
      generation: slice.generation,
      seq: boardEvent.seq,
      verdict: slice.verdict,
    };
    recordOpReplay(slice, actor, 'complete', opId, fp, result);
    persistState();
    return result;
  }

  return {
    getGlobalConfig,
    updateGlobalConfig,
    getProjectConfig,
    updateProjectConfig,
    listProjectSwarms,
    getActiveSwarmForProject,
    createSwarm,
    getSwarmStatus,
    updateSwarm,
    closeSwarm,
    readBoard,
    postBoard,
    claimSlice,
    handoffSlice,
    completeSlice,
    drainPendingWakeups,
    listSwarmTemplates,
  };
}
