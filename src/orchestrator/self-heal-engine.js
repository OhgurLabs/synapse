/**
 * self-heal-engine.js
 *
 * Bounded self-heal remediation engine, config persistence, and additive
 * SQLite WAL state store (`self_heal_remediations`, `self_heal_budget_ledger`,
 * `self_heal_incidents`).
 *
 * Design guarantees:
 * - A01: Opens SQLite strictly via src/persistence/sqlite-provider.js (never
 *   imports better-sqlite3 directly). Adds only remediation/budget/incident
 *   tables; never alters M2's `self_heal_findings` schema/CHECK constraints
 *   or existing operator tables (`campaigns`, `milestones`, `tasks`, `subtasks`).
 * - A08: All incident records are scrubbed with `scrubEnvAndSecrets` and
 *   `redactAuditValue` from src/orchestrator/self-audit-harvester.js.
 * - D06/A13: Fail-closed defaults (`selfHealEnabled: false`, `allowP2: false`,
 *   `tier1AutoMergeEnabled: false`, `blast_radius_tier` default `2`).
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  GOVERNANCE_GLOBS,
  GOVERNANCE_PREFIXES,
  GOVERNANCE_SOURCE_FILES,
  isGovernancePath,
} from '../governance.js';
import { openDatabase, applyStandardPragmas } from '../persistence/sqlite-provider.js';
import {
  createSubtaskWorktree,
  createSubtaskWorktreeLocked,
  discardSubtaskWorktree,
  discardSubtaskWorktreeLocked,
  findProtectedVaultPaths,
} from './git-worktrees.js';
import {
  selectCrossProviderReviewer,
  createCrossProviderReviewSubtask,
} from './cross-provider-review.js';
import { loadSettingsOverrides, saveSettingsOverride } from './settings-overrides-store.js';
import { scrubEnvAndSecrets, redactAuditValue } from './self-audit-harvester.js';
import { countFindings, getFinding, listFindings } from './self-heal-findings-store.js';
import {
  checkTriageIndependence,
  normalizeRepoRelativePath,
} from './verify-bug-findings.js';
import {
  isTargetAutoMergePaused,
  promoteWithCanary,
  verifyOperatorApprovalPin,
} from './self-heal-canary.js';

export {
  assertTier1AutoMergeAllowed,
  DEFAULT_CANARY_HEALTH_URL,
  DEFAULT_CANARY_INTERVAL_MS,
  DEFAULT_CANARY_TIMEOUT_MS,
  DEFAULT_CANARY_WINDOW_MS,
  evaluateTier1AutoMergeGate,
  executeTier1AutoMerge,
  FULL_COMMIT_SHA_RE,
  isTargetAutoMergePaused,
  monitorCanaryHealth,
  promoteWithCanary,
  resumeTargetAutoMerge,
  rollbackTier1Merge,
  validateReviewReceipt,
  verifyOperatorApprovalPin,
} from './self-heal-canary.js';

export const SELF_HEAL_SETTINGS_SECTION = 'selfHeal';

export const VALID_REMEDIATION_STATES = new Set([
  'queued',
  'healing',
  'promoting',
  'dismissed',
  'needs_operator_attention',
  'awaiting_operator_approval',
  'resolved',
  'halted',
]);

export const ACTIVE_REMEDIATION_STATES = Object.freeze([
  'queued',
  'healing',
  'promoting',
  'awaiting_operator_approval',
]);

const TERMINAL_REMEDIATION_PRUNE_STATES = new Set(['resolved', 'dismissed']);

const PRE_MERGE_REVIEW_REJECTION_CODES = new Set([
  'REVIEW_RECEIPT_MISSING',
  'INVALID_REVIEW_RECEIPT',
  'REVIEW_NOT_PASSED',
  'REPAIR_PROVIDER_MISMATCH',
  'INVALID_REPAIR_PROVIDER',
  'SAME_PROVIDER_REVIEW',
  'REPAIR_AGENT_MISMATCH',
  'REVIEW_AGENT_MISMATCH',
  'MISSING_REVIEWED_SHA',
  'INVALID_REVIEWED_SHA',
  'MISSING_HEAD_SHA',
  'INVALID_HEAD_SHA',
  'REVIEWED_SHA_MISMATCH',
]);

export const VALID_BLAST_RADIUS_TIERS = new Set([1, 2]);

export const VALID_INCIDENT_SEVERITIES = new Set([
  'info',
  'warn',
  'error',
  'critical',
]);

export const DEFAULT_SELF_HEAL_CONFIG = Object.freeze({
  selfHealEnabled: false,
  allowP2: false,
  tier1AutoMergeEnabled: false,
  maxHealsPerDay: 3,
  cooldownHours: 24,
  maxRetries: 2,
});

export const SELF_HEAL_CONFIG_LIMITS = Object.freeze({
  maxHealsPerDay: Object.freeze({ min: 0, max: 100 }),
  cooldownHours: Object.freeze({ min: 0, max: 24 * 365 }),
  maxRetries: Object.freeze({ min: 0, max: 10 }),
});

const ALLOWED_CONFIG_KEYS = new Set(Object.keys(DEFAULT_SELF_HEAL_CONFIG));
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const ENGINE_TABLE_NAMES = Object.freeze([
  'self_heal_remediations',
  'self_heal_budget_ledger',
  'self_heal_incidents',
]);

const SELF_HEAL_REMEDIATIONS_COLUMNS = Object.freeze([
  'finding_id',
  'project_id',
  'state',
  'cooldown_until',
  'retry_count',
  'campaign_id',
  'milestone_id',
  'task_id',
  'blast_radius_tier',
  'blast_radius_reasons_json',
  'worktree_path',
  'subtask_branch',
  'worktree_attempt_id',
  'repair_provider',
  'review_provider',
  'last_error',
  'dismiss_reason',
  'created_at',
  'updated_at',
  'last_attempt_at',
  'resolved_at',
  'dismissed_at',
  'halted_at',
]);

function buildSelfHealRemediationsTableSql(tableName = 'self_heal_remediations') {
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
  finding_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN (
    'queued',
    'healing',
    'promoting',
    'dismissed',
    'needs_operator_attention',
    'awaiting_operator_approval',
    'resolved',
    'halted'
  )),
  cooldown_until TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  campaign_id TEXT,
  milestone_id TEXT,
  task_id TEXT,
  blast_radius_tier INTEGER NOT NULL DEFAULT 2 CHECK (blast_radius_tier IN (1, 2)),
  blast_radius_reasons_json TEXT NOT NULL DEFAULT '[]',
  worktree_path TEXT,
  subtask_branch TEXT,
  worktree_attempt_id TEXT,
  repair_provider TEXT,
  review_provider TEXT,
  last_error TEXT,
  dismiss_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_attempt_at TEXT,
  resolved_at TEXT,
  dismissed_at TEXT,
  halted_at TEXT
);`;
}

const SELF_HEAL_REMEDIATIONS_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_self_heal_remediations_project_state
  ON self_heal_remediations (project_id, state);
CREATE INDEX IF NOT EXISTS idx_self_heal_remediations_project_task
  ON self_heal_remediations (project_id, task_id);
CREATE INDEX IF NOT EXISTS idx_self_heal_remediations_project_cooldown
  ON self_heal_remediations (project_id, cooldown_until);
CREATE INDEX IF NOT EXISTS idx_self_heal_remediations_project_updated
  ON self_heal_remediations (project_id, updated_at DESC);
`;

const ENGINE_SCHEMA_SQL = `
${buildSelfHealRemediationsTableSql('self_heal_remediations')}
${SELF_HEAL_REMEDIATIONS_INDEXES_SQL}

CREATE TABLE IF NOT EXISTS self_heal_budget_ledger (
  ledger_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  utc_day TEXT NOT NULL CHECK (length(utc_day) = 10),
  finding_id TEXT NOT NULL,
  task_id TEXT,
  campaign_id TEXT,
  milestone_id TEXT,
  status TEXT NOT NULL DEFAULT 'dispatched' CHECK (status IN ('dispatched', 'released')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_self_heal_budget_ledger_project_day
  ON self_heal_budget_ledger (project_id, utc_day, status);
CREATE INDEX IF NOT EXISTS idx_self_heal_budget_ledger_project_finding
  ON self_heal_budget_ledger (project_id, finding_id);

CREATE TABLE IF NOT EXISTS self_heal_incidents (
  incident_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  finding_id TEXT,
  task_id TEXT,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warn', 'error', 'critical')),
  message TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_self_heal_incidents_project_created
  ON self_heal_incidents (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_self_heal_incidents_project_finding
  ON self_heal_incidents (project_id, finding_id);
`;

export class SelfHealEngineError extends Error {
  constructor(message, code = 'INVALID_INPUT', details = undefined) {
    super(message);
    this.name = 'SelfHealEngineError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function assertDbHandle(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.pragma !== 'function' || typeof db.prepare !== 'function') {
    throw new SelfHealEngineError('A valid SQLite database handle is required', 'INVALID_DB');
  }
}

function normalizeRequiredString(value, fieldName, code = 'MISSING_REQUIRED_FIELD') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new SelfHealEngineError(`${fieldName} is required and must be a non-empty string`, code);
  }
  return value.trim();
}

function normalizeOptionalString(value, fieldName) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new SelfHealEngineError(`${fieldName} must be a string or null`, 'INVALID_INPUT');
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeTimestamp(value) {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== 'string' || !value.trim()) {
    throw new SelfHealEngineError('timestamp must be a non-empty ISO string', 'INVALID_TIMESTAMP');
  }
  return value.trim();
}

function tableExists(db, tableName) {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(tableName);
  return Boolean(row);
}

function parseJsonArray(raw) {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw) {
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function rowToRemediation(row) {
  if (!row) return null;
  return {
    findingId: row.finding_id,
    projectId: row.project_id,
    state: row.state,
    cooldownUntil: row.cooldown_until ?? null,
    retryCount: row.retry_count,
    campaignId: row.campaign_id ?? null,
    milestoneId: row.milestone_id ?? null,
    taskId: row.task_id ?? null,
    blastRadiusTier: row.blast_radius_tier,
    blastRadiusReasons: parseJsonArray(row.blast_radius_reasons_json),
    blastRadiusReasonsJson: row.blast_radius_reasons_json,
    worktreePath: row.worktree_path ?? null,
    subtaskBranch: row.subtask_branch ?? null,
    worktreeAttemptId: row.worktree_attempt_id ?? null,
    repairProvider: row.repair_provider ?? null,
    reviewProvider: row.review_provider ?? null,
    lastError: row.last_error ?? null,
    dismissReason: row.dismiss_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAttemptAt: row.last_attempt_at ?? null,
    resolvedAt: row.resolved_at ?? null,
    dismissedAt: row.dismissed_at ?? null,
    haltedAt: row.halted_at ?? null,
  };
}

function rowToIncident(row) {
  if (!row) return null;
  return {
    incidentId: row.incident_id,
    projectId: row.project_id,
    findingId: row.finding_id ?? null,
    taskId: row.task_id ?? null,
    eventType: row.event_type,
    severity: row.severity,
    message: row.message,
    details: parseJsonObject(row.details_json),
    detailsJson: row.details_json,
    createdAt: row.created_at,
  };
}

// ─── Database Lifecycle ──────────────────────────────────────────────────────

/**
 * Open a per-project SQLite WAL database configured for the self-heal engine
 * and idempotently create the additive remediation, budget ledger, and
 * incident tables when writable.
 *
 * @param {string} dbPath
 * @param {Object} [options]
 * @returns {import('../persistence/sqlite-provider.js').Database}
 */
export function openSelfHealEngineDb(dbPath, options = {}) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) {
    throw new SelfHealEngineError('dbPath must be a non-empty string', 'INVALID_DB_PATH');
  }
  const readonly = Boolean(options.readonly);
  if (!readonly && dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = openDatabase(dbPath, {
    timeout: 5000,
    wal: true,
    ...options,
    readonly,
  });
  if (!readonly) {
    ensureSelfHealEngineTables(db);
  }
  return db;
}

/**
 * Enforce WAL mode (when writable) and idempotently create the additive
 * `self_heal_remediations`, `self_heal_budget_ledger`, and
 * `self_heal_incidents` tables without altering `self_heal_findings` or any
 * operator tables (`campaigns`, `milestones`, `tasks`, `subtasks`).
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @returns {import('../persistence/sqlite-provider.js').Database}
 */
function migrateSelfHealRemediationsPromotingState(db) {
  const tableRow = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'self_heal_remediations'",
  ).get();
  if (!tableRow || typeof tableRow.sql !== 'string') return;
  if (/'promoting'/.test(tableRow.sql)) return;

  const existingCols = new Set(
    db.pragma('table_info(self_heal_remediations)').map((col) => col.name),
  );
  const copyCols = SELF_HEAL_REMEDIATIONS_COLUMNS.filter((col) => existingCols.has(col));
  if (copyCols.length === 0) {
    throw new SelfHealEngineError(
      'Cannot migrate self_heal_remediations table: no recognized columns found',
      'SCHEMA_MIGRATION_FAILED',
    );
  }
  const colList = copyCols.join(', ');
  const migrateTx = db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS self_heal_remediations__promoting_mig');
    db.exec(buildSelfHealRemediationsTableSql('self_heal_remediations__promoting_mig'));
    db.exec(
      `INSERT INTO self_heal_remediations__promoting_mig (${colList}) SELECT ${colList} FROM self_heal_remediations`,
    );
    db.exec('DROP TABLE self_heal_remediations');
    db.exec('ALTER TABLE self_heal_remediations__promoting_mig RENAME TO self_heal_remediations');
    db.exec(SELF_HEAL_REMEDIATIONS_INDEXES_SQL);
  });
  migrateTx();
}

export function ensureSelfHealEngineTables(db) {
  assertDbHandle(db);
  if (db.readonly) {
    const missing = ENGINE_TABLE_NAMES.filter((name) => !tableExists(db, name));
    if (missing.length > 0) {
      throw new SelfHealEngineError(
        `Missing self-heal engine table(s) in read-only database: ${missing.join(', ')}`,
        'READONLY_DB',
        { missing },
      );
    }
    return db;
  }
  db.pragma('journal_mode = WAL');
  applyStandardPragmas(db);
  db.exec(ENGINE_SCHEMA_SQL);
  migrateSelfHealRemediationsPromotingState(db);
  ensureSelfHealRemediationColumns(db);
  return db;
}

function ensureSelfHealRemediationColumns(db) {
  const existingCols = new Set(
    db.pragma('table_info(self_heal_remediations)').map((col) => col.name),
  );
  if (!existingCols.has('worktree_attempt_id')) {
    db.exec('ALTER TABLE self_heal_remediations ADD COLUMN worktree_attempt_id TEXT');
  }
}

/**
 * Collect active self-heal worktree attempt IDs, paths, and branches for
 * non-terminal remediations (`queued`, `healing`, `promoting`,
 * `awaiting_operator_approval`) so heartbeat orphan pruning cannot delete
 * them even when the linked task has already reached a terminal status.
 * Also returns `prunableAttemptIds` for `resolved`/`dismissed` remediations
 * so stale execution-contract pins on closed findings do not block pruning.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {string|null} [projectId=null]
 * @returns {{ attemptIds: Set<string>, referencedWorktreePaths: Set<string>, referencedBranches: Set<string>, prunableAttemptIds: Set<string> }}
 */
export function collectActiveSelfHealWorktreeTargets(db, projectId = null) {
  const attemptIds = new Set();
  const referencedWorktreePaths = new Set();
  const referencedBranches = new Set();
  const prunableAttemptIds = new Set();

  if (!db || typeof db.prepare !== 'function' || typeof db.pragma !== 'function') {
    return { attemptIds, referencedWorktreePaths, referencedBranches, prunableAttemptIds };
  }
  if (!tableExists(db, 'self_heal_remediations')) {
    return { attemptIds, referencedWorktreePaths, referencedBranches, prunableAttemptIds };
  }
  const cols = new Set(
    db.pragma('table_info(self_heal_remediations)').map((col) => col.name),
  );
  const hasAttemptCol = cols.has('worktree_attempt_id');
  const selectCols = hasAttemptCol
    ? 'state, worktree_path, subtask_branch, worktree_attempt_id'
    : 'state, worktree_path, subtask_branch';
  const normalizedProjectId = typeof projectId === 'string' && projectId.trim()
    ? projectId.trim()
    : null;
  const rows = normalizedProjectId
    ? db.prepare(
        `SELECT ${selectCols} FROM self_heal_remediations WHERE project_id = ?`,
      ).all(normalizedProjectId)
    : db.prepare(
        `SELECT ${selectCols} FROM self_heal_remediations`,
      ).all();

  const activeStates = new Set(ACTIVE_REMEDIATION_STATES);
  for (const row of rows) {
    if (!row) continue;
    const attId = hasAttemptCol && typeof row.worktree_attempt_id === 'string'
      ? row.worktree_attempt_id.trim()
      : '';
    if (activeStates.has(row.state)) {
      if (attId) attemptIds.add(attId);
      if (typeof row.worktree_path === 'string' && row.worktree_path.trim()) {
        referencedWorktreePaths.add(row.worktree_path.trim());
      }
      if (typeof row.subtask_branch === 'string' && row.subtask_branch.trim()) {
        const br = row.subtask_branch.trim().replace(/^refs\/heads\//, '');
        if (br) referencedBranches.add(br);
      }
    } else if (TERMINAL_REMEDIATION_PRUNE_STATES.has(row.state) && attId) {
      prunableAttemptIds.add(attId);
    }
  }

  return { attemptIds, referencedWorktreePaths, referencedBranches, prunableAttemptIds };
}

// ─── Config Validation & Persistence ─────────────────────────────────────────

/**
 * Validate a self-heal configuration object or patch.
 * Rejects non-objects, reserved prototype keys, unknown keys, wrong types,
 * and out-of-range numeric bounds.
 *
 * @param {Object} input
 * @param {{ partial?: boolean }} [options]
 * @returns {Object} Normalized validated config (full if `partial` is false).
 */
export function validateSelfHealConfig(input, options = {}) {
  const partial = Boolean(options?.partial);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SelfHealEngineError('Self-heal config must be a plain object', 'INVALID_CONFIG');
  }

  const normalized = {};
  const ownKeys = Object.getOwnPropertyNames(input);

  for (const key of ownKeys) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new SelfHealEngineError(`Reserved config key is forbidden: ${key}`, 'RESERVED_CONFIG_KEY', { key });
    }
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new SelfHealEngineError(`Unknown self-heal config key: ${key}`, 'UNKNOWN_CONFIG_KEY', { key });
    }
    const value = input[key];
    if (value === undefined) continue;

    if (key === 'selfHealEnabled' || key === 'allowP2' || key === 'tier1AutoMergeEnabled') {
      if (typeof value !== 'boolean') {
        throw new SelfHealEngineError(`${key} must be a boolean`, 'INVALID_CONFIG_VALUE', { key, value });
      }
      normalized[key] = value;
      continue;
    }

    if (key === 'maxHealsPerDay' || key === 'maxRetries') {
      const limits = SELF_HEAL_CONFIG_LIMITS[key];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < limits.min || value > limits.max) {
        throw new SelfHealEngineError(
          `${key} must be an integer between ${limits.min} and ${limits.max}`,
          'INVALID_CONFIG_VALUE',
          { key, value, min: limits.min, max: limits.max },
        );
      }
      normalized[key] = value;
      continue;
    }

    if (key === 'cooldownHours') {
      const limits = SELF_HEAL_CONFIG_LIMITS.cooldownHours;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < limits.min || value > limits.max) {
        throw new SelfHealEngineError(
          `cooldownHours must be a finite number between ${limits.min} and ${limits.max}`,
          'INVALID_CONFIG_VALUE',
          { key, value, min: limits.min, max: limits.max },
        );
      }
      normalized[key] = value;
    }
  }

  if (partial) {
    return normalized;
  }
  return { ...DEFAULT_SELF_HEAL_CONFIG, ...normalized };
}

/**
 * Load persisted self-heal configuration from settings-overrides-store.js
 * section `'selfHeal'`. Fails closed to `DEFAULT_SELF_HEAL_CONFIG` if the
 * persisted section is missing or invalid.
 *
 * @param {string} synapseDir
 * @param {{ strict?: boolean }} [options]
 * @returns {Object} Full validated self-heal config.
 */
export function loadSelfHealConfig(synapseDir, options = {}) {
  const strict = Boolean(options?.strict);
  if (typeof synapseDir !== 'string' || !synapseDir.trim()) {
    if (strict) {
      throw new SelfHealEngineError('synapseDir must be a non-empty string', 'INVALID_SYNAPSE_DIR');
    }
    return { ...DEFAULT_SELF_HEAL_CONFIG };
  }

  const overrides = loadSettingsOverrides(synapseDir);
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    return { ...DEFAULT_SELF_HEAL_CONFIG };
  }
  if (!Object.prototype.hasOwnProperty.call(overrides, SELF_HEAL_SETTINGS_SECTION)) {
    return { ...DEFAULT_SELF_HEAL_CONFIG };
  }

  const rawSection = overrides[SELF_HEAL_SETTINGS_SECTION];
  if (rawSection === undefined) {
    return { ...DEFAULT_SELF_HEAL_CONFIG };
  }

  if (strict) {
    return validateSelfHealConfig(rawSection, { partial: false });
  }
  try {
    return validateSelfHealConfig(rawSection, { partial: false });
  } catch {
    return { ...DEFAULT_SELF_HEAL_CONFIG };
  }
}

/**
 * Validate and persist self-heal configuration via settings-overrides-store.js
 * under section `'selfHeal'`.
 *
 * @param {string} synapseDir
 * @param {Object} patch
 * @param {{ replace?: boolean }} [options]
 * @returns {Object} Full persisted self-heal config.
 */
export function saveSelfHealConfig(synapseDir, patch, options = {}) {
  const dir = normalizeRequiredString(synapseDir, 'synapseDir', 'INVALID_SYNAPSE_DIR');
  const validatedPatch = validateSelfHealConfig(patch, { partial: true });
  const base = options?.replace ? { ...DEFAULT_SELF_HEAL_CONFIG } : loadSelfHealConfig(dir);
  const next = validateSelfHealConfig({ ...base, ...validatedPatch }, { partial: false });
  saveSettingsOverride(dir, SELF_HEAL_SETTINGS_SECTION, next);
  return { ...next };
}

// ─── Redacted Incident Persistence (A08) ─────────────────────────────────────

/**
 * Persist a secret-redacted incident record into `self_heal_incidents`.
 * All message text and structured details are scrubbed via
 * `scrubEnvAndSecrets` and `redactAuditValue` (A08).
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object} Stored incident record.
 */
function insertIncidentRow(db, input) {
  if (!input || typeof input !== 'object') {
    throw new SelfHealEngineError('recordIncident requires an input object', 'INVALID_INPUT');
  }

  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const eventType = normalizeRequiredString(input.eventType, 'eventType', 'MISSING_REQUIRED_FIELD');
  const findingId = normalizeOptionalString(input.findingId, 'findingId');
  const taskId = normalizeOptionalString(input.taskId, 'taskId');
  const rawMessage = normalizeRequiredString(input.message, 'message', 'MISSING_REQUIRED_FIELD');
  const severity = input.severity === undefined ? 'info' : input.severity;
  if (typeof severity !== 'string' || !VALID_INCIDENT_SEVERITIES.has(severity)) {
    throw new SelfHealEngineError(`Invalid incident severity: ${String(severity)}`, 'INVALID_SEVERITY');
  }

  const redactOptions = input.redactOptions && typeof input.redactOptions === 'object'
    ? input.redactOptions
    : {};
  const message = scrubEnvAndSecrets(rawMessage, redactOptions);
  const redactedDetails = input.details !== undefined
    ? redactAuditValue(input.details, redactOptions)
    : {};
  let detailsJson;
  try {
    detailsJson = JSON.stringify(redactedDetails);
  } catch {
    detailsJson = JSON.stringify({ error: 'non_serializable_details' });
  }

  const incidentId = normalizeOptionalString(input.incidentId, 'incidentId')
    || `inc_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const createdAt = normalizeTimestamp(input.createdAt);

  db.prepare(`
    INSERT INTO self_heal_incidents (
      incident_id,
      project_id,
      finding_id,
      task_id,
      event_type,
      severity,
      message,
      details_json,
      created_at
    ) VALUES (
      @incident_id,
      @project_id,
      @finding_id,
      @task_id,
      @event_type,
      @severity,
      @message,
      @details_json,
      @created_at
    )
  `).run({
    incident_id: incidentId,
    project_id: projectId,
    finding_id: findingId,
    task_id: taskId,
    event_type: eventType,
    severity,
    message,
    details_json: detailsJson,
    created_at: createdAt,
  });

  const row = db.prepare('SELECT * FROM self_heal_incidents WHERE incident_id = ?').get(incidentId);
  return rowToIncident(row);
}

export function recordIncident(db, input) {
  assertDbHandle(db);
  ensureSelfHealEngineTables(db);
  return insertIncidentRow(db, input);
}

/**
 * List project-scoped redacted incident records ordered newest-first.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} options
 * @returns {Object[]}
 */
export function listIncidents(db, options) {
  assertDbHandle(db);
  if (!options || typeof options !== 'object') {
    throw new SelfHealEngineError('listIncidents requires an options object', 'INVALID_INPUT');
  }
  const projectId = normalizeRequiredString(options.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  if (!tableExists(db, 'self_heal_incidents')) {
    return [];
  }

  const conditions = ['project_id = ?'];
  const params = [projectId];
  if (options.findingId !== undefined && options.findingId !== null) {
    conditions.push('finding_id = ?');
    params.push(normalizeRequiredString(options.findingId, 'findingId', 'MISSING_REQUIRED_FIELD'));
  }

  let sql = `SELECT * FROM self_heal_incidents WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, incident_id ASC`;
  if (options.limit !== undefined) {
    if (typeof options.limit !== 'number' || !Number.isInteger(options.limit) || options.limit < 0) {
      throw new SelfHealEngineError('limit must be an integer >= 0', 'INVALID_LIMIT');
    }
    sql += ' LIMIT ?';
    params.push(options.limit);
  }
  return db.prepare(sql).all(...params).map(rowToIncident);
}

// ─── Read Helpers Joining self_heal_findings ─────────────────────────────────

const VALID_APPROVAL_MERGE_STATUSES = new Set(['merged', 'unmerged', 'unknown']);

/**
 * Check whether an exact 40-hex commit SHA is already reachable from
 * `refs/heads/<targetBranch>` in `projectDir` via
 * `git merge-base --is-ancestor`. Fails safely to `'unmerged'` when the commit
 * object is absent from the target repo or not an ancestor, and to `'unknown'`
 * when the repo/target ref cannot be inspected.
 *
 * @param {{ projectDir?: string | null, approvedSha?: string | null, targetBranch?: string | null }} input
 * @returns {{ status: 'merged' | 'unmerged' | 'unknown', merged: boolean, targetBranch: string | null, targetSha: string | null, approvedSha: string | null, reason: string | null }}
 */
export function verifyCommitMergedIntoTarget(input = {}) {
  const rawSha = typeof input?.approvedSha === 'string' ? input.approvedSha.trim().toLowerCase() : '';
  const approvedSha = /^[a-f0-9]{40}$/.test(rawSha) ? rawSha : null;
  const rawTargetBranch = typeof input?.targetBranch === 'string' && input.targetBranch.trim()
    ? input.targetBranch.trim()
    : 'main';
  const targetBranch = rawTargetBranch && !rawTargetBranch.includes('\0') && !rawTargetBranch.startsWith('-')
    ? rawTargetBranch
    : null;
  const projectDir = typeof input?.projectDir === 'string' && input.projectDir.trim() && !input.projectDir.includes('\0')
    ? input.projectDir.trim()
    : null;

  if (!approvedSha) {
    return { status: 'unknown', merged: false, targetBranch, targetSha: null, approvedSha: null, reason: 'invalid_approved_sha' };
  }
  if (!projectDir) {
    return { status: 'unknown', merged: false, targetBranch, targetSha: null, approvedSha, reason: 'no_project_dir' };
  }
  try {
    if (!statSync(projectDir).isDirectory()) {
      return { status: 'unknown', merged: false, targetBranch, targetSha: null, approvedSha, reason: 'project_dir_missing' };
    }
  } catch {
    return { status: 'unknown', merged: false, targetBranch, targetSha: null, approvedSha, reason: 'project_dir_missing' };
  }
  if (!targetBranch || /[\u0000-\u001f\u007f\s~^:?*\[\\]|\.\.|@\{/.test(targetBranch) || targetBranch.startsWith('refs/')) {
    return { status: 'unknown', merged: false, targetBranch: null, targetSha: null, approvedSha, reason: 'invalid_target_branch' };
  }

  const gitBase = ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
  const gitOpts = { cwd: projectDir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] };

  let targetSha = null;
  try {
    execFileSync('/usr/bin/git', [...gitBase, 'check-ref-format', '--branch', targetBranch], gitOpts);
    const resolvedTarget = execFileSync(
      '/usr/bin/git',
      [...gitBase, 'show-ref', '--verify', '--hash', '--', `refs/heads/${targetBranch}`],
      gitOpts,
    ).trim().toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(resolvedTarget)) {
      return { status: 'unknown', merged: false, targetBranch, targetSha: null, approvedSha, reason: 'target_branch_unresolved' };
    }
    const targetType = execFileSync('/usr/bin/git', [...gitBase, 'cat-file', '-t', '--', resolvedTarget], gitOpts).trim();
    if (targetType !== 'commit') {
      return { status: 'unknown', merged: false, targetBranch, targetSha: null, approvedSha, reason: 'target_not_commit' };
    }
    targetSha = resolvedTarget;
  } catch {
    return { status: 'unknown', merged: false, targetBranch, targetSha: null, approvedSha, reason: 'target_branch_unresolved' };
  }

  try {
    const approvedType = execFileSync('/usr/bin/git', [...gitBase, 'cat-file', '-t', '--', approvedSha], gitOpts).trim();
    if (approvedType !== 'commit') {
      return { status: 'unmerged', merged: false, targetBranch, targetSha, approvedSha, reason: 'commit_not_in_target_repo' };
    }
  } catch {
    return { status: 'unmerged', merged: false, targetBranch, targetSha, approvedSha, reason: 'commit_not_in_target_repo' };
  }

  try {
    execFileSync('/usr/bin/git', [...gitBase, 'merge-base', '--is-ancestor', '--', approvedSha, targetSha], gitOpts);
    return { status: 'merged', merged: true, targetBranch, targetSha, approvedSha, reason: null };
  } catch (err) {
    if (err && err.status === 1) {
      return { status: 'unmerged', merged: false, targetBranch, targetSha, approvedSha, reason: 'not_ancestor_of_target' };
    }
    return { status: 'unknown', merged: false, targetBranch, targetSha, approvedSha, reason: 'ancestry_check_failed' };
  }
}

function normalizeApprovalMergeCheck(input, approvedSha) {
  const explicit = input?.mergeCheck;
  if (explicit && typeof explicit === 'object' && !Array.isArray(explicit) && VALID_APPROVAL_MERGE_STATUSES.has(explicit.status)) {
    const status = explicit.status;
    return {
      status,
      merged: status === 'merged',
      targetBranch: normalizeOptionalString(explicit.targetBranch, 'targetBranch'),
      targetSha: normalizeOptionalString(explicit.targetSha, 'targetSha'),
      approvedSha,
      reason: normalizeOptionalString(explicit.reason, 'reason'),
    };
  }
  if (typeof input?.projectDir === 'string' && input.projectDir.trim()) {
    return verifyCommitMergedIntoTarget({
      projectDir: input.projectDir,
      approvedSha,
      targetBranch: typeof input.targetBranch === 'string' && input.targetBranch.trim()
        ? input.targetBranch.trim()
        : 'main',
    });
  }
  return {
    status: 'unknown',
    merged: false,
    targetBranch: normalizeOptionalString(input?.targetBranch, 'targetBranch'),
    targetSha: null,
    approvedSha,
    reason: 'no_project_dir',
  };
}

function attachLatestResolutionMergeInfo(db, projectId, remediations) {
  const list = Array.isArray(remediations) ? remediations : (remediations ? [remediations] : []);
  const resolved = list.filter((r) => r && r.state === 'resolved' && r.findingId);
  if (resolved.length === 0 || !tableExists(db, 'self_heal_incidents')) {
    return;
  }
  const targetIds = new Set(resolved.map((r) => r.findingId));
  const latestByFinding = new Map();
  const rows = db.prepare(`
    SELECT finding_id, event_type, details_json
    FROM self_heal_incidents
    WHERE project_id = ?
      AND event_type IN ('finding_approved_and_closed', 'repair_review_passed_tier1')
      AND finding_id IS NOT NULL
    ORDER BY created_at DESC, incident_id DESC
  `).all(projectId);
  for (const row of rows) {
    if (!targetIds.has(row.finding_id) || latestByFinding.has(row.finding_id)) continue;
    latestByFinding.set(row.finding_id, row);
    if (latestByFinding.size === targetIds.size) break;
  }
  for (const rem of resolved) {
    const inc = latestByFinding.get(rem.findingId);
    if (!inc) continue;
    const details = parseJsonObject(inc.details_json);
    if (inc.event_type === 'finding_approved_and_closed' && VALID_APPROVAL_MERGE_STATUSES.has(details.mergeStatus)) {
      rem.mergeStatus = details.mergeStatus;
      rem.merged = details.mergeStatus === 'merged';
      rem.approvedSha = typeof details.approvedSha === 'string' ? details.approvedSha : null;
      rem.targetBranch = typeof details.targetBranch === 'string' ? details.targetBranch : null;
      rem.targetSha = typeof details.targetSha === 'string' ? details.targetSha : null;
    } else if (inc.event_type === 'repair_review_passed_tier1' && details.merged === true) {
      rem.mergeStatus = 'merged';
      rem.merged = true;
      rem.approvedSha = typeof details.reviewedSha === 'string'
        ? details.reviewedSha
        : (typeof details.mergeCommitSha === 'string' ? details.mergeCommitSha : null);
      rem.targetBranch = typeof details.targetBranch === 'string' ? details.targetBranch : null;
      rem.targetSha = typeof details.mergeCommitSha === 'string' ? details.mergeCommitSha : null;
    }
  }
}

/**
 * Retrieve a single finding joined with its remediation state row (or `null`
 * if no remediation record exists yet). Returns `null` when the finding itself
 * does not exist for `projectId`.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {string} projectId
 * @param {string} findingId
 * @returns {Object|null}
 */
export function getFindingWithRemediation(db, projectId, findingId) {
  assertDbHandle(db);
  const finding = getFinding(db, projectId, findingId);
  if (!finding) return null;

  let remediation = null;
  if (tableExists(db, 'self_heal_remediations')) {
    const row = db.prepare(
      'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
    ).get(finding.projectId, finding.findingId);
    remediation = rowToRemediation(row);
    attachLatestResolutionMergeInfo(db, finding.projectId, remediation);
  }

  return {
    ...finding,
    remediation,
  };
}

/**
 * List project-scoped findings from `self_heal_findings` enriched with their
 * corresponding `self_heal_remediations` row (or `null`).
 *
 * Supports all `listFindings` filters (`status`, `severity`, `filePath`,
 * `limit`, `offset`) plus optional `remediationState` filter.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} options
 * @returns {Object[]}
 */
export function listFindingsWithRemediation(db, options) {
  assertDbHandle(db);
  if (!options || typeof options !== 'object') {
    throw new SelfHealEngineError('listFindingsWithRemediation requires an options object', 'INVALID_INPUT');
  }

  const hasRemediationState = options.remediationState !== undefined;
  let remediationState;
  if (hasRemediationState) {
    if (typeof options.remediationState !== 'string' || !VALID_REMEDIATION_STATES.has(options.remediationState)) {
      throw new SelfHealEngineError(
        `Invalid remediationState: ${String(options.remediationState)}`,
        'INVALID_REMEDIATION_STATE',
      );
    }
    remediationState = options.remediationState;
  }

  let limit;
  let offset;
  if (options.limit !== undefined) {
    if (typeof options.limit !== 'number' || !Number.isInteger(options.limit) || options.limit < 0) {
      throw new SelfHealEngineError('limit must be an integer >= 0', 'INVALID_LIMIT');
    }
    limit = options.limit;
  }
  if (options.offset !== undefined) {
    if (typeof options.offset !== 'number' || !Number.isInteger(options.offset) || options.offset < 0) {
      throw new SelfHealEngineError('offset must be an integer >= 0', 'INVALID_OFFSET');
    }
    offset = options.offset;
  }

  const findingQuery = {
    projectId: options.projectId,
    status: options.status,
    severity: options.severity,
    filePath: options.filePath,
  };
  if (!hasRemediationState) {
    if (limit !== undefined) findingQuery.limit = limit;
    if (offset !== undefined) findingQuery.offset = offset;
  }

  const findings = listFindings(db, findingQuery);
  if (findings.length === 0) return [];

  const hasTable = tableExists(db, 'self_heal_remediations');
  const remediationMap = new Map();
  if (hasTable) {
    const projectId = findings[0].projectId;
    const rows = db.prepare(
      'SELECT * FROM self_heal_remediations WHERE project_id = ?',
    ).all(projectId);
    for (const row of rows) {
      remediationMap.set(row.finding_id, rowToRemediation(row));
    }
    attachLatestResolutionMergeInfo(db, projectId, Array.from(remediationMap.values()));
  }

  let joined = findings.map((finding) => ({
    ...finding,
    remediation: remediationMap.get(finding.findingId) ?? null,
  }));

  if (hasRemediationState) {
    joined = joined.filter((item) => item.remediation?.state === remediationState);
    const start = offset ?? 0;
    const end = limit !== undefined ? start + limit : undefined;
    joined = joined.slice(start, end);
  }

  return joined;
}

/**
 * Count project-scoped findings matching the same filters as
 * `listFindingsWithRemediation` (`status`, `severity`, `filePath`,
 * `remediationState`) while ignoring pagination (`limit`, `offset`).
 * Safe for read-only databases and returns `0` when tables are absent.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} options
 * @returns {number}
 */
export function countFindingsWithRemediation(db, options) {
  assertDbHandle(db);
  if (!options || typeof options !== 'object') {
    throw new SelfHealEngineError('countFindingsWithRemediation requires an options object', 'INVALID_INPUT');
  }

  const hasRemediationState = options.remediationState !== undefined;
  if (!hasRemediationState) {
    return countFindings(db, {
      projectId: options.projectId,
      status: options.status,
      severity: options.severity,
      filePath: options.filePath,
    });
  }

  if (typeof options.remediationState !== 'string' || !VALID_REMEDIATION_STATES.has(options.remediationState)) {
    throw new SelfHealEngineError(
      `Invalid remediationState: ${String(options.remediationState)}`,
      'INVALID_REMEDIATION_STATE',
    );
  }

  if (!tableExists(db, 'self_heal_remediations')) {
    return 0;
  }

  return listFindingsWithRemediation(db, {
    projectId: options.projectId,
    status: options.status,
    severity: options.severity,
    filePath: options.filePath,
    remediationState: options.remediationState,
  }).length;
}

// ─── Blast-Radius Classifier & Autonomous Promotion Guards (D06/A13) ─────────

const NORMALIZED_GOVERNANCE_GLOBS = new Set(
  GOVERNANCE_GLOBS.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()),
);
const NORMALIZED_GOVERNANCE_PREFIXES = GOVERNANCE_PREFIXES.map(
  (p) => p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase(),
);
const NORMALIZED_GOVERNANCE_SOURCE_FILES = new Set(
  GOVERNANCE_SOURCE_FILES.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()),
);

const CONTROL_SOURCE_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx)$/;
const TIER2_TEST_FILE_RE = /^(?:src|tests?)\/(?:[a-zA-Z0-9._-]+\/)*([a-zA-Z0-9._-]+)\.(?:test|spec)\.(?:js|mjs|cjs|ts|tsx|jsx)$/i;

const EXPLICIT_CONTROL_TEST_FILES = new Set([
  'src/orchestrator/admin-restart.test.js',
  'src/orchestrator/api-escalation-policy-fence.test.js',
  'src/orchestrator/drain-and-pr-diff-3bugs.test.js',
  'src/orchestrator/drain-restart-wait.test.js',
  'src/orchestrator/git-branches-merge-dirty.test.js',
  'src/orchestrator/git-branches-prebranch-nondestructive.test.js',
  'src/orchestrator/git-worktrees-async-lock.test.js',
  'src/orchestrator/graceful-drain.test.js',
  'src/orchestrator/lifecycle-escalation-plan.test.js',
  'src/orchestrator/lifecycle-escalation-requeue.test.js',
  'src/orchestrator/lifecycle-escalation-review.test.js',
  'src/orchestrator/lifecycle-missing-verdict-recovery.test.js',
  'src/orchestrator/loop-auto-approval.test.js',
  'src/orchestrator/noop-coding-guard.test.js',
  'src/orchestrator/opt3-review-nondrop.test.js',
  'src/orchestrator/plan-empty-delta-verdict-gate.test.js',
  'src/orchestrator/pr-risk-api.test.js',
  'src/orchestrator/repair-chain-review.test.js',
  'src/orchestrator/phase2-and-3-standards-pr.test.js',
  'src/orchestrator/recovery-promotion.test.js',
  'src/orchestrator/review-rejection-promotion.test.js',
  'src/orchestrator/review-verdict-gate.test.js',
  'src/orchestrator/reviewer-shell-and-nofix-guard.test.js',
  'src/orchestrator/strategist-approval-and-race.test.js',
  'src/orchestrator/strategist-verbatim-merge-gate.test.js',
  'src/reviewtask.test.js',
  'test/integration/approval-gate-e2e.test.js',
  'test/integration/approval-timeout.test.js',
  'test/integration/approve-command-audit-logging.test.js',
  'test/integration/campaign-approval-cross-project.test.js',
  'test/integration/webhook-approval-flow.test.js',
  'test/orchestrator/approve-command.test.js',
  'test/reviewer-selection.test.js',
  'test/unit/approval-audit-trail.test.js',
  'test/unit/approval-timeout-real-manager.test.js',
  'test/unit/approval-timeout-scenarios.test.js',
  'test/unit/approval-timeout-watcher-edge-cases.test.js',
  'test/unit/milestone-auto-approval.test.js',
]);

const controlSourceStemsCache = new WeakMap();

function getControlSourceStems(rules) {
  let cached = controlSourceStemsCache.get(rules);
  if (cached) return cached;
  const lists = rules?.lists || {};
  cached = new Set(
    [
      ...NORMALIZED_GOVERNANCE_SOURCE_FILES,
      ...(lists.governanceSourceFiles || []),
      ...(lists.explicitGovernanceFiles || []),
    ]
      .filter((p) => CONTROL_SOURCE_EXT_RE.test(p))
      .map((p) => p.slice(p.lastIndexOf('/') + 1).replace(CONTROL_SOURCE_EXT_RE, '').toLowerCase()),
  );
  controlSourceStemsCache.set(rules, cached);
  return cached;
}

// Input validation, not policy: stays in code so no rules file can relax it.
const AMBIGUOUS_PATH_RE = /[*?[\]{}]|%(?:2e|2f|5c)|^~/i;

// ─── Blast-Radius Rules (data) ───────────────────────────────────────────────
// The rules live in blast-radius-rules.json so they can also be read from a git
// commit. An unknown key is rejected: ignoring a list this code does not know
// would silently drop protection. New keys need a new schemaVersion.

const BLAST_RADIUS_RULES_SCHEMA_VERSION = 1;
const BLAST_RADIUS_RULE_LISTS = [
  'governanceGlobs',
  'governancePrefixes',
  'governanceSourceFiles',
  'explicitGovernanceFiles',
  'explicitGovernancePrefixes',
  'explicitAuthFiles',
  'explicitRbacFiles',
  'explicitSandboxFiles',
  'explicitSandboxPrefixes',
  'explicitConfigSecretsFiles',
];
const BLAST_RADIUS_RULE_PATTERNS = [
  'governance',
  'auth',
  'rbac',
  'sandbox',
  'configSecrets',
  'dotenvFile',
  'secretExtension',
  'protectedVault',
  'tier1Ui',
  'tier1TestPath',
  'tier1InlineTest',
  'tier1Code',
];

/** Only objects built by parseBlastRadiusRules are accepted by the classifier. */
const parsedBlastRadiusRules = new WeakSet();

function rejectRules(message) {
  throw new SelfHealEngineError(`Invalid blast-radius rules: ${message}`, 'INVALID_BLAST_RADIUS_RULES');
}

function assertExactKeys(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    rejectRules(`${label} must be an object`);
  }
  const missing = keys.filter((key) => !Object.hasOwn(value, key));
  const unknown = Object.keys(value).filter((key) => !keys.includes(key));
  if (missing.length > 0 || unknown.length > 0) {
    rejectRules(`${label} has ${missing.length} missing and ${unknown.length} unknown keys`);
  }
}

function parseRuleList(value, label) {
  if (!Array.isArray(value) || value.length === 0) {
    rejectRules(`${label} must be a non-empty array`);
  }
  return Object.freeze(value.map((entry) => {
    // Paths are matched lowercased, so an unnormalized entry would never match.
    const normalized = typeof entry === 'string'
      ? entry.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
      : '';
    if (!normalized || normalized !== normalized.trim()) {
      rejectRules(`${label} entries must be non-empty strings without surrounding whitespace`);
    }
    return normalized;
  }));
}

function parseRulePattern(value, label) {
  assertExactKeys(value, ['source', 'flags'], label);
  if (typeof value.source !== 'string' || !value.source) {
    rejectRules(`${label}.source must be a non-empty string`);
  }
  // "g" and "y" would make test() stateful between paths.
  if (value.flags !== '' && value.flags !== 'i') {
    rejectRules(`${label}.flags must be "" or "i"`);
  }
  try {
    return new RegExp(value.source, value.flags);
  } catch {
    return rejectRules(`${label}.source is not a valid regular expression`);
  }
}

/**
 * Strictly parse the text of a blast-radius rules file. Throws
 * `SelfHealEngineError` (`INVALID_BLAST_RADIUS_RULES`) on any defect.
 *
 * @param {string} text
 * @returns {Object} Parsed rules for `classifyBlastRadius(paths, { rules })`.
 */
export function parseBlastRadiusRules(text) {
  if (typeof text !== 'string') rejectRules('text must be a string');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    rejectRules('text is not valid JSON');
  }
  assertExactKeys(raw, ['schemaVersion', 'lists', 'patterns'], 'rules');
  if (raw.schemaVersion !== BLAST_RADIUS_RULES_SCHEMA_VERSION) {
    rejectRules('unknown schemaVersion');
  }
  assertExactKeys(raw.lists, BLAST_RADIUS_RULE_LISTS, 'lists');
  assertExactKeys(raw.patterns, BLAST_RADIUS_RULE_PATTERNS, 'patterns');

  const lists = {};
  for (const key of BLAST_RADIUS_RULE_LISTS) {
    lists[key] = parseRuleList(raw.lists[key], `lists.${key}`);
  }
  const patterns = {};
  for (const key of BLAST_RADIUS_RULE_PATTERNS) {
    patterns[key] = parseRulePattern(raw.patterns[key], `patterns.${key}`);
  }
  const rules = Object.freeze({
    schemaVersion: raw.schemaVersion,
    lists: Object.freeze(lists),
    patterns: Object.freeze(patterns),
  });
  parsedBlastRadiusRules.add(rules);
  return rules;
}

/**
 * Read once at load so the rules match the running code. A defect must not stop
 * the server from booting: null rules classify every path as Tier 2.
 */
function loadBundledBlastRadiusRules() {
  try {
    return parseBlastRadiusRules(
      readFileSync(new URL('./blast-radius-rules.json', import.meta.url), 'utf8'),
    );
  } catch {
    return null;
  }
}

const BUNDLED_BLAST_RADIUS_RULES = loadBundledBlastRadiusRules();

function safePathLabel(raw) {
  if (typeof raw === 'string') return raw;
  if (raw === null) return 'null';
  if (raw === undefined) return 'undefined';
  try {
    return String(raw);
  } catch {
    return '[unprintable]';
  }
}

function classifySinglePath(rawPath, baseDir, rules) {
  const norm = normalizeRepoRelativePath(rawPath);
  if (!norm.ok) {
    return {
      input: rawPath,
      normalizedPath: null,
      tier: 2,
      category: 'invalid_path',
      reasons: [`invalid_path:${norm.code.toLowerCase()}`],
    };
  }

  const file = norm.file;
  const lower = file.toLowerCase();
  const { lists, patterns } = rules;
  const hasPrefix = (prefixes) => prefixes.some((prefix) => lower.startsWith(prefix));

  if (AMBIGUOUS_PATH_RE.test(file)) {
    return {
      input: rawPath,
      normalizedPath: file,
      tier: 2,
      category: 'ambiguous_path',
      reasons: ['ambiguous_path'],
    };
  }

  const tier2Reasons = [];
  let primaryCategory = null;
  const addReason = (category, reason = category) => {
    if (!primaryCategory) primaryCategory = category;
    if (!tier2Reasons.includes(reason)) tier2Reasons.push(reason);
  };

  // Governance globs, prefixes, source files, and isGovernancePath() check.
  // The running code's own lists are a floor that `rules` can add to, not remove.
  if (isGovernancePath(resolve(baseDir, file), baseDir)) {
    addReason('governance', 'governance_path');
  }
  if (NORMALIZED_GOVERNANCE_GLOBS.has(lower) || lists.governanceGlobs.includes(lower)) {
    addReason('governance', 'governance_glob');
  }
  if (hasPrefix(NORMALIZED_GOVERNANCE_PREFIXES) || hasPrefix(lists.governancePrefixes)) {
    addReason('governance', 'governance_prefix');
  }
  if (NORMALIZED_GOVERNANCE_SOURCE_FILES.has(lower) || lists.governanceSourceFiles.includes(lower)) {
    addReason('governance', 'governance_source_file');
  }
  if (
    lists.explicitGovernanceFiles.includes(lower)
    || hasPrefix(lists.explicitGovernancePrefixes)
    || patterns.governance.test(lower)
  ) {
    addReason('governance', 'governance');
  }
  const controlTestMatch = TIER2_TEST_FILE_RE.exec(lower);
  if (
    EXPLICIT_CONTROL_TEST_FILES.has(lower)
    || (controlTestMatch && getControlSourceStems(rules).has(controlTestMatch[1]))
  ) {
    addReason('governance', 'governance_control_test');
  }

  // Protected vault paths (reuse git-worktrees.js helper; also check lowercased).
  if (
    findProtectedVaultPaths([file, lower]).length > 0
    || patterns.protectedVault.test(file)
    || patterns.protectedVault.test(lower)
  ) {
    addReason('protected_vault', 'protected_vault_path');
  }

  // Auth paths.
  if (lists.explicitAuthFiles.includes(lower) || patterns.auth.test(lower)) {
    addReason('auth', 'auth');
  }

  // RBAC paths.
  if (lists.explicitRbacFiles.includes(lower) || patterns.rbac.test(lower)) {
    addReason('rbac', 'rbac');
  }

  // Sandbox / containment paths.
  if (
    lists.explicitSandboxFiles.includes(lower)
    || hasPrefix(lists.explicitSandboxPrefixes)
    || patterns.sandbox.test(lower)
  ) {
    addReason('sandbox_containment', 'sandbox_containment');
  }

  // Config / secrets paths.
  if (
    lists.explicitConfigSecretsFiles.includes(lower)
    || patterns.configSecrets.test(lower)
    || patterns.dotenvFile.test(lower)
    || patterns.secretExtension.test(lower)
  ) {
    addReason('config_secrets', 'config_secrets');
  }

  if (tier2Reasons.length > 0) {
    return {
      input: rawPath,
      normalizedPath: file,
      tier: 2,
      category: primaryCategory,
      reasons: tier2Reasons,
    };
  }

  // Explicit Tier-1 allowlist: isolated non-auth/non-governance code, UI, and tests.
  if (patterns.tier1TestPath.test(file) || patterns.tier1InlineTest.test(file)) {
    return {
      input: rawPath,
      normalizedPath: file,
      tier: 1,
      category: 'tier1_test',
      reasons: ['tier1_test'],
    };
  }
  if (patterns.tier1Ui.test(file)) {
    return {
      input: rawPath,
      normalizedPath: file,
      tier: 1,
      category: 'tier1_ui',
      reasons: ['tier1_ui'],
    };
  }
  if (patterns.tier1Code.test(file)) {
    return {
      input: rawPath,
      normalizedPath: file,
      tier: 1,
      category: 'tier1_code',
      reasons: ['tier1_code'],
    };
  }

  // Fail closed: any unmapped path defaults to Tier 2 (operator Approve & Close).
  return {
    input: rawPath,
    normalizedPath: file,
    tier: 2,
    category: 'unmapped_path',
    reasons: ['unmapped_path'],
  };
}

/**
 * Fail-closed blast-radius classifier (D06/A13).
 *
 * - Reuses `isGovernancePath`, `GOVERNANCE_GLOBS`, `GOVERNANCE_PREFIXES`, and
 *   `GOVERNANCE_SOURCE_FILES` from `src/governance.js`.
 * - Reuses `findProtectedVaultPaths` from `src/orchestrator/git-worktrees.js`.
 * - Normalizes repo-relative paths via `normalizeRepoRelativePath` from
 *   `src/orchestrator/verify-bug-findings.js`.
 * - Classifies auth, RBAC, governance, sandbox/containment, config/secrets,
 *   protected vault paths, empty/malformed/traversal/ambiguous/unmapped paths
 *   as Tier 2 (`autoMergeAllowed: false`, `requiresOperatorApproval: true`).
 * - Classifies isolated non-protected code, UI, and test files as Tier 1
 *   (auto-merge remains gated separately by `tier1AutoMergeEnabled`).
 * - Uses the bundled blast-radius-rules.json unless `rules` from
 *   `parseBlastRadiusRules` is given. Any other `rules` value is Tier 2.
 *
 * @param {string[]} paths
 * @param {{ baseDir?: string, rules?: Object }} [options]
 * @returns {{
 *   tier: 1 | 2,
 *   classification: 'tier1' | 'tier2',
 *   autoMergeAllowed: boolean,
 *   requiresOperatorApproval: boolean,
 *   reasons: string[],
 *   normalizedPaths: string[],
 *   tier1Paths: string[],
 *   tier2Paths: string[],
 *   pathResults: Array<Object>
 * }}
 */
export function classifyBlastRadius(paths, options = {}) {
  const baseDir = resolve(
    typeof options?.baseDir === 'string' && options.baseDir.trim()
      ? options.baseDir
      : process.cwd(),
  );

  if (!Array.isArray(paths)) {
    return {
      tier: 2,
      classification: 'tier2',
      autoMergeAllowed: false,
      requiresOperatorApproval: true,
      reasons: ['invalid_paths_input'],
      normalizedPaths: [],
      tier1Paths: [],
      tier2Paths: [],
      pathResults: [],
    };
  }

  if (paths.length === 0) {
    return {
      tier: 2,
      classification: 'tier2',
      autoMergeAllowed: false,
      requiresOperatorApproval: true,
      reasons: ['empty_paths'],
      normalizedPaths: [],
      tier1Paths: [],
      tier2Paths: [],
      pathResults: [],
    };
  }

  const rules = options?.rules === undefined ? BUNDLED_BLAST_RADIUS_RULES : options.rules;
  if (!parsedBlastRadiusRules.has(rules)) {
    return {
      tier: 2,
      classification: 'tier2',
      autoMergeAllowed: false,
      requiresOperatorApproval: true,
      reasons: ['invalid_rules'],
      normalizedPaths: [],
      tier1Paths: [],
      tier2Paths: paths.map(safePathLabel),
      pathResults: [],
    };
  }

  const pathResults = [];
  const normalizedPaths = [];
  const tier1Paths = [];
  const tier2Paths = [];
  const tier2Reasons = new Set();
  const tier1Reasons = new Set();
  let hasTier2 = false;

  for (const rawPath of paths) {
    const res = classifySinglePath(rawPath, baseDir, rules);
    pathResults.push(res);
    if (res.normalizedPath !== null) {
      normalizedPaths.push(res.normalizedPath);
    }
    if (res.tier === 2) {
      hasTier2 = true;
      tier2Paths.push(res.normalizedPath ?? safePathLabel(rawPath));
      for (const reason of res.reasons) tier2Reasons.add(reason);
    } else {
      tier1Paths.push(res.normalizedPath);
      for (const reason of res.reasons) tier1Reasons.add(reason);
    }
  }

  if (hasTier2) {
    return {
      tier: 2,
      classification: 'tier2',
      autoMergeAllowed: false,
      requiresOperatorApproval: true,
      reasons: [...tier2Reasons],
      normalizedPaths,
      tier1Paths,
      tier2Paths,
      pathResults,
    };
  }

  return {
    tier: 1,
    classification: 'tier1',
    autoMergeAllowed: true,
    requiresOperatorApproval: false,
    reasons: [...tier1Reasons],
    normalizedPaths,
    tier1Paths,
    tier2Paths: [],
    pathResults,
  };
}

function collectCandidatePaths(target) {
  const collected = [];
  let hasInvalidContainer = false;

  if (Array.isArray(target.pathResults)) {
    for (const entry of target.pathResults) {
      if (entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'input')) {
        collected.push(entry.input);
      } else if (entry && typeof entry === 'object' && typeof entry.normalizedPath === 'string') {
        collected.push(entry.normalizedPath);
      } else {
        hasInvalidContainer = true;
      }
    }
  }

  for (const key of ['paths', 'changedPaths', 'files']) {
    if (Object.prototype.hasOwnProperty.call(target, key) && target[key] !== undefined) {
      if (Array.isArray(target[key])) {
        collected.push(...target[key]);
      } else {
        hasInvalidContainer = true;
      }
    }
  }

  for (const key of ['filePath', 'file', 'path']) {
    if (Object.prototype.hasOwnProperty.call(target, key) && target[key] !== undefined) {
      collected.push(target[key]);
    }
  }

  return { collected, hasInvalidContainer };
}

/**
 * Evaluate whether a finding (or blast-radius classification result) may be
 * autonomously promoted/auto-merged without explicit operator Approve & Close.
 *
 * Always fails closed:
 * - Malformed/null target -> refused (Tier 2).
 * - Any path classifying as Tier 2 (or pre-classified as Tier 2) -> unconditionally
 *   refused even when `tier1AutoMergeEnabled: true`.
 * - Tier-1 finding with `tier1AutoMergeEnabled !== true` -> refused.
 * - Never accepts hand-crafted `{ tier: 1, autoMergeAllowed: true }` stubs without
 *   re-classifying the underlying repo-relative paths.
 *
 * @param {Object} findingOrClassification
 * @param {{ config?: Object, tier1AutoMergeEnabled?: boolean, baseDir?: string }} [options]
 * @returns {{
 *   allowed: boolean,
 *   code: string,
 *   reason: string,
 *   tier: 1 | 2,
 *   requiresOperatorApproval: boolean,
 *   reasons: string[],
 *   classification: Object
 * }}
 */
export function canAutoPromoteFinding(findingOrClassification, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const config = opts.config && typeof opts.config === 'object' ? opts.config : opts;
  const tier1AutoMergeEnabled = config?.tier1AutoMergeEnabled === true;
  // Promotion is always judged by the bundled rules, never by caller-supplied ones.
  const classifyOptions = { baseDir: opts.baseDir };

  if (!findingOrClassification || typeof findingOrClassification !== 'object' || Array.isArray(findingOrClassification)) {
    const classification = classifyBlastRadius(null, classifyOptions);
    return {
      allowed: false,
      code: 'INVALID_PROMOTION_TARGET',
      reason: 'Promotion target must be a valid finding or blast-radius classification object',
      tier: 2,
      requiresOperatorApproval: true,
      reasons: ['invalid_promotion_target'],
      classification,
    };
  }

  const { collected, hasInvalidContainer } = collectCandidatePaths(findingOrClassification);
  const preclassifiedTier2 = findingOrClassification.tier === 2
    || findingOrClassification.classification === 'tier2'
    || findingOrClassification.autoMergeAllowed === false
    || findingOrClassification.remediation?.blastRadiusTier === 2;

  const classification = hasInvalidContainer
    ? classifyBlastRadius(null, classifyOptions)
    : classifyBlastRadius(collected, classifyOptions);

  if (preclassifiedTier2) {
    const existingReasons = Array.isArray(findingOrClassification.reasons)
      ? findingOrClassification.reasons.filter((r) => typeof r === 'string' && r.trim())
      : [];
    const mergedReasons = [...new Set([
      ...existingReasons,
      ...(classification.tier === 2 ? classification.reasons : ['tier2_preclassified']),
    ])];
    const effectiveClassification = classification.tier === 2
      ? classification
      : {
          ...classification,
          tier: 2,
          classification: 'tier2',
          autoMergeAllowed: false,
          requiresOperatorApproval: true,
          reasons: mergedReasons,
        };
    return {
      allowed: false,
      code: 'TIER2_OPERATOR_APPROVAL_REQUIRED',
      reason: `Tier-2 finding requires explicit operator Approve & Close (${mergedReasons.join(', ')})`,
      tier: 2,
      requiresOperatorApproval: true,
      reasons: mergedReasons,
      classification: effectiveClassification,
    };
  }

  if (classification.tier !== 1 || !classification.autoMergeAllowed) {
    return {
      allowed: false,
      code: 'TIER2_OPERATOR_APPROVAL_REQUIRED',
      reason: `Tier-2 finding requires explicit operator Approve & Close (${classification.reasons.join(', ')})`,
      tier: 2,
      requiresOperatorApproval: true,
      reasons: classification.reasons,
      classification,
    };
  }

  if (!tier1AutoMergeEnabled) {
    return {
      allowed: false,
      code: 'TIER1_AUTO_MERGE_DISABLED',
      reason: 'Tier-1 auto-merge is disabled (tier1AutoMergeEnabled !== true)',
      tier: 1,
      requiresOperatorApproval: true,
      reasons: ['tier1_auto_merge_disabled'],
      classification,
    };
  }

  return {
    allowed: true,
    code: 'AUTO_PROMOTION_ALLOWED',
    reason: 'Tier-1 finding eligible for auto-merge under tier1AutoMergeEnabled=true',
    tier: 1,
    requiresOperatorApproval: false,
    reasons: [],
    classification,
  };
}

/**
 * Assert that autonomous promotion is permitted for the given finding or
 * classification. Throws `SelfHealEngineError` whenever `canAutoPromoteFinding`
 * denies promotion (fail closed; D06/A13).
 *
 * @param {Object} findingOrClassification
 * @param {{ config?: Object, tier1AutoMergeEnabled?: boolean, baseDir?: string }} [options]
 * @returns {Object} The allowed decision returned by `canAutoPromoteFinding`.
 */
export function assertPromotionAllowed(findingOrClassification, options = {}) {
  const decision = canAutoPromoteFinding(findingOrClassification, options);
  if (!decision.allowed) {
    throw new SelfHealEngineError(decision.reason, decision.code, decision);
  }
  return decision;
}

// ─── Time, Cooldown & Guardrail Helpers ──────────────────────────────────────

export const VALID_ELIGIBLE_FINDING_STATUSES = new Set([
  'verified',
  'triaged',
]);

const TERMINAL_TASK_STATUSES = new Set([
  'done',
  'failed',
  'cancelled',
  'archived',
]);

const HALT_ACTIVE_STATES = Object.freeze(['queued', 'healing', 'promoting']);

function parseClockMs(now) {
  if (now === undefined || now === null) return Date.now();
  if (typeof now === 'number') {
    if (!Number.isFinite(now)) {
      throw new SelfHealEngineError('now timestamp must be finite', 'INVALID_TIMESTAMP');
    }
    return now;
  }
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms)) {
      throw new SelfHealEngineError('now Date must be valid', 'INVALID_TIMESTAMP');
    }
    return ms;
  }
  if (typeof now === 'string' && now.trim()) {
    const ms = Date.parse(now.trim());
    if (!Number.isFinite(ms)) {
      throw new SelfHealEngineError(`Invalid ISO timestamp: ${now}`, 'INVALID_TIMESTAMP');
    }
    return ms;
  }
  throw new SelfHealEngineError('now must be an ISO string, Date, epoch ms, or undefined', 'INVALID_TIMESTAMP');
}

function toUtcDay(now) {
  return new Date(parseClockMs(now)).toISOString().slice(0, 10);
}

function computeCooldownUntil(cooldownHours, nowMs) {
  const limits = SELF_HEAL_CONFIG_LIMITS.cooldownHours;
  if (
    typeof cooldownHours !== 'number'
    || !Number.isFinite(cooldownHours)
    || cooldownHours < limits.min
    || cooldownHours > limits.max
  ) {
    throw new SelfHealEngineError(
      `cooldownHours must be a finite number between ${limits.min} and ${limits.max}`,
      'INVALID_CONFIG_VALUE',
      { key: 'cooldownHours', value: cooldownHours, min: limits.min, max: limits.max },
    );
  }
  if (cooldownHours === 0) return null;
  return new Date(nowMs + cooldownHours * 3600_000).toISOString();
}

function resolveEffectiveConfig(options = {}) {
  if (options && typeof options === 'object' && options.config !== undefined) {
    return validateSelfHealConfig(options.config, { partial: false });
  }
  if (options && typeof options === 'object' && typeof options.synapseDir === 'string' && options.synapseDir.trim()) {
    return loadSelfHealConfig(options.synapseDir);
  }
  return { ...DEFAULT_SELF_HEAL_CONFIG };
}

function redactErrorText(rawValue, redactOptions = {}) {
  const text = rawValue instanceof Error ? (rawValue.message || String(rawValue)) : String(rawValue ?? '');
  return scrubEnvAndSecrets(text, redactOptions);
}

function isDaemonTask(task) {
  return Boolean(task) && typeof task === 'object' && String(task.type || '').trim().toLowerCase() === 'daemon';
}

/**
 * Retrieve a single remediation record scoped to `projectId` and `findingId`.
 * Returns `null` if the table or row does not exist.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {string} projectId
 * @param {string} findingId
 * @returns {Object|null}
 */
export function getRemediation(db, projectId, findingId) {
  assertDbHandle(db);
  const pid = normalizeRequiredString(projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const fid = normalizeRequiredString(findingId, 'findingId', 'MISSING_REQUIRED_FIELD');
  if (!tableExists(db, 'self_heal_remediations')) {
    return null;
  }
  const row = db.prepare(
    'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
  ).get(pid, fid);
  return rowToRemediation(row);
}

/**
 * Return true when a remediation's `cooldownUntil` timestamp is strictly in
 * the future relative to `now`.
 *
 * @param {Object|null|undefined} remediation
 * @param {string|number|Date} [now]
 * @returns {boolean}
 */
export function isCooldownActive(remediation, now = undefined) {
  if (!remediation || typeof remediation.cooldownUntil !== 'string' || !remediation.cooldownUntil.trim()) {
    return false;
  }
  const untilMs = Date.parse(remediation.cooldownUntil);
  if (!Number.isFinite(untilMs)) return false;
  return parseClockMs(now) < untilMs;
}

/**
 * Check whether a finding severity is eligible for self-heal dispatch.
 * P0 and P1 are eligible by default; P2 requires `allowP2 === true`.
 *
 * @param {string} severity
 * @param {Object} [config]
 * @returns {boolean}
 */
export function isFindingEligibleSeverity(severity, config = DEFAULT_SELF_HEAL_CONFIG) {
  if (severity === 'P0' || severity === 'P1') return true;
  if (severity === 'P2') return config?.allowP2 === true;
  return false;
}

/**
 * Check whether Pause all is active using an explicit boolean flag or
 * predicate callback. Fails closed (`true`) if the predicate throws.
 *
 * @param {Object} [options]
 * @returns {boolean}
 */
export function isPauseAllActive(options = {}) {
  if (!options || typeof options !== 'object') return false;
  if (options.pauseAllActive === true || options.paused === true) return true;
  if (typeof options.isPauseAllActive === 'function') {
    try {
      return Boolean(options.isPauseAllActive());
    } catch {
      return true;
    }
  }
  return false;
}

// ─── Daily Budget Ledger (maxHealsPerDay) ────────────────────────────────────

/**
 * Count dispatched self-heal budget ledger entries for `(projectId, utcDay)`.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {string} projectId
 * @param {{ utcDay?: string, now?: string|number|Date }} [options]
 * @returns {number}
 */
export function countDispatchedHealsForDay(db, projectId, options = {}) {
  assertDbHandle(db);
  const pid = normalizeRequiredString(projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  if (!tableExists(db, 'self_heal_budget_ledger')) {
    return 0;
  }
  const utcDay = options?.utcDay !== undefined
    ? normalizeRequiredString(options.utcDay, 'utcDay', 'INVALID_INPUT')
    : toUtcDay(options?.now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDay)) {
    throw new SelfHealEngineError(`utcDay must be YYYY-MM-DD (got ${utcDay})`, 'INVALID_INPUT');
  }
  const row = db.prepare(`
    SELECT COUNT(*) AS count
    FROM self_heal_budget_ledger
    WHERE project_id = ? AND utc_day = ? AND status = 'dispatched'
  `).get(pid, utcDay);
  return Number(row?.count || 0);
}

/**
 * Record a dispatched heal against the UTC daily budget ledger.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object} Stored ledger entry.
 */
function insertBudgetLedgerRow(db, input) {
  if (!input || typeof input !== 'object') {
    throw new SelfHealEngineError('recordBudgetDispatch requires an input object', 'INVALID_INPUT');
  }
  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const findingId = normalizeRequiredString(input.findingId, 'findingId', 'MISSING_REQUIRED_FIELD');
  const taskId = normalizeOptionalString(input.taskId, 'taskId');
  const campaignId = normalizeOptionalString(input.campaignId, 'campaignId');
  const milestoneId = normalizeOptionalString(input.milestoneId, 'milestoneId');
  const nowMs = parseClockMs(input.now ?? input.createdAt);
  const createdAt = new Date(nowMs).toISOString();
  const utcDay = input.utcDay !== undefined
    ? normalizeRequiredString(input.utcDay, 'utcDay', 'INVALID_INPUT')
    : createdAt.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDay)) {
    throw new SelfHealEngineError(`utcDay must be YYYY-MM-DD (got ${utcDay})`, 'INVALID_INPUT');
  }
  const ledgerId = normalizeOptionalString(input.ledgerId, 'ledgerId')
    || `led_${nowMs}_${randomUUID().slice(0, 8)}`;

  db.prepare(`
    INSERT INTO self_heal_budget_ledger (
      ledger_id,
      project_id,
      utc_day,
      finding_id,
      task_id,
      campaign_id,
      milestone_id,
      status,
      created_at
    ) VALUES (
      @ledger_id,
      @project_id,
      @utc_day,
      @finding_id,
      @task_id,
      @campaign_id,
      @milestone_id,
      'dispatched',
      @created_at
    )
  `).run({
    ledger_id: ledgerId,
    project_id: projectId,
    utc_day: utcDay,
    finding_id: findingId,
    task_id: taskId,
    campaign_id: campaignId,
    milestone_id: milestoneId,
    created_at: createdAt,
  });

  const row = db.prepare('SELECT * FROM self_heal_budget_ledger WHERE ledger_id = ?').get(ledgerId);
  return {
    ledgerId: row.ledger_id,
    projectId: row.project_id,
    utcDay: row.utc_day,
    findingId: row.finding_id,
    taskId: row.task_id ?? null,
    campaignId: row.campaign_id ?? null,
    milestoneId: row.milestone_id ?? null,
    status: row.status,
    createdAt: row.created_at,
  };
}

export function recordBudgetDispatch(db, input) {
  assertDbHandle(db);
  ensureSelfHealEngineTables(db);
  return insertBudgetLedgerRow(db, input);
}

/**
 * Mark a dispatched budget ledger entry as `released`.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {{ released: number }}
 */
export function releaseBudgetDispatch(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object') {
    throw new SelfHealEngineError('releaseBudgetDispatch requires an input object', 'INVALID_INPUT');
  }
  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  if (!tableExists(db, 'self_heal_budget_ledger')) {
    return { released: 0 };
  }
  if (input.ledgerId !== undefined && input.ledgerId !== null) {
    const ledgerId = normalizeRequiredString(input.ledgerId, 'ledgerId', 'INVALID_INPUT');
    const info = db.prepare(`
      UPDATE self_heal_budget_ledger
      SET status = 'released'
      WHERE project_id = ? AND ledger_id = ? AND status = 'dispatched'
    `).run(projectId, ledgerId);
    return { released: info.changes };
  }
  const findingId = normalizeRequiredString(input.findingId, 'findingId', 'MISSING_REQUIRED_FIELD');
  const utcDay = input.utcDay !== undefined
    ? normalizeRequiredString(input.utcDay, 'utcDay', 'INVALID_INPUT')
    : toUtcDay(input.now);
  const info = db.prepare(`
    UPDATE self_heal_budget_ledger
    SET status = 'released'
    WHERE project_id = ? AND finding_id = ? AND utc_day = ? AND status = 'dispatched'
  `).run(projectId, findingId, utcDay);
  return { released: info.changes };
}

/**
 * Compute UTC daily self-heal budget status for `projectId`.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {string} projectId
 * @param {Object} [options]
 * @returns {{ utcDay: string, used: number, limit: number, remaining: number, exhausted: boolean }}
 */
export function getDailyBudgetStatus(db, projectId, options = {}) {
  const config = resolveEffectiveConfig(options);
  const utcDay = options?.utcDay !== undefined
    ? normalizeRequiredString(options.utcDay, 'utcDay', 'INVALID_INPUT')
    : toUtcDay(options?.now);
  const used = countDispatchedHealsForDay(db, projectId, { utcDay });
  const limit = config.maxHealsPerDay;
  const remaining = Math.max(0, limit - used);
  return {
    utcDay,
    used,
    limit,
    remaining,
    exhausted: used >= limit,
  };
}

// ─── Guardrail Evaluation ────────────────────────────────────────────────────

function detectResolvedRegression(finding, remediation) {
  if (!finding || !remediation || remediation.state !== 'resolved') {
    return null;
  }
  if (!VALID_ELIGIBLE_FINDING_STATUSES.has(finding.status)) {
    return null;
  }
  if (typeof remediation.resolvedAt !== 'string' || !remediation.resolvedAt.trim()) {
    return null;
  }
  const resolvedMs = Date.parse(remediation.resolvedAt);
  if (!Number.isFinite(resolvedMs)) {
    return null;
  }

  const evidence = finding.evidence && typeof finding.evidence === 'object' && !Array.isArray(finding.evidence)
    ? finding.evidence
    : {};
  const candidates = [
    { source: 'evidence.verifiedAt', value: evidence.verifiedAt },
    { source: 'evidence.reopenedAt', value: evidence.reopenedAt },
  ];
  let latestMs = -Infinity;
  let latestIso = null;
  let latestSource = null;
  for (const { source, value: raw } of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > resolvedMs && ms > latestMs) {
      latestMs = ms;
      latestIso = raw.trim();
      latestSource = source;
    }
  }
  if (latestIso === null) {
    return null;
  }
  return {
    priorResolvedAt: remediation.resolvedAt,
    regressionDetectedAt: latestIso,
    regressionSource: latestSource,
  };
}

function markFindingResolved(db, projectId, findingId, updatedAt) {
  db.prepare(`
    UPDATE self_heal_findings
    SET status = 'resolved',
        updated_at = @updated_at
    WHERE project_id = @project_id
      AND finding_id = @finding_id
  `).run({
    project_id: projectId,
    finding_id: findingId,
    updated_at: updatedAt,
  });
}

/**
 * Deterministically evaluate all fail-closed remediation guardrails before
 * dispatching a self-heal repair task:
 * 1. Pause all kill switch (`PAUSE_ALL_ACTIVE`)
 * 2. `selfHealEnabled === true` (`SELF_HEAL_DISABLED`)
 * 3. Finding state checks (`FINDING_DISMISSED`, `ALREADY_HEALING`,
 *    `AWAITING_OPERATOR_APPROVAL`, `ALREADY_RESOLVED`)
 * 4. Severity gate: P0/P1 eligible; P2 requires `allowP2 === true` (`P2_NOT_ALLOWED`)
 * 5. Finding status gate: `verified` or `triaged` (`FINDING_NOT_ELIGIBLE_STATUS`)
 * 6. Per-finding cooldown window (`COOLDOWN_ACTIVE`)
 * 7. Daily budget cap against `self_heal_budget_ledger` (`DAILY_BUDGET_EXHAUSTED`)
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object} Decision object `{ allowed, code, reason, utcDay, used, limit, remaining, ... }`.
 */
export function evaluateSelfHealGuardrails(db, input = {}) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object') {
    throw new SelfHealEngineError('evaluateSelfHealGuardrails requires an input object', 'INVALID_INPUT');
  }
  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const config = resolveEffectiveConfig(input);
  const nowMs = parseClockMs(input.now);
  const utcDay = input.utcDay !== undefined
    ? normalizeRequiredString(input.utcDay, 'utcDay', 'INVALID_INPUT')
    : new Date(nowMs).toISOString().slice(0, 10);

  const used = countDispatchedHealsForDay(db, projectId, { utcDay });
  const limit = config.maxHealsPerDay;
  const remaining = Math.max(0, limit - used);
  const budgetMeta = { utcDay, used, limit, remaining };

  if (isPauseAllActive(input)) {
    return {
      allowed: false,
      code: 'PAUSE_ALL_ACTIVE',
      reason: 'Self-heal dispatch is halted because Pause all is active',
      ...budgetMeta,
    };
  }

  if (config.selfHealEnabled !== true) {
    return {
      allowed: false,
      code: 'SELF_HEAL_DISABLED',
      reason: 'Self-heal dispatch is disabled (selfHealEnabled !== true)',
      ...budgetMeta,
    };
  }

  const finding = input.finding ?? (
    input.findingId ? getFinding(db, projectId, input.findingId) : null
  );
  const remediation = input.remediation !== undefined
    ? input.remediation
    : (finding ? getRemediation(db, projectId, finding.findingId) : null);

  if (input.findingId && !finding) {
    return {
      allowed: false,
      code: 'FINDING_NOT_FOUND',
      reason: `Finding not found: ${input.findingId} (project ${projectId})`,
      findingId: input.findingId,
      ...budgetMeta,
    };
  }

  let regressionMeta = null;
  if (finding) {
    if (remediation?.state === 'dismissed') {
      return {
        allowed: false,
        code: 'FINDING_DISMISSED',
        reason: `Finding ${finding.findingId} is dismissed and cannot be healed`,
        findingId: finding.findingId,
        ...budgetMeta,
      };
    }
    if (remediation?.state === 'healing' || remediation?.state === 'promoting') {
      return {
        allowed: false,
        code: 'ALREADY_HEALING',
        reason: remediation.state === 'promoting'
          ? `Finding ${finding.findingId} is already promoting`
          : `Finding ${finding.findingId} is already healing`,
        findingId: finding.findingId,
        state: remediation.state,
        ...budgetMeta,
      };
    }
    if (remediation?.state === 'awaiting_operator_approval') {
      return {
        allowed: false,
        code: 'AWAITING_OPERATOR_APPROVAL',
        reason: `Finding ${finding.findingId} is awaiting operator Approve & Close`,
        findingId: finding.findingId,
        ...budgetMeta,
      };
    }
    if (remediation?.state === 'resolved') {
      const regression = detectResolvedRegression(finding, remediation);
      if (!regression) {
        return {
          allowed: false,
          code: 'ALREADY_RESOLVED',
          reason: `Finding ${finding.findingId} is already resolved`,
          findingId: finding.findingId,
          ...budgetMeta,
        };
      }
      regressionMeta = {
        isRegression: true,
        priorResolvedAt: regression.priorResolvedAt,
        regressionDetectedAt: regression.regressionDetectedAt,
        regressionSource: regression.regressionSource,
      };
    }

    if (finding.severity === 'P2' && config.allowP2 !== true) {
      return {
        allowed: false,
        code: 'P2_NOT_ALLOWED',
        reason: `P2 finding ${finding.findingId} excluded because allowP2 is false`,
        findingId: finding.findingId,
        severity: finding.severity,
        ...budgetMeta,
      };
    }
    if (!isFindingEligibleSeverity(finding.severity, config)) {
      return {
        allowed: false,
        code: 'INVALID_SEVERITY',
        reason: `Finding severity ${String(finding.severity)} is not eligible for self-heal`,
        findingId: finding.findingId,
        severity: finding.severity,
        ...budgetMeta,
      };
    }

    if (input.checkStatus !== false && !VALID_ELIGIBLE_FINDING_STATUSES.has(finding.status)) {
      return {
        allowed: false,
        code: 'FINDING_NOT_ELIGIBLE_STATUS',
        reason: `Finding ${finding.findingId} has status "${finding.status}" (requires verified or triaged)`,
        findingId: finding.findingId,
        status: finding.status,
        ...budgetMeta,
      };
    }

    if (isCooldownActive(remediation, nowMs)) {
      const cooldownUntilMs = Date.parse(remediation.cooldownUntil);
      return {
        allowed: false,
        code: 'COOLDOWN_ACTIVE',
        reason: `Finding ${finding.findingId} is in cooldown until ${remediation.cooldownUntil}`,
        findingId: finding.findingId,
        cooldownUntil: remediation.cooldownUntil,
        remainingCooldownMs: Math.max(0, cooldownUntilMs - nowMs),
        ...budgetMeta,
      };
    }

    if (remediation && remediation.retryCount >= config.maxRetries) {
      return {
        allowed: false,
        code: 'RETRIES_EXHAUSTED',
        reason: `Finding ${finding.findingId} has exhausted retries (${remediation.retryCount}/${config.maxRetries}) and requires operator attention`,
        findingId: finding.findingId,
        retryCount: remediation.retryCount,
        maxRetries: config.maxRetries,
        ...budgetMeta,
      };
    }
  }

  if (used >= limit) {
    return {
      allowed: false,
      code: 'DAILY_BUDGET_EXHAUSTED',
      reason: `Self-heal daily budget exhausted for ${utcDay} (${used}/${limit})`,
      ...budgetMeta,
    };
  }

  return {
    allowed: true,
    code: 'DISPATCH_ALLOWED',
    reason: 'Self-heal dispatch permitted by all guardrails',
    ...(finding ? { findingId: finding.findingId, severity: finding.severity } : {}),
    ...(regressionMeta ?? {}),
    ...budgetMeta,
  };
}

/**
 * Assert that all self-heal dispatch guardrails pass. Throws
 * `SelfHealEngineError` with the specific guardrail code when blocked.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object} Allowed guardrail decision.
 */
export function assertSelfHealDispatchAllowed(db, input = {}) {
  const decision = evaluateSelfHealGuardrails(db, input);
  if (!decision.allowed) {
    throw new SelfHealEngineError(decision.reason, decision.code, decision);
  }
  return decision;
}

// ─── Dismiss & Pause-All Halt Hooks ──────────────────────────────────────────

/**
 * Dismiss a finding in `self_heal_remediations`, persisting the dismissed
 * state, redacted reason, optional cooldown timestamp, and a redacted incident
 * row (A08). Fails closed when the finding does not exist for `projectId`.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {{ finding: Object, remediation: Object, incident: Object }}
 */
export function dismissFinding(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object') {
    throw new SelfHealEngineError('dismissFinding requires an input object', 'INVALID_INPUT');
  }
  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const findingId = normalizeRequiredString(input.findingId, 'findingId', 'MISSING_REQUIRED_FIELD');
  const actor = normalizeOptionalString(input.actor, 'actor') || 'operator';
  const userId = normalizeOptionalString(input.userId, 'userId');
  const redactOptions = input.redactOptions && typeof input.redactOptions === 'object'
    ? input.redactOptions
    : {};
  const rawReason = input.reason !== undefined && input.reason !== null && String(input.reason).trim()
    ? String(input.reason).trim()
    : 'Dismissed by operator';
  const reason = scrubEnvAndSecrets(rawReason, redactOptions);
  const nowMs = parseClockMs(input.now);
  const nowIso = new Date(nowMs).toISOString();

  const cooldownHours = input.cooldownHours === undefined || input.cooldownHours === null
    ? 0
    : input.cooldownHours;
  const cooldownUntil = computeCooldownUntil(cooldownHours, nowMs);

  const finding = getFinding(db, projectId, findingId);
  if (!finding) {
    throw new SelfHealEngineError(
      `Finding not found: ${findingId} (project ${projectId})`,
      'FINDING_NOT_FOUND',
      { projectId, findingId },
    );
  }

  ensureSelfHealEngineTables(db);

  const tx = db.transaction(() => {
    const existing = db.prepare(
      'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
    ).get(projectId, findingId);
    const previousState = existing ? existing.state : null;

    if (existing) {
      db.prepare(`
        UPDATE self_heal_remediations
        SET state = 'dismissed',
            dismiss_reason = @dismiss_reason,
            cooldown_until = @cooldown_until,
            dismissed_at = @dismissed_at,
            updated_at = @updated_at
        WHERE project_id = @project_id AND finding_id = @finding_id
      `).run({
        project_id: projectId,
        finding_id: findingId,
        dismiss_reason: reason,
        cooldown_until: cooldownUntil,
        dismissed_at: nowIso,
        updated_at: nowIso,
      });
    } else {
      const blast = classifyBlastRadius([finding.filePath], { baseDir: input.baseDir });
      db.prepare(`
        INSERT INTO self_heal_remediations (
          finding_id,
          project_id,
          state,
          cooldown_until,
          retry_count,
          blast_radius_tier,
          blast_radius_reasons_json,
          dismiss_reason,
          created_at,
          updated_at,
          dismissed_at
        ) VALUES (
          @finding_id,
          @project_id,
          'dismissed',
          @cooldown_until,
          0,
          @blast_radius_tier,
          @blast_radius_reasons_json,
          @dismiss_reason,
          @created_at,
          @updated_at,
          @dismissed_at
        )
      `).run({
        finding_id: findingId,
        project_id: projectId,
        cooldown_until: cooldownUntil,
        blast_radius_tier: blast.tier,
        blast_radius_reasons_json: JSON.stringify(blast.reasons),
        dismiss_reason: reason,
        created_at: nowIso,
        updated_at: nowIso,
        dismissed_at: nowIso,
      });
    }

    const incident = insertIncidentRow(db, {
      projectId,
      findingId,
      taskId: existing?.task_id ?? null,
      eventType: 'finding_dismissed',
      severity: 'info',
      message: `Finding ${findingId} dismissed by ${actor}: ${reason}`,
      details: {
        actor,
        previousState,
        reason,
        cooldownHours,
        cooldownUntil,
      },
      redactOptions,
      createdAt: nowIso,
    });

    const row = db.prepare(
      'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
    ).get(projectId, findingId);

    return {
      finding,
      remediation: rowToRemediation(row),
      incident,
      taskId: existing?.task_id ?? null,
    };
  });

  const result = tx();
  const linkedTaskId = result.taskId;
  let taskAction = 'none';
  let taskError = null;
  let cancelledTaskId = null;
  let preservedDaemonTaskId = null;

  const hasTaskCancelHook = Boolean(
    typeof input.onCancelTask === 'function'
    || typeof input.cancelTask === 'function'
    || (input.taskManager && typeof input.taskManager.updateTaskStatus === 'function')
  );

  if (linkedTaskId && (hasTaskCancelHook || input.tasks !== undefined)) {
    const task = lookupLinkedTask(projectId, linkedTaskId, input);
    if (!task) {
      taskAction = 'skipped_missing';
    } else if (isDaemonTask(task)) {
      // A18: Never cancel, pause, or mutate daemon tasks.
      taskAction = 'preserved_daemon';
      preservedDaemonTaskId = task.id;
    } else if (TERMINAL_TASK_STATUSES.has(task.status)) {
      taskAction = 'skipped_terminal';
    } else {
      try {
        if (typeof input.onCancelTask === 'function') {
          input.onCancelTask(task, { findingId, projectId, taskId: task.id, reason }, reason);
          taskAction = 'cancelled';
          cancelledTaskId = task.id;
        } else if (typeof input.cancelTask === 'function') {
          input.cancelTask(projectId, task.id, actor, reason, userId);
          taskAction = 'cancelled';
          cancelledTaskId = task.id;
        } else if (input.taskManager && typeof input.taskManager.updateTaskStatus === 'function') {
          input.taskManager.updateTaskStatus(
            projectId,
            task.id,
            'cancelled',
            actor,
            reason,
            userId,
          );
          taskAction = 'cancelled';
          cancelledTaskId = task.id;
        } else {
          taskAction = 'no_task_manager';
        }
      } catch (err) {
        taskAction = 'error';
        taskError = redactErrorText(err, redactOptions);
        recordIncident(db, {
          projectId,
          findingId,
          taskId: task.id,
          eventType: 'finding_dismiss_task_cancel_error',
          severity: 'warn',
          message: `Failed to cancel linked repair task ${task.id} while dismissing finding ${findingId}: ${taskError}`,
          details: {
            actor,
            taskId: task.id,
            error: taskError,
          },
          redactOptions,
          createdAt: nowIso,
        });
      }
    }
  }

  return {
    finding: result.finding,
    remediation: result.remediation,
    incident: result.incident,
    taskAction,
    cancelledTaskId,
    preservedDaemonTaskId,
    ...(taskError ? { taskError } : {}),
  };
}

/**
 * Operator Approve & Close gate for findings in `awaiting_operator_approval`
 * (D06/A05/A10/A13). Reuses `verifyOperatorApprovalPin` to require explicit
 * operator confirmation, non-agent admin/operator role, and exact 40-hex SHA
 * match against HEAD, verifies whether `approvedSha` is already merged into
 * the target branch (`git merge-base --is-ancestor`), atomically
 * CAS-transitions `awaiting_operator_approval -> resolved` with a redacted
 * incident recording merge status, and reconciles any linked non-daemon,
 * non-terminal repair task to `done` (preserving daemon tasks per A18).
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object}
 */
export function approveAndCloseFinding(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SelfHealEngineError('approveAndCloseFinding requires an input object', 'INVALID_INPUT');
  }
  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const findingId = normalizeRequiredString(input.findingId, 'findingId', 'MISSING_REQUIRED_FIELD');
  const userId = normalizeOptionalString(input.userId, 'userId');
  const redactOptions = input.redactOptions && typeof input.redactOptions === 'object'
    ? input.redactOptions
    : {};
  const rawReason = input.reason !== undefined && input.reason !== null && String(input.reason).trim()
    ? String(input.reason).trim()
    : null;
  const reason = rawReason ? scrubEnvAndSecrets(rawReason, redactOptions) : null;
  const headSource = normalizeOptionalString(input.headSource, 'headSource');
  const nowMs = parseClockMs(input.now);
  const nowIso = new Date(nowMs).toISOString();

  if (input.isAgent === true) {
    throw new SelfHealEngineError(
      'Agents cannot satisfy operator Approve & Close gates (D06/A13)',
      'OPERATOR_ROLE_REQUIRED',
      { projectId, findingId },
    );
  }
  if (input.approved === false || input.explicitApproval === false) {
    throw new SelfHealEngineError(
      'Explicit operator Approve & Close confirmation is required (D06/A13)',
      'OPERATOR_APPROVAL_REQUIRED',
      { projectId, findingId },
    );
  }
  if (input.approved !== true && input.explicitApproval !== true) {
    throw new SelfHealEngineError(
      'Explicit operator Approve & Close confirmation is required (D06/A13)',
      'OPERATOR_APPROVAL_REQUIRED',
      { projectId, findingId },
    );
  }
  const rawRole = typeof input.role === 'string' ? input.role.trim().toLowerCase() : '';
  if (!rawRole) {
    throw new SelfHealEngineError(
      'Operator role (admin or operator) is required for Approve & Close (A07/A13)',
      'OPERATOR_ROLE_REQUIRED',
      { projectId, findingId },
    );
  }

  const approval = verifyOperatorApprovalPin({
    approved: input.approved,
    explicitApproval: input.explicitApproval,
    isAgent: input.isAgent === true,
    approvedBy: input.approvedBy ?? input.operatorId ?? input.actor,
    role: rawRole,
    action: input.action ?? 'approve_and_close',
    approvedSha: input.approvedSha ?? input.pinnedSha ?? input.reviewedSha,
    headSha: input.headSha ?? input.currentHeadSha ?? input.sourceHeadSha ?? input.currentSha ?? input.targetSha,
    ...(input.reviewReceipt !== undefined ? { reviewReceipt: input.reviewReceipt } : {}),
    approvedAt: input.approvedAt ?? nowIso,
  }, {
    throwOnError: true,
    now: input.now ?? nowMs,
    maxAgeMs: input.maxAgeMs,
  });

  const finding = getFinding(db, projectId, findingId);
  if (!finding) {
    throw new SelfHealEngineError(
      `Finding not found: ${findingId} (project ${projectId})`,
      'FINDING_NOT_FOUND',
      { projectId, findingId },
    );
  }

  const mergeCheck = normalizeApprovalMergeCheck(input, approval.approvedSha);
  const shortSha = approval.approvedSha.slice(0, 12);
  const mergeTargetLabel = mergeCheck.targetBranch || 'target branch';
  const mergeNote = mergeCheck.status === 'merged'
    ? `merged into ${mergeTargetLabel}`
    : (mergeCheck.status === 'unmerged'
        ? `unmerged into ${mergeTargetLabel}`
        : `merge status unknown for ${mergeTargetLabel}`);

  ensureSelfHealEngineTables(db);

  const tx = db.transaction(() => {
    const existing = db.prepare(
      'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
    ).get(projectId, findingId);
    if (!existing) {
      throw new SelfHealEngineError(
        `Remediation not found for finding ${findingId} (project ${projectId})`,
        'REMEDIATION_NOT_FOUND',
        { projectId, findingId },
      );
    }
    if (existing.state !== 'awaiting_operator_approval') {
      throw new SelfHealEngineError(
        `Finding ${findingId} is in state "${existing.state}", expected "awaiting_operator_approval"`,
        'NOT_AWAITING_OPERATOR_APPROVAL',
        { projectId, findingId, state: existing.state },
      );
    }

    const updateRes = db.prepare(`
      UPDATE self_heal_remediations
      SET state = 'resolved',
          last_error = NULL,
          resolved_at = @resolved_at,
          updated_at = @updated_at
      WHERE project_id = @project_id
        AND finding_id = @finding_id
        AND state = 'awaiting_operator_approval'
    `).run({
      project_id: projectId,
      finding_id: findingId,
      resolved_at: nowIso,
      updated_at: nowIso,
    });

    if (updateRes.changes !== 1) {
      const current = db.prepare(
        'SELECT state FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
      ).get(projectId, findingId);
      const actualState = current?.state ?? 'missing';
      throw new SelfHealEngineError(
        `Finding ${findingId} changed concurrently to "${actualState}"; expected "awaiting_operator_approval"`,
        'NOT_AWAITING_OPERATOR_APPROVAL',
        { projectId, findingId, state: actualState },
      );
    }

    markFindingResolved(db, projectId, findingId, nowIso);

    const reasonSuffix = reason ? `: ${reason}` : '';
    const incident = insertIncidentRow(db, {
      projectId,
      findingId,
      taskId: existing.task_id ?? null,
      eventType: 'finding_approved_and_closed',
      severity: mergeCheck.status === 'unmerged' ? 'warn' : 'info',
      message: `Finding ${findingId} approved and closed by ${approval.approvedBy} at ${shortSha} (${mergeNote})${reasonSuffix}`,
      details: {
        actor: approval.approvedBy,
        role: approval.role,
        action: approval.action,
        previousState: 'awaiting_operator_approval',
        nextState: 'resolved',
        approvedSha: approval.approvedSha,
        headSha: approval.headSha,
        mergeStatus: mergeCheck.status,
        merged: mergeCheck.merged,
        targetBranch: mergeCheck.targetBranch,
        targetSha: mergeCheck.targetSha,
        ...(mergeCheck.reason ? { mergeReason: mergeCheck.reason } : {}),
        ...(headSource ? { headSource } : {}),
        ...(reason ? { reason } : {}),
      },
      redactOptions,
      createdAt: nowIso,
    });

    const row = db.prepare(
      'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
    ).get(projectId, findingId);

    return {
      finding: getFinding(db, projectId, findingId) ?? finding,
      remediation: {
        ...rowToRemediation(row),
        mergeStatus: mergeCheck.status,
        merged: mergeCheck.merged,
        approvedSha: approval.approvedSha,
        targetBranch: mergeCheck.targetBranch,
        targetSha: mergeCheck.targetSha,
      },
      incident,
      approval,
      taskId: existing.task_id ?? null,
    };
  });

  const result = tx();
  const linkedTaskId = result.taskId;
  let taskAction = 'none';
  let taskError = null;
  let reconciledTaskId = null;
  let preservedDaemonTaskId = null;

  const hasTaskReconcileHook = Boolean(
    typeof input.onReconcileTask === 'function'
    || (input.taskManager && (
      typeof input.taskManager.reconcileTask === 'function'
      || typeof input.taskManager.updateTaskStatus === 'function'
    ))
  );

  if (linkedTaskId && (hasTaskReconcileHook || input.tasks !== undefined)) {
    const task = lookupLinkedTask(projectId, linkedTaskId, input);
    if (!task) {
      taskAction = 'skipped_missing';
    } else if (isDaemonTask(task)) {
      // A18: Never mutate, complete, or cancel daemon tasks.
      taskAction = 'preserved_daemon';
      preservedDaemonTaskId = task.id;
    } else if (TERMINAL_TASK_STATUSES.has(task.status)) {
      taskAction = 'skipped_terminal';
    } else {
      const taskReason = reason
        ? `Operator Approve & Close at ${shortSha} (${mergeNote}): ${reason}`
        : `Operator Approve & Close at ${shortSha} (${mergeNote})`;
      try {
        if (typeof input.onReconcileTask === 'function') {
          input.onReconcileTask(task, {
            findingId,
            projectId,
            taskId: task.id,
            approvedSha: approval.approvedSha,
            mergeStatus: mergeCheck.status,
            merged: mergeCheck.merged,
            targetBranch: mergeCheck.targetBranch,
            reason: taskReason,
          }, taskReason);
          taskAction = 'reconciled_done';
          reconciledTaskId = task.id;
        } else if (input.taskManager && typeof input.taskManager.reconcileTask === 'function') {
          input.taskManager.reconcileTask(projectId, task.id, {
            status: 'done',
            commitSha: approval.approvedSha,
            actor: approval.approvedBy,
            reason: taskReason,
            summary: taskReason,
            reconcileSubtasks: true,
          });
          taskAction = 'reconciled_done';
          reconciledTaskId = task.id;
        } else if (input.taskManager && typeof input.taskManager.updateTaskStatus === 'function') {
          input.taskManager.updateTaskStatus(
            projectId,
            task.id,
            'done',
            approval.approvedBy,
            taskReason,
            userId,
          );
          taskAction = 'reconciled_done';
          reconciledTaskId = task.id;
        } else {
          taskAction = 'no_task_manager';
        }
      } catch (err) {
        taskAction = 'error';
        taskError = redactErrorText(err, redactOptions);
        recordIncident(db, {
          projectId,
          findingId,
          taskId: task.id,
          eventType: 'finding_approve_task_reconcile_error',
          severity: 'warn',
          message: `Failed to reconcile linked repair task ${task.id} while approving finding ${findingId}: ${taskError}`,
          details: {
            actor: approval.approvedBy,
            taskId: task.id,
            approvedSha: approval.approvedSha,
            mergeStatus: mergeCheck.status,
            error: taskError,
          },
          redactOptions,
          createdAt: nowIso,
        });
      }
    }
  }

  return {
    finding: result.finding,
    remediation: result.remediation,
    incident: result.incident,
    approval: result.approval,
    mergeCheck,
    merged: mergeCheck.merged,
    mergeStatus: mergeCheck.status,
    taskAction,
    reconciledTaskId,
    preservedDaemonTaskId,
    ...(taskError ? { taskError } : {}),
  };
}

/**
 * Atomically transition any linked `healing` self-heal remediation(s) for
 * `(projectId, taskId)` to `needs_operator_attention` when the repair task
 * reaches a terminal status (`failed`, `cancelled`, `done`, or `archived`).
 *
 * For `done`/`archived`, this only fires when the remediation is still in
 * `healing` (i.e. no review outcome was recorded, such as a D10 same-provider
 * rejection or missing reviewer verdict), preventing the remediation and its
 * worktree/branch from staying pinned indefinitely.
 *
 * No-ops cleanly if the task status is non-terminal, or if the remediation is
 * already in `dismissed`, `halted`, `resolved`, `awaiting_operator_approval`,
 * `promoting`, `needs_operator_attention`, or `queued` (CAS strictly requires
 * `state = 'healing'`).
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object}
 */
export function handleRepairTaskTerminal(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SelfHealEngineError('handleRepairTaskTerminal requires an input object', 'INVALID_INPUT');
  }
  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const taskId = normalizeRequiredString(input.taskId, 'taskId', 'MISSING_REQUIRED_FIELD');
  const findingIdFilter = normalizeOptionalString(input.findingId, 'findingId');
  const rawStatus = typeof input.status === 'string' ? input.status.trim().toLowerCase() : '';
  const actor = normalizeOptionalString(input.actor, 'actor') || 'system';
  const source = normalizeOptionalString(input.source, 'source') || 'task_terminal_hook';
  const redactOptions = input.redactOptions && typeof input.redactOptions === 'object'
    ? input.redactOptions
    : {};

  if (!TERMINAL_TASK_STATUSES.has(rawStatus)) {
    return {
      projectId,
      taskId,
      status: rawStatus || null,
      transitioned: false,
      transitionedCount: 0,
      updated: [],
      skipped: [{ reason: 'non_terminal_status', status: rawStatus || null }],
    };
  }

  const config = resolveEffectiveConfig(input);
  const nowMs = parseClockMs(input.now);
  const nowIso = new Date(nowMs).toISOString();
  const cooldownUntil = computeCooldownUntil(config.cooldownHours, nowMs);
  const defaultReason = (rawStatus === 'done' || rawStatus === 'archived')
    ? `Repair task ${taskId} ended with status "${rawStatus}" without a recorded review outcome`
    : `Repair task ${taskId} ended with status "${rawStatus}"`;
  const rawReason = input.reason !== undefined && input.reason !== null && String(input.reason).trim()
    ? String(input.reason).trim()
    : (input.error !== undefined && input.error !== null && String(input.error).trim()
        ? String(input.error).trim()
        : defaultReason);
  const redactedReason = scrubEnvAndSecrets(rawReason, redactOptions);

  ensureSelfHealEngineTables(db);

  const tx = db.transaction(() => {
    const candidates = findingIdFilter
      ? db.prepare(`
          SELECT * FROM self_heal_remediations
          WHERE project_id = ? AND task_id = ? AND finding_id = ?
        `).all(projectId, taskId, findingIdFilter)
      : db.prepare(`
          SELECT * FROM self_heal_remediations
          WHERE project_id = ? AND task_id = ?
          ORDER BY updated_at ASC, finding_id ASC
        `).all(projectId, taskId);

    const updateStmt = db.prepare(`
      UPDATE self_heal_remediations
      SET state = 'needs_operator_attention',
          retry_count = retry_count + 1,
          cooldown_until = @cooldown_until,
          last_error = @last_error,
          updated_at = @updated_at
      WHERE project_id = @project_id
        AND finding_id = @finding_id
        AND task_id = @task_id
        AND state = 'healing'
    `);
    const selectOneStmt = db.prepare(
      'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
    );

    const updated = [];
    const skipped = [];

    for (const row of candidates) {
      if (row.state !== 'healing') {
        skipped.push({
          findingId: row.finding_id,
          taskId,
          state: row.state,
          reason: 'state_not_healing',
        });
        continue;
      }

      const casRes = updateStmt.run({
        project_id: projectId,
        finding_id: row.finding_id,
        task_id: taskId,
        cooldown_until: cooldownUntil,
        last_error: redactedReason,
        updated_at: nowIso,
      });

      const currentRow = selectOneStmt.get(projectId, row.finding_id);
      if (casRes.changes === 0) {
        skipped.push({
          findingId: row.finding_id,
          taskId,
          state: currentRow?.state ?? null,
          reason: 'cas_lost',
        });
        continue;
      }

      const nextRetryCount = currentRow.retry_count;
      const exhausted = nextRetryCount >= config.maxRetries;
      const eventType = exhausted ? 'repair_retries_exhausted' : 'repair_task_terminal';
      const severity = exhausted ? 'critical' : 'error';

      const incident = insertIncidentRow(db, {
        projectId,
        findingId: row.finding_id,
        taskId,
        eventType,
        severity,
        message: `Finding ${row.finding_id} repair task ${taskId} ended with status "${rawStatus}" (${nextRetryCount}/${config.maxRetries}): ${redactedReason}`,
        details: {
          actor,
          source,
          taskId,
          taskStatus: rawStatus,
          previousState: 'healing',
          newState: 'needs_operator_attention',
          retryCount: nextRetryCount,
          maxRetries: config.maxRetries,
          exhausted,
          cooldownHours: config.cooldownHours,
          cooldownUntil,
          reason: redactedReason,
        },
        redactOptions,
        createdAt: nowIso,
      });

      updated.push({
        findingId: row.finding_id,
        taskId,
        previousState: 'healing',
        newState: 'needs_operator_attention',
        retryCount: nextRetryCount,
        exhausted,
        cooldownUntil,
        remediation: rowToRemediation(currentRow),
        incident,
      });
    }

    return {
      projectId,
      taskId,
      status: rawStatus,
      transitioned: updated.length > 0,
      transitionedCount: updated.length,
      updated,
      skipped,
    };
  });

  return tx();
}

/**
 * Reconcile `healing` self-heal remediations against persisted task statuses.
 * Any remediation stuck in `healing` whose linked repair task has already
 * reached a terminal status (`failed`, `cancelled`, `done`, or `archived`) is
 * atomically transitioned to `needs_operator_attention` via
 * `handleRepairTaskTerminal`.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object}
 */
export function reconcileSelfHealRemediations(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SelfHealEngineError('reconcileSelfHealRemediations requires an input object', 'INVALID_INPUT');
  }
  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  if (!tableExists(db, 'self_heal_remediations')) {
    return {
      projectId,
      checkedCount: 0,
      transitionedCount: 0,
      transitioned: [],
      skipped: [],
    };
  }

  const config = resolveEffectiveConfig(input);
  const nowMs = parseClockMs(input.now);
  const actor = normalizeOptionalString(input.actor, 'actor') || 'system';
  const redactOptions = input.redactOptions && typeof input.redactOptions === 'object'
    ? input.redactOptions
    : {};

  const healingRows = db.prepare(`
    SELECT finding_id, project_id, task_id, state, updated_at
    FROM self_heal_remediations
    WHERE project_id = ? AND state = 'healing' AND task_id IS NOT NULL
    ORDER BY updated_at ASC, finding_id ASC
  `).all(projectId);

  const transitioned = [];
  const skipped = [];

  for (const row of healingRows) {
    const task = lookupLinkedTask(projectId, row.task_id, input);
    if (!task) {
      skipped.push({ findingId: row.finding_id, taskId: row.task_id, reason: 'task_missing' });
      continue;
    }
    const status = typeof task.status === 'string' ? task.status.trim().toLowerCase() : '';
    if (!TERMINAL_TASK_STATUSES.has(status)) {
      skipped.push({ findingId: row.finding_id, taskId: row.task_id, status: status || null, reason: 'task_not_terminal' });
      continue;
    }
    const defaultReason = (status === 'done' || status === 'archived')
      ? `Reconciled: repair task ${row.task_id} ended with status "${status}" without a recorded review outcome`
      : `Reconciled: repair task ${row.task_id} ended with status "${status}"`;
    const reason = (typeof task.failureReason === 'string' && task.failureReason.trim())
      ? task.failureReason.trim()
      : ((typeof task.error === 'string' && task.error.trim())
          ? task.error.trim()
          : defaultReason);
    const outcome = handleRepairTaskTerminal(db, {
      projectId,
      taskId: row.task_id,
      findingId: row.finding_id,
      status,
      reason,
      actor,
      source: 'reconcile_sweep',
      config,
      now: nowMs,
      redactOptions,
    });
    if (outcome.transitioned) {
      transitioned.push(...outcome.updated);
    } else {
      skipped.push(...outcome.skipped);
    }
  }

  return {
    projectId,
    checkedCount: healingRows.length,
    transitionedCount: transitioned.length,
    transitioned,
    skipped,
  };
}

function lookupLinkedTask(projectId, taskId, options) {
  if (options.taskManager && typeof options.taskManager.getTaskReadOnly === 'function') {
    return options.taskManager.getTaskReadOnly(projectId, taskId) ?? null;
  }
  if (options.taskManager && typeof options.taskManager.getTask === 'function') {
    return options.taskManager.getTask(projectId, taskId) ?? null;
  }
  if (Array.isArray(options.tasks)) {
    return options.tasks.find((t) => t && t.id === taskId) ?? null;
  }
  if (options.tasks instanceof Map) {
    return options.tasks.get(taskId) ?? null;
  }
  return null;
}

/**
 * Immediately halt all active (`healing`) and `queued` self-heal remediations
 * for `projectId` when Pause all is engaged.
 *
 * Linked non-daemon repair tasks are cancelled/paused via `onHaltTask` or
 * `taskManager.updateTaskStatus(..., 'cancelled', ...)`. Tasks with
 * `task.type === 'daemon'` are unconditionally preserved (A18). Unlinked tasks
 * are never touched. A redacted incident row is persisted per halted
 * remediation (A08).
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object} Summary of halted remediations, cancelled/preserved tasks, and incidents.
 */
export function haltSelfHealsForPauseAll(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object') {
    throw new SelfHealEngineError('haltSelfHealsForPauseAll requires an input object', 'INVALID_INPUT');
  }
  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const actor = normalizeOptionalString(input.actor, 'actor') || 'operator';
  const userId = normalizeOptionalString(input.userId, 'userId');
  const redactOptions = input.redactOptions && typeof input.redactOptions === 'object'
    ? input.redactOptions
    : {};
  const rawReason = input.reason !== undefined && input.reason !== null && String(input.reason).trim()
    ? String(input.reason).trim()
    : 'Halted by Pause all';
  const reason = scrubEnvAndSecrets(rawReason, redactOptions);
  const nowMs = parseClockMs(input.now);
  const nowIso = new Date(nowMs).toISOString();
  const shouldRecordIncidents = input.recordIncidents !== false;

  ensureSelfHealEngineTables(db);

  // 1. Atomically transition all queued/healing remediations to halted first.
  const haltTx = db.transaction(() => {
    const activeRows = db.prepare(`
      SELECT *
      FROM self_heal_remediations
      WHERE project_id = ? AND state IN (${HALT_ACTIVE_STATES.map(() => '?').join(', ')})
      ORDER BY updated_at ASC, finding_id ASC
    `).all(projectId, ...HALT_ACTIVE_STATES);

    const updateStmt = db.prepare(`
      UPDATE self_heal_remediations
      SET state = 'halted',
          last_error = @last_error,
          halted_at = @halted_at,
          updated_at = @updated_at
      WHERE project_id = @project_id AND finding_id = @finding_id
    `);

    const halted = [];
    for (const row of activeRows) {
      updateStmt.run({
        project_id: projectId,
        finding_id: row.finding_id,
        last_error: reason,
        halted_at: nowIso,
        updated_at: nowIso,
      });
      halted.push({
        previousState: row.state,
        findingId: row.finding_id,
        taskId: row.task_id ?? null,
        campaignId: row.campaign_id ?? null,
        milestoneId: row.milestone_id ?? null,
      });
    }
    return halted;
  });

  const haltedRows = haltTx();
  const cancelledTaskIds = [];
  const preservedDaemonTaskIds = [];
  const skippedTaskIds = [];
  const failedTasks = [];
  const incidents = [];
  const processedTaskIds = new Set();

  // 2. Act ONLY on tasks linked to halted self-heal remediations (never unlinked or daemon tasks).
  for (const item of haltedRows) {
    let taskAction = 'none';
    let taskError = null;

    if (item.taskId) {
      if (processedTaskIds.has(item.taskId)) {
        taskAction = preservedDaemonTaskIds.includes(item.taskId)
          ? 'preserved_daemon'
          : cancelledTaskIds.includes(item.taskId)
            ? 'cancelled'
            : 'skipped';
      } else {
        processedTaskIds.add(item.taskId);
        const task = lookupLinkedTask(projectId, item.taskId, input);
        if (!task) {
          taskAction = 'skipped_missing';
          skippedTaskIds.push(item.taskId);
        } else if (isDaemonTask(task)) {
          // A18: Never cancel, pause, or mutate daemon tasks.
          taskAction = 'preserved_daemon';
          preservedDaemonTaskIds.push(task.id);
        } else if (TERMINAL_TASK_STATUSES.has(task.status)) {
          taskAction = 'skipped_terminal';
          skippedTaskIds.push(task.id);
        } else {
          try {
            if (typeof input.onHaltTask === 'function') {
              input.onHaltTask(task, item, reason);
              taskAction = 'cancelled';
              cancelledTaskIds.push(task.id);
            } else if (input.taskManager && typeof input.taskManager.updateTaskStatus === 'function') {
              input.taskManager.updateTaskStatus(
                projectId,
                task.id,
                'cancelled',
                actor,
                reason,
                userId,
              );
              taskAction = 'cancelled';
              cancelledTaskIds.push(task.id);
            } else {
              taskAction = 'no_task_manager';
              skippedTaskIds.push(task.id);
            }
          } catch (err) {
            taskAction = 'error';
            taskError = redactErrorText(err, redactOptions);
            failedTasks.push({ taskId: task.id, error: taskError });
          }
        }
      }
    }

    if (shouldRecordIncidents) {
      const incident = recordIncident(db, {
        projectId,
        findingId: item.findingId,
        taskId: item.taskId,
        eventType: 'pause_all_halt',
        severity: 'warn',
        message: `Self-heal finding ${item.findingId} halted by Pause all (${item.previousState} -> halted): ${reason}`,
        details: {
          actor,
          previousState: item.previousState,
          newState: 'halted',
          campaignId: item.campaignId,
          milestoneId: item.milestoneId,
          taskAction,
          ...(taskError ? { taskError } : {}),
          reason,
        },
        redactOptions,
        createdAt: nowIso,
      });
      incidents.push(incident);
    }
  }

  return {
    projectId,
    haltedCount: haltedRows.length,
    haltedFindingIds: haltedRows.map((h) => h.findingId),
    cancelledTaskIds,
    preservedDaemonTaskIds,
    skippedTaskIds,
    failedTasks,
    haltedAt: nowIso,
    incidents,
  };
}

// ─── Self-Heal Dispatch, Cycle & Cross-Provider Review (D04/D06/D10/A05/A11/A12/A13) ───

const DISPATCH_FORBIDDEN_OVERRIDE_KEYS = Object.freeze([
  'verdict',
  'reviewVerdict',
  'approval',
  'approved',
  'autoApprove',
  'autoApproved',
  'selfApprove',
  'selfApproved',
  'selfCertify',
  'selfCertified',
  'bypassReview',
  'skipReview',
  'skipCrossProviderReview',
  'overrideVerdict',
  'forceApprove',
  'forcePass',
  'operatorApproved',
  'operatorOverride',
  'certifiedBy',
]);

const REVIEW_FORBIDDEN_OVERRIDE_KEYS = Object.freeze([
  'approval',
  'approved',
  'autoApprove',
  'autoApproved',
  'selfApprove',
  'selfApproved',
  'selfCertify',
  'selfCertified',
  'bypassReview',
  'skipReview',
  'skipCrossProviderReview',
  'overrideVerdict',
  'forceApprove',
  'forcePass',
  'operatorApproved',
  'operatorOverride',
  'certifiedBy',
]);

const SEVERITY_PRIORITY = Object.freeze({ P0: 0, P1: 1, P2: 2 });
const UNUSABLE_CAMPAIGN_STATUSES = new Set(['retired', 'completed', 'failed']);

function rejectForbiddenOverrideKeys(payload, forbiddenKeys, context) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const containers = [payload];
  if (payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata)) {
    containers.push(payload.metadata);
  }
  if (payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta)) {
    containers.push(payload.meta);
  }
  for (const container of containers) {
    for (const key of forbiddenKeys) {
      if (Object.prototype.hasOwnProperty.call(container, key) && container[key] !== undefined) {
        throw new SelfHealEngineError(
          `A05 violation: payload-supplied override field "${key}" is forbidden in ${context}`,
          'SELF_CERTIFICATION_REJECTED',
          { field: key, context },
        );
      }
    }
  }
}

function validateCampaignMilestoneLinkage(projectId, campaignId, milestoneId, options = {}) {
  if (typeof campaignId !== 'string' || !campaignId.trim()) {
    throw new SelfHealEngineError(
      'campaignId is required; unlinked standalone self-heal tasks are forbidden',
      'CAMPAIGN_LINKAGE_REQUIRED',
      { field: 'campaignId' },
    );
  }
  if (typeof milestoneId !== 'string' || !milestoneId.trim()) {
    throw new SelfHealEngineError(
      'milestoneId is required; unlinked standalone self-heal tasks are forbidden',
      'CAMPAIGN_LINKAGE_REQUIRED',
      { field: 'milestoneId' },
    );
  }

  const cid = campaignId.trim();
  const mid = milestoneId.trim();
  const campaignManager = options.campaignManager ?? null;

  let campaign = null;
  if (campaignManager) {
    if (typeof campaignManager.getCampaign === 'function') {
      campaign = campaignManager.getCampaign(projectId, cid) ?? null;
    } else if (typeof campaignManager.getCampaignReadOnly === 'function') {
      campaign = campaignManager.getCampaignReadOnly(projectId, cid) ?? null;
    } else {
      throw new SelfHealEngineError(
        'campaignManager must implement getCampaign(projectId, campaignId)',
        'INVALID_CAMPAIGN_MANAGER',
      );
    }
  } else if (Array.isArray(options.campaigns)) {
    campaign = options.campaigns.find((c) => c && c.id === cid) ?? null;
  } else if (options.campaigns instanceof Map) {
    campaign = options.campaigns.get(cid) ?? null;
  } else {
    return { campaignId: cid, milestoneId: mid, campaign: null, milestone: null };
  }

  if (!campaign) {
    throw new SelfHealEngineError(
      `Campaign not found: ${cid} (project ${projectId})`,
      'CAMPAIGN_NOT_FOUND',
      { projectId, campaignId: cid, milestoneId: mid },
    );
  }

  if (UNUSABLE_CAMPAIGN_STATUSES.has(campaign.status)) {
    throw new SelfHealEngineError(
      `Campaign ${cid} is in terminal/retired status "${campaign.status}" and cannot accept self-heal tasks`,
      'CAMPAIGN_NOT_ACTIVE',
      { projectId, campaignId: cid, status: campaign.status },
    );
  }

  const milestones = Array.isArray(campaign.milestones) ? campaign.milestones : [];
  const milestone = milestones.find((m) => m && m.id === mid) ?? null;
  if (!milestone) {
    throw new SelfHealEngineError(
      `Milestone not found: ${mid} in campaign ${cid}`,
      'MILESTONE_NOT_FOUND',
      { projectId, campaignId: cid, milestoneId: mid },
    );
  }

  return { campaignId: cid, milestoneId: mid, campaign, milestone };
}

function buildRepairTaskPayload(finding, blast, context) {
  const {
    campaignId,
    milestoneId,
    repairProvider,
    reviewProvider,
    worktreeInfo,
    attemptId,
    config,
    actor,
    idempotencyKey,
    redactOptions,
  } = context;

  const cleanRootCause = scrubEnvAndSecrets(finding.rootCause || 'Verified finding', redactOptions);
  const shortCause = cleanRootCause.length > 80 ? `${cleanRootCause.slice(0, 77)}...` : cleanRootCause;
  const cleanRepro = finding.reproCmd
    ? scrubEnvAndSecrets(finding.reproCmd, redactOptions)
    : null;
  const tierLabel = blast.tier === 2
    ? 'Tier 2 (operator Approve & Close required; auto-merge unconditionally refused)'
    : (config.tier1AutoMergeEnabled
        ? 'Tier 1 (eligible for canary-gated auto-merge only after independent cross-provider PASS)'
        : 'Tier 1 (operator Approve & Close required; tier1AutoMergeEnabled is false)');

  const descriptionLines = [
    `Repro-first red-to-green self-heal repair task for finding \`${finding.findingId}\` (D04).`,
    '',
    `- **Severity:** ${finding.severity}`,
    `- **Location:** \`${finding.filePath}:${finding.line}\``,
    `- **Category:** ${finding.category}`,
    `- **Root cause:** ${cleanRootCause}`,
    `- **Blast-radius tier:** ${tierLabel}`,
    `- **Campaign / Milestone:** \`${campaignId}\` / \`${milestoneId}\``,
    ...(cleanRepro ? [`- **Repro command:** \`${cleanRepro}\``] : []),
    ...(worktreeInfo?.worktreePath ? [`- **Isolated worktree:** \`${worktreeInfo.worktreePath}\` (branch \`${worktreeInfo.subtaskBranch}\`)`] : []),
    '',
    '## Procedure (red-to-green)',
    '1. **Red:** Reproduce the failure FIRST using the repro command or a targeted failing regression test.',
    '2. **Fix:** Apply the minimal root-cause fix strictly inside the isolated git worktree (A11). Do not modify protected governance files or trigger autonomous self-restart (A12).',
    '3. **Green:** Re-run the exact failing repro command and relevant tests to prove green recovery.',
    '4. **Review:** Submit for independent cross-provider review (D10). Self-approval or self-certification is strictly rejected (A05).',
  ];

  const doneCriteria = [
    'Failure reproduced first (red) with exact repro command or regression test',
    'Minimal root-cause fix verified green in isolated git worktree',
    'Independent cross-provider review passes (D10)',
    blast.tier === 2
      ? 'Explicit operator Approve & Close completed (D06/A13)'
      : 'Promotion gated by tier1AutoMergeEnabled policy (D06/A13)',
  ].join('; ');

  return {
    title: `[Self-Heal ${finding.severity}] ${finding.filePath}:${finding.line} — ${shortCause}`,
    description: descriptionLines.join('\n'),
    doneCriteria,
    type: 'oneshot',
    channel: 'self-heal',
    taskCategory: 'self-heal',
    campaignId,
    milestoneId,
    owner: actor,
    idempotencyKey: idempotencyKey || `self-heal:${finding.findingId}:${worktreeInfo?.attemptId || Date.now()}`,
    metadata: {
      selfHeal: true,
      findingId: finding.findingId,
      severity: finding.severity,
      filePath: finding.filePath,
      line: finding.line,
      category: finding.category,
      huntProvider: finding.huntProvider,
      triageProvider: finding.triageProvider ?? null,
      repairProvider: repairProvider ?? null,
      reviewProvider: reviewProvider ?? null,
      reproFirst: true,
      redToGreen: true,
      reproCmd: cleanRepro,
      blastRadiusTier: blast.tier,
      blastRadiusReasons: blast.reasons,
      requiresOperatorApproval: blast.tier === 2 ? true : !config.tier1AutoMergeEnabled,
      autoMergeAllowed: false,
      worktreePath: worktreeInfo?.worktreePath ?? null,
      subtaskBranch: worktreeInfo?.subtaskBranch ?? null,
      attemptId: worktreeInfo?.attemptId ?? attemptId ?? null,
      baseSha: worktreeInfo?.baseSha ?? null,
      noSelfRestart: true,
    },
  };
}

function buildSelfHealImplementerSubtask(finding, {
  providers,
  worktreeInfo,
  attemptId,
  redactOptions,
}) {
  const cleanRootCause = scrubEnvAndSecrets(finding.rootCause || 'Verified finding', redactOptions);
  const cleanRepro = finding.reproCmd
    ? scrubEnvAndSecrets(finding.reproCmd, redactOptions)
    : null;
  const textLines = [
    `Implement repro-first red-to-green repair for finding ${finding.findingId} (${finding.severity}) at ${finding.filePath}:${finding.line}.`,
    `Root cause: ${cleanRootCause}`,
    cleanRepro
      ? `1. Red: Reproduce failure FIRST using: ${cleanRepro}`
      : '1. Red: Reproduce failure FIRST with a targeted failing regression test.',
    '2. Fix: Apply the minimal root-cause fix strictly inside the isolated git worktree (A11). Do not modify protected governance files or trigger autonomous self-restart (A12).',
    '3. Green: Re-run the exact failing repro command and relevant tests to confirm recovery (D04).',
    '4. Review: Do not self-approve or self-certify (A05/D10); hand off to the dependent independent cross-provider reviewer.',
  ];
  return {
    text: textLines.join('\n'),
    role: 'implementer',
    suggestedRole: 'implementer',
    complexity: finding.severity === 'P0' ? 'high' : 'medium',
    assignee: providers.repairAgentId || null,
    meta: {
      selfHeal: true,
      findingId: finding.findingId,
      repairProvider: providers.repairProvider,
      repairAgentId: providers.repairAgentId ?? null,
      worktreePath: worktreeInfo?.worktreePath ?? null,
      subtaskBranch: worktreeInfo?.subtaskBranch ?? null,
      baseSha: worktreeInfo?.baseSha ?? null,
      attemptId,
      reproFirst: true,
      redToGreen: true,
      ...(cleanRepro ? { reproCmd: cleanRepro } : {}),
    },
  };
}

function resolveDispatchProviders(input, finding) {
  const agentMap = input.agentMap && typeof input.agentMap === 'object' ? input.agentMap : null;
  const repairAgentId = normalizeOptionalString(input.repairAgentId, 'repairAgentId');
  const explicitRepairProvider = normalizeOptionalString(input.repairProvider, 'repairProvider');
  const repairProvider = explicitRepairProvider
    || (repairAgentId && agentMap?.[repairAgentId]?.provider ? String(agentMap[repairAgentId].provider).trim() : null)
    || finding.huntProvider;

  let reviewAgentId = normalizeOptionalString(input.reviewAgentId, 'reviewAgentId');
  let reviewProvider = normalizeOptionalString(input.reviewProvider, 'reviewProvider');

  if (repairAgentId && reviewAgentId && repairAgentId.toLowerCase() === reviewAgentId.toLowerCase()) {
    throw new SelfHealEngineError(
      'D10 violation: reviewAgentId must differ from repairAgentId',
      'SAME_PROVIDER_REVIEW',
      { repairAgentId, reviewAgentId },
    );
  }

  const resolvedReviewAgentProvider = reviewAgentId && typeof agentMap?.[reviewAgentId]?.provider === 'string'
    ? agentMap[reviewAgentId].provider.trim() || null
    : null;

  if (!reviewProvider && reviewAgentId) {
    if (!resolvedReviewAgentProvider) {
      throw new SelfHealEngineError(
        `D10 violation: reviewAgentId "${reviewAgentId}" does not have a resolvable provider`,
        'NO_INDEPENDENT_REVIEWER',
        { repairProvider, reviewAgentId },
      );
    }
    reviewProvider = resolvedReviewAgentProvider;
  }

  if (reviewProvider) {
    const check = checkTriageIndependence(repairProvider, reviewProvider);
    if (!check.ok) {
      throw new SelfHealEngineError(
        `D10 violation: ${check.reason}`,
        'SAME_PROVIDER_REVIEW',
        { repairProvider: check.huntProvider, reviewProvider: check.triageProvider },
      );
    }
    if (resolvedReviewAgentProvider) {
      const agentCheck = checkTriageIndependence(repairProvider, resolvedReviewAgentProvider);
      if (!agentCheck.ok) {
        throw new SelfHealEngineError(
          `D10 violation: reviewAgentId "${reviewAgentId}" uses the same provider as repair author (${repairProvider})`,
          'SAME_PROVIDER_REVIEW',
          { repairProvider: agentCheck.huntProvider, reviewProvider: agentCheck.triageProvider, reviewAgentId },
        );
      }
    }
    reviewProvider = check.triageProvider;
  } else if (agentMap && Array.isArray(input.availableAgentIds)) {
    const contributors = Array.isArray(input.contributors)
      ? input.contributors
      : (repairAgentId ? [repairAgentId] : []);
    let syntheticFirstId = repairAgentId;
    let effectiveAgentMap = agentMap;
    if (!syntheticFirstId) {
      syntheticFirstId = '__self_heal_repair_author__';
      effectiveAgentMap = {
        ...agentMap,
        [syntheticFirstId]: { provider: repairProvider, model: null, role: 'developer' },
      };
    } else if (!agentMap[syntheticFirstId]) {
      effectiveAgentMap = {
        ...agentMap,
        [syntheticFirstId]: { provider: repairProvider, model: null, role: 'developer' },
      };
    }
    const reviewerOpts = input.reviewerOptions && typeof input.reviewerOptions === 'object'
      ? input.reviewerOptions
      : {};
    const selected = selectCrossProviderReviewer(
      effectiveAgentMap,
      input.availableAgentIds,
      syntheticFirstId,
      contributors,
      reviewerOpts,
    );
    if (!selected) {
      throw new SelfHealEngineError(
        'D10 violation: no eligible independent cross-provider reviewer available',
        'NO_INDEPENDENT_REVIEWER',
        { repairProvider },
      );
    }
    const [selectedId, selectedAgent] = selected;
    const check = checkTriageIndependence(repairProvider, selectedAgent?.provider);
    if (!check.ok) {
      throw new SelfHealEngineError(
        `D10 violation: selected reviewer "${selectedId}" uses the same provider as repair author (${repairProvider})`,
        'SAME_PROVIDER_REVIEW',
        { repairProvider: check.huntProvider, reviewProvider: check.triageProvider, reviewAgentId: selectedId },
      );
    }
    reviewAgentId = selectedId;
    reviewProvider = check.triageProvider;
  } else if (input.requireReviewerAtDispatch === true) {
    throw new SelfHealEngineError(
      'D10 violation: independent cross-provider reviewer is required at dispatch',
      'NO_INDEPENDENT_REVIEWER',
      { repairProvider },
    );
  }

  return {
    repairProvider,
    repairAgentId,
    reviewProvider,
    reviewAgentId,
  };
}

/**
 * Convert a single verified/triaged P0/P1 (or opt-in P2) finding from
 * `self_heal_findings` into a campaign/milestone-linked repro-first
 * red-to-green repair task (D04) in an isolated git worktree (A11) with
 * cross-provider independent review metadata (D10).
 *
 * Fails closed on:
 * - Payload-supplied verdict/approval/self-certification overrides (A05)
 * - Missing or invalid `campaignId` / `milestoneId` (0 unlinked standalone tasks)
 * - Any active guardrail (Pause all, `selfHealEnabled=false`, P2 gate,
 *   cooldown window, daily budget cap, ineligible status)
 * - Same-provider reviewer selection (D10)
 * - Missing `taskManager.createTask` contract
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Promise<Object>}
 */
export async function healFinding(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SelfHealEngineError('healFinding requires an input object', 'INVALID_INPUT');
  }

  // A05: Reject payload-supplied verdict/approval/self-certification overrides.
  rejectForbiddenOverrideKeys(input, DISPATCH_FORBIDDEN_OVERRIDE_KEYS, 'healFinding');

  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const findingId = normalizeRequiredString(input.findingId, 'findingId', 'MISSING_REQUIRED_FIELD');
  const actor = normalizeOptionalString(input.actor, 'actor') || 'self-heal-engine';
  const redactOptions = input.redactOptions && typeof input.redactOptions === 'object'
    ? input.redactOptions
    : {};
  const nowMs = parseClockMs(input.now);
  const nowIso = new Date(nowMs).toISOString();
  const utcDay = input.utcDay !== undefined
    ? normalizeRequiredString(input.utcDay, 'utcDay', 'INVALID_INPUT')
    : nowIso.slice(0, 10);

  // Mandatory campaign + milestone linkage (0 unlinked standalone tasks).
  const link = validateCampaignMilestoneLinkage(projectId, input.campaignId, input.milestoneId, input);

  ensureSelfHealEngineTables(db);
  const config = resolveEffectiveConfig(input);
  const finding = getFinding(db, projectId, findingId);
  if (!finding) {
    throw new SelfHealEngineError(
      `Finding not found: ${findingId} (project ${projectId})`,
      'FINDING_NOT_FOUND',
      { projectId, findingId },
    );
  }
  const existingRem = getRemediation(db, projectId, findingId);

  // Evaluate all dispatch guardrails fail-closed.
  assertSelfHealDispatchAllowed(db, {
    projectId,
    finding,
    remediation: existingRem,
    config,
    pauseAllActive: input.pauseAllActive,
    paused: input.paused,
    isPauseAllActive: input.isPauseAllActive,
    now: nowMs,
    utcDay,
  });

  // Fail-closed blast-radius classification (D06/A13).
  const blast = classifyBlastRadius([finding.filePath], {
    baseDir: input.baseDir ?? input.projectDir,
  });

  // D10: Cross-provider review enforcement before provisioning any resources.
  const providers = resolveDispatchProviders(input, finding);

  // Require existing TaskManager.createTask contract (src/tasks.js) or injected hook.
  const createTaskFn = typeof input.createTask === 'function'
    ? input.createTask
    : (input.taskManager && typeof input.taskManager.createTask === 'function'
        ? (pid, payload) => input.taskManager.createTask(pid, payload)
        : null);
  if (!createTaskFn) {
    throw new SelfHealEngineError(
      'taskManager.createTask(projectId, taskPayload) is required to dispatch a self-heal repair task',
      'TASK_MANAGER_REQUIRED',
    );
  }

  // A11: Provision isolated git worktree when projectDir is provided and
  // register the repair attempt via executionContract when supplied (Opus P1-7).
  const explicitAttemptId = normalizeOptionalString(input.attemptId, 'attemptId');
  const executionContract = input.executionContract && typeof input.executionContract === 'object'
    ? input.executionContract
    : null;
  let registeredAttempt = null;
  let attemptId = explicitAttemptId || `att_heal_${nowMs}_${randomUUID().slice(0, 8)}`;
  if (!explicitAttemptId && executionContract && typeof executionContract.createAttempt === 'function') {
    const created = executionContract.createAttempt({
      projectId,
      taskId: `self-heal:${finding.findingId}`,
      subtaskId: finding.findingId,
      agentId: providers.repairAgentId || actor,
      reservePool: false,
    });
    if (created && created.ok !== false && typeof created.attemptId === 'string' && created.attemptId.trim()) {
      registeredAttempt = created;
      attemptId = created.attemptId.trim();
    }
  }

  const cancelRegisteredAttempt = (reason) => {
    if (!registeredAttempt?.attemptId || !executionContract) return;
    try {
      if (typeof executionContract.cancelAttempt === 'function') {
        executionContract.cancelAttempt(registeredAttempt.attemptId, reason);
      }
    } catch { /* best-effort rollback */ }
  };

  let worktreeInfo = null;
  let createdWorktree = false;
  const shouldProvisionWorktree = Boolean(input.projectDir) && input.provisionWorktree !== false;
  const useLock = input.useWorktreeLock !== false;

  const cleanupWorktree = async () => {
    if (!createdWorktree || !worktreeInfo?.worktreePath) return;
    try {
      const discardOpts = {
        projectDir: input.projectDir,
        worktreePath: worktreeInfo.worktreePath,
        subtaskBranch: worktreeInfo.subtaskBranch,
        dirName: input.worktreesConfig?.dirName || '.synapse-worktrees',
      };
      if (useLock) {
        await discardSubtaskWorktreeLocked(discardOpts);
      } else {
        discardSubtaskWorktree(discardOpts);
      }
    } catch { /* best-effort cleanup on rollback */ }
  };

  let task = null;
  let implementerSubtask = null;
  let reviewSubtask = null;
  const cleanupCreatedTask = async (err) => {
    if (!task?.id) return;
    const reason = `Self-heal dispatch aborted (${err?.code || 'DISPATCH_ABORTED'}): rolled back uncommitted repair task`;
    const tm = input.taskManager && typeof input.taskManager === 'object' ? input.taskManager : null;
    try {
      if (typeof input.deleteTask === 'function') {
        await input.deleteTask(projectId, task.id, reason);
      } else if (typeof input.cancelTask === 'function') {
        await input.cancelTask(projectId, task.id, actor, reason);
      } else if (tm && typeof tm.deleteTask === 'function') {
        await tm.deleteTask(projectId, task.id, reason);
      } else if (tm && typeof tm.removeTask === 'function') {
        await tm.removeTask(projectId, task.id, reason);
      } else if (tm && typeof tm.cancelTask === 'function') {
        await tm.cancelTask(projectId, task.id, actor, reason);
      } else if (tm && typeof tm.updateTaskStatus === 'function') {
        await tm.updateTaskStatus(projectId, task.id, 'cancelled', actor, reason, input.userId ?? null);
      }
    } catch { /* best-effort rollback of uncommitted repair task */ }
  };

  try {
    if (shouldProvisionWorktree) {
      const wtOpts = {
        projectDir: input.projectDir,
        campaignBranch: input.campaignBranch ?? link.campaign?.branch ?? null,
        baseBranch: input.baseBranch ?? null,
        baseSha: input.baseSha ?? null,
        subtaskId: finding.findingId,
        attemptId,
        repoConfig: input.repoConfig ?? null,
        worktreesConfig: input.worktreesConfig ?? null,
      };
      worktreeInfo = useLock
        ? await createSubtaskWorktreeLocked(wtOpts)
        : createSubtaskWorktree(wtOpts);
      createdWorktree = Boolean(worktreeInfo?.enabled && worktreeInfo?.worktreePath);
      if (worktreeInfo) {
        worktreeInfo = { ...worktreeInfo, attemptId };
        if (registeredAttempt?.attemptId && createdWorktree && typeof executionContract?.updateAttemptWorktree === 'function') {
          try {
            executionContract.updateAttemptWorktree(registeredAttempt.attemptId, {
              worktreePath: worktreeInfo.worktreePath ?? null,
              branchName: worktreeInfo.subtaskBranch ?? null,
              worktreeDirName: input.worktreesConfig?.dirName || '.synapse-worktrees',
            });
          } catch { /* best-effort metadata update */ }
        }
      }
    }
    const persistedAttemptId = createdWorktree ? attemptId : (registeredAttempt ? attemptId : null);

    const taskPayload = buildRepairTaskPayload(finding, blast, {
      campaignId: link.campaignId,
      milestoneId: link.milestoneId,
      repairProvider: providers.repairProvider,
      reviewProvider: providers.reviewProvider,
      worktreeInfo,
      attemptId: persistedAttemptId,
      config,
      actor,
      idempotencyKey: input.idempotencyKey ?? null,
      redactOptions,
    });

    task = createTaskFn(projectId, taskPayload);
    if (!task || typeof task !== 'object' || !task.id) {
      throw new SelfHealEngineError(
        'taskManager.createTask did not return a valid task object with an id',
        'INVALID_CREATED_TASK',
      );
    }
    if (task.campaignId !== link.campaignId || task.milestoneId !== link.milestoneId) {
      throw new SelfHealEngineError(
        'Created repair task dropped mandatory campaignId/milestoneId linkage',
        'CAMPAIGN_LINKAGE_REQUIRED',
        { expectedCampaignId: link.campaignId, expectedMilestoneId: link.milestoneId, actualCampaignId: task.campaignId, actualMilestoneId: task.milestoneId },
      );
    }

    if (input.campaignManager && typeof input.campaignManager.linkTaskToMilestone === 'function') {
      input.campaignManager.linkTaskToMilestone(projectId, link.campaignId, link.milestoneId, task.id);
    }

    // Opus P1-6: Create the implementer subtask first so TaskManager assigns
    // its st_N id, then attach the dependent cross-provider reviewer subtask
    // with meta.dependsOn and meta.blockedBy referencing that implementer id.
    const hasAddSubtasks = Boolean(input.taskManager && typeof input.taskManager.addSubtasks === 'function');
    implementerSubtask = buildSelfHealImplementerSubtask(finding, {
      providers,
      worktreeInfo,
      attemptId: persistedAttemptId,
      redactOptions,
    });
    let implSubtaskId = null;
    if (hasAddSubtasks) {
      const beforeIds = new Set(Array.isArray(task.subtasks) ? task.subtasks.map((s) => s?.id).filter(Boolean) : []);
      const updatedAfterImpl = input.taskManager.addSubtasks(projectId, task.id, [implementerSubtask], actor);
      const afterImplSubtasks = Array.isArray(updatedAfterImpl?.subtasks)
        ? updatedAfterImpl.subtasks
        : (typeof input.taskManager.getTask === 'function'
            ? (input.taskManager.getTask(projectId, task.id)?.subtasks ?? null)
            : null);
      if (Array.isArray(afterImplSubtasks) && afterImplSubtasks.length > 0) {
        const createdImpl = afterImplSubtasks.find((s) => s?.id && !beforeIds.has(s.id) && s?.meta?.findingId === finding.findingId && s?.meta?.auditTask !== true)
          || afterImplSubtasks.find((s) => s?.id && !beforeIds.has(s.id))
          || afterImplSubtasks[afterImplSubtasks.length - 1];
        if (createdImpl && typeof createdImpl === 'object') {
          implementerSubtask = createdImpl;
          if (typeof createdImpl.id === 'string' && createdImpl.id.trim()) {
            implSubtaskId = createdImpl.id.trim();
          }
        }
      }
    }

    if (providers.reviewAgentId || providers.reviewProvider) {
      reviewSubtask = createCrossProviderReviewSubtask(
        providers.reviewAgentId || providers.reviewProvider,
        task.title,
        '',
        '',
      );
      reviewSubtask.meta = {
        ...reviewSubtask.meta,
        findingId: finding.findingId,
        repairProvider: providers.repairProvider,
        reviewProvider: providers.reviewProvider,
        reviewAgentId: providers.reviewAgentId,
        ...(implSubtaskId ? { dependsOn: [implSubtaskId], blockedBy: [implSubtaskId] } : {}),
      };
      if (hasAddSubtasks) {
        const beforeReviewIds = new Set(Array.isArray(task.subtasks) ? task.subtasks.map((s) => s?.id).filter(Boolean) : []);
        if (implSubtaskId) beforeReviewIds.add(implSubtaskId);
        const updatedAfterReview = input.taskManager.addSubtasks(projectId, task.id, [reviewSubtask], actor);
        const afterReviewSubtasks = Array.isArray(updatedAfterReview?.subtasks)
          ? updatedAfterReview.subtasks
          : (typeof input.taskManager.getTask === 'function'
              ? (input.taskManager.getTask(projectId, task.id)?.subtasks ?? null)
              : null);
        if (Array.isArray(afterReviewSubtasks) && afterReviewSubtasks.length > 0) {
          const createdReview = afterReviewSubtasks.find((s) => s?.id && !beforeReviewIds.has(s.id) && s?.meta?.auditTask === true)
            || afterReviewSubtasks.find((s) => s?.id && !beforeReviewIds.has(s.id));
          if (createdReview && typeof createdReview === 'object') {
            reviewSubtask = createdReview;
          }
        }
      }
    }

    const persistTx = db.transaction(() => {
      // P2-1: Re-read finding/remediation and re-validate all dispatch
      // guardrails inside the write transaction so concurrent healFinding
      // calls cannot race past ALREADY_HEALING, maxHealsPerDay, cooldown,
      // or Pause-all (TOCTOU).
      const freshFinding = getFinding(db, projectId, findingId);
      if (!freshFinding) {
        throw new SelfHealEngineError(
          `Finding not found: ${findingId} (project ${projectId})`,
          'FINDING_NOT_FOUND',
          { projectId, findingId },
        );
      }
      const freshRem = getRemediation(db, projectId, findingId);
      const dispatchDecision = assertSelfHealDispatchAllowed(db, {
        projectId,
        finding: freshFinding,
        remediation: freshRem,
        config,
        pauseAllActive: input.pauseAllActive,
        paused: input.paused,
        isPauseAllActive: input.isPauseAllActive,
        now: nowMs,
        utcDay,
      });

      if (freshRem) {
        db.prepare(`
          UPDATE self_heal_remediations
          SET state = 'healing',
              cooldown_until = NULL,
              campaign_id = @campaign_id,
              milestone_id = @milestone_id,
              task_id = @task_id,
              blast_radius_tier = @blast_radius_tier,
              blast_radius_reasons_json = @blast_radius_reasons_json,
              worktree_path = @worktree_path,
              subtask_branch = @subtask_branch,
              worktree_attempt_id = @worktree_attempt_id,
              repair_provider = @repair_provider,
              review_provider = @review_provider,
              last_error = NULL,
              halted_at = NULL,
              last_attempt_at = @last_attempt_at,
              updated_at = @updated_at
          WHERE project_id = @project_id AND finding_id = @finding_id
        `).run({
          project_id: projectId,
          finding_id: findingId,
          campaign_id: link.campaignId,
          milestone_id: link.milestoneId,
          task_id: task.id,
          blast_radius_tier: blast.tier,
          blast_radius_reasons_json: JSON.stringify(blast.reasons),
          worktree_path: worktreeInfo?.worktreePath ?? null,
          subtask_branch: worktreeInfo?.subtaskBranch ?? null,
          worktree_attempt_id: persistedAttemptId,
          repair_provider: providers.repairProvider,
          review_provider: providers.reviewProvider,
          last_attempt_at: nowIso,
          updated_at: nowIso,
        });
      } else {
        db.prepare(`
          INSERT INTO self_heal_remediations (
            finding_id,
            project_id,
            state,
            cooldown_until,
            retry_count,
            campaign_id,
            milestone_id,
            task_id,
            blast_radius_tier,
            blast_radius_reasons_json,
            worktree_path,
            subtask_branch,
            worktree_attempt_id,
            repair_provider,
            review_provider,
            created_at,
            updated_at,
            last_attempt_at
          ) VALUES (
            @finding_id,
            @project_id,
            'healing',
            NULL,
            0,
            @campaign_id,
            @milestone_id,
            @task_id,
            @blast_radius_tier,
            @blast_radius_reasons_json,
            @worktree_path,
            @subtask_branch,
            @worktree_attempt_id,
            @repair_provider,
            @review_provider,
            @created_at,
            @updated_at,
            @last_attempt_at
          )
        `).run({
          finding_id: findingId,
          project_id: projectId,
          campaign_id: link.campaignId,
          milestone_id: link.milestoneId,
          task_id: task.id,
          blast_radius_tier: blast.tier,
          blast_radius_reasons_json: JSON.stringify(blast.reasons),
          worktree_path: worktreeInfo?.worktreePath ?? null,
          subtask_branch: worktreeInfo?.subtaskBranch ?? null,
          worktree_attempt_id: persistedAttemptId,
          repair_provider: providers.repairProvider,
          review_provider: providers.reviewProvider,
          created_at: nowIso,
          updated_at: nowIso,
          last_attempt_at: nowIso,
        });
      }

      const budgetEntry = insertBudgetLedgerRow(db, {
        projectId,
        findingId,
        taskId: task.id,
        campaignId: link.campaignId,
        milestoneId: link.milestoneId,
        utcDay,
        now: nowMs,
      });

      const incident = insertIncidentRow(db, {
        projectId,
        findingId,
        taskId: task.id,
        eventType: 'heal_dispatched',
        severity: 'info',
        message: dispatchDecision.isRegression
          ? `Dispatched repro-first self-heal task ${task.id} for finding ${findingId} (${freshFinding.severity}, Tier ${blast.tier}, regression after ${dispatchDecision.priorResolvedAt})`
          : `Dispatched repro-first self-heal task ${task.id} for finding ${findingId} (${freshFinding.severity}, Tier ${blast.tier})`,
        details: {
          actor,
          campaignId: link.campaignId,
          milestoneId: link.milestoneId,
          taskId: task.id,
          severity: freshFinding.severity,
          blastRadiusTier: blast.tier,
          blastRadiusReasons: blast.reasons,
          repairProvider: providers.repairProvider,
          reviewProvider: providers.reviewProvider,
          worktreePath: worktreeInfo?.worktreePath ?? null,
          subtaskBranch: worktreeInfo?.subtaskBranch ?? null,
          attemptId: persistedAttemptId,
          reproFirst: true,
          redToGreen: true,
          ...(dispatchDecision.isRegression ? {
            isRegression: true,
            priorResolvedAt: dispatchDecision.priorResolvedAt,
            regressionDetectedAt: dispatchDecision.regressionDetectedAt,
            regressionSource: dispatchDecision.regressionSource,
            priorRetryCount: freshRem?.retryCount ?? 0,
          } : {}),
        },
        redactOptions,
        createdAt: nowIso,
      });

      const remRow = db.prepare(
        'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
      ).get(projectId, findingId);

      return {
        finding: freshFinding,
        remediation: rowToRemediation(remRow),
        task,
        worktree: worktreeInfo,
        budgetEntry,
        incident,
        blastRadius: blast,
        implementerSubtask,
        reviewSubtask,
      };
    });

    return typeof persistTx.immediate === 'function' ? persistTx.immediate() : persistTx();
  } catch (err) {
    cancelRegisteredAttempt(`self_heal_dispatch_aborted:${err?.code || 'DISPATCH_ABORTED'}`);
    await cleanupCreatedTask(err);
    await cleanupWorktree();
    throw err;
  }
}

/**
 * Execute a bounded self-heal dispatch cycle across eligible findings in
 * `self_heal_findings`, ordered deterministically by severity (P0 -> P1 -> P2),
 * recency, and findingId. Always enforces mandatory `campaignId`/`milestoneId`
 * linkage, Pause all, `selfHealEnabled`, `allowP2`, `cooldownHours`, and
 * `maxHealsPerDay`.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Promise<Object>}
 */
export async function runSelfHealCycle(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SelfHealEngineError('runSelfHealCycle requires an input object', 'INVALID_INPUT');
  }

  // A05: Reject payload-supplied verdict/approval/self-certification overrides.
  rejectForbiddenOverrideKeys(input, DISPATCH_FORBIDDEN_OVERRIDE_KEYS, 'runSelfHealCycle');

  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const redactOptions = input.redactOptions && typeof input.redactOptions === 'object'
    ? input.redactOptions
    : {};
  const nowMs = parseClockMs(input.now);
  const utcDay = input.utcDay !== undefined
    ? normalizeRequiredString(input.utcDay, 'utcDay', 'INVALID_INPUT')
    : new Date(nowMs).toISOString().slice(0, 10);

  // Mandatory campaign + milestone linkage checked up front (0 unlinked tasks).
  const link = validateCampaignMilestoneLinkage(projectId, input.campaignId, input.milestoneId, input);

  ensureSelfHealEngineTables(db);
  const config = resolveEffectiveConfig(input);

  const hasExplicitMaxDispatch = input.maxDispatch !== undefined;
  const maxDispatch = hasExplicitMaxDispatch ? input.maxDispatch : null;
  if (hasExplicitMaxDispatch && (typeof maxDispatch !== 'number' || !Number.isInteger(maxDispatch) || maxDispatch < 0)) {
    throw new SelfHealEngineError('maxDispatch must be a non-negative integer', 'INVALID_INPUT');
  }

  const cycleGuard = evaluateSelfHealGuardrails(db, {
    projectId,
    config,
    pauseAllActive: input.pauseAllActive,
    paused: input.paused,
    isPauseAllActive: input.isPauseAllActive,
    now: nowMs,
    utcDay,
  });

  if (!cycleGuard.allowed) {
    return {
      ok: false,
      halted: cycleGuard.code === 'PAUSE_ALL_ACTIVE',
      code: cycleGuard.code,
      reason: cycleGuard.reason,
      dispatched: [],
      skipped: [],
      errors: [],
      budget: getDailyBudgetStatus(db, projectId, { config, now: nowMs, utcDay }),
    };
  }

  const allFindings = listFindings(db, { projectId });
  allFindings.sort((a, b) => {
    const pa = SEVERITY_PRIORITY[a.severity] ?? 99;
    const pb = SEVERITY_PRIORITY[b.severity] ?? 99;
    if (pa !== pb) return pa - pb;
    if (a.lastSeenAt !== b.lastSeenAt) return b.lastSeenAt.localeCompare(a.lastSeenAt);
    return a.findingId.localeCompare(b.findingId);
  });

  const dispatched = [];
  const skipped = [];
  const errors = [];
  let stoppedReason = null;

  for (const finding of allFindings) {
    if (hasExplicitMaxDispatch && dispatched.length >= maxDispatch) {
      stoppedReason = 'MAX_DISPATCH_REACHED';
      break;
    }

    const decision = evaluateSelfHealGuardrails(db, {
      projectId,
      finding,
      config,
      pauseAllActive: input.pauseAllActive,
      paused: input.paused,
      isPauseAllActive: input.isPauseAllActive,
      now: nowMs,
      utcDay,
    });

    if (!decision.allowed) {
      skipped.push({
        findingId: finding.findingId,
        severity: finding.severity,
        code: decision.code,
        reason: decision.reason,
      });
      if (decision.code === 'DAILY_BUDGET_EXHAUSTED' || decision.code === 'PAUSE_ALL_ACTIVE') {
        stoppedReason = decision.code;
        break;
      }
      continue;
    }

    try {
      const result = await healFinding(db, {
        ...input,
        projectId,
        findingId: finding.findingId,
        campaignId: link.campaignId,
        milestoneId: link.milestoneId,
        config,
        now: nowMs,
        utcDay,
      });
      dispatched.push(result);
    } catch (err) {
      const cleanErr = redactErrorText(err, redactOptions);
      errors.push({
        findingId: finding.findingId,
        code: err?.code || 'DISPATCH_ERROR',
        error: cleanErr,
      });
      if (
        err?.code === 'PAUSE_ALL_ACTIVE'
        || err?.code === 'SELF_HEAL_DISABLED'
        || err?.code === 'DAILY_BUDGET_EXHAUSTED'
      ) {
        stoppedReason = err.code;
        break;
      }
    }
  }

  return {
    ok: errors.length === 0,
    halted: stoppedReason === 'PAUSE_ALL_ACTIVE',
    code: stoppedReason || 'CYCLE_COMPLETE',
    dispatched,
    skipped,
    errors,
    budget: getDailyBudgetStatus(db, projectId, { config, now: nowMs, utcDay }),
  };
}

/**
 * Record an independent cross-provider review verdict for a self-heal repair
 * task (D10, A05, D06, A13, A08).
 *
 * - Rejects payload-supplied approval/self-certification overrides (A05).
 * - Rejects same-provider review (case/whitespace normalized) via
 *   `checkTriageIndependence` and logs a redacted incident (D10).
 * - On `FAIL` (or retry exhaustion against `maxRetries`), transitions the
 *   finding to `needs_operator_attention`, enforces `cooldownHours`, and logs
 *   a redacted incident (A08).
 * - On `PASS` for Tier-2 findings (or when `tier1AutoMergeEnabled !== true`),
 *   transitions to `awaiting_operator_approval` and unconditionally refuses
 *   auto-merge/auto-promote (D06/A13).
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Promise<Object>}
 */
export async function recordRepairReviewOutcome(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SelfHealEngineError('recordRepairReviewOutcome requires an input object', 'INVALID_INPUT');
  }

  // A05: Reject payload-supplied approval/self-certification override fields.
  rejectForbiddenOverrideKeys(input, REVIEW_FORBIDDEN_OVERRIDE_KEYS, 'recordRepairReviewOutcome');

  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const findingId = normalizeRequiredString(input.findingId, 'findingId', 'MISSING_REQUIRED_FIELD');
  const reviewProvider = normalizeRequiredString(input.reviewProvider, 'reviewProvider', 'MISSING_REQUIRED_FIELD');
  const rawVerdict = normalizeRequiredString(input.verdict, 'verdict', 'INVALID_VERDICT').toUpperCase();
  if (rawVerdict !== 'PASS' && rawVerdict !== 'FAIL') {
    throw new SelfHealEngineError(
      `Invalid review verdict "${rawVerdict}"; expected PASS or FAIL`,
      'INVALID_VERDICT',
      { verdict: rawVerdict },
    );
  }

  const actor = normalizeOptionalString(input.actor, 'actor') || reviewProvider;
  const redactOptions = input.redactOptions && typeof input.redactOptions === 'object'
    ? input.redactOptions
    : {};
  const nowMs = parseClockMs(input.now);
  const nowIso = new Date(nowMs).toISOString();

  ensureSelfHealEngineTables(db);
  const config = resolveEffectiveConfig(input);
  const finding = getFinding(db, projectId, findingId);
  if (!finding) {
    throw new SelfHealEngineError(
      `Finding not found: ${findingId} (project ${projectId})`,
      'FINDING_NOT_FOUND',
      { projectId, findingId },
    );
  }
  const remediation = getRemediation(db, projectId, findingId);
  if (!remediation) {
    throw new SelfHealEngineError(
      `Remediation record not found for finding ${findingId} (project ${projectId})`,
      'REMEDIATION_NOT_FOUND',
      { projectId, findingId },
    );
  }
  if (remediation.state !== 'healing') {
    throw new SelfHealEngineError(
      `Cannot record review outcome for finding ${findingId} in state "${remediation.state}"; expected "healing"`,
      'INVALID_REMEDIATION_STATE',
      { findingId, state: remediation.state },
    );
  }

  const repairAgentId = normalizeOptionalString(input.repairAgentId, 'repairAgentId');
  const reviewAgentId = normalizeOptionalString(input.reviewAgentId, 'reviewAgentId');
  if (repairAgentId && reviewAgentId && repairAgentId.toLowerCase() === reviewAgentId.toLowerCase()) {
    recordIncident(db, {
      projectId,
      findingId,
      taskId: remediation.taskId,
      eventType: 'same_provider_review_rejected',
      severity: 'warn',
      message: `Rejected self-review by agent ${reviewAgentId} for finding ${findingId} (D10)`,
      details: { repairAgentId, reviewAgentId, verdict: rawVerdict },
      redactOptions,
      createdAt: nowIso,
    });
    throw new SelfHealEngineError(
      'D10 violation: reviewAgentId must differ from repairAgentId',
      'SAME_PROVIDER_REVIEW',
      { repairAgentId, reviewAgentId },
    );
  }

  // D10: Enforce independent cross-provider reviewer against repair author.
  const repairProvider = normalizeOptionalString(remediation.repairProvider, 'repairProvider')
    || normalizeOptionalString(input.repairProvider, 'repairProvider')
    || finding.huntProvider;
  const independence = checkTriageIndependence(repairProvider, reviewProvider);
  if (!independence.ok) {
    recordIncident(db, {
      projectId,
      findingId,
      taskId: remediation.taskId,
      eventType: 'same_provider_review_rejected',
      severity: 'warn',
      message: `Rejected same-provider review (${reviewProvider}) for finding ${findingId} repaired by ${repairProvider} (D10)`,
      details: {
        repairProvider: independence.huntProvider,
        reviewProvider: independence.triageProvider,
        code: independence.code,
        verdict: rawVerdict,
      },
      redactOptions,
      createdAt: nowIso,
    });
    throw new SelfHealEngineError(
      `D10 violation: ${independence.reason}`,
      'SAME_PROVIDER_REVIEW',
      { repairProvider: independence.huntProvider, reviewProvider: independence.triageProvider },
    );
  }

  // Re-evaluate blast radius fail-closed (never trust stale Tier-1 rows).
  const candidatePaths = [finding.filePath];
  if (Array.isArray(input.changedPaths)) {
    candidatePaths.push(...input.changedPaths);
  }
  const blast = classifyBlastRadius(candidatePaths, {
    baseDir: input.baseDir ?? input.projectDir,
  });
  const effectiveTier = remediation.blastRadiusTier === 2 || blast.tier === 2 ? 2 : 1;
  const effectiveReasons = effectiveTier === 2
    ? [...new Set([
        ...(blast.tier === 2 ? blast.reasons : []),
        ...(remediation.blastRadiusTier === 2 ? remediation.blastRadiusReasons : []),
      ])]
    : blast.reasons;

  const runCleanupWorktree = async () => {
    if (!(input.cleanupWorktree === true && remediation.worktreePath && input.projectDir)) {
      return;
    }
    const discardOpts = {
      projectDir: input.projectDir,
      worktreePath: remediation.worktreePath,
      subtaskBranch: remediation.subtaskBranch,
      dirName: input.worktreesConfig?.dirName || '.synapse-worktrees',
    };
    if (input.useWorktreeLock === false) {
      discardSubtaskWorktree(discardOpts);
    } else {
      await discardSubtaskWorktreeLocked(discardOpts);
    }
  };

  const cleanSummary = input.summary !== undefined && input.summary !== null
    ? scrubEnvAndSecrets(String(input.summary).trim(), redactOptions)
    : null;
  const redactedFindings = input.findings !== undefined
    ? redactAuditValue(input.findings, redactOptions)
    : null;

  if (rawVerdict === 'FAIL') {
    const nextRetryCount = remediation.retryCount + 1;
    const exhausted = nextRetryCount >= config.maxRetries;
    const cooldownUntil = computeCooldownUntil(config.cooldownHours, nowMs);
    const errorMessage = cleanSummary
      || (exhausted
          ? `Repair review failed and retries exhausted (${nextRetryCount}/${config.maxRetries})`
          : `Repair review failed (attempt ${nextRetryCount}/${config.maxRetries})`);

    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE self_heal_remediations
        SET state = 'needs_operator_attention',
            retry_count = @retry_count,
            cooldown_until = @cooldown_until,
            review_provider = @review_provider,
            blast_radius_tier = @blast_radius_tier,
            blast_radius_reasons_json = @blast_radius_reasons_json,
            last_error = @last_error,
            updated_at = @updated_at
        WHERE project_id = @project_id AND finding_id = @finding_id
      `).run({
        project_id: projectId,
        finding_id: findingId,
        retry_count: nextRetryCount,
        cooldown_until: cooldownUntil,
        review_provider: independence.triageProvider,
        blast_radius_tier: effectiveTier,
        blast_radius_reasons_json: JSON.stringify(effectiveReasons),
        last_error: errorMessage,
        updated_at: nowIso,
      });

      const incident = insertIncidentRow(db, {
        projectId,
        findingId,
        taskId: remediation.taskId,
        eventType: exhausted ? 'repair_retries_exhausted' : 'repair_review_failed',
        severity: exhausted ? 'critical' : 'error',
        message: `Finding ${findingId} review FAILED by ${independence.triageProvider} (${nextRetryCount}/${config.maxRetries}): ${errorMessage}`,
        details: {
          actor,
          repairProvider: independence.huntProvider,
          reviewProvider: independence.triageProvider,
          verdict: 'FAIL',
          retryCount: nextRetryCount,
          maxRetries: config.maxRetries,
          exhausted,
          cooldownHours: config.cooldownHours,
          cooldownUntil,
          blastRadiusTier: effectiveTier,
          ...(redactedFindings !== null ? { reviewFindings: redactedFindings } : {}),
        },
        redactOptions,
        createdAt: nowIso,
      });

      const row = db.prepare(
        'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
      ).get(projectId, findingId);

      return {
        finding,
        remediation: rowToRemediation(row),
        incident,
        outcome: exhausted ? 'retries_exhausted' : 'review_failed',
        exhausted,
        cooldownUntil,
        autoMergeAllowed: false,
        requiresOperatorApproval: true,
        promotionDecision: null,
      };
    });

    const failResult = tx();
    await runCleanupWorktree();
    return failResult;
  }

  // PASS path: enforce D06/A13 blast-radius promotion gate, Pause-all kill
  // switch, and per-target fail-closed auto-merge pause.
  const basePromotionDecision = canAutoPromoteFinding(
    {
      filePath: finding.filePath,
      paths: Array.isArray(input.changedPaths) ? input.changedPaths : undefined,
      remediation: { blastRadiusTier: effectiveTier },
      reasons: effectiveReasons,
    },
    { config, baseDir: input.baseDir ?? input.projectDir },
  );
  const targetBranch = normalizeOptionalString(input.targetBranch, 'targetBranch') || 'main';
  const pauseAllActive = isPauseAllActive(input);
  const targetPaused = Boolean(
    input.projectDir
    && isTargetAutoMergePaused({
      projectDir: input.projectDir,
      targetBranch,
      db,
      projectId,
    }),
  );

  let promotionDecision = basePromotionDecision;
  if (pauseAllActive && basePromotionDecision.allowed === true) {
    promotionDecision = {
      ...basePromotionDecision,
      allowed: false,
      code: 'PAUSE_ALL_ACTIVE',
      reason: 'Pause all kill switch is active; autonomous promotion is blocked',
      requiresOperatorApproval: true,
      reasons: [...new Set([...(basePromotionDecision.reasons || []), 'pause_all_active'])],
    };
  } else if (targetPaused && basePromotionDecision.allowed === true) {
    promotionDecision = {
      ...basePromotionDecision,
      allowed: false,
      code: 'TARGET_AUTO_MERGE_PAUSED',
      reason: `Auto-merge is paused for target "${targetBranch}" pending operator review`,
      requiresOperatorApproval: true,
      reasons: [...new Set([...(basePromotionDecision.reasons || []), 'target_auto_merge_paused'])],
    };
  }

  const allowAutoMerge = !pauseAllActive && !targetPaused && effectiveTier === 1 && promotionDecision.allowed === true;
  const canaryConfig = input.canary && typeof input.canary === 'object' && !Array.isArray(input.canary)
    ? input.canary
    : null;
  const hasCanaryExecutionContext = input.executeAutoMerge === true || (
    input.executeAutoMerge !== false
    && Boolean(
      canaryConfig
      || input.sourceBranch
      || input.reviewedSha,
    )
  );

  // When Tier-1 auto-merge is permitted AND canary/merge execution context is
  // supplied, execute the policy-bound merge, /api/health canary window, and
  // automatic non-destructive rollback (with fail-closed conflict pause).
  if (allowAutoMerge && hasCanaryExecutionContext) {
    const reviewedSha = normalizeOptionalString(
      input.reviewedSha ?? input.reviewReceipt?.reviewedSha,
      'reviewedSha',
    );
    const reviewReceipt = input.reviewReceipt && typeof input.reviewReceipt === 'object'
      ? input.reviewReceipt
      : {
          verdict: rawVerdict,
          repairProvider: independence.huntProvider,
          reviewProvider: independence.triageProvider,
          ...(repairAgentId ? { repairAgentId } : {}),
          ...(reviewAgentId ? { reviewAgentId } : {}),
          ...(reviewedSha ? { reviewedSha } : {}),
        };
    const sourceBranch = normalizeOptionalString(
      input.sourceBranch ?? remediation.subtaskBranch,
      'sourceBranch',
    );
    const canaryClock = input.clock ?? canaryConfig?.clock;

    // Atomic CAS: claim 'healing' -> 'promoting' before entering async
    // promoteWithCanary so concurrent PASS calls cannot double-promote.
    const promoteCas = db.prepare(`
      UPDATE self_heal_remediations
      SET state = 'promoting',
          updated_at = @updated_at
      WHERE project_id = @project_id AND finding_id = @finding_id AND state = 'healing'
    `).run({
      project_id: projectId,
      finding_id: findingId,
      updated_at: nowIso,
    });
    if (promoteCas.changes === 0) {
      const currentRow = db.prepare(
        'SELECT state FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
      ).get(projectId, findingId);
      const currentState = currentRow?.state ?? 'missing';
      throw new SelfHealEngineError(
        `Cannot promote finding ${findingId} from state "${currentState}"; expected "healing"`,
        'INVALID_REMEDIATION_STATE',
        { findingId, state: currentState },
      );
    }

    let canaryResult;
    try {
      canaryResult = await promoteWithCanary({
        finding,
        findingId,
        projectId,
        taskId: remediation.taskId,
        filePath: finding.filePath,
        paths: candidatePaths,
        remediation: { blastRadiusTier: effectiveTier, blastRadiusReasons: effectiveReasons },
        repairProvider: independence.huntProvider,
        reviewProvider: independence.triageProvider,
        ...(repairAgentId ? { repairAgentId } : {}),
        ...(reviewAgentId ? { reviewAgentId } : {}),
        reviewReceipt,
        ...(reviewedSha ? { reviewedSha } : {}),
        ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
        projectDir: input.projectDir,
        baseDir: input.baseDir ?? input.projectDir,
        sourceBranch,
        targetBranch,
        db,
        synapseDir: input.synapseDir,
        config,
        cooldownHours: config.cooldownHours,
        pauseAllActive,
        ...(input.now !== undefined ? { now: input.now } : (canaryClock ? {} : { now: nowMs })),
        ...(canaryClock ? { clock: canaryClock } : {}),
        ...(canaryConfig ? { canary: canaryConfig } : {}),
        ...(input.fetcher !== undefined ? { fetcher: input.fetcher } : {}),
        ...(input.healthUrl !== undefined ? { healthUrl: input.healthUrl } : {}),
        ...(input.windowMs !== undefined ? { windowMs: input.windowMs } : {}),
        ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.runCanary !== undefined ? { runCanary: input.runCanary } : {}),
        ...(input.gitArgsObserver !== undefined ? { gitArgsObserver: input.gitArgsObserver } : {}),
        ...(input.gitTimeoutMs !== undefined ? { gitTimeoutMs: input.gitTimeoutMs } : {}),
        ...(input.mergeMessage !== undefined ? { mergeMessage: input.mergeMessage } : {}),
        ...(redactOptions.env ? { env: redactOptions.env } : {}),
        ...(redactOptions.knownSecrets ? { knownSecrets: redactOptions.knownSecrets } : {}),
        ...(redactOptions.includeProcessEnv !== undefined ? { includeProcessEnv: redactOptions.includeProcessEnv } : {}),
      });
    } catch (err) {
      if (err instanceof SelfHealEngineError && PRE_MERGE_REVIEW_REJECTION_CODES.has(err.code)) {
        // Pre-merge A10/D10 review-receipt / SHA-pin rejection: no merge was
        // attempted, so release the 'promoting' CAS back to 'healing' without
        // incrementing retry_count or setting cooldown_until, and without
        // overwriting concurrent 'dismissed'/'halted' transitions.
        db.prepare(`
          UPDATE self_heal_remediations
          SET state = 'healing',
              updated_at = @updated_at
          WHERE project_id = @project_id AND finding_id = @finding_id AND state = 'promoting'
        `).run({
          project_id: projectId,
          finding_id: findingId,
          updated_at: nowIso,
        });
        throw err;
      }
      const rawErrMsg = err instanceof Error ? err.message : String(err);
      const redactedErrMsg = scrubEnvAndSecrets(
        rawErrMsg || 'Unexpected error during Tier-1 canary promotion',
        redactOptions,
      );
      const cooldownUntil = computeCooldownUntil(config.cooldownHours, nowMs);
      const failTx = db.transaction(() => {
        const updateRes = db.prepare(`
          UPDATE self_heal_remediations
          SET state = 'needs_operator_attention',
              retry_count = retry_count + 1,
              cooldown_until = @cooldown_until,
              review_provider = @review_provider,
              blast_radius_tier = @blast_radius_tier,
              blast_radius_reasons_json = @blast_radius_reasons_json,
              last_error = @last_error,
              updated_at = @updated_at
          WHERE project_id = @project_id AND finding_id = @finding_id AND state = 'promoting'
        `).run({
          project_id: projectId,
          finding_id: findingId,
          cooldown_until: cooldownUntil,
          review_provider: independence.triageProvider,
          blast_radius_tier: effectiveTier,
          blast_radius_reasons_json: JSON.stringify(effectiveReasons),
          last_error: redactedErrMsg,
          updated_at: nowIso,
        });
        if (updateRes.changes > 0) {
          const updatedRow = db.prepare(
            'SELECT retry_count FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
          ).get(projectId, findingId);
          insertIncidentRow(db, {
            projectId,
            findingId,
            taskId: remediation.taskId,
            eventType: 'canary_promotion_error',
            severity: 'error',
            message: `Finding ${findingId} promotion failed unexpectedly and transitioned to needs_operator_attention: ${redactedErrMsg}`,
            details: {
              actor,
              repairProvider: independence.huntProvider,
              reviewProvider: independence.triageProvider,
              verdict: 'PASS',
              retryCount: updatedRow?.retry_count ?? remediation.retryCount + 1,
              maxRetries: config.maxRetries,
              cooldownUntil,
              errorCode: err?.code ?? null,
              error: redactedErrMsg,
            },
            redactOptions,
            createdAt: nowIso,
          });
        }
      });
      failTx();
      throw err;
    }

    if (canaryResult.rolledBack || canaryResult.conflicted) {
      const canaryTransitionedToAttention = canaryResult.remediation?.state === 'needs_operator_attention';
      const syncTx = db.transaction(() => {
        const updateRes = db.prepare(`
          UPDATE self_heal_remediations
          SET review_provider = @review_provider,
              blast_radius_tier = @blast_radius_tier,
              blast_radius_reasons_json = @blast_radius_reasons_json,
              updated_at = @updated_at
          WHERE project_id = @project_id AND finding_id = @finding_id
            AND (state = 'promoting' OR (@allow_attention = 1 AND state = 'needs_operator_attention'))
        `).run({
          project_id: projectId,
          finding_id: findingId,
          review_provider: independence.triageProvider,
          blast_radius_tier: effectiveTier,
          blast_radius_reasons_json: JSON.stringify(effectiveReasons),
          updated_at: canaryResult.incident?.createdAt ?? nowIso,
          allow_attention: canaryTransitionedToAttention ? 1 : 0,
        });
        const row = db.prepare(
          'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
        ).get(projectId, findingId);
        if (updateRes.changes === 0) {
          const actualState = row?.state ?? 'missing';
          const warnIncident = insertIncidentRow(db, {
            projectId,
            findingId,
            taskId: remediation.taskId,
            eventType: 'promotion_state_changed_concurrently',
            severity: 'warn',
            message: `Finding ${findingId} canary sync skipped because state changed to "${actualState}" during promotion`,
            details: {
              actor,
              expectedState: 'promoting',
              actualState,
              canaryOutcome: canaryResult.conflicted ? 'canary_rollback_conflict_paused' : 'canary_rolled_back',
              mergeCommitSha: canaryResult.mergeCommitSha ?? null,
              revertCommitSha: canaryResult.revertCommitSha ?? null,
            },
            redactOptions,
            createdAt: canaryResult.incident?.createdAt ?? nowIso,
          });
          return {
            remediation: rowToRemediation(row),
            casLost: true,
            incident: warnIncident,
          };
        }
        return {
          remediation: rowToRemediation(row),
          casLost: false,
          incident: canaryResult.incident ?? null,
        };
      });
      const syncResult = syncTx();

      return {
        finding,
        remediation: syncResult.remediation,
        incident: syncResult.incident,
        outcome: syncResult.casLost
          ? 'promotion_state_changed_concurrently'
          : (canaryResult.conflicted ? 'canary_rollback_conflict_paused' : 'canary_rolled_back'),
        ...(syncResult.casLost ? { casLost: true } : {}),
        exhausted: false,
        cooldownUntil: syncResult.casLost ? (syncResult.remediation?.cooldownUntil ?? null) : (canaryResult.cooldownUntil ?? null),
        autoMergeAllowed: canaryResult.conflicted ? false : true,
        requiresOperatorApproval: true,
        merged: true,
        rolledBack: Boolean(canaryResult.rolledBack),
        conflicted: Boolean(canaryResult.conflicted),
        paused: Boolean(canaryResult.paused) || syncResult.remediation?.state === 'halted',
        autoMergeHalted: Boolean(canaryResult.autoMergeHalted),
        selfHealEnabledPersistedFalse: Boolean(canaryResult.selfHealEnabledPersistedFalse),
        promotionDecision,
        canaryResult,
        canary: canaryResult.canary ?? null,
        rollback: canaryResult.rollback ?? null,
        mergeCommitSha: canaryResult.mergeCommitSha ?? null,
        revertCommitSha: canaryResult.revertCommitSha ?? null,
        revertBranch: canaryResult.revertBranch ?? null,
        revertBranchRetained: Boolean(canaryResult.revertBranchRetained),
      };
    }

    const healthyTx = db.transaction(() => {
      const updateRes = db.prepare(`
        UPDATE self_heal_remediations
        SET state = 'resolved',
            review_provider = @review_provider,
            blast_radius_tier = @blast_radius_tier,
            blast_radius_reasons_json = @blast_radius_reasons_json,
            last_error = NULL,
            resolved_at = COALESCE(@resolved_at, resolved_at),
            updated_at = @updated_at
        WHERE project_id = @project_id AND finding_id = @finding_id AND state = 'promoting'
      `).run({
        project_id: projectId,
        finding_id: findingId,
        review_provider: independence.triageProvider,
        blast_radius_tier: effectiveTier,
        blast_radius_reasons_json: JSON.stringify(effectiveReasons),
        resolved_at: nowIso,
        updated_at: nowIso,
      });

      const row = db.prepare(
        'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
      ).get(projectId, findingId);

      if (updateRes.changes === 0) {
        const actualState = row?.state ?? 'missing';
        const incident = insertIncidentRow(db, {
          projectId,
          findingId,
          taskId: remediation.taskId,
          eventType: 'promotion_state_changed_concurrently',
          severity: 'warn',
          message: `Finding ${findingId} canary promotion completion did not overwrite concurrent state "${actualState}" (expected "promoting")`,
          details: {
            actor,
            expectedState: 'promoting',
            actualState,
            repairProvider: independence.huntProvider,
            reviewProvider: independence.triageProvider,
            verdict: 'PASS',
            mergeCommitSha: canaryResult.mergeCommitSha ?? null,
            sourceBranch: canaryResult.sourceBranch ?? null,
            targetBranch: canaryResult.targetBranch ?? null,
            reviewedSha: canaryResult.reviewedSha ?? null,
          },
          redactOptions,
          createdAt: nowIso,
        });
        return {
          finding,
          remediation: rowToRemediation(row),
          incident,
          outcome: 'promotion_state_changed_concurrently',
          casLost: true,
          exhausted: false,
          cooldownUntil: row?.cooldown_until ?? null,
          autoMergeAllowed: true,
          requiresOperatorApproval: actualState !== 'resolved',
          merged: true,
          rolledBack: false,
          conflicted: false,
          paused: actualState === 'halted',
          promotionDecision,
          canaryResult,
          canary: canaryResult.canary ?? null,
          rollback: null,
          mergeCommitSha: canaryResult.mergeCommitSha ?? null,
          revertCommitSha: null,
          revertBranch: null,
        };
      }

      markFindingResolved(db, projectId, findingId, nowIso);

      const incident = insertIncidentRow(db, {
        projectId,
        findingId,
        taskId: remediation.taskId,
        eventType: 'repair_review_passed_tier1',
        severity: 'info',
        message: canaryResult.canary
          ? `Finding ${findingId} passed independent review by ${independence.triageProvider}; Tier-1 auto-merge ${canaryResult.mergeCommitSha.slice(0, 12)} passed health canary`
          : `Finding ${findingId} passed independent review by ${independence.triageProvider}; Tier-1 auto-merge ${canaryResult.mergeCommitSha.slice(0, 12)} committed`,
        details: {
          actor,
          repairProvider: independence.huntProvider,
          reviewProvider: independence.triageProvider,
          verdict: 'PASS',
          blastRadiusTier: effectiveTier,
          blastRadiusReasons: effectiveReasons,
          autoMergeAllowed: true,
          requiresOperatorApproval: false,
          promotionCode: promotionDecision.code,
          merged: true,
          sourceBranch: canaryResult.sourceBranch,
          targetBranch: canaryResult.targetBranch,
          reviewedSha: canaryResult.reviewedSha,
          mergeCommitSha: canaryResult.mergeCommitSha,
          ...(canaryResult.canary ? { canary: canaryResult.canary } : {}),
          ...(cleanSummary ? { summary: cleanSummary } : {}),
          ...(redactedFindings !== null ? { reviewFindings: redactedFindings } : {}),
        },
        redactOptions,
        createdAt: nowIso,
      });

      return {
        finding: getFinding(db, projectId, findingId) ?? finding,
        remediation: rowToRemediation(row),
        incident,
        outcome: canaryResult.canary ? 'tier1_auto_merge_healthy' : 'tier1_auto_merge_committed',
        exhausted: false,
        cooldownUntil: null,
        autoMergeAllowed: true,
        requiresOperatorApproval: false,
        merged: true,
        rolledBack: false,
        conflicted: false,
        paused: false,
        promotionDecision,
        canaryResult,
        canary: canaryResult.canary ?? null,
        rollback: null,
        mergeCommitSha: canaryResult.mergeCommitSha ?? null,
        revertCommitSha: null,
        revertBranch: null,
      };
    });

    const healthyResult = healthyTx();
    if (!healthyResult.casLost) {
      await runCleanupWorktree();
    }
    return healthyResult;
  }

  const nextState = allowAutoMerge
    ? 'resolved'
    : (targetPaused && effectiveTier === 1 && basePromotionDecision.allowed === true
        ? 'needs_operator_attention'
        : 'awaiting_operator_approval');
  const resolvedAt = allowAutoMerge ? nowIso : null;

  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE self_heal_remediations
      SET state = @state,
          review_provider = @review_provider,
          blast_radius_tier = @blast_radius_tier,
          blast_radius_reasons_json = @blast_radius_reasons_json,
          last_error = NULL,
          resolved_at = COALESCE(@resolved_at, resolved_at),
          updated_at = @updated_at
      WHERE project_id = @project_id AND finding_id = @finding_id
    `).run({
      project_id: projectId,
      finding_id: findingId,
      state: nextState,
      review_provider: independence.triageProvider,
      blast_radius_tier: effectiveTier,
      blast_radius_reasons_json: JSON.stringify(effectiveReasons),
      resolved_at: resolvedAt,
      updated_at: nowIso,
    });

    if (nextState === 'resolved') {
      markFindingResolved(db, projectId, findingId, nowIso);
    }

    const incident = insertIncidentRow(db, {
      projectId,
      findingId,
      taskId: remediation.taskId,
      eventType: allowAutoMerge
        ? 'repair_review_passed_tier1'
        : (nextState === 'needs_operator_attention' ? 'target_auto_merge_paused' : 'repair_awaiting_operator_approval'),
      severity: nextState === 'needs_operator_attention' ? 'warn' : 'info',
      message: allowAutoMerge
        ? `Finding ${findingId} passed independent review by ${independence.triageProvider} (Tier 1 eligible for canary-gated auto-merge)`
        : (nextState === 'needs_operator_attention'
            ? `Finding ${findingId} passed independent review by ${independence.triageProvider}; held in needs_operator_attention because target "${targetBranch}" is paused`
            : `Finding ${findingId} passed independent review by ${independence.triageProvider}; held in awaiting_operator_approval (${promotionDecision.code})`),
      details: {
        actor,
        repairProvider: independence.huntProvider,
        reviewProvider: independence.triageProvider,
        verdict: 'PASS',
        blastRadiusTier: effectiveTier,
        blastRadiusReasons: effectiveReasons,
        autoMergeAllowed: allowAutoMerge,
        requiresOperatorApproval: !allowAutoMerge,
        promotionCode: promotionDecision.code,
        ...(cleanSummary ? { summary: cleanSummary } : {}),
        ...(redactedFindings !== null ? { reviewFindings: redactedFindings } : {}),
      },
      redactOptions,
      createdAt: nowIso,
    });

    const row = db.prepare(
      'SELECT * FROM self_heal_remediations WHERE project_id = ? AND finding_id = ?',
    ).get(projectId, findingId);

    return {
      finding: nextState === 'resolved' ? (getFinding(db, projectId, findingId) ?? finding) : finding,
      remediation: rowToRemediation(row),
      incident,
      outcome: allowAutoMerge
        ? 'tier1_auto_merge_eligible'
        : (nextState === 'needs_operator_attention' ? 'target_auto_merge_paused' : 'awaiting_operator_approval'),
      exhausted: false,
      cooldownUntil: null,
      autoMergeAllowed: allowAutoMerge,
      requiresOperatorApproval: !allowAutoMerge,
      promotionDecision,
    };
  });

  return tx();
}
