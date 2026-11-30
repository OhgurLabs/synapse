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
});

const RANGES = Object.freeze({
  maxRetriesBeforeConsult: [1, 20],
  maxConsultsPerTask: [1, 20],
  maxEscalationHops: [1, 10],
  consultTimeoutSec: [5, 600],
});

const FILE_NAME = 'escalation-policy.json';
const MAX_RECORDS = 200;

export class EscalationPolicyError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'EscalationPolicyError';
    this.code = 'INVALID_POLICY';
    this.statusCode = statusCode;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertRange(key, value) {
  const [min, max] = RANGES[key];
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new EscalationPolicyError(`${key} must be an integer from ${min} to ${max}`);
  }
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
 * `partial` allows a subset. `allowNull` lets a project override clear one field.
 */
export function validateEscalationPolicy(input, { partial = false, allowNull = false } = {}) {
  if (!isPlainObject(input)) {
    throw new EscalationPolicyError('Escalation policy must be an object');
  }
  const errors = [];
  for (const key of Object.keys(input)) {
    if (!POLICY_KEYS.includes(key)) errors.push(`Unknown field "${key}"`);
  }
  if (errors.length) throw new EscalationPolicyError(errors.join('; '));
  if (!partial) {
    for (const key of POLICY_KEYS) {
      if (!(key in input)) errors.push(`Missing field "${key}"`);
    }
    if (errors.length) throw new EscalationPolicyError(errors.join('; '));
  }
  const out = {};
  for (const key of POLICY_KEYS) {
    if (!(key in input)) continue;
    const value = input[key];
    if (value === null && allowNull) {
      out[key] = null;
      continue;
    }
    if (key === 'enabled' || key === 'preferCrossProvider' || key === 'escalateToHumanOnL3Block') {
      if (typeof value !== 'boolean') throw new EscalationPolicyError(`${key} must be a boolean`);
      out[key] = value;
    } else if (key === 'defaultTierByRole') {
      out[key] = assertTierMap(value, { allowNull });
    } else {
      assertRange(key, value);
      out[key] = value;
    }
  }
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

export function tierForAgent(agent, policy = DEFAULT_ESCALATION_POLICY) {
  if (agent?.escalationTier && AGENT_TIERS.includes(agent.escalationTier)) return agent.escalationTier;
  const role = agent?.role;
  const mapped = policy?.defaultTierByRole?.[role];
  return AGENT_TIERS.includes(mapped) ? mapped : 'L1';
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
