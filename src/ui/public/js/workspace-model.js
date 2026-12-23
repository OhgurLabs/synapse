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
 *              awaiting_approval without a gate + recovery verdicts + failed
 *              campaigns (one each) + failed tasks (once per scoped key),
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
 *   milestoneTaskIds, isGate, isFinishedTask, isTaskPaused, isTaskFailed,
 *   isTaskDismissed, isCampaignFailed, isCampaignFailureAcknowledged, isCampaignDead,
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
  const out = [];
  const seen = new Set();
  for (const list of [milestone?.tasks, milestone?.taskIds]) {
    for (const ref of listOf(list)) {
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
  const milestones = listOf(campaign?.milestones);
  const completed = milestones.filter(m => m?.status === 'completed').length;
  const skipped = milestones.filter(m => m?.status === 'skipped').length;
  const total = milestones.length;
  // No milestones: the server's own figure, never an inference.
  const pct = total > 0 ? Math.round((completed / total) * 100) : Math.max(0, Math.min(100, Number(campaign?.percentComplete) || 0));
  return { completed, skipped, total, pct };
}

/** Ids in `blockedBy` whose predecessor is neither completed nor skipped (src/campaigns.js:3285). */
export function milestoneBlockers(campaign, milestone) {
  const byId = new Map(listOf(campaign?.milestones).map(m => [m?.id, m?.status]));
  return listOf(milestone?.blockedBy).filter(depId => byId.get(depId) !== 'completed' && byId.get(depId) !== 'skipped');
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
    running: 0, paused: 0, failedTasks: 0, failedCampaigns: 0,
    dismissedTasks: 0, dismissedCampaigns: 0,
    gates: 0, awaitingApproval: 0, approval: 0, recovery: 0, blocked: 0,
    attention: 0, history: 0, exceptions: 0,
    decisions: [],
  };
}

function taskNode(key, entry, exceptionKeys) {
  return {
    key, task: entry.task, projectId: entry.projectId, campaignId: entry.campaignId,
    open: !isFinishedTask(entry.task),
    paused: isTaskPaused(entry.task), failed: isTaskFailed(entry.task),
    dismissed: isTaskDismissed(entry.task),
    running: RUNNING_TASK_STATUSES.has(entry.task.status),
    underTerminal: exceptionKeys.has(key),
  };
}

function campaignNode(campaign, projectId, tasks, exceptionKeys, projectState = 'active') {
  const dead = isCampaignDead(campaign, projectState);
  const milestones = listOf(campaign.milestones).map(m => {
    const taskIds = milestoneTaskIds(m);
    const at = (tid) => tasks.get(taskKey(projectId, campaign.id, tid));
    return {
      milestone: m, taskIds,
      resolved: taskIds.map(at).filter(Boolean).map(e => taskNode(taskKey(projectId, campaign.id, e.task.id), e, exceptionKeys)),
      // Referenced but not in the open list: an id only, never a title borrowed from elsewhere.
      unavailable: taskIds.filter(tid => !tasks.has(taskKey(projectId, campaign.id, tid))),
      blockers: milestoneBlockers(campaign, m),
      boundaryHeld: isMilestoneBoundaryHeld(m),
      gate: isGate(m),
      // A dead campaign's waiting milestone is a record of what was pending, never a decision.
      liveGate: isGate(m) && !dead,
    };
  });
  const node = {
    key: campaignKey(projectId, campaign.id), id: campaign.id, projectId, campaign,
    title: campaignTitle(campaign), status: campaign.status,
    open: !TERMINAL_CAMPAIGN_STATUSES.has(campaign.status),
    gates: milestones.filter(m => m.liveGate).map(m => m.milestone),
    dead,
    failureAcknowledged: isCampaignFailureAcknowledged(campaign),
    recovery: campaign.recoveryStatus === 'needs_review' || campaign.status === 'needs_review',
    progress: milestoneProgress(campaign),
    milestones, tasks: [],
  };
  for (const [key, entry] of tasks) {
    if (entry.projectId === projectId && entry.campaignId === campaign.id && !isFinishedTask(entry.task)) {
      node.tasks.push(taskNode(key, entry, exceptionKeys));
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

  const model = {
    get projects() { return projectOrder.map(projectId => projects.get(projectId)); },
    get layout() { return layout; },
    inScope,
    get taskCount() { return tasks.size; },
    get campaignCount() { return campaigns.size; },
    campaignsOf(projectId) { return [...campaigns.values()].filter(e => e.projectId === id(projectId)).map(e => e.campaign); },
    /** { projectId: [campaign…] } for every project whose list has loaded. */
    campaignsByProject() {
      return Object.fromEntries(projectOrder.filter(p => campaignState.has(p)).map(p => [p, this.campaignsOf(p)]));
    },
    /** { projectId: [task…] } for every project in scope that has tasks. */
    tasksByProject() {
      const out = {};
      for (const entry of tasks.values()) (out[entry.projectId] ??= []).push(entry.task);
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
          tasks.set(key, { task, projectId, campaignId });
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
      completedTasks.set(key, { task, projectId, campaignId });
      trimCompleted(projectId);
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
          completedTasks.set(taskKey(projectId, campaignId, task.id), { task, projectId, campaignId });
        }
        trimCompleted(projectId);
      }
      const after = [...completedTasks.entries()].map(([k, v]) => `${k}:${v.task?.status}:${v.task?.completedAt || ''}`).join('|');
      return before !== after;
    },

    completedTasksByProject() {
      const out = {};
      for (const entry of completedTasks.values()) (out[entry.projectId] ??= []).push(entry.task);
      for (const list of Object.values(out)) list.sort((a, b) => completedTs(b).localeCompare(completedTs(a)));
      return out;
    },

    /** Replace one project's tasks from a scoped summary; clears that project's lower-bound flag. */
    ingestProjectTasks(projectId, list) {
      if (!inScope(projectId) || !Array.isArray(list)) return;
      this.ingestTasks({ [projectId]: list }, { total: taskState.total, returned: taskState.returned, truncated: taskState.truncated, limit: taskState.limit, now: taskState.fetchedAt });
      taskState.lowerBound.delete(projectId);
    },

    markTasksStale(error = null) { taskState.stale = true; taskState.error = error; },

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
        campaigns.set(campaignKey(projectId, campaign.id), { campaign, projectId });
      }
      campaignState.set(projectId, { status: 'ready', at, error: null, stale: false });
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
    },

    campaignLoadState(projectId) { return campaignState.get(projectId) ?? { status: 'empty', at: null, error: null, stale: false }; },

    // ── derived ──
    /** Scoped keys of every open task that sits under a terminal campaign. */
    exceptions() {
      const out = [];
      for (const [key, entry] of tasks) {
        if (isFinishedTask(entry.task) || !entry.campaignId) continue;
        const parent = campaigns.get(campaignKey(entry.projectId, entry.campaignId));
        if (parent && TERMINAL_CAMPAIGN_STATUSES.has(parent.campaign.status)) out.push(key);
      }
      return out;
    },

    /** Rollup of the whole scope, one project id, or a list of project ids. */
    rollup(scope = null) {
      const scopeList = scope == null ? projectOrder : (Array.isArray(scope) ? scope : [scope]).map(id).filter(inScope);
      const total = emptyRollup();
      const exceptionKeys = new Set(this.exceptions());
      for (const [key, entry] of tasks) {
        if (!scopeList.includes(entry.projectId) || isFinishedTask(entry.task)) continue;
        const projectActive = this.projectState(entry.projectId) === 'active';
        total.openTasks++;
        if (RUNNING_TASK_STATUSES.has(entry.task.status)) total.running++;
        if (isTaskPaused(entry.task)) total.paused++;
        const label = entry.task.title || entry.task.id;
        if (projectActive && isTaskFailed(entry.task)) {
          if (isTaskDismissed(entry.task)) total.dismissedTasks++;
          else { total.failedTasks++; total.decisions.push({ kind: 'failed-task', key, label }); }
        }
        if (exceptionKeys.has(key)) {
          total.exceptions++;
          if (projectActive) total.decisions.push({ kind: 'exception', key, label });
        }
      }
      total.openTasksLowerBound = taskState.truncated && scopeList.some(p => taskState.lowerBound.has(p));
      for (const [key, entry] of campaigns) {
        if (!scopeList.includes(entry.projectId)) continue;
        const c = entry.campaign;
        const state = this.projectState(entry.projectId);
        const projectActive = state === 'active';
        const dead = isCampaignDead(c, state);
        if (TERMINAL_CAMPAIGN_STATUSES.has(c.status)) { total.history++; continue; }
        total.openCampaigns++;
        // Only active, non-dead campaigns/projects can have live decisions (gates, approvals, recovery, failures).
        const gates = !projectActive || dead ? [] : listOf(c.milestones).filter(isGate);
        const recovery = projectActive && !dead && (c.recoveryStatus === 'needs_review' || c.status === 'needs_review');
        const awaiting = projectActive && !dead && c.status === 'awaiting_approval' && gates.length === 0;
        total.gates += gates.length;
        for (const gate of gates) total.decisions.push({ kind: 'gate', key, milestoneId: gate.id, label: `${campaignTitle(c)} › ${gate.title}` });
        if (awaiting) { total.awaitingApproval++; total.decisions.push({ kind: 'awaiting', key, label: campaignTitle(c) }); }
        if (recovery) { total.recovery++; total.decisions.push({ kind: 'recovery', key, label: campaignTitle(c) }); }
        if (projectActive && isCampaignFailed(c)) {
          if (isCampaignFailureAcknowledged(c)) total.dismissedCampaigns++;
          else { total.failedCampaigns++; total.decisions.push({ kind: 'failed-campaign', key, label: campaignTitle(c) }); }
        }
        for (const m of listOf(c.milestones)) if (milestoneBlockers(c, m).length) total.blocked++;
      }
      total.approval = total.gates + total.awaitingApproval;
      total.attention = total.gates + total.awaitingApproval + total.recovery + total.failedCampaigns + total.failedTasks;
      return total;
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
      const exceptionKeys = new Set(this.exceptions());
      return {
        projects: projectOrder.map(projectId => {
          const campaignNodes = [...campaigns.values()].filter(e => e.projectId === projectId)
            .map(e => campaignNode(e.campaign, projectId, tasks, exceptionKeys, this.projectState(projectId)));
          const loaded = new Set(campaignNodes.map(n => n.id));
          const standalone = [];
          const unresolved = new Map();
          for (const [key, entry] of tasks) {
            if (entry.projectId !== projectId || isFinishedTask(entry.task)) continue;
            if (!entry.campaignId) { standalone.push(taskNode(key, entry, exceptionKeys)); continue; }
            if (loaded.has(entry.campaignId)) continue;
            if (!unresolved.has(entry.campaignId)) unresolved.set(entry.campaignId, []);
            unresolved.get(entry.campaignId).push(taskNode(key, entry, exceptionKeys));
          }
          const completed = [...completedTasks.values()]
            .filter(entry => entry.projectId === projectId)
            .sort((a, b) => completedTs(b.task).localeCompare(completedTs(a.task)))
            .map(entry => ({
              key: taskKey(projectId, entry.campaignId, entry.task.id),
              task: entry.task,
              projectId,
              campaignId: entry.campaignId,
              open: false, paused: false, failed: false, dismissed: false, running: false, underTerminal: false,
            }));
          return {
            id: projectId, project: projects.get(projectId), state: this.projectState(projectId),
            sealed: this.isSealed(projectId), campaignState: this.campaignLoadState(projectId),
            campaigns: campaignNodes.filter(n => n.open),
            history: campaignNodes.filter(n => !n.open),
            completedTasks: completed,
            // Title stays null until that campaign's project list is loaded: never guess across projects.
            unresolved: [...unresolved].map(([campaignId, list]) => ({ campaignId, title: null, tasks: list })),
            standalone,
            exceptions: [...exceptionKeys].filter(k => tasks.get(k)?.projectId === projectId).map(k => taskNode(k, tasks.get(k), exceptionKeys)),
            rollup: this.rollup(projectId),
          };
        }),
        totals: this.rollup(),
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
      const gen = (generation.get(projectId) ?? 0) + 1;
      generation.set(projectId, gen);
      const controller = new AbortController();
      controllers.set(projectId, controller);
      const abortOuter = () => controller.abort();
      signal?.addEventListener('abort', abortOuter, { once: true });
      let promise;
      const job = () => { signal?.removeEventListener('abort', abortOuter); return run(projectId, gen, controller); };
      promise = new Promise(resolve => {
        // The queued function hands the run promise back to pump(), which tracks it.
        const queued = () => {
          pending.delete(projectId);
          const running = job();
          running.finally(() => { if (inflight.get(projectId) === promise) inflight.delete(projectId); });
          resolve(running);
          return running;
        };
        pending.set(projectId, queued);
        if (visible) queue.unshift(queued); else queue.push(queued);
        pump();
      });
      inflight.set(projectId, promise);
      return promise;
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
      for (const projectId of [...controllers.keys()]) {
        if (allowed.has(projectId)) continue;
        controllers.get(projectId).abort();
        controllers.delete(projectId);
        inflight.delete(projectId);
        const queued = pending.get(projectId);
        if (queued) { const at = queue.indexOf(queued); if (at >= 0) queue.splice(at, 1); pending.delete(projectId); }
        generation.set(projectId, (generation.get(projectId) ?? 0) + 1);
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
      queue.length = 0;
      pending.clear();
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
    isFinishedTask, isTaskPaused, isTaskFailed,
    isTaskDismissed, isCampaignFailed, isCampaignFailureAcknowledged, isCampaignDead,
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
