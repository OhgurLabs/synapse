/**
 * @module input.js
 * @domain Input Handling & Message Sending
 * @description User input, @-autocomplete, /command autocomplete, message
 *   sending, mode selection (auto/solo/pair/council), context label, sidebar
 *   project/channel tree rendering, and unread badge management.
 *
 * @namespace window.SynapseInput
 * @exports {
 *   send(): void,
 *   renderSidebar(): void,
 *   switchChannel(projectId: string, channelId: string): void,
 *   updateContextLabel(): void,
 *   updateUnreadBadge(projectId: string, channelId: string): void,
 *   activeProject: string|null,
 *   activeChannel: string|null,
 *   projects: Object[],
 *   unreadCounts: Object
 * }
 * @depends window.SynapseWebSocket.wsSend
 *          window.SynapseMessages.clearMessages
 * @init init() — call after DOMContentLoaded
 */
import { attentionPill, button, element, focusBack, getLayout, LIFECYCLE_LABELS, newActionKey, locateTreeProject, projectRuntime, setExpanded, projectState,
  put, refreshProjectTree, renderProjectTree, setProjectTreePrincipal, settingsRequest, openControlDialog } from './project-tree.js';
import { bindPopover } from './popover.js';
import { campaignRank, decisionText, groupSpec, projectWork } from './workspace-branch.js';
import { countLabel } from './workspace-model.js';
import { LAST_CHANNEL_KEY } from './provider-meta.js';

(function () {
  'use strict';

  // --- State ---
  let inputEl = null;
  let activeProject = null;
  let activeChannel = null;
  let projects = [];
  let unreadCounts = {};
  let conversationProtocols = false;
  let principal = null;

  // --- Workspace tree ---
  // The tree, the Work view and the counters all read this one store.
  const workspace = () => window.SynapseWorkspaceModel?.store ?? null;
  let scopedProjects = null;
  let scopedLayout = null;
  let renderQueued = false;
  let subscribed = false;

  /** Hand the visible projects to the shared store; whatever left the list is dropped there. */
  function syncScope() {
    const store = workspace();
    if (!store) return null;
    if (!subscribed) { subscribed = true; store.subscribe(queueRender); }
    if (scopedProjects !== projects || scopedLayout !== getLayout()) {
      scopedProjects = projects;
      scopedLayout = getLayout();
      store.setScope(projects, scopedLayout);
    }
    return store;
  }

  /** Bursts of store and socket updates paint once per frame. */
  function queueRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; renderSidebar(); });
  }

  const openWork = (filter) => {
    window.SynapseShellNav?.setWorkFilter(filter);
    window.SynapseShellNav?.show('work');
    closeDrawer();
  };
  const closeDrawer = () => { if (window.innerWidth <= 1024) window.SynapseSidebar?.closeMobileDrawer?.(); };
  // The first campaign that needs a look opens by itself, once per project and session.
  const openedCampaign = new Map();
  let nodes = new Map();

  const branchContext = {
    projectLabel: projectId => projects.find(p => p.id === projectId)?.displayName || projectId,
    completedTasksOf: projectId => nodes.get(projectId)?.completedTasks ?? [],
    detail: (projectId, taskId) => workspace().detail(projectId, taskId),
    loadDetail: (projectId, taskId) => workspace().loadDetail(projectId, taskId),
    openTask: (projectId, taskId) => window.SynapseTasks?.openTaskDetail(projectId, taskId),
    openCampaign: (projectId, campaignId) => window.SynapseCampaigns?.openCampaignDetail(projectId, campaignId),
    selectCampaign: (projectId, campaignId) => window.SynapseShellNav?.setWorkFilter({ project: projectId, campaign: campaignId }),
    isSelected: (projectId, campaignId) => {
      const nav = window.SynapseShellNav;
      return nav?.current === 'work' && nav.workFilter.project === projectId && nav.workFilter.campaign === campaignId;
    },
    showWork: (projectId, campaignId) => openWork({ project: projectId, campaign: campaignId }),
    campaignAction: (name, ...args) => window.SynapseCampaigns?.[name]?.(...args),
    taskAction: (projectId, taskId, action) => window.SynapseTasks?.taskAction(projectId, taskId, action),
    canRetire: status => window.SynapseCampaigns?.isRetirableStatus?.(status) === true,
    reload: projectId => workspace().ensureCampaigns(projectId, { force: true, visible: true }),
    defaultCampaign: projectId => {
      if (projectId !== activeProject) return openedCampaign.get(projectId) ?? null;
      const proj = projects.find(p => p.id === projectId);
      if (proj && projectState(proj) !== 'active') return null;
      if (!openedCampaign.has(projectId)) {
        const node = nodes.get(projectId);
        if (node?.campaignState.status !== 'ready') return null;
        const first = [...node.campaigns].sort((a, b) => campaignRank(a) - campaignRank(b))[0];
        openedCampaign.set(projectId, first?.id ?? null);
      }
      return openedCampaign.get(projectId);
    },
  };

  function renderSidebar() {
    const store = syncScope();
    nodes = new Map((store?.model.tree().projects ?? []).map(node => [node.id, node]));
    renderProjectTree({
      projects, projectSpec, renderContext: updateContextLabel,
      attentionOf: ids => ids.reduce((sum, id) => sum + (nodes.get(id)?.rollup.attention ?? 0), 0),
    });
  }

  const lastChannelByProject = new Map();

  function channelIds(proj) {
    return (Array.isArray(proj?.channels) ? proj.channels : [])
      .map(ch => (typeof ch === 'string' ? ch : ch?.id))
      .filter(id => typeof id === 'string' && id.length > 0);
  }

  // The row lands on the channel already open for that project, else its
  // defaultChannel, else #general. The caret stays the only expand/collapse.
  function channelForProject(proj) {
    const ids = channelIds(proj);
    const known = id => ids.length === 0 || ids.includes(id);
    const current = lastChannelByProject.get(proj.id);
    if (typeof current === 'string' && known(current)) return current;
    if (proj.id === activeProject && typeof activeChannel === 'string' && known(activeChannel)) return activeChannel;
    if (typeof proj.defaultChannel === 'string' && known(proj.defaultChannel)) return proj.defaultChannel;
    if (ids.includes('general')) return 'general';
    return ids[0] || 'general';
  }

  function selectProject(proj) {
    const channelId = channelForProject(proj);
    if (proj.id === activeProject && channelId === activeChannel) return;
    switchChannel(proj.id, channelId);
  }

  function projectSpec(proj) {
    const node = nodes.get(proj.id);
    const status = projectState(proj);
    const runtime = projectRuntime(proj.id);
    const canEdit = getLayout().capabilities?.canEdit === true;
    const sealed = proj.sealed === true;
    const rollup = node?.rollup;
    const attention = rollup?.attention ?? 0;
    const badge = projectBadge(proj, status, runtime);
    const summary = sealed ? 'Chat only' : [
      rollup?.openTasks ? `${countLabel(rollup.openTasks, rollup.openTasksLowerBound)} open` : node?.campaignState.status === 'empty' ? '' : 'No open tasks',
      rollup && decisionText(rollup),
    ].filter(Boolean).join(' · ');
    const revivable = status === 'tabled' && canEdit;
    return {
      key: 'project:' + proj.id, kind: 'project', label: proj.displayName || proj.id, attention,
      fp: [badge, summary, attention], loaded: node ? node.campaignState.status !== 'empty' : false,
      dataset: { project: proj.id, attention: String(attention) },
      expandable: true, focusable: true, open: proj.id === activeProject && status === 'active', selected: proj.id === activeProject,
      paint: row => {
        row.title = [proj.displayName || proj.id, badge?.title, summary].filter(Boolean).join(' · ');
        put(row, element('span', { class: 'tree-line' },
          element('span', { class: 'project-node-label', text: proj.displayName || proj.id }),
          badge && element('span', { class: badge.className, text: badge.text, title: badge.title }),
          attentionPill(attention)),
        element('span', { class: 'tree-summary', text: summary }));
      },
      activate: () => selectProject(proj),
      actions: () => [
        ...(sealed ? [] : [{ label: 'Show in Work', run: () => openWork({ project: proj.id, campaign: '' }) }]),
        ...(revivable ? [{ label: 'Revive project', run: () => reviveProject(proj.id) }] : []),
        ...(!sealed && status === 'active' ? [{ label: 'New channel…', run: () => openChannelModal(proj) }] : []),
      ],
      onExpand: sealed ? null : () => {
        const store = workspace();
        if (!store) return;
        return store.ensureCampaigns(proj.id, { visible: true })
          .then(() => window.SynapseCampaigns?.backfillCheckpointsForProject?.(proj.id));
      },
      children: () => [channelsSpec(proj, status), ...(node ? projectWork(node, branchContext) : [])],
    };
  }

  function projectBadge(proj, status, runtime) {
    const windowHeld = status === 'active' && ['outside_execution_window', 'provider_peak_window'].includes(runtime?.window?.admission?.code);
    if (status !== 'active') return { text: LIFECYCLE_LABELS[status], className: 'proj-paused-badge' };
    if (runtime?.lifecycle?.operationId) return { text: 'Draining', className: 'proj-paused-badge' };
    if (windowHeld) return { text: 'Dormant', className: 'proj-paused-badge', title: dormantLabel(runtime.window) };
    if (proj.sealed) return { text: 'chat', className: 'proj-chat-tag' };
    if ((proj.allocation ?? 100) === 0) return { text: 'Off', className: 'proj-paused-badge alloc-pill is-off', title: 'Allocation off (0%)' };
    return null;
  }

  function openChannelModal(proj) {
    // chan-create-btn reads activeProject, so switch context first.
    if (proj.id !== activeProject) switchChannel(proj.id, 'general');
    window.openModal?.('modal-channel');
  }

  function channelsSpec(proj, status) {
    const list = (Array.isArray(proj.channels) ? proj.channels : []).map(ch => (typeof ch === 'string' ? ch : ch.id));
    const writable = !proj.sealed && status === 'active';
    const unread = list.reduce((sum, id) => sum + (unreadCounts[`${proj.id}/${id}`] || 0), 0);
    // Collapsed, the row still answers "where am I" and "is anything new".
    const meta = [proj.id === activeProject && list.includes(activeChannel) ? '#' + activeChannel : '', unread ? `${unread} unread` : ''].filter(Boolean).join(' · ');
    return groupSpec('channels:' + encodeURIComponent(proj.id), 'Channels', list.length, () => [
      ...list.map(id => channelSpec(proj, id, writable)),
      ...(writable ? [{
        key: 'add-channel:' + proj.id, kind: 'channel', label: 'New channel', fp: [], className: 'sidebar-channel sidebar-add-channel',
        paint: row => row.append(element('span', { class: 'hash', 'aria-hidden': 'true', text: '+' }), element('span', { class: 'project-node-label', text: 'New channel' })),
        activate: () => openChannelModal(proj),
      }] : []),
    ], { meta, open: proj.sealed === true });
  }

  function channelSpec(proj, chId, writable) {
    const key = `${proj.id}/${chId}`;
    const count = unreadCounts[key] || 0;
    const active = proj.id === activeProject && chId === activeChannel;
    return {
      key: 'channel:' + proj.id + ':' + chId, kind: 'channel', label: '#' + chId, fp: [count],
      className: 'sidebar-channel' + (active ? ' active' : ''), current: active, dataset: { project: proj.id, channel: chId },
      paint: row => row.append(element('span', { class: 'hash', 'aria-hidden': 'true', text: '#' }), element('span', { class: 'project-node-label', text: chId }),
        element('span', { class: 'unread-badge' + (count ? ' visible' : ''), 'data-key': key, text: count || '' })),
      activate: () => {
        window.SynapseShellNav?.show('projects');
        switchChannel(proj.id, chId);
      },
      actions: chId !== 'general' && writable ? () => [{ label: 'Delete channel…', danger: true, run: () => deleteChannel(proj.id, chId) }] : null,
    };
  }

  function deleteChannel(projectId, chId) {
    if (!confirm(`Delete #${chId}? This removes all messages.`)) return;
    window.SynapseWebSocket?.authFetch(`/api/projects/${projectId}/channels/${chId}`, { method: 'DELETE' })
      .then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); })
      .catch(err => window.SynapseMessages?.showToast?.(`Failed to delete #${chId}: ${err.message}`, 'error'));
  }

  // --- Project menu: allocation and agent roster ---
  function renderProjectControls(proj, status, runtime) {
    const host = document.getElementById('project-controls');
    if (!host) return;
    host.replaceChildren();
    const authFetch = window.SynapseWebSocket?.authFetch;
    if (!authFetch || proj.sealed || status !== 'active') return;
    const alloc = runtime?.lifecycle?.operationId ? 0 : proj.allocation ?? 100;
    const patch = body => authFetch(`/api/projects/${proj.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then(res => { if (!res?.ok) throw new Error('HTTP ' + res?.status); return res.json(); });
    const update = change => { projects = projects.map(p => (p.id === proj.id ? { ...p, ...change } : p)); renderSidebar(); };

    const buttons = [0, 25, 50, 75, 100].map(pct => button(pct === 0 ? 'Off' : pct + '%', () => {
      // Optimistic: the click shows at once and is taken back if the server refuses.
      update({ allocation: pct });
      patch({ allocation: pct }).catch(err => {
        update({ allocation: proj.allocation });
        window.SynapseMessages?.showToast?.('Allocation not changed: ' + err.message, 'error');
      });
    }, { class: 'power-btn' + (alloc === pct ? ' active' : ''), 'aria-pressed': String(alloc === pct), title: pct === 0 ? 'Turn allocation off' : `Set allocation to ${pct}%` }));
    host.append(element('div', { class: 'project-menu-label', id: 'project-allocation-label', text: 'Allocation' }),
      element('div', { class: 'sidebar-power-row', role: 'group', 'aria-labelledby': 'project-allocation-label' }, ...buttons));

    // RosterSpec: explicit agents AND/OR model-tier classes, union semantics.
    // null = all agents. A roles matrix set via the API is preserved untouched.
    const spec = (proj.agents && typeof proj.agents === 'object' && !Array.isArray(proj.agents)) ? proj.agents
      : (Array.isArray(proj.agents) && proj.agents.length ? { agents: proj.agents } : null);
    const pinned = spec ? [...(spec.agents || []), ...(spec.classes || []).map(c => `class:${c}`)] : [];
    const roster = element('div', { class: 'agent-roster-pop', hidden: true });
    const toggle = button(spec ? `Agents: ${pinned.length || 'by role'}…` : 'Agents: all…', async () => {
      if (!roster.hidden) { roster.hidden = true; toggle.setAttribute('aria-expanded', 'false'); return; }
      const [all, classes] = await Promise.all(['/api/agents', '/api/agent-classes'].map(path => authFetch(path).then(r => r.json()).catch(() => [])));
      const check = (kind, value, label, note, on) => element('label', { class: 'roster-option' },
        element('input', { type: 'checkbox', 'data-kind': kind, value, checked: on }), label, element('span', { class: 'field-hint', text: note }));
      const picked = kind => [...roster.querySelectorAll(`input[data-kind="${kind}"]:checked`)].map(input => input.value);
      const apply = agents => patch({ agents }).then(body => update({ agents: body.agents ?? null }))
        .catch(err => window.SynapseMessages?.showToast?.('Agents not changed: ' + err.message, 'error'));
      roster.replaceChildren(
        element('div', { class: 'project-menu-label', text: 'Agents' }),
        ...(Array.isArray(all) ? all : []).map(a => check('agent', a.id, a.name || a.id, a.provider || '', (spec?.agents || []).includes(a.id))),
        ...(Array.isArray(classes) && classes.length ? [element('div', { class: 'project-menu-label', text: 'Model classes' })] : []),
        ...(Array.isArray(classes) ? classes : []).map(c => check('class', c.class, 'All ' + c.class, `${c.agentIds.length} agent${c.agentIds.length === 1 ? '' : 's'}`, (spec?.classes || []).includes(c.class))),
        element('div', { class: 'sidebar-power-row' },
          button('Apply', () => {
            const agents = picked('agent'), picks = picked('class'), roles = spec?.roles || undefined;
            apply(agents.length || picks.length || roles ? { agents: agents.length ? agents : undefined, classes: picks.length ? picks : undefined, roles } : null);
          }, { class: 'power-btn roster-apply' }),
          button('All agents', () => apply(null), { class: 'power-btn roster-all' })));
      roster.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
    }, { class: 'btn-icon-header', 'aria-expanded': 'false', title: spec ? `Pinned to: ${pinned.join(', ') || '(role matrix only)'}` : 'All agents may work this project' });
    host.append(toggle, roster);
  }

  function dormantLabel(windowConfig) {
    const next = windowConfig.admission.nextWakeAt ?? windowConfig.admission.nextOffPeakAt;
    if (!next) return 'Dormant';
    return 'Dormant · wakes ' + new Date(next).toLocaleTimeString([], {
      hour: '2-digit', minute: '2-digit', timeZone: windowConfig.timezone,
    });
  }

  async function reviveProject(id) {
    try {
      const state = await settingsRequest('/api/projects/' + encodeURIComponent(id) + '/lifecycle');
      await settingsRequest('/api/projects/' + encodeURIComponent(id) + '/lifecycle/transitions', 'POST',
        { to: 'active', expectedVersion: state.version }, { 'Idempotency-Key': newActionKey() });
      await refreshProjectTree();
    } catch (error) { window.SynapseMessages?.showToast?.(error.message, 'error'); }
  }

  /** The row, and the count on a collapsed Channels branch, repaint together. */
  function updateUnreadBadge() {
    queueRender();
  }

  function draftKey(projectId = activeProject, channelId = activeChannel) {
    if (!projectId || !channelId) return null;
    return `synapse:draft:${projectId}:${channelId}`;
  }

  function persistComposerDraft() {
    const key = draftKey();
    if (!key || !inputEl) return;
    try {
      if (inputEl.value) sessionStorage.setItem(key, inputEl.value);
      else sessionStorage.removeItem(key);
    } catch { /* sessionStorage may be unavailable */ }
  }

  function restoreComposerDraft() {
    const key = draftKey();
    if (!key || !inputEl || inputEl.value) return;
    try {
      const saved = sessionStorage.getItem(key);
      if (typeof saved === 'string' && saved.length) {
        inputEl.value = saved;
        inputEl.dispatchEvent(new Event('input'));
      }
    } catch { /* sessionStorage may be unavailable */ }
  }

  function switchChannel(projectId, channelId, { locate = true } = {}) {
    persistComposerDraft();
    // A draft belongs to its channel: park it here instead of carrying it over.
    if (inputEl && activeProject && (projectId !== activeProject || channelId !== activeChannel)) {
      inputEl.value = '';
      inputEl.style.height = '';
    }
    activeProject = projectId;
    activeChannel = channelId;
    if (projectId && channelId) lastChannelByProject.set(projectId, channelId);
    if (locate) locateTreeProject(projectId);
    // Persist for next page load — restored from websocket.js init handler.
    try {
      localStorage.setItem(LAST_CHANNEL_KEY, JSON.stringify({ project: projectId, channel: channelId }));
    } catch { /* localStorage may be disabled — non-fatal */ }
    renderSidebar();
    updateContextLabel();
    window.dispatchEvent(new CustomEvent('synapse:project-changed', { detail: { projectId, channelId } }));
    if (window.SynapseMessages) window.SynapseMessages.clearMessages();
    if (window.SynapseWebSocket) {
      window.SynapseWebSocket.wsSend({ type: 'subscribe', project: projectId, channel: channelId });
    }
    if (window.innerWidth <= 1024) {
      const sidebar = document.getElementById('sidebar');
      if (sidebar && !sidebar.classList.contains('sidebar-collapsed')) {
        window.SynapseSidebar?.collapseSidebar?.(false);
      }
    }
    restoreComposerDraft();
  }

  function updateContextLabel() {
    const label = document.getElementById('context-label');
    if (!label) return;
    if (activeProject && activeChannel) {
      // Render as clickable spans so users can locate the current
      // project/channel in the sidebar with one click. Both halves
      // scroll-into-view the matching sidebar entry; clicking the
      // channel half also flashes a brief highlight so the eye can
      // catch it on long sidebars.
      const projEl = document.createElement('span');
      projEl.className = 'project-name context-clickable';
      const project = projects.find(entry => entry.id === activeProject);
      const ancestry = [];
      let parent = project?.parentProjectId;
      while (parent && !ancestry.includes(parent)) {
        const visible = projects.find(entry => entry.id === parent);
        if (!visible) break;
        ancestry.unshift(parent);
        parent = visible.parentProjectId;
      }
      projEl.textContent = [...ancestry, project?.displayName || activeProject].join(' / ');
      projEl.title = 'Locate in sidebar';
      projEl.addEventListener('click', () => scrollSidebarTo(activeProject, activeChannel));
      const sep = document.createTextNode(' / #');
      const chanEl = document.createElement('span');
      chanEl.className = 'channel-name context-clickable';
      chanEl.textContent = activeChannel;
      chanEl.title = 'Locate in sidebar';
      chanEl.addEventListener('click', () => scrollSidebarTo(activeProject, activeChannel));
      label.replaceChildren(projEl, sep, chanEl);
      updateProjectHeader(project);
    } else {
      label.textContent = '';
      updateProjectHeader(null);
    }
    updateComposer();
  }

  function updateProjectHeader(project) {
    const header = document.getElementById('project-canvas-header');
    const title = document.getElementById('project-header-title');
    const life = document.getElementById('project-header-lifecycle');
    const win = document.getElementById('project-header-window');
    const actions = document.getElementById('project-header-actions');
    if (!header || !title || !life || !win || !actions) return;
    if (!project) {
      header.hidden = true;
      return;
    }
    header.hidden = false;
    title.textContent = project.displayName || project.id;
    const status = projectState(project);
    const runtime = projectRuntime(project.id);
    life.hidden = status === 'active'; // the normal state needs no badge
    life.textContent = LIFECYCLE_LABELS[status] || status;
    life.dataset.state = status;
    const dormant = runtime?.window && ['outside_execution_window', 'provider_peak_window'].includes(runtime.window.admission?.code);
    if (dormant) {
      win.hidden = false;
      win.textContent = dormantLabel(runtime.window);
    } else {
      win.hidden = true;
      win.textContent = '';
    }
    const canEdit = getLayout().capabilities?.canEdit === true;
    const alloc = runtime?.lifecycle?.operationId ? 0 : project.allocation ?? 100;
    const chip = document.getElementById('project-header-allocation');
    if (chip) {
      chip.hidden = Boolean(project.sealed) || status !== 'active';
      chip.textContent = alloc === 0 ? 'Allocation off' : `Allocation ${alloc}%`;
    }
    // The tree repaints many times a minute: leave an open menu and its focus alone.
    const fingerprint = JSON.stringify([project.id, project.sealed, status, alloc, project.agents, canEdit]);
    if (actions.dataset.fingerprint === fingerprint) return;
    actions.dataset.fingerprint = fingerprint;
    actions.replaceChildren();
    renderProjectControls(project, status, runtime);
    if (project.sealed) return;
    const item = { class: 'btn-icon-header proj-loops-link', 'data-close-popover': '' };
    if (status === 'tabled' && canEdit) actions.append(button('Revive', () => reviveProject(project.id), item));
    else {
      actions.append(
        button('Show in Work', () => openWork({ project: project.id, campaign: '' }), item),
        button('Loops', () => window.dispatchEvent(new CustomEvent('synapse:open-loops', { detail: { projectId: project.id } })), item));
      if (canEdit) actions.append(button('Subprojects', () => showSubprojects(project), item));
    }
  }

  async function showSubprojects(project) {
    try {
      const items = await settingsRequest('/api/projects/' + encodeURIComponent(project.id) + '/subprojects');
      const children = Array.isArray(items) ? items : items.subprojects ?? [];
      const list = element('ul', {}, ...children.map(child => element('li', {}, child.displayName || child.id)));
      openControlDialog('Subprojects of ' + (project.displayName || project.id),
        children.length ? list : element('p', { text: 'No subprojects' }));
    } catch (error) { window.SynapseMessages?.showToast?.(error.message, 'error'); }
  }

  function updateComposer() {
    const wrapper = document.getElementById('input-wrapper');
    const send = document.getElementById('send');
    const banner = document.getElementById('project-lifecycle-banner');
    if (!wrapper || !send || !banner) return;
    const project = projects.find(entry => entry.id === activeProject);
    const runtime = projectRuntime(activeProject);
    const status = project ? projectState(project) : 'active';
    const dormant = runtime?.window?.applyToChat && ['outside_execution_window', 'provider_peak_window'].includes(runtime.window.admission?.code);
    const held = status !== 'active' || runtime?.lifecycle?.operationId || dormant;
    wrapper.hidden = send.hidden = Boolean(held);
    banner.hidden = !held;
    if (!held) return;
    const text = dormant ? dormantLabel(runtime.window) : runtime?.lifecycle?.operationId ? 'Lifecycle transition in progress' :
      status === 'tabled' ? 'This project is tabled.' : LIFECYCLE_LABELS[status] + ' · Read-only history';
    banner.replaceChildren(element('span', { text }));
    if (status === 'tabled' && getLayout().capabilities.canEdit) banner.append(button('Revive', () => reviveProject(activeProject)));
    const snapshotId = runtime?.lifecycle?.finalSnapshotId;
    if (snapshotId) banner.append(element('a', { href: '/api/projects/' + encodeURIComponent(activeProject) +
      '/snapshots/' + encodeURIComponent(snapshotId), target: '_blank', rel: 'noopener', text: 'Verified evidence' }));
  }

  function scrollSidebarTo(projectId, channelId) {
    if (!projectId) return;
    // "Locate" means in the whole workspace, whatever the tree is focused on.
    if (window.innerWidth <= 1024) window.SynapseSidebar?.expandSidebar?.(false);
    focusBack(0);
    locateTreeProject(projectId, { force: true });
    if (channelId) setExpanded('channels:' + encodeURIComponent(projectId), true);
    renderSidebar();
    const selector = channelId
      ? `[data-project="${CSS.escape(projectId)}"][data-channel="${CSS.escape(channelId)}"]`
      : `[data-project="${CSS.escape(projectId)}"]`;
    const el = document.querySelector(`#sidebar ${selector}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('sidebar-flash');
    setTimeout(() => el.classList.remove('sidebar-flash'), 1200);
  }

  // --- Message sending ---
  function setConversationProtocols(enabled) {
    conversationProtocols = enabled === true;
    const controls = document.getElementById('conversation-controls');
    if (controls) controls.hidden = !conversationProtocols;
  }

  function readConversationOptions() {
    if (!conversationProtocols) return undefined;
    const mode = document.getElementById('conversation-mode')?.value;
    if (!mode) return undefined;
    const options = { mode };
    for (const [id, field] of [
      ['conversation-timeout', 'turnTimeoutMs'],
      ['conversation-local-timeout', 'localTurnTimeoutMs'],
    ]) {
      const input = document.getElementById(id);
      const ms = Math.round(input.valueAsNumber * 60000);
      if (!input.validity.valid || (input.value && ms < 1000)) {
        throw new Error('Enter a timeout between one second and 30 minutes.');
      }
      if (input.value) options[field] = ms;
    }
    const agentId = /^[a-z0-9][a-z0-9_-]{0,63}$/;
    if (mode === 'roundtable') {
      const rounds = document.getElementById('conversation-rounds');
      if (!rounds.validity.valid || !rounds.value) throw new Error('Enter a round count from 1 to 4.');
      options.rounds = rounds.valueAsNumber;
      const order = document.getElementById('conversation-order').value.trim();
      if (order) {
        options.order = order.split(',').map(value => value.trim().toLowerCase());
        if (options.order.length > 12 || options.order.some(id => !agentId.test(id))
            || new Set(options.order).size !== options.order.length) {
          throw new Error('Enter up to 12 unique agent IDs in speaking order.');
        }
      }
    }
    if (mode === 'debate') {
      options.sides = Array.from(document.querySelectorAll('#conversation-sides .conversation-fields'), row => ({
        label: row.querySelector('[data-side-label]').value.trim(),
        opener: row.querySelector('[data-side-opener]').value.trim().toLowerCase(),
      }));
      if (options.sides.some(side => !side.label || !agentId.test(side.opener))
          || new Set(options.sides.map(side => side.label.toLowerCase())).size !== options.sides.length
          || new Set(options.sides.map(side => side.opener)).size !== options.sides.length) {
        throw new Error('Give each side a unique name and a unique opener agent ID.');
      }
      options.missingOpening = document.getElementById('conversation-missing').value;
    }
    return options;
  }

  function showConversationError(message = '') {
    const error = document.getElementById('conversation-error');
    if (!error) return;
    error.textContent = message;
    error.hidden = !message;
    if (message) document.getElementById('conversation-settings').open = true;
  }

  function initConversationControls() {
    const select = document.getElementById('conversation-mode');
    if (!select) return;
    const settings = document.getElementById('conversation-settings');
    const roundtable = document.getElementById('conversation-roundtable');
    const debate = document.getElementById('conversation-debate');
    const sides = document.getElementById('conversation-sides');
    const addSide = document.getElementById('conversation-add-side');
    function appendSide(removable) {
      const row = document.createElement('div');
      row.className = 'conversation-fields';
      row.innerHTML = '<label>Side name <input type="text" maxlength="80" data-side-label></label>'
        + '<label>Opener agent ID <input type="text" maxlength="64" data-side-opener></label>';
      if (removable) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Remove side';
        remove.addEventListener('click', () => {
          row.remove();
          addSide.disabled = false;
          addSide.focus();
        });
        row.appendChild(remove);
      }
      sides.appendChild(row);
      addSide.disabled = sides.children.length >= 8;
      if (removable) row.querySelector('input').focus();
    }
    appendSide(false);
    appendSide(false);
    addSide.addEventListener('click', () => appendSide(true));
    function update() {
      settings.hidden = !select.value;
      roundtable.hidden = select.value !== 'roundtable';
      debate.hidden = select.value !== 'debate';
      if (!debate.hidden) settings.open = true;
      showConversationError();
    }
    select.addEventListener('change', update);
    settings.addEventListener('input', () => showConversationError());
    update();
  }

  function send() {
    if (document.getElementById('input-wrapper')?.hidden) return;
    if (!inputEl) return;
    const content = inputEl.value.trim();
    if (!content || !activeProject || !activeChannel) return;

    const activeMode = document.querySelector('#mode-selector .mode-btn.active');
    const mode = activeMode?.dataset.mode || null;
    let conversation;
    try {
      conversation = readConversationOptions();
      showConversationError();
    } catch (error) {
      showConversationError(error.message);
      return;
    }

    // Reply chain: the reply preview set pendingReplyTo but send() never read
    // it, so the server (which accepts replyTo/replyToThreadId) never got it
    // and the preview was never cleared — Reply was a complete no-op.
    const replyRef = window.SynapseMessages?.pendingReplyTo || null;

    if (window.SynapseWebSocket) {
      window.SynapseWebSocket.wsSend({
        type: 'user_message',
        content,
        project: activeProject,
        channel: activeChannel,
        mode: mode || undefined,
        conversation,
        replyTo: replyRef?.id || undefined,
        replyToThreadId: replyRef?.threadId || undefined,
      });
    }
    if (replyRef && window.SynapseMessages?.clearReplyTo) window.SynapseMessages.clearReplyTo();
    inputEl.value = '';
    inputEl.style.height = '';
    persistComposerDraft();
  }

  const COMPOSER_HEIGHT_KEY = 'synapse:ui:composer-height';
  const COMPOSER_MIN_PX = 44;
  const COMPOSER_MAX_PX = 360;
  const COMPOSER_DEFAULT_PX = 56;

  function applyComposerHeight(px) {
    const clamped = Math.max(COMPOSER_MIN_PX, Math.min(COMPOSER_MAX_PX, px));
    document.documentElement.style.setProperty('--composer-input-height', clamped + 'px');
    if (inputEl) inputEl.style.height = '';
    return clamped;
  }

  function resetComposerHeight() {
    try { localStorage.removeItem(COMPOSER_HEIGHT_KEY); } catch {}
    document.documentElement.style.removeProperty('--composer-input-height');
    if (inputEl) inputEl.style.height = '';
  }

  function initComposerResize() {
    try {
      const saved = parseInt(localStorage.getItem(COMPOSER_HEIGHT_KEY), 10);
      if (!isNaN(saved)) applyComposerHeight(saved);
    } catch {}
    const handle = document.getElementById('composer-resize-handle');
    if (!handle) return;
    let lastTouchAt = 0;
    handle.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const now = Date.now();
      const doubleTap = e.detail >= 2 || (e.pointerType !== 'mouse' && now - lastTouchAt < 400);
      if (e.pointerType !== 'mouse') lastTouchAt = now;
      if (doubleTap) {
        e.preventDefault();
        resetComposerHeight();
        return;
      }
      e.preventDefault();
      try { handle.setPointerCapture(e.pointerId); } catch {}
      handle.classList.add('dragging');
      const startY = e.clientY;
      const startHeight = inputEl ? inputEl.offsetHeight : COMPOSER_DEFAULT_PX;
      let live = startHeight;
      const onMove = (ev) => {
        // The handle sits on the top edge, so dragging up grows the field.
        live = applyComposerHeight(startHeight + (startY - ev.clientY));
      };
      const onUp = () => {
        handle.classList.remove('dragging');
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        try { localStorage.setItem(COMPOSER_HEIGHT_KEY, String(live)); } catch {}
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      resetComposerHeight();
    });
  }

  function init() {
    window.addEventListener('synapse:work-scope-changed', queueRender);
    window.addEventListener('synapse:view-changed', queueRender);
    inputEl = document.getElementById('input');
    bindPopover('btn-project-menu', 'project-menu');
    bindPopover('btn-tree-add', 'tree-add-menu');
    initConversationControls();
    initComposerResize();

    // Send button
    const sendBtn = document.getElementById('send');
    if (sendBtn) sendBtn.addEventListener('click', send);

    // Enter to send (Shift+Enter for newline)
    if (inputEl) {
      // U2: slash-command autocomplete. The placeholder advertised commands
      // but typing "/" showed nothing. This is a lightweight menu — filters
      // as you type "/", arrow/Tab/Enter to complete, Esc to dismiss.
      const SLASH_COMMANDS = [
        { cmd: '/task', desc: 'Create or manage a task' },
        { cmd: '/campaign', desc: 'Create or manage a campaign' },
        { cmd: '/project', desc: 'Project settings' },
        { cmd: '/agenda', desc: 'Manage the agenda' },
        { cmd: '/prefs', desc: 'Preferences' },
        { cmd: '/schedule', desc: 'Schedule a recurring action' },
        { cmd: '/trigger', desc: 'Event triggers' },
        { cmd: '/workflow', desc: 'Multi-step workflow' },
        { cmd: '/thread', desc: 'Start or switch a thread' },
        { cmd: '/session', desc: 'Session controls' },
        { cmd: '/steer-stream', desc: 'Steer a running stream' },
      ];
      let slashItems = [];
      let slashSel = 0;
      const slashMenu = document.createElement('div');
      slashMenu.id = 'slash-menu';
      slashMenu.hidden = true;
      (inputEl.parentElement || document.body).appendChild(slashMenu);
      const slashOpen = () => !slashMenu.hidden;

      function renderSlashMenu() {
        slashMenu.innerHTML = slashItems.map((it, i) =>
          `<div class="slash-item${i === slashSel ? ' sel' : ''}" data-cmd="${it.cmd}">`
          + `<span class="slash-cmd">${it.cmd}</span><span class="slash-desc">${it.desc}</span></div>`
        ).join('');
        Array.from(slashMenu.children).forEach(el => {
          el.addEventListener('mousedown', ev => { ev.preventDefault(); completeSlash(el.dataset.cmd); });
        });
      }
      function updateSlashMenu() {
        const v = inputEl.value;
        const m = /^\/(\S*)$/.exec(v);
        if (!m) { slashMenu.hidden = true; return; }
        const q = m[1].toLowerCase();
        slashItems = SLASH_COMMANDS.filter(c => c.cmd.slice(1).startsWith(q));
        if (slashItems.length === 0) { slashMenu.hidden = true; return; }
        slashSel = 0;
        renderSlashMenu();
        const r = inputEl.getBoundingClientRect();
        slashMenu.style.position = 'fixed';
        slashMenu.style.left = r.left + 'px';
        slashMenu.style.width = r.width + 'px';
        slashMenu.style.bottom = (window.innerHeight - r.top + 6) + 'px';
        slashMenu.hidden = false;
      }
      function completeSlash(cmd) {
        inputEl.value = cmd + ' ';
        slashMenu.hidden = true;
        inputEl.focus();
        inputEl.dispatchEvent(new Event('input'));
      }

      inputEl.addEventListener('keydown', e => {
        if (slashOpen()) {
          if (e.key === 'ArrowDown') { e.preventDefault(); slashSel = (slashSel + 1) % slashItems.length; renderSlashMenu(); return; }
          if (e.key === 'ArrowUp') { e.preventDefault(); slashSel = (slashSel - 1 + slashItems.length) % slashItems.length; renderSlashMenu(); return; }
          if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); completeSlash(slashItems[slashSel].cmd); return; }
          if (e.key === 'Escape') { e.preventDefault(); slashMenu.hidden = true; return; }
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          send();
        }
      });

      inputEl.addEventListener('input', () => {
        const floor = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--composer-input-height'), 10) || COMPOSER_DEFAULT_PX;
        inputEl.style.height = 'auto';
        const grown = Math.min(COMPOSER_MAX_PX, Math.max(inputEl.scrollHeight, floor));
        inputEl.style.height = grown + 'px';
        updateSlashMenu();
        persistComposerDraft();
      });
      inputEl.addEventListener('blur', () => { setTimeout(() => { slashMenu.hidden = true; }, 120); });
    }

    // Mode buttons — selection persists across reloads (P6: it silently
    // reset to Auto before, which surprised operators mid-session).
    const MODE_KEY = 'synapse:ui:message-mode';
    const savedMode = localStorage.getItem(MODE_KEY);
    if (savedMode) {
      // Auto's button carries data-mode="" — 'auto' is our storage alias.
      const savedBtn = savedMode === 'auto'
        ? document.querySelector('#mode-selector .mode-btn[data-mode=""]')
        : document.querySelector(`#mode-selector .mode-btn[data-mode="${CSS.escape(savedMode)}"]`);
      if (savedBtn) {
        document.querySelectorAll('#mode-selector .mode-btn').forEach(b => b.classList.remove('active'));
        savedBtn.classList.add('active');
      }
    }
    document.querySelectorAll('#mode-selector .mode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#mode-selector .mode-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        try { localStorage.setItem(MODE_KEY, btn.dataset.mode || 'auto'); } catch {}
      });
    });
  }

  // --- Public API ---
  window.SynapseInput = {
    send,
    setConversationProtocols,
    renderSidebar,
    refreshProjectTree,
    setProjectTreePrincipal(id) {
      // Another account: nothing loaded for the last one may stay on screen.
      if (principal !== null && principal !== id) { workspace()?.revokeScope(null); openedCampaign.clear(); }
      principal = id;
      setProjectTreePrincipal(id);
    },
    switchChannel,
    updateContextLabel,
    updateUnreadBadge,
    get activeProject() { return activeProject; },
    set activeProject(v) { activeProject = v; },
    get activeChannel() { return activeChannel; },
    set activeChannel(v) { activeChannel = v; },
    get projects() { return projects; },
    set projects(v) { projects = v; syncScope(); },
    get unreadCounts() { return unreadCounts; },
    persistComposerDraft,
    restoreComposerDraft,
    init,
  };
})();
