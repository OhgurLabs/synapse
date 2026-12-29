/**
 * @module workspace-model.js
 * @domain Workspace Tree Read Model
 * @description The single client-side read model the project tree, task
 *   list, campaign list and Work view all derive from. Pure data: no DOM.
 *   Loaded in the browser as `window.SynapseWorkspaceModel` (see main.js)
 *   and imported directly by the Node unit tests.
 *
 * Definitions live here exactly once (blueprint § "Data and interaction
 * contract" 1–5). Nothing else may recompute them.
 *
 *   key        A row is addressed by a composite key [projectId, campaignId,
 *              taskId]. Standalone tasks use a project-scoped key with no
 *              campaign. A task id is never unique on its own.
 *   open task  Member of the `status=active` bulk response: every status
 *              except done / completed / cancelled. Labelled "open".
 *   open camp. Every campaign that is not completed or retired.
 *   gate       A waiting_approval milestone whose decision is still pending.
 *   attention  Distinct decisions in a scope: gates + campaign-level
 *              awaiting_approval without a gate + recovery verdicts +
 *              sign-off verdicts + failed campaigns (one each) + failed
 *              tasks (once per scoped key),
 *              each only while undismissed; dead-campaign gates never count.
 *              A deliberate pause is never attention.
 *   history    Completed and retired campaigns — always a separate count.
 *   exception  An open task under a terminal campaign: kept visible, counted
 *              once in open tasks, never silently dropped.
 *   dismissed  A failure the operator acknowledged (task.dismissed, bound to
 *              the task's current status; campaign.failureAcknowledged, bound
 *              to `failed`). Dismissed failures stay visible, never count.
 *   dead       A campaign whose gates can no longer be decided by anyone:
 *              completed or retired, failed, or under an abandoned or
 *              archived project. Its waiting_approval milestones are history.
 *
 * @exports {
 *   FINISHED_TASK_STATUSES, TERMINAL_CAMPAIGN_STATUSES, RUNNING_TASK_STATUSES,
 *   taskKey, campaignKey, standaloneKey, parseKey,
 *   isFinishedTask, isTaskPaused, isTaskFailed, isTaskAwaitingOperator,
 *   isTaskDismissed, isCampaignFailed, isCampaignFailureAcknowledged, isCampaignDead,
 *   campaignSignoffKind, decisionKindText, campaignSignoffPresentation,
 *   countLabel, formatScope, milestoneProgress, milestoneBlockers,
 *   createWorkspaceModel, createWorkspaceStore, retryAfterMs
 * }
 */

export const FINISHED_TASK_STATUSES = new Set(['done', 'completed', 'cancelled']);
export const TERMINAL_CAMPAIGN_STATUSES = new Set(['completed', 'retired', 'reviewed', 'cancelled']);
export const RUNNING_TASK_STATUSES = new Set(['executing', 'planning', 'reviewing', 'daemon']);
export const PAUSED_TASK_STATUSES = new Set(['sleeping', 'paused']);
// Lifecycle states in which nothing can be decided any more.
const DEAD_PROJECT_STATES = new Set(['abandoned', 'archived']);

const SEP = '\u0000';
const id = (value) => (value == null ? '' : String(value));
const listOf = (value) => (Array.isArray(value) ? value : []);

// ── Keys ──────────────────────────────────────────────────────────────────

export function campaignKey(projectId, campaignId) {
  return `${id(projectId)}${SEP}${id(campaignId)}`;
}

/** Composite task key. A missing campaignId yields the project-scoped standalone key. */
export function taskKey(projectId, campaignId, taskId) {
  const campaign = campaignId == null || campaignId === '' ? '' : id(campaignId);
  return `${id(projectId)}${SEP}${campaign}${SEP}${id(taskId)}`;
}

export function standaloneKey(projectId, taskId) {
  return taskKey(projectId, null, taskId);
}

export function parseKey(key) {
  const [projectId, campaignId, taskId] = String(key).split(SEP);
  return { projectId, campaignId: campaignId || null, taskId: taskId || null };
}

// ── Task / milestone predicates ───────────────────────────────────────────

export function isFinishedTask(task) {
  return FINISHED_TASK_STATUSES.has(task?.status);
}

export function isTaskPaused(task) {
  return PAUSED_TASK_STATUSES.has(task?.status) || task?.paused === true || task?.daemon?.paused === true;
}

export function isTaskFailed(task) {
  return task?.status === 'failed';
}

export function isTaskAwaitingOperator(task) {
  return task?.status === 'awaiting_operator';
}

/**
 * Text for a task parked because no reviewer can take its owed re-review, or
 * '' for any other hard stop. `autoResume` true means a rostered reviewer is
 * only blocked for now; false means nobody on the roster can ever qualify.
 */
function reviewerHardStopSummary(hardStop) {
  if (!hardStop?.rereviewOf || typeof hardStop.autoResume !== 'boolean') return '';
  const tier = hardStop.tierFloor || hardStop.tier || '';
  if (!hardStop.autoResume) {
    const problem = typeof hardStop.rosterProblem === 'string' ? hardStop.rosterProblem.trim().replace(/\s+/g, ' ') : '';
    return 'Roster problem: ' + (problem || `no reviewer can meet tier floor ${tier}`.trim());
  }
  const waitingFor = hardStop.waitingFor && typeof hardStop.waitingFor === 'object' ? hardStop.waitingFor : {};
  const who = Object.entries(waitingFor).map(([id, reasons]) => {
    const why = [].concat(reasons || []).join(', ').replace(/_/g, ' ');
    return why ? `${id} (${why})` : id;
  }).join(', ');
  if (hardStop.autoUnparkExhausted === true) {
    const count = Number.isInteger(hardStop.autoUnparkCount) && hardStop.autoUnparkCount > 0
      ? ` (${hardStop.autoUnparkCount} ${hardStop.autoUnparkCount === 1 ? 'attempt' : 'attempts'})`
      : '';
    return `Auto-resume limit reached${count} — operator action needed for ${tier ? tier + ' ' : ''}reviewer${who ? ': ' + who : ''}`;
  }
  return `Waiting for ${tier ? tier + ' ' : ''}reviewer${who ? ': ' + who : ''}`;
}

/** A failure the operator acknowledged: bound to the failure it acknowledged (status + completion time), so a re-run that fails again counts again. */
export function isTaskDismissed(task) {
  return Boolean(task?.dismissed) && task.dismissed.status === task.status
    && (task.dismissed.completedAt ?? null) === (task.completedAt ?? null);
}

export function isCampaignFailed(campaign) {
  return campaign?.status === 'failed';
}

export function isCampaignFailureAcknowledged(campaign) {
  return isCampaignFailed(campaign) && campaign.failureAcknowledged?.status === 'failed';
}

/**
 * A campaign whose waiting_approval milestones are history, not gates: terminal
 * (completed or retired), failed, or sitting under an abandoned or archived project.
 */
export function isCampaignDead(campaign, projectState = 'active') {
  return TERMINAL_CAMPAIGN_STATUSES.has(campaign?.status) || isCampaignFailed(campaign) || DEAD_PROJECT_STATES.has(projectState);
}

/**
 * Which operator decision a campaign's review flags call for: 'recovery' when
 * recoveryStatus is needs_review (wins even when status is also needs_review),
 * 'signoff' when status is needs_review and recoveryStatus is not, else null.
 * Dead/terminal campaigns are excluded by the callers, never here.
 */
export function campaignSignoffKind(campaign) {
  if (campaign?.recoveryStatus === 'needs_review') return 'recovery';
  if (campaign?.status === 'needs_review') return 'signoff';
  return null;
}

const campaignTitle = (campaign) => campaign.title || campaign.name || campaign.id;

/** A waiting_approval milestone still waiting for its operator. A missing decision counts as pending. */
export function isGate(milestone) {
  if (milestone?.status !== 'waiting_approval') return false;
  const decision = milestone.approvalState ?? milestone.approval?.status ?? milestone.decision ?? null;
  return decision == null || decision === 'pending';
}

/**
 * Task ids a milestone references. The server writes `milestone.tasks`
 * (src/campaigns.js:3187); older records and one UI helper read `taskIds`.
 * Entries are id strings or `{ id }` / `{ taskId }` refs. Order is kept, duplicates dropped.
 */
export function milestoneTaskIds(milestone) {
  const tasksList = milestone?.tasks;
  const taskIdsList = milestone?.taskIds;
  const hasTasks = Array.isArray(tasksList) && tasksList.length > 0;
  const hasTaskIds = Array.isArray(taskIdsList) && taskIdsList.length > 0;
  if (!hasTasks && !hasTaskIds) return [];
  if (hasTasks !== hasTaskIds) {
    const only = hasTasks ? tasksList : taskIdsList;
    if (only.length === 1) {
      const ref = only[0];
      const value = typeof ref === 'string' ? ref : ref && typeof ref === 'object' ? (ref.taskId ?? ref.id) : null;
      return typeof value === 'string' && value !== '' ? [value] : [];
    }
  }
  const out = [];
  const seen = new Set();
  for (let pass = 0; pass < 2; pass++) {
    const list = pass === 0 ? tasksList : taskIdsList;
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      const ref = list[i];
      const value = typeof ref === 'string' ? ref : ref && typeof ref === 'object' ? (ref.taskId ?? ref.id) : null;
      if (typeof value !== 'string' || value === '' || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

// ── Labels ────────────────────────────────────────────────────────────────

/** "9", or "500+" when the server truncated the list and the figure is a lower bound. */
export function countLabel(count, lowerBound = false) {
  return `${count}${lowerBound ? '+' : ''}`;
}

/** "2 here · 6 overall"; collapses to "6" when the scope already is the whole. */
export function formatScope(here, overall) {
  const h = countLabel(here?.count ?? here, here?.lowerBound ?? false);
  if (overall == null) return h;
  const o = countLabel(overall.count ?? overall, overall.lowerBound ?? false);
  return h === o ? h : `${h} here · ${o} overall`;
}

// ── Milestone progress and blockers ───────────────────────────────────────

/** completed/total from explicit statuses only; skipped is reported separately, never folded in. */
export function milestoneProgress(campaign) {
  const milestones = campaign?.milestones;
  const total = Array.isArray(milestones) ? milestones.length : 0;
  let completed = 0;
  let skipped = 0;
  for (let i = 0; i < total; i++) {
    const s = milestones[i]?.status;
    if (s === 'completed') completed++;
    else if (s === 'skipped') skipped++;
  }
  // No milestones: the server's own figure, never an inference.
  const pct = total > 0 ? Math.round((completed / total) * 100) : Math.max(0, Math.min(100, Number(campaign?.percentComplete) || 0));
  return { completed, skipped, total, pct };
}

/**
 * Work-queue kind sentence. Recovery is always the interrupted-recovery
 * sentence, even when progress is also passed. Sign-off is "Ready to approve",
 * plus " · completed/total" only when milestone progress has total > 0.
 * An empty milestone list never invents a fraction from percentComplete.
 */
export function decisionKindText(kind, progress) {
  if (kind === 'recovery') return 'Interrupted recovery — review before resuming';
  if (kind !== 'signoff') return '';
  const completed = progress?.completed;
  const total = progress?.total;
  if (typeof total === 'number' && total > 0 && typeof completed === 'number') {
    return `Ready to approve · ${completed}/${total}`;
  }
  return 'Ready to approve';
}

/**
 * Operator sign-off copy and primary action for a campaign card or banner.
 * Null unless the campaign is sign-off (recoveryStatus needs_review always
 * wins, including when status is also needs_review). The primary action is
 * `merge` when a gate branch or gate PR is open, else `complete`.
 */
export function campaignSignoffPresentation(campaign) {
  if (campaignSignoffKind(campaign) !== 'signoff') return null;
  const { completed, total } = milestoneProgress(campaign);
  return {
    kind: 'signoff',
    label: total > 0 ? `Ready to approve (${completed}/${total})` : 'Ready to approve',
    explanation: 'Final operator sign-off — approve to close this campaign, or reject to mark it failed.',
    primaryAction: campaign?.branch || campaign?.gatePrId ? 'merge' : 'complete',
  };
}

function milestoneBlockersFromMap(statusById, milestone) {
  const blockedBy = milestone?.blockedBy;
  if (!Array.isArray(blockedBy) || blockedBy.length === 0) return [];
  let out = null;
  for (let i = 0; i < blockedBy.length; i++) {
    const depId = blockedBy[i];
    const s = statusById.get(depId);
    if (s !== 'completed' && s !== 'skipped') {
      if (!out) out = [];
      out.push(depId);
    }
  }
  return out || [];
}

function hasMilestoneBlocker(statusById, milestone) {
  const blockedBy = milestone?.blockedBy;
  if (!Array.isArray(blockedBy) || blockedBy.length === 0) return false;
  for (let i = 0; i < blockedBy.length; i++) {
    const s = statusById.get(blockedBy[i]);
    if (s !== 'completed' && s !== 'skipped') return true;
  }
  return false;
}

/** Ids in `blockedBy` whose predecessor is neither completed nor skipped (src/campaigns.js:3285). */
export function milestoneBlockers(campaign, milestone) {
  const byId = new Map(listOf(campaign?.milestones).map(m => [m?.id, m?.status]));
  return milestoneBlockersFromMap(byId, milestone);
}

/** A milestone whose boundary gate is currently held (src/campaigns.js boundaryGate). */
export function isMilestoneBoundaryHeld(milestone) {
  return milestone?.metadata?.boundaryGate?.held === true;
}

/** Boundary gate record for a milestone, or null when none was written. */
export function milestoneBoundaryGate(milestone) {
  const gate = milestone?.metadata?.boundaryGate;
  return gate && typeof gate === 'object' ? gate : null;
}

/** Milestone statuses the external reconcile API accepts for PATCH milestone status. */
export const MILESTONE_RECONCILE_STATUSES = ['pending', 'active', 'paused', 'completed'];

// ── Model ─────────────────────────────────────────────────────────────────

function emptyRollup() {
  return {
    openCampaigns: 0, openTasks: 0, openTasksLowerBound: false,
    running: 0, paused: 0, failedTasks: 0, awaitingOperatorTasks: 0, failedCampaigns: 0,
    dismissedTasks: 0, dismissedCampaigns: 0,
    gates: 0, awaitingApproval: 0, approval: 0, recovery: 0, signoff: 0, blocked: 0,
    attention: 0, history: 0, exceptions: 0,
    decisions: [],
  };
}

function cloneRollup(r) {
  return { ...r, decisions: r.decisions.slice() };
}

function mergeRollup(target, src) {
  target.openCampaigns += src.openCampaigns;
  target.openTasks += src.openTasks;
  target.openTasksLowerBound = target.openTasksLowerBound || src.openTasksLowerBound;
  target.running += src.running;
  target.paused += src.paused;
  target.failedTasks += src.failedTasks;
  target.awaitingOperatorTasks += src.awaitingOperatorTasks;
  target.failedCampaigns += src.failedCampaigns;
  target.dismissedTasks += src.dismissedTasks;
  target.dismissedCampaigns += src.dismissedCampaigns;
  target.gates += src.gates;
  target.awaitingApproval += src.awaitingApproval;
  target.approval += src.approval;
  target.recovery += src.recovery;
  target.signoff += src.signoff;
  target.blocked += src.blocked;
  target.attention += src.attention;
  target.history += src.history;
  target.exceptions += src.exceptions;
  const dec = src.decisions;
  for (let i = 0; i < dec.length; i++) target.decisions.push(dec[i]);
}

function taskNode(key, entry, exceptionKeys) {
  return {
    key, task: entry.task, projectId: entry.projectId, campaignId: entry.campaignId,
    open: !isFinishedTask(entry.task),
    paused: isTaskPaused(entry.task), failed: isTaskFailed(entry.task),
    awaitingOperator: isTaskAwaitingOperator(entry.task),
    dismissed: isTaskDismissed(entry.task),
    running: RUNNING_TASK_STATUSES.has(entry.task.status),
    underTerminal: exceptionKeys.has(key),
  };
}

function campaignNode(campaign, projectId, tasks, exceptionKeys, projectState = 'active', idx = null, nodeFor = null) {
  const dead = isCampaignDead(campaign, projectState);
  const cKey = campaignKey(projectId, campaign.id);
  const statusById = idx?.milestoneStatusById.get(cKey) ?? new Map(listOf(campaign.milestones).map(m => [m?.id, m?.status]));
  const toNode = nodeFor ?? ((key, entry) => taskNode(key, entry, exceptionKeys));
  const rawMilestones = listOf(campaign.milestones);
  const milestones = new Array(rawMilestones.length);
  const gates = [];
  const cPrefix = `${cKey}${SEP}`;
  for (let i = 0; i < rawMilestones.length; i++) {
    const m = rawMilestones[i];
    const taskIds = milestoneTaskIds(m);
    const resolved = [];
    const unavailable = [];
    for (let j = 0; j < taskIds.length; j++) {
      const tid = taskIds[j];
      const tKey = `${cPrefix}${tid}`;
      const entry = tasks.get(tKey);
      if (entry) resolved.push(toNode(tKey, entry));
      else unavailable.push(tid);
    }
    const gate = isGate(m);
    const liveGate = gate && !dead;
    if (liveGate) gates.push(m);
    milestones[i] = {
      milestone: m, taskIds,
      resolved,
      // Referenced but not in the open list: an id only, never a title borrowed from elsewhere.
      unavailable,
      blockers: milestoneBlockersFromMap(statusById, m),
      boundaryHeld: isMilestoneBoundaryHeld(m),
      gate,
      // A dead campaign's waiting milestone is a record of what was pending, never a decision.
      liveGate,
    };
  }
  // Only active, non-dead campaigns can carry a live recovery or sign-off decision.
  const signoffKind = projectState === 'active' && !dead ? campaignSignoffKind(campaign) : null;
  const node = {
    key: cKey, id: campaign.id, projectId, campaign,
    title: campaignTitle(campaign), status: campaign.status,
    open: !TERMINAL_CAMPAIGN_STATUSES.has(campaign.status),
    gates,
    dead,
    failureAcknowledged: isCampaignFailureAcknowledged(campaign),
    recovery: signoffKind === 'recovery',
    signoff: signoffKind === 'signoff',
    progress: milestoneProgress(campaign),
    milestones, tasks: [],
  };
  if (idx) {
    const campaignTasks = idx.tasksByProjectCampaign.get(cKey);
    if (campaignTasks) {
      for (let i = 0; i < campaignTasks.length; i++) {
        const entry = campaignTasks[i];
        if (!isFinishedTask(entry.task)) node.tasks.push(toNode(entry.key, entry));
      }
    }
  } else {
    for (const [key, entry] of tasks) {
      if (entry.projectId === projectId && entry.campaignId === campaign.id && !isFinishedTask(entry.task)) {
        node.tasks.push(toNode(key, entry));
      }
    }
  }
  return node;
}

/**
 * The read model. Data goes in through setProjects / ingestTasks /
 * ingestCampaigns; tree() and rollup() come out. Every method is synchronous.
 */
export function createWorkspaceModel() {
  const projects = new Map();      // projectId → project record (scope)
  const projectOrder = [];
  let layout = null;
  const campaigns = new Map();     // campaignKey → { campaign, projectId }
  const campaignState = new Map(); // projectId → load state of its campaign list
  const tasks = new Map();         // taskKey → { task, projectId, campaignId }
  const completedTasks = new Map(); // taskKey → { task, projectId, campaignId } (recent done/completed)
  const taskState = { total: 0, returned: 0, truncated: false, limit: null, fetchedAt: null, stale: false, error: null, lowerBound: new Set() };
  const COMPLETED_LIMIT_PER_PROJECT = 20;
  const completedTs = (t) => String(t?.completedAt || t?.updatedAt || t?.createdAt || '');
  const trimCompleted = (projectId) => {
    const entries = [...completedTasks.entries()]
      .filter(([, e]) => e.projectId === projectId)
      .sort((a, b) => completedTs(b[1].task).localeCompare(completedTs(a[1].task)));
    for (const [k] of entries.slice(COMPLETED_LIMIT_PER_PROJECT)) completedTasks.delete(k);
  };

  const inScope = (projectId) => projects.has(id(projectId));
  const dropCampaigns = (projectId) => {
    for (const [key, entry] of [...campaigns]) if (entry.projectId === projectId) campaigns.delete(key);
  };

  // Monotonic version counter incremented at the end of every mutator to invalidate indexes and memoized queries.
  let version = 0;
  let indexVersion = -1;
  let indexes = null;
  let cachedExceptions = null;
  let cachedExceptionsVersion = -1;
  let cachedExceptionKeySet = null;
  let cachedExceptionsByProject = null;
  const rollupCache = new Map(); // `${version}\u0000${scopeKey}` → computed rollup (cleared on bumpVersion)
  let cachedTree = null;
  let cachedTreeVersion = -1;

  const bumpVersion = () => {
    version++;
    indexVersion = -1;
    indexes = null;
    cachedExceptions = null;
    cachedExceptionsVersion = -1;
    cachedExceptionKeySet = null;
    cachedExceptionsByProject = null;
    rollupCache.clear();
    cachedTree = null;
    cachedTreeVersion = -1;
  };

  const ensureIndexes = () => {
    if (indexVersion === version && indexes) return indexes;
    const tasksByProject = new Map();         // projectId → Array<{ key, task, projectId, campaignId }>
    const tasksByProjectCampaign = new Map(); // campaignKey(projectId, campaignId) → Array<{ key, task, projectId, campaignId }>
    const campaignOf = new Map();             // campaignKey(projectId, campaignId) → { campaign, projectId }
    const campaignsByProject = new Map();     // projectId → Array<{ key, campaign, projectId }>
    const milestoneStatusById = new Map();    // campaignKey(projectId, campaignId) → Map<milestoneId, status>
    const completedByProject = new Map();     // projectId → Array<{ key, task, projectId, campaignId }> (sorted desc)

    for (const [key, entry] of tasks) {
      const pid = entry.projectId;
      let pEntries = tasksByProject.get(pid);
      if (!pEntries) { pEntries = []; tasksByProject.set(pid, pEntries); }
      pEntries.push(entry);

      if (entry.campaignId) {
        const cKey = `${pid}${SEP}${entry.campaignId}`;
        let cEntries = tasksByProjectCampaign.get(cKey);
        if (!cEntries) { cEntries = []; tasksByProjectCampaign.set(cKey, cEntries); }
        cEntries.push(entry);
      }
    }

    for (const [cKey, entry] of campaigns) {
      campaignOf.set(cKey, entry);
      const pid = entry.projectId;
      let pCampaigns = campaignsByProject.get(pid);
      if (!pCampaigns) { pCampaigns = []; campaignsByProject.set(pid, pCampaigns); }
      pCampaigns.push(entry);

      const statusById = new Map();
      const ms = listOf(entry.campaign.milestones);
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i];
        if (m) statusById.set(m.id, m.status);
      }
      milestoneStatusById.set(cKey, statusById);
    }

    for (const [key, entry] of completedTasks) {
      const pid = entry.projectId;
      let list = completedByProject.get(pid);
      if (!list) { list = []; completedByProject.set(pid, list); }
      list.push(entry);
    }
    for (const list of completedByProject.values()) {
      if (list.length > 1) list.sort((a, b) => completedTs(b.task).localeCompare(completedTs(a.task)));
    }

    indexes = {
      tasksByProject,
      tasksByProjectCampaign,
      campaignOf,
      campaignsByProject,
      milestoneStatusById,
      completedByProject,
    };
    indexVersion = version;
    return indexes;
  };

  const ensureExceptions = () => {
    if (cachedExceptionsVersion === version && cachedExceptions) {
      return { list: cachedExceptions, set: cachedExceptionKeySet, byProject: cachedExceptionsByProject };
    }
    const idx = ensureIndexes();
    const list = [];
    const set = new Set();
    const byProject = new Map();
    for (const [cKey, cEntries] of idx.tasksByProjectCampaign) {
      const parent = idx.campaignOf.get(cKey);
      if (!parent || !TERMINAL_CAMPAIGN_STATUSES.has(parent.campaign.status)) continue;
      for (let i = 0; i < cEntries.length; i++) {
        const entry = cEntries[i];
        if (isFinishedTask(entry.task)) continue;
        list.push(entry.key);
        set.add(entry.key);
        let pList = byProject.get(entry.projectId);
        if (!pList) { pList = []; byProject.set(entry.projectId, pList); }
        pList.push(entry.key);
      }
    }
    cachedExceptions = list;
    cachedExceptionKeySet = set;
    cachedExceptionsByProject = byProject;
    cachedExceptionsVersion = version;
    return { list, set, byProject };
  };

  const computeRollup = (scopeList) => {
    const idx = ensureIndexes();
    const { set: exceptionKeys } = ensureExceptions();
    const total = emptyRollup();
    const visitTask = (key, entry, projectActive) => {
      if (isFinishedTask(entry.task)) return;
      total.openTasks++;
      if (RUNNING_TASK_STATUSES.has(entry.task.status)) total.running++;
      if (isTaskPaused(entry.task)) total.paused++;
      const label = entry.task.title || entry.task.id;
      if (projectActive && isTaskFailed(entry.task)) {
        if (isTaskDismissed(entry.task)) total.dismissedTasks++;
        else {
          total.failedTasks++;
          const decision = { kind: 'failed-task', key, label };
          const rawSummary = typeof entry.task.errorSummary === 'string' && entry.task.errorSummary.trim()
            ? entry.task.errorSummary.trim()
            : (typeof entry.task.failureReason === 'string' && entry.task.failureReason.trim()
                ? entry.task.failureReason.trim().replace(/\s+/g, ' ')
                : '');
          if (rawSummary) {
            decision.errorSummary = rawSummary.length > 140 ? rawSummary.slice(0, 139).trimEnd() + '…' : rawSummary;
          }
          total.decisions.push(decision);
        }
      } else if (projectActive && isTaskAwaitingOperator(entry.task)) {
        total.awaitingOperatorTasks++;
        const decision = { kind: 'awaiting-operator-task', key, label };
        // The reviewer stop is why the task waits now; errorSummary may be left
        // over from an earlier failed attempt.
        const reviewerStop = reviewerHardStopSummary(entry.task.metadata?.hardStop);
        const rawSummary = reviewerStop || (typeof entry.task.errorSummary === 'string' && entry.task.errorSummary.trim()
          ? entry.task.errorSummary.trim()
          : (typeof entry.task.metadata?.hardStop?.reason === 'string' && entry.task.metadata.hardStop.reason.trim()
              ? entry.task.metadata.hardStop.reason.trim().replace(/\s+/g, ' ')
              : (typeof entry.task.failureReason === 'string' && entry.task.failureReason.trim()
                  ? entry.task.failureReason.trim().replace(/\s+/g, ' ')
                  : '')));
        if (rawSummary) {
          decision.errorSummary = rawSummary.length > 140 ? rawSummary.slice(0, 139).trimEnd() + '…' : rawSummary;
        }
        total.decisions.push(decision);
      }
      if (exceptionKeys.has(key)) {
        total.exceptions++;
        if (projectActive) total.decisions.push({ kind: 'exception', key, label });
      }
    };
    const visitCampaign = (key, entry, state, projectActive) => {
      const c = entry.campaign;
      const dead = isCampaignDead(c, state);
      if (TERMINAL_CAMPAIGN_STATUSES.has(c.status)) { total.history++; return; }
      total.openCampaigns++;
      // Only active, non-dead campaigns/projects can have live decisions (gates, approvals, recovery, sign-off, failures).
      const ms = c.milestones;
      const hasMs = Array.isArray(ms) && ms.length > 0;
      const checkLive = projectActive && !dead;
      let gateCount = 0;
      if (hasMs) {
        const statusById = idx.milestoneStatusById.get(key);
        const cTitle = campaignTitle(c);
        for (let mIdx = 0; mIdx < ms.length; mIdx++) {
          const m = ms[mIdx];
          if (checkLive && isGate(m)) {
            gateCount++;
            total.decisions.push({ kind: 'gate', key, milestoneId: m.id, label: `${cTitle} › ${m.title}` });
          }
          if (statusById ? hasMilestoneBlocker(statusById, m) : milestoneBlockers(c, m).length > 0) total.blocked++;
        }
      }
      total.gates += gateCount;
      const signoffKind = checkLive ? campaignSignoffKind(c) : null;
      const awaiting = checkLive && c.status === 'awaiting_approval' && gateCount === 0;
      if (awaiting) { total.awaitingApproval++; total.decisions.push({ kind: 'awaiting', key, label: campaignTitle(c) }); }
      if (signoffKind === 'recovery') { total.recovery++; total.decisions.push({ kind: 'recovery', key, label: campaignTitle(c) }); }
      else if (signoffKind === 'signoff') { total.signoff++; total.decisions.push({ kind: 'signoff', key, label: campaignTitle(c) }); }
      if (projectActive && isCampaignFailed(c)) {
        if (isCampaignFailureAcknowledged(c)) total.dismissedCampaigns++;
        else { total.failedCampaigns++; total.decisions.push({ kind: 'failed-campaign', key, label: campaignTitle(c) }); }
      }
    };

    for (let i = 0; i < scopeList.length; i++) {
      const pid = scopeList[i];
      const state = model.projectState(pid);
      const projectActive = state === 'active';
      const pTasks = idx.tasksByProject.get(pid);
      if (pTasks) {
        for (let j = 0; j < pTasks.length; j++) visitTask(pTasks[j].key, pTasks[j], projectActive);
      }
      const pCampaigns = idx.campaignsByProject.get(pid);
      if (pCampaigns) {
        for (let j = 0; j < pCampaigns.length; j++) visitCampaign(pCampaigns[j].key, pCampaigns[j], state, projectActive);
      }
    }
    total.openTasksLowerBound = taskState.truncated && scopeList.some(p => taskState.lowerBound.has(p));
    total.approval = total.gates + total.awaitingApproval;
    total.attention = total.gates + total.awaitingApproval + total.recovery + total.signoff + total.failedCampaigns + total.failedTasks + total.awaitingOperatorTasks;
    return total;
  };

  const getOrComputeProjectRollup = (projectId) => {
    const cacheKey = `${version}${SEP}P${SEP}${projectId}`;
    let cached = rollupCache.get(cacheKey);
    if (!cached) {
      cached = computeRollup([projectId]);
      rollupCache.set(cacheKey, cached);
    }
    return cached;
  };

  const model = {
    get projects() { return projectOrder.map(projectId => projects.get(projectId)); },
    get layout() { return layout; },
    inScope,
    get taskCount() { return tasks.size; },
    get campaignCount() { return campaigns.size; },
    campaignsOf(projectId) {
      const pCampaigns = ensureIndexes().campaignsByProject.get(id(projectId));
      return pCampaigns ? pCampaigns.map(e => e.campaign) : [];
    },
    /** Title of one loaded campaign, or null when that project's list has not loaded or lacks it. */
    campaignTitleOf(projectId, campaignId) {
      const entry = ensureIndexes().campaignOf.get(campaignKey(projectId, campaignId));
      return entry ? campaignTitle(entry.campaign) : null;
    },
    /** { projectId: [campaign…] } for every project whose list has loaded. */
    campaignsByProject() {
      return Object.fromEntries(projectOrder.filter(p => campaignState.has(p)).map(p => [p, this.campaignsOf(p)]));
    },
    /** { projectId: [task…] } for every project in scope that has tasks. */
    tasksByProject() {
      const out = {};
      for (const [projectId, entries] of ensureIndexes().tasksByProject) {
        const list = new Array(entries.length);
        for (let i = 0; i < entries.length; i++) list[i] = entries[i].task;
        out[projectId] = list;
      }
      return out;
    },

    /** Set the visible scope. Projects that leave it lose their tasks and campaigns immediately. */
    setProjects(list, treeLayout = null) {
      const next = new Map();
      for (const project of listOf(list)) if (project && project.id != null) next.set(id(project.id), project);
      for (const projectId of [...projects.keys()]) {
        if (next.has(projectId)) continue;
        dropCampaigns(projectId);
        campaignState.delete(projectId);
        for (const [key, entry] of [...tasks]) if (entry.projectId === projectId) tasks.delete(key);
        for (const [key, entry] of [...completedTasks]) if (entry.projectId === projectId) completedTasks.delete(key);
        taskState.lowerBound.delete(projectId);
      }
      projects.clear();
      projectOrder.length = 0;
      for (const [projectId, project] of next) { projects.set(projectId, project); projectOrder.push(projectId); }
      layout = treeLayout ?? null;
      bumpVersion();
    },

    projectState(projectId) {
      const lifecycle = layout?.runtime?.[projectId]?.lifecycle?.state;
      if (lifecycle) return lifecycle;
      return projects.get(projectId)?.retired ? 'abandoned' : 'active';
    },

    isSealed(projectId) { return projects.get(projectId)?.sealed === true; },

    // ── tasks ──
    /**
     * Replace the task list of every project the bulk response mentions.
     * `meta` mirrors the X-Tasks-* headers. A truncated response makes the
     * figures lower bounds; projects sitting at the per-project cap are the known ones.
     */
    ingestTasks(byProject, meta = {}) {
      const incoming = byProject && typeof byProject === 'object' ? byProject : {};
      for (const [projectId, list] of Object.entries(incoming)) {
        if (!inScope(projectId) || !Array.isArray(list)) continue;
        for (const [key, entry] of [...tasks]) if (entry.projectId === projectId) tasks.delete(key);
        for (const task of list) {
          if (!task || task.id == null) continue;
          const campaignId = task.campaignId == null || task.campaignId === '' ? null : id(task.campaignId);
          // A repeated id inside one project + campaign is one row: last write wins.
          const key = taskKey(projectId, campaignId, task.id);
          tasks.set(key, { key, task, projectId, campaignId });
          if (!isFinishedTask(task)) completedTasks.delete(key);
        }
      }
      taskState.total = Number(meta.total) || 0;
      taskState.returned = Number(meta.returned) || 0;
      taskState.limit = meta.limit == null ? null : Number(meta.limit);
      taskState.truncated = meta.truncated === true || meta.truncated === 'true';
      taskState.stale = false;
      taskState.error = null;
      taskState.fetchedAt = meta.now ?? null;
      taskState.lowerBound = new Set();
      if (taskState.truncated) {
        const atCap = Object.entries(incoming).filter(([, list]) => Array.isArray(list) && taskState.limit != null && list.length >= taskState.limit).map(([p]) => p);
        // The cap is per project. When no project shows it the cut cannot be attributed: flag every mentioned project.
        for (const p of atCap.length ? atCap : Object.keys(incoming)) taskState.lowerBound.add(p);
      }
      bumpVersion();
    },

    /** Record a newly completed task (WS task_completed / detail) without changing openTasks counts. */
    recordCompletedTask(input) {
      const projectId = id(input?.projectId);
      const taskId = input?.taskId ?? input?.id;
      if (!inScope(projectId) || taskId == null) return null;
      let prev = null;
      for (const [key, entry] of [...tasks]) {
        if (entry.projectId === projectId && id(entry.task?.id) === id(taskId)) {
          prev = entry.task;
          tasks.delete(key);
        }
      }
      if (!prev) {
        for (const entry of completedTasks.values()) {
          if (entry.projectId === projectId && id(entry.task?.id) === id(taskId)) {
            prev = entry.task;
            break;
          }
        }
      }
      const campaignId = input.campaignId != null && input.campaignId !== ''
        ? id(input.campaignId)
        : (prev?.campaignId == null || prev?.campaignId === '' ? null : id(prev.campaignId));
      const inputSubs = Array.isArray(input.subtasks) ? input.subtasks : null;
      const subtaskCount = input.subtaskCount ?? (inputSubs ? inputSubs.length : undefined) ?? prev?.subtaskCount ?? (Array.isArray(prev?.subtasks) ? prev.subtasks.length : 0);
      const subtasksDone = input.subtasksDone ?? (inputSubs ? inputSubs.filter(s => s && s.status === 'done').length : undefined) ?? prev?.subtasksDone ?? subtaskCount;
      const task = {
        ...(prev || {}),
        id: id(taskId),
        title: input.title || prev?.title || 'Untitled',
        status: 'done',
        campaignId,
        milestoneId: input.milestoneId ?? prev?.milestoneId ?? null,
        completedAt: input.completedAt || prev?.completedAt || new Date().toISOString(),
        subtaskCount,
        subtasksDone,
        channel: input.channel || prev?.channel || 'general',
        threadId: input.threadId ?? prev?.threadId ?? null,
      };
      const key = taskKey(projectId, campaignId, task.id);
      completedTasks.set(key, { key, task, projectId, campaignId });
      trimCompleted(projectId);
      bumpVersion();
      return task;
    },

    /** Replace recent completed tasks for each project mentioned in a finished-task bulk response. */
    ingestCompletedTasks(byProject) {
      const incoming = byProject && typeof byProject === 'object' ? byProject : {};
      const before = [...completedTasks.entries()].map(([k, v]) => `${k}:${v.task?.status}:${v.task?.completedAt || ''}`).join('|');
      for (const [projectId, list] of Object.entries(incoming)) {
        if (!inScope(projectId) || !Array.isArray(list)) continue;
        for (const [key, entry] of [...completedTasks]) if (entry.projectId === projectId) completedTasks.delete(key);
        for (const task of list) {
          if (!task || task.id == null) continue;
          if (task.status !== 'done' && task.status !== 'completed') continue;
          const campaignId = task.campaignId == null || task.campaignId === '' ? null : id(task.campaignId);
          const key = taskKey(projectId, campaignId, task.id);
          completedTasks.set(key, { key, task, projectId, campaignId });
        }
        trimCompleted(projectId);
      }
      const after = [...completedTasks.entries()].map(([k, v]) => `${k}:${v.task?.status}:${v.task?.completedAt || ''}`).join('|');
      bumpVersion();
      return before !== after;
    },

    completedTasksByProject() {
      const out = {};
      for (const [projectId, list] of ensureIndexes().completedByProject) {
        out[projectId] = list.map(entry => entry.task);
      }
      return out;
    },

    /** Replace one project's tasks from a scoped summary; clears that project's lower-bound flag. */
    ingestProjectTasks(projectId, list) {
      if (!inScope(projectId) || !Array.isArray(list)) return;
      this.ingestTasks({ [projectId]: list }, { total: taskState.total, returned: taskState.returned, truncated: taskState.truncated, limit: taskState.limit, now: taskState.fetchedAt });
      taskState.lowerBound.delete(projectId);
      bumpVersion();
    },

    markTasksStale(error = null) { taskState.stale = true; taskState.error = error; bumpVersion(); },

    get tasksMeta() {
      return { total: taskState.total, returned: taskState.returned, truncated: taskState.truncated, limit: taskState.limit,
        fetchedAt: taskState.fetchedAt, stale: taskState.stale, error: taskState.error, lowerBound: new Set(taskState.lowerBound) };
    },

    // ── campaigns ──
    ingestCampaigns(projectId, list, { at = null } = {}) {
      if (!inScope(projectId) || !Array.isArray(list)) return;
      dropCampaigns(projectId);
      for (const campaign of list) {
        if (!campaign || campaign.id == null) continue;
        const key = campaignKey(projectId, campaign.id);
        campaigns.set(key, { key, campaign, projectId });
      }
      campaignState.set(projectId, { status: 'ready', at, error: null, stale: false });
      bumpVersion();
    },

    /**
     * Record a failed load. `denied` (403) and `missing` (404) drop the project's
     * campaigns at once; every other failure keeps the last permitted list, marked stale.
     */
    setCampaignState(projectId, status, { error = null, at = null } = {}) {
      if (!inScope(projectId)) return;
      const previous = campaignState.get(projectId);
      if (status === 'denied' || status === 'missing') dropCampaigns(projectId);
      const stale = status !== 'ready' && status !== 'denied' && status !== 'missing' && previous?.status === 'ready';
      campaignState.set(projectId, { status, at, error, stale });
      bumpVersion();
    },

    campaignLoadState(projectId) { return campaignState.get(projectId) ?? { status: 'empty', at: null, error: null, stale: false }; },

    /** True while a project's campaign list is not settled: never loaded, stale, or failed. */
    campaignLoadPending(projectId) {
      const status = this.campaignLoadState(projectId).status;
      return status === 'empty' || status === 'stale' || status === 'failed' || status === 'rate_limited';
    },

    // ── derived ──
    /** Scoped keys of every open task that sits under a terminal campaign. */
    exceptions() {
      return ensureExceptions().list.slice();
    },

    /** Rollup of the whole scope, one project id, or a list of project ids. */
    rollup(scope = null) {
      const isWholeScope = scope == null;
      let scopeKey;
      let scopeList;
      if (isWholeScope) {
        scopeKey = '';
        scopeList = projectOrder;
      } else if (!Array.isArray(scope)) {
        const pid = id(scope);
        if (inScope(pid)) {
          scopeList = [pid];
          scopeKey = `P${SEP}${pid}`;
        } else {
          scopeList = [];
          scopeKey = '[]';
        }
      } else {
        const unique = new Set();
        for (let i = 0; i < scope.length; i++) {
          const pid = id(scope[i]);
          if (inScope(pid)) unique.add(pid);
        }
        scopeList = [...unique];
        scopeKey = scopeList.length === 1 ? `P${SEP}${scopeList[0]}` : JSON.stringify(scopeList.slice().sort());
      }
      const cacheKey = `${version}${SEP}${scopeKey}`;
      const hit = rollupCache.get(cacheKey);
      if (hit) return cloneRollup(hit);
      const computed = computeRollup(scopeList);
      rollupCache.set(cacheKey, computed);
      return cloneRollup(computed);
    },

    /** Scoped figures for "2 here · 6 overall". */
    scoped(scope) {
      const here = this.rollup(scope);
      const whole = scope == null || (Array.isArray(scope) && scope.length === projectOrder.length);
      const overall = whole ? here : this.rollup();
      return {
        here, overall,
        attention: formatScope({ count: here.attention, lowerBound: false }, { count: overall.attention, lowerBound: false }),
        openTasks: formatScope({ count: here.openTasks, lowerBound: here.openTasksLowerBound }, { count: overall.openTasks, lowerBound: overall.openTasksLowerBound }),
      };
    },

    /**
     * The tree. Per project: open campaign nodes (tasks joined on project +
     * campaign + milestone ids), tasks whose campaign is not loaded, the
     * standalone bucket, history, and exceptions. Nothing is dropped.
     */
    tree() {
      if (cachedTreeVersion === version && cachedTree) {
        return {
          projects: cachedTree.projects.slice(),
          totals: cloneRollup(cachedTree.totals),
          tasksMeta: this.tasksMeta,
        };
      }
      const idx = ensureIndexes();
      const { set: exceptionKeys, byProject: exceptionsByProject } = ensureExceptions();
      const nodeByKey = new Map();
      const nodeFor = (key, entry) => {
        let n = nodeByKey.get(key);
        if (!n) { n = taskNode(key, entry, exceptionKeys); nodeByKey.set(key, n); }
        return n;
      };
      const totals = emptyRollup();
      const projectNodes = projectOrder.map(projectId => {
        const state = this.projectState(projectId);
        const pCampaigns = idx.campaignsByProject.get(projectId) || [];
        const openCampaigns = [];
        const historyCampaigns = [];
        const loaded = pCampaigns.length ? new Set() : null;
        for (let i = 0; i < pCampaigns.length; i++) {
          const node = campaignNode(pCampaigns[i].campaign, projectId, tasks, exceptionKeys, state, idx, nodeFor);
          loaded.add(node.id);
          if (node.open) openCampaigns.push(node);
          else historyCampaigns.push(node);
        }
        const standalone = [];
        const unresolved = new Map();
        const pTasks = idx.tasksByProject.get(projectId) || [];
        for (let i = 0; i < pTasks.length; i++) {
          const entry = pTasks[i];
          if (isFinishedTask(entry.task)) continue;
          if (!entry.campaignId) { standalone.push(nodeFor(entry.key, entry)); continue; }
          if (loaded && loaded.has(entry.campaignId)) continue;
          let uList = unresolved.get(entry.campaignId);
          if (!uList) { uList = []; unresolved.set(entry.campaignId, uList); }
          uList.push(nodeFor(entry.key, entry));
        }
        const completed = (idx.completedByProject.get(projectId) || []).map(entry => ({
          key: entry.key,
          task: entry.task,
          projectId,
          campaignId: entry.campaignId,
          open: false, paused: false, failed: false, dismissed: false, running: false, underTerminal: false,
        }));
        const pExceptionKeys = exceptionsByProject.get(projectId) || [];
        const pRollup = getOrComputeProjectRollup(projectId);
        mergeRollup(totals, pRollup);
        return {
          id: projectId, project: projects.get(projectId), state,
          sealed: this.isSealed(projectId), campaignState: this.campaignLoadState(projectId),
          campaigns: openCampaigns,
          history: historyCampaigns,
          completedTasks: completed,
          // Title stays null until that campaign's project list is loaded: never guess across projects.
          unresolved: [...unresolved].map(([campaignId, list]) => ({ campaignId, title: null, tasks: list })),
          standalone,
          exceptions: pExceptionKeys.map(k => nodeFor(k, tasks.get(k))),
          rollup: cloneRollup(pRollup),
        };
      });
      rollupCache.set(`${version}${SEP}`, totals);
      cachedTree = { projects: projectNodes, totals };
      cachedTreeVersion = version;
      return {
        projects: projectNodes.slice(),
        totals: cloneRollup(totals),
        tasksMeta: this.tasksMeta,
      };
    },
  };
  return model;
}

// ── Store: bounded, cancellable, coalescing loader ───────────────────────

const DEFAULT_CAMPAIGNS_PATH = (projectId) => `/api/projects/${encodeURIComponent(projectId)}/campaigns`;
const DEFAULT_SUMMARY_PATH = (projectId) => `/api/projects/${encodeURIComponent(projectId)}/tasks?view=summary`;
const DEFAULT_DETAIL_PATH = (projectId, taskId) => `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`;
const isAbort = (error) => error?.name === 'AbortError';

/** Retry-After (seconds or HTTP date) as a delay, clamped to [floor, cap]. */
export function retryAfterMs(response, now = Date.now(), { floor = 500, cap = 15000 } = {}) {
  const raw = response?.headers?.get?.('Retry-After');
  const seconds = raw == null ? NaN : /^\d+$/.test(raw.trim()) ? Number(raw) : (Date.parse(raw) - now) / 1000;
  if (!Number.isFinite(seconds)) return floor;
  return Math.max(floor, Math.min(cap, seconds * 1000));
}

/**
 * Loader around a workspace model.
 *
 *   store.hydrate(projects, layout)        scope + ONE bulk active-task request
 *   store.ensureCampaigns(projectId, opts)  campaign list per project, coalesced
 *   store.reconcileProject(projectId)       scoped task summary on demand
 *   store.revokeScope(allowedIds | null)    drop everything outside `allowedIds`
 *   store.touchCampaigns(projectId)         coalesced refresh (WS / poll signal)
 *   store.setScope(projects, layout)        new scope; whatever left it is dropped
 *   store.loadDetail(projectId, taskId)     one task with subtasks, kept apart from summaries
 *
 * At most `concurrency` campaign requests run at once. Every request carries
 * an AbortController: a newer request for the same project, a scope change or
 * revokeScope() aborts it, and a response that still arrives is discarded —
 * never written over newer data, never written for a project out of scope.
 */
export function createWorkspaceStore({
  fetchImpl = globalThis.fetch, concurrency = 4, maxRetries = 3, now = Date.now,
  sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  campaignsPath = DEFAULT_CAMPAIGNS_PATH, summaryPath = DEFAULT_SUMMARY_PATH, tasksPath = '/api/tasks?status=active', detailPath = DEFAULT_DETAIL_PATH,
} = {}) {
  const model = createWorkspaceModel();
  const listeners = new Set();
  const inflight = new Map();     // projectId → promise
  const controllers = new Map();  // projectId → AbortController
  const generation = new Map();   // projectId → number
  const queue = [];
  const pending = new Map();     // projectId → its queued (not yet started) function
  const touched = new Map();      // projectId → pending coalesced refresh
  const details = new Map();      // standaloneKey → { projectId, status, task, subtasks, seq }
  let detailSeq = 0;
  let completedLoaded = false;
  let active = 0;
  let taskGeneration = 0;
  let taskController = null;
  const stats = { taskRequests: 0, campaignRequests: 0, summaryRequests: 0, peakInflight: 0 };

  const emit = (type, projectId = null) => { for (const listener of listeners) listener({ type, projectId }); };
  const scoped = (projectId) => model.inScope(projectId);
  const current = (projectId, gen) => scoped(projectId) && (generation.get(projectId) ?? 0) === gen;

  async function request(path, signal) {
    const response = await fetchImpl(path, { signal, headers: { Accept: 'application/json' } });
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      error.response = response;
      throw error;
    }
    return response;
  }

  /** One attempt chain for a campaign list: honors Retry-After on 429 up to maxRetries. */
  async function fetchCampaigns(projectId, signal) {
    for (let attempt = 0; ; attempt++) {
      stats.campaignRequests++;
      try {
        const response = await request(campaignsPath(projectId), signal);
        return await response.json();
      } catch (error) {
        if (signal.aborted || isAbort(error)) throw error;
        if (error.status === 429 && attempt < maxRetries) {
          await sleep(retryAfterMs(error.response, now()) * (attempt + 1));
          if (signal.aborted) throw error;
          continue;
        }
        throw error;
      }
    }
  }

  function pump() {
    while (active < concurrency && queue.length) {
      const job = queue.shift();
      active++;
      stats.peakInflight = Math.max(stats.peakInflight, active);
      job().finally(() => { active--; pump(); });
    }
  }

  function run(projectId, gen, controller) {
    return (async () => {
      try {
        if (!current(projectId, gen) || controller.signal.aborted) return model.campaignLoadState(projectId);
        const data = await fetchCampaigns(projectId, controller.signal);
        if (!current(projectId, gen) || controller.signal.aborted) return model.campaignLoadState(projectId);
        const list = Array.isArray(data) ? data : Array.isArray(data?.campaigns) ? data.campaigns : [];
        model.ingestCampaigns(projectId, list, { at: now() });
        emit('campaigns', projectId);
      } catch (error) {
        if (controller.signal.aborted || isAbort(error) || !current(projectId, gen)) return model.campaignLoadState(projectId);
        const status = error.status === 403 ? 'denied' : error.status === 404 ? 'missing' : error.status === 429 ? 'rate_limited' : 'failed';
        model.setCampaignState(projectId, status, { error, at: now() });
        emit('campaigns', projectId);
      } finally {
        if (controllers.get(projectId) === controller) controllers.delete(projectId);
      }
      return model.campaignLoadState(projectId);
    })();
  }

  const store = {
    model,
    stats: () => ({ ...stats, inflight: inflight.size, queued: queue.length }),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },

    /** Set the scope, then load every open task with one bulk request. */
    async hydrate(projects, layout = null, { signal = null } = {}) {
      model.setProjects(projects, layout);
      emit('scope');
      const [meta] = await Promise.all([
        store.loadTasks({ signal }),
        store.loadCompletedTasks({ signal }),
      ]);
      return meta;
    },

    recordCompletedTask(payload) {
      const task = model.recordCompletedTask(payload);
      if (task) emit('tasks', id(payload?.projectId));
      return task;
    },

    isCompletedLoaded() { return completedLoaded; },
    async loadCompletedTasks({ limit = 15, signal = null } = {}) {
      try {
        const response = await request(`/api/completed-tasks?limit=${encodeURIComponent(limit)}`, signal);
        const byProject = await response.json();
        if (byProject && typeof byProject === 'object' && !Array.isArray(byProject)) {
          completedLoaded = true;
          if (model.ingestCompletedTasks(byProject)) emit('completed-tasks');
          return true;
        }
        return false;
      } catch {
        return false;
      }
    },

    /** Move to a new scope without refetching what stays in it. */
    setScope(projects, layout = null) {
      const next = new Set(listOf(projects).map(p => id(p?.id)));
      const left = model.projects.some(p => !next.has(id(p.id)));
      if (left) store.revokeScope(model.projects.map(p => id(p.id)).filter(p => next.has(p)));
      model.setProjects(projects, layout);
      if (left) emit('scope');
    },

    detail(projectId, taskId) { return details.get(standaloneKey(projectId, taskId)) ?? null; },

    /** Fetch one task with its subtasks. The newest request for a task wins; the last good copy survives a transient failure. */
    async loadDetail(projectId, taskId) {
      projectId = id(projectId);
      if (!scoped(projectId)) return null;
      const key = standaloneKey(projectId, taskId);
      const seq = ++detailSeq;
      const previous = details.get(key);
      const put = (entry) => {
        if (details.get(key)?.seq !== seq || !scoped(projectId)) return;
        details.set(key, { projectId, seq, ...entry });
        emit('detail', projectId);
      };
      details.set(key, { ...previous, projectId, seq, status: 'loading' });
      emit('detail', projectId);
      try {
        const task = await (await request(detailPath(projectId, taskId))).json();
        if (task && (task.status === 'done' || task.status === 'completed')) {
          model.recordCompletedTask({ ...task, projectId });
        }
        put({ status: 'ready', task, subtasks: listOf(task?.subtasks), at: now() });
      } catch (error) {
        const status = error.status === 403 ? 'denied' : error.status === 404 ? 'missing' : 'failed';
        put(status === 'failed' ? { ...previous, status } : { status });
      }
      return store.detail(projectId, taskId);
    },

    async loadTasks({ signal = null } = {}) {
      const gen = ++taskGeneration;
      taskController?.abort();
      const controller = new AbortController();
      taskController = controller;
      const abortOuter = () => controller.abort();
      signal?.addEventListener('abort', abortOuter, { once: true });
      stats.taskRequests++;
      try {
        const response = await request(tasksPath, controller.signal);
        const byProject = await response.json();
        if (gen !== taskGeneration || controller.signal.aborted) return model.tasksMeta;
        const header = (name) => response.headers.get(name);
        model.ingestTasks(byProject, {
          total: header('X-Tasks-Total'), returned: header('X-Tasks-Returned'),
          truncated: header('X-Tasks-Truncated'), limit: header('X-Tasks-Limit'), now: now(),
        });
        emit('tasks');
      } catch (error) {
        // Keep the last permitted list; it is marked stale with a timestamp, never blanked.
        if (!(controller.signal.aborted || isAbort(error)) && gen === taskGeneration) {
          model.markTasksStale(error);
          emit('tasks');
        }
      } finally {
        signal?.removeEventListener('abort', abortOuter);
        if (taskController === controller) taskController = null;
      }
      return model.tasksMeta;
    },

    /**
     * Campaign list for one project. Resolves at once when fresh, joins the
     * request already in flight, otherwise queues one. `visible` jumps the queue.
     */
    ensureCampaigns(projectId, { visible = false, force = false, signal = null } = {}) {
      projectId = id(projectId);
      if (!scoped(projectId)) return Promise.resolve({ status: 'out-of-scope', at: null, error: null, stale: false });
      const running = inflight.get(projectId);
      if (running) {
        // Already asked for: join it, and let a visible branch overtake the queue.
        if (visible) {
          const queued = pending.get(projectId);
          if (queued) { const at = queue.indexOf(queued); if (at > 0) { queue.splice(at, 1); queue.unshift(queued); } }
        }
        return running;
      }
      const state = model.campaignLoadState(projectId);
      if (!force && (state.status === 'ready' || state.status === 'denied')) return Promise.resolve(state);
      if (signal?.aborted) return Promise.resolve(state);
      const gen = (generation.get(projectId) ?? 0) + 1;
      generation.set(projectId, gen);
      const controller = new AbortController();
      controllers.set(projectId, controller);
      const abortOuter = () => controller.abort();
      signal?.addEventListener('abort', abortOuter, { once: true });
      let promise;
      let settled = false;
      const cleanupListener = () => { signal?.removeEventListener('abort', abortOuter); };
      const job = () => { cleanupListener(); return run(projectId, gen, controller); };
      promise = new Promise(resolve => {
        const settle = (value) => {
          if (settled) return;
          settled = true;
          cleanupListener();
          resolve(value);
        };
        // The queued function hands the run promise back to pump(), which tracks it.
        const queued = () => {
          pending.delete(projectId);
          const runningPromise = job();
          runningPromise.finally(() => { if (inflight.get(projectId) === promise) inflight.delete(projectId); });
          settle(runningPromise);
          return runningPromise;
        };
        queued.cancel = () => {
          if (controllers.get(projectId) === controller) controllers.delete(projectId);
          if (inflight.get(projectId) === promise) inflight.delete(projectId);
          controller.abort();
          settle(model.campaignLoadState(projectId));
        };
        pending.set(projectId, queued);
        if (visible) queue.unshift(queued); else queue.push(queued);
        pump();
      });
      inflight.set(projectId, promise);
      return promise;
    },

    /**
     * Load campaign lists for the Work scope: one project when `projectId` is
     * given, otherwise every non-sealed project in scope (active projects first).
     * Coalesces with in-flight requests; `force` refreshes lists that already loaded.
     */
    hydrateCampaigns({ projectId = '', force = false } = {}) {
      const pid = id(projectId);
      const targets = pid
        ? (model.inScope(pid) && !model.isSealed(pid) ? [pid] : [])
        : model.projects
          .filter(p => p && p.id != null && !p.sealed && !model.isSealed(p.id))
          .map(p => id(p.id))
          .sort((a, b) => (model.projectState(b) === 'active') - (model.projectState(a) === 'active'));
      if (!targets.length) return Promise.resolve([]);
      return Promise.all(targets.map(target => {
        if (force && model.campaignLoadState(target).status !== 'empty') store.invalidate(target);
        return store.ensureCampaigns(target, { force, visible: target === pid });
      }));
    },

    /** Abort the project's request and forget freshness; the next ensureCampaigns() refetches. */
    invalidate(projectId) {
      projectId = id(projectId);
      controllers.get(projectId)?.abort();
      controllers.delete(projectId);
      inflight.delete(projectId);
      const queued = pending.get(projectId);
      if (queued) { const at = queue.indexOf(queued); if (at >= 0) queue.splice(at, 1); pending.delete(projectId); }
      generation.set(projectId, (generation.get(projectId) ?? 0) + 1);
      const state = model.campaignLoadState(projectId);
      if (state.status === 'ready') model.setCampaignState(projectId, 'stale', { at: state.at });
      queued?.cancel?.();
    },

    /** Coalesce a burst of WS/poll signals for one project into a single refresh. */
    touchCampaigns(projectId) {
      projectId = id(projectId);
      if (!scoped(projectId) || touched.has(projectId)) return;
      touched.set(projectId, setTimeout(() => {
        touched.delete(projectId);
        if (scoped(projectId)) store.ensureCampaigns(projectId, { force: true }).catch(() => {});
      }, 0));
    },

    /** Scoped task summary for one project: reconciles a truncated bulk figure. */
    async reconcileProject(projectId, { signal = null } = {}) {
      projectId = id(projectId);
      if (!scoped(projectId)) return null;
      stats.summaryRequests++;
      const response = await request(summaryPath(projectId), signal);
      const data = await response.json();
      if (!scoped(projectId)) return null;
      model.ingestProjectTasks(projectId, Array.isArray(data) ? data : listOf(data?.tasks));
      emit('tasks', projectId);
      return model.rollup(projectId);
    },

    /**
     * Narrow the scope to `allowedIds` (null or empty = nothing). Data for
     * every other project is dropped at once and its requests aborted; a late
     * response is discarded.
     */
    revokeScope(allowedIds = null) {
      const allowed = new Set(listOf(allowedIds).map(id));
      const projects = model.projects.filter(p => allowed.has(id(p.id)));
      const dropped = new Set();
      for (const projectId of controllers.keys()) if (!allowed.has(projectId)) dropped.add(projectId);
      for (const projectId of pending.keys()) if (!allowed.has(projectId)) dropped.add(projectId);
      for (const projectId of dropped) {
        controllers.get(projectId)?.abort();
        controllers.delete(projectId);
        inflight.delete(projectId);
        const queued = pending.get(projectId);
        if (queued) { const at = queue.indexOf(queued); if (at >= 0) queue.splice(at, 1); pending.delete(projectId); }
        generation.set(projectId, (generation.get(projectId) ?? 0) + 1);
        queued?.cancel?.();
      }
      for (const [key, entry] of [...details]) if (!allowed.has(entry.projectId)) details.delete(key);
      model.setProjects(projects, allowed.size ? model.layout : null);
      if (!allowed.size) { taskController?.abort(); taskGeneration++; }
      emit('scope');
    },

    abortAll() {
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      inflight.clear();
      const cancelled = [...pending.values()];
      queue.length = 0;
      pending.clear();
      for (const timer of touched.values()) clearTimeout(timer);
      touched.clear();
      for (const projectId of [...generation.keys()]) {
        generation.set(projectId, (generation.get(projectId) ?? 0) + 1);
      }
      for (const queued of cancelled) queued?.cancel?.();
      taskController?.abort();
      taskGeneration++;
    },
  };
  return store;
}

// Browser exposure: the tree, task list, campaign list and shell navigation all import from here.
if (typeof window !== 'undefined') {
  window.SynapseWorkspaceModel = {
    FINISHED_TASK_STATUSES, TERMINAL_CAMPAIGN_STATUSES, RUNNING_TASK_STATUSES,
    taskKey, campaignKey, standaloneKey, parseKey,
    milestoneTaskIds, isGate, isMilestoneBoundaryHeld, milestoneBoundaryGate, MILESTONE_RECONCILE_STATUSES,
    isFinishedTask, isTaskPaused, isTaskFailed, isTaskAwaitingOperator,
    isTaskDismissed, isCampaignFailed, isCampaignFailureAcknowledged, isCampaignDead,
    campaignSignoffKind, decisionKindText, campaignSignoffPresentation,
    countLabel, formatScope, milestoneProgress, milestoneBlockers,
    createWorkspaceModel, createWorkspaceStore,
  };
  // The one store the tree, both lists and the Work view read. Two campaign
  // requests at a time keeps start-up under the shared per-token rate limit.
  let shared = null;
  Object.defineProperty(window.SynapseWorkspaceModel, 'store', { get: () => (shared ??= createWorkspaceStore({
    concurrency: 2,
    fetchImpl: (path, options) => window.SynapseWebSocket.authFetch(path, options),
  })) });
}
