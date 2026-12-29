/**
 * @module campaigns.js
 * @domain Campaign Management & Detail View
 * @description Campaign list, detail overlay, pause/resume, constraints,
 *   routing decisions, closeout view, and campaign selector utilities.
 *
 * @namespace window.SynapseCampaigns
 * @exports {
 *   refreshCampaigns(): void,
 *   refreshCampaignList(projectId: string, shouldRender: boolean): void,
 *   openCampaignDetail(projectId: string, campaignId: string): void,
 *   closeCampaignDetail(): void,
 *   renderCampaigns(): void,
 *   renderCampaignDetail(camp: Object, projectId: string): void,
 *   pauseCampaign(projectId: string, campaignId: string): void,
 *   resumeCampaign(projectId: string, campaignId: string): void,
 *   retireCampaign(projectId: string, campaignId: string, campaignTitle: string): void,
 *   reviveCampaign(projectId: string, campaignId: string, campaignTitle: string): void,
 *   isRetirableStatus(status: string): boolean,
 *   submitConstraint(): void,
 *   appendLiveRoutingDecision(projectId: string, campaignId: string): void,
 *   campaignAction(projectId: string, campaignId: string, action: string): void,
 *   campaignsCache: Object
 * }
 * @depends window.SynapseWebSocket.authFetch
 *          window.SynapseTasks.tasksCache
 *          window.SynapseHealth.escapeHtml, formatDuration, formatTimestamp
 *          window.SynapseTracing.getJaegerUrlSync
 * @init init() — call after DOMContentLoaded
 */
import {
  isGate, milestoneTaskIds, TERMINAL_CAMPAIGN_STATUSES,
  isMilestoneBoundaryHeld, milestoneBoundaryGate, MILESTONE_RECONCILE_STATUSES,
  campaignSignoffKind, campaignSignoffPresentation,
} from './workspace-model.js';
import { isProjectExpandedInTree, projectState } from './project-tree.js';
import { isSafeHref } from './markdown-sanitize.js';

(function () {
  'use strict';

  // --- State ---
  // Campaign lists live in the store the workspace tree reads too.
  const workspace = () => window.SynapseWorkspaceModel.store;
  const cachedCampaigns = () => workspace().model.campaignsByProject();
  let openDispatchDecisionId = null;
  let openDispatchDetailRow = null;
  let dispatchDecisionFetchSeq = 0;
  let campaignOverlayListenersBound = false;
  let detailReturnFocus = null;

  // ── Retirement ─────────────────────────────────────────────────────────
  // 'retired' means deliberately abandoned — NOT failed. It never takes error
  // styling, never sits with the failed campaigns, and never counts toward a
  // failure total. It is also reversible, so every retired surface carries
  // the way back (Revive).
  // `queued` included: CAMPAIGN_TRANSITIONS allows queued -> retired, and a campaign
  // that never started is exactly the kind an operator abandons (2026-08-20).
  const RETIRABLE_STATUSES = ['queued', 'active', 'paused', 'awaiting_approval', 'needs_review', 'cycling'];
  const RETIRE_REASON_MIN = 10;
  // .camp-status.retired / .td-status.retired have no stylesheet rules yet,
  // and an unstyled status chip reads as "broken", so the muted treatment
  // rides inline — the same approach the recovery banner below already uses.
  const RETIRED_MUTED = 'var(--text-faint,#8b8f98)';
  const RETIRED_CHIP_STYLE = 'background:var(--surface-2,#22252b);color:' + RETIRED_MUTED +
    ';border:1px solid var(--border,#3a3f46)';
  const RETIRED_PANEL_STYLE = 'background:var(--surface-2,#22252b);border:1px solid var(--border,#3a3f46);border-radius:6px';
  const MONO_TRUNCATE_STYLE = 'font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow:hidden;' +
    'text-overflow:ellipsis;white-space:nowrap';
  const RETIRED_BADGE_HTML = '<span class="camp-retired-badge" style="' + RETIRED_CHIP_STYLE +
    ';margin-left:6px;padding:1px 5px;border-radius:3px;font-size:9px;text-transform:uppercase;letter-spacing:.05em"' +
    ' title="Retired project \u2014 deliberately abandoned, reversible">retired</span>';

  function isRetirableStatus(status) {
    return RETIRABLE_STATUSES.indexOf(String(status || '')) !== -1;
  }

  // Absolute local time: "when was this abandoned" is a fact read once, not
  // a live-updating age like the dispatch timestamps.
  function formatRetiredWhen(value) {
    if (!value) return '';
    const d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return d.toLocaleString();
  }

  function campStatusBadgeHtml(status, esc) {
    const s = String(status || 'unknown');
    if (s === 'retired') {
      return '<span class="camp-status retired" style="' + RETIRED_CHIP_STYLE +
        '" title="Deliberately retired \u2014 not a failure">retired</span>';
    }
    return '<span class="camp-status ' + esc(s) + '">' + esc(s.replaceAll('_', ' ')) + '</span>';
  }

  // Neutral, low-weight card buttons: retirement is consequential and
  // deliberate, but it is neither the primary approve action nor a failure.
  function campRetireActionHtml(action, projectId, campaignId, campaignTitle, esc) {
    const isRevive = action === 'revive';
    const style = 'padding:2px 8px;font-size:10px;font-family:inherit;background:transparent;' +
      'border:1px solid var(--border,#3a3f46);border-radius:4px;cursor:pointer;color:' +
      (isRevive ? 'var(--text,#d8dbe0)' : RETIRED_MUTED);
    return '<button type="button" class="camp-action-btn ' + (isRevive ? 'camp-revive-btn' : 'camp-retire-btn') + '"' +
      ' data-camp-action="' + (isRevive ? 'revive' : 'retire') + '"' +
      ' data-project="' + esc(projectId) + '"' +
      ' data-campaign="' + esc(campaignId) + '"' +
      ' data-camp-title="' + esc(campaignTitle || '') + '"' +
      ' style="' + style + '"' +
      ' title="' + (isRevive
        ? 'Revive \u2014 restore the archived branch and return this campaign to paused'
        : 'Retire \u2014 deliberately abandon this campaign (reversible)') + '">' +
      (isRevive ? 'Revive' : 'Retire') + '</button>';
  }

  function getEscapeHtml() {
    const esc = window.SynapseHealth && typeof window.SynapseHealth.escapeHtml === 'function'
      ? window.SynapseHealth.escapeHtml
      : null;
    if (esc) return esc;
    return function (value) {
      return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    };
  }

  function clearOpenDispatchDetailRow() {
    if (openDispatchDetailRow && openDispatchDetailRow.parentNode) {
      openDispatchDetailRow.parentNode.removeChild(openDispatchDetailRow);
    }
    openDispatchDetailRow = null;
    openDispatchDecisionId = null;
    dispatchDecisionFetchSeq += 1;
  }

  function createDispatchDetailRow(anchorRow) {
    if (!anchorRow || !anchorRow.parentNode) return null;
    const detailRow = document.createElement('tr');
    detailRow.className = 'rd-detail-row';
    const detailCell = document.createElement('td');
    detailCell.colSpan = 5;
    detailCell.innerHTML = '<div class="routing-rationale-panel"><div class="rd-loading">Loading routing rationale...</div></div>';
    detailRow.appendChild(detailCell);
    anchorRow.parentNode.insertBefore(detailRow, anchorRow.nextSibling);
    openDispatchDetailRow = detailRow;
    return detailRow.querySelector('.routing-rationale-panel');
  }

  function renderDecisionError(message, dispatchId, allowRetry, esc) {
    const safe = esc || getEscapeHtml();
    let html = '<div class="rr-error">' + safe(message) + '</div>';
    if (allowRetry && dispatchId) {
      html += '<div class="rr-error-actions"><button type="button" class="rr-retry" data-dispatch-id="' + safe(dispatchId) + '">Retry</button></div>';
    }
    return html;
  }

  function fetchDispatchDecision(dispatchId, panel) {
    if (!dispatchId || !panel) return;
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    const esc = getEscapeHtml();
    if (!authFetch) {
      panel.innerHTML = renderDecisionError('Failed to load decision details', dispatchId, true, esc);
      return;
    }

    panel.innerHTML = '<div class="rd-loading">Loading routing rationale...</div>';
    const requestSeq = ++dispatchDecisionFetchSeq;
    authFetch('/api/dispatch-log/' + encodeURIComponent(dispatchId) + '/decision')
      .then(function (r) {
        if (requestSeq !== dispatchDecisionFetchSeq) return null;
        if (r.status === 404) return { __notFound: true };
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (decision) {
        if (requestSeq !== dispatchDecisionFetchSeq) return;
        if (!decision || !openDispatchDetailRow || !panel.isConnected) return;
        if (decision.__notFound) {
          panel.innerHTML = renderDecisionError('Record not available', null, false, esc);
          return;
        }
        panel.innerHTML = renderRoutingRationale(decision, esc);
        panel.__routingDecision = decision;
      })
      .catch(function () {
        if (requestSeq !== dispatchDecisionFetchSeq) return;
        if (!openDispatchDetailRow || !panel.isConnected) return;
        panel.innerHTML = renderDecisionError('Failed to load decision details', dispatchId, true, esc);
      });
  }

  // --- Trace Link Utilities ---
  function renderTraceLink(traceId) {
    if (!traceId || typeof traceId !== 'string' || traceId.trim().length === 0) {
      return null;
    }

    const jaegerUrl = window.SynapseTracing && window.SynapseTracing.getJaegerUrlSync
      ? window.SynapseTracing.getJaegerUrlSync(traceId)
      : null;

    if (!jaegerUrl) {
      return {
        disabled: true,
        text: 'Tracing disabled',
      };
    }

    return {
      disabled: false,
      url: jaegerUrl,
      text: 'View Trace',
    };
  }

  function buildTraceLinkHtml(traceId, esc) {
    const traceLink = renderTraceLink(traceId);
    if (!traceLink) {
      return '<span class="trace-link trace-link-disabled" title="No trace ID available">No trace ID</span>';
    }
    if (traceLink.disabled || !isSafeHref(traceLink.url)) {
      const title = traceLink.disabled ? 'Tracing is not configured' : 'Invalid trace URL';
      const label = traceLink.disabled ? (traceLink.text || 'Tracing disabled') : 'Tracing disabled';
      return '<span class="trace-link trace-link-disabled" title="' + title + '">' + esc(label) + '</span>';
    }
    return '<a href="' + esc(traceLink.url) + '" target="_blank" rel="noopener noreferrer" class="trace-link-btn" data-trace-id="' + esc(traceId) + '">' +
      '<span class="trace-link-icon">\uD83D\uDD0D</span>' +
      '<span class="trace-link-text">' + esc(traceLink.text) + '</span></a>';
  }

  // --- Pure calculation helpers ---

  function countTaskStatuses(tasks) {
    if (!Array.isArray(tasks)) return {};
    const counts = {};
    for (let i = 0; i < tasks.length; i++) {
      const s = tasks[i].status || 'unknown';
      counts[s] = (counts[s] || 0) + 1;
    }
    return counts;
  }

  function calculateMilestoneProgress(tasks, milestoneStatus) {
    if (milestoneStatus === 'completed') return 100;
    if (!Array.isArray(tasks) || tasks.length === 0) return 0;
    const done = tasks.filter(function (t) {
      return t.status === 'completed' || t.status === 'done';
    }).length;
    return Math.round((done / tasks.length) * 100);
  }

  function calculateCampaignProgress(milestones) {
    if (!Array.isArray(milestones) || milestones.length === 0) return 0;
    const total = milestones.reduce(function (sum, m) {
      return sum + (m.progress != null ? m.progress : (m.status === 'completed' ? 100 : 0));
    }, 0);
    return Math.round(total / milestones.length);
  }

  function aggregateTaskPipeline(milestones) {
    if (!Array.isArray(milestones)) return {};
    const totals = {};
    for (let i = 0; i < milestones.length; i++) {
      const tasks = milestones[i].tasks || [];
      for (let j = 0; j < tasks.length; j++) {
        const s = tasks[j].status || 'unknown';
        totals[s] = (totals[s] || 0) + 1;
      }
    }
    return totals;
  }

  function normalizeMilestones(milestones, taskMap) {
    if (!Array.isArray(milestones)) return [];
    return milestones.map(function (m) {
      const tasks = milestoneTaskIds(m).map(function (tid) {
        return (taskMap && taskMap[tid]) ? taskMap[tid] : { id: tid, status: 'unknown' };
      });
      return {
        id: m.id,
        title: m.title || m.name || 'Untitled',
        status: m.status || 'pending',
        tasks: tasks,
        progress: calculateMilestoneProgress(tasks, m.status),
        blockedBy: m.blockedBy || [],
        boundaryHeld: isMilestoneBoundaryHeld(m),
        boundaryGate: milestoneBoundaryGate(m),
      };
    });
  }

  function normalizeCampaign(campaign, allTasks) {
    if (!campaign) return createEmptyCampaignViewModel();
    // Build a task lookup map
    const taskMap = {};
    if (Array.isArray(allTasks)) {
      for (let i = 0; i < allTasks.length; i++) {
        taskMap[allTasks[i].id] = allTasks[i];
      }
    }
    const milestones = normalizeMilestones(campaign.milestones || [], taskMap);
    const progress = calculateCampaignProgress(milestones);
    return {
      id: campaign.id,
      title: campaign.title || campaign.name || 'Untitled',
      description: campaign.description || '',
      status: campaign.status || 'unknown',
      milestones: milestones,
      progress: progress,
      createdAt: campaign.createdAt,
      updatedAt: campaign.updatedAt,
      completedAt: campaign.completedAt,
      traceContext: campaign.traceContext || null,
    };
  }

  function createEmptyCampaignViewModel() {
    return {
      id: null,
      title: '',
      description: '',
      status: 'unknown',
      milestones: [],
      progress: 0,
      createdAt: null,
      updatedAt: null,
      completedAt: null,
      traceContext: null,
    };
  }

  // --- Campaign Management ---

  let openCampaignDetailSeq = 0;

  function closeCampaignDetail() {
    openCampaignDetailSeq++;
    const overlay = document.getElementById('campaign-detail-overlay');
    if (overlay) overlay.classList.remove('visible');
    clearOpenDispatchDetailRow();
    // Focus returns to the card that opened the overlay — unless another
    // detail overlay is still up (the Escape ladder closes one at a time).
    const otherOpen = !!document.querySelector('#task-detail-overlay.visible');
    if (!otherOpen && detailReturnFocus && detailReturnFocus.isConnected) detailReturnFocus.focus();
    detailReturnFocus = null;
  }

  const TERMINAL_CAMPAIGN_STATES = { completed: 1, retired: 1, cancelled: 1, abandoned: 1, rejected: 1, failed: 1 };

  function backfillCheckpointsForProject(projectId) {
    if (!projectId || !window.SynapseCheckpoints || !window.SynapseCheckpoints.loadCheckpoints) return;
    if (window.SynapseInput && window.SynapseInput.activeProject && projectId !== window.SynapseInput.activeProject) return;
    var cps = workspace().model.campaignsOf(projectId);
    var activeCps = cps.filter(function (c) {
      return c && c.id && !TERMINAL_CAMPAIGN_STATES[String(c.status || '').toLowerCase()];
    }).slice(0, 4);
    activeCps.forEach(function (cp, idx) {
      setTimeout(function () {
        if (window.SynapseCheckpoints && window.SynapseCheckpoints.loadCheckpoints) {
          window.SynapseCheckpoints.loadCheckpoints(projectId, cp.id);
        }
      }, idx * 80);
    });
  }

  // Only fetch campaigns for active/expanded sidebar projects (or all projects
  // when the Work view is open), avoiding non-active N-project boot storms.
  function refreshCampaigns(opts = {}) {
    const projects = window.SynapseInput?.projects || [];
    const activeId = window.SynapseInput?.activeProject;
    const inWorkView = window.SynapseShellNav?.current === 'work';
    const force = opts?.force !== false;
    const targetProjectId = opts?.projectId || null;
    const store = workspace();
    const isEligible = (p) => {
      if (!p?.id || p.sealed === true) return false;
      if (inWorkView) return true;
      if (p.id === activeId) return true;
      if (projectState(p) !== 'active') return isProjectExpandedInTree(p, activeId);
      return true;
    };
    if (targetProjectId) {
      const targetProj = projects.find(p => p?.id === targetProjectId);
      if (!targetProj || targetProj.sealed === true) return Promise.resolve();
      if (!isEligible(targetProj)) {
        if (store.model.campaignLoadState(targetProjectId).status !== 'empty') store.invalidate(targetProjectId);
        return Promise.resolve();
      }
      if (force && store.model.campaignLoadState(targetProjectId).status !== 'empty') store.invalidate(targetProjectId);
      return store.ensureCampaigns(targetProjectId, { force })
        .then(() => backfillCheckpointsForProject(targetProjectId));
    }
    if (force) {
      for (const p of projects) {
        if (p?.id && !isEligible(p) && store.model.campaignLoadState(p.id).status !== 'empty') store.invalidate(p.id);
      }
    }
    const eligible = projects.filter(isEligible).map(p => p.id)
      .sort((a, b) => (b === activeId) - (a === activeId));
    if (eligible.length === 0) return Promise.resolve();
    return Promise.all(eligible.map(id => {
      if (force && store.model.campaignLoadState(id).status !== 'empty') store.invalidate(id);
      return store.ensureCampaigns(id, { force }).then(() => backfillCheckpointsForProject(id));
    }));
  }

  // `callback` may be a function or `true` (older callers asked for a repaint;
  // the store's update does that now).
  function refreshCampaignList(projectId, callback) {
    if (projectId) {
      // The caller just changed something: a request already in flight may
      // carry the state from before, so it is dropped, not joined.
      workspace().invalidate(projectId);
      return workspace().ensureCampaigns(projectId, { force: true, visible: true }).then(() => {
        backfillCheckpointsForProject(projectId);
        if (typeof callback === 'function') callback();
      });
    }
    if (typeof callback === 'function') callback();
    return Promise.resolve();
  }

  // ─── Group-collapse state (persisted) ────────────────────────────────────
  // Per-project collapse state for the campaigns panel.
  const CAMPS_COLLAPSED_KEY = 'synapse:ui:campaigns-groups-collapsed';
  function loadCollapsedCampGroups() {
    try { return new Set(JSON.parse(localStorage.getItem(CAMPS_COLLAPSED_KEY) || '[]')); }
    catch (_) { return new Set(); }
  }
  function saveCollapsedCampGroups(set) {
    try { localStorage.setItem(CAMPS_COLLAPSED_KEY, JSON.stringify([...set])); } catch (_) {}
  }

  // Presence means the operator opened the disclosure, so a fresh store starts
  // closed. Not __history__:open — that key belongs to History and must not
  // open this group.
  const ARCHIVED_PROJECTS_OPEN_KEY = '__archived_projects__:open';

  // Class hook for the status-implied Work decision buttons; panels.css styles
  // it only under .work-col with the accent tokens.
  const WORK_PRIMARY_CLASS = 'work-primary-btn';

  function isArchivedOrRetiredProject(projId) {
    const state = workspace().model.projectState(projId);
    if (state === 'archived' || state === 'abandoned') return true;
    const proj = window.SynapseInput?.projects?.find(p => p.id === projId) || null;
    return !!(proj && proj.retired);
  }

  function canPreviewProject(projId) {
    if (!projId) return false;
    const proj = window.SynapseInput?.projects?.find(p => p && p.id === projId) || null;
    if (!proj || proj.sealed === true || proj.retired === true) return false;
    return workspace().model.projectState(projId) === 'active';
  }

  function renderArchivedProjectsDisclosure(panel, campaignList, esc) {
    const byProject = new Map();
    for (const camp of campaignList) {
      if (!isArchivedOrRetiredProject(camp._projId)) continue;
      if (!byProject.has(camp._projId)) {
        const proj = window.SynapseInput?.projects?.find(p => p.id === camp._projId) || null;
        byProject.set(camp._projId, { displayName: proj?.displayName || camp._projId, campaigns: [] });
      }
      byProject.get(camp._projId).campaigns.push(camp);
    }
    const n = byProject.size;
    if (n === 0) return;

    const isOpen = loadCollapsedCampGroups().has(ARCHIVED_PROJECTS_OPEN_KEY);
    const groupEl = document.createElement('div');
    // Not camp-group / camp-group-retired: History matches any of those that
    // contain .camp-item-past. Rows are not .camp-item — liveCampaigns() reads
    // .camp-item:not(.camp-item-past), and allTextContents includes hidden nodes.
    groupEl.className = 'camp-archived-disclosure';

    const groupHeader = document.createElement('div');
    groupHeader.className = 'camp-group-header' + (isOpen ? '' : ' collapsed');
    groupHeader.title = 'Archived and retired projects';
    groupHeader.setAttribute('role', 'button');
    groupHeader.tabIndex = 0;
    groupHeader.setAttribute('aria-expanded', String(isOpen));
    const label = 'Archived & retired projects (' + n + ')';
    groupHeader.innerHTML =
      '<span class="camp-group-chevron">' + (isOpen ? '▼' : '▶') + '</span>' +
      '<span class="camp-group-title">' + esc(label) + '</span>';

    const groupBody = document.createElement('div');
    groupBody.className = 'camp-archived-body';
    if (!isOpen) groupBody.style.display = 'none';

    const toggleDisclosure = () => {
      const nowCollapsed = !groupHeader.classList.contains('collapsed');
      groupHeader.classList.toggle('collapsed');
      groupHeader.setAttribute('aria-expanded', String(!nowCollapsed));
      groupBody.style.display = nowCollapsed ? 'none' : '';
      const chev = groupHeader.querySelector('.camp-group-chevron');
      if (chev) chev.textContent = nowCollapsed ? '▶' : '▼';
      const s = loadCollapsedCampGroups();
      if (nowCollapsed) s.delete(ARCHIVED_PROJECTS_OPEN_KEY); else s.add(ARCHIVED_PROJECTS_OPEN_KEY);
      saveCollapsedCampGroups(s);
    };
    groupHeader.addEventListener('click', toggleDisclosure);
    groupHeader.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      toggleDisclosure();
    });

    const isViewerRole = window.SynapseAuth?.userRole === 'viewer';
    for (const [, group] of byProject) {
      const projectEl = document.createElement('div');
      projectEl.className = 'camp-archived-project';
      const name = document.createElement('div');
      name.className = 'camp-archived-project-name';
      name.textContent = group.displayName;
      projectEl.appendChild(name);
      for (const camp of group.campaigns) {
        const row = document.createElement('div');
        row.className = 'camp-archived-campaign';
        const head = document.createElement('div');
        head.className = 'camp-archived-campaign-main';
        head.setAttribute('role', 'button');
        head.tabIndex = 0;
        const title = document.createElement('span');
        title.className = 'camp-archived-campaign-name';
        title.textContent = camp.title || 'Untitled';
        head.appendChild(title);
        const badgeWrap = document.createElement('span');
        badgeWrap.className = 'camp-archived-campaign-status';
        badgeWrap.innerHTML = campStatusBadgeHtml(camp.status, esc);
        head.appendChild(badgeWrap);
        row.appendChild(head);
        if (camp.status === 'retired' && !isViewerRole) {
          const actions = document.createElement('div');
          actions.className = 'camp-actions';
          actions.innerHTML = campRetireActionHtml('revive', camp._projId, camp.id, camp.title, esc);
          row.appendChild(actions);
        }
        row.addEventListener('click', (e) => {
          if (e.target.closest && e.target.closest('[data-camp-action]')) return;
          openCampaignDetail(camp._projId, camp.id);
        });
        head.addEventListener('keydown', (e) => {
          if (e.target !== head || (e.key !== 'Enter' && e.key !== ' ')) return;
          e.preventDefault();
          openCampaignDetail(camp._projId, camp.id);
        });
        projectEl.appendChild(row);
      }
      groupBody.appendChild(projectEl);
    }

    groupEl.appendChild(groupHeader);
    groupEl.appendChild(groupBody);
    panel.appendChild(groupEl);
  }

  let campaignsDirty = false;
  function isWorkViewVisible() {
    const current = window.SynapseShellNav?.current;
    return !current || current === 'work';
  }

  function renderCampaigns() {
    const panel = document.getElementById('campaigns-panel');
    if (!panel) return;
    if (!isWorkViewVisible()) {
      campaignsDirty = true;
      return;
    }
    campaignsDirty = false;
    window.SynapseShellNav.repaint(panel, () => paintCampaigns(panel));
  }

  function paintCampaigns(panel) {
    panel.innerHTML = '';

    // Hardened esc (five-entity fallback) — same guarantee as the other
    // render paths in this file; identity fallbacks are an XSS footgun.
    const esc = getEscapeHtml();

    const allCampaigns = [];
    for (const [projId, camps] of Object.entries(cachedCampaigns())) {
      for (const c of camps) {
        allCampaigns.push({ ...c, _projId: projId });
      }
    }
    const nav = window.SynapseShellNav;
    const campaignList = allCampaigns.filter(c => nav.campaignInScope(c._projId, c));
    if (campaignList.length === 0) {
      nav.renderWorkEmpty(panel, allCampaigns.length === 0
        ? { title: 'No campaigns', sentence: 'Describe a goal in a project channel and Synapse plans one.', action: 'projects', label: 'Message the project' }
        : { title: 'No campaigns here', action: 'clear-filter', label: 'Show all work', filtered: true });
    }
    const open = list => list.filter(c => !TERMINAL_CAMPAIGN_STATUSES.has(c.status)).length;
    window.dispatchEvent(new CustomEvent('synapse:work-counts-changed', {
      detail: { kind: 'campaigns', visible: open(campaignList), total: open(allCampaigns) },
    }));
    if (campaignList.length === 0) return;

    // Most urgent first; finished work goes to History below.
    const statusOrder = { failed: 0, awaiting_approval: 1, needs_review: 1, active: 2, paused: 3, completed: 4, retired: 5 };
    campaignList.sort((a, b) => {
      const oa = statusOrder[a.status] ?? 99;
      const ob = statusOrder[b.status] ?? 99;
      if (oa !== ob) return oa - ob;
      return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    });

    // Completed and retired campaigns leave the live groups for History.
    // Archived/abandoned projects, and projects flagged retired, leave the live
    // groups for one collapsed disclosure. Tabled, active and completed stay live.
    const isHistory = c => TERMINAL_CAMPAIGN_STATUSES.has(c.status);
    const pastCamps = campaignList.filter(isHistory);
    const liveCamps = campaignList.filter(c => !isHistory(c) && !isArchivedOrRetiredProject(c._projId));

    const header = document.createElement('div');
    header.className = 'campaigns-header';
    header.innerHTML = `Campaigns <span class="camp-count">(${campaignList.length})</span>`;
    panel.appendChild(header);

    const multiProject = new Set(campaignList.map(c => c._projId)).size > 1;

    // Group campaigns by project. Each project gets a collapsible sub-header.
    // The sort above already runs over the flat list; preserve that order
    // within each group by walking campaignList in order and bucketing.
    const groups = new Map();  // projId → { displayName, retired, campaigns: [] }
    for (const camp of liveCamps) {
      if (!groups.has(camp._projId)) {
        const proj = window.SynapseInput?.projects?.find(p => p.id === camp._projId) || null;
        const displayName = proj?.displayName || camp._projId;
        // Retired projects keep their campaigns visible; they just sort below
        // the live ones (see the group ordering below).
        groups.set(camp._projId, { displayName, retired: !!(proj && proj.retired), campaigns: [] });
      }
      groups.get(camp._projId).campaigns.push(camp);
    }

    const collapsed = loadCollapsedCampGroups();
    const tasksByProj = workspace().model?.tasksByProject?.() || {};

    // Live projects first, retired projects after them — still listed, never
    // hidden.
    const orderedGroups = [...groups.entries()]
      .sort((a, b) => (a[1].retired ? 1 : 0) - (b[1].retired ? 1 : 0));

    for (const [projId, group] of orderedGroups) {
      const isCollapsed = collapsed.has(projId);
      const shortName = (group.displayName || '').length > 22
        ? group.displayName.substring(0, 20) + '…' : group.displayName;

      const groupEl = document.createElement('div');
      groupEl.className = 'camp-group' + (group.retired ? ' camp-group-retired-project' : '');
      if (group.retired) groupEl.style.opacity = '.78';
      groupEl.dataset.projId = projId;

      const previewable = canPreviewProject(projId);
      const previewActive = previewable && Boolean(window.SynapseViewer?.isPreviewing?.(projId));
      const groupPreviewBtnHtml = previewable
        ? `<button type="button" class="camp-group-preview-btn" data-preview-project="${esc(projId)}" aria-controls="project-viewer-pane" aria-pressed="${previewActive}" aria-expanded="${previewActive}" aria-label="Preview ${esc(group.displayName)}" title="Preview ${esc(group.displayName)}">Preview</button>`
        : '';

      const groupHeader = document.createElement('div');
      groupHeader.className = 'camp-group-header' + (isCollapsed ? ' collapsed' : '');
      groupHeader.title = group.retired
        ? group.displayName + ' \u2014 retired project'
        : group.displayName;
      groupHeader.innerHTML =
        `<span class="camp-group-chevron">${isCollapsed ? '▶' : '▼'}</span>` +
        `<span class="camp-group-title">${esc(shortName)}</span>` +
        (group.retired ? RETIRED_BADGE_HTML : '') +
        groupPreviewBtnHtml +
        `<span class="camp-group-count">${group.campaigns.length}</span>`;

      const groupPreviewBtn = groupHeader.querySelector('.camp-group-preview-btn');
      if (groupPreviewBtn) {
        groupPreviewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          window.SynapseViewer?.toggleProject?.(projId);
        });
      }

      const groupBody = document.createElement('div');
      groupBody.className = 'camp-group-body';
      if (isCollapsed) groupBody.style.display = 'none';

      groupHeader.addEventListener('click', () => {
        const nowCollapsed = !groupHeader.classList.contains('collapsed');
        groupHeader.classList.toggle('collapsed');
        groupBody.style.display = nowCollapsed ? 'none' : '';
        const chev = groupHeader.querySelector('.camp-group-chevron');
        if (chev) chev.textContent = nowCollapsed ? '▶' : '▼';
        const s = loadCollapsedCampGroups();
        if (nowCollapsed) s.add(projId); else s.delete(projId);
        saveCollapsedCampGroups(s);
      });

      groupEl.appendChild(groupHeader);

      for (const camp of group.campaigns) {
      const item = document.createElement('div');
      const isScoped = nav.workFilter.campaign === camp.id && nav.workFilter.project === camp._projId;
      item.className = 'camp-item' + (isScoped ? ' is-selected' : '');

      const ms = camp.milestones || [];
      const total = ms.length;
      const completedMs = ms.filter(m => m.status === 'completed').length;
      const activeMilestones = ms
        .filter(m => m.status === 'active')
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      const pct = total > 0 ? Math.round((completedMs / total) * 100) : (camp.percentComplete || 0);

      const projDisplay = multiProject
        ? (window.SynapseInput?.projects?.find(p => p.id === camp._projId)?.displayName || camp._projId)
        : '';

      const priorityBadge = camp.priority && camp.priority !== 'normal'
        ? `<span class="camp-status priority-badge ${esc(camp.priority)}" style="background:var(--accent-bg);color:var(--accent)">${esc(camp.priority)}</span>`
        : '';

      // Recovery scan verdict (campaign-recovery.js): interrupted campaigns
      // with non-resumable tasks need an operator decision.
      const recoveryBadge = camp.recoveryStatus === 'needs_review'
        ? `<span class="camp-status failed" title="Interrupted with non-resumable tasks — review, then resume or fail">needs review</span>`
        : '';

      let html = `<div class="camp-title">
        <span class="camp-name" title="${esc(camp.title || '')}">${esc(camp.title || 'Untitled')}</span>
        ${priorityBadge}${recoveryBadge}
        ${campStatusBadgeHtml(camp.status, esc)}
      </div>`;
      html += `<div class="camp-progress"><div class="camp-progress-fill" style="width:${pct}%"></div></div>`;

      const cachedProjTasks = tasksByProj[camp._projId] || [];
      const activeMsTaskIds = [];
      const seenActiveTid = new Set();
      for (const m of activeMilestones) {
        for (const tid of milestoneTaskIds(m)) {
          if (!seenActiveTid.has(tid)) {
            seenActiveTid.add(tid);
            activeMsTaskIds.push(tid);
          }
        }
      }
      let activeMsAllCancelled = false;
      let activeMsCancelledCount = 0;
      if (activeMilestones.length > 0 && activeMsTaskIds.length > 0 && cachedProjTasks.length > 0) {
        const byId = Object.create(null);
        for (const pt of cachedProjTasks) byId[pt.id] = pt;
        let matched = 0;
        for (const tid of activeMsTaskIds) {
          const pt = byId[tid];
          if (!pt) continue;
          matched++;
          if (pt.status === 'cancelled') activeMsCancelledCount++;
        }
        activeMsAllCancelled = matched === activeMsTaskIds.length
          && activeMsCancelledCount === activeMsTaskIds.length
          && activeMilestones.every(m => milestoneTaskIds(m).length > 0);
      }
      const singleActiveTitle = activeMilestones.length === 1 ? (activeMilestones[0].title || '') : '';
      const activeMsLabel = activeMilestones.length > 1
        ? `<span title="${esc(activeMilestones.map(m => m.title || 'Untitled').join(', '))}">${activeMilestones.length} active milestones</span>`
        : activeMilestones.length === 1
          ? `<span>${esc(singleActiveTitle.length > 20 ? singleActiveTitle.slice(0, 18) + '...' : singleActiveTitle)}</span>`
          : '';
      const projLabel = multiProject
        ? `<span class="camp-proj-label">${esc(projDisplay)}</span>`
        : '';
      const metaRight = projLabel + activeMsLabel;
      const cardMetaLeft = activeMsAllCancelled
        ? `${completedMs}/${total} milestones &middot; ${activeMsCancelledCount} cancelled`
        : `${completedMs}/${total} milestones`;
      html += `<div class="camp-meta"><span>${cardMetaLeft}</span>${metaRight}</div>`;

      // "View Closeout" button removed: it had no handler of its own (only
      // worked by bubbling to the row click) and the detail overlay it lands
      // on already renders the Closeout section — a redundant faux control.

      // Sign-off copy and actions come from the same shared helper as the
      // detail banner; recoveryStatus needs_review always wins (returns null).
      const signoff = campaignSignoffPresentation(camp);
      const isViewerRole = window.SynapseAuth?.userRole === 'viewer';
      if (signoff) {
        html += `<div class="camp-signoff" style="margin:6px 0 0;padding:6px 8px;border:1px solid var(--accent-border,var(--accent,#9CCBFF));border-radius:6px;background:var(--accent-bg,#193653)">` +
          `<div class="camp-signoff-title" style="font-size:12px;font-weight:600;color:var(--accent)">${esc(signoff.label)}</div>` +
          `<div class="camp-signoff-explanation" style="font-size:11px;line-height:1.4;margin-top:2px;color:var(--text-soft)">${esc(signoff.explanation)}</div>` +
          `</div>`;
      }

      // Actions share one row: the decision a status implies (primary), the
      // switch that scopes the task list to this campaign, then Retire at
      // neutral weight.
      const action = (name, label, extra = '', cls = '') => `<button type="button" class="task-btn camp-btn${cls ? ' ' + cls : ''}" data-camp-action="${name}"` +
        ` data-project="${esc(camp._projId)}" data-campaign="${esc(camp.id)}"${extra}>${label}</button>`;
      const failedAcknowledged = camp.status === 'failed' && camp.failureAcknowledged?.status === 'failed';
      const signoffActions = signoff && !isViewerRole
        ? action('signoff-approve', 'Approve &amp; Close', ` data-primary-action="${esc(signoff.primaryAction)}" title="Approve and close this campaign"`, `camp-signoff-approve ${WORK_PRIMARY_CLASS}`) +
          action('signoff-reject', 'Reject', ' title="Reject this campaign"', 'camp-signoff-reject')
        : '';
      const next = camp.recoveryStatus === 'needs_review' ? action('open', 'Review recovery', '', WORK_PRIMARY_CLASS)
        : signoff ? signoffActions
          : camp.status === 'paused' ? (!isViewerRole ? action('resume', 'Resume', '', WORK_PRIMARY_CLASS) : '')
            : camp.status === 'awaiting_approval' || (ms.some(isGate) && camp.status !== 'failed') ? action('open', 'Review approval', '', WORK_PRIMARY_CLASS) : '';
      // Keep approval and recovery actions visible alongside the active control.
      const pause = !isViewerRole && camp.status === 'active' ? action('pause', 'Pause') : '';
      // A failed campaign stays a decision until acknowledged; Retire remains the deliberate close.
      const ackPrimary = !next ? ' ' + WORK_PRIMARY_CLASS : '';
      const acknowledge = !isViewerRole && camp.status === 'failed' && !failedAcknowledged
        ? `<button type="button" class="task-btn camp-btn camp-ack-btn${ackPrimary}" data-camp-action="acknowledge" data-project="${esc(camp._projId)}" data-campaign="${esc(camp.id)}" aria-label="Acknowledge failed campaign: ${esc(camp.title || '')}" title="Acknowledge this failure (it no longer needs a decision)">Acknowledge</button>`
        : '';
      const cardPreviewBtn = previewable
        ? `<button type="button" class="task-btn camp-btn camp-preview-btn" data-preview-project="${esc(camp._projId)}" aria-controls="project-viewer-pane" aria-pressed="${previewActive}" aria-expanded="${previewActive}" aria-label="Preview ${esc(group.displayName)}" title="Preview ${esc(group.displayName)}">Preview</button>`
        : '';
      html += '<div class="camp-actions">' + next + pause + acknowledge + cardPreviewBtn +
        action('scope', isScoped ? 'Show all tasks' : 'Show tasks', ` aria-pressed="${isScoped}"`) +
        (!isViewerRole && isRetirableStatus(camp.status) ? campRetireActionHtml('retire', camp._projId, camp.id, camp.title, esc) : '') + '</div>';
      if (signoff && !isViewerRole) {
        html += '<div class="cd-signoff-error" role="alert" style="display:none;margin-top:6px;color:var(--danger-text,var(--error,#c05050));font-size:12px"></div>';
      }
      if (failedAcknowledged) html += '<div class="camp-acknowledged" title="Failure acknowledged — no longer needs a decision">acknowledged</div>';

      item.innerHTML = html;
      const itemPreviewBtn = item.querySelector('.camp-preview-btn');
      if (itemPreviewBtn) {
        itemPreviewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          window.SynapseViewer?.toggleProject?.(camp._projId);
        });
      }
      // The whole card is a click target, so action buttons inside it must be
      // excluded — otherwise Retire would also open the detail overlay.
      item.dataset.focusKey = camp._projId + '/' + camp.id;
      item.tabIndex = 0; // focusable so the detail overlay can return focus to the card
      item.addEventListener('click', (e) => {
        if (e.target.closest && e.target.closest('[data-camp-action]')) return;
        openCampaignDetail(camp._projId, camp.id);
      });
      item.addEventListener('keydown', (e) => {
        if (e.target !== item || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        openCampaignDetail(camp._projId, camp.id);
      });
      groupBody.appendChild(item);
      }  // end inner: for (const camp of group.campaigns)

      groupEl.appendChild(groupBody);
      panel.appendChild(groupEl);
    }  // end outer: for (const [projId, group] of groups)

    renderArchivedProjectsDisclosure(panel, campaignList, esc);
    renderHistoryGroup(panel, pastCamps, esc, multiProject);
  }

  // History sits below the per-project groups. Collapse state is
  // INVERTED relative to the project groups: presence of the key means the
  // operator opened it, so a fresh session starts closed.
  const HISTORY_OPEN_KEY = '__history__:open';

  function renderHistoryGroup(panel, past, esc, multiProject) {
    if (past.length === 0) return;
    const isViewerRole = window.SynapseAuth?.userRole === 'viewer';
    const isOpen = loadCollapsedCampGroups().has(HISTORY_OPEN_KEY);

    const groupEl = document.createElement('div');
    groupEl.className = 'camp-group camp-group-retired';

    const groupHeader = document.createElement('div');
    groupHeader.className = 'camp-group-header' + (isOpen ? '' : ' collapsed');
    groupHeader.title = 'Completed and retired campaigns';
    groupHeader.innerHTML =
      `<span class="camp-group-chevron">${isOpen ? '▼' : '▶'}</span>` +
      `<span class="camp-group-title">History</span>` +
      `<span class="camp-group-count">${past.length}</span>`;

    const groupBody = document.createElement('div');
    groupBody.className = 'camp-group-body';
    if (!isOpen) groupBody.style.display = 'none';

    groupHeader.addEventListener('click', () => {
      const nowCollapsed = !groupHeader.classList.contains('collapsed');
      groupHeader.classList.toggle('collapsed');
      groupBody.style.display = nowCollapsed ? 'none' : '';
      const chev = groupHeader.querySelector('.camp-group-chevron');
      if (chev) chev.textContent = nowCollapsed ? '▶' : '▼';
      const s = loadCollapsedCampGroups();
      if (nowCollapsed) s.delete(HISTORY_OPEN_KEY); else s.add(HISTORY_OPEN_KEY);
      saveCollapsedCampGroups(s);
    });

    for (const camp of past) {
      const isRetired = camp.status === 'retired';
      const ms = camp.milestones || [];
      const projDisplay = multiProject
        ? (window.SynapseInput?.projects?.find(p => p.id === camp._projId)?.displayName || camp._projId)
        : '';
      const when = formatRetiredWhen(camp.retiredAt);

      // No progress bar: percentage-complete on an abandoned campaign is
      // noise. What matters is why it was dropped, when, and where the work
      // went.
      let html = '<div class="camp-title">' +
        `<span class="camp-name" title="${esc(camp.title || '')}">${esc(camp.title || 'Untitled')}</span>` +
        campStatusBadgeHtml(camp.status, esc) +
        '</div>';
      if (camp.retiredReason) {
        html += `<div class="camp-retired-reason" style="margin-top:4px;font-size:11px;line-height:1.45;color:${RETIRED_MUTED}">${esc(camp.retiredReason)}</div>`;
      }
      html += '<div class="camp-meta">' +
        `<span>${isRetired ? (when ? 'Retired ' + esc(when) : 'Retired') : `${ms.filter(m => m.status === 'completed').length}/${ms.length} milestones`}</span>` +
        (projDisplay ? `<span class="camp-proj-label">${esc(projDisplay)}</span>` : '') +
        '</div>';
      if (camp.archivedBranchRef) {
        // Full ref in the tooltip; the line truncates rather than wrapping a
        // 60-character branch name across the sidebar.
        html += `<div class="camp-archived-branch" title="${esc(camp.archivedBranchRef)}"` +
          ` style="${MONO_TRUNCATE_STYLE};margin-top:2px;font-size:10px;color:${RETIRED_MUTED}">${esc(camp.archivedBranchRef)}</div>`;
      }
      if (isRetired && !isViewerRole) html += '<div class="camp-actions" style="display:flex;gap:6px;margin-top:6px">' +
        campRetireActionHtml('revive', camp._projId, camp.id, camp.title, esc) +
        '</div>';

      const item = document.createElement('div');
      item.className = 'camp-item camp-item-past';
      item.dataset.focusKey = camp._projId + '/' + camp.id;
      item.tabIndex = 0;
      item.innerHTML = html;
      item.addEventListener('keydown', (e) => {
        if (e.target !== item || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        openCampaignDetail(camp._projId, camp.id);
      });
      item.addEventListener('click', (e) => {
        if (e.target.closest && e.target.closest('[data-camp-action]')) return;
        openCampaignDetail(camp._projId, camp.id);
      });
      groupBody.appendChild(item);
    }

    groupEl.appendChild(groupHeader);
    groupEl.appendChild(groupBody);
    panel.appendChild(groupEl);
  }

  function openCampaignDetail(projectId, campaignId) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;
    const seq = ++openCampaignDetailSeq;
    Promise.all([
      authFetch('/api/projects/' + encodeURIComponent(projectId) + '/campaigns/' + encodeURIComponent(campaignId))
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }),
      // Summary view: this map is only read for task.status and task.title, and
      // the full list carries multi-MB subtask/plan/gitBaseline payloads.
      authFetch('/api/projects/' + encodeURIComponent(projectId) + '/tasks?view=summary')
        .then(function (r) { return r.ok ? r.json() : []; }).catch(function () { return []; }),
    ])
      .then(function (results) {
        if (seq !== openCampaignDetailSeq) return;
        var camp = results[0];
        var tasks = Array.isArray(results[1]) ? results[1] : [];
        var taskMap = {};
        for (var i = 0; i < tasks.length; i++) taskMap[tasks[i].id] = tasks[i];
        renderCampaignDetail(camp, projectId, taskMap);
      })
      .catch(function (e) {
        if (seq !== openCampaignDetailSeq) return;
        console.warn('[campaigns] openCampaignDetail failed:', e.message);
        window.SynapseMessages?.showToast?.('Could not open the campaign: ' + e.message, 'error');
      });
  }

  // Acknowledge a failed campaign: the operator has seen the failure. The campaign
  // stays `failed`; it simply stops counting as a pending decision.
  function acknowledgeFailure(projectId, campaignId) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;
    authFetch('/api/projects/' + encodeURIComponent(projectId) + '/campaigns/' + encodeURIComponent(campaignId) + '/acknowledge',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        window.SynapseMessages?.showToast?.('Campaign failure acknowledged', 'success');
        refreshAfterCampaignChange(projectId, campaignId);
      })
      .catch(function (e) {
        window.SynapseMessages?.showToast?.('Acknowledge failed: ' + e.message, 'error');
      });
  }

  function pauseCampaign(projectId, campaignId) {
    campaignAction(projectId, campaignId, 'pause');
  }

  function resumeCampaign(projectId, campaignId) {
    campaignAction(projectId, campaignId, 'resume');
  }

  // Clear a recovery-scan 'needs_review' flag after operator review.
  function ackRecovery(projectId, campaignId) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;
    authFetch(
      '/api/projects/' + encodeURIComponent(projectId) +
        '/campaigns/' + encodeURIComponent(campaignId) + '/recovery-status',
      { method: 'DELETE' }
    ).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (window.SynapseMessages && window.SynapseMessages.showToast) {
        window.SynapseMessages.showToast('Review flag cleared', 'success');
      }
      refreshCampaigns({ force: true, projectId });
      openCampaignDetail(projectId, campaignId);
    }).catch(function (e) {
      if (window.SynapseMessages && window.SynapseMessages.showToast) {
        window.SynapseMessages.showToast('Failed to clear flag: ' + e.message, 'error');
      }
    });
  }

  const TASK_STATUS_PRESENTATION = {
    done: { cls: 'done', icon: '&#x2714;', label: 'Done' },
    completed: { cls: 'done', icon: '&#x2714;', label: 'Done' },
    executing: { cls: 'executing', icon: '&#x25B6;', label: 'Executing' },
    planning: { cls: 'executing', icon: '&#x25B6;', label: 'Planning' },
    reviewing: { cls: 'reviewing', icon: '&#x25C7;', label: 'Reviewing' },
    cancelled: { cls: 'cancelled', icon: '&#x2715;', label: 'Cancelled' },
    failed: { cls: 'failed', icon: '&#x2716;', label: 'Failed' },
    deferred: { cls: 'deferred', icon: '&#x23F8;', label: 'Deferred' },
    sleeping: { cls: 'deferred', icon: '&#x23F8;', label: 'Sleeping' },
  };

  function taskStatusPresentation(status) {
    const key = (status || 'queued').toLowerCase();
    if (TASK_STATUS_PRESENTATION[key]) return TASK_STATUS_PRESENTATION[key];
    const label = key.charAt(0).toUpperCase() + key.slice(1);
    return { cls: 'pending', icon: '&#x25CB;', label };
  }

  function redecomposeMilestone(projectId, campaignId, milestoneId, triggerBtn) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch || !milestoneId) return;
    if (triggerBtn) triggerBtn.disabled = true;
    authFetch(
      '/api/projects/' + encodeURIComponent(projectId) +
        '/campaigns/' + encodeURIComponent(campaignId) + '/decompose',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ milestoneId: milestoneId }),
      }
    )
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json().catch(function () { return {}; });
      })
      .then(function () {
        if (window.SynapseMessages?.showToast) {
          window.SynapseMessages.showToast('Re-decomposing milestone tasks...', 'info');
        }
        openCampaignDetail(projectId, campaignId);
        refreshCampaigns();
      })
      .catch(function (err) {
        if (triggerBtn) triggerBtn.disabled = false;
        if (window.SynapseMessages?.showToast) {
          window.SynapseMessages.showToast('Re-decompose failed: ' + err.message, 'error');
        }
      });
  }

  function approveMilestone(projectId, campaignId, milestoneId, reason) {
    milestoneApprovalAction(projectId, campaignId, milestoneId, 'approve', reason || 'Approved via campaign detail');
  }

  function rejectMilestone(projectId, campaignId, milestoneId, reason) {
    const note = reason || window.prompt('Reason for rejection (optional):', '');
    if (note === null) return; // operator cancelled
    milestoneApprovalAction(projectId, campaignId, milestoneId, 'reject', note || 'Rejected via campaign detail');
  }

  function milestoneApprovalAction(projectId, campaignId, milestoneId, action, reason) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;
    authFetch(
      '/api/projects/' + encodeURIComponent(projectId) +
        '/campaigns/' + encodeURIComponent(campaignId) +
        '/milestones/' + encodeURIComponent(milestoneId) +
        '/' + encodeURIComponent(action),
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: reason }) }
    )
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json().catch(function () { return {}; });
      })
      .then(function () {
        openCampaignDetail(projectId, campaignId);
        refreshCampaignList(projectId, true);
      })
      .catch(function (e) {
        console.warn('[campaigns] milestone ' + action + ' failed:', e.message);
        window.alert('Could not ' + action + ' milestone: ' + e.message);
      });
  }

  // PATCH /api/projects/:id/campaigns/:cid/milestones/:mid — external reconcile
  // status update (pending|active|paused|completed), optional summary/commitSha/evidence.
  function updateMilestoneStatus(projectId, campaignId, milestoneId, status, extra) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;
    const body = Object.assign({ status: status }, extra || {});
    authFetch(
      '/api/projects/' + encodeURIComponent(projectId) +
        '/campaigns/' + encodeURIComponent(campaignId) +
        '/milestones/' + encodeURIComponent(milestoneId),
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    )
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (data) {
          if (!r.ok || data.error) throw new Error(data.error || 'HTTP ' + r.status);
          return data;
        });
      })
      .then(function () {
        window.SynapseMessages?.showToast?.('Milestone status updated to ' + status, 'success');
        refreshAfterCampaignChange(projectId, campaignId);
      })
      .catch(function (e) {
        console.warn('[campaigns] milestone status update failed:', e.message);
        window.SynapseMessages?.showToast?.('Milestone status update failed: ' + e.message, 'error');
        refreshAfterCampaignChange(projectId, campaignId);
      });
  }

  // POST .../milestones/:mid/boundary/hold|release — pause only this milestone's
  // transitions; release auto-completes merged tasks and advances the next milestone.
  function milestoneBoundaryAction(projectId, campaignId, milestoneId, action, reason) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;
    const pathAction = action === 'release' ? 'release' : 'hold';
    const defaultReason = pathAction === 'hold'
      ? 'Held via campaign detail'
      : 'Released via campaign detail';
    authFetch(
      '/api/projects/' + encodeURIComponent(projectId) +
        '/campaigns/' + encodeURIComponent(campaignId) +
        '/milestones/' + encodeURIComponent(milestoneId) +
        '/boundary/' + pathAction,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: reason || defaultReason }) }
    )
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (data) {
          if (!r.ok || data.error) throw new Error(data.error || 'HTTP ' + r.status);
          return data;
        });
      })
      .then(function () {
        window.SynapseMessages?.showToast?.(
          pathAction === 'hold' ? 'Milestone boundary held' : 'Milestone boundary released',
          'success'
        );
        refreshAfterCampaignChange(projectId, campaignId);
      })
      .catch(function (e) {
        console.warn('[campaigns] milestone boundary ' + pathAction + ' failed:', e.message);
        window.SynapseMessages?.showToast?.('Milestone boundary ' + pathAction + ' failed: ' + e.message, 'error');
      });
  }

  function campaignAction(projectId, campaignId, action) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;
    authFetch(
      '/api/projects/' + encodeURIComponent(projectId) + '/campaigns/' + encodeURIComponent(campaignId) + '/' + encodeURIComponent(action),
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
    )
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (data) {
          if (!r.ok || data.error) throw new Error(data.error || 'HTTP ' + r.status);
        });
      })
      .then(function () {
        refreshAfterCampaignChange(projectId, campaignId);
      })
      .catch(function (e) {
        console.warn('[campaigns] campaignAction(' + action + ') failed:', e.message);
        window.SynapseMessages?.showToast?.('Campaign ' + action + ' failed: ' + e.message, 'error');
      });
  }

  // ── Campaign sign-off (Approve & Close / Reject) ───────────────────────
  // Shared by the campaign detail banner and the list card. Approve & Close
  // routes to /merge when a gate branch or gate PR is open, so a status-only
  // /complete never marks the campaign done while the branch stays unmerged;
  // otherwise it posts /complete. Reject posts /reject with a reason. A 4xx
  // response renders inline in the owning surface and leaves the campaign
  // status untouched (no refresh, buttons stay enabled).
  function clearSignoffError(scope) {
    if (!scope) return;
    const el = scope.querySelector('.cd-signoff-error');
    if (el) { el.textContent = ''; el.style.display = 'none'; }
  }

  function showSignoffError(scope, message) {
    const el = scope && scope.querySelector('.cd-signoff-error');
    if (!el) {
      window.SynapseMessages?.showToast?.('Sign-off failed: ' + message, 'error');
      return;
    }
    el.textContent = message;
    el.style.display = '';
  }

  function signoffRequest(projectId, campaignId, action, body) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return Promise.reject(new Error('Not connected'));
    return authFetch(
      '/api/projects/' + encodeURIComponent(projectId) +
        '/campaigns/' + encodeURIComponent(campaignId) + '/' + action,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }
    ).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok || data.error) throw new Error(data.error || ('HTTP ' + r.status));
        return data;
      });
    });
  }

  function approveSignoff(projectId, campaignId, primaryAction, scope) {
    const action = primaryAction === 'merge' ? 'merge' : 'complete';
    clearSignoffError(scope);
    signoffRequest(projectId, campaignId, action, {}).then(function () {
      refreshAfterCampaignChange(projectId, campaignId);
    }, function (e) {
      console.warn('[campaigns] signoff ' + action + ' failed:', e.message);
      showSignoffError(scope, e.message);
    });
  }

  function rejectSignoff(projectId, campaignId, scope) {
    clearSignoffError(scope);
    signoffRequest(projectId, campaignId, 'reject', { reason: 'Rejected via operator sign-off' }).then(function () {
      refreshAfterCampaignChange(projectId, campaignId);
    }, function (e) {
      console.warn('[campaigns] signoff reject failed:', e.message);
      showSignoffError(scope, e.message);
    });
  }

  // Post-action refresh shared by pause/resume and retire/revive: the sidebar
  // list, plus the detail overlay when it happens to be open on this same
  // campaign (so its lifecycle buttons update without a second click).
  function refreshAfterCampaignChange(projectId, campaignId) {
    refreshCampaignList(projectId, true);
    const overlay = document.getElementById('campaign-detail-overlay');
    if (overlay && overlay.classList.contains('visible')
        && overlay.dataset.projectId === projectId
        && overlay.dataset.campaignId === campaignId) {
      openCampaignDetail(projectId, campaignId);
    }
  }

  // ── Campaign retire / revive ───────────────────────────────────────────
  // Separate from campaignAction(): both carry a required reason body, and
  // both report failure into the open dialog rather than only a toast.
  function campaignRetirementRequest(projectId, campaignId, action, reason) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return Promise.reject(new Error('Not connected'));
    return authFetch(
      '/api/projects/' + encodeURIComponent(projectId) +
        '/campaigns/' + encodeURIComponent(campaignId) + '/' + encodeURIComponent(action),
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: reason }) }
    ).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        // 400 { error } is how the server rejects a short/missing reason —
        // pass its own words back instead of a bare status code.
        if (!r.ok || data.error) throw new Error(data.error || 'HTTP ' + r.status);
        return data;
      });
    });
  }

  function campaignRetirementConfirm(projectId, campaignId, action, label, reason) {
    return campaignRetirementRequest(projectId, campaignId, action, reason).then(function (data) {
      window.SynapseMessages?.showToast?.(
        action === 'revive'
          ? 'Revived campaign: ' + label + ' (now paused)'
          : 'Retired campaign: ' + label,
        'success'
      );
      refreshAfterCampaignChange(projectId, campaignId);
      return data;
    }, function (e) {
      window.SynapseMessages?.showToast?.(
        (action === 'revive' ? 'Revive' : 'Retire') + ' failed: ' + e.message, 'error');
      // Rethrown so the dialog stays open with the typed reason intact.
      throw e;
    });
  }

  function openRetirementDialog(opts) {
    const open = window.SynapseModals && window.SynapseModals.openCommentModal;
    if (typeof open !== 'function') {
      window.SynapseMessages?.showToast?.('Retirement dialog unavailable — reload the dashboard', 'error');
      return;
    }
    open(Object.assign({ minLength: RETIRE_REASON_MIN }, opts));
  }

  function retireCampaign(projectId, campaignId, campaignTitle) {
    const label = campaignTitle || campaignId;
    openRetirementDialog({
      title: 'Retire campaign',
      intro: [
        'Retiring "' + label + '" abandons it deliberately. It is not marked failed and it does not count as an error.',
        'Its non-terminal tasks are cancelled and its branch is archived. Reversible: retired campaigns can be revived from the Retired group.',
      ],
      placeholder: 'Why is this campaign being abandoned?',
      confirmLabel: 'Retire campaign',
      onConfirm: function (reason) {
        return campaignRetirementConfirm(projectId, campaignId, 'retire', label, reason);
      },
    });
  }

  function reviveCampaign(projectId, campaignId, campaignTitle) {
    const label = campaignTitle || campaignId;
    openRetirementDialog({
      title: 'Revive campaign',
      intro: [
        'Reviving "' + label + '" restores its archived branch and returns the campaign to a PAUSED state.',
        'It does not resume work: nothing is dispatched until you resume the campaign explicitly.',
      ],
      placeholder: 'Why is this campaign coming back?',
      confirmLabel: 'Revive campaign',
      onConfirm: function (reason) {
        return campaignRetirementConfirm(projectId, campaignId, 'revive', label, reason);
      },
    });
  }

  function submitConstraint() {
    // Find the active campaign detail overlay to extract projectId/campaignId
    const overlay = document.getElementById('campaign-detail-overlay');
    if (!overlay || !overlay.classList.contains('visible')) return;
    const input = document.getElementById('constraint-input');
    const text = input ? input.value.trim() : '';
    if (!text) return;

    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;

    // projectId/campaignId stored on the overlay as data attributes by renderCampaignDetail
    const projectId = overlay.dataset.projectId;
    const campaignId = overlay.dataset.campaignId;
    if (!projectId || !campaignId) return;

    authFetch(
      '/api/projects/' + encodeURIComponent(projectId) + '/campaigns/' + encodeURIComponent(campaignId) + '/constraints',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text }) }
    )
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (data) {
          if (!r.ok || data.error) throw new Error(data.error || 'HTTP ' + r.status);
        });
      })
      .then(function () {
        // Clear the input only on success — the failure path used to wipe
        // the operator's typed constraint along with the error.
        if (input) input.value = '';
        openCampaignDetail(projectId, campaignId);
      })
      .catch(function (e) {
        console.warn('[campaigns] submitConstraint failed:', e.message);
        window.SynapseMessages?.showToast?.('Constraint not saved: ' + e.message, 'error');
      });
  }

  function appendLiveRoutingDecision(projectId, campaignId, decision) {
    if (!decision || !decision.id) return;

    const overlay = document.getElementById('campaign-detail-overlay');
    // 'visible' is the class every open/close/CSS path uses — 'is-visible'
    // was never set anywhere, so live routing decisions never appended.
    if (!overlay || !overlay.classList.contains('visible')) return;

    if (overlay.dataset.projectId !== projectId || overlay.dataset.campaignId !== String(campaignId)) return;

    const esc = getEscapeHtml();
    const safeId = esc(String(decision.id));

    const existingRow = document.querySelector('tr[data-dispatch-id="' + safeId + '"]');
    if (existingRow) return;

    const formatTimeSince = window.SynapseHealth ? window.SynapseHealth.formatTimeSince : function () { return ''; };
    const timeLabel = formatTimeSince ? formatTimeSince(decision.timestamp) : '';
    const traceHtml = buildTraceLinkHtml(decision.traceId || null, esc);

    const newRow = document.createElement('tr');
    newRow.setAttribute('data-dispatch-id', safeId);
    newRow.innerHTML =
      '<td>' + esc(timeLabel || '') + '</td>' +
      '<td><span class="rd-category">' + esc(decision.taskCategory || 'N/A') + '</span></td>' +
      '<td><span class="rd-agent">' + esc(decision.selectedAgent || 'N/A') + '</span></td>' +
      '<td><span class="rd-reason">' + esc(decision.selectionReason || 'N/A') + '</span></td>' +
      '<td>' + traceHtml + '</td>';

    const table = document.getElementById('campaign-rd-table');
    const tbody = table ? table.querySelector('tbody') : null;
    if (tbody) {
      tbody.insertBefore(newRow, tbody.firstChild);
    }

    const countEl = document.getElementById('campaign-rd-count');
    if (countEl) {
      const currentCount = parseInt(countEl.textContent, 10) || 0;
      countEl.textContent = String(currentCount + 1);
    }

    const emptyEl = document.getElementById('campaign-rd-empty');
    if (emptyEl) {
      emptyEl.style.display = 'none';
    }
  }

  function renderDispatchRows(decisions, esc, formatTimeSince) {
    if (!Array.isArray(decisions) || decisions.length === 0) return '';
    return decisions.map(function (decision) {
      const timeLabel = formatTimeSince ? formatTimeSince(decision.timestamp) : '';
      const traceHtml = buildTraceLinkHtml(decision.traceId || null, esc);
      const dispatchId = decision && decision.id != null ? String(decision.id) : '';
      return '<tr data-dispatch-id="' + esc(dispatchId) + '">' +
        '<td>' + esc(timeLabel || '') + '</td>' +
        '<td><span class="rd-category">' + esc(decision.taskCategory || 'N/A') + '</span></td>' +
        '<td><span class="rd-agent">' + esc(decision.selectedAgent || 'N/A') + '</span></td>' +
        '<td><span class="rd-reason">' + esc(decision.selectionReason || 'N/A') + '</span></td>' +
        '<td>' + traceHtml + '</td>' +
      '</tr>';
    }).join('');
  }

  function renderRoutingRationale(decision, esc) {
    const safe = esc || getEscapeHtml();
    const data = decision || {};
    const weights = Array.isArray(data.weights) ? data.weights : [];
    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    const constraints = Array.isArray(data.constraintsApplied) ? data.constraintsApplied : [];
    const selectedAgent = data.selectedAgent || '';
    const rollValue = data.roll;

    if (candidates.length === 0 && weights.length === 0 && rollValue == null) {
      const enrichmentDate = data.auditEnrichmentDate || data.enrichmentDate || '2026-03-03';
      let preAuditHtml = '';
      preAuditHtml += '<div class="rr-panel-head">' +
        '<div class="rr-panel-title">Routing Rationale</div>' +
        '<button type="button" class="rr-panel-close" aria-label="Close routing rationale panel">&#x00D7;</button>' +
      '</div>';
      preAuditHtml += '<div class="rr-pre-audit">Audit data unavailable for dispatches before ' +
        safe(enrichmentDate) + '</div>';
      return preAuditHtml;
    }

    const removedAgents = new Set();
    constraints.forEach(function (c) {
      const removed = c && Array.isArray(c.agentsRemoved) ? c.agentsRemoved : [];
      removed.forEach(function (agentId) {
        if (agentId == null) return;
        removedAgents.add(String(agentId));
      });
    });

    function toNumber(value) {
      const n = (typeof value === 'number') ? value : parseFloat(value);
      return Number.isFinite(n) ? n : null;
    }

    function formatPercent(value) {
      const n = toNumber(value);
      if (n == null) return 'N/A';
      const pct = (n > 1 && n <= 100) ? n : n * 100;
      const fixed = pct.toFixed(1);
      return (fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed) + '%';
    }

    function formatNumber(value, digits) {
      const n = toNumber(value);
      if (n == null) return 'N/A';
      const fixed = n.toFixed(digits);
      return fixed.replace(/\.?0+$/, '');
    }

    const rowSourceByAgent = new Map();
    function ensureRow(agentId) {
      if (!rowSourceByAgent.has(agentId)) {
        rowSourceByAgent.set(agentId, { agentId: agentId });
      }
      return rowSourceByAgent.get(agentId);
    }

    candidates.forEach(function (candidate) {
      if (!candidate || candidate.agentId == null) return;
      const agentId = String(candidate.agentId);
      const row = ensureRow(agentId);
      row.successRate = candidate.successRate;
      row.decayFactor = candidate.decayFactor;
      row.totalDispatches = candidate.totalDispatches;
      row.weight = candidate.weight;
    });

    weights.forEach(function (weightEntry) {
      if (!weightEntry || weightEntry.agentId == null) return;
      const agentId = String(weightEntry.agentId);
      const row = ensureRow(agentId);
      row.successRate = weightEntry.successRate != null ? weightEntry.successRate : row.successRate;
      row.decayFactor = weightEntry.decayFactor != null ? weightEntry.decayFactor : row.decayFactor;
      row.totalDispatches = weightEntry.totalDispatches != null ? weightEntry.totalDispatches : row.totalDispatches;
      row.weight = weightEntry.weight != null ? weightEntry.weight : row.weight;
      row.confidenceScore = weightEntry.confidenceScore != null ? weightEntry.confidenceScore : row.confidenceScore;
    });

    removedAgents.forEach(function (agentId) {
      ensureRow(agentId);
    });

    const rowSource = Array.from(rowSourceByAgent.values());
    const maxWeight = rowSource.reduce(function (acc, row) {
      const val = toNumber(row && row.weight);
      return val != null && val > acc ? val : acc;
    }, 0);

    let rowsHtml = '';
    rowSource.forEach(function (entry) {
      if (!entry) return;
      const agentId = entry.agentId != null ? String(entry.agentId) : '';
      const successRate = entry.successRate;
      const decayFactor = entry.decayFactor;
      const totalDispatches = entry.totalDispatches;
      const weightVal = entry.weight;
      const weightNum = toNumber(weightVal) || 0;
      const barWidth = maxWeight > 0 ? Math.min(100, Math.max(0, (weightNum / maxWeight) * 100)) : 0;
      const isSelected = selectedAgent && agentId === selectedAgent;
      const isFiltered = removedAgents.has(agentId);
      const rowClass = (isSelected ? ' selected' : '') + (isFiltered ? ' filtered' : '');

      rowsHtml += '<tr class="' + rowClass.trim() + '">' +
        '<td>' + safe(agentId || 'N/A') + '</td>' +
        '<td>' + safe(formatPercent(successRate)) + '</td>' +
        '<td>' + safe(formatNumber(decayFactor, 2)) + '</td>' +
        '<td>' + safe(formatNumber(totalDispatches, 0)) + '</td>' +
        '<td>' +
          '<div class="rr-weight-bar"><div class="rr-weight-fill" style="width:' + barWidth.toFixed(1) + '%"></div></div>' +
          '<span class="rr-weight-value">' + safe(formatNumber(weightVal, 3)) + '</span>' +
        '</td>' +
      '</tr>';
    });

    if (!rowsHtml) {
      rowsHtml = '<tr><td colspan="5" class="rr-empty">No candidates recorded</td></tr>';
    }

    let constraintsHtml = '';
    if (constraints.length) {
      constraintsHtml = constraints.map(function (c) {
        const type = c && c.type ? String(c.type) : 'constraint';
        const agentsRemoved = c && Array.isArray(c.agentsRemoved) && c.agentsRemoved.length
          ? c.agentsRemoved.map(function (a) { return safe(String(a)); }).join(', ')
          : 'None';
        return '<div class="rr-constraint-item">' +
          '<span class="rr-constraint-badge">' + safe(type) + '</span>' +
          '<span class="rr-constraint-agents">' + agentsRemoved + '</span>' +
        '</div>';
      }).join('');
    } else {
      constraintsHtml = '<div class="rr-empty">No active constraints</div>';
    }

    let confidenceScore = toNumber(data.confidenceScore);
    if (confidenceScore == null && selectedAgent) {
      const match = weights.find(function (w) { return w && String(w.agentId) === selectedAgent; }) ||
        candidates.find(function (c) { return c && String(c.agentId) === selectedAgent; });
      if (match && match.confidenceScore != null) {
        confidenceScore = toNumber(match.confidenceScore);
      }
    }
    const confidenceLabel = confidenceScore == null ? 'N/A' : formatNumber(confidenceScore, 2);
    let confidenceClass = 'rr-confidence-bad';
    if (confidenceScore == null) confidenceClass = 'rr-confidence-unknown';
    else if (confidenceScore >= 0.8) confidenceClass = 'rr-confidence-good';
    else if (confidenceScore >= 0.4) confidenceClass = 'rr-confidence-warn';

    const selectionReason = data.selectionReason != null ? String(data.selectionReason) : 'N/A';
    const rollVal = data.hasOwnProperty('roll') ? data.roll : null;
    const rollNumber = toNumber(rollVal);

    const totalWeight = weights.reduce(function (acc, w) {
      const rawVal = toNumber(w && w.weight);
      const val = rawVal != null ? Math.max(0, rawVal) : null;
      return val != null ? acc + val : acc;
    }, 0);

    let rollSegments = '';
    let rollLegend = '';
    let cumWeight = 0;
    if (weights.length && totalWeight > 0) {
      rollSegments = weights.map(function (w) {
        const agentId = w && w.agentId != null ? String(w.agentId) : '';
        const weight = Math.max(0, toNumber(w && w.weight) || 0);
        const start = cumWeight;
        cumWeight += weight;
        const widthPct = Math.max(0, (weight / totalWeight) * 100);
        const startPct = Math.max(0, (start / totalWeight) * 100);
        const endPct = Math.max(0, (cumWeight / totalWeight) * 100);
        const selectedClass = agentId && agentId === selectedAgent ? ' selected' : '';
        rollLegend += '<div class="rr-roll-legend-item">' +
          '<span class="rr-roll-legend-swatch' + selectedClass + '"></span>' +
          '<span class="rr-roll-legend-label">' + safe(agentId || 'N/A') + '</span>' +
          '<span class="rr-roll-legend-range">' + safe(startPct.toFixed(1)) + '% - ' + safe(endPct.toFixed(1)) + '%</span>' +
        '</div>';
        return '<div class="rr-roll-seg' + selectedClass + '" style="width:' + widthPct.toFixed(3) + '%" title="' +
          safe(agentId || 'N/A') + '"></div>';
      }).join('');
    } else {
      rollSegments = '<div class="rr-empty">No weight ranges available</div>';
    }

    const rollMarkerPct = (rollNumber != null && totalWeight > 0)
      ? Math.min(100, Math.max(0, (rollNumber / totalWeight) * 100))
      : null;
    const rollValueLabel = rollNumber == null ? 'N/A' : formatNumber(rollNumber, 3);

    let html = '';
    html += '<div class="rr-panel-head">' +
      '<div class="rr-panel-title">Routing Rationale</div>' +
      '<button type="button" class="rr-panel-close" aria-label="Close routing rationale panel">&#x00D7;</button>' +
    '</div>';

    html += '<div class="rr-section">' +
      '<div class="rr-title">Candidate Pool</div>';
    if (candidates.length === 0 || rowSource.length === 0) {
      html += '<div class="rr-section-na">N/A</div>';
    } else {
      html += '<table class="rr-table">' +
        '<thead><tr>' +
          '<th>Agent</th>' +
          '<th>Success Rate</th>' +
          '<th>Decay Factor</th>' +
          '<th>Total Dispatches</th>' +
          '<th>Weight</th>' +
        '</tr></thead>' +
        '<tbody>' + rowsHtml + '</tbody>' +
      '</table>';
    }
    html += '</div>';

    html += '<div class="rr-section">' +
      '<div class="rr-title">Active Constraints</div>' +
      '<div class="rr-constraints">' + constraintsHtml + '</div>' +
    '</div>';

    html += '<div class="rr-section">' +
      '<div class="rr-title">Confidence Score</div>' +
      '<div class="rr-confidence-badge ' + confidenceClass + '">' + safe(confidenceLabel) + '</div>' +
    '</div>';

    html += '<div class="rr-section">' +
      '<div class="rr-title">Selection Reason</div>' +
      '<div class="rr-selection-reason">' + safe(selectionReason) + '</div>' +
    '</div>';

    html += '<div class="rr-section">' +
      '<div class="rr-title">Roll Value</div>';
    if (rollNumber == null && weights.length === 0) {
      html += '<div class="rr-section-na">N/A</div>';
    } else {
      html += '<div class="rr-roll-value">' + safe(rollValueLabel) + '</div>' +
        '<div class="rr-roll-bar">' +
          '<div class="rr-roll-track">' + rollSegments + '</div>' +
          (rollMarkerPct == null ? '' : '<div class="rr-roll-marker" style="left:' + rollMarkerPct.toFixed(2) + '%"></div>') +
        '</div>' +
        '<div class="rr-roll-legend">' + rollLegend + '</div>';
    }
    html += '</div>';

    return html;
  }

  function handleDispatchTableClick(e) {
    const closeButton = e.target && e.target.closest ? e.target.closest('.rr-panel-close') : null;
    if (closeButton) {
      clearOpenDispatchDetailRow();
      return;
    }

    const retryButton = e.target && e.target.closest ? e.target.closest('.rr-retry') : null;
    if (retryButton) {
      const dispatchId = retryButton.getAttribute('data-dispatch-id') || openDispatchDecisionId;
      const panel = openDispatchDetailRow ? openDispatchDetailRow.querySelector('.routing-rationale-panel') : null;
      if (dispatchId && panel) {
        fetchDispatchDecision(dispatchId, panel);
      }
      return;
    }

    const row = e.target && e.target.closest ? e.target.closest('tr[data-dispatch-id]') : null;
    if (!row || row.classList.contains('rd-detail-row')) {
      if (openDispatchDecisionId && openDispatchDetailRow) {
        const clickedInsidePanel = !!(e.target && e.target.closest && e.target.closest('.routing-rationale-panel'));
        const clickedDispatchRow = !!(e.target && e.target.closest && e.target.closest('tr[data-dispatch-id]'));
        if (!clickedInsidePanel && !clickedDispatchRow) {
          clearOpenDispatchDetailRow();
        }
      }
      return;
    }
    if (e.target && e.target.closest && e.target.closest('a,button')) return;

    const table = document.getElementById('campaign-rd-table');
    if (!table || !table.contains(row)) return;

    const dispatchId = row.getAttribute('data-dispatch-id');
    if (!dispatchId) return;

    if (openDispatchDecisionId === dispatchId) return;

    clearOpenDispatchDetailRow();
    const panel = createDispatchDetailRow(row);
    if (!panel) return;
    openDispatchDecisionId = dispatchId;
    fetchDispatchDecision(dispatchId, panel);
  }

  function loadCampaignDispatches(projectId, campaignId) {
    const storage = window.SynapseRoutingStorage;
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!campaignId) return;
    if (!storage && !authFetch) return;

    clearOpenDispatchDetailRow();

    const overlay = document.getElementById('campaign-detail-overlay');
    if (!overlay || overlay.dataset.campaignId !== campaignId) return;

    const table = document.getElementById('campaign-rd-table');
    const tbody = table ? table.querySelector('tbody') : null;
    const countEl = document.getElementById('campaign-rd-count');
    const emptyEl = document.getElementById('campaign-rd-empty');

    if (tbody) {
      tbody.innerHTML = '<tr><td colspan="5" class="trace-link trace-link-disabled">Loading...</td></tr>';
    }

    const fetchPromise = (storage && typeof storage.getDecisions === 'function')
      ? storage.getDecisions({ campaignId: campaignId, limit: 25 })
      : authFetch('/api/dispatch-log?campaignId=' + encodeURIComponent(campaignId) + '&limit=25').then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        });

    fetchPromise
      .then(function (data) {
        const currentOverlay = document.getElementById('campaign-detail-overlay');
        if (!currentOverlay || currentOverlay.dataset.campaignId !== campaignId) return;
        const payload = Array.isArray(data) ? { decisions: data, total: data.length } : (data || {});
        const decisions = (payload && Array.isArray(payload.decisions)) ? payload.decisions : [];
        const esc = getEscapeHtml();
        const formatTimeSince = window.SynapseHealth ? window.SynapseHealth.formatTimeSince : function () { return ''; };

        if (countEl) countEl.textContent = String((payload && payload.total) || decisions.length || 0);

        if (!tbody) return;
        if (!decisions.length) {
          tbody.innerHTML = '';
          if (emptyEl) emptyEl.style.display = 'block';
          return;
        }

        if (emptyEl) emptyEl.style.display = 'none';
        tbody.innerHTML = renderDispatchRows(decisions, esc, formatTimeSince);
      })
      .catch(function (err) {
        const currentOverlay = document.getElementById('campaign-detail-overlay');
        if (!currentOverlay || currentOverlay.dataset.campaignId !== campaignId) return;
        if (tbody) {
          const esc = getEscapeHtml();
          const msg = esc((err && err.message) ? err.message : String(err || 'Unknown error'));
          tbody.innerHTML = '<tr><td colspan="5" class="trace-link trace-link-disabled">Failed to load dispatches: ' + msg + '</td></tr>';
        }
        console.warn('Failed to load campaign dispatches', err);
      });
  }

  function renderCampaignDetail(camp, projectId, taskMap) {
    const overlay = document.getElementById('campaign-detail-overlay');
    const panel = document.getElementById('campaign-detail-panel');
    if (!overlay || !panel) return;

    clearOpenDispatchDetailRow();

    overlay.dataset.projectId = projectId || '';
    overlay.dataset.campaignId = (camp && camp.id) ? camp.id : '';

    const esc = getEscapeHtml();
    const ms = (camp && camp.milestones) || [];
    const completedMs = ms.filter(function (m) { return m.status === 'completed'; }).length;
    const total = ms.length;
    const pct = total > 0 ? Math.round((completedMs / total) * 100) : 0;
    const status = (camp && camp.status) || 'unknown';
    const title = esc((camp && (camp.title || camp.name)) || 'Untitled Campaign');
    const isViewerRole = window.SynapseAuth?.userRole === 'viewer';

    if (!overlay.classList.contains('visible')) detailReturnFocus = document.activeElement;
    let html = '<div class="td-header">' +
      '<div class="td-title" id="cd-title">' + title + '</div>' +
      '<button class="td-close" data-camp-action="close-detail">&#x00D7;</button>' +
      '</div>' +
      '<span class="td-status ' + esc(status) + '"' +
      // .td-status.retired has no stylesheet rule; keep it muted, not blank.
      (status === 'retired' ? ' style="' + RETIRED_CHIP_STYLE + '"' : '') +
      '>' + esc(status.toUpperCase()) + '</span>';

    // Recovery-scan verdict banner: interrupted campaign with non-resumable
    // tasks. Operator reviews, then acks here (or resumes, which also clears).
    // recoveryStatus needs_review always wins over a status-only needs_review.
    const signoffKind = campaignSignoffKind(camp);
    if (signoffKind === 'recovery') {
      html += '<div class="cd-recovery-banner cd-lifecycle-row" style="background:var(--error-bg,rgba(200,60,60,.12));border:1px solid var(--error,#c05050);border-radius:6px;padding:8px;margin:8px 0">' +
        '<span style="flex:1">⚠ Interrupted recovery — review before resuming</span>' +
        '<button class="cd-lifecycle-btn" ' +
        'data-camp-action="ack-recovery" data-project="' + esc(projectId) + '" data-campaign="' + esc(camp.id) + '" ' +
        'title="Clear the needs-review flag">Mark reviewed</button></div>';
    }

    // Operator sign-off banner: a status-only needs_review campaign whose
    // milestones are all completed. Distinct from the interrupted-recovery
    // banner above; recovery wins and renders no sign-off copy or actions.
    const signoff = campaignSignoffPresentation(camp);
    if (signoff) {
      const safeProj = esc(projectId);
      const safeCamp = esc(camp && camp.id ? camp.id : '');
      html += '<div class="cd-signoff-banner" style="background:var(--accent-bg,#193653);border:1px solid var(--accent,#9CCBFF);border-radius:6px;padding:10px;margin:8px 0">' +
        '<div class="cd-signoff-title" style="font-weight:600;margin-bottom:4px">' + esc(signoff.label) + '</div>' +
        '<div class="cd-signoff-explanation" style="font-size:12px;line-height:1.5">' + esc(signoff.explanation) + '</div>';
      if (!isViewerRole) {
        html += '<div class="cd-signoff-actions" style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">' +
          '<button type="button" class="cd-lifecycle-btn cd-signoff-approve" ' +
          'data-camp-action="signoff-approve" data-project="' + safeProj + '" data-campaign="' + safeCamp + '" ' +
          'data-primary-action="' + esc(signoff.primaryAction) + '" ' +
          'title="Approve and close this campaign">Approve &amp; Close</button>' +
          '<button type="button" class="cd-lifecycle-btn cd-signoff-reject" ' +
          'data-camp-action="signoff-reject" data-project="' + safeProj + '" data-campaign="' + safeCamp + '" ' +
          'title="Reject this campaign">Reject</button>' +
          '</div>' +
          '<div class="cd-signoff-error" role="alert" style="display:none;margin-top:8px;color:var(--error,#c05050);font-size:12px"></div>';
      }
      html += '</div>';
    }

    // Campaign-lifecycle action buttons: surfaces Pause/Resume at the campaign
    // level (was previously only on timeline events — UI oversight where an
    // operator viewing a paused campaign in the campaigns list had no Resume
    // button without round-tripping through the timeline panel). Shows:
    //   - "Pause"  when status === 'active'
    //   - "Resume" when status === 'paused'
    //   - "Retire" for every retirable status (RETIRABLE_STATUSES)
    //   - nothing for terminal states
    // A retired campaign gets the muted retirement panel instead, carrying
    // the reason, when, the archived branch, and the way back.
    const safeCampTitle = esc((camp && (camp.title || camp.name)) || '');
    if (status === 'retired') {
      const safeProj = esc(projectId);
      const safeCamp = esc(camp && camp.id ? camp.id : '');
      html += '<div class="cd-retired-panel" style="' + RETIRED_PANEL_STYLE + ';padding:10px;margin:8px 0">' +
        '<div style="font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:' + RETIRED_MUTED + '">' +
        'Retired &mdash; deliberately abandoned, not failed</div>';
      if (camp && camp.retiredReason) {
        html += '<div style="margin-top:6px;font-size:12px;line-height:1.5">' + esc(camp.retiredReason) + '</div>';
      }
      const retiredWhen = formatRetiredWhen(camp && camp.retiredAt);
      if (retiredWhen) {
        html += '<div style="margin-top:4px;font-size:11px;color:' + RETIRED_MUTED + '">Retired ' +
          esc(retiredWhen) + '</div>';
      }
      if (camp && camp.archivedBranchRef) {
        html += '<div title="' + esc(camp.archivedBranchRef) + '" style="' + MONO_TRUNCATE_STYLE +
          ';margin-top:4px;font-size:11px;color:' + RETIRED_MUTED + '">' + esc(camp.archivedBranchRef) + '</div>';
      }
      if (!isViewerRole) html += '<div class="cd-lifecycle-row" style="margin-top:10px">' +
        '<button class="cd-lifecycle-btn cd-revive-btn" ' +
        'data-camp-action="revive" data-project="' + safeProj + '" data-campaign="' + safeCamp + '" ' +
        'data-camp-title="' + safeCampTitle + '" ' +
        'title="Revive — restore the archived branch and return this campaign to paused">Revive Campaign</button>' +
        '</div>' +
        '</div>';
    } else if (!isViewerRole && (status === 'active' || status === 'paused' || isRetirableStatus(status))) {
      const safeProj = esc(projectId);
      const safeCamp = esc(camp.id);
      html += '<div class="cd-lifecycle-row">';
      if (status === 'active') {
        html += '<button class="cd-lifecycle-btn cd-pause-btn" ' +
          'data-camp-action="pause" data-project="' + safeProj + '" data-campaign="' + safeCamp + '" ' +
          'title="Pause this campaign — agents stop picking up its tasks">Pause Campaign</button>';
      } else if (status === 'paused') {
        html += '<button class="cd-lifecycle-btn cd-resume-btn" ' +
          'data-camp-action="resume" data-project="' + safeProj + '" data-campaign="' + safeCamp + '" ' +
          'title="Resume this campaign — agents may pick up its tasks again">Resume Campaign</button>';
      }
      if (isRetirableStatus(status)) {
        // Muted next to Pause/Resume: consequential and deliberate, but not
        // an error and not the primary action on this panel.
        html += '<button class="cd-lifecycle-btn cd-retire-btn" ' +
          'data-camp-action="retire" data-project="' + safeProj + '" data-campaign="' + safeCamp + '" ' +
          'data-camp-title="' + safeCampTitle + '" ' +
          'style="color:' + RETIRED_MUTED + '" ' +
          'title="Retire — deliberately abandon this campaign (reversible)">Retire Campaign</button>';
      }
      html += '</div>';
    }

    // Approval banner — surfaces any milestone gated on operator review at the top of the panel.
    const pendingApprovals = ms.filter(function (m) { return m.status === 'waiting_approval'; });
    if (pendingApprovals.length > 0) {
      html += '<div class="cd-approval-banner">' +
        '<div class="cd-approval-banner-title">' +
          pendingApprovals.length + ' milestone' + (pendingApprovals.length > 1 ? 's' : '') + ' awaiting approval' +
        '</div>';
      for (const m of pendingApprovals) {
        const safeProj = esc(projectId);
        const safeCamp = esc(camp.id);
        const safeMs = esc(m.id);
        html += '<div class="cd-approval-row">' +
          '<span class="cd-approval-title">' + esc(m.title || m.name || 'Untitled') + '</span>' +
          (isViewerRole
            ? ''
            : '<button class="cd-approve-btn" data-camp-action="approve-milestone" data-project="' + safeProj + '" data-campaign="' + safeCamp + '" data-milestone="' + safeMs + '">Approve</button>' +
              '<button class="cd-reject-btn" data-camp-action="reject-milestone" data-project="' + safeProj + '" data-campaign="' + safeCamp + '" data-milestone="' + safeMs + '">Reject</button>') +
          '</div>';
      }
      html += '</div>';
    }

    // Campaign priority selector
    const currentPriority = (camp && camp.priority) || 'normal';
    const priorityLevels = ['critical', 'high', 'elevated', 'normal'];
    const priorityLabels = { critical: 'CRITICAL', high: 'HIGH', elevated: 'ELEVATED', normal: 'NORMAL' };
    html += '<div class="cd-priority-row">';
    html += '<span class="cd-priority-label">Priority:</span>';
    html += '<div class="cd-priority-buttons">';
    for (const lvl of priorityLevels) {
      const isActive = lvl === currentPriority;
      html += '<button class="cd-priority-btn ' + esc(lvl) + (isActive ? ' active' : '') + '" data-priority="' + esc(lvl) + '"' + (isViewerRole ? ' disabled' : '') + '>' + priorityLabels[lvl] + '</button>';
    }
    html += '</div></div>';

    // Progress bar
    html += '<div class="camp-progress" style="margin:10px 0 4px"><div class="camp-progress-fill" style="width:' + pct + '%"></div></div>';
    html += '<div class="td-meta"><span>' + completedMs + '/' + total + ' milestones</span><span>' + pct + '%</span></div>';

    // Description (if distinct from title)
    const desc = camp && camp.description;
    if (desc && desc !== (camp.title || camp.name)) {
      html += '<div class="td-desc">' + esc(desc) + '</div>';
    }

    // Goal / doneCriteria
    if (camp && camp.doneCriteria) {
      html += '<div class="td-section">Goal</div><div class="td-desc">' + esc(camp.doneCriteria) + '</div>';
    }

    // Milestones
    if (ms.length > 0) {
      html += '<div class="td-section">Milestones</div><div class="cd-scroll-body">';
      for (var i = 0; i < ms.length; i++) {
        var m = ms[i];
        var mStatus = m.status || 'pending';
        var iconChar = mStatus === 'completed' ? '&#x2714;'
          : mStatus === 'active' ? '&#x25B6;'
          : mStatus === 'failed' ? '&#x2716;'
          : mStatus === 'skipped' ? '&#x2014;'
          : mStatus === 'waiting_approval' ? '&#x23F8;'
          : mStatus === 'rejected' ? '&#x2716;' : '&#x25CB;';
        var tids = milestoneTaskIds(m);
        var taskCount = tids.length;
        var resolvedTasks = [];
        var tDone = 0, tCancelled = 0, tFailed = 0, tRunnable = 0;
        if (taskCount > 0 && taskMap) {
          for (var tj = 0; tj < tids.length; tj++) {
            var rt = taskMap[tids[tj]];
            if (!rt) continue;
            resolvedTasks.push(rt);
            var rtSt = (rt.status || 'queued').toLowerCase();
            if (rtSt === 'done' || rtSt === 'completed') tDone++;
            else if (rtSt === 'cancelled') tCancelled++;
            else if (rtSt === 'failed') tFailed++;
            else if (rtSt === 'queued' || rtSt === 'planning' || rtSt === 'executing' || rtSt === 'reviewing' || rtSt === 'deferred' || rtSt === 'sleeping') tRunnable++;
          }
        }
        var allResolvedCancelled = tids.length > 0 && resolvedTasks.length === tids.length && tCancelled === tids.length;
        var msTasksBadge = '';
        if (taskCount > 0) {
          var badgeCls = allResolvedCancelled ? 'ms-tasks cancelled' : 'ms-tasks';
          var badgeLabel = allResolvedCancelled
            ? (tCancelled + ' cancelled')
            : (tCancelled > 0 && resolvedTasks.length > 0
              ? (tDone + '/' + resolvedTasks.length + ' done · ' + tCancelled + ' cancelled')
              : (taskCount + ' task' + (taskCount !== 1 ? 's' : '')));
          msTasksBadge = '<span class="' + badgeCls + '">' + esc(badgeLabel) + '</span>';
        }
        var boundaryHeld = isMilestoneBoundaryHeld(m);
        var boundaryGate = milestoneBoundaryGate(m);
        var boundaryTitle = boundaryHeld
          ? ('Held' + (boundaryGate.heldBy ? ' by ' + boundaryGate.heldBy : '') +
             (boundaryGate.reason ? ': ' + boundaryGate.reason : ''))
          : 'Boundary gate open';
        var isViewer = window.SynapseAuth?.userRole === 'viewer';
        var gateRequiresApproval = mStatus === 'waiting_approval' || (m.requireApproval === true && m.approvalState !== 'approved');
        var statusChoices = MILESTONE_RECONCILE_STATUSES.filter(function (s) {
          return !(gateRequiresApproval && s === 'completed');
        });
        if (statusChoices.indexOf(mStatus) === -1) statusChoices.unshift(mStatus);
        var canHoldBoundary = ['completed', 'failed', 'skipped'].indexOf(mStatus) === -1;
        html += '<div class="cd-milestone ' + esc(mStatus) + (boundaryHeld ? ' boundary-held' : '') + '">' +
          '<div class="ms-header">' +
          '<span class="ms-icon ' + esc(mStatus) + '">' + iconChar + '</span>' +
          '<span class="ms-title">' + esc(m.title || m.name || 'Untitled') + '</span>' +
          (boundaryHeld ? '<span class="ms-boundary-badge" title="' + esc(boundaryTitle) + '">Boundary held</span>' : '') +
          msTasksBadge +
          '</div>' +
          '<div class="ms-priority-row">' +
          '<span class="ms-priority-label">Priority:</span>' +
          '<div class="ms-priority-buttons">' +
          priorityLevels.map(lvl => {
            const isActive = lvl === (m.priority || 'normal');
            return '<button class="ms-priority-btn ' + esc(lvl) + (isActive ? ' active' : '') + '" data-ms-id="' + esc(m.id) + '" data-priority="' + esc(lvl) + '"' + (isViewer ? ' disabled' : '') + '>' + priorityLabels[lvl] + '</button>';
          }).join('') +
          '</div></div>' +
          '<div class="ms-status-row">' +
          '<label class="ms-status-label" for="ms-status-' + esc(m.id) + '">Status:</label>' +
          '<select class="ms-status-select" id="ms-status-' + esc(m.id) + '" data-ms-id="' + esc(m.id) + '" aria-label="Milestone status"' + (isViewer ? ' disabled' : '') + '>' +
          statusChoices.map(function (s) {
            return '<option value="' + esc(s) + '"' + (s === mStatus ? ' selected' : '') + '>' + esc(s) + '</option>';
          }).join('') +
          '</select>' +
          '</div>' +
          ((boundaryHeld || canHoldBoundary)
            ? '<div class="ms-boundary-row">' +
              '<span class="ms-boundary-label">Boundary:</span>' +
              (boundaryHeld
                ? '<span class="ms-boundary-state">Held</span>' +
                  (isViewer ? '' : '<button class="ms-boundary-btn ms-boundary-release-btn" data-camp-action="release-milestone-boundary" data-project="' + esc(projectId) + '" data-campaign="' + esc(camp.id) + '" data-milestone="' + esc(m.id) + '" title="' + esc(boundaryTitle) + '">Release boundary</button>')
                : '<span class="ms-boundary-state">Open</span>' +
                  (isViewer ? '' : '<button class="ms-boundary-btn ms-boundary-hold-btn" data-camp-action="hold-milestone-boundary" data-project="' + esc(projectId) + '" data-campaign="' + esc(camp.id) + '" data-milestone="' + esc(m.id) + '" title="Pause only this milestone\'s transitions while sibling work continues">Hold boundary</button>')) +
              '</div>'
            : '') +
          (mStatus === 'waiting_approval'
            ? '<div class="ms-approval-row">' +
                '<span class="ms-approval-label">Action required</span>' +
                (isViewer
                  ? ''
                  : '<button class="ms-approve-btn" data-camp-action="approve-milestone" data-project="' + esc(projectId) + '" data-campaign="' + esc(camp.id) + '" data-milestone="' + esc(m.id) + '">Approve</button>' +
                    '<button class="ms-reject-btn" data-camp-action="reject-milestone" data-project="' + esc(projectId) + '" data-campaign="' + esc(camp.id) + '" data-milestone="' + esc(m.id) + '">Reject</button>') +
              '</div>'
            : '') +
          (m.doneCriteria ? '<div class="ms-criteria">' + esc(m.doneCriteria) + '</div>' : '') +
          (mStatus === 'active' && tids.length > 0 && resolvedTasks.length === tids.length && tCancelled === tids.length
            ? '<div class="ms-deadlock-notice">' +
              '<span class="ms-deadlock-text">' + esc('All ' + tCancelled + ' task' + (tCancelled === 1 ? '' : 's') + ' cancelled — milestone stalled with no active work.') + '</span>' +
              (status === 'active' && m.tasksDeclared !== true && (!window.SynapseAuth || ['admin', 'operator'].includes(window.SynapseAuth.userRole))
                ? '<button type="button" class="cd-lifecycle-btn ms-redecompose-btn" data-camp-action="redecompose-milestone" data-project="' + esc(projectId) + '" data-campaign="' + esc(camp.id) + '" data-milestone="' + esc(m.id) + '">Re-decompose</button>'
                : '') +
              '</div>'
            : '') +
          (function () {
            if (!resolvedTasks.length) return '';
            var items = '';
            for (var j = 0; j < resolvedTasks.length; j++) {
              var task = resolvedTasks[j];
              var pres = taskStatusPresentation(task.status);
              var showTag = pres.cls !== 'done' && pres.cls !== 'pending';
              items += '<button type="button" class="ms-task-item ' + esc(pres.cls) + '" ' +
                'data-camp-action="open-task" data-project="' + esc(projectId) + '" data-task-id="' + esc(task.id) + '" ' +
                'title="' + esc(pres.label + ': ' + (task.title || 'Untitled')) + '">' +
                '<span class="ms-task-icon" aria-hidden="true">' + pres.icon + '</span>' +
                '<span class="ms-task-title">' + esc(task.title || 'Untitled') + '</span>' +
                (showTag ? '<span class="ms-task-status">' + esc(pres.label.toLowerCase()) + '</span>' : '') +
                '</button>';
            }
            return items ? '<div class="ms-task-list">' + items + '</div>' : '';
          })() +
          '</div>';
      }
      html += '</div>';
    }

    // Strategist fields
    if (camp && camp.lastReviewSummary) {
      html += '<div class="td-section">Last Strategist Review</div><div class="td-desc">' + esc(camp.lastReviewSummary) + '</div>';
    }
    if (camp && camp.nextAction) {
      html += '<div class="td-section">Next Action</div><div class="td-desc">' + esc(camp.nextAction) + '</div>';
    }
    if (camp && camp.contingency) {
      html += '<div class="td-section">Contingency</div><div class="td-desc">' + esc(camp.contingency) + '</div>';
    }
    if (camp && camp.closeoutSummary) {
      html += '<div class="td-section">Closeout</div><div class="td-desc">' + esc(camp.closeoutSummary) + '</div>';
    }

    // Constraint input
    html += '<div style="margin-top:16px">' +
      '<div class="td-section">Add Constraint</div>' +
      '<div style="display:flex;gap:8px;margin-top:6px">' +
      '<input id="constraint-input" type="text" placeholder="Describe a constraint..." style="flex:1;padding:6px 10px;background:var(--surface-2);border:1px solid var(--border);border-radius:5px;color:var(--text);font-size:13px;font-family:inherit;outline:none">' +
      '<button data-camp-action="submit-constraint" style="padding:6px 12px;background:var(--primary);color:#fff;border:none;border-radius:5px;font-size:12px;cursor:pointer">Add</button>' +
      '</div>' +
      '</div>';

    // Socratic questions section. Labeled experimental: the socratic flow is
    // heuristic-driven and has not been validated end to end — don't present
    // it as finished agent research (ship-honestly rule).
    if ((camp && camp.type) === 'socratic' && Array.isArray(camp.questions) && camp.questions.length > 0) {
      html += '<div class="cd-section" style="margin-top:24px">' +
        '<div class="td-section">Socratic Questions (<span id="question-count">' + camp.questions.length + '</span>)' +
        ' <span style="font-size:10px;border:1px solid var(--border,#666);border-radius:3px;padding:0 4px;opacity:.7" title="The socratic campaign flow is heuristic-driven and not yet validated end to end">experimental</span></div>';
      
      for (let qi = 0; qi < camp.questions.length; qi++) {
        const q = camp.questions[qi];
        const qNum = qi + 1;
        const qPriority = q.priority != null ? q.priority : 5;
        const priorityLabel = qPriority <= 3 ? 'Critical' : qPriority <= 7 ? 'High' : 'Normal';
        const priorityClass = qPriority <= 3 ? 'priority-critical' : qPriority <= 7 ? 'priority-high' : 'priority-normal';
        
        html += '<div class="cd-question-item">' +
          '<div class="cd-question-header">' +
          '<span class="cd-question-number">Q' + qNum + '</span>' +
          '<span class="cd-question-priority ' + priorityClass + '">' + priorityLabel + ' (P' + qPriority + ')</span>' +
          '</div>';
        
        html += '<div class="cd-question-text">' + esc((q.question || q.assumptionChallenged || 'Untitled Question')) + '</div>';
        
        if (q.assumptionChallenged && q.assumptionChallenged !== (q.question || '')) {
          html += '<div class="cd-question-assumption">' +
            '<strong>Challenges:</strong> ' + esc(q.assumptionChallenged) +
          '</div>';
        }
        
        if (q.evidenceFor && q.evidenceFor.length > 0) {
          html += '<div class="cd-question-evidence cd-evidence-for">' +
            '<strong>Supporting Evidence:</strong>' +
            '<ul>' +
            q.evidenceFor.map(function(ef) { return '<li>' + esc(ef) + '</li>'; }).join('') +
            '</ul>' +
          '</div>';
        }
        
        if (q.evidenceAgainst && q.evidenceAgainst.length > 0) {
          html += '<div class="cd-question-evidence cd-evidence-against">' +
            '<strong>Contradictory Evidence:</strong>' +
            '<ul>' +
            q.evidenceAgainst.map(function(ea) { return '<li>' + esc(ea) + '</li>'; }).join('') +
            '</ul>' +
          '</div>';
        }
        
        if (q.impactIfWrong) {
          html += '<div class="cd-question-impact">' +
            '<strong>Impact if Wrong:</strong> ' + esc(q.impactIfWrong) +
          '</div>';
        }
        
        html += '</div>';
      }
      html += '</div>';
    }

    // Dispatches section
    html += '<div class="rd-panel expanded" id="campaign-rd-section">' +
      '<div class="rd-title"><span class="rd-chevron">&#x25B6;</span> ROUTING DECISIONS (<span id="campaign-rd-count">0</span>)</div>' +
      '<div class="rd-body" id="campaign-rd-body">' +
      '<div class="rd-scroll-container">' +
      '<table class="rd-table" id="campaign-rd-table">' +
      '<thead><tr><th>Time</th><th>Category</th><th>Agent</th><th>Reason</th><th>Trace</th></tr></thead>' +
      '<tbody></tbody>' +
      '</table>' +
      '</div>' +
      '<div id="campaign-rd-empty" class="rd-empty" style="display:none;">No dispatches yet</div>' +
      '</div>' +
      '</div>';

    panel.innerHTML = html;
    window.SynapseSteering?.mountCampaign?.(projectId, camp && camp.id);
    overlay.classList.add('visible');
    // Focus lands in the overlay, is trapped inside it, and returns to the
    // card that opened it (same trap the modals use).
    overlay.setAttribute('aria-labelledby', 'cd-title');
    overlay.onkeydown = function (ev) {
      if (ev.key === 'Tab') window.SynapseModals?.focusTrap?.(ev, overlay);
    };
    if (document.activeElement !== overlay && !overlay.contains(document.activeElement)) {
      (overlay.querySelector('.td-close') || overlay).focus();
    }
    loadCampaignDispatches(projectId, (camp && camp.id) ? camp.id : null);

    // Wire campaign priority buttons
    const campId = camp && camp.id;
    panel.querySelectorAll('.cd-priority-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const newPriority = btn.dataset.priority;
        const af = window.SynapseWebSocket?.authFetch;
        if (!af || !campId) return;
        try {
          const r = await af(`/api/projects/${encodeURIComponent(projectId)}/campaigns/${encodeURIComponent(campId)}/priority`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ priority: newPriority })
          });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          panel.querySelectorAll('.cd-priority-btn').forEach(b => b.classList.toggle('active', b.dataset.priority === newPriority));
          if (window.SynapseMessages?.showToast) window.SynapseMessages.showToast(`Campaign priority set to ${newPriority}`, 'success');
        } catch (e) { console.warn('Failed to set campaign priority:', e); }
      });
    });

    // Wire milestone status selects (PATCH milestone status)
    panel.querySelectorAll('.ms-status-select').forEach(sel => {
      sel.addEventListener('change', () => {
        const msId = sel.dataset.msId;
        const nextStatus = sel.value;
        if (!campId || !msId || !nextStatus) return;
        updateMilestoneStatus(projectId, campId, msId, nextStatus);
      });
    });

    // Wire milestone priority buttons
    panel.querySelectorAll('.ms-priority-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const msId = btn.dataset.msId;
        const newPriority = btn.dataset.priority;
        const af = window.SynapseWebSocket?.authFetch;
        if (!af || !campId) return;
        try {
          const r = await af(`/api/projects/${encodeURIComponent(projectId)}/campaigns/${encodeURIComponent(campId)}/milestones/${encodeURIComponent(msId)}/priority`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ priority: newPriority === 'normal' ? null : newPriority })
          });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const row = btn.closest('.ms-priority-buttons');
          if (row) row.querySelectorAll('.ms-priority-btn').forEach(b => b.classList.toggle('active', b.dataset.priority === newPriority));
          if (window.SynapseMessages?.showToast) window.SynapseMessages.showToast(`Milestone priority set to ${newPriority}`, 'success');
        } catch (e) { console.warn('Failed to set milestone priority:', e); }
      });
    });
  }

  // Delegated dispatch for rendered action buttons. Inline onclick attributes
  // are blocked by the CSP (script-src carries no 'unsafe-inline'), so every
  // render path emits data-camp-action + data-project/-campaign/-milestone
  // instead. One document-level listener survives all re-renders.
  let campActionListenerBound = false;
  function handleCampAction(e) {
    const btn = e.target.closest('[data-camp-action]');
    if (!btn) return;
    const { campAction, project, campaign, milestone, campTitle, taskId } = btn.dataset;
    switch (campAction) {
      case 'close-detail': closeCampaignDetail(); break;
      case 'ack-recovery': ackRecovery(project, campaign); break;
      case 'signoff-approve': approveSignoff(project, campaign, btn.dataset.primaryAction, btn.closest('.cd-signoff-banner, .camp-item')); break;
      case 'signoff-reject': rejectSignoff(project, campaign, btn.closest('.cd-signoff-banner, .camp-item')); break;
      case 'open': openCampaignDetail(project, campaign); break;
      case 'scope': window.SynapseShellNav.setWorkFilter({ project, campaign: btn.getAttribute('aria-pressed') === 'true' ? '' : campaign }); break;
      case 'pause': pauseCampaign(project, campaign); break;
      case 'resume': resumeCampaign(project, campaign); break;
      case 'acknowledge': acknowledgeFailure(project, campaign); break;
      case 'retire': retireCampaign(project, campaign, campTitle); break;
      case 'revive': reviveCampaign(project, campaign, campTitle); break;
      case 'open-task': if (taskId) { closeCampaignDetail(); window.SynapseTasks?.openTaskDetail?.(project, taskId); } break;
      case 'redecompose-milestone': redecomposeMilestone(project, campaign, milestone, btn); break;
      case 'approve-milestone': approveMilestone(project, campaign, milestone); break;
      case 'reject-milestone': rejectMilestone(project, campaign, milestone); break;
      case 'hold-milestone-boundary': milestoneBoundaryAction(project, campaign, milestone, 'hold'); break;
      case 'release-milestone-boundary': milestoneBoundaryAction(project, campaign, milestone, 'release'); break;
      case 'submit-constraint': submitConstraint(); break;
    }
  }

  let framePending = false;
  function queueRender() {
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(() => { framePending = false; renderCampaigns(); });
  }

  function init() {
    if (!campActionListenerBound) {
      workspace().subscribe((evt) => { if (!evt || evt.type === 'campaigns' || evt.type === 'tasks' || evt.type === 'scope') queueRender(); });
      document.addEventListener('click', handleCampAction);
      window.addEventListener('synapse:project-changed', function (e) {
        const pid = e?.detail?.projectId;
        if (pid) backfillCheckpointsForProject(pid);
      });
      window.addEventListener('synapse:view-changed', function (e) {
        if (e?.detail?.view === 'work') {
          if (campaignsDirty) renderCampaigns();
          refreshCampaigns({ force: false });
        }
      });
      campActionListenerBound = true;
    }
    if (campaignOverlayListenersBound) return;

    // Wire overlay backdrop click and delegated dispatch table click once.
    const overlay = document.getElementById('campaign-detail-overlay');
    if (overlay) {
      overlay.addEventListener('click', function (e) {
        if (e.target === overlay) closeCampaignDetail();
      });
      overlay.addEventListener('click', handleDispatchTableClick);
      campaignOverlayListenersBound = true;
    }
  }

  // --- Public API ---
  window.SynapseCampaigns = {
    refreshCampaigns,
    refreshCampaignList,
    backfillCheckpointsForProject,
    openCampaignDetail,
    closeCampaignDetail,
    renderCampaigns,
    renderCampaignDetail,
    pauseCampaign,
    resumeCampaign,
    retireCampaign,
    reviveCampaign,
    isRetirableStatus,
    ackRecovery,
    approveMilestone,
    rejectMilestone,
    updateMilestoneStatus,
    milestoneBoundaryAction,
    submitConstraint,
    appendLiveRoutingDecision,
    campaignAction,
    normalizeCampaign,
    normalizeMilestones,
    countTaskStatuses,
    calculateMilestoneProgress,
    calculateCampaignProgress,
    aggregateTaskPipeline,
    createEmptyCampaignViewModel,
    get campaignsCache() { return cachedCampaigns(); },
    init,
  };
})();
