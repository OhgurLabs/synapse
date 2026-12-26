/**
 * @module workspace-branch.js
 * @domain Workspace Tree — the rows under a project
 * @description Turns one project of the shared read model into tree row specs:
 *   Campaigns → gates / tasks → subtasks, work under finished campaigns,
 *   standalone tasks and history. project-tree.js mounts the specs; nothing
 *   here touches layout, disclosure storage or the network directly.
 *
 *   spec: { key, kind, label, fp, className?, dataset?, expandable?, open?,
 *           focusable?, selected?, current?, paint(row), activate?(), actions?(),
 *           children?(), onExpand?() }
 *   `fp` must hold everything paint() reads.
 */
import { element, put } from './project-tree.js';
import { milestoneBlockers } from './workspace-model.js';

const enc = encodeURIComponent;
export const campaignNodeKey = (projectId, campaignId) => `campaign:${enc(projectId)}/${enc(campaignId)}`;
export const taskNodeKey = (projectId, campaignId, taskId) => `task:${enc(projectId)}/${campaignId ? enc(campaignId) : ''}/${enc(taskId)}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Shape + word for every status, so state never depends on colour.
const TASK_STATE = {
  executing: ['▶', 'Running'], daemon: ['▶', 'Running'], planning: ['…', 'Planning'], reviewing: ['◇', 'Review'], queued: ['·', 'Queued'],
  sleeping: ['z', 'Sleeping'], paused: ['‖', 'Paused'], failed: ['✕', 'Failed'],
  done: ['✓', 'Done'], completed: ['✓', 'Done'], cancelled: ['–', 'Cancelled'], pending: ['·', 'Pending'],
};
export function taskState(task) {
  if (task.paused === true || task.daemon?.paused === true) return { status: 'paused', glyph: '‖', word: 'Paused' };
  const [glyph, word] = TASK_STATE[task.status] || ['·', String(task.status || 'Unknown')];
  return { status: task.status || 'unknown', glyph, word };
}

const CAMPAIGN_WORD = { active: 'Active', paused: 'Paused', failed: 'Failed', awaiting_approval: 'Awaiting approval', completed: 'Completed', retired: 'Retired' };
export const campaignWord = status => CAMPAIGN_WORD[status] || String(status || 'Unknown').replaceAll('_', ' ');

/** "1 gate · 2 failed · 1 to review" — the decisions inside a rollup, spelled out. */
export function decisionText(r) {
  const failed = r.failedTasks + r.failedCampaigns;
  return [r.gates && plural(r.gates, 'gate'), r.awaitingApproval && `${r.awaitingApproval} to approve`,
    failed && `${failed} failed`, r.recovery && `${r.recovery} to review`].filter(Boolean).join(' · ');
}

/** Gate first, then recovery / approval, failure, running work, everything else. */
export function campaignRank(node) {
  if (node.gates.length || node.status === 'awaiting_approval') return 0;
  if (node.recovery) return 1;
  if (node.status === 'failed' || node.tasks.some(t => t.failed)) return 2;
  if (node.status === 'active') return 3;
  return 4;
}
const TASK_RANK = { failed: 0, reviewing: 1, executing: 2, planning: 3, daemon: 3, queued: 4, sleeping: 5, paused: 5 };
const byRank = rank => (a, b) => rank(a) - rank(b);

export function paintTask(row, task) {
  const state = taskState(task);
  const total = task.subtaskCount ?? task.subtasks?.length ?? 0;
  const done = task.subtasksDone ?? (task.subtasks || []).filter(s => s.status === 'done').length;
  row.classList.add('is-' + state.status);
  row.title = [task.title || 'Untitled', state.word, task.assignee && `Owner ${task.assignee}`, task.error].filter(Boolean).join(' · ');
  row.append(element('span', { class: 'tree-glyph', 'aria-hidden': 'true', text: state.glyph }),
    element('span', { class: 'project-node-label', text: task.title || 'Untitled' }),
    element('span', { class: 'tree-meta', text: `${total ? `${done}/${total} · ` : ''}${state.word}` }));
}

function taskSpec(node, ctx, { keyPrefix = '' } = {}) {
  const { task, projectId, campaignId } = node;
  const total = task.subtaskCount ?? task.subtasks?.length ?? 0;
  const detail = ctx.detail(projectId, task.id);
  const baseKey = taskNodeKey(projectId, campaignId, task.id);
  return {
    key: keyPrefix ? `${keyPrefix}${baseKey}` : baseKey, kind: 'task', label: task.title || 'Untitled',
    fp: [task.title, task.status, task.paused, task.daemon?.paused, task.assignee, task.error, total, task.subtasksDone],
    dataset: { project: projectId, taskId: task.id, campaignId: campaignId || '' },
    expandable: total > 0,
    paint: row => paintTask(row, task),
    activate: () => ctx.openTask(projectId, task.id),
    onExpand: () => ctx.loadDetail(projectId, task.id),
    actions: () => [
      { label: 'Open task', run: () => ctx.openTask(projectId, task.id) },
      ...(task.type === 'daemon' && task.status !== 'failed' ? [task.daemon?.paused
        ? { label: 'Resume task', run: () => ctx.taskAction(projectId, task.id, 'resume') }
        : { label: 'Pause task', run: () => ctx.taskAction(projectId, task.id, 'pause') }] : []),
    ],
    children: () => subtaskSpecs(node, detail, ctx),
  };
}

function subtaskSpecs({ task, projectId, campaignId }, detail, ctx) {
  const base = taskNodeKey(projectId, campaignId, task.id);
  if (detail?.subtasks) {
    return detail.subtasks.map((subtask, index) => {
      const label = subtask.title || subtask.text || subtask.description || `Subtask ${index + 1}`;
      const state = taskState(subtask);
      return {
        key: `sub${base}/${enc(subtask.id ?? index)}`, kind: 'subtask', label, fp: [label, subtask.status, subtask.assignee],
        paint: row => {
          row.classList.add('is-' + state.status);
          row.title = label;
          row.append(element('span', { class: 'tree-glyph', 'aria-hidden': 'true', text: state.glyph }), element('span', { class: 'project-node-label', text: label }),
            element('span', { class: 'tree-meta', text: [state.word, subtask.assignee].filter(Boolean).join(' · ') }));
        },
        activate: () => ctx.openTask(projectId, task.id),
      };
    });
  }
  const failed = detail && detail.status !== 'loading';
  return [noteSpec(`note:${base}`, !failed ? 'Loading subtasks…'
    : detail.status === 'denied' ? 'You no longer have access to this task.'
    : detail.status === 'missing' ? 'This task no longer exists.' : 'Subtasks did not load.',
  failed && detail.status === 'failed' ? { label: 'Retry', run: () => ctx.loadDetail(projectId, task.id, true) } : null)];
}

function noteSpec(key, text, action = null) {
  return {
    key, kind: 'note', label: text, fp: [text, action?.label],
    paint: row => put(row, element('span', { class: 'project-node-label', text }), action ? element('span', { class: 'tree-meta tree-link', text: action.label }) : null),
    activate: action?.run,
  };
}

export function paintCampaign(row, node) {
  const { campaign, progress } = node;
  const word = campaignWord(node.status);
  const flags = decisionText({ gates: node.gates.length, awaitingApproval: node.status === 'awaiting_approval' && !node.gates.length ? 1 : 0,
    failedTasks: node.tasks.filter(t => t.failed).length, failedCampaigns: 0, recovery: node.recovery ? 1 : 0 });
  const priority = campaign.priority && campaign.priority !== 'normal' ? campaign.priority : null;
  row.title = [node.title, word, `${progress.completed}/${progress.total} milestones`, flags].filter(Boolean).join(' · ');
  const fill = element('div', { class: 'camp-progress-fill' });
  fill.style.width = progress.pct + '%';
  row.append(element('div', { class: 'tree-card' },
    element('div', { class: 'camp-title' },
      element('span', { class: 'camp-name project-node-label', text: node.title })),
    element('div', { class: 'camp-pills' },
      priority && element('span', { class: 'camp-status priority-badge', text: priority }),
      element('span', { class: `camp-status ${node.status}`, text: word })),
    element('div', { class: 'camp-progress' }, fill),
    element('div', { class: 'camp-meta' },
      element('span', { text: `${progress.completed}/${progress.total} milestones${progress.skipped ? ` · ${progress.skipped} skipped` : ''}` }),
      flags && element('span', { class: 'tree-decisions', text: flags }))));
}

const campaignFp = node => [node.title, node.status, node.campaign.priority, node.progress, node.gates.length, node.recovery, node.tasks.filter(t => t.failed).length];

export function campaignSpec(node, ctx) {
  const { projectId, id } = node;
  const open = () => { ctx.selectCampaign(projectId, id); ctx.openCampaign(projectId, id); };
  return {
    key: campaignNodeKey(projectId, id), kind: 'campaign', label: node.title, fp: campaignFp(node),
    dataset: { project: projectId, campaignId: id }, expandable: true, open: ctx.defaultCampaign(projectId) === id, focusable: true,
    project: { key: 'project:' + projectId, label: ctx.projectLabel(projectId) }, selected: ctx.isSelected(projectId, id),
    paint: row => paintCampaign(row, node),
    activate: open,
    actions: () => [
      { label: 'Open campaign', run: open },
      { label: 'Show in Work', run: () => ctx.showWork(projectId, id) },
      ...(node.status === 'active' ? [{ label: 'Pause campaign', run: () => ctx.campaignAction('pauseCampaign', projectId, id) }] : []),
      // Recovery has consequences to read first: its Resume lives in the campaign detail.
      ...(node.status === 'paused' && !node.recovery ? [{ label: 'Resume campaign', run: () => ctx.campaignAction('resumeCampaign', projectId, id) }] : []),
      ...(ctx.canRetire(node.status) ? [{ label: 'Retire campaign…', run: () => ctx.campaignAction('retireCampaign', projectId, id, node.title) }] : []),
    ],
    children: () => campaignChildren(node, ctx),
  };
}

function campaignChildren(node, ctx) {
  const { projectId, id } = node;
  const gates = node.gates.map(milestone => ({
    key: `gate:${enc(projectId)}/${enc(id)}/${enc(milestone.id)}`, kind: 'gate', label: `${milestone.title}, approval needed`, fp: [milestone.title],
    paint: row => row.append(element('span', { class: 'tree-glyph', 'aria-hidden': 'true', text: '◆' }), element('span', { class: 'project-node-label', text: milestone.title }),
      element('span', { class: 'tree-meta', text: 'Needs approval' })),
    activate: () => ctx.openCampaign(projectId, id),
  }));
  const tasks = [...node.tasks].sort(byRank(t => TASK_RANK[t.task.status] ?? 6)).map(t => taskSpec(t, ctx));
  const completedById = new Map((ctx.completedTasksOf?.(projectId) || [])
    .filter(c => c.campaignId === id)
    .map(c => [c.task.id, c]));
  const completedInCampaign = [...completedById.values()].map(c => taskSpec(c, ctx));
  // A referenced id that is not in the open list AND not in known completed tasks
  // is genuinely unavailable: counted, never given a title.
  const absent = new Set(node.milestones.flatMap(m => m.unavailable).filter(tid => !completedById.has(tid))).size;
  const waiting = node.milestones.filter(m => m.milestone.status === 'pending' && milestoneBlockers(node.campaign, m.milestone).length).length;
  const rest = [absent && `${plural(absent, 'task')} finished or unavailable`, waiting && `${plural(waiting, 'milestone')} waiting on earlier work`].filter(Boolean).join(' · ');
  const out = [...gates, ...tasks, ...completedInCampaign];
  if (!tasks.length && !completedInCampaign.length && !(node.progress.total === 0 && node.progress.completed === 0)) out.push(noteSpec(`note:tasks:${enc(projectId)}/${enc(id)}`, 'No open tasks'));
  if (rest) out.push(noteSpec(`note:rest:${enc(projectId)}/${enc(id)}`, rest));
  return out;
}

export function groupSpec(key, label, count, children, extra = {}) {
  return {
    key, kind: 'group', label, fp: [label, count, extra.meta], expandable: true, ...extra,
    paint: row => put(row, element('span', { class: 'project-node-label', text: `${label} (${count})` }), extra.meta ? element('span', { class: 'tree-meta', text: extra.meta }) : null),
    children,
  };
}

const LOAD_NOTE = { denied: 'You do not have access to these campaigns.', missing: 'This project no longer exists on the server.',
  rate_limited: 'Campaigns are rate limited.', failed: 'Campaigns did not load.' };

/** Everything under a project row except its channels. */
export function projectWork(node, ctx) {
  const { id: projectId, campaignState: load } = node;
  if (node.sealed) return [];
  const p = enc(projectId);
  const out = [];
  if (LOAD_NOTE[load.status]) {
    const kept = load.stale && load.at ? ` Showing the last list.` : '';
    out.push(noteSpec(`note:load:${p}`, LOAD_NOTE[load.status] + kept, load.status === 'denied' ? null : { label: 'Retry', run: () => ctx.reload(projectId) }));
  } else if (load.status === 'empty') out.push(noteSpec(`note:load:${p}`, 'Loading campaigns…'));
  out.push(...[...node.campaigns].sort(byRank(campaignRank)).map(c => campaignSpec(c, ctx)));
  if (load.status === 'ready' && !node.campaigns.length && !node.standalone.length && !node.exceptions.length) out.push(noteSpec(`note:none:${p}`, 'No open work'));
  if (node.exceptions.length) {
    out.push(groupSpec(`exceptions:${p}`, 'Open work in finished campaigns', node.exceptions.length, () => node.exceptions.map(t => taskSpec(t, ctx)), { open: false }));
  }
  if (load.status !== 'empty') {
    // A list that failed or is stale may still contain the campaign: do not call it unavailable.
    const pending = load.status === 'stale' || load.status === 'failed' || load.status === 'rate_limited';
    const title = pending ? 'Campaigns not loaded' : 'Campaign unavailable';
    for (const orphan of node.unresolved) {
      out.push(groupSpec(`unresolved:${p}/${enc(orphan.campaignId)}`, title, orphan.tasks.length, () => orphan.tasks.map(t => taskSpec(t, ctx))));
    }
  }
  if (node.standalone.length) out.push(groupSpec(`standalone:${p}`, 'Standalone', node.standalone.length, () => node.standalone.map(t => taskSpec(t, ctx))));
  if (node.completedTasks?.length) {
    out.push(groupSpec(`completed:${p}`, 'Completed', node.completedTasks.length, () => node.completedTasks.map(t => taskSpec(t, ctx, { keyPrefix: 'completed-' })), { open: false }));
  }
  if (node.history.length) {
    out.push(groupSpec(`history:${p}`, 'History', node.history.length, () => node.history.map(c => ({
      key: campaignNodeKey(projectId, c.id), kind: 'past', label: c.title, fp: [c.title, c.status], dataset: { project: projectId, campaignId: c.id },
      paint: row => row.append(element('span', { class: 'project-node-label', text: c.title }), element('span', { class: 'tree-meta', text: campaignWord(c.status) })),
      activate: () => ctx.openCampaign(projectId, c.id),
      actions: () => [{ label: 'Open campaign', run: () => ctx.openCampaign(projectId, c.id) }],
    }))));
  }
  return out;
}
