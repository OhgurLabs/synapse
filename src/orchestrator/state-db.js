import { existsSync, mkdirSync, readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';
import Database, { applyStandardPragmas, openDatabase } from '../persistence/sqlite-provider.js';
import { createLogger } from '../logger.js';

const log = createLogger('state-db');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  type TEXT DEFAULT 'standard',
  done_criteria TEXT DEFAULT '',
  branch TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  last_review_at TEXT,
  last_review_summary TEXT,
  next_action TEXT,
  contingency TEXT,
  metadata TEXT DEFAULT '{}',
  PRIMARY KEY (id, project_id)
);

CREATE TABLE IF NOT EXISTS milestones (
  id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  done_criteria TEXT DEFAULT '',
  blocked_by TEXT,
  contingency TEXT,
  sort_order INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  task_ids TEXT DEFAULT '[]',
  metadata TEXT DEFAULT '{}',
  PRIMARY KEY (id, campaign_id),
  FOREIGN KEY (campaign_id, project_id) REFERENCES campaigns(id, project_id)
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  campaign_id TEXT,
  milestone_id TEXT,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  type TEXT DEFAULT 'task',
  category TEXT,
  task_category TEXT,
  channel TEXT DEFAULT 'general',
  thread_id TEXT,
  done_criteria TEXT DEFAULT '',
  owner TEXT,
  plan TEXT,
  context TEXT,
  delegation_context TEXT,
  git_baseline TEXT,
  review_cycle INTEGER DEFAULT 0,
  max_review_cycles INTEGER DEFAULT 3,
  review_findings TEXT,
  review_feedback_history TEXT DEFAULT '[]',
  review_iterations TEXT DEFAULT '[]',
  rework_in_progress INTEGER DEFAULT 0,
  rollback_reason TEXT,
  shared_with TEXT DEFAULT '[]',
  touched_files TEXT DEFAULT '[]',
  dependencies TEXT DEFAULT '[]',
  deliberation TEXT,
  trace_context TEXT,
  validation_report TEXT,
  trust_score TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  completed_at TEXT,
  last_reviewer_id TEXT,
  metadata TEXT DEFAULT '{}',
  PRIMARY KEY (id, project_id)
);

CREATE TABLE IF NOT EXISTS task_state_versions (
  project_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS campaign_state_versions (
  project_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS subtasks (
  id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  assignee TEXT,
  complexity TEXT DEFAULT 'medium',
  role TEXT,
  suggested_role TEXT,
  result TEXT,
  error TEXT,
  meta TEXT DEFAULT '{}',
  retry_count INTEGER DEFAULT 0,
  retry_attempts INTEGER DEFAULT 0,
  backoff_ms INTEGER,
  last_retry_at TEXT,
  next_retry_at TEXT,
  claimed_until TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  completed_at TEXT,
  sort_order INTEGER DEFAULT 0,
  PRIMARY KEY (task_id, id),
  FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'general',
  speaker TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  type TEXT DEFAULT 'message',
  source TEXT DEFAULT 'websocket',
  reply_to TEXT,
  thread_id TEXT,
  meta TEXT DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS steering_directives (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'campaign', 'task')),
  target_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('soft', 'interrupt')),
  text TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  pinned INTEGER NOT NULL DEFAULT 0,
  author TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  acknowledged_by TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_campaigns_project ON campaigns(project_id);
CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns(project_id, status);
CREATE INDEX IF NOT EXISTS idx_milestones_project ON milestones(project_id);
CREATE INDEX IF NOT EXISTS idx_milestones_campaign ON milestones(campaign_id);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_campaign ON tasks(campaign_id);
CREATE INDEX IF NOT EXISTS idx_tasks_milestone ON tasks(milestone_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(project_id, status);
CREATE INDEX IF NOT EXISTS idx_subtasks_task ON subtasks(task_id);
CREATE INDEX IF NOT EXISTS idx_subtasks_project ON subtasks(project_id);
CREATE INDEX IF NOT EXISTS idx_subtasks_project_status ON subtasks(project_id, status);
CREATE INDEX IF NOT EXISTS idx_subtasks_assignee ON subtasks(assignee);
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(project_id, channel);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
CREATE INDEX IF NOT EXISTS idx_steering_project ON steering_directives(project_id, active);
CREATE INDEX IF NOT EXISTS idx_steering_scope ON steering_directives(project_id, scope, target_id);
`;

const KNOWN_CAMPAIGN_FIELDS = new Set([
  'id', 'title', 'description', 'status', 'type', 'doneCriteria', 'branch',
  'createdAt', 'updatedAt', 'completedAt', 'lastReviewAt', 'lastReviewSummary',
  'nextAction', 'contingency', 'milestones',
]);

const KNOWN_MILESTONE_FIELDS = new Set([
  'id', 'title', 'description', 'doneCriteria', 'status', 'blockedBy',
  'contingency', 'order', 'createdAt', 'updatedAt', 'completedAt', 'tasks',
]);

const KNOWN_TASK_FIELDS = new Set([
  'id', 'title', 'description', 'status', 'type', 'campaignId', 'milestoneId',
  'category', 'taskCategory', 'channel', 'threadId', 'doneCriteria', 'owner',
  'plan', 'context', 'delegationContext', 'gitBaseline', 'reviewCycle',
  'maxReviewCycles', 'reviewFindings', 'reviewFeedbackHistory', 'reviewIterations',
  'reworkInProgress', 'rollbackReason', 'sharedWith', 'touchedFiles', 'dependencies',
  'deliberation', 'traceContext', 'validationReport', 'trustScore',
  'createdAt', 'updatedAt', 'startedAt', 'completedAt', 'lastReviewerId',
  'subtasks', 'project',
]);

const KNOWN_SUBTASK_FIELDS = new Set([
  'id', 'text', 'status', 'assignee', 'complexity', 'role', 'suggestedRole',
  'result', 'error', 'meta', 'retryCount', 'retryAttempts', 'backoffMs',
  'lastRetryAt', 'nextRetryAt', 'claimedUntil', 'createdAt', 'updatedAt',
  'startedAt', 'completedAt',
]);

export const TERMINAL_SUBTASK_STATUSES = new Set(['done', 'cancelled', 'failed']);
export const FAILED_DISPATCH_PREVIEW_MAX_CHARS = 1000;

/**
 * Trim bloated promptPreview/responsePreview blobs from meta.lastDispatch on
 * terminal subtasks while preserving session resume metadata (sessionId, model,
 * at, agentId, error, etc.). Never mutates input.
 * - done / cancelled: strip promptPreview and responsePreview entirely.
 * - failed: cap string previews to FAILED_DISPATCH_PREVIEW_MAX_CHARS so the
 *   operator failure-detail UI keeps diagnostic context without ~8KB bloat.
 */
export function stripTerminalDispatchPreviews(lastDispatch, status) {
  if (!lastDispatch || typeof lastDispatch !== 'object') return lastDispatch;
  if (!TERMINAL_SUBTASK_STATUSES.has(status)) return lastDispatch;
  if (status === 'failed') {
    const capPrompt = typeof lastDispatch.promptPreview === 'string'
      && lastDispatch.promptPreview.length > FAILED_DISPATCH_PREVIEW_MAX_CHARS;
    const capResponse = typeof lastDispatch.responsePreview === 'string'
      && lastDispatch.responsePreview.length > FAILED_DISPATCH_PREVIEW_MAX_CHARS;
    if (!capPrompt && !capResponse) return lastDispatch;
    const cleaned = { ...lastDispatch };
    if (capPrompt) cleaned.promptPreview = cleaned.promptPreview.slice(0, FAILED_DISPATCH_PREVIEW_MAX_CHARS);
    if (capResponse) cleaned.responsePreview = cleaned.responsePreview.slice(0, FAILED_DISPATCH_PREVIEW_MAX_CHARS);
    return cleaned;
  }
  if (!('promptPreview' in lastDispatch) && !('responsePreview' in lastDispatch)) {
    return lastDispatch;
  }
  const cleaned = { ...lastDispatch };
  delete cleaned.promptPreview;
  delete cleaned.responsePreview;
  return cleaned;
}

const taskStmtsCache = new WeakMap();
const campaignStmtsCache = new WeakMap();

function getTaskStatements(db) {
  let stmts = taskStmtsCache.get(db);
  if (stmts) return stmts;
  stmts = {
    getTaskVersion: db.prepare(
      'SELECT version FROM task_state_versions WHERE project_id = ?'
    ),
    initTaskVersion: db.prepare(`
      INSERT INTO task_state_versions (project_id, version)
      VALUES (?, 0)
      ON CONFLICT(project_id) DO NOTHING
    `),
    advanceTaskVersionExpected: db.prepare(`
      UPDATE task_state_versions
      SET version = version + 1
      WHERE project_id = ? AND version = ?
    `),
    advanceTaskVersion: db.prepare(`
      UPDATE task_state_versions SET version = version + 1 WHERE project_id = ?
    `),
    selectTaskIds: db.prepare('SELECT id FROM tasks WHERE project_id = ?'),
    selectSubtaskKeys: db.prepare('SELECT task_id, id FROM subtasks WHERE project_id = ?'),
    selectActiveTasks: db.prepare(
      "SELECT * FROM tasks WHERE project_id = ? AND status NOT IN ('done', 'cancelled', 'failed')"
    ),
    selectActiveTaskSubtasks: db.prepare(`
      SELECT * FROM subtasks
      WHERE project_id = ?
        AND task_id IN (
          SELECT id FROM tasks WHERE project_id = ? AND status NOT IN ('done', 'cancelled', 'failed')
        )
      ORDER BY sort_order ASC, rowid ASC
    `),
    deleteSubtaskByKey: db.prepare(
      'DELETE FROM subtasks WHERE project_id = ? AND task_id = ? AND id = ?'
    ),
    deleteSubtasksByTask: db.prepare(
      'DELETE FROM subtasks WHERE project_id = ? AND task_id = ?'
    ),
    deleteTaskById: db.prepare('DELETE FROM tasks WHERE project_id = ? AND id = ?'),
    upsertTask: db.prepare(`
      INSERT INTO tasks (id, project_id, campaign_id, milestone_id, title, description, status, type,
        category, task_category, channel, thread_id, done_criteria, owner, plan, context,
        delegation_context, git_baseline, review_cycle, max_review_cycles, review_findings,
        review_feedback_history, review_iterations, rework_in_progress, rollback_reason,
        shared_with, touched_files, dependencies, deliberation, trace_context,
        validation_report, trust_score, created_at, updated_at, started_at, completed_at,
        last_reviewer_id, metadata)
      VALUES (@id, @project_id, @campaign_id, @milestone_id, @title, @description, @status, @type,
        @category, @task_category, @channel, @thread_id, @done_criteria, @owner, @plan, @context,
        @delegation_context, @git_baseline, @review_cycle, @max_review_cycles, @review_findings,
        @review_feedback_history, @review_iterations, @rework_in_progress, @rollback_reason,
        @shared_with, @touched_files, @dependencies, @deliberation, @trace_context,
        @validation_report, @trust_score, @created_at, @updated_at, @started_at, @completed_at,
        @last_reviewer_id, @metadata)
      ON CONFLICT(id, project_id) DO UPDATE SET
        campaign_id = excluded.campaign_id,
        milestone_id = excluded.milestone_id,
        title = excluded.title,
        description = excluded.description,
        status = excluded.status,
        type = excluded.type,
        category = excluded.category,
        task_category = excluded.task_category,
        channel = excluded.channel,
        thread_id = excluded.thread_id,
        done_criteria = excluded.done_criteria,
        owner = excluded.owner,
        plan = excluded.plan,
        context = excluded.context,
        delegation_context = excluded.delegation_context,
        git_baseline = excluded.git_baseline,
        review_cycle = excluded.review_cycle,
        max_review_cycles = excluded.max_review_cycles,
        review_findings = excluded.review_findings,
        review_feedback_history = excluded.review_feedback_history,
        review_iterations = excluded.review_iterations,
        rework_in_progress = excluded.rework_in_progress,
        rollback_reason = excluded.rollback_reason,
        shared_with = excluded.shared_with,
        touched_files = excluded.touched_files,
        dependencies = excluded.dependencies,
        deliberation = excluded.deliberation,
        trace_context = excluded.trace_context,
        validation_report = excluded.validation_report,
        trust_score = excluded.trust_score,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        started_at = excluded.started_at,
        completed_at = excluded.completed_at,
        last_reviewer_id = excluded.last_reviewer_id,
        metadata = excluded.metadata
    `),
    upsertSubtask: db.prepare(`
      INSERT INTO subtasks (id, task_id, project_id, text, status, assignee, complexity, role,
        suggested_role, result, error, meta, retry_count, retry_attempts, backoff_ms,
        last_retry_at, next_retry_at, claimed_until, created_at, updated_at, started_at, completed_at, sort_order)
      VALUES (@id, @task_id, @project_id, @text, @status, @assignee, @complexity, @role,
        @suggested_role, @result, @error, @meta, @retry_count, @retry_attempts, @backoff_ms,
        @last_retry_at, @next_retry_at, @claimed_until, @created_at, @updated_at, @started_at, @completed_at, @sort_order)
      ON CONFLICT(task_id, id) DO UPDATE SET
        project_id = excluded.project_id,
        text = excluded.text,
        status = excluded.status,
        assignee = excluded.assignee,
        complexity = excluded.complexity,
        role = excluded.role,
        suggested_role = excluded.suggested_role,
        result = excluded.result,
        error = excluded.error,
        meta = excluded.meta,
        retry_count = excluded.retry_count,
        retry_attempts = excluded.retry_attempts,
        backoff_ms = excluded.backoff_ms,
        last_retry_at = excluded.last_retry_at,
        next_retry_at = excluded.next_retry_at,
        claimed_until = excluded.claimed_until,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        started_at = excluded.started_at,
        completed_at = excluded.completed_at,
        sort_order = excluded.sort_order
    `),
  };
  taskStmtsCache.set(db, stmts);
  return stmts;
}

function getCampaignStatements(db) {
  let stmts = campaignStmtsCache.get(db);
  if (stmts) return stmts;
  stmts = {
    getCampaignVersion: db.prepare(
      'SELECT version FROM campaign_state_versions WHERE project_id = ?'
    ),
    initCampaignVersion: db.prepare(`
      INSERT INTO campaign_state_versions (project_id, version)
      VALUES (?, 0)
      ON CONFLICT(project_id) DO NOTHING
    `),
    advanceCampaignVersionExpected: db.prepare(`
      UPDATE campaign_state_versions
      SET version = version + 1
      WHERE project_id = ? AND version = ?
    `),
    advanceCampaignVersion: db.prepare(`
      UPDATE campaign_state_versions SET version = version + 1 WHERE project_id = ?
    `),
    selectCampaigns: db.prepare('SELECT * FROM campaigns WHERE project_id = ?'),
    selectMilestones: db.prepare('SELECT * FROM milestones WHERE project_id = ?'),
    deleteMilestoneByKey: db.prepare(
      'DELETE FROM milestones WHERE project_id = ? AND campaign_id = ? AND id = ?'
    ),
    deleteMilestonesByCampaign: db.prepare(
      'DELETE FROM milestones WHERE project_id = ? AND campaign_id = ?'
    ),
    deleteCampaignById: db.prepare(
      'DELETE FROM campaigns WHERE project_id = ? AND id = ?'
    ),
    upsertCampaign: db.prepare(`
      INSERT INTO campaigns (id, project_id, title, description, status, type, done_criteria, branch,
        created_at, updated_at, completed_at, last_review_at, last_review_summary, next_action, contingency, metadata)
      VALUES (@id, @project_id, @title, @description, @status, @type, @done_criteria, @branch,
        @created_at, @updated_at, @completed_at, @last_review_at, @last_review_summary, @next_action, @contingency, @metadata)
      ON CONFLICT(id, project_id) DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        status = excluded.status,
        type = excluded.type,
        done_criteria = excluded.done_criteria,
        branch = excluded.branch,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        completed_at = excluded.completed_at,
        last_review_at = excluded.last_review_at,
        last_review_summary = excluded.last_review_summary,
        next_action = excluded.next_action,
        contingency = excluded.contingency,
        metadata = excluded.metadata
    `),
    upsertMilestone: db.prepare(`
      INSERT INTO milestones (id, campaign_id, project_id, title, description, status, done_criteria,
        blocked_by, contingency, sort_order, created_at, updated_at, completed_at, task_ids, metadata)
      VALUES (@id, @campaign_id, @project_id, @title, @description, @status, @done_criteria,
        @blocked_by, @contingency, @sort_order, @created_at, @updated_at, @completed_at, @task_ids, @metadata)
      ON CONFLICT(id, campaign_id) DO UPDATE SET
        project_id = excluded.project_id,
        title = excluded.title,
        description = excluded.description,
        status = excluded.status,
        done_criteria = excluded.done_criteria,
        blocked_by = excluded.blocked_by,
        contingency = excluded.contingency,
        sort_order = excluded.sort_order,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        completed_at = excluded.completed_at,
        task_ids = excluded.task_ids,
        metadata = excluded.metadata
    `),
  };
  campaignStmtsCache.set(db, stmts);
  return stmts;
}

function valuesEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return a !== a && b !== b;
  }
  const aIsArr = Array.isArray(a);
  if (aIsArr !== Array.isArray(b)) return false;
  if (aIsArr) {
    const len = a.length;
    if (len !== b.length) return false;
    for (let i = 0; i < len; i++) {
      if (!valuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const ctorA = a.constructor;
  if (ctorA !== b.constructor) return false;
  if (ctorA !== Object && ctorA !== undefined) {
    if (a instanceof Date) return a.getTime() === b.getTime();
    return false;
  }
  let definedA = 0;
  for (const k in a) {
    const va = a[k];
    if (va === undefined) continue;
    definedA++;
    if (!valuesEqual(va, b[k])) return false;
  }
  let definedB = 0;
  for (const k in b) {
    if (b[k] !== undefined) definedB++;
  }
  return definedA === definedB;
}

function objectsEqualIgnoring(a, b, ignoreKey) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  let definedA = 0;
  for (const k in a) {
    if (k === ignoreKey) continue;
    const va = a[k];
    if (va === undefined) continue;
    definedA++;
    if (!valuesEqual(va, b[k])) return false;
  }
  let definedB = 0;
  for (const k in b) {
    if (k === ignoreKey) continue;
    if (b[k] !== undefined) definedB++;
  }
  return definedA === definedB;
}

const CAMPAIGN_ROW_COLUMNS = [
  'id', 'project_id', 'title', 'description', 'status', 'type', 'done_criteria',
  'branch', 'created_at', 'updated_at', 'completed_at', 'last_review_at',
  'last_review_summary', 'next_action', 'contingency', 'metadata',
];

const MILESTONE_ROW_COLUMNS = [
  'id', 'campaign_id', 'project_id', 'title', 'description', 'status',
  'done_criteria', 'blocked_by', 'contingency', 'sort_order', 'created_at',
  'updated_at', 'completed_at', 'task_ids', 'metadata',
];

function rowColumnsEqual(existing, candidate, columns) {
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    if (existing[col] !== candidate[col]) return false;
  }
  return true;
}

/**
 * Compute row-level diffs between an unmutated previous campaign snapshot and a
 * candidate next campaign list. Campaigns are compared without their milestones
 * array so a single milestone update only marks that milestone (and its parent
 * if a campaign-level field like updatedAt changed).
 */
export function diffCampaignState(previousCampaigns, nextCampaigns) {
  const campaignsToUpsert = [];
  const milestonesToUpsert = [];
  const milestoneKeysToDelete = [];
  const campaignIdsToDelete = [];

  const diffCampaignMilestones = (campaignId, prevMilestones, curMilestones) => {
    if (prevMilestones.length === 0 && curMilestones.length === 0) return;

    const beforeMilestoneCount = milestonesToUpsert.length;
    let matchedFast = prevMilestones.length === curMilestones.length;
    if (matchedFast) {
      for (let j = 0; j < curMilestones.length; j++) {
        const pm = prevMilestones[j];
        const cm = curMilestones[j];
        if (pm.id !== cm.id) {
          matchedFast = false;
          break;
        }
        if (!valuesEqual(pm, cm)) {
          milestonesToUpsert.push({ campaignId, milestone: cm });
        }
      }
    }
    if (!matchedFast) {
      milestonesToUpsert.length = beforeMilestoneCount;
      const prevById = new Map();
      for (let j = 0; j < prevMilestones.length; j++) {
        prevById.set(prevMilestones[j].id, prevMilestones[j]);
      }
      const seenIds = new Set();
      for (let j = 0; j < curMilestones.length; j++) {
        const cm = curMilestones[j];
        seenIds.add(cm.id);
        const pm = prevById.get(cm.id);
        if (!pm || !valuesEqual(pm, cm)) {
          milestonesToUpsert.push({ campaignId, milestone: cm });
        }
      }
      for (let j = 0; j < prevMilestones.length; j++) {
        const pmId = prevMilestones[j].id;
        if (!seenIds.has(pmId)) {
          milestoneKeysToDelete.push([campaignId, pmId]);
        }
      }
    }
  };

  let campaignsMatchedFast = previousCampaigns.length === nextCampaigns.length;
  if (campaignsMatchedFast) {
    for (let i = 0; i < nextCampaigns.length; i++) {
      const prevCampaign = previousCampaigns[i];
      const campaign = nextCampaigns[i];
      if (prevCampaign.id !== campaign.id) {
        campaignsMatchedFast = false;
        break;
      }
      if (!objectsEqualIgnoring(prevCampaign, campaign, 'milestones')) {
        campaignsToUpsert.push(campaign);
      }
      diffCampaignMilestones(campaign.id, prevCampaign.milestones || [], campaign.milestones || []);
    }
  }

  if (!campaignsMatchedFast) {
    campaignsToUpsert.length = 0;
    milestonesToUpsert.length = 0;
    milestoneKeysToDelete.length = 0;
    const prevById = new Map();
    for (let i = 0; i < previousCampaigns.length; i++) {
      prevById.set(previousCampaigns[i].id, previousCampaigns[i]);
    }
    const seenCampaignIds = new Set();
    for (let i = 0; i < nextCampaigns.length; i++) {
      const campaign = nextCampaigns[i];
      const campaignId = campaign.id;
      seenCampaignIds.add(campaignId);
      const prevCampaign = prevById.get(campaignId);
      const curMilestones = campaign.milestones || [];
      if (!prevCampaign) {
        campaignsToUpsert.push(campaign);
        for (let j = 0; j < curMilestones.length; j++) {
          milestonesToUpsert.push({ campaignId, milestone: curMilestones[j] });
        }
        continue;
      }
      if (!objectsEqualIgnoring(prevCampaign, campaign, 'milestones')) {
        campaignsToUpsert.push(campaign);
      }
      diffCampaignMilestones(campaignId, prevCampaign.milestones || [], curMilestones);
    }
    for (let i = 0; i < previousCampaigns.length; i++) {
      const prevCampaignId = previousCampaigns[i].id;
      if (!seenCampaignIds.has(prevCampaignId)) {
        campaignIdsToDelete.push(prevCampaignId);
      }
    }
  }

  const hasChanges =
    campaignsToUpsert.length > 0 ||
    milestonesToUpsert.length > 0 ||
    campaignIdsToDelete.length > 0 ||
    milestoneKeysToDelete.length > 0;

  return {
    campaignsToUpsert,
    milestonesToUpsert,
    campaignIdsToDelete,
    milestoneKeysToDelete,
    hasChanges,
  };
}

/**
 * Compute row-level diffs between an unmutated previous task snapshot and a
 * candidate next task list. Tasks are compared without their subtasks array
 * so a single subtask update only marks that subtask (and its parent if a
 * task-level field like updatedAt changed).
 */
export function diffTaskState(previousTasks, nextTasks) {
  const tasksToUpsert = [];
  const subtasksToUpsert = [];
  const subtaskKeysToDelete = [];
  const taskIdsToDelete = [];

  const diffTaskSubtasks = (taskId, prevSubs, curSubs) => {
    if (prevSubs.length === 0 && curSubs.length === 0) return;

    // Fast path: identical length & ordering avoids Map allocation per task.
    const beforeSubCount = subtasksToUpsert.length;
    let matchedFast = prevSubs.length === curSubs.length;
    if (matchedFast) {
      for (let j = 0; j < curSubs.length; j++) {
        const ps = prevSubs[j];
        const cs = curSubs[j];
        if (ps.id !== cs.id) {
          matchedFast = false;
          break;
        }
        if (!valuesEqual(ps, cs)) {
          subtasksToUpsert.push({ taskId, subtask: cs, sortOrder: j });
        }
      }
    }
    if (!matchedFast) {
      subtasksToUpsert.length = beforeSubCount;
      const prevSubById = new Map();
      const prevIndexById = new Map();
      for (let j = 0; j < prevSubs.length; j++) {
        prevSubById.set(prevSubs[j].id, prevSubs[j]);
        prevIndexById.set(prevSubs[j].id, j);
      }
      const seenSubIds = new Set();
      for (let j = 0; j < curSubs.length; j++) {
        const cs = curSubs[j];
        seenSubIds.add(cs.id);
        const ps = prevSubById.get(cs.id);
        if (!ps || prevIndexById.get(cs.id) !== j || !valuesEqual(ps, cs)) {
          subtasksToUpsert.push({ taskId, subtask: cs, sortOrder: j });
        }
      }
      for (let j = 0; j < prevSubs.length; j++) {
        const psId = prevSubs[j].id;
        if (!seenSubIds.has(psId)) {
          subtaskKeysToDelete.push([taskId, psId]);
        }
      }
    }
  };

  // Fast path: identical task count & ordering avoids allocating prevById Map
  // and seenTaskIds Set on every single subtask update.
  let tasksMatchedFast = previousTasks.length === nextTasks.length;
  if (tasksMatchedFast) {
    for (let i = 0; i < nextTasks.length; i++) {
      const prevTask = previousTasks[i];
      const task = nextTasks[i];
      if (prevTask.id !== task.id) {
        tasksMatchedFast = false;
        break;
      }
      if (!objectsEqualIgnoring(prevTask, task, 'subtasks')) {
        tasksToUpsert.push(task);
      }
      diffTaskSubtasks(task.id, prevTask.subtasks || [], task.subtasks || []);
    }
  }

  if (!tasksMatchedFast) {
    tasksToUpsert.length = 0;
    subtasksToUpsert.length = 0;
    subtaskKeysToDelete.length = 0;
    const prevById = new Map();
    for (let i = 0; i < previousTasks.length; i++) {
      prevById.set(previousTasks[i].id, previousTasks[i]);
    }
    const seenTaskIds = new Set();
    for (let i = 0; i < nextTasks.length; i++) {
      const task = nextTasks[i];
      const taskId = task.id;
      seenTaskIds.add(taskId);
      const prevTask = prevById.get(taskId);
      const curSubs = task.subtasks || [];
      if (!prevTask) {
        tasksToUpsert.push(task);
        for (let j = 0; j < curSubs.length; j++) {
          subtasksToUpsert.push({ taskId, subtask: curSubs[j], sortOrder: j });
        }
        continue;
      }
      if (!objectsEqualIgnoring(prevTask, task, 'subtasks')) {
        tasksToUpsert.push(task);
      }
      diffTaskSubtasks(taskId, prevTask.subtasks || [], curSubs);
    }
    for (let i = 0; i < previousTasks.length; i++) {
      const prevTaskId = previousTasks[i].id;
      if (!seenTaskIds.has(prevTaskId)) {
        taskIdsToDelete.push(prevTaskId);
      }
    }
  }

  const hasChanges =
    tasksToUpsert.length > 0 ||
    subtasksToUpsert.length > 0 ||
    taskIdsToDelete.length > 0 ||
    subtaskKeysToDelete.length > 0;

  return {
    tasksToUpsert,
    subtasksToUpsert,
    taskIdsToDelete,
    subtaskKeysToDelete,
    hasChanges,
  };
}

export const DEFAULT_STATE_DB_MAX_IDLE_MS = 30 * 60 * 1000;
const STATE_DB_EVICT_INTERVAL_MS = 5 * 60 * 1000;

const dbs = new Map();
const dbLastAccessAt = new Map();
let idleEvictionTimer = null;

function touchDbAccess(projectDir, now = Date.now()) {
  dbLastAccessAt.set(projectDir, now);
}

function ensureIdleEvictionTimer() {
  if (idleEvictionTimer) return;
  idleEvictionTimer = setInterval(() => {
    try {
      evictIdleStateDbs();
    } catch (err) {
      log.warn('Periodic state DB idle eviction failed', { error: err.message });
    }
  }, STATE_DB_EVICT_INTERVAL_MS);
  if (typeof idleEvictionTimer.unref === 'function') {
    idleEvictionTimer.unref();
  }
}

function stopIdleEvictionTimer() {
  if (idleEvictionTimer) {
    clearInterval(idleEvictionTimer);
    idleEvictionTimer = null;
  }
}

export function withProjectStateReader(projectDir, read, { touch = true } = {}) {
  const current = dbs.get(projectDir);
  if (current) {
    if (touch) {
      touchDbAccess(projectDir);
    }
    return read(current);
  }
  const path = join(projectDir, 'state.sqlite');
  if (!existsSync(path)) return read(null);
  const wal = path + '-wal';
  let db;
  if (existsSync(wal) && existsSync(path + '-shm')) {
    db = openDatabase(path, { readonly: true });
  } else {
    // Opening a checkpointed WAL database read-only can create sidecars. Read
    // that checkpoint in memory when SQLite has no shared WAL index to join.
    const before = statSync(path);
    const bytes = readFileSync(path);
    const after = statSync(path);
    if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        (existsSync(wal) && statSync(wal).size > 0)) {
      throw new Error('Project database changed or requires WAL recovery');
    }
    if (bytes.subarray(0, 16).toString() === 'SQLite format 3\0' && bytes[18] === 2 && bytes[19] === 2) {
      // SQLite's header read/write versions must use rollback mode when
      // deserializing a checkpoint without its WAL. Only the copy changes.
      bytes[18] = bytes[19] = 1;
    }
    db = openDatabase(bytes, { readonly: true });
  }
  try { return read(db); }
  finally { db.close(); }
}

export function ensureColumn(db, tableName, columnName, definition) {
  const columns = db.pragma(`table_info(${tableName})`);
  if (columns.some(column => column.name === columnName)) return false;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  return true;
}

function getDb(projectDir) {
  if (dbs.has(projectDir)) {
    touchDbAccess(projectDir);
    return dbs.get(projectDir);
  }
  const dbPath = join(projectDir, 'state.sqlite');
  if (!existsSync(dirname(dbPath))) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  // Corrupt-DB fail-loud guard. A healthy persisted state.sqlite is NEVER
  // 0 bytes once opened (SQLite writes its header immediately), so an
  // existing 0-byte file is unambiguously corruption — exactly the Iter4
  // self-destruct, where the zeroed DB silently became a valid EMPTY db via
  // CREATE TABLE IF NOT EXISTS and the orchestrator thrashed for 7 hours on
  // lost state. Refuse to start instead of silently reinitializing.
  if (existsSync(dbPath)) {
    let sizeBytes = -1;
    try { sizeBytes = statSync(dbPath).size; } catch { /* fall through */ }
    if (sizeBytes === 0) {
      log.error(
        'FATAL: state.sqlite exists but is 0 bytes — database was truncated/corrupted. ' +
        'Refusing to start to avoid silently discarding campaign/task state.',
        { path: dbPath },
      );
      process.exit(1);
    }
  }

  // Open + integrity-check together. A non-zero garbage / partially
  // truncated file makes better-sqlite3 throw "file is not a database" at
  // construction time, so the constructor must be inside the same guard.
  // integrity_check returns a single "ok" row on a healthy database.
  let db;
  try {
    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    applyStandardPragmas(db);
    db.pragma('foreign_keys = ON');
    const rows = db.pragma('integrity_check');
    const ok = Array.isArray(rows) && rows.length === 1 && rows[0]?.integrity_check === 'ok';
    if (!ok) {
      try { db.close(); } catch { /* ignore secondary close error */ }
      log.error(
        'FATAL: state.sqlite failed integrity_check — database is corrupt. ' +
        'Refusing to start. Restore .synapse/ from a backup or postmortem.',
        { path: dbPath, result: JSON.stringify(rows).slice(0, 300) },
      );
      process.exit(1);
    }
  } catch (err) {
    try { db?.close(); } catch { /* ignore secondary close error */ }
    log.error(
      'FATAL: state.sqlite is unreadable as a SQLite database — refusing to start ' +
      'rather than silently discarding state. Restore .synapse/ from a backup or postmortem.',
      { path: dbPath, error: err.message },
    );
    process.exit(1);
  }

  try {
    db.exec(SCHEMA);
    ensureColumn(db, 'milestones', 'metadata', "TEXT DEFAULT '{}'");
    ensureColumn(db, 'tasks', 'metadata', "TEXT DEFAULT '{}'");
    // CREATE TABLE IF NOT EXISTS does not add columns to an older tasks table.
    // Reviewer accuracy reads these; a legacy file must not fail with "no such column".
    ensureColumn(db, 'tasks', 'last_reviewer_id', 'TEXT');
    ensureColumn(db, 'tasks', 'completed_at', 'TEXT');
    const addedSubtaskSortOrder = ensureColumn(db, 'subtasks', 'sort_order', 'INTEGER DEFAULT 0');
    // Backfill rowid order once when adding sort_order — and also repair DBs
    // previously opened by the build that added DEFAULT 0 without backfilling,
    // where multi-subtask tasks still have every row stuck at 0.
    const sortOrderBackfillWhere = addedSubtaskSortOrder
      ? ''
      : `WHERE (project_id, task_id) IN (
          SELECT project_id, task_id FROM subtasks
          GROUP BY project_id, task_id
          HAVING COUNT(*) > 1 AND COALESCE(MIN(sort_order), 0) = 0 AND COALESCE(MAX(sort_order), 0) = 0
        )`;
    db.exec(`
      UPDATE subtasks
      SET sort_order = (
        SELECT COUNT(*) FROM subtasks s2
        WHERE s2.project_id = subtasks.project_id
          AND s2.task_id = subtasks.task_id
          AND s2.rowid < subtasks.rowid
      )
      ${sortOrderBackfillWhere}
    `);
  } catch (err) {
    try { db.close(); } catch { /* ignore secondary close error */ }
    throw err;
  }
  dbs.set(projectDir, db);
  touchDbAccess(projectDir);
  ensureIdleEvictionTimer();
  log.info('State database opened', { path: dbPath });
  return db;
}

export function campaignToRow(c, projectId) {
  const metadata = {};
  for (const [key, value] of Object.entries(c)) {
    if (!KNOWN_CAMPAIGN_FIELDS.has(key) && value !== undefined && value !== null && value !== '' &&
        !(Array.isArray(value) && value.length === 0) &&
        !(typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0)) {
      metadata[key] = value;
    }
  }
  return {
    id: c.id,
    project_id: projectId,
    title: c.title || '',
    description: c.description || '',
    status: c.status || 'queued',
    type: c.type || 'standard',
    done_criteria: typeof c.doneCriteria === 'string' ? c.doneCriteria : JSON.stringify(c.doneCriteria || ''),
    branch: c.branch || null,
    created_at: c.createdAt || new Date().toISOString(),
    updated_at: c.updatedAt || new Date().toISOString(),
    completed_at: c.completedAt || null,
    last_review_at: c.lastReviewAt || null,
    last_review_summary: c.lastReviewSummary || null,
    next_action: c.nextAction || null,
    contingency: typeof c.contingency === 'string' ? c.contingency : (c.contingency ? JSON.stringify(c.contingency) : null),
    metadata: JSON.stringify(metadata),
  };
}

export function rowToCampaign(row) {
  const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
  const parseFlexible = (v) => {
    if (typeof v !== 'string') return v;
    try { const p = JSON.parse(v); return (typeof p === 'object' && p !== null) ? p : v; }
    catch { return v; }
  };
  if (!meta.projectIds) meta.projectIds = [row.project_id];
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status,
    type: row.type,
    doneCriteria: parseFlexible(row.done_criteria),
    branch: row.branch,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    lastReviewAt: row.last_review_at,
    lastReviewSummary: row.last_review_summary,
    nextAction: row.next_action,
    contingency: parseFlexible(row.contingency),
    milestones: [],
    ...meta,
  };
}

export function milestoneToRow(m, campaignId, projectId) {
  const metadata = {};
  for (const [key, value] of Object.entries(m)) {
    if (!KNOWN_MILESTONE_FIELDS.has(key) && value !== undefined && value !== null) {
      metadata[key] = value;
    }
  }
  return {
    id: m.id,
    campaign_id: campaignId,
    project_id: projectId,
    title: m.title || '',
    description: m.description || '',
    status: m.status || 'pending',
    done_criteria: m.doneCriteria || '',
    blocked_by: typeof m.blockedBy === 'string' ? m.blockedBy : JSON.stringify(m.blockedBy || []),
    contingency: m.contingency || null,
    sort_order: m.order ?? 0,
    created_at: m.createdAt || new Date().toISOString(),
    updated_at: m.updatedAt || new Date().toISOString(),
    completed_at: m.completedAt || null,
    task_ids: JSON.stringify(m.tasks || []),
    metadata: JSON.stringify(metadata),
  };
}

export function rowToMilestone(row) {
  const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
  let blockedBy = [];
  if (row.blocked_by) {
    try { const p = JSON.parse(row.blocked_by); blockedBy = Array.isArray(p) ? p : [row.blocked_by]; }
    catch { blockedBy = [row.blocked_by]; }
  }
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status,
    doneCriteria: row.done_criteria,
    blockedBy,
    contingency: row.contingency,
    order: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    tasks: typeof row.task_ids === 'string' ? JSON.parse(row.task_ids) : (row.task_ids || []),
    ...meta,
  };
}

export function taskToRow(t, projectId) {
  const metadata = {};
  for (const [key, value] of Object.entries(t)) {
    if (!KNOWN_TASK_FIELDS.has(key) && value !== undefined && value !== null && value !== '' &&
        !(Array.isArray(value) && value.length === 0) &&
        !(typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0)) {
      metadata[key] = value;
    }
  }
  return {
    id: t.id,
    project_id: projectId,
    campaign_id: t.campaignId || null,
    milestone_id: t.milestoneId || null,
    title: t.title || '',
    description: t.description || '',
    status: t.status || 'queued',
    type: t.type || 'task',
    category: t.category || null,
    task_category: t.taskCategory || null,
    channel: t.channel || 'general',
    thread_id: t.threadId || null,
    done_criteria: t.doneCriteria || '',
    owner: t.owner || null,
    plan: typeof t.plan === 'string' ? t.plan : JSON.stringify(t.plan || null),
    context: typeof t.context === 'string' ? t.context : JSON.stringify(t.context || null),
    delegation_context: typeof t.delegationContext === 'string' ? t.delegationContext : JSON.stringify(t.delegationContext || null),
    git_baseline: typeof t.gitBaseline === 'string' ? t.gitBaseline : JSON.stringify(t.gitBaseline || null),
    review_cycle: t.reviewCycle || 0,
    max_review_cycles: t.maxReviewCycles || 3,
    review_findings: typeof t.reviewFindings === 'string' ? t.reviewFindings : JSON.stringify(t.reviewFindings || null),
    review_feedback_history: JSON.stringify(t.reviewFeedbackHistory || []),
    review_iterations: JSON.stringify(t.reviewIterations || []),
    rework_in_progress: t.reworkInProgress ? 1 : 0,
    rollback_reason: t.rollbackReason || null,
    shared_with: JSON.stringify(t.sharedWith || []),
    touched_files: JSON.stringify(t.touchedFiles || []),
    dependencies: JSON.stringify(t.dependencies || []),
    deliberation: typeof t.deliberation === 'string' ? t.deliberation : JSON.stringify(t.deliberation || null),
    trace_context: JSON.stringify(t.traceContext || null),
    validation_report: JSON.stringify(t.validationReport || null),
    trust_score: JSON.stringify(t.trustScore || null),
    created_at: t.createdAt || new Date().toISOString(),
    updated_at: t.updatedAt || new Date().toISOString(),
    started_at: t.startedAt || null,
    completed_at: t.completedAt || null,
    last_reviewer_id: t.lastReviewerId || null,
    metadata: JSON.stringify(metadata),
  };
}

export function rowToTask(row) {
  const parse = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return v; } };
  // Guarded parse: one corrupt metadata row must not throw — an exception here
  // makes load() fail for the whole project, and a subsequent save would wipe it.
  let meta;
  try { meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {}); }
  catch { meta = {}; }
  return {
    id: row.id,
    project: row.project_id,
    campaignId: row.campaign_id,
    milestoneId: row.milestone_id,
    title: row.title,
    description: row.description,
    status: row.status,
    type: row.type,
    category: row.category,
    taskCategory: row.task_category,
    channel: row.channel,
    threadId: row.thread_id,
    doneCriteria: row.done_criteria,
    owner: row.owner,
    plan: parse(row.plan),
    context: parse(row.context),
    delegationContext: parse(row.delegation_context),
    gitBaseline: parse(row.git_baseline),
    reviewCycle: row.review_cycle,
    maxReviewCycles: row.max_review_cycles,
    reviewFindings: parse(row.review_findings),
    reviewFeedbackHistory: parse(row.review_feedback_history) || [],
    reviewIterations: parse(row.review_iterations) || [],
    reworkInProgress: !!row.rework_in_progress,
    rollbackReason: row.rollback_reason,
    sharedWith: parse(row.shared_with) || [],
    touchedFiles: parse(row.touched_files) || [],
    dependencies: parse(row.dependencies) || [],
    deliberation: parse(row.deliberation),
    traceContext: parse(row.trace_context),
    validationReport: parse(row.validation_report),
    trustScore: parse(row.trust_score),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    lastReviewerId: row.last_reviewer_id,
    subtasks: [],
    ...meta,
  };
}

export function subtaskToRow(s, taskId, projectId, sortOrder = 0) {
  // Spilled top-level fields (claimedAt, verdict, failedProviders, …) share
  // the meta column with genuine meta content (reviewFinding, lastDispatch).
  // They are namespaced under _spill so the read side can tell them apart —
  // the previous flat merge made rowToSubtask strip every non-column key out
  // of meta on read, silently destroying meta.reviewFinding on round-trip.
  const extra = {};
  for (const [key, value] of Object.entries(s)) {
    if (!KNOWN_SUBTASK_FIELDS.has(key) && value !== undefined && value !== null && value !== '' &&
        !(Array.isArray(value) && value.length === 0)) {
      extra[key] = value;
    }
  }
  const metaObj = { ...(s.meta || {}) };
  delete metaObj._spill;
  // Trim terminal lastDispatch preview blobs (strip done/cancelled, cap failed)
  // before legacy-read dedup so a stale top-level duplicate from an older row
  // cannot resurrect full previews or clobber the cleaned meta.lastDispatch copy.
  if (metaObj.lastDispatch) {
    metaObj.lastDispatch = stripTerminalDispatchPreviews(metaObj.lastDispatch, s.status);
  }
  if (extra.lastDispatch) {
    extra.lastDispatch = stripTerminalDispatchPreviews(extra.lastDispatch, s.status);
  }
  // A key present in both places is a legacy-read duplicate (the old flat
  // merge restored meta content to the top level). Identical values → it is
  // genuine meta content, keep it there and drop the spill copy; divergent
  // values → the top-level one was mutated in place (claimedAt etc.), it wins.
  for (const k of Object.keys(extra)) {
    if (k in metaObj && JSON.stringify(metaObj[k]) === JSON.stringify(extra[k])) {
      delete extra[k];
    } else {
      delete metaObj[k];
    }
  }
  // Always emit _spill when meta is non-empty so rowToSubtask recognizes
  // this as a new-format row and does not duplicate meta keys to top level.
  if (Object.keys(extra).length || Object.keys(metaObj).length) {
    metaObj._spill = extra;
  }
  return {
    id: s.id,
    task_id: taskId,
    project_id: projectId,
    text: s.text || '',
    status: s.status || 'queued',
    assignee: s.assignee || null,
    complexity: s.complexity || 'medium',
    role: s.role || null,
    suggested_role: s.suggestedRole || null,
    result: typeof s.result === 'string' ? s.result : (s.result ? JSON.stringify(s.result) : null),
    error: typeof s.error === 'string' ? s.error : (s.error ? JSON.stringify(s.error) : null),
    meta: JSON.stringify(metaObj),
    retry_count: s.retryCount || 0,
    retry_attempts: s.retryAttempts || 0,
    backoff_ms: s.backoffMs || null,
    last_retry_at: s.lastRetryAt || null,
    next_retry_at: s.nextRetryAt || null,
    claimed_until: s.claimedUntil || null,
    created_at: s.createdAt || new Date().toISOString(),
    updated_at: s.updatedAt || new Date().toISOString(),
    started_at: s.startedAt || null,
    completed_at: s.completedAt || null,
    sort_order: sortOrder ?? 0,
  };
}

export function rowToSubtask(row) {
  let meta;
  try { meta = typeof row.meta === 'string' ? JSON.parse(row.meta) : (row.meta || {}); }
  catch { meta = {}; }
  const parseFlexible = (v) => {
    if (typeof v !== 'string') return v;
    try { const p = JSON.parse(v); return typeof p === 'object' && p !== null ? p : v; }
    catch { return v; }
  };
  // New rows namespace spilled top-level fields under meta._spill, leaving
  // genuine meta content (reviewFinding, lastDispatch) intact. Legacy rows
  // merged both flat — for those, restore non-column keys to the top level
  // but ALSO leave them in meta, so neither access pattern loses data.
  let extra;
  if (meta._spill && typeof meta._spill === 'object' && !Array.isArray(meta._spill)) {
    extra = meta._spill;
    meta = { ...meta };
    delete meta._spill;
  } else {
    extra = {};
    for (const [k, v] of Object.entries(meta)) {
      if (!KNOWN_SUBTASK_FIELDS.has(k)) extra[k] = v;
    }
  }
  return {
    id: row.id,
    text: row.text,
    status: row.status,
    assignee: row.assignee,
    complexity: row.complexity,
    role: row.role,
    suggestedRole: row.suggested_role,
    result: parseFlexible(row.result),
    error: parseFlexible(row.error),
    meta,
    retryCount: row.retry_count,
    retryAttempts: row.retry_attempts,
    backoffMs: row.backoff_ms,
    lastRetryAt: row.last_retry_at,
    nextRetryAt: row.next_retry_at,
    claimedUntil: row.claimed_until,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    ...extra,
  };
}

export function getCampaignStateVersion(db, projectId) {
  return getCampaignStatements(db).getCampaignVersion.get(projectId)?.version ?? 0;
}

export function persistCampaigns(db, projectId, campaigns, { expectedVersion, previousCampaigns, diff } = {}) {
  const stmts = getCampaignStatements(db);
  const computedDiff = diff ?? (Array.isArray(previousCampaigns) ? diffCampaignState(previousCampaigns, campaigns) : null);

  // Same DB-backed CAS as persistTasks (adb5fb2e): the version bump is
  // conditional on expectedVersion and lives INSIDE the write transaction, so
  // a cross-process lost-update either wins the bump or throws
  // CAMPAIGN_VERSION_CONFLICT before touching rows. Callers without
  // expectedVersion (snapshot restore) bump unconditionally — a restore must
  // invalidate every in-flight CAS writer.
  db.transaction(() => {
    stmts.initCampaignVersion.run(projectId);
    if (expectedVersion !== undefined) {
      const result = stmts.advanceCampaignVersionExpected.run(projectId, expectedVersion);
      if (result.changes !== 1) {
        const currentVersion = stmts.getCampaignVersion.get(projectId)?.version;
        const err = new Error(
          `Campaign state version conflict for ${projectId}: expected ${expectedVersion}, current ${currentVersion}`
        );
        err.code = 'CAMPAIGN_VERSION_CONFLICT';
        err.expectedVersion = expectedVersion;
        err.currentVersion = currentVersion;
        throw err;
      }
    } else {
      stmts.advanceCampaignVersion.run(projectId);
    }

    if (computedDiff) {
      // Delete removed milestones before removed campaigns to preserve FK integrity.
      for (let i = 0; i < computedDiff.milestoneKeysToDelete.length; i++) {
        const [campaignId, milestoneId] = computedDiff.milestoneKeysToDelete[i];
        stmts.deleteMilestoneByKey.run(projectId, campaignId, milestoneId);
      }
      for (let i = 0; i < computedDiff.campaignIdsToDelete.length; i++) {
        const campaignId = computedDiff.campaignIdsToDelete[i];
        stmts.deleteMilestonesByCampaign.run(projectId, campaignId);
        stmts.deleteCampaignById.run(projectId, campaignId);
      }
      // Upsert campaigns before milestones to preserve FK integrity.
      for (let i = 0; i < computedDiff.campaignsToUpsert.length; i++) {
        stmts.upsertCampaign.run(campaignToRow(computedDiff.campaignsToUpsert[i], projectId));
      }
      for (let i = 0; i < computedDiff.milestonesToUpsert.length; i++) {
        const { campaignId, milestone } = computedDiff.milestonesToUpsert[i];
        stmts.upsertMilestone.run(milestoneToRow(milestone, campaignId, projectId));
      }
      return;
    }

    // Backwards-compatible path when previousCampaigns is omitted: diff
    // against existing DB rows so untouched campaigns/milestones are never
    // deleted or re-inserted, and only new or changed rows are upserted.
    const existingCampaignRows = stmts.selectCampaigns.all(projectId);
    const existingCampaignsById = new Map();
    for (let i = 0; i < existingCampaignRows.length; i++) {
      const row = existingCampaignRows[i];
      existingCampaignsById.set(row.id, row);
    }
    const existingMilestoneRows = stmts.selectMilestones.all(projectId);
    const existingMilestonesByKey = new Map();
    for (let i = 0; i < existingMilestoneRows.length; i++) {
      const row = existingMilestoneRows[i];
      existingMilestonesByKey.set(`${row.campaign_id}\0${row.id}`, row);
    }

    const nextCampaignIds = new Set();
    const nextMilestoneKeys = new Set();
    const campaignsToUpsert = [];
    const milestonesToUpsert = [];

    for (let i = 0; i < campaigns.length; i++) {
      const campaign = campaigns[i];
      nextCampaignIds.add(campaign.id);
      const campaignRow = campaignToRow(campaign, projectId);
      const existingCampaign = existingCampaignsById.get(campaign.id);
      if (!existingCampaign || !rowColumnsEqual(existingCampaign, campaignRow, CAMPAIGN_ROW_COLUMNS)) {
        campaignsToUpsert.push(campaignRow);
      }
      const milestones = campaign.milestones || [];
      for (let j = 0; j < milestones.length; j++) {
        const milestone = milestones[j];
        const mKey = `${campaign.id}\0${milestone.id}`;
        nextMilestoneKeys.add(mKey);
        const milestoneRow = milestoneToRow(milestone, campaign.id, projectId);
        const existingMilestone = existingMilestonesByKey.get(mKey);
        if (!existingMilestone || !rowColumnsEqual(existingMilestone, milestoneRow, MILESTONE_ROW_COLUMNS)) {
          milestonesToUpsert.push(milestoneRow);
        }
      }
    }

    // Delete removed milestones before removed campaigns to preserve FK integrity.
    for (let i = 0; i < existingMilestoneRows.length; i++) {
      const row = existingMilestoneRows[i];
      if (!nextCampaignIds.has(row.campaign_id) || !nextMilestoneKeys.has(`${row.campaign_id}\0${row.id}`)) {
        stmts.deleteMilestoneByKey.run(projectId, row.campaign_id, row.id);
      }
    }
    for (let i = 0; i < existingCampaignRows.length; i++) {
      const row = existingCampaignRows[i];
      if (!nextCampaignIds.has(row.id)) {
        stmts.deleteCampaignById.run(projectId, row.id);
      }
    }
    // Upsert campaigns before milestones to preserve FK integrity.
    for (let i = 0; i < campaignsToUpsert.length; i++) {
      stmts.upsertCampaign.run(campaignsToUpsert[i]);
    }
    for (let i = 0; i < milestonesToUpsert.length; i++) {
      stmts.upsertMilestone.run(milestonesToUpsert[i]);
    }
  })();
}

export function getTaskStateVersion(db, projectId) {
  return getTaskStatements(db).getTaskVersion.get(projectId)?.version ?? 0;
}

/**
 * Load only active tasks (status NOT IN ('done', 'cancelled', 'failed')) and
 * all subtasks belonging to those tasks directly from SQLite.
 */
export function queryActiveTasks(db, projectId) {
  const stmts = getTaskStatements(db);
  const taskRows = stmts.selectActiveTasks.all(projectId);
  if (taskRows.length === 0) return [];
  const subtaskRows = stmts.selectActiveTaskSubtasks.all(projectId, projectId);
  const subtasksByTask = new Map();
  for (let i = 0; i < subtaskRows.length; i++) {
    const srow = subtaskRows[i];
    let list = subtasksByTask.get(srow.task_id);
    if (!list) {
      list = [];
      subtasksByTask.set(srow.task_id, list);
    }
    list.push(rowToSubtask(srow));
  }
  return taskRows.map(row => {
    const task = rowToTask(row);
    task.subtasks = subtasksByTask.get(task.id) || [];
    return task;
  });
}

export function persistTasks(db, projectId, tasks, { expectedVersion, previousTasks, diff } = {}) {
  const stmts = getTaskStatements(db);
  const computedDiff = diff ?? (Array.isArray(previousTasks) ? diffTaskState(previousTasks, tasks) : null);

  db.transaction(() => {
    stmts.initTaskVersion.run(projectId);
    if (expectedVersion !== undefined) {
      const result = stmts.advanceTaskVersionExpected.run(projectId, expectedVersion);
      if (result.changes !== 1) {
        const currentVersion = stmts.getTaskVersion.get(projectId)?.version;
        const err = new Error(
          `Task state version conflict for ${projectId}: expected ${expectedVersion}, current ${currentVersion}`
        );
        err.code = 'TASK_VERSION_CONFLICT';
        err.expectedVersion = expectedVersion;
        err.currentVersion = currentVersion;
        throw err;
      }
    } else {
      stmts.advanceTaskVersion.run(projectId);
    }

    if (computedDiff) {
      // Delete removed subtasks before removed tasks to preserve FK integrity.
      for (let i = 0; i < computedDiff.subtaskKeysToDelete.length; i++) {
        const [taskId, subtaskId] = computedDiff.subtaskKeysToDelete[i];
        stmts.deleteSubtaskByKey.run(projectId, taskId, subtaskId);
      }
      for (let i = 0; i < computedDiff.taskIdsToDelete.length; i++) {
        const taskId = computedDiff.taskIdsToDelete[i];
        stmts.deleteSubtasksByTask.run(projectId, taskId);
        stmts.deleteTaskById.run(projectId, taskId);
      }
      // Upsert tasks before subtasks to preserve FK integrity.
      for (let i = 0; i < computedDiff.tasksToUpsert.length; i++) {
        stmts.upsertTask.run(taskToRow(computedDiff.tasksToUpsert[i], projectId));
      }
      for (let i = 0; i < computedDiff.subtasksToUpsert.length; i++) {
        const { taskId, subtask, sortOrder } = computedDiff.subtasksToUpsert[i];
        stmts.upsertSubtask.run(subtaskToRow(subtask, taskId, projectId, sortOrder));
      }
      return;
    }

    // Backwards-compatible path when previousTasks is omitted: diff IDs
    // against DB so untouched task/subtask rows are never wholesale-deleted,
    // while removed rows are deleted cleanly and provided rows are upserted.
    const nextTaskIds = new Set();
    const nextSubtaskKeys = new Set();
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      nextTaskIds.add(task.id);
      const subs = task.subtasks || [];
      for (let j = 0; j < subs.length; j++) {
        nextSubtaskKeys.add(`${task.id}\0${subs[j].id}`);
      }
    }
    const existingSubtasks = stmts.selectSubtaskKeys.all(projectId);
    for (let i = 0; i < existingSubtasks.length; i++) {
      const row = existingSubtasks[i];
      if (!nextTaskIds.has(row.task_id) || !nextSubtaskKeys.has(`${row.task_id}\0${row.id}`)) {
        stmts.deleteSubtaskByKey.run(projectId, row.task_id, row.id);
      }
    }
    const existingTasks = stmts.selectTaskIds.all(projectId);
    for (let i = 0; i < existingTasks.length; i++) {
      const row = existingTasks[i];
      if (!nextTaskIds.has(row.id)) {
        stmts.deleteTaskById.run(projectId, row.id);
      }
    }
    for (let i = 0; i < tasks.length; i++) {
      stmts.upsertTask.run(taskToRow(tasks[i], projectId));
      const subs = tasks[i].subtasks || [];
      for (let j = 0; j < subs.length; j++) {
        stmts.upsertSubtask.run(subtaskToRow(subs[j], tasks[i].id, projectId, j));
      }
    }
  })();
}

export { getDb };

/**
 * Pre-flight check for callers that scan multiple projects' state.sqlite
 * files (pattern-detection, cross-project-aggregator, etc.). Returns true
 * only when there's a state.sqlite of NON-ZERO size at the given path.
 *
 * Why this exists: getDb() process.exit(1)s on 0-byte state.sqlite as a
 * safety guard against the Iter4 silent-re-init self-destruct. That guard
 * is correct for an orchestrator loading its own main DB — refuse to
 * start rather than discard state. But for project-scan callers (added
 * by #18, 2026-05-30), one corrupt project's 0-byte file would take
 * down the entire orchestrator. This helper lets scans skip cleanly
 * without invoking getDb on a known-broken path.
 *
 * Usage:
 *   if (!stateDbExists(projectDir)) continue; // skip empty/corrupt
 *   const db = getDb(projectDir);
 *
 * A naive `existsSync(dbPath)` check is NOT sufficient — it returns true
 * for 0-byte files (the exact corruption mode this protects against).
 */
export function stateDbExists(projectDir) {
  const dbPath = join(projectDir, 'state.sqlite');
  if (!existsSync(dbPath)) return false;
  try {
    return statSync(dbPath).size > 0;
  } catch {
    // statSync racing with concurrent deletion — treat as absent.
    return false;
  }
}

/**
 * Resolve the canonical on-disk state.sqlite path for a project.
 *
 * Checks join(stateManager.projectsDir, projectId) first, then falls back to
 * join(project.projectDir, '.synapse'). Returns join(dir, 'state.sqlite') only
 * when stateDbExists(dir) is true (non-empty file), and null otherwise.
 * Never invents alternate DB paths or returns 0-byte files.
 */
export function resolveProjectStateDbPath(stateManager, projectId, { project } = {}) {
  if (typeof projectId !== 'string' || !projectId || projectId === '.' || projectId === '..' || /[\\/]/.test(projectId)) {
    return null;
  }
  const resolvedProject = project !== undefined
    ? project
    : (typeof stateManager?.getProject === 'function' ? stateManager.getProject(projectId) : null);
  const candidates = [];
  if (typeof stateManager?.projectsDir === 'string' && stateManager.projectsDir) {
    candidates.push(join(stateManager.projectsDir, projectId));
  }
  if (typeof resolvedProject?.projectDir === 'string' && resolvedProject.projectDir) {
    candidates.push(join(resolvedProject.projectDir, '.synapse'));
  }
  for (const dir of candidates) {
    if (stateDbExists(dir)) {
      return join(dir, 'state.sqlite');
    }
  }
  return null;
}

/**
 * PASSIVE-checkpoint and close cached project state database handles that have
 * been idle longer than maxIdleMs. Active handles remain open and untouched.
 * Evicted handles are transparently reopened on the next getDb() call.
 *
 * @param {Object} [options]
 * @param {number} [options.maxIdleMs=DEFAULT_STATE_DB_MAX_IDLE_MS] - Idle threshold in ms (default 30m)
 * @param {number} [options.now=Date.now()] - Current epoch timestamp in ms
 * @returns {{ evicted: string[], kept: number, errors: Error[] }}
 */
export function evictIdleStateDbs({
  maxIdleMs = DEFAULT_STATE_DB_MAX_IDLE_MS,
  now = Date.now(),
} = {}) {
  const evicted = [];
  const errors = [];
  let kept = 0;

  for (const [projectDir, db] of Array.from(dbs.entries())) {
    const lastAccessAt = dbLastAccessAt.get(projectDir) ?? now;
    if (now - lastAccessAt <= maxIdleMs) {
      kept++;
      continue;
    }
    try {
      if (db.open) {
        db.pragma('wal_checkpoint(PASSIVE)');
      }
    } catch (err) {
      errors.push(new Error(`passive checkpoint failed for ${projectDir}: ${err.message}`, { cause: err }));
      log.warn('Idle state DB PASSIVE checkpoint failed', { projectDir, error: err.message });
    }
    try {
      if (db.open) {
        db.close();
      }
    } catch (err) {
      errors.push(new Error(`idle close failed for ${projectDir}: ${err.message}`, { cause: err }));
      log.warn('Idle state DB close failed', { projectDir, error: err.message });
    }
    dbs.delete(projectDir);
    dbLastAccessAt.delete(projectDir);
    evicted.push(projectDir);
  }

  if (dbs.size === 0) {
    stopIdleEvictionTimer();
  }
  if (evicted.length > 0) {
    log.info('Evicted idle state databases', { count: evicted.length, kept, maxIdleMs });
  }
  return { evicted, kept, errors };
}

/**
 * Checkpoint and close every cached project state database.
 *
 * All handles are attempted even when one checkpoint/close fails; callers get
 * an AggregateError after the cache is cleared so shutdown can log the failure
 * without leaking the remaining handles.
 */
export function closeStateDbs() {
  stopIdleEvictionTimer();
  const errors = [];
  for (const [projectDir, db] of dbs) {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch (err) {
      errors.push(new Error(`checkpoint failed for ${projectDir}: ${err.message}`, { cause: err }));
    }
    try {
      db.close();
    } catch (err) {
      errors.push(new Error(`close failed for ${projectDir}: ${err.message}`, { cause: err }));
    }
  }
  dbs.clear();
  dbLastAccessAt.clear();
  if (errors.length) throw new AggregateError(errors, 'Failed to close one or more state databases');
}

/**
 * Test-only helper. Closes all cached db handles and clears the cache so
 * tests can recreate their temp directories without dangling unlinked-file
 * handles from a previous test polluting subsequent reads/writes.
 *
 * Not for production use — the orchestrator relies on the cache being
 * stable for the lifetime of the process.
 */
export function _resetDbCacheForTesting() {
  stopIdleEvictionTimer();
  for (const db of dbs.values()) {
    try { db.close(); } catch { /* ignore — file may already be gone */ }
  }
  dbs.clear();
  dbLastAccessAt.clear();
}
