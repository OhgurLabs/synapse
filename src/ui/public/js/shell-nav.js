/**
 * @module shell-nav.js
 * @domain Shell Navigation
 * @description Single owner of top-level view switching (Projects / Work /
 *   Loops / PRs / Fleet): tab state, panel visibility, transcript + composer
 *   visibility, `body[data-view]`, roving-tabindex keyboard navigation for both
 *   tab strip, the Work decision queue, the Work scope (project + campaign + "needs decision") that both
 *   Work lists filter by, the Work counters, the phone segmented control, the
 *   Work/Fleet empty-state actions, and the global shortcuts
 *   (Ctrl/⌘+K, Ctrl/⌘+,, "/"). The Escape ladder lives in modals.js.
 *
 *   Modules do NOT toggle tabs or panels themselves any more — they listen for
 *   `synapse:view-changed` ({ view }) and refresh when their view is shown.
 *
 *   Counters: attention comes from the shared workspace model, the same rollup
 *   the tree shows. `renderTasks()` / `renderCampaigns()` dispatch
 *   `synapse:work-counts-changed` with `{ kind: 'tasks'|'campaigns', visible,
 *   total }`: open rows in scope and overall. A scope change dispatches
 *   `synapse:work-scope-changed`.
 *
 * @namespace window.SynapseShellNav
 * @exports {
 *   VIEWS: string[],
 *   show(view: string): void,
 *   current: string,
 *   counts(): { tasks: number, campaigns: number },
 *   workFilter: { project: string, campaign: string, attention: boolean },
 *   taskInScope(projectId, task): boolean,
 *   campaignInScope(projectId, campaign): boolean,
 *   repaint(panel, paint): void,
 *   setWorkFilter(patch: Object): void,
 *   clearFailed(): Promise<void>,   dismiss every failed task and failed campaign in the Work scope
 *   renderWorkEmpty(panel: Element, opts: Object): void,
 *   init(): void
 * }
 * @depends workspace-model.js (attention and scope labels)
 * @init init() — call after DOMContentLoaded, before any module that listens
 *       for `synapse:view-changed`
 */
import {
  formatScope, isGate, isTaskFailed, isTaskAwaitingOperator, isTaskDismissed,
  isCampaignDead, isCampaignFailed, isCampaignFailureAcknowledged, parseKey,
  campaignSignoffKind, milestoneProgress, decisionKindText,
} from './workspace-model.js';

(function () {
  'use strict';

  const VIEWS = ['projects', 'work', 'loops', 'prs', 'fleet'];
  // Panel per view + the `display` value each module used before the switch
  // was centralised (ported 1:1). 'projects' is the transcript + composer.
  const PANELS = { work: 'work-view', loops: 'loops-view', prs: 'prs-view', fleet: 'fleet-view' };
  const CHAT_IDS = ['project-canvas-header', 'thread-filter-bar', 'transcript-stage', 'input-area'];
  const VIEW_EVENT = 'synapse:view-changed';
  const COUNTS_EVENT = 'synapse:work-counts-changed';
  const TEXT_FIELD = /^(INPUT|TEXTAREA|SELECT)$/;

  let currentView = 'projects';
  const work = { tasks: { total: 0, visible: 0 }, campaigns: { total: 0, visible: 0 } };
  const workCountsStale = { tasks: true, campaigns: true };
  const workFilter = { project: '', campaign: '', attention: false };
  const model = () => window.SynapseWorkspaceModel.store.model;
  let filterOptionsKey = '';

  // ── View switching ─────────────────────────────────────────────────────

  function tabsFor(view) {
    const tabs = [];
    const tab = document.getElementById('nav-tab-' + view);
    if (tab) tabs.push(tab);
    return tabs;
  }

  function show(view) {
    if (!VIEWS.includes(view)) return;
    currentView = view;
    for (const name of VIEWS) {
      const selected = name === view;
      for (const tab of tabsFor(name)) {
        tab.classList.toggle('active', selected);
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
      }
      const panel = PANELS[name] ? document.getElementById(PANELS[name]) : null;
      if (panel) panel.style.display = selected ? 'flex' : 'none';
    }
    // Transcript, thread bar, project header and composer only exist in the
    // Projects view. '' hands the value back to the stylesheet.
    const chat = view === 'projects';
    for (const id of CHAT_IDS) {
      const el = document.getElementById(id);
      if (el) el.style.display = chat ? '' : 'none';
    }
    document.body.dataset.view = view;
    if (view === 'work') {
      refreshProjectFilter();
      renderWorkLists();
      void hydrateWork();
      flushPaintCounters();
    }
    window.dispatchEvent(new CustomEvent(VIEW_EVENT, { detail: { view } }));
  }

  // The Work lists read the shared store synchronously: repaint both from the
  // model on first render, then hydrate every campaign list the scope needs.
  function renderWorkLists() {
    window.SynapseCampaigns?.renderCampaigns?.();
    window.SynapseTasks?.renderTasks?.();
  }

  function hydrateWork({ force = false } = {}) {
    const store = window.SynapseWorkspaceModel?.store;
    if (!store || !window.SynapseWebSocket?.authFetch) return Promise.resolve();
    const jobs = [store.hydrateCampaigns({ projectId: workFilter.project || '', force })];
    const meta = store.model.tasksMeta;
    if (meta.fetchedAt == null || meta.stale) jobs.push(store.loadTasks());
    return Promise.all(jobs).catch(() => {});
  }

  function initTabs() {
    for (const view of VIEWS) {
      for (const tab of tabsFor(view)) tab.addEventListener('click', event => {
        show(view);
        // detail > 0 is a real press; arrow keys select without closing the drawer.
        if (event.detail > 0 && window.innerWidth <= 1024) window.SynapseSidebar?.closeMobileDrawer?.();
      });
    }
    for (const list of [document.getElementById('sidebar-nav-tabs')]) {
      if (!list) continue;
      list.addEventListener('keydown', (ev) => {
        const tab = ev.target.closest('[role="tab"]');
        if (!tab) return;
        const tabs = [...list.querySelectorAll('[role="tab"]')];
        const idx = tabs.indexOf(tab);
        let next = null;
        if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') next = tabs[(idx + 1) % tabs.length];
        else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') next = tabs[(idx - 1 + tabs.length) % tabs.length];
        else if (ev.key === 'Home') next = tabs[0];
        else if (ev.key === 'End') next = tabs[tabs.length - 1];
        if (!next) return;
        ev.preventDefault();
        next.focus();
        next.click();
      });
    }
  }

  // ── Work counters ──────────────────────────────────────────────────────

  /** Open work overall, for the Fleet empty state. */
  function counts() {
    if (!workCountsStale.tasks && !workCountsStale.campaigns) {
      return { tasks: work.tasks.total, campaigns: work.campaigns.total };
    }
    const overall = model().rollup();
    return {
      tasks: workCountsStale.tasks ? overall.openTasks : work.tasks.total,
      campaigns: workCountsStale.campaigns ? overall.openCampaigns : work.campaigns.total,
    };
  }

  let countersFramePending = false;
  let countersFrameId = null;

  function flushPaintCounters() {
    if (countersFramePending) {
      if (countersFrameId != null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(countersFrameId);
      }
      countersFramePending = false;
      countersFrameId = null;
    }
    paintCounters();
  }

  function schedulePaintCounters() {
    if (typeof requestAnimationFrame !== 'function') {
      paintCounters();
      return;
    }
    if (countersFramePending) return;
    countersFramePending = true;
    countersFrameId = requestAnimationFrame(() => {
      countersFramePending = false;
      countersFrameId = null;
      paintCounters();
    });
  }

  function onCountsChanged({ detail }) {
    Object.assign(work[detail.kind], { visible: detail.visible, total: detail.total });
    workCountsStale[detail.kind] = false;
    schedulePaintCounters();
  }

  function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function paintCounters() {
    const overallRollup = model().rollup();
    const overall = overallRollup.attention;
    const unfiltered = !workFilter.project && !workFilter.campaign && !workFilter.attention;
    if (workCountsStale.tasks) {
      work.tasks.total = overallRollup.openTasks;
      if (unfiltered) work.tasks.visible = overallRollup.openTasks;
    }
    if (workCountsStale.campaigns) {
      work.campaigns.total = overallRollup.openCampaigns;
      if (unfiltered) work.campaigns.visible = overallRollup.openCampaigns;
    }
    const decisions = decisionsInScope();
    const here = decisions.length;
    const clearable = decisions.filter(d => DISMISSABLE[d.kind]).length;
    const clearBtn = document.getElementById('work-clear-failed');
    if (clearBtn) {
      clearBtn.hidden = clearable === 0;
      clearBtn.disabled = clearing;
    }
    setText('work-clear-failed-count', clearable ? String(clearable) : '');
    for (const badge of document.querySelectorAll('#nav-tab-work .nav-badge')) {
      badge.hidden = overall === 0;
      badge.textContent = overall || '';
    }
    const tab = document.getElementById('nav-tab-work');
    if (tab) tab.title = overall ? `${overall} need${overall === 1 ? 's' : ''} a decision` : 'Nothing needs a decision';
    setText('work-attention-count', formatScope(here, overall));
    setText('work-tasks-count', formatScope(work.tasks.visible, work.tasks.total));
    setText('work-campaigns-count', formatScope(work.campaigns.visible, work.campaigns.total));
    document.getElementById('work-attention-toggle')?.setAttribute('aria-pressed', String(workFilter.attention));
    paintScope();
    paintQueue(decisions);
  }

  // ── Work filters + phone segmented control ─────────────────────────────

  const INACTIVE_PROJECT_STATES = new Set(['archived', 'completed', 'abandoned', 'tabled', 'retired']);

  function projectFilterState(project) {
    if (!project || !project.id) return 'active';
    if (project.retired) return 'retired';
    return String(model().projectState(project.id) || 'active').toLowerCase();
  }

  function refreshProjectFilter() {
    const select = document.getElementById('work-project-filter');
    if (!select) return;
    const projects = window.SynapseInput?.projects || [];
    const entries = projects
      .filter(p => p && p.id && p.sealed !== true)
      .map(p => [p.id, p.displayName || p.id, projectFilterState(p)]);
    const activeEntries = entries.filter(([, , state]) => !INACTIVE_PROJECT_STATES.has(state));
    const inactiveEntries = entries.filter(([, , state]) => INACTIVE_PROJECT_STATES.has(state));
    const key = JSON.stringify([activeEntries, inactiveEntries]);
    if (key !== filterOptionsKey) {
      filterOptionsKey = key;
      select.replaceChildren();
      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = 'All projects';
      select.append(allOpt);
      const appendGroup = (label, list) => {
        if (!list.length) return;
        const group = document.createElement('optgroup');
        group.label = label;
        for (const [id, text] of list) {
          const option = document.createElement('option');
          option.value = id;
          option.textContent = text;
          group.append(option);
        }
        select.append(group);
      };
      appendGroup('Active', activeEntries);
      appendGroup('Archived & completed', inactiveEntries);
    }
    select.value = entries.some(([id]) => id === workFilter.project) ? workFilter.project : '';
    if (entries.length && workFilter.project !== select.value) Object.assign(workFilter, { project: select.value, campaign: '' });
  }

  // Empty state for the Work view lists (built with textContent — no markup
  // from data). `action` is handled by onEmptyAction below.
  function renderWorkEmpty(panel, { title, sentence, action, label, filtered }) {
    const empty = document.createElement('div');
    empty.className = 'work-empty' + (filtered ? ' work-empty--filtered' : '');
    const head = document.createElement('strong');
    head.textContent = title;
    empty.appendChild(head);
    if (sentence) {
      const body = document.createElement('span');
      body.textContent = sentence;
      empty.appendChild(body);
    }
    if (action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'work-empty-action';
      btn.dataset.action = action;
      btn.textContent = label;
      empty.appendChild(btn);
    }
    panel.appendChild(empty);
  }

  // A gate, an approval, a recovery verdict, a sign-off, or a failure is a
  // decision. Paused work is a choice someone already made, so it stays out.
  function campaignInScope(projectId, campaign) {
    if (!(!workFilter.project || projectId === workFilter.project)
      || !(!workFilter.campaign || campaign.id === workFilter.campaign)) return false;
    if (!workFilter.attention) return true;
    if (model().projectState(projectId) !== 'active') return false;
    // A failed campaign is a decision until acknowledged; anything dead (failed,
    // terminal, abandoned project) has no live gate to decide.
    if (isCampaignFailed(campaign)) return !isCampaignFailureAcknowledged(campaign);
    const dead = isCampaignDead(campaign, model().projectState(projectId));
    // campaignSignoffKind ignores dead. A terminal campaign must not re-enter
    // attention on a stale recoveryStatus just because that helper would say so.
    const signoffKind = dead ? null : campaignSignoffKind(campaign);
    return campaign.status === 'awaiting_approval'
      || signoffKind != null
      || (!dead && (campaign.milestones || []).some(isGate));
  }
  function taskInScope(projectId, task) {
    return (!workFilter.project || projectId === workFilter.project)
      && (!workFilter.campaign || task.campaignId === workFilter.campaign)
      && (!workFilter.attention || (model().projectState(projectId) === 'active'
        && ((isTaskFailed(task) && !isTaskDismissed(task)) || isTaskAwaitingOperator(task))));
  }

  /** Scope both lists. A campaign only means something inside its project. */
  function setWorkFilter(patch) {
    const next = { ...workFilter, ...patch };
    if (patch && 'project' in patch && !('campaign' in patch) && patch.project !== workFilter.project) next.campaign = '';
    if (!next.project) next.campaign = '';
    Object.assign(workFilter, next);
    queueOpen = false;
    refreshProjectFilter();
    renderWorkLists();
    flushPaintCounters();
    if (currentView === 'work' || (patch && 'project' in patch)) void hydrateWork();
    window.dispatchEvent(new CustomEvent('synapse:work-scope-changed'));
  }

  // ── Decision queue ─────────────────────────────────────────────────────
  // What is waiting on a person, most blocking first. Each row says what kind
  // of decision it is and opens the place where it can be made.
  // Recovery and sign-off copy come from decisionKindText. Sign-off is not a
  // recovery: no ↻ glyph and no "Review recovery" wording. paintQueue appends
  // milestone progress to a sign-off row when the tree has milestones.
  const DECISIONS = {
    gate: ['◆', 'Approve gate', 'Review'],
    awaiting: ['◆', 'Approve campaign', 'Review'],
    'awaiting-operator-task': ['◆', 'Awaiting operator', 'Open'],
    recovery: ['↻', decisionKindText('recovery'), 'Review'],
    signoff: ['✓', decisionKindText('signoff'), 'Review'],
    'failed-campaign': ['✕', 'Campaign failed', 'Open'],
    'failed-task': ['✕', 'Task failed', 'Open'],
  };
  const DECISION_ORDER = Object.keys(DECISIONS);
  // Failures are the decisions an operator can settle by acknowledging them.
  const DISMISSABLE = {
    'failed-campaign': { path: d => { const { projectId, campaignId } = parseKey(d.key); return `/api/projects/${encodeURIComponent(projectId)}/campaigns/${encodeURIComponent(campaignId)}/acknowledge`; } },
    'failed-task': { path: d => { const { projectId, taskId } = parseKey(d.key); return `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/dismiss`; } },
  };
  let clearing = false;
  const QUEUE_PREVIEW = 4;
  let queueOpen = false;
  let queueFingerprint = '';

  /** Same items the attention count adds up, narrowed to the Work scope. */
  function decisionsInScope() {
    return model().rollup(workFilter.project || null).decisions
      .filter(d => DECISIONS[d.kind] && (!workFilter.campaign || parseKey(d.key).campaignId === workFilter.campaign))
      .sort((a, b) => DECISION_ORDER.indexOf(a.kind) - DECISION_ORDER.indexOf(b.kind));
  }

  /** Campaign record on the workspace tree for a decision key, or null. */
  function campaignOnTree(key) {
    const { projectId, campaignId } = parseKey(key);
    if (!projectId || !campaignId) return null;
    const project = model().tree().projects.find(p => p.id === projectId);
    if (!project) return null;
    const node = project.campaigns.find(c => c.id === campaignId)
      || project.history.find(c => c.id === campaignId);
    return node?.campaign ?? null;
  }

  function paintQueue(decisions) {
    const queue = document.getElementById('work-queue');
    if (!queue) return;
    const names = new Map((window.SynapseInput?.projects || []).map(p => [p.id, p.displayName || p.id]));
    const fingerprint = JSON.stringify([decisions, queueOpen, workFilter.project, [...names]]);
    if (fingerprint === queueFingerprint) return;
    queueFingerprint = fingerprint;
    queue.hidden = decisions.length === 0;
    repaint(document.getElementById('work-queue-list'), () => {
      document.getElementById('work-queue-list').replaceChildren(...decisions.slice(0, queueOpen ? undefined : QUEUE_PREVIEW).map(decision => {
        const { projectId, campaignId, taskId } = parseKey(decision.key);
        const [glyph, mapped, verb] = DECISIONS[decision.kind];
        const what = decision.kind === 'signoff'
          ? decisionKindText('signoff', milestoneProgress(campaignOnTree(decision.key)))
          : mapped;
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'work-decision is-' + decision.kind;
        row.dataset.focusKey = decision.kind + ':' + decision.key + ':' + (decision.milestoneId || '');
        const reasonText = typeof decision.errorSummary === 'string' ? decision.errorSummary.trim() : '';
        const parts = [
          ['glyph', glyph],
          ['what', what],
          ['label', decision.label],
          ...(reasonText ? [['reason', reasonText]] : []),
          ['project', workFilter.project ? '' : names.get(projectId) || projectId],
          ['verb', verb],
        ];
        for (const [cls, text] of parts) {
          const span = document.createElement('span');
          span.className = 'decision-' + cls;
          span.textContent = text;
          if (cls === 'glyph') span.setAttribute('aria-hidden', 'true');
          if (cls === 'reason') span.title = text;
          row.append(span, ' ');
        }
        row.addEventListener('click', () => (taskId ? window.SynapseTasks.openTaskDetail(projectId, taskId) : window.SynapseCampaigns.openCampaignDetail(projectId, campaignId)));
        const li = document.createElement('li');
        li.append(row);
        if (DISMISSABLE[decision.kind]) {
          li.className = 'work-decision-row';
          if (decision.kind === 'failed-task' && window.SynapseAuth?.userRole !== 'viewer') {
            const requeue = document.createElement('button');
            requeue.type = 'button';
            requeue.className = 'work-decision-requeue';
            requeue.textContent = 'Requeue';
            requeue.setAttribute('aria-label', `Requeue failed task: ${decision.label}`);
            requeue.addEventListener('click', () => window.SynapseTasks.requeueTask(projectId, taskId, requeue));
            li.append(requeue);
          }
          const dismiss = document.createElement('button');
          dismiss.type = 'button';
          dismiss.className = 'work-decision-dismiss';
          dismiss.textContent = 'Dismiss';
          dismiss.title = decision.kind === 'failed-task' ? 'Dismiss this failed task' : 'Acknowledge this failed campaign';
          dismiss.setAttribute('aria-label', `${dismiss.title}: ${decision.label}`);
          dismiss.dataset.dismissKind = decision.kind;
          dismiss.dataset.dismissKey = decision.key;
          li.append(dismiss);
        }
        return li;
      }));
    });
    const more = document.getElementById('work-queue-more');
    more.hidden = decisions.length <= QUEUE_PREVIEW;
    more.textContent = queueOpen ? 'Show fewer' : `Show all ${decisions.length}`;
    more.setAttribute('aria-expanded', String(queueOpen));
  }

  // ── Dismiss failures ────────────────────────────────────────────────────
  /** One acknowledgement request per failure; rejects when any of them fails. */
  async function dismissDecisions(list) {
    const authFetch = window.SynapseWebSocket?.authFetch;
    if (!authFetch) throw new Error('Not connected');
    await Promise.all(list.map(async decision => {
      const res = await authFetch(DISMISSABLE[decision.kind].path(decision), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    }));
  }

  /** Refetch exactly what a dismissal can change: the task list, and the campaigns of the projects touched. */
  async function refreshAfterDismiss(decisions) {
    const store = window.SynapseWorkspaceModel.store;
    const projects = new Set(decisions.map(d => parseKey(d.key).projectId));
    await Promise.all([store.loadTasks(), ...[...projects].map(pid => store.ensureCampaigns(pid, { force: true }))]);
  }

  /** Dismiss the given failures (default: every one in the Work scope). The badge repaints from the refetched data. */
  async function clearFailed(only = null) {
    if (clearing) return;
    const list = only ?? decisionsInScope().filter(d => DISMISSABLE[d.kind]);
    if (!list.length) return;
    clearing = true;
    flushPaintCounters();
    try {
      await dismissDecisions(list);
      window.SynapseMessages?.showToast?.(`${list.length === 1 ? 'Failure' : `${list.length} failures`} dismissed`, 'success');
    } catch (err) {
      window.SynapseMessages?.showToast?.(`Dismiss failed: ${err.message}`, 'error');
    } finally {
      try { await refreshAfterDismiss(list); } finally { clearing = false; flushPaintCounters(); }
    }
  }

  function onQueueDismiss(ev) {
    const btn = ev.target.closest('.work-decision-dismiss');
    if (!btn) return;
    ev.stopPropagation();
    const decision = decisionsInScope().find(d => d.kind === btn.dataset.dismissKind && d.key === btn.dataset.dismissKey);
    if (decision) clearFailed([decision]);
  }

  function paintScope() {
    const scope = document.getElementById('work-scope');
    if (!scope) return;
    const project = window.SynapseInput?.projects?.find(p => p.id === workFilter.project);
    const campaign = workFilter.campaign && model().campaignsOf(workFilter.project).find(c => c.id === workFilter.campaign);
    scope.hidden = !project && !workFilter.attention;
    setText('work-scope-label', [project && (project.displayName || project.id), workFilter.campaign && (campaign?.title || 'Campaign unavailable'),
      workFilter.attention && 'Needs decision'].filter(Boolean).join(' › '));
  }

  /** Rebuild a list without losing the reader's place: scroll position and focused row stay. */
  function repaint(panel, paint) {
    const scroller = panel.closest('.work-col') || panel;
    const top = scroller.scrollTop;
    const key = panel.contains(document.activeElement) ? document.activeElement.closest('[data-focus-key]')?.dataset.focusKey : null;
    paint();
    scroller.scrollTop = top;
    if (key) panel.querySelector(`[data-focus-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }

  function setWorkList(list) {
    const view = document.getElementById('work-view');
    if (!view) return;
    view.dataset.workList = list === 'tasks' ? 'tasks' : 'campaigns';
    for (const tab of view.querySelectorAll('[data-work-list]')) {
      tab.setAttribute('aria-selected', String(tab.dataset.workList === view.dataset.workList));
    }
  }

  // Empty-state actions (Work view, Fleet) are one delegated listener: the
  // renderers only emit data-action.
  function onEmptyAction(ev) {
    const btn = ev.target.closest('.work-empty-action[data-action], .fleet-empty-action[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'clear-filter') setWorkFilter({ project: '', campaign: '', attention: false });
    else if (action === 'work') show('work');
    else if (action === 'projects') {
      show('projects');
      document.getElementById('input')?.focus();
    }
  }

  // ── Global shortcuts (keyboard map in keyboard-navigation.css) ─────────

  function onGlobalKey(ev) {
    if (ev.defaultPrevented || ev.altKey) return;
    // A field that is no longer rendered (its modal just closed) does not count:
    // the browser hands focus back to <body> only at the next rendering step.
    const target = ev.target;
    const inTextField = target instanceof Element && target.getClientRects().length > 0
      && (TEXT_FIELD.test(target.tagName) || target.isContentEditable);
    // An open overlay owns the keyboard: no shortcut may move focus behind it.
    if (document.querySelector('dialog[open], .modal-overlay.visible, .modal-base-overlay.visible')) return;
    if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && (ev.key === 'k' || ev.key === 'K')) {
      ev.preventDefault();
      // Phone/tablet: the search box lives in the drawer.
      if (window.innerWidth <= 1024 && document.getElementById('sidebar')?.classList.contains('sidebar-collapsed')) {
        window.SynapseSidebar?.expandSidebar(false);
        window.SynapseSidebar?.syncMobileBackdrop();
      }
      document.getElementById('project-search')?.focus();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key === ',') {
      if (inTextField) return;
      ev.preventDefault();
      document.getElementById('btn-settings')?.click();
      return;
    }
    if (ev.key === '/' && !ev.ctrlKey && !ev.metaKey && !inTextField) {
      const input = document.getElementById('input');
      if (!input || input.offsetParent === null) return;
      ev.preventDefault();
      input.focus();
    }
  }

  // ── Init ───────────────────────────────────────────────────────────────

  window.addEventListener(COUNTS_EVENT, onCountsChanged);
  document.addEventListener('click', onEmptyAction);
  document.addEventListener('keydown', onGlobalKey);

  function init() {
    initTabs();
    document.getElementById('work-project-filter')?.addEventListener('change', (ev) => setWorkFilter({ project: ev.target.value }));
    document.getElementById('work-clear-failed')?.addEventListener('click', () => clearFailed());
    document.getElementById('work-queue-list')?.addEventListener('click', onQueueDismiss);
    document.getElementById('work-attention-toggle')?.addEventListener('click', () => setWorkFilter({ attention: !workFilter.attention }));
    for (const tab of document.querySelectorAll('#work-view [data-work-list]')) {
      tab.addEventListener('click', () => setWorkList(tab.dataset.workList));
    }
    document.getElementById('work-queue-more')?.addEventListener('click', () => { queueOpen = !queueOpen; paintQueue(decisionsInScope()); });
    document.getElementById('work-scope-clear')?.addEventListener('click', () => setWorkFilter({ project: '', campaign: '', attention: false }));
    window.SynapseWorkspaceModel.store.subscribe(() => {
      if (currentView !== 'work') {
        workCountsStale.tasks = true;
        workCountsStale.campaigns = true;
      } else {
        refreshProjectFilter();
      }
      schedulePaintCounters();
    });
    setWorkList('campaigns');
    flushPaintCounters();
    document.body.dataset.view = currentView;
    // Prs keeps its own open/closed bookkeeping: showing its view (desktop tab,
    // phone bottom bar, arrow keys) opens it, leaving the view closes it.
    window.addEventListener(VIEW_EVENT, (ev) => {
      if (ev?.detail?.view === 'prs') window.SynapsePrs?.open?.();
      else window.SynapsePrs?.close?.();
    });
  }

  window.SynapseShellNav = {
    VIEWS,
    show,
    init,
    counts,
    setWorkFilter,
    clearFailed,
    taskInScope,
    campaignInScope,
    repaint,
    workFilter,
    renderWorkEmpty,
    flushCounters: flushPaintCounters,
    get current() { return currentView; },
  };
})();
