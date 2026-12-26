/**
 * self-heal-findings-store.js
 *
 * Additive per-project SQLite WAL store for telemetry-driven self-audit
 * findings (`self_heal_findings`) with deterministic SHA-256 deduplication
 * (A01, D10).
 *
 * Design guarantees:
 * - A01: Uses src/persistence/sqlite-provider.js exclusively (never imports
 *   better-sqlite3 directly). Creates only the additive `self_heal_findings`
 *   table and its indexes; never alters campaigns, milestones, tasks, or
 *   subtasks schemas or rows.
 * - D10: Persists distinct `hunt_provider` and `triage_provider` columns plus
 *   the `awaiting_independent_triage` state. Rejects matching hunt/triage
 *   providers (case-insensitive, trimmed) on write.
 */

import { createHash } from 'crypto';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import { openDatabase, applyStandardPragmas } from '../persistence/sqlite-provider.js';

export const VALID_SEVERITIES = new Set(['P0', 'P1', 'P2']);

export const VALID_STATUSES = new Set([
  'open',
  'verified',
  'unverified',
  'repro_timeout',
  'repro_unsafe',
  'awaiting_independent_triage',
  'triaged',
  'resolved',
]);

export const VALID_VERIFICATION_STATUSES = new Set([
  'verified',
  'unverified',
  'repro_timeout',
  'repro_unsafe',
]);

export const VALID_TRIAGE_STATUSES = new Set([
  'triaged',
  'resolved',
]);

export class SelfHealFindingsStoreError extends Error {
  constructor(message, code = 'INVALID_INPUT', details = undefined) {
    super(message);
    this.name = 'SelfHealFindingsStoreError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS self_heal_findings (
  finding_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line >= 0),
  category TEXT NOT NULL DEFAULT 'general',
  severity TEXT NOT NULL CHECK (severity IN ('P0', 'P1', 'P2')),
  root_cause TEXT NOT NULL,
  repro_cmd TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (
    'open',
    'verified',
    'unverified',
    'repro_timeout',
    'repro_unsafe',
    'awaiting_independent_triage',
    'triaged',
    'resolved'
  )),
  occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  hunt_provider TEXT NOT NULL,
  triage_provider TEXT,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_self_heal_findings_project_status
  ON self_heal_findings (project_id, status);
CREATE INDEX IF NOT EXISTS idx_self_heal_findings_project_severity
  ON self_heal_findings (project_id, severity);
CREATE INDEX IF NOT EXISTS idx_self_heal_findings_project_location
  ON self_heal_findings (project_id, file_path, line);
CREATE INDEX IF NOT EXISTS idx_self_heal_findings_project_last_seen
  ON self_heal_findings (project_id, last_seen_at DESC);
`;

function assertDbHandle(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.pragma !== 'function' || typeof db.prepare !== 'function') {
    throw new SelfHealFindingsStoreError('A valid SQLite database handle is required', 'INVALID_DB');
  }
}

function normalizeRequiredString(value, fieldName, code = 'MISSING_REQUIRED_FIELD') {
  if (typeof value !== 'string') {
    throw new SelfHealFindingsStoreError(`${fieldName} is required and must be a non-empty string`, code);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new SelfHealFindingsStoreError(`${fieldName} is required and must be a non-empty string`, code);
  }
  return trimmed;
}

function normalizeProvider(value) {
  return value.trim().toLowerCase();
}

function normalizeFilePath(filePath) {
  if (typeof filePath !== 'string') {
    throw new SelfHealFindingsStoreError('filePath is required and must be a non-empty string', 'INVALID_FILE_PATH');
  }
  const raw = filePath.trim();
  if (!raw) {
    throw new SelfHealFindingsStoreError('filePath is required and must be a non-empty string', 'INVALID_FILE_PATH');
  }
  if (raw.includes('\0')) {
    throw new SelfHealFindingsStoreError('filePath must not contain null bytes', 'INVALID_FILE_PATH');
  }
  if (/^[a-zA-Z]:/.test(raw) || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    throw new SelfHealFindingsStoreError('filePath must be a repo-relative path', 'INVALID_FILE_PATH');
  }

  let posix = raw.replace(/\\/g, '/');
  if (posix.startsWith('/')) {
    throw new SelfHealFindingsStoreError('filePath must be a repo-relative path, not absolute', 'INVALID_FILE_PATH');
  }

  // Collapse repeated slashes and strip leading "./" segments.
  posix = posix.replace(/\/+/g, '/');
  while (posix.startsWith('./')) {
    posix = posix.slice(2);
  }

  const rawSegments = posix.split('/');
  const segments = [];
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      throw new SelfHealFindingsStoreError('filePath must not contain path traversal segments (..)', 'INVALID_FILE_PATH');
    }
    segments.push(seg);
  }

  if (segments.length === 0) {
    throw new SelfHealFindingsStoreError('filePath must resolve to a non-empty repo-relative path', 'INVALID_FILE_PATH');
  }
  return segments.join('/');
}

function normalizeLine(line) {
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 0) {
    throw new SelfHealFindingsStoreError('line must be an integer >= 0', 'INVALID_LINE');
  }
  return line;
}

function normalizeCategory(category, rule) {
  const candidate = category !== undefined ? category : rule;
  if (candidate === undefined || candidate === null) {
    return 'general';
  }
  if (typeof candidate !== 'string') {
    throw new SelfHealFindingsStoreError('category/rule must be a string', 'INVALID_CATEGORY');
  }
  const normalized = candidate.trim().toLowerCase().replace(/\s+/g, ' ');
  return normalized || 'general';
}

function normalizeRootCauseSignature(rootCause) {
  const trimmed = normalizeRequiredString(rootCause, 'rootCause', 'MISSING_REQUIRED_FIELD');
  return trimmed.replace(/\s+/g, ' ').toLowerCase();
}

function validateSeverity(severity, defaultValue = undefined) {
  if (severity === undefined) {
    if (defaultValue !== undefined) return defaultValue;
    throw new SelfHealFindingsStoreError('severity is required and must be one of P0, P1, P2', 'INVALID_SEVERITY');
  }
  if (typeof severity !== 'string' || !VALID_SEVERITIES.has(severity)) {
    throw new SelfHealFindingsStoreError(`Invalid severity: ${String(severity)} (expected P0, P1, or P2)`, 'INVALID_SEVERITY');
  }
  return severity;
}

function validateStatus(status, defaultValue = undefined, allowedSet = VALID_STATUSES) {
  if (status === undefined) {
    if (defaultValue !== undefined) return defaultValue;
    throw new SelfHealFindingsStoreError('status is required', 'INVALID_STATUS');
  }
  if (typeof status !== 'string' || !allowedSet.has(status)) {
    throw new SelfHealFindingsStoreError(`Invalid status: ${String(status)}`, 'INVALID_STATUS');
  }
  return status;
}

function validateNonNegativeInt(value, fieldName, code = 'INVALID_INPUT') {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new SelfHealFindingsStoreError(`${fieldName} must be an integer >= 0`, code);
  }
  return value;
}

function hasSelfHealFindingsTable(db) {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'self_heal_findings'",
  ).get();
  return Boolean(row);
}

function normalizeTriageProviderRequired(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new SelfHealFindingsStoreError(
      'D10 violation: triageProvider must be a non-empty provider distinct from huntProvider',
      'SAME_PROVIDER_TRIAGE',
    );
  }
  return value.trim();
}

function assertNotSameProvider(huntProvider, triageProvider, findingId = undefined) {
  if (normalizeProvider(triageProvider) === normalizeProvider(huntProvider)) {
    throw new SelfHealFindingsStoreError(
      'D10 violation: triageProvider must differ from huntProvider',
      'SAME_PROVIDER_TRIAGE',
      findingId !== undefined
        ? { findingId, huntProvider, triageProvider }
        : { huntProvider, triageProvider },
    );
  }
}

function normalizeOptionalString(value, fieldName) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new SelfHealFindingsStoreError(`${fieldName} must be a string or null`, 'INVALID_INPUT');
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeEvidenceJson(evidence, evidenceJson) {
  if (evidenceJson !== undefined) {
    if (typeof evidenceJson !== 'string') {
      throw new SelfHealFindingsStoreError('evidenceJson must be a valid JSON string', 'INVALID_EVIDENCE');
    }
    try {
      JSON.parse(evidenceJson);
    } catch {
      throw new SelfHealFindingsStoreError('evidenceJson must be valid JSON', 'INVALID_EVIDENCE');
    }
    return evidenceJson;
  }
  if (evidence === undefined) {
    return '{}';
  }
  if (evidence === null) {
    return 'null';
  }
  try {
    return JSON.stringify(evidence);
  } catch {
    throw new SelfHealFindingsStoreError('evidence must be JSON-serializable', 'INVALID_EVIDENCE');
  }
}

function normalizeTimestamp(value) {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== 'string' || !value.trim()) {
    throw new SelfHealFindingsStoreError('timestamp must be a non-empty ISO string', 'INVALID_TIMESTAMP');
  }
  return value.trim();
}

function parseEvidenceJson(raw) {
  if (typeof raw !== 'string') return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const MAX_PRIOR_ATTEMPTS = 50;

function hasRegressionHistory(evidence) {
  return (
    evidence !== null
    && typeof evidence === 'object'
    && !Array.isArray(evidence)
    && (
      evidence.reopenedAt !== undefined
      || evidence.regressionCount !== undefined
      || Array.isArray(evidence.priorAttempts)
      || evidence.previousStatus === 'resolved'
    )
  );
}

function buildReopenedEvidenceJson(existing, incomingEvidenceJson, now) {
  const prevEvidence = parseEvidenceJson(existing.evidence_json);
  const prevObj = prevEvidence !== null && typeof prevEvidence === 'object' && !Array.isArray(prevEvidence)
    ? prevEvidence
    : { raw: prevEvidence };
  const {
    priorAttempts: existingPriorAttempts,
    regressionCount: existingRegressionCount,
    reopenedAt: _prevReopenedAt,
    verifiedAt: _prevVerifiedAt,
    previousStatus: _prevStatus,
    ...prevCleanEvidence
  } = prevObj;

  const snapshot = {
    status: existing.status,
    severity: existing.severity,
    huntProvider: existing.hunt_provider,
    triageProvider: existing.triage_provider ?? null,
    reproCmd: existing.repro_cmd ?? null,
    lastSeenAt: existing.last_seen_at,
    updatedAt: existing.updated_at,
    evidence: prevCleanEvidence,
  };
  const priorAttempts = Array.isArray(existingPriorAttempts)
    ? [...existingPriorAttempts, snapshot].slice(-MAX_PRIOR_ATTEMPTS)
    : [snapshot];
  const regressionCount = (Number.isInteger(existingRegressionCount) && existingRegressionCount >= 0
    ? existingRegressionCount
    : 0) + 1;

  const incoming = parseEvidenceJson(incomingEvidenceJson);
  const merged = incoming !== null && typeof incoming === 'object' && !Array.isArray(incoming)
    ? { ...incoming }
    : (incomingEvidenceJson === '{}' ? {} : { incomingEvidence: incoming });

  merged.reopenedAt = now;
  merged.previousStatus = existing.status;
  merged.regressionCount = regressionCount;
  merged.priorAttempts = priorAttempts;

  return normalizeEvidenceJson(merged);
}

function mergePreservedRegressionEvidence(prevEvidenceRaw, nextEvidenceRaw, { verifiedAt = undefined } = {}) {
  const prevEvidence = parseEvidenceJson(prevEvidenceRaw);
  if (!hasRegressionHistory(prevEvidence)) {
    return nextEvidenceRaw;
  }
  const nextParsed = parseEvidenceJson(nextEvidenceRaw);
  const merged = nextParsed !== null && typeof nextParsed === 'object' && !Array.isArray(nextParsed)
    ? { ...nextParsed }
    : { evidence: nextParsed };

  if (prevEvidence.reopenedAt !== undefined && merged.reopenedAt === undefined) {
    merged.reopenedAt = prevEvidence.reopenedAt;
  }
  if (prevEvidence.previousStatus !== undefined && merged.previousStatus === undefined) {
    merged.previousStatus = prevEvidence.previousStatus;
  }
  if (prevEvidence.regressionCount !== undefined && merged.regressionCount === undefined) {
    merged.regressionCount = prevEvidence.regressionCount;
  }
  if (Array.isArray(prevEvidence.priorAttempts) && !Array.isArray(merged.priorAttempts)) {
    merged.priorAttempts = prevEvidence.priorAttempts;
  }
  if (verifiedAt !== undefined) {
    merged.verifiedAt = verifiedAt;
  } else if (prevEvidence.verifiedAt !== undefined && merged.verifiedAt === undefined) {
    merged.verifiedAt = prevEvidence.verifiedAt;
  }

  return normalizeEvidenceJson(merged);
}

function rowToFinding(row) {
  if (!row) return null;
  return {
    findingId: row.finding_id,
    projectId: row.project_id,
    filePath: row.file_path,
    line: row.line,
    category: row.category,
    severity: row.severity,
    rootCause: row.root_cause,
    reproCmd: row.repro_cmd ?? null,
    status: row.status,
    occurrenceCount: row.occurrence_count,
    huntProvider: row.hunt_provider,
    triageProvider: row.triage_provider ?? null,
    evidence: parseEvidenceJson(row.evidence_json),
    evidenceJson: row.evidence_json,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Open a per-project SQLite WAL database configured for self_heal_findings
 * and initialize the additive schema idempotently when writable.
 *
 * @param {string} dbPath - Path to the SQLite database file or `:memory:`.
 * @param {Object} [options]
 * @returns {import('../persistence/sqlite-provider.js').Database}
 */
export function openSelfHealFindingsDb(dbPath, options = {}) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) {
    throw new SelfHealFindingsStoreError('dbPath must be a non-empty string', 'INVALID_DB_PATH');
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
    ensureSelfHealFindingsTable(db);
  }
  return db;
}

/**
 * Enforce WAL mode (when writable) and idempotently create the additive
 * `self_heal_findings` table and indexes without touching existing operator
 * tables (`campaigns`, `milestones`, `tasks`, `subtasks`).
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @returns {import('../persistence/sqlite-provider.js').Database}
 */
export function ensureSelfHealFindingsTable(db) {
  assertDbHandle(db);
  if (db.readonly) {
    const existing = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'self_heal_findings'",
    ).get();
    if (!existing) {
      throw new SelfHealFindingsStoreError(
        'self_heal_findings table does not exist in read-only database',
        'READONLY_DB',
      );
    }
    return db;
  }
  db.pragma('journal_mode = WAL');
  applyStandardPragmas(db);
  db.exec(SCHEMA_SQL);
  return db;
}

/**
 * Compute a deterministic SHA-256 hex finding ID from canonical normalized
 * fingerprint fields: repo-relative POSIX file path, integer line >= 0,
 * trimmed lowercase category/rule, and whitespace-collapsed root-cause
 * signature.
 *
 * @param {Object} input
 * @param {string} input.filePath
 * @param {number} input.line
 * @param {string} [input.category]
 * @param {string} [input.rule]
 * @param {string} input.rootCause
 * @returns {string} 64-character lowercase SHA-256 hex digest.
 */
export function computeFindingId(input) {
  if (!input || typeof input !== 'object') {
    throw new SelfHealFindingsStoreError('computeFindingId requires an input object', 'INVALID_INPUT');
  }
  const filePath = normalizeFilePath(input.filePath);
  const line = normalizeLine(input.line);
  const category = normalizeCategory(input.category, input.rule);
  const rootCauseSignature = normalizeRootCauseSignature(input.rootCause);

  const canonical = JSON.stringify({
    filePath,
    line,
    category,
    rootCauseSignature,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Insert or deduplicate a harvested self-audit finding in a transaction.
 *
 * Repeated harvests matching an existing non-resolved `finding_id` collapse
 * into that single row (incrementing `occurrence_count` and updating
 * `last_seen_at` / `updated_at`) without duplicating rows or overwriting prior
 * verification/triage state.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {{ finding: Object, created: boolean, deduplicated: boolean }}
 */
export function upsertFinding(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object') {
    throw new SelfHealFindingsStoreError('upsertFinding requires an input object', 'INVALID_INPUT');
  }

  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const filePath = normalizeFilePath(input.filePath);
  const line = normalizeLine(input.line);
  const category = normalizeCategory(input.category, input.rule);
  const rootCause = normalizeRequiredString(input.rootCause, 'rootCause', 'MISSING_REQUIRED_FIELD');
  const huntProvider = normalizeRequiredString(input.huntProvider, 'huntProvider', 'MISSING_REQUIRED_FIELD');
  const triageProvider = normalizeOptionalString(input.triageProvider, 'triageProvider');
  const severity = validateSeverity(input.severity, 'P2');
  const status = validateStatus(input.status, 'open');
  const reproCmd = normalizeOptionalString(input.reproCmd, 'reproCmd');
  const evidenceJson = normalizeEvidenceJson(input.evidence, input.evidenceJson);
  const now = normalizeTimestamp(input.seenAt ?? input.timestamp);

  if (triageProvider !== null) {
    assertNotSameProvider(huntProvider, triageProvider);
  }

  const findingId = computeFindingId({ filePath, line, category, rootCause });

  // Run schema/WAL enforcement outside the transaction (SQLite forbids PRAGMA journal_mode inside transactions).
  ensureSelfHealFindingsTable(db);

  const selectStmt = db.prepare('SELECT * FROM self_heal_findings WHERE finding_id = ?');
  const insertStmt = db.prepare(`
    INSERT INTO self_heal_findings (
      finding_id,
      project_id,
      file_path,
      line,
      category,
      severity,
      root_cause,
      repro_cmd,
      status,
      occurrence_count,
      hunt_provider,
      triage_provider,
      evidence_json,
      first_seen_at,
      last_seen_at,
      updated_at
    ) VALUES (
      @finding_id,
      @project_id,
      @file_path,
      @line,
      @category,
      @severity,
      @root_cause,
      @repro_cmd,
      @status,
      1,
      @hunt_provider,
      @triage_provider,
      @evidence_json,
      @first_seen_at,
      @last_seen_at,
      @updated_at
    )
  `);
  const bumpStmt = db.prepare(`
    UPDATE self_heal_findings
    SET occurrence_count = occurrence_count + 1,
        last_seen_at = @last_seen_at,
        updated_at = @updated_at
    WHERE finding_id = @finding_id AND project_id = @project_id
  `);
  const reopenStmt = db.prepare(`
    UPDATE self_heal_findings
    SET severity = @severity,
        root_cause = @root_cause,
        repro_cmd = @repro_cmd,
        status = @status,
        occurrence_count = occurrence_count + 1,
        hunt_provider = @hunt_provider,
        triage_provider = @triage_provider,
        evidence_json = @evidence_json,
        last_seen_at = @last_seen_at,
        updated_at = @updated_at
    WHERE finding_id = @finding_id AND project_id = @project_id
  `);

  const run = db.transaction(() => {
    const existing = selectStmt.get(findingId);
    if (!existing) {
      insertStmt.run({
        finding_id: findingId,
        project_id: projectId,
        file_path: filePath,
        line,
        category,
        severity,
        root_cause: rootCause,
        repro_cmd: reproCmd,
        status,
        hunt_provider: huntProvider,
        triage_provider: triageProvider,
        evidence_json: evidenceJson,
        first_seen_at: now,
        last_seen_at: now,
        updated_at: now,
      });
      return {
        finding: rowToFinding(selectStmt.get(findingId)),
        created: true,
        deduplicated: false,
      };
    }

    if (existing.project_id !== projectId) {
      throw new SelfHealFindingsStoreError(
        `Finding ${findingId} already belongs to a different project`,
        'FINDING_PROJECT_CONFLICT',
        { findingId, existingProjectId: existing.project_id, projectId },
      );
    }

    if (existing.status !== 'resolved') {
      bumpStmt.run({
        finding_id: findingId,
        project_id: projectId,
        last_seen_at: now,
        updated_at: now,
      });
      return {
        finding: rowToFinding(selectStmt.get(findingId)),
        created: false,
        deduplicated: true,
      };
    }

    // Previously resolved finding re-appeared: reopen on the same finding_id
    // while preserving first_seen_at, prior reproCmd (when omitted), and prior
    // attempt history/regression metadata inside evidence_json.
    reopenStmt.run({
      finding_id: findingId,
      project_id: projectId,
      severity,
      root_cause: rootCause,
      repro_cmd: reproCmd !== null ? reproCmd : existing.repro_cmd,
      status,
      hunt_provider: huntProvider,
      triage_provider: triageProvider,
      evidence_json: buildReopenedEvidenceJson(existing, evidenceJson, now),
      last_seen_at: now,
      updated_at: now,
    });
    return {
      finding: rowToFinding(selectStmt.get(findingId)),
      created: false,
      deduplicated: true,
      reopened: true,
    };
  });

  return run();
}

/**
 * Record the deterministic verification outcome for an existing finding.
 *
 * Accepts only `verified`, `unverified`, `repro_timeout`, or `repro_unsafe`.
 * Fails closed when `(projectId, findingId)` is absent and preserves
 * `occurrence_count`, `first_seen_at`, `last_seen_at`, `hunt_provider`, and
 * `triage_provider`. Re-verifying a finding already in `triaged` or `resolved`
 * preserves that status while still updating `repro_cmd`, `evidence_json`, and
 * `updated_at`.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object} Updated finding record.
 */
export function recordVerificationOutcome(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object') {
    throw new SelfHealFindingsStoreError('recordVerificationOutcome requires an input object', 'INVALID_INPUT');
  }

  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const findingId = normalizeRequiredString(input.findingId, 'findingId', 'MISSING_REQUIRED_FIELD');
  const status = validateStatus(input.status, undefined, VALID_VERIFICATION_STATUSES);
  const hasReproCmd = input.reproCmd !== undefined;
  const reproCmd = hasReproCmd ? normalizeOptionalString(input.reproCmd, 'reproCmd') : undefined;
  const hasEvidence = input.evidence !== undefined || input.evidenceJson !== undefined;
  const evidenceJson = hasEvidence ? normalizeEvidenceJson(input.evidence, input.evidenceJson) : undefined;
  const updatedAt = normalizeTimestamp(input.updatedAt);

  ensureSelfHealFindingsTable(db);

  const selectStmt = db.prepare('SELECT * FROM self_heal_findings WHERE project_id = ? AND finding_id = ?');
  const updateStmt = db.prepare(`
    UPDATE self_heal_findings
    SET status = @status,
        repro_cmd = @repro_cmd,
        evidence_json = @evidence_json,
        updated_at = @updated_at
    WHERE project_id = @project_id AND finding_id = @finding_id
  `);

  const run = db.transaction(() => {
    const existing = selectStmt.get(projectId, findingId);
    if (!existing) {
      throw new SelfHealFindingsStoreError(
        `Finding not found: ${findingId} (project ${projectId})`,
        'FINDING_NOT_FOUND',
        { projectId, findingId },
      );
    }

    const nextStatus = VALID_TRIAGE_STATUSES.has(existing.status) ? existing.status : status;
    const rawNextEvidenceJson = hasEvidence ? evidenceJson : existing.evidence_json;
    const nextEvidenceJson = mergePreservedRegressionEvidence(
      existing.evidence_json,
      rawNextEvidenceJson,
      { verifiedAt: status === 'verified' ? updatedAt : undefined },
    );

    updateStmt.run({
      project_id: projectId,
      finding_id: findingId,
      status: nextStatus,
      repro_cmd: hasReproCmd ? reproCmd : existing.repro_cmd,
      evidence_json: nextEvidenceJson,
      updated_at: updatedAt,
    });

    return rowToFinding(selectStmt.get(projectId, findingId));
  });

  return run();
}

/**
 * Transition an existing finding to `awaiting_independent_triage` when no
 * second provider is online (D10).
 *
 * Preserves `hunt_provider`, `occurrence_count`, `first_seen_at`, and
 * `last_seen_at`. Preserves an existing `triaged`/`resolved` status (leaving
 * the row unchanged) and any existing non-null `triage_provider` instead of
 * resetting `triage_provider` to `null`.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object} Updated finding record.
 */
export function markAwaitingIndependentTriage(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object') {
    throw new SelfHealFindingsStoreError('markAwaitingIndependentTriage requires an input object', 'INVALID_INPUT');
  }

  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const findingId = normalizeRequiredString(input.findingId, 'findingId', 'MISSING_REQUIRED_FIELD');
  const reason = normalizeOptionalString(input.reason, 'reason');
  const hasEvidence = input.evidence !== undefined || input.evidenceJson !== undefined;
  const validatedEvidenceJson = hasEvidence ? normalizeEvidenceJson(input.evidence, input.evidenceJson) : undefined;
  const updatedAt = normalizeTimestamp(input.updatedAt);

  ensureSelfHealFindingsTable(db);

  const selectStmt = db.prepare('SELECT * FROM self_heal_findings WHERE project_id = ? AND finding_id = ?');
  const updateStmt = db.prepare(`
    UPDATE self_heal_findings
    SET status = 'awaiting_independent_triage',
        triage_provider = @triage_provider,
        evidence_json = @evidence_json,
        updated_at = @updated_at
    WHERE project_id = @project_id AND finding_id = @finding_id
  `);

  const run = db.transaction(() => {
    const existing = selectStmt.get(projectId, findingId);
    if (!existing) {
      throw new SelfHealFindingsStoreError(
        `Finding not found: ${findingId} (project ${projectId})`,
        'FINDING_NOT_FOUND',
        { projectId, findingId },
      );
    }

    if (VALID_TRIAGE_STATUSES.has(existing.status)) {
      return rowToFinding(existing);
    }

    const preservedTriageProvider =
      typeof existing.triage_provider === 'string' && existing.triage_provider.trim().length > 0
        ? existing.triage_provider
        : null;

    let nextEvidenceJson = hasEvidence
      ? mergePreservedRegressionEvidence(existing.evidence_json, validatedEvidenceJson)
      : existing.evidence_json;
    if (reason !== null) {
      const base = parseEvidenceJson(nextEvidenceJson);
      const merged = base !== null && typeof base === 'object' && !Array.isArray(base)
        ? { ...base, awaitingIndependentTriageReason: reason }
        : { previousEvidence: base, awaitingIndependentTriageReason: reason };
      nextEvidenceJson = normalizeEvidenceJson(merged);
    }

    updateStmt.run({
      project_id: projectId,
      finding_id: findingId,
      triage_provider: preservedTriageProvider,
      evidence_json: nextEvidenceJson,
      updated_at: updatedAt,
    });

    return rowToFinding(selectStmt.get(projectId, findingId));
  });

  return run();
}

/**
 * Record an independent triage outcome for an existing finding (D10).
 *
 * Enforces D10 fail-closed: `triageProvider` must be non-empty and differ from
 * stored `hunt_provider` after trim + lowercase normalization, otherwise throws
 * `SelfHealFindingsStoreError` with code `SAME_PROVIDER_TRIAGE`.
 *
 * Accepts `status` of `triaged` (default) or `resolved`, plus optional
 * validated `severity` (`P0|P1|P2`) and `evidence`.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @returns {Object} Updated finding record.
 */
export function recordTriageOutcome(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object') {
    throw new SelfHealFindingsStoreError('recordTriageOutcome requires an input object', 'INVALID_INPUT');
  }

  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const findingId = normalizeRequiredString(input.findingId, 'findingId', 'MISSING_REQUIRED_FIELD');
  const triageProvider = normalizeTriageProviderRequired(input.triageProvider);
  const status = validateStatus(input.status, 'triaged', VALID_TRIAGE_STATUSES);
  const hasSeverity = input.severity !== undefined;
  const severity = hasSeverity ? validateSeverity(input.severity) : undefined;
  const hasEvidence = input.evidence !== undefined || input.evidenceJson !== undefined;
  const evidenceJson = hasEvidence ? normalizeEvidenceJson(input.evidence, input.evidenceJson) : undefined;
  const updatedAt = normalizeTimestamp(input.updatedAt);

  ensureSelfHealFindingsTable(db);

  const selectStmt = db.prepare('SELECT * FROM self_heal_findings WHERE project_id = ? AND finding_id = ?');
  const updateStmt = db.prepare(`
    UPDATE self_heal_findings
    SET triage_provider = @triage_provider,
        status = @status,
        severity = @severity,
        evidence_json = @evidence_json,
        updated_at = @updated_at
    WHERE project_id = @project_id AND finding_id = @finding_id
  `);

  const run = db.transaction(() => {
    const existing = selectStmt.get(projectId, findingId);
    if (!existing) {
      throw new SelfHealFindingsStoreError(
        `Finding not found: ${findingId} (project ${projectId})`,
        'FINDING_NOT_FOUND',
        { projectId, findingId },
      );
    }

    assertNotSameProvider(existing.hunt_provider, triageProvider, findingId);

    const rawNextEvidenceJson = hasEvidence ? evidenceJson : existing.evidence_json;
    const nextEvidenceJson = mergePreservedRegressionEvidence(
      existing.evidence_json,
      rawNextEvidenceJson,
    );

    updateStmt.run({
      project_id: projectId,
      finding_id: findingId,
      triage_provider: triageProvider,
      status,
      severity: hasSeverity ? severity : existing.severity,
      evidence_json: nextEvidenceJson,
      updated_at: updatedAt,
    });

    return rowToFinding(selectStmt.get(projectId, findingId));
  });

  return run();
}

/**
 * Retrieve a single finding scoped strictly to `projectId`.
 * Returns `null` when the table or finding is absent.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {string} projectId
 * @param {string} findingId
 * @returns {Object|null}
 */
export function getFinding(db, projectId, findingId) {
  assertDbHandle(db);
  const normalizedProjectId = normalizeRequiredString(projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const normalizedFindingId = normalizeRequiredString(findingId, 'findingId', 'MISSING_REQUIRED_FIELD');

  if (!hasSelfHealFindingsTable(db)) {
    return null;
  }

  const row = db.prepare(
    'SELECT * FROM self_heal_findings WHERE project_id = ? AND finding_id = ?',
  ).get(normalizedProjectId, normalizedFindingId);
  return rowToFinding(row);
}

/**
 * List project-scoped findings using parameterized SQL ordered by
 * `last_seen_at DESC, finding_id ASC`.
 * Returns `[]` when the table or matching findings are absent.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} options
 * @param {string} options.projectId
 * @param {string} [options.status]
 * @param {string} [options.severity]
 * @param {string} [options.filePath]
 * @param {number} [options.limit]
 * @param {number} [options.offset]
 * @returns {Object[]}
 */
export function listFindings(db, options) {
  assertDbHandle(db);
  if (!options || typeof options !== 'object') {
    throw new SelfHealFindingsStoreError('listFindings requires an options object', 'INVALID_INPUT');
  }

  const projectId = normalizeRequiredString(options.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const conditions = ['project_id = ?'];
  const params = [projectId];

  if (options.status !== undefined) {
    conditions.push('status = ?');
    params.push(validateStatus(options.status));
  }
  if (options.severity !== undefined) {
    conditions.push('severity = ?');
    params.push(validateSeverity(options.severity));
  }
  if (options.filePath !== undefined) {
    conditions.push('file_path = ?');
    params.push(normalizeFilePath(options.filePath));
  }

  const hasLimit = options.limit !== undefined;
  const hasOffset = options.offset !== undefined;
  const limit = hasLimit ? validateNonNegativeInt(options.limit, 'limit', 'INVALID_LIMIT') : undefined;
  const offset = hasOffset ? validateNonNegativeInt(options.offset, 'offset', 'INVALID_OFFSET') : undefined;

  if (!hasSelfHealFindingsTable(db)) {
    return [];
  }

  let sql = `SELECT * FROM self_heal_findings WHERE ${conditions.join(' AND ')} ORDER BY last_seen_at DESC, finding_id ASC`;
  if (hasLimit) {
    sql += ' LIMIT ?';
    params.push(limit);
  } else if (hasOffset) {
    sql += ' LIMIT -1';
  }
  if (hasOffset) {
    sql += ' OFFSET ?';
    params.push(offset);
  }

  const rows = db.prepare(sql).all(...params);
  return rows.map(rowToFinding);
}

/**
 * Count project-scoped findings matching the same filter criteria as
 * `listFindings` while ignoring pagination (`limit` / `offset`).
 * Returns `0` when the table is absent (safe for read-only DB handles).
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} options
 * @param {string} options.projectId
 * @param {string} [options.status]
 * @param {string} [options.severity]
 * @param {string} [options.filePath]
 * @returns {number}
 */
export function countFindings(db, options) {
  assertDbHandle(db);
  if (!options || typeof options !== 'object') {
    throw new SelfHealFindingsStoreError('countFindings requires an options object', 'INVALID_INPUT');
  }

  const projectId = normalizeRequiredString(options.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const conditions = ['project_id = ?'];
  const params = [projectId];

  if (options.status !== undefined) {
    conditions.push('status = ?');
    params.push(validateStatus(options.status));
  }
  if (options.severity !== undefined) {
    conditions.push('severity = ?');
    params.push(validateSeverity(options.severity));
  }
  if (options.filePath !== undefined) {
    conditions.push('file_path = ?');
    params.push(normalizeFilePath(options.filePath));
  }

  if (!hasSelfHealFindingsTable(db)) {
    return 0;
  }

  const row = db.prepare(
    `SELECT COUNT(*) AS cnt FROM self_heal_findings WHERE ${conditions.join(' AND ')}`,
  ).get(...params);
  return Number(row?.cnt ?? 0);
}

/**
 * Persist independent-triage outcomes from a parsed `triage.json` artifact into
 * `self_heal_findings` (D10, A05, A01).
 *
 * - A05: `triageProvider` MUST be credential-derived from the loop engine's
 *   attempt assignment (`assignment.provider`), never asserted inside the
 *   triage payload. Any `triageProvider` / `provider` keys in the JSON payload
 *   are ignored.
 * - D10: Fails closed with `SelfHealFindingsStoreError` (`SAME_PROVIDER_TRIAGE`)
 *   when `triageProvider` is empty or matches any referenced finding's stored
 *   `hunt_provider` (trimmed, case-insensitive). Runs inside a single
 *   transaction so a D10 violation rolls back the entire artifact writeback.
 * - Non-clobbering: Preserves findings already in `triaged` or `resolved`
 *   status with a non-null `triage_provider`.
 *
 * Accepts `{ findings: [...] }`, `{ triaged: [...] }`, or a raw array of entries.
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {Object} input
 * @param {string} input.projectId
 * @param {string} input.triageProvider
 * @param {Object|Array|null} [input.triage]
 * @param {Buffer|Uint8Array|string|null} [input.triageBytes]
 * @param {string} [input.updatedAt]
 * @returns {{ updated: Object[], skipped: Object[], total: number }}
 */
export function applyIndependentTriageArtifact(db, input) {
  assertDbHandle(db);
  if (!input || typeof input !== 'object') {
    throw new SelfHealFindingsStoreError('applyIndependentTriageArtifact requires an input object', 'INVALID_INPUT');
  }

  const projectId = normalizeRequiredString(input.projectId, 'projectId', 'MISSING_REQUIRED_FIELD');
  const triageProvider = normalizeTriageProviderRequired(input.triageProvider);
  const updatedAt = normalizeTimestamp(input.updatedAt);

  let doc = input.triage;
  if ((doc === undefined || doc === null) && input.triageBytes !== undefined && input.triageBytes !== null) {
    const raw = typeof input.triageBytes === 'string'
      ? input.triageBytes
      : Buffer.from(input.triageBytes).toString('utf8');
    try {
      doc = JSON.parse(raw);
    } catch (err) {
      throw new SelfHealFindingsStoreError(`Invalid triage.json JSON: ${err.message}`, 'INVALID_TRIAGE_ARTIFACT');
    }
  }

  let entries = [];
  if (Array.isArray(doc)) {
    entries = doc;
  } else if (doc && typeof doc === 'object') {
    if (Array.isArray(doc.findings)) {
      entries = doc.findings;
    } else if (Array.isArray(doc.triaged)) {
      entries = doc.triaged;
    }
  }

  ensureSelfHealFindingsTable(db);
  const selectStmt = db.prepare('SELECT * FROM self_heal_findings WHERE project_id = ? AND finding_id = ?');
  const updateStmt = db.prepare(`
    UPDATE self_heal_findings
    SET triage_provider = @triage_provider,
        status = @status,
        severity = @severity,
        evidence_json = @evidence_json,
        updated_at = @updated_at
    WHERE project_id = @project_id AND finding_id = @finding_id
  `);

  const updated = [];
  const skipped = [];

  const run = db.transaction(() => {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        skipped.push({ reason: 'invalid_entry' });
        continue;
      }

      const rawId = typeof entry.findingId === 'string'
        ? entry.findingId
        : (typeof entry.finding_id === 'string' ? entry.finding_id : '');
      const findingId = rawId.trim();
      if (!findingId) {
        skipped.push({ reason: 'missing_finding_id' });
        continue;
      }

      const existing = selectStmt.get(projectId, findingId);
      if (!existing) {
        skipped.push({ findingId, reason: 'finding_not_found' });
        continue;
      }

      // Enforce D10 before non-clobber skip so same-provider triage always fails closed.
      assertNotSameProvider(existing.hunt_provider, triageProvider, findingId);

      // Never clobber an already-triaged/resolved finding that has a recorded provider.
      if ((existing.status === 'triaged' || existing.status === 'resolved') && existing.triage_provider) {
        skipped.push({
          findingId,
          reason: 'already_triaged',
          status: existing.status,
          triageProvider: existing.triage_provider,
        });
        continue;
      }

      const nextStatus = entry.status === undefined ? 'triaged' : entry.status;
      if (!VALID_TRIAGE_STATUSES.has(nextStatus)) {
        skipped.push({ findingId, reason: 'non_triage_status', status: nextStatus });
        continue;
      }

      const hasSeverity = typeof entry.severity === 'string' && VALID_SEVERITIES.has(entry.severity);
      const hasEvidence = entry.evidence !== undefined || entry.evidenceJson !== undefined;
      const rawNextEvidenceJson = hasEvidence
        ? normalizeEvidenceJson(entry.evidence, entry.evidenceJson)
        : existing.evidence_json;
      const nextEvidenceJson = mergePreservedRegressionEvidence(
        existing.evidence_json,
        rawNextEvidenceJson,
      );

      updateStmt.run({
        project_id: projectId,
        finding_id: findingId,
        triage_provider: triageProvider,
        status: validateStatus(nextStatus, 'triaged', VALID_TRIAGE_STATUSES),
        severity: hasSeverity ? validateSeverity(entry.severity) : existing.severity,
        evidence_json: nextEvidenceJson,
        updated_at: updatedAt,
      });

      updated.push(rowToFinding(selectStmt.get(projectId, findingId)));
    }
  });

  run();
  return { updated, skipped, total: entries.length };
}
