/**
 * @module tasks.js
 * @domain Task Management & Display
 * @description Task list rendering, task detail overlay, pause/resume actions.
 *
 * @namespace window.SynapseTasks
 * @exports {
 *   refreshTasks(): void,
 *   renderTasks(): void,
 *   openTaskDetail(projectId: string, taskId: string): Promise<void>,
 *   taskAction(projectId: string, taskId: string, action: string): Promise<void>,
 *   closeTaskDetail(): void,
 *   renderTaskDetail(task: Object, projectId: string): void,
 *   tasksCache: Object,
 *   markConversationUnread(threadId: string): void,
 *   clearConversationUnread(threadId: string): void
 * }
 * @depends window.SynapseWebSocket.authFetch
 *          window.SynapseHealth.escapeHtml
 * @init init() — call after DOMContentLoaded
 */
import { escapeHtml as fallbackEscapeHtml } from './markdown-sanitize.js';

(function () {
  'use strict';

  // --- State ---
  let tasksPanel = null;
  // Tasks live in the store the workspace tree reads too, so the figures cannot drift apart.
  const workspace = () => window.SynapseWorkspaceModel.store;
  const cachedTasks = () => workspace().model.tasksByProject();
  let detailRequest = 0;
  const unreadConversationThreads = new Set();

  // --- Constants ---
  const TASK_STATUS_ICONS = {
    daemon: '🎯',
    sleeping: '😴',
    executing: '⚡',
    planning: '🧠',
    reviewing: '👀',
    awaiting_operator: '⏸',
    queued: '⏳',
    completed: '✅',
    failed: '❌',
  };

  const TASK_STATUS_CLASSES = {
    daemon: 'daemon',
    sleeping: 'sleeping',
    executing: 'executing',
    planning: 'planning',
    reviewing: 'reviewing',
    awaiting_operator: 'awaiting_operator',
    queued: 'queued',
    completed: 'completed',
    failed: 'failed',
  };

  // --- Functions ---

  function findTaskByThreadId(threadId) {
    for (const tasks of Object.values(cachedTasks())) {
      for (const t of tasks) {
        if (t.threadId === threadId) return t;
      }
    }
    return null;
  }

  function escapeSelectorValue(value) {
    const str = String(value ?? '');
    return (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
      ? CSS.escape(str)
      : str.replace(/["\\]/g, '\\$&');
  }

  function markConversationUnread(threadId) {
    unreadConversationThreads.add(threadId);
    const task = findTaskByThreadId(threadId);
    if (!task) return;
    const itemEl = document.querySelector(`.task-item[data-task-id="${escapeSelectorValue(task.id)}"]`);
    if (!itemEl) return;
    const badge = itemEl.querySelector('.task-thread-badge');
    if (badge) {
      badge.classList.add('conv-unread');
      badge.title = 'New messages';
    }
  }

  function clearConversationUnread(threadId) {
    unreadConversationThreads.delete(threadId);
    const task = findTaskByThreadId(threadId);
    if (!task) return;
    const itemEl = document.querySelector(`.task-item[data-task-id="${escapeSelectorValue(task.id)}"]`);
    if (!itemEl) return;
    const badge = itemEl.querySelector('.task-thread-badge');
    if (badge) {
      badge.classList.remove('conv-unread');
      badge.title = 'Has conversation';
    }
  }

  // Several store updates in one frame draw the list once.
  let framePending = false;
  function nextFrame(paint) {
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(() => { framePending = false; paint(); });
  }

  function refreshTasks() {
    if (!tasksPanel) return;
    fetchAllTasks();
  }

  function refreshOpenDetailIfMatching(taskId, projectId) {
    const overlay = document.getElementById('task-detail-overlay');
    if (!overlay || !overlay.classList.contains('visible')) return;
    if (!taskId || !projectId) return;
    if (overlay.dataset.taskId !== String(taskId) || overlay.dataset.projectId !== String(projectId)) return;
    openTaskDetail(projectId, taskId, { refreshOnly: true });
  }

  // One bulk request for every project (the rate limiter counts per token, so a
  // request per project would drain the budget every open tab shares). A failed
  // request keeps the last list: stale tasks beat an empty panel.
  async function fetchAllTasks() {
    if (!window.SynapseInput?.projects?.length) return;
    await workspace().loadTasks();
  }

  // The same failed task can be visible in the queue, list and detail at once.
  const requeuing = new Set();
  async function requeueTask(projectId, taskId, button, status = 'failed') {
    const path = `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`;
    if (requeuing.has(path) || window.SynapseAuth?.userRole === 'viewer') return;
    requeuing.add(path);
    button.disabled = true;
    try {
      const res = await window.SynapseWebSocket.authFetch(path, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'queued', reason: `Operator requeued ${status} task from UI` }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(data.error || 'HTTP ' + res.status);
      window.SynapseMessages?.showToast?.('Task requeued', 'success');
      await fetchAllTasks();
      refreshOpenDetailIfMatching(taskId, projectId);
    } catch (err) {
      window.SynapseMessages?.showToast?.(`Requeue failed: ${err.message}`, 'error');
    } finally {
      requeuing.delete(path);
      button.disabled = false;
    }
  }

  /** Pause, resume or dismiss a task from any surface. */
  async function taskAction(projectId, taskId, action) {
    try {
      const res = await window.SynapseWebSocket.authFetch(
        `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/${action}`, { method: 'POST' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'HTTP ' + res.status);
      }
      if (action === 'dismiss') window.SynapseMessages?.showToast?.('Failure dismissed', 'success');
    } catch (err) {
      window.SynapseMessages?.showToast?.(`Task ${action} failed: ${err.message}`, 'error');
    }
    fetchAllTasks();
  }

  // ─── Group-collapse state (persisted in localStorage) ────────────────────
  // Per-campaign collapse state survives reload. Key is campaignId or
  // '__standalone__' for the no-campaign bucket. Operator preference.
  const TASKS_COLLAPSED_KEY = 'synapse:ui:tasks-groups-collapsed';
  function loadCollapsedTaskGroups() {
    try { return new Set(JSON.parse(localStorage.getItem(TASKS_COLLAPSED_KEY) || '[]')); }
    catch (_) { return new Set(); }
  }
  function saveCollapsedTaskGroups(set) {
    try { localStorage.setItem(TASKS_COLLAPSED_KEY, JSON.stringify([...set])); } catch (_) {}
  }
  // Campaigns created after the last campaign refresh have no title yet: ask
  // for that project's list once, and never guess from another project.
  const requestedCampaignTitles = new Set();
  function lookupCampaignTitle(projId, campId) {
    const model = workspace().model;
    const found = model.campaignTitleOf?.(projId, campId) ?? model.campaignsOf(projId).find(c => c.id === campId)?.title;
    if (found) return found;
    const key = projId + '/' + campId;
    if (requestedCampaignTitles.has(key)) return null;
    // A list that never loaded (or failed) is fetched now; a ready list that
    // lacks the campaign gets a coalesced refresh, because it may be new.
    if (model.campaignLoadPending?.(projId)) {
      requestedCampaignTitles.add(key);
      workspace().ensureCampaigns(projId, { visible: true }).catch(() => {});
    } else if (model.campaignLoadState(projId).status === 'ready') {
      requestedCampaignTitles.add(key);
      workspace().touchCampaigns(projId);
    }
    return null;
  }

  let tasksDirty = false;
  function isWorkViewVisible() {
    const current = window.SynapseShellNav?.current;
    return !current || current === 'work';
  }

  function renderTasks() {
    if (!tasksPanel) return;
    if (!isWorkViewVisible()) {
      tasksDirty = true;
      return;
    }
    tasksDirty = false;
    window.SynapseShellNav.repaint(tasksPanel, paintTasks);
  }

  const COMPLETED_OPEN_KEY = 'synapse:ui:tasks-completed-open';
  function paintTasks() {
    const prevDetails = tasksPanel.querySelector('.completed-tasks-section');
    let wasCompletedOpen = prevDetails ? prevDetails.open === true : false;
    if (!prevDetails) {
      try { wasCompletedOpen = localStorage.getItem(COMPLETED_OPEN_KEY) === '1'; } catch {}
    }
    tasksPanel.innerHTML = '';
    const nav = window.SynapseShellNav;
    const scopedProject = nav?.workFilter?.project || '';
    const allTasks = [];
    const cancelledTasks = [];
    for (const [projId, tasks] of Object.entries(cachedTasks())) {
      if (scopedProject !== projId && workspace().model?.projectState?.(projId) !== 'active') continue;
      for (const t of tasks) {
        if (t.status === 'cancelled') {
          const item = { ...t, _projId: projId };
          if (nav.taskInScope(projId, item)) cancelledTasks.push(item);
          continue;
        }
        if (['done', 'completed'].includes(t.status)) continue;
        allTasks.push({ ...t, _projId: projId });
      }
    }
    const activeTasks = allTasks.filter(t => nav.taskInScope(t._projId, t));
    const completedByProj = workspace().model.completedTasksByProject?.() || {};
    const completedTasks = [];
    for (const [projId, list] of Object.entries(completedByProj)) {
      if (scopedProject !== projId && workspace().model?.projectState?.(projId) !== 'active') continue;
      for (const t of list) {
        if (nav.taskInScope(projId, t)) completedTasks.push({ ...t, _projId: projId });
      }
    }
    const isCampaignScoped = Boolean(nav?.workFilter?.campaign);
    if (activeTasks.length === 0) {
      const emptySpec = isCampaignScoped && cancelledTasks.length > 0
        ? {
            title: `${cancelledTasks.length} cancelled task${cancelledTasks.length === 1 ? '' : 's'}`,
            sentence: 'No active tasks remain in this campaign. Review the cancelled tasks below or re-decompose the stalled milestone.',
            action: 'clear-filter',
            label: 'Show all work',
            filtered: true,
          }
        : (allTasks.length === 0
          ? { title: 'No active tasks', sentence: 'Tasks appear here when a campaign is planned or a message is dispatched.', action: 'projects', label: 'Message the project' }
          : { title: 'No tasks here', action: 'clear-filter', label: 'Show all work', filtered: true });
      nav.renderWorkEmpty(tasksPanel, emptySpec);
    }
    window.dispatchEvent(new CustomEvent('synapse:work-counts-changed', { detail: { kind: 'tasks', visible: activeTasks.length, total: allTasks.length } }));
    const appendCompletedSection = () => {
      if (!completedTasks.length) return;
      const esc = window.SynapseHealth ? window.SynapseHealth.escapeHtml : fallbackEscapeHtml;
      const projName = id => window.SynapseInput?.projects.find(p => p.id === id)?.displayName || id;
      const details = document.createElement('details');
      details.className = 'completed-tasks-section';
      details.open = wasCompletedOpen;
      details.addEventListener('toggle', () => {
        try { localStorage.setItem(COMPLETED_OPEN_KEY, details.open ? '1' : '0'); } catch {}
      });
      const summary = document.createElement('summary');
      summary.className = 'completed-tasks-summary';
      summary.textContent = `Completed (${completedTasks.length})`;
      details.appendChild(summary);
      const listEl = document.createElement('div');
      listEl.className = 'completed-tasks-list';
      for (const t of completedTasks) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'completed-task-row';
        row.dataset.proj = t._projId;
        row.dataset.taskId = t.id;
        const done = t.subtasksDone ?? t.subtaskCount ?? 0;
        const total = t.subtaskCount ?? 0;
        const countMeta = total > 0 ? `${done}/${total} · ` : '';
        row.innerHTML = `<span class="completed-task-icon" aria-hidden="true">✓</span>` +
          `<span class="completed-task-title">${esc(t.title || 'Untitled')}</span>` +
          `<span class="completed-task-meta">${esc(countMeta + projName(t._projId))}</span>`;
        row.addEventListener('click', () => openTaskDetail(t._projId, t.id));
        listEl.appendChild(row);
      }
      details.appendChild(listEl);
      tasksPanel.appendChild(details);
    };
    const appendCancelledSection = () => {
      if (!isCampaignScoped || !cancelledTasks.length) return;
      const esc = window.SynapseHealth ? window.SynapseHealth.escapeHtml : fallbackEscapeHtml;
      const projName = id => window.SynapseInput?.projects.find(p => p.id === id)?.displayName || id;
      const details = document.createElement('details');
      details.className = 'cancelled-tasks-section completed-tasks-section';
      details.open = true;
      const summary = document.createElement('summary');
      summary.className = 'completed-tasks-summary';
      summary.textContent = `Cancelled (${cancelledTasks.length})`;
      details.appendChild(summary);
      const listEl = document.createElement('div');
      listEl.className = 'completed-tasks-list';
      for (const t of cancelledTasks) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'completed-task-row cancelled-task-row';
        row.dataset.proj = t._projId;
        row.dataset.taskId = t.id;
        row.innerHTML = `<span class="completed-task-icon" aria-hidden="true">&#x2715;</span>` +
          `<span class="completed-task-title">${esc(t.title || 'Untitled')}</span>` +
          `<span class="completed-task-meta">${esc('cancelled · ' + projName(t._projId))}</span>`;
        row.addEventListener('click', () => openTaskDetail(t._projId, t.id));
        listEl.appendChild(row);
      }
      details.appendChild(listEl);
      tasksPanel.appendChild(details);
    };
    if (activeTasks.length === 0) { appendCompletedSection(); appendCancelledSection(); return; }

    // One group per project AND campaign: ids repeat across projects, and each
    // project keeps its own Standalone bucket.
    const groups = new Map();  // key → { title, projId, campaignId, tasks }
    for (const task of activeTasks) {
      const key = JSON.stringify([task._projId, task.campaignId || null]);
      if (!groups.has(key)) {
        const title = task.campaignId
          ? (lookupCampaignTitle(task._projId, task.campaignId)
            || (() => {
              const status = workspace().model.campaignLoadState?.(task._projId)?.status;
              if (status === 'empty') return 'Loading campaign…';
              if (status === 'stale' || status === 'failed' || status === 'rate_limited') return 'Campaigns not loaded';
              return 'Campaign unavailable';
            })())
          : 'Standalone';
        groups.set(key, {
          title,
          projId: task._projId,
          campaignId: task.campaignId || null,
          tasks: [],
        });
      }
      groups.get(key).tasks.push(task);
    }

    const collapsed = loadCollapsedTaskGroups();
    const esc = window.SynapseHealth ? window.SynapseHealth.escapeHtml : fallbackEscapeHtml;

    // Panel-level header (unchanged)
    const header = document.createElement('div');
    header.className = 'tasks-header';
    header.innerHTML = `Tasks <span class="task-count">(${activeTasks.length})</span>`;
    tasksPanel.appendChild(header);

    // Projects in sidebar order; campaigns by title, Standalone last.
    const projectName = id => window.SynapseInput?.projects.find(p => p.id === id)?.displayName || id;
    const order = Object.keys(cachedTasks());
    const sortedKeys = [...groups.keys()].sort((a, b) => {
      const x = groups.get(a), y = groups.get(b);
      return order.indexOf(x.projId) - order.indexOf(y.projId) || !x.campaignId - !y.campaignId || x.title.localeCompare(y.title);
    });

    for (const key of sortedKeys) {
      const group = groups.get(key);
      const isCollapsed = collapsed.has(key);
      const groupEl = document.createElement('div');
      groupEl.className = 'task-group';
      groupEl.dataset.groupId = key;

      const groupHeader = document.createElement('div');
      groupHeader.className = 'task-group-header' + (isCollapsed ? ' collapsed' : '');
      groupHeader.title = `${group.title} · ${projectName(group.projId)}`;
      groupHeader.innerHTML =
        `<span class="task-group-chevron">${isCollapsed ? '▶' : '▼'}</span>` +
        `<span class="task-group-title" data-project="${esc(group.projId)}">${esc(group.title)}</span>` +
        `<span class="task-group-project">${esc(projectName(group.projId))}</span>` +
        `<span class="task-group-count">${group.tasks.length}</span>`;

      const groupBody = document.createElement('div');
      groupBody.className = 'task-group-body';
      if (isCollapsed) groupBody.style.display = 'none';
      for (const task of group.tasks) {
        groupBody.appendChild(createTaskItem(task, task._projId));
      }

      groupHeader.addEventListener('click', () => {
        const nowCollapsed = !groupHeader.classList.contains('collapsed');
        groupHeader.classList.toggle('collapsed');
        groupBody.style.display = nowCollapsed ? 'none' : '';
        const chev = groupHeader.querySelector('.task-group-chevron');
        if (chev) chev.textContent = nowCollapsed ? '▶' : '▼';
        const s = loadCollapsedTaskGroups();
        if (nowCollapsed) s.add(key); else s.delete(key);
        saveCollapsedTaskGroups(s);
      });

      groupEl.appendChild(groupHeader);
      groupEl.appendChild(groupBody);
      tasksPanel.appendChild(groupEl);
    }

    tasksPanel.querySelectorAll('.task-btn').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        if (btn.dataset.action === 'requeue') return requeueTask(btn.dataset.proj, btn.dataset.task, btn);
        taskAction(btn.dataset.proj, btn.dataset.task, btn.dataset.action);
      };
    });
    appendCompletedSection();
    appendCancelledSection();
  }

  function createTaskItem(task, projectId) {
    const item = document.createElement('div');
    const isDaemon = task.type === 'daemon';
    const statusClass = task.status === 'sleeping' ? 'sleeping'
      : task.status === 'executing' ? 'executing'
      : task.status === 'planning' ? 'planning'
      : task.status === 'awaiting_operator' ? 'awaiting_operator' : '';
    item.className = `task-item${isDaemon ? ' daemon' : ''}${statusClass ? ' ' + statusClass : ''}`;

    const icon = task.status === 'sleeping' ? '\uD83D\uDCA4'
      : task.status === 'executing' ? '\u25B6'
      : task.status === 'planning' ? '\u23F3'
      : task.status === 'awaiting_operator' ? '\u23F8'
      : task.status === 'failed' ? '\u2716'
      : task.status === 'completed' || task.status === 'done' ? '\u2714'
      : task.status === 'queued' ? '\u23F8' : '\u2022';

    const esc = window.SynapseHealth ? window.SynapseHealth.escapeHtml : fallbackEscapeHtml;

    let metaHtml = '';
    let btnHtml = '';
    if (isDaemon && task.daemon) {
      const cycle = Number(task.daemon.cycleCount) || 0;
      metaHtml = `<span class="task-meta">c${cycle}</span>`;
      if (task.status === 'sleeping' && task.daemon.sleepUntil) {
        const remaining = Math.max(0, Math.round((new Date(task.daemon.sleepUntil) - Date.now()) / 60000));
        metaHtml += `<span class="task-meta">${remaining}m</span>`;
      }
      if (task.daemon.paused) {
        metaHtml += `<span class="task-meta">paused</span>`;
        btnHtml = `<button class="task-btn work-primary-btn" data-action="resume" data-proj="${esc(projectId)}" data-task="${esc(task.id)}">resume</button>`;
      } else if (task.status !== 'failed') {
        btnHtml = `<button class="task-btn" data-action="pause" data-proj="${esc(projectId)}" data-task="${esc(task.id)}">pause</button>`;
      }
    } else {
      // The list is fed by the bulk /api/tasks poll, which returns the SUMMARY
      // projection — no `subtasks` array, but precomputed counts. Fall back to
      // the array for tasks that arrived from a detail fetch (those are full
      // objects), so both shapes render the same "done/total".
      const done = Number(task.subtasksDone ?? (task.subtasks || []).filter(s => s.status === 'done').length) || 0;
      const total = Number(task.subtaskCount ?? (task.subtasks || []).length) || 0;
      if (total > 0) metaHtml = `<span class="task-meta">${done}/${total}</span>`;
    }

    if (task.status === 'awaiting_operator') {
      item.classList.add('is-awaiting-operator');
      metaHtml += `<span class="task-meta task-awaiting-operator">awaiting operator</span>`;
    }

    const isFailed = task.status === 'failed';
    const isDismissed = isFailed && task.dismissed?.status === 'failed' && (task.dismissed.completedAt ?? null) === (task.completedAt ?? null);
    if (isFailed) {
      item.classList.add('is-failed');
      if (window.SynapseAuth?.userRole !== 'viewer') {
        btnHtml += `<button type="button" class="task-btn work-primary-btn" data-action="requeue" data-proj="${esc(projectId)}" data-task="${esc(task.id)}" aria-label="Requeue failed task: ${esc(task.title || 'Untitled')}">Requeue</button>`;
      }
      if (isDismissed) {
        item.classList.add('is-dismissed');
        metaHtml += `<span class="task-meta task-dismissed" title="Failure acknowledged — no longer needs a decision">dismissed</span>`;
      } else {
        btnHtml += `<button type="button" class="task-btn task-dismiss-btn" data-action="dismiss" data-proj="${esc(projectId)}" data-task="${esc(task.id)}" aria-label="Dismiss failed task: ${esc(task.title || 'Untitled')}" title="Dismiss this failure (it no longer needs a decision)">Dismiss</button>`;
      }
    }
    if (task.threadId) {
      const unreadClass = unreadConversationThreads.has(task.threadId) ? ' conv-unread' : '';
      metaHtml += `<span class="task-thread-badge${unreadClass}" title="${unreadClass ? 'New messages' : 'Has conversation'}">💬</span>`;
    }

    item.innerHTML = `<span class="task-icon">${icon}</span><span class="task-title" title="${esc(task.title || '')}">${esc(task.title || 'Untitled')}</span>${metaHtml}${btnHtml}`;
    item.dataset.proj = projectId;
    item.dataset.taskId = task.id;
    item.dataset.focusKey = projectId + '/' + task.id;
    // Focusable so the detail overlay has somewhere to return focus to.
    item.tabIndex = 0;
    item.addEventListener('click', () => openTaskDetail(projectId, task.id));
    item.addEventListener('keydown', (e) => {
      if (e.target !== item || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      openTaskDetail(projectId, task.id);
    });
    return item;
  }


  let detailReturnFocus = null;

  function closeTaskDetail() {
    ++detailRequest;
    const overlay = document.getElementById('task-detail-overlay');
    if (overlay) {
      overlay.classList.remove('visible');
      delete overlay.dataset.projectId;
      delete overlay.dataset.taskId;
    }
    // Focus returns to the row that opened the overlay — unless another
    // detail overlay is still up (the Escape ladder closes one at a time).
    const otherOpen = !!document.querySelector('#campaign-detail-overlay.visible');
    if (!otherOpen && detailReturnFocus && detailReturnFocus.isConnected) detailReturnFocus.focus();
    detailReturnFocus = null;
  }

  // The list holds summaries without subtasks or findings, so opening a task
  // always fetches the full record. Only the last task asked for may open.
  async function openTaskDetail(projectId, taskId, { refreshOnly = false } = {}) {
    const request = ++detailRequest;
    const detail = await workspace().loadDetail(projectId, taskId);
    if (request !== detailRequest) return;
    if (refreshOnly) {
      const overlay = document.getElementById('task-detail-overlay');
      if (!overlay || !overlay.classList.contains('visible')) return;
      if (overlay.dataset.taskId !== String(taskId) || overlay.dataset.projectId !== String(projectId)) return;
      if (detail?.task && detail.status === 'ready') return renderTaskDetail(detail.task, projectId);
      return;
    }
    if (detail?.task && detail.status === 'ready') return renderTaskDetail(detail.task, projectId);
    const why = detail?.status === 'missing' ? 'it no longer exists' : detail?.status === 'denied' ? 'you do not have access' : 'the server did not answer';
    window.SynapseMessages?.showToast?.(`Could not open the task: ${why}`, 'error');
  }

  function renderTaskDetail(task, projectId) {
    const esc = window.SynapseHealth ? window.SynapseHealth.escapeHtml : fallbackEscapeHtml;

    // Clear conversation unread badge when task detail opens
    if (task.threadId) {
      clearConversationUnread(task.threadId);
    }
    const fmt = window.SynapseHealth ? window.SynapseHealth.formatTimestamp : (s) => String(s || '');

    // Get or create overlay
    let overlay = document.getElementById('task-detail-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'task-detail-overlay';
      document.body.appendChild(overlay);
    }
    // Always set onclick — static HTML element won't have it from the if-branch
    overlay.onclick = (e) => { if (e.target === overlay) closeTaskDetail(); };
    if (!overlay.classList.contains('visible')) detailReturnFocus = document.activeElement;
    overlay.dataset.projectId = projectId || '';
    overlay.dataset.taskId = task.id || '';
    overlay.classList.add('visible');
    // Focus lands in the overlay, is trapped inside it, and returns to the
    // task row that opened it (same trap the modals use).
    overlay.setAttribute('aria-labelledby', 'td-title');
    overlay.onkeydown = (e) => { if (e.key === 'Tab') window.SynapseModals?.focusTrap?.(e, overlay); };

    // Subtasks — use .td-subtask rows with colored dot icons
    const isParentClosed = ['done', 'completed', 'cancelled'].includes(task.status);
    let subtasksHtml = '';
    if (task.subtasks && task.subtasks.length > 0) {
      subtasksHtml = `<div class="td-section">Subtasks</div>`;
      for (const st of task.subtasks) {
        const isDone = st.status === 'done' || st.status === 'completed';
        const iconClass = isDone ? 'done' : st.status === 'failed' ? 'failed' : st.status === 'executing' ? 'executing' : 'pending';
        const label = esc(st.text || st.title || st.description || '');
        const isResumed = Boolean(
          st.meta?.resumedFromRestart
          || st.meta?.interruptedByRestart
          || st.meta?.interruptedByShutdown
        );
        let resumedBadgeHtml = '';
        if (isResumed) {
          const titleParts = ['Resumed after restart'];
          if (st.meta?.resumeBranch) titleParts.push(`branch: ${String(st.meta.resumeBranch)}`);
          if (st.meta?.resumeHeadSha) titleParts.push(`sha: ${String(st.meta.resumeHeadSha).slice(0, 12)}`);
          resumedBadgeHtml = `<span class="st-resumed" title="${esc(titleParts.join(' · '))}">Resumed</span>`;
        }
        const canRetrySubtask = !isParentClosed && (st.status === 'failed' || st.status === 'cancelled');
        const retryBtnHtml = canRetrySubtask
          ? `<button class="st-retry-btn task-action-btn" type="button" data-subtask-id="${esc(st.id)}" style="padding:2px 6px;font-size:10px;flex-shrink:0">↻ Retry</button>`
          : '';
        const verdictSlug = String(st.verdict || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
        const verdictClass = verdictSlug ? ` st-verdict-${verdictSlug}` : '';
        subtasksHtml += `<div class="td-subtask">
          <span class="st-icon ${iconClass}">●</span>
          <span class="st-text">${label}</span>
          ${st.suggestedRole ? `<span class="st-role">${esc(st.suggestedRole)}</span>` : ''}
          ${resumedBadgeHtml}
          ${st.verdict ? `<span class="st-verdict${verdictClass}">${esc(st.verdict)}</span>` : ''}
          ${st.assignee ? `<span class="st-agent">${esc(st.assignee)}</span>` : ''}
          ${retryBtnHtml}
        </div>`;
        // Non-done subtask with diagnostics: expose error + last/failed dispatch
        // prompt/response so the operator can see WHY (lifecycle.js stores
        // truncated previews in meta.lastDispatch; operatorRetrySubtask preserves
        // meta.lastFailedDispatch across retries).
        const hasDiag = Boolean(st.error || st.meta?.lastDispatch || st.meta?.lastFailedDispatch);
        if (!isDone && hasDiag) {
          const ld = st.meta?.lastDispatch || st.meta?.lastFailedDispatch;
          const summaryLabel = st.error || ld?.error || (st.status === 'failed' ? 'failure detail' : 'dispatch detail');
          const dispatchLabel = st.meta?.lastDispatch ? 'Prompt sent to' : 'Last failed prompt sent to';
          subtasksHtml += `<details class="td-subtask" style="display:block;padding-left:22px;font-size:11px;opacity:.85">
            <summary style="cursor:pointer">${esc(summaryLabel)}</summary>`;
          if (ld?.promptPreview) subtasksHtml += `<div style="margin-top:4px"><b>${esc(dispatchLabel)} ${esc(ld.agentId || '?')}:</b><pre style="white-space:pre-wrap;max-height:180px;overflow-y:auto;background:var(--bg-secondary,#1a1a1a);padding:6px;border-radius:4px">${esc(ld.promptPreview)}</pre></div>`;
          if (ld?.responsePreview) subtasksHtml += `<div><b>Response:</b><pre style="white-space:pre-wrap;max-height:180px;overflow-y:auto;background:var(--bg-secondary,#1a1a1a);padding:6px;border-radius:4px">${esc(ld.responsePreview)}</pre></div>`;
          if (ld?.error && st.error !== ld.error) subtasksHtml += `<div><b>Transport error:</b> ${esc(ld.error)}</div>`;
          if (st.meta?.lastDispatch && st.meta?.lastFailedDispatch && st.meta.lastFailedDispatch !== st.meta.lastDispatch) {
            const lfd = st.meta.lastFailedDispatch;
            if (lfd.error) subtasksHtml += `<div style="margin-top:4px"><b>Last failed attempt (${esc(lfd.agentId || '?')}):</b> ${esc(lfd.error)}</div>`;
            if (lfd.promptPreview) subtasksHtml += `<div><b>Last failed prompt:</b><pre style="white-space:pre-wrap;max-height:180px;overflow-y:auto;background:var(--bg-secondary,#1a1a1a);padding:6px;border-radius:4px">${esc(lfd.promptPreview)}</pre></div>`;
            if (lfd.responsePreview) subtasksHtml += `<div><b>Last failed response:</b><pre style="white-space:pre-wrap;max-height:180px;overflow-y:auto;background:var(--bg-secondary,#1a1a1a);padding:6px;border-radius:4px">${esc(lfd.responsePreview)}</pre></div>`;
          }
          subtasksHtml += `</details>`;
        }
      }
    }

    // Review findings — use .td-finding divs
    let findingsHtml = '';
    if (task.reviewFindings && task.reviewFindings.length > 0) {
      findingsHtml = `<div class="td-section">Review Findings</div>`;
      for (const f of task.reviewFindings) {
        const raw = (f.severity || 'low').toLowerCase();
        const sevClass = raw === 'critical' ? 'high' : raw === 'serious' ? 'medium' : raw === 'moderate' ? 'medium' : raw === 'high' ? 'high' : 'low';
        const issueText = f.issue || f.description || f.message || '';
        findingsHtml += `<div class="td-finding">
          <span class="finding-severity ${sevClass}">${esc(f.severity || 'low')}</span>
          ${f.file ? ` in <code>${esc(f.file)}</code>` : ''}
          ${issueText ? `<div style="margin-top:3px;font-size:11px;opacity:0.8">${esc(issueText)}</div>` : ''}
        </div>`;
      }
    }

    // Metadata row
    const metaParts = [];
    if (task.channel) metaParts.push(`<span>📁 ${esc(task.channel)}</span>`);
    if (task.createdAt) metaParts.push(`<span>Created: ${esc(fmt(task.createdAt))}</span>`);
    if (task.completedAt) metaParts.push(`<span>Completed: ${esc(fmt(task.completedAt))}</span>`);
    const metaHtml = metaParts.length ? `<div class="td-meta">${metaParts.join('')}</div>` : '';

    // Action buttons — only contextually relevant ones. Pause/resume is a
    // daemon-task capability (server 400s "Not a daemon task" otherwise), so
    // never render the button for regular tasks — it previously showed for
    // any executing task and silently failed on every click.
    const isDaemonTask = task.type === 'daemon';
    const isExecuting = task.status === 'executing' && isDaemonTask;
    const isDaemonPaused = isDaemonTask && task.daemon?.paused;
    const isTerminal = ['done', 'completed', 'failed', 'cancelled'].includes(task.status);
    let actionsHtml = '';
    if (isExecuting) {
      actionsHtml = `<div class="td-actions"><button class="task-action-btn" data-action="pause">⏸ Pause</button></div>`;
    } else if (isDaemonPaused) {
      actionsHtml = `<div class="td-actions"><button class="task-action-btn" data-action="resume">▶ Resume</button></div>`;
    }
    if (window.SynapseAuth?.userRole !== 'viewer' && (task.status === 'failed' || task.status === 'awaiting_operator')) {
      actionsHtml += `<div class="td-actions"><button class="task-requeue-btn task-action-btn" type="button">↻ Requeue Task</button></div>`;
    }
    // Cancel — the only cancel UI used to live on the removed operator page,
    // leaving no way to cancel a task from the dashboard at all.
    if (!isTerminal) {
      actionsHtml += `<div class="td-actions"><button class="task-cancel-btn task-action-btn" style="background:var(--danger,#c0392b)">✕ Cancel Task</button></div>`;
    }

    const conversationBtnHtml = task.threadId
      ? `<div class="td-actions"><button class="td-conversation-btn">💬 View Conversation</button></div>`
      : '';

    const rawStatus = String(task.status || 'queued');
    const statusClass = rawStatus.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'queued';
    const statusLabel = esc(rawStatus.toUpperCase());
    const title = esc(task.title || 'Untitled Task');
    const description = esc(task.description || task.content || '');

    // Project display name for the tag
    const _projList = window.SynapseInput ? (window.SynapseInput.projects || []) : [];
    const _projObj = Array.isArray(_projList) ? _projList.find(p => (p.id || p) === projectId) : null;
    const projDisplay = _projObj ? (_projObj.displayName || _projObj.name || projectId) : (projectId || '');

    overlay.innerHTML = `
      <div id="task-detail-panel">
        <div class="td-header">
          <div class="td-title" id="td-title">${title}</div>
          <button class="td-close" data-task-action="close-detail">✕</button>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <span class="td-status ${statusClass}" style="margin-bottom:0">${statusLabel}</span>
          ${projDisplay ? `<span style="font-size:10px;color:var(--text-faint);background:var(--surface-3);padding:2px 8px;border-radius:3px;border:1px solid var(--border)">${esc(projDisplay)}</span>` : ''}
        </div>
        ${description ? `<div class="td-desc">${description}</div>` : ''}
        ${subtasksHtml}
        ${findingsHtml}
        ${metaHtml}
        ${actionsHtml}
        ${conversationBtnHtml}
      <div id="conversation-panel"></div>
    </div>`;
    if (document.activeElement !== overlay && !overlay.contains(document.activeElement)) {
      (overlay.querySelector('.td-close') || overlay).focus();
    }

    if (actionsHtml) {
      const btn = overlay.querySelector('.task-action-btn[data-action]');
      if (btn) btn.onclick = () => {
        window.SynapseWebSocket.authFetch(
          `/api/projects/${projectId}/tasks/${task.id}/${btn.dataset.action}`,
          { method: 'POST' }
        ).then(async res => {
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            window.SynapseMessages?.showToast?.(`${btn.dataset.action} failed: ${err.error || 'HTTP ' + res.status}`, 'error');
          }
        }).catch(e => {
          window.SynapseMessages?.showToast?.(`${btn.dataset.action} failed: ${e.message}`, 'error');
        }).finally(() => fetchAllTasks());
      };
    }

    overlay.querySelectorAll('.st-retry-btn').forEach(btn => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const subtaskId = btn.dataset.subtaskId;
        if (!subtaskId) return;
        btn.disabled = true;
        try {
          const res = await window.SynapseWebSocket.authFetch(
            `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}/subtasks/${encodeURIComponent(subtaskId)}/retry`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            }
          );
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.error) throw new Error(data.error || 'HTTP ' + res.status);
          window.SynapseMessages?.showToast?.(`Retrying subtask ${subtaskId}`, 'success');
          await fetchAllTasks();
          if (data.task) renderTaskDetail(data.task, projectId);
          else await openTaskDetail(projectId, task.id, { refreshOnly: true });
        } catch (err) {
          btn.disabled = false;
          window.SynapseMessages?.showToast?.(`Subtask retry failed: ${err.message}`, 'error');
        }
      };
    });

    const requeueBtn = overlay.querySelector('.task-requeue-btn');
    if (requeueBtn) {
      requeueBtn.onclick = () => requeueTask(projectId, task.id, requeueBtn, task.status);
    }

    const convBtn = overlay.querySelector('.td-conversation-btn');
    if (convBtn) {
      convBtn.onclick = () => {
        if (window.SynapseConversation) {
          window.SynapseConversation.openConversation(task, projectId);
        }
      };
    }

    const cancelBtn = overlay.querySelector('.task-cancel-btn');
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        const reason = prompt(`Cancel task "${task.title || task.id}"?\n\nEnter a reason (minimum 10 characters):`);
        if (reason === null) return;
        if (reason.trim().length < 10) {
          window.SynapseMessages?.showToast?.('Cancel needs a reason of at least 10 characters', 'error');
          return;
        }
        try {
          const res = await window.SynapseWebSocket.authFetch(`/api/tasks/${encodeURIComponent(task.id)}/cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId, reason: reason.trim() }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.error) throw new Error(data.error || 'HTTP ' + res.status);
          window.SynapseMessages?.showToast?.('Task cancelled', 'success');
          closeTaskDetail();
        } catch (err) {
          window.SynapseMessages?.showToast?.(`Cancel failed: ${err.message}`, 'error');
        }
        fetchAllTasks();
      };
    }
  }


  function init() {
    tasksPanel = document.getElementById('tasks-panel');

    // Delegated handler for rendered buttons: inline onclick attributes are
    // blocked by the CSP, so the detail panel's close button carries
    // data-task-action instead. Delegation survives every re-render.
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-task-action="close-detail"]');
      if (btn) closeTaskDetail();
    });

    // Start polling
    if (tasksPanel) {
      workspace().subscribe(() => nextFrame(renderTasks));
      refreshTasks();
      setInterval(() => {
        if (typeof document !== 'undefined' && (document.hidden === true || document.visibilityState === 'hidden')) return;
        refreshTasks();
      }, 30000);
      window.addEventListener('synapse:view-changed', (e) => {
        if (e?.detail?.view === 'work') {
          if (tasksDirty) renderTasks();
          if (!workspace().isCompletedLoaded?.()) {
            void workspace().loadCompletedTasks?.();
          }
        }
      });
    }
  }

  // --- Public API ---
  window.SynapseTasks = {
    refreshTasks,
    refreshOpenDetailIfMatching,
    renderTasks,
    openTaskDetail,
    closeTaskDetail,
    renderTaskDetail,
    markConversationUnread,
    clearConversationUnread,
    taskAction,
    requeueTask,
    get tasksCache() { return cachedTasks(); },
    init,
  };
})();
