// steering-store.js — Project-SQLite store for in-flight steering directives.
//
// Directives live in each project's state.sqlite (table steering_directives),
// not in the timeline event database. Callers must authorize before writing:
// the author is always supplied by the caller, never inferred here.

import { createHash, randomBytes } from 'crypto';
import { getDb } from './state-db.js';

export const STEERING_TEXT_LIMIT = 2000;
export const STEERING_INJECTION_LIMIT = 6000;
export const STEERING_SCOPES = Object.freeze(['project', 'campaign', 'task']);
export const STEERING_MODES = Object.freeze(['soft', 'interrupt']);

export class SteeringStoreError extends Error {
  constructor(message, { code = 'steering_error', status = 400 } = {}) {
    super(message);
    this.name = 'SteeringStoreError';
    this.code = code;
    this.status = status;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function parseAcknowledgedBy(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowToDirective(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    scope: row.scope,
    targetId: row.target_id ?? null,
    mode: row.mode,
    text: row.text,
    rev: row.rev,
    active: Boolean(row.active),
    pinned: Boolean(row.pinned),
    author: row.author,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    acknowledgedBy: parseAcknowledgedBy(row.acknowledged_by),
  };
}

function validateScope(scope) {
  if (!STEERING_SCOPES.includes(scope)) {
    throw new SteeringStoreError(
      `Invalid steering scope: ${String(scope)} (expected project, campaign, or task)`,
      { code: 'invalid_scope' },
    );
  }
  return scope;
}

function validateMode(mode) {
  if (!STEERING_MODES.includes(mode)) {
    throw new SteeringStoreError(
      `Invalid steering mode: ${String(mode)} (expected soft or interrupt)`,
      { code: 'invalid_mode' },
    );
  }
  return mode;
}

function validateText(text) {
  if (typeof text !== 'string') {
    throw new SteeringStoreError('Steering text must be a string', { code: 'invalid_text' });
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new SteeringStoreError('Steering text must not be empty', { code: 'empty_text' });
  }
  if (trimmed.length > STEERING_TEXT_LIMIT) {
    throw new SteeringStoreError(
      `Steering text exceeds ${STEERING_TEXT_LIMIT} characters`,
      { code: 'text_too_long' },
    );
  }
  return trimmed;
}

function validateTarget(scope, targetId) {
  if (scope === 'project') {
    if (targetId === undefined || targetId === null || targetId === '') return null;
    throw new SteeringStoreError(
      'Project-scoped steering must not specify targetId',
      { code: 'invalid_target' },
    );
  }
  if (typeof targetId !== 'string' || !targetId.trim()) {
    throw new SteeringStoreError(
      `${scope}-scoped steering requires a targetId`,
      { code: 'missing_target' },
    );
  }
  return targetId.trim();
}

function appendWithBudget(state, line) {
  if (state.length >= STEERING_INJECTION_LIMIT) return { text: state, done: false };
  const separator = state.length ? '\n' : '';
  const available = STEERING_INJECTION_LIMIT - state.length - separator.length;
  if (available <= 0) return { text: state, done: false };
  if (line.length <= available) {
    return { text: state + separator + line, done: true };
  }
  return { text: state + separator + line.slice(0, available), done: false };
}

/**
 * Identity of one resolved injection set. max(directive.rev) stays put when
 * a lower-rev directive is edited, pinned, or retired, so warm fingerprints
 * keep a stale block. Empty set is 0 so omitted and null steeringRev hash
 * the same. A non-empty set is a positive safe integer over sorted
 * [id, rev, active, pinned] tuples — text and mode changes are covered
 * because update bumps rev, and acknowledge does not.
 */
function resolvedSteeringRev(directives) {
  if (!directives.length) return 0;
  const tuples = directives.map(directive => [
    directive.id,
    directive.rev,
    directive.active ? 1 : 0,
    directive.pinned ? 1 : 0,
  ]);
  tuples.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  const digest = createHash('sha256').update(JSON.stringify(tuples)).digest();
  // 48 bits fits Number.MAX_SAFE_INTEGER. A zero prefix would look like
  // "no steering" to the rev > 0 gate, so map it to 1.
  const n = digest.readUIntBE(0, 6);
  return n === 0 ? 1 : n;
}

function renderSteeringBlock(groups) {
  const hasDirectives = groups.some(group => group.items.length > 0);
  if (!hasDirectives) return { block: '', rendered: [] };

  let state = '';
  let done = true;
  const rendered = [];

  ({ text: state, done } = appendWithBudget(state, '## Steering Directives'));
  if (!done) return { block: state, rendered };

  for (const group of groups) {
    if (!group.items.length) continue;
    ({ text: state, done } = appendWithBudget(state, `### ${group.label}`));
    if (!done) return { block: state, rendered };
    for (const directive of group.items) {
      const flags = [directive.mode];
      if (directive.pinned) flags.push('pinned');
      const line = `- [rev #${directive.rev}] (${flags.join(', ')}) ${directive.text}`;
      const beforeLen = state.length;
      ({ text: state, done } = appendWithBudget(state, line));
      if (state.length > beforeLen) rendered.push(directive);
      if (!done) return { block: state, rendered };
    }
  }

  return { block: state, rendered };
}

export class SteeringStore {
  /**
   * @param {string} projectDir - Project directory containing state.sqlite
   * @param {string} [projectId] - Default project id for method calls
   */
  constructor(projectDir, projectId = null) {
    if (typeof projectDir !== 'string' || !projectDir) {
      throw new TypeError('projectDir is required');
    }
    this.projectDir = projectDir;
    this.projectId = projectId ?? null;
  }

  _projectId(projectId) {
    const pid = projectId ?? this.projectId;
    if (typeof pid !== 'string' || !pid.trim()) {
      throw new SteeringStoreError('projectId is required', { code: 'missing_project' });
    }
    return pid;
  }

  create({ projectId, scope, targetId, mode = 'soft', text, pinned = false, author } = {}) {
    const pid = this._projectId(projectId);
    const normalizedScope = validateScope(scope);
    const normalizedMode = validateMode(mode);
    const normalizedText = validateText(text);
    const normalizedTarget = validateTarget(normalizedScope, targetId);
    if (typeof author !== 'string' || !author.trim()) {
      throw new SteeringStoreError('author is required', { code: 'missing_author' });
    }

    const id = `steer_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const timestamp = nowIso();
    const db = getDb(this.projectDir);
    db.prepare(`
      INSERT INTO steering_directives (
        id, project_id, scope, target_id, mode, text, rev, active, pinned,
        author, created_at, updated_at, acknowledged_by
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, '[]')
    `).run(
      id,
      pid,
      normalizedScope,
      normalizedTarget,
      normalizedMode,
      normalizedText,
      pinned ? 1 : 0,
      author.trim(),
      timestamp,
      timestamp,
    );

    return this.get({ projectId: pid, id });
  }

  get({ projectId, id } = {}) {
    const pid = this._projectId(projectId);
    if (typeof id !== 'string' || !id) {
      throw new SteeringStoreError('id is required', { code: 'missing_id' });
    }
    const row = getDb(this.projectDir)
      .prepare('SELECT * FROM steering_directives WHERE id = ? AND project_id = ?')
      .get(id, pid);
    if (!row) {
      throw new SteeringStoreError(`Steering directive ${id} not found`, {
        code: 'not_found',
        status: 404,
      });
    }
    return rowToDirective(row);
  }

  list({ projectId, scope, targetId, active, mode } = {}) {
    const pid = this._projectId(projectId);
    const clauses = ['project_id = ?'];
    const params = [pid];

    if (scope !== undefined) {
      clauses.push('scope = ?');
      params.push(validateScope(scope));
    }
    if (mode !== undefined) {
      clauses.push('mode = ?');
      params.push(validateMode(mode));
    }
    if (active !== undefined) {
      clauses.push('active = ?');
      params.push(active ? 1 : 0);
    }
    if (targetId !== undefined) {
      if (targetId === null) {
        clauses.push('target_id IS NULL');
      } else {
        clauses.push('target_id = ?');
        params.push(targetId);
      }
    }

    const rows = getDb(this.projectDir)
      .prepare(`
        SELECT * FROM steering_directives
        WHERE ${clauses.join(' AND ')}
        ORDER BY pinned DESC, created_at DESC, id DESC
      `)
      .all(...params);
    return rows.map(rowToDirective);
  }

  update({ projectId, id, text, mode, pinned, active } = {}) {
    const pid = this._projectId(projectId);
    if (typeof id !== 'string' || !id) {
      throw new SteeringStoreError('id is required', { code: 'missing_id' });
    }
    if (text === undefined && mode === undefined && pinned === undefined && active === undefined) {
      throw new SteeringStoreError('No updatable fields provided', { code: 'empty_update' });
    }

    const db = getDb(this.projectDir);
    const existing = db
      .prepare('SELECT * FROM steering_directives WHERE id = ? AND project_id = ?')
      .get(id, pid);
    if (!existing) {
      throw new SteeringStoreError(`Steering directive ${id} not found`, {
        code: 'not_found',
        status: 404,
      });
    }

    const nextText = text === undefined ? existing.text : validateText(text);
    const nextMode = mode === undefined ? existing.mode : validateMode(mode);
    const nextPinned = pinned === undefined ? existing.pinned : (pinned ? 1 : 0);
    const nextActive = active === undefined ? existing.active : (active ? 1 : 0);

    db.prepare(`
      UPDATE steering_directives
      SET text = ?, mode = ?, pinned = ?, active = ?, rev = rev + 1, updated_at = ?
      WHERE id = ? AND project_id = ?
    `).run(nextText, nextMode, nextPinned, nextActive, nowIso(), id, pid);

    return this.get({ projectId: pid, id });
  }

  retire({ projectId, id } = {}) {
    const pid = this._projectId(projectId);
    if (typeof id !== 'string' || !id) {
      throw new SteeringStoreError('id is required', { code: 'missing_id' });
    }
    const db = getDb(this.projectDir);
    const existing = db
      .prepare('SELECT * FROM steering_directives WHERE id = ? AND project_id = ?')
      .get(id, pid);
    if (!existing) {
      throw new SteeringStoreError(`Steering directive ${id} not found`, {
        code: 'not_found',
        status: 404,
      });
    }
    if (existing.active) {
      db.prepare(`
        UPDATE steering_directives SET active = 0, updated_at = ?
        WHERE id = ? AND project_id = ?
      `).run(nowIso(), id, pid);
    }
    return this.get({ projectId: pid, id });
  }

  acknowledge({ projectId, id, agentId, subtaskId, rev, method = 'prompt', at } = {}) {
    const pid = this._projectId(projectId);
    if (typeof id !== 'string' || !id) {
      throw new SteeringStoreError('id is required', { code: 'missing_id' });
    }
    if (typeof agentId !== 'string' || !agentId.trim()) {
      throw new SteeringStoreError('agentId is required', { code: 'missing_agent' });
    }
    if (typeof subtaskId !== 'string' || !subtaskId.trim()) {
      throw new SteeringStoreError('subtaskId is required', { code: 'missing_subtask' });
    }
    const revNumber = Number(rev);
    if (!Number.isInteger(revNumber) || revNumber < 1) {
      throw new SteeringStoreError('rev must be a positive integer', { code: 'invalid_rev' });
    }

    const db = getDb(this.projectDir);
    const acknowledgeTx = db.transaction(() => {
      const row = db
        .prepare('SELECT * FROM steering_directives WHERE id = ? AND project_id = ?')
        .get(id, pid);
      if (!row) {
        throw new SteeringStoreError(`Steering directive ${id} not found`, {
          code: 'not_found',
          status: 404,
        });
      }

      const acknowledgedBy = parseAcknowledgedBy(row.acknowledged_by);
      const alreadyAcknowledged = acknowledgedBy.some(entry =>
        entry.agentId === agentId &&
        entry.subtaskId === subtaskId &&
        entry.rev === revNumber);
      if (!alreadyAcknowledged) {
        acknowledgedBy.push({
          agentId,
          subtaskId,
          rev: revNumber,
          at: at || nowIso(),
          method,
        });
        db.prepare(`
          UPDATE steering_directives SET acknowledged_by = ?, updated_at = ?
          WHERE id = ? AND project_id = ?
        `).run(JSON.stringify(acknowledgedBy), nowIso(), id, pid);
      }

      return rowToDirective(db
        .prepare('SELECT * FROM steering_directives WHERE id = ? AND project_id = ?')
        .get(id, pid));
    });

    return acknowledgeTx();
  }

  resolveSteering({ projectId, campaignId = null, taskId = null } = {}) {
    const pid = this._projectId(projectId);
    const active = this.list({ projectId: pid, active: true });

    const projectItems = active.filter(directive => directive.scope === 'project');
    const campaignItems = campaignId
      ? active.filter(directive => directive.scope === 'campaign' && directive.targetId === campaignId)
      : [];
    const taskItems = taskId
      ? active.filter(directive => directive.scope === 'task' && directive.targetId === taskId)
      : [];

    const groups = [
      { scope: 'project', label: 'Project', items: projectItems },
      {
        scope: 'campaign',
        label: campaignId ? `Campaign ${campaignId}` : 'Campaign',
        items: campaignItems,
      },
      {
        scope: 'task',
        label: taskId ? `Task ${taskId}` : 'Task',
        items: taskItems,
      },
    ];

    const { block, rendered } = renderSteeringBlock(groups);
    const rev = resolvedSteeringRev(rendered);

    return {
      block,
      rev,
      directives: rendered,
    };
  }

  resolveSteeringBlock({ projectId, campaignId, taskId } = {}) {
    return this.resolveSteering({ projectId, campaignId, taskId }).block;
  }

  getSteeringRev({ projectId, campaignId, taskId } = {}) {
    return this.resolveSteering({ projectId, campaignId, taskId }).rev;
  }
}
