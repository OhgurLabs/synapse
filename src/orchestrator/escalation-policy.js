/**
 * Global escalation policy, per-project overrides, and the on-disk record
 * of active consults and upward escalations.
 *
 * The file is `.synapse/escalation-policy.json`. Writes are tmp + rename.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_TIERS, nextTier } from './consult-protocol.js';

export const POLICY_KEYS = Object.freeze([
  'enabled',
  'maxRetriesBeforeConsult',
  'maxConsultsPerTask',
  'maxEscalationHops',
  'preferCrossProvider',
  'escalateToHumanOnL3Block',
  'consultTimeoutSec',
  'defaultTierByRole',
  'subtaskGrowthMultiplier',
  'absoluteSubtaskCeiling',
  'maxReviewAndMissingVerdictCycles',
  'maxReplanCount',
  'hardStopOnNoEligibleTier',
]);

export const DEFAULT_ESCALATION_POLICY = Object.freeze({
  enabled: true,
  maxRetriesBeforeConsult: 2,
  maxConsultsPerTask: 2,
  maxEscalationHops: 2,
  preferCrossProvider: true,
  escalateToHumanOnL3Block: true,
  consultTimeoutSec: 90,
  defaultTierByRole: Object.freeze({
    developer: 'L1',
    contributor: 'L1',
    researcher: 'L1',
    reviewer: 'L2',
    architect: 'L3',
    governor: 'L3',
  }),
  // RFC §3.1. Numeric defaults match GROWTH_SIGNAL_DEFAULTS below.
  subtaskGrowthMultiplier: 2.0,
  absoluteSubtaskCeiling: 12,
  maxReviewAndMissingVerdictCycles: 2,
  maxReplanCount: 2,
  hardStopOnNoEligibleTier: true,
});

const INTEGER_RANGES = Object.freeze({
  maxRetriesBeforeConsult: [1, 20],
  maxConsultsPerTask: [1, 20],
  maxEscalationHops: [1, 10],
  consultTimeoutSec: [5, 600],
  absoluteSubtaskCeiling: [1, 200],
  maxReviewAndMissingVerdictCycles: [0, 10],
  maxReplanCount: [0, 10],
});

const NUMBER_RANGES = Object.freeze({
  subtaskGrowthMultiplier: [1, 4],
});

const BOOLEAN_KEYS = new Set([
  'enabled',
  'preferCrossProvider',
  'escalateToHumanOnL3Block',
  'hardStopOnNoEligibleTier',
]);

const FILE_NAME = 'escalation-policy.json';
const MAX_RECORDS = 200;

export class EscalationPolicyError extends Error {
  constructor(message, statusCode = 400, errors = null) {
    super(message);
    this.name = 'EscalationPolicyError';
    this.code = 'INVALID_POLICY';
    this.statusCode = statusCode;
    if (errors && typeof errors === 'object' && !Array.isArray(errors)) this.errors = errors;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function throwPolicyErrors(errors) {
  const parts = [];
  for (const [key, code] of Object.entries(errors)) {
    if (key === 'policy') {
      parts.push('Escalation policy must be an object');
      continue;
    }
    if (code === 'unknown_field') parts.push(`Unknown field "${key}"`);
    else if (code === 'missing') parts.push(`Missing field "${key}"`);
    else if (code === 'invalid_type') parts.push(`${key} must be a valid value`);
    else if (code === 'invalid_range') parts.push(`${key} is outside its allowed range`);
    else if (code === 'cross_field') parts.push(`${key} conflicts with another escalation limit`);
    else parts.push(`${key} is invalid`);
  }
  throw new EscalationPolicyError(parts.join('; ') || 'Invalid escalation policy', 400, errors);
}

function crossFieldErrors(policy) {
  if (!policy) return {};
  const errors = {};
  const growth = policy.subtaskGrowthMultiplier;
  const ceiling = policy.absoluteSubtaskCeiling;
  if (typeof growth === 'number' && Number.isFinite(growth)
    && typeof ceiling === 'number' && Number.isFinite(ceiling)
    && ceiling < Math.ceil(growth)) {
    errors.absoluteSubtaskCeiling = 'cross_field';
  }
  if (policy.hardStopOnNoEligibleTier === false && policy.escalateToHumanOnL3Block !== true) {
    errors.hardStopOnNoEligibleTier = 'cross_field';
  }
  return errors;
}

function assertTierMap(value, { allowNull = false } = {}) {
  if (!isPlainObject(value)) {
    throw new EscalationPolicyError('defaultTierByRole must be an object of role → L1|L2|L3');
  }
  const out = {};
  for (const [role, tier] of Object.entries(value)) {
    if (role === '__proto__' || role === 'constructor' || role === 'prototype') {
      throw new EscalationPolicyError(`Forbidden role "${role}"`);
    }
    if (!/^[a-z][a-z0-9_-]{0,32}$/i.test(role)) {
      throw new EscalationPolicyError(`Invalid role "${role}" in defaultTierByRole`);
    }
    if (tier === null && allowNull) continue;
    if (!AGENT_TIERS.includes(tier)) {
      throw new EscalationPolicyError(`defaultTierByRole.${role} must be L1, L2, or L3`);
    }
    out[role] = tier;
  }
  return out;
}

/**
 * Validate a full policy or a partial patch. Unknown keys are rejected.
 * `partial` skips absent keys and injects no defaults. `allowNull` accepts
 * null as "inherit". `base` is the global policy and `stored` the project
 * override; cross-field checks (RFC §3.2) run on that merge after nulls
 * drop back to global. A complete input (`partial: false`) is checked on
 * its own. Failures throw EscalationPolicyError with `errors: { [key]: code }`
 * and do not write.
 */
export function validateEscalationPolicy(input, { partial = false, allowNull = false, base = null, stored = null } = {}) {
  if (!isPlainObject(input)) {
    throw new EscalationPolicyError('Escalation policy must be an object', 400, { policy: 'invalid_type' });
  }
  const errors = {};
  for (const key of Object.keys(input)) {
    if (!POLICY_KEYS.includes(key)) errors[key] = 'unknown_field';
  }
  if (!partial) {
    for (const key of POLICY_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) errors[key] = 'missing';
    }
  }
  const out = {};
  for (const key of POLICY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key) || errors[key]) continue;
    const value = input[key];
    if (value === null) {
      if (!allowNull) errors[key] = 'invalid_type';
      else out[key] = null;
      continue;
    }
    if (BOOLEAN_KEYS.has(key)) {
      if (typeof value !== 'boolean') errors[key] = 'invalid_type';
      else out[key] = value;
      continue;
    }
    if (key === 'defaultTierByRole') {
      try {
        out[key] = assertTierMap(value, { allowNull });
      } catch {
        errors[key] = 'invalid_value';
      }
      continue;
    }
    const numberRange = NUMBER_RANGES[key];
    if (numberRange) {
      const [min, max] = numberRange;
      if (typeof value !== 'number' || !Number.isFinite(value)) errors[key] = 'invalid_type';
      else if (value < min || value > max) errors[key] = 'invalid_range';
      else out[key] = value;
      continue;
    }
    const [min, max] = INTEGER_RANGES[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) errors[key] = 'invalid_type';
    else if (!Number.isInteger(value) || value < min || value > max) errors[key] = 'invalid_range';
    else out[key] = value;
  }
  if (Object.keys(errors).length) throwPolicyErrors(errors);

  let check = null;
  if (isPlainObject(base)) {
    const override = isPlainObject(stored) ? { ...stored } : {};
    for (const [key, value] of Object.entries(out)) {
      if (value === null) delete override[key];
      else override[key] = value;
    }
    check = resolvePolicy(base, Object.keys(override).length ? override : null);
  } else if (!partial) {
    check = out;
  }
  const cross = crossFieldErrors(check);
  if (Object.keys(cross).length) throwPolicyErrors(cross);
  return out;
}

export function policyWithDefaults(policy = {}) {
  const out = {
    ...DEFAULT_ESCALATION_POLICY,
    defaultTierByRole: { ...DEFAULT_ESCALATION_POLICY.defaultTierByRole },
  };
  if (!isPlainObject(policy)) return out;
  for (const key of POLICY_KEYS) {
    if (key === 'defaultTierByRole') continue;
    if (policy[key] !== undefined && policy[key] !== null) out[key] = policy[key];
  }
  if (isPlainObject(policy.defaultTierByRole)) {
    out.defaultTierByRole = { ...out.defaultTierByRole, ...policy.defaultTierByRole };
  }
  return out;
}

/** Project values win per field. A null override, or a null field, inherits. */
export function resolvePolicy(globalPolicy, projectOverride) {
  const base = policyWithDefaults(globalPolicy);
  if (projectOverride == null) return base;
  if (!isPlainObject(projectOverride)) {
    throw new EscalationPolicyError('Project escalationPolicy must be an object or null');
  }
  const override = validateEscalationPolicy(projectOverride, { partial: true, allowNull: true });
  const resolved = { ...base, defaultTierByRole: { ...base.defaultTierByRole } };
  for (const key of POLICY_KEYS) {
    if (!(key in override) || override[key] === null) continue;
    if (key === 'defaultTierByRole') {
      resolved.defaultTierByRole = { ...resolved.defaultTierByRole, ...override.defaultTierByRole };
    } else {
      resolved[key] = override[key];
    }
  }
  return resolved;
}

export function normalizeProjectOverride(input) {
  if (input == null) return null;
  const cleaned = validateEscalationPolicy(input, { partial: true, allowNull: true });
  for (const key of Object.keys(cleaned)) {
    if (cleaned[key] === null) delete cleaned[key];
  }
  return Object.keys(cleaned).length ? cleaned : null;
}

const TIER_RANKS = Object.freeze({ L1: 1, L2: 2, L3: 3 });

export function tierRank(tier) {
  return TIER_RANKS[tier] || 0;
}

export function tierForAgent(agent, policy = DEFAULT_ESCALATION_POLICY) {
  if (agent?.escalationTier && AGENT_TIERS.includes(agent.escalationTier)) return agent.escalationTier;
  const role = agent?.role;
  const mapped = policy?.defaultTierByRole?.[role];
  return AGENT_TIERS.includes(mapped) ? mapped : 'L1';
}

/**
 * Floor check: true when an agent's tier is >= the required tier floor.
 * Prevents exact-equality (`===`) deadlocks when an L3 architect/developer is
 * available for an L2-escalated subtask.
 */
export function meetsTierFloor(agent, requiredTier, policy = DEFAULT_ESCALATION_POLICY) {
  if (!requiredTier) return true;
  const reqRank = tierRank(requiredTier);
  if (!reqRank) return false;
  return tierRank(tierForAgent(agent, policy)) >= reqRank;
}

/**
 * Clamp a desired escalation tier down to the highest tier structurally present
 * on the project's eligible implementer roster (prevents deadlocks on L1-only rosters).
 */
export function clampTierToCeiling(desiredTier, maxStructuralTier) {
  if (!desiredTier) return null;
  if (!maxStructuralTier) return desiredTier;
  const desiredRank = tierRank(desiredTier);
  const ceilRank = tierRank(maxStructuralTier);
  if (!desiredRank) return null;
  if (!ceilRank) return desiredTier;
  return desiredRank <= ceilRank ? desiredTier : maxStructuralTier;
}

/**
 * Consult while budget remains. Otherwise move one tier up, or hold for a
 * human when the next step is human or the hop budget is spent at L3.
 */
export function decideEscalationStep({
  task = {},
  policy = DEFAULT_ESCALATION_POLICY,
  fromTier = 'L1',
  blockerCategory = null,
} = {}) {
  const resolved = policyWithDefaults(policy);
  if (resolved.enabled === false) return { action: 'skip', blockerCategory };
  const consults = task.consultCount || 0;
  const hops = task.escalationHops || 0;
  if (consults < resolved.maxConsultsPerTask && hops < resolved.maxEscalationHops && fromTier !== 'L3') {
    return { action: 'consult', blockerCategory, toTier: nextTier(fromTier) };
  }
  const toTier = nextTier(fromTier);
  if (toTier === 'human' || (hops >= resolved.maxEscalationHops && fromTier === 'L3')) {
    return resolved.escalateToHumanOnL3Block
      ? { action: 'human', toTier: 'human', blockerCategory }
      : { action: 'stop', blockerCategory };
  }
  if (!toTier || hops >= resolved.maxEscalationHops) return { action: 'stop', blockerCategory };
  return { action: 'escalate', toTier, blockerCategory };
}

function emptyState() {
  return { policy: policyWithDefaults({}), records: [], updatedAt: null };
}

function ageOf(record, now) {
  const stamp = Date.parse(record?.updatedAt || record?.createdAt || '');
  return Number.isFinite(stamp) ? Math.max(0, now - stamp) : null;
}

export function decorateRecord(record, now = Date.now()) {
  return { ...record, ageMs: ageOf(record, now) };
}

export function createEscalationStore(synapseDir) {
  const file = join(synapseDir, FILE_NAME);

  function load() {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!isPlainObject(parsed)) return emptyState();
      return {
        policy: policyWithDefaults(isPlainObject(parsed.policy) ? parsed.policy : {}),
        records: Array.isArray(parsed.records) ? parsed.records : [],
        updatedAt: parsed.updatedAt || null,
      };
    } catch {
      return emptyState();
    }
  }

  function save(state) {
    mkdirSync(synapseDir, { recursive: true });
    const tmp = join(synapseDir, `.${FILE_NAME}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`);
    const payload = { ...state, updatedAt: new Date().toISOString() };
    writeFileSync(tmp, JSON.stringify(payload, null, 2));
    renameSync(tmp, file);
    return payload;
  }

  function trim(records) {
    if (records.length <= MAX_RECORDS) return records;
    const active = records.filter(record => record.status === 'active');
    const rest = records.filter(record => record.status !== 'active');
    const room = Math.max(0, MAX_RECORDS - active.length);
    return [...rest.slice(-room), ...active].slice(-MAX_RECORDS);
  }

  return {
    path: file,
    getPolicy() {
      return load().policy;
    },
    putPolicy(patch) {
      const current = load();
      const merged = policyWithDefaults({ ...current.policy, ...validateEscalationPolicy(patch, { partial: true }) });
      if (patch.defaultTierByRole) {
        merged.defaultTierByRole = {
          ...current.policy.defaultTierByRole,
          ...validateEscalationPolicy({ defaultTierByRole: patch.defaultTierByRole }, { partial: true }).defaultTierByRole,
        };
      }
      const validated = validateEscalationPolicy(merged, { partial: false });
      save({ ...current, policy: validated });
      return validated;
    },
    listRecords(projectId, now = Date.now()) {
      const records = load().records.filter(record => !projectId || record.projectId === projectId);
      const active = records.filter(record => record.status === 'active').map(record => decorateRecord(record, now));
      const recent = records.filter(record => record.status !== 'active').slice(-50).map(record => decorateRecord(record, now));
      const consults = records.filter(record => record.kind === 'consult').map(record => decorateRecord(record, now));
      return { projectId: projectId || null, active, recent, consults };
    },
    listActive(now = Date.now(), projectId = null) {
      return load().records.filter(record => record.status === 'active' && (!projectId || record.projectId === projectId))
        .map(record => decorateRecord(record, now));
    },
    getRecord(id) {
      return load().records.find(record => record.id === id) || null;
    },
    addRecord(record) {
      const state = load();
      const next = {
        ...record,
        projectId: record.projectId || null,
        status: record.status || 'active',
        createdAt: record.createdAt || new Date().toISOString(),
        updatedAt: record.updatedAt || new Date().toISOString(),
      };
      state.records = trim([...state.records.filter(item => item.id !== next.id), next]);
      save(state);
      return next;
    },
    updateRecord(id, patch) {
      const state = load();
      const index = state.records.findIndex(record => record.id === id);
      if (index < 0) return null;
      const next = { ...state.records[index], ...patch, id, updatedAt: new Date().toISOString() };
      state.records[index] = next;
      save(state);
      return next;
    },
  };
}

// ─── RFC §2 subtask-growth signals and the P0 eligibility gate ────────
// Persist-shaped helpers only. No HTTP, no settings store. Counters live
// on task.metadata.escalation and survive failed → queued → planning.
// Governor is L3 for classification; this module does not dispatch.

export const GROWTH_SIGNAL_DEFAULTS = Object.freeze({
  subtaskGrowthMultiplier: 2.0,
  absoluteSubtaskCeiling: 12,
  maxReviewAndMissingVerdictCycles: 2,
  maxReplanCount: 2,
});

export const SUBTASK_TIER_LADDER = Object.freeze(['L1', 'L2', 'L3']);

export const SUBTASK_TIER_ROLES = Object.freeze({
  L1: Object.freeze(['developer', 'contributor', 'researcher']),
  L2: Object.freeze(['reviewer']),
  L3: Object.freeze(['architect', 'governor']),
});

export const HARD_STOP_REASON = 'no_eligible_agent';

const TIER_RANK = Object.freeze({ L1: 1, L2: 2, L3: 3 });

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeInt(value, fallback = 0) {
  const n = finiteNumber(value);
  if (n === null || n < 0) return fallback;
  return Math.floor(n);
}

function canonicalTier(tier) {
  return TIER_RANK[tier] ? tier : null;
}

function thresholdNumber(value, fallback) {
  const n = finiteNumber(value);
  return n === null ? fallback : n;
}

function asAgentList(agents) {
  if (!agents) return [];
  if (Array.isArray(agents)) return agents.filter(Boolean);
  if (agents instanceof Map) {
    return [...agents.entries()].map(([id, agent]) => ({ ...agent, id: agent?.id || id }));
  }
  if (typeof agents === 'object') {
    return Object.entries(agents).map(([id, agent]) => ({ ...agent, id: agent?.id || id }));
  }
  return [];
}

function failedProviderSet(failedProviders) {
  if (failedProviders instanceof Set) return failedProviders;
  return new Set(Array.isArray(failedProviders) ? failedProviders.filter(Boolean) : []);
}

/** Empty task.metadata.escalation record. */
export function emptySubtaskEscalation() {
  return {
    initialPlanSubtaskCount: null,
    tier: 'L1',
    tierFloor: 'L1',
    reviewCycle: 0,
    missingVerdictCycles: 0,
    replanCount: 0,
  };
}

/** Normalize a persisted escalation record. Unknown tiers fall back to L1. */
export function normalizeSubtaskEscalation(input) {
  const source = isPlainObject(input) ? input : {};
  const tier = canonicalTier(source.tier) || 'L1';
  const storedFloor = canonicalTier(source.tierFloor) || tier;
  const tierFloor = TIER_RANK[storedFloor] >= TIER_RANK[tier] ? storedFloor : tier;
  const initial = finiteNumber(source.initialPlanSubtaskCount);
  return {
    initialPlanSubtaskCount: initial !== null && initial >= 0 ? Math.floor(initial) : null,
    tier: tierFloor,
    tierFloor,
    reviewCycle: nonNegativeInt(source.reviewCycle),
    missingVerdictCycles: nonNegativeInt(source.missingVerdictCycles),
    replanCount: nonNegativeInt(source.replanCount),
  };
}

/**
 * Capture initialPlanSubtaskCount once. A later re-plan must not reset the
 * growth baseline.
 */
export function captureInitialPlanSubtaskCount(record, count) {
  const normalized = normalizeSubtaskEscalation(record);
  if (normalized.initialPlanSubtaskCount != null) return normalized;
  if (!Number.isInteger(count) || count < 0) return normalized;
  return { ...normalized, initialPlanSubtaskCount: count };
}

export function tierForRole(role) {
  if (typeof role !== 'string') return null;
  if (SUBTASK_TIER_ROLES.L1.includes(role)) return 'L1';
  if (SUBTASK_TIER_ROLES.L2.includes(role)) return 'L2';
  if (SUBTASK_TIER_ROLES.L3.includes(role)) return 'L3';
  return null;
}

/** Explicit escalationTier wins; unknown roles are not on the ladder. */
export function subtaskTierForAgent(agent) {
  const explicit = canonicalTier(agent?.escalationTier);
  if (explicit) return explicit;
  return tierForRole(agent?.role);
}

/**
 * Higher of the two tiers. Never steps down. Invalid requested tiers are ignored.
 */
export function floorTier(current, requested) {
  const cur = canonicalTier(current) || 'L1';
  const req = canonicalTier(requested);
  if (!req) return cur;
  return TIER_RANK[cur] >= TIER_RANK[req] ? cur : req;
}

function stepTier(tier) {
  const current = canonicalTier(tier) || 'L1';
  if (current === 'L1') return 'L2';
  return 'L3';
}

/**
 * S1 growth ratio, S2 absolute ceiling, S3 review + missing-verdict cycles,
 * S4 re-plan count. Each fires at the default boundary and not below it.
 * S1 does not fire when the baseline was never captured or is zero.
 */
export function evaluateGrowthSignals(counters = {}, thresholds = GROWTH_SIGNAL_DEFAULTS) {
  const growth = thresholdNumber(thresholds?.subtaskGrowthMultiplier, GROWTH_SIGNAL_DEFAULTS.subtaskGrowthMultiplier);
  const ceiling = thresholdNumber(thresholds?.absoluteSubtaskCeiling, GROWTH_SIGNAL_DEFAULTS.absoluteSubtaskCeiling);
  const reviewCap = thresholdNumber(
    thresholds?.maxReviewAndMissingVerdictCycles,
    GROWTH_SIGNAL_DEFAULTS.maxReviewAndMissingVerdictCycles,
  );
  const replanCap = thresholdNumber(thresholds?.maxReplanCount, GROWTH_SIGNAL_DEFAULTS.maxReplanCount);
  const total = finiteNumber(counters.totalSubtasks);
  const initial = finiteNumber(counters.initialPlanSubtaskCount);
  const reviewCycle = finiteNumber(counters.reviewCycle) ?? 0;
  const missing = finiteNumber(counters.missingVerdictCycles) ?? 0;
  const replans = finiteNumber(counters.replanCount);
  return {
    S1: initial !== null && initial > 0 && total !== null && total >= 0 && (total / initial) >= growth,
    S2: total !== null && total >= ceiling,
    S3: (reviewCycle + missing) >= reviewCap,
    S4: replans !== null && replans >= replanCap,
  };
}

/**
 * P1 floors at L2. P2 steps one tier, and a second missing verdict floors L3.
 * P3 floors at L3. The result is never below currentFloor. The second-miss
 * boundary comes from maxReviewAndMissingVerdictCycles (default 2).
 */
export function applySignalFloor(currentFloor, signals = {}, counters = {}, thresholds = GROWTH_SIGNAL_DEFAULTS) {
  let floor = canonicalTier(currentFloor) || 'L1';
  if (signals.S1 || signals.S2) floor = floorTier(floor, 'L2');
  if (signals.S3) {
    const reviewCap = thresholdNumber(
      thresholds?.maxReviewAndMissingVerdictCycles,
      GROWTH_SIGNAL_DEFAULTS.maxReviewAndMissingVerdictCycles,
    );
    const secondMiss = (finiteNumber(counters.missingVerdictCycles) ?? 0) >= reviewCap;
    floor = floorTier(floor, secondMiss ? 'L3' : stepTier(floor));
  }
  if (signals.S4) floor = floorTier(floor, 'L3');
  return floor;
}

function agentPaused(agent) {
  return agent?.paused === true
    || agent?.status === 'paused'
    || agent?._status === 'paused';
}

function agentPaceCapped(agent) {
  return agent?.paceCapped === true;
}

function agentProviderFailed(agent, failed) {
  return typeof agent?.provider === 'string' && agent.provider.length > 0 && failed.has(agent.provider);
}

/**
 * P0: eligible = not paused, not pace-capped, and provider not in failedProviders,
 * at the current tier or any higher tier. Excluded agents are skipped, never awaited.
 * Zero eligible agents returns the hard-stop descriptor.
 */
export function evaluateP0({
  agents = [],
  tier = 'L1',
  failedProviders = [],
  counters = {},
  hardStopOnNoEligibleTier = true,
} = {}) {
  const required = canonicalTier(tier) || 'L1';
  const minRank = TIER_RANK[required];
  const failed = failedProviderSet(failedProviders);
  const excluded = { paused: [], paceCapped: [], failed: [] };
  const eligible = [];
  for (const agent of asAgentList(agents)) {
    const agentTier = subtaskTierForAgent(agent);
    if (!agentTier || TIER_RANK[agentTier] < minRank) continue;
    const paused = agentPaused(agent);
    const paceCapped = agentPaceCapped(agent);
    const providerFailed = agentProviderFailed(agent, failed);
    if (paused) excluded.paused.push(agent.id);
    if (paceCapped) excluded.paceCapped.push(agent.id);
    if (providerFailed) excluded.failed.push(agent.id);
    if (!paused && !paceCapped && !providerFailed) eligible.push(agent);
  }
  if (eligible.length > 0 || hardStopOnNoEligibleTier === false) {
    return { action: 'proceed', hardStop: null, eligible, excluded, awaited: false };
  }
  return {
    action: 'hard_stop',
    hardStop: {
      reason: HARD_STOP_REASON,
      tier: required,
      counters: {
        totalSubtasks: finiteNumber(counters.totalSubtasks),
        initialPlanSubtaskCount: finiteNumber(counters.initialPlanSubtaskCount) === null
          ? null
          : Math.floor(counters.initialPlanSubtaskCount),
        reviewCycle: nonNegativeInt(counters.reviewCycle),
        missingVerdictCycles: nonNegativeInt(counters.missingVerdictCycles),
        replanCount: nonNegativeInt(counters.replanCount),
      },
      excluded,
    },
    eligible,
    excluded,
    awaited: false,
  };
}

/**
 * P0 runs at the tier the signals would require and overrides S1–S4.
 * A miss does not raise the stored floor and does not wait on paused,
 * pace-capped, failed-provider, or below-tier agents.
 */
export function evaluateSubtaskEscalation({
  record = {},
  totalSubtasks = 0,
  agents = [],
  failedProviders = [],
  thresholds = GROWTH_SIGNAL_DEFAULTS,
  hardStopOnNoEligibleTier = true,
} = {}) {
  const metadata = normalizeSubtaskEscalation(record);
  const counters = {
    totalSubtasks: nonNegativeInt(totalSubtasks),
    initialPlanSubtaskCount: metadata.initialPlanSubtaskCount,
    reviewCycle: metadata.reviewCycle,
    missingVerdictCycles: metadata.missingVerdictCycles,
    replanCount: metadata.replanCount,
  };
  const signals = evaluateGrowthSignals(counters, thresholds);
  const requiredTier = applySignalFloor(metadata.tierFloor, signals, counters, thresholds);
  const gate = evaluateP0({
    agents,
    tier: requiredTier,
    failedProviders,
    counters,
    hardStopOnNoEligibleTier,
  });
  if (gate.action === 'hard_stop') {
    return {
      action: 'hard_stop',
      hardStop: gate.hardStop,
      signals,
      metadata,
      eligible: [],
      excluded: gate.excluded,
      awaited: false,
      deltaPlan: false,
    };
  }
  const next = { ...metadata, tier: requiredTier, tierFloor: requiredTier };
  return {
    action: 'proceed',
    hardStop: null,
    signals,
    metadata: next,
    eligible: gate.eligible,
    excluded: gate.excluded,
    awaited: false,
    deltaPlan: signals.S1 === true || signals.S2 === true,
  };
}
