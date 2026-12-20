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
import { button, element, getLayout, LIFECYCLE_LABELS, newActionKey, locateTreeProject, projectRuntime, projectState,
  refreshProjectTree, renderProjectTree, setProjectTreePrincipal, settingsRequest, openControlDialog } from './project-tree.js';
import { escapeHtml as fallbackEscapeHtml } from './markdown-sanitize.js';

(function () {
  'use strict';

  // --- State ---
  let inputEl = null;
  let activeProject = null;
  let activeChannel = null;
  let projects = [];
  let unreadCounts = {};
  let conversationProtocols = false;

  // --- Sidebar rendering ---
  function renderSidebar() {
    renderProjectTree({ projects, activeProject, activeChannel, renderProject: renderProjectNode, renderContext: updateContextLabel });
  }

  function renderProjectNode({ project: proj, row, body, status, runtime, expanded, level, matchedPath, canEdit }) {
    const authFetch = window.SynapseWebSocket?.authFetch;
    const isSealed = proj.sealed === true;
    const alloc = runtime?.lifecycle?.operationId ? 0 : proj.allocation ?? 100;
    const windowHeld = status === 'active' && ['outside_execution_window', 'provider_peak_window'].includes(runtime?.window?.admission?.code);
    const badge = status !== 'active' ? LIFECYCLE_LABELS[status] :
      runtime?.lifecycle?.operationId ? 'Draining' :
      windowHeld ? 'Dormant' :
      (!isSealed && alloc === 0) ? 'Off' :
      isSealed ? 'chat' : null;
    if (badge) {
      const cls = badge === 'chat' ? 'proj-chat-tag'
        : (badge === 'Off' ? 'proj-paused-badge alloc-pill is-off' : 'proj-paused-badge');
      const attrs = { class: cls, text: badge };
      if (windowHeld) attrs.title = dormantLabel(runtime.window);
      else if (badge === 'Off') attrs.title = 'Allocation off (0%)';
      row.append(element('span', attrs));
    }
    row.classList.toggle('is-selected', proj.id === activeProject);
    if (matchedPath) row.append(element('span', { class: 'project-search-path', text: matchedPath }));
    if (status === 'tabled' && canEdit) {
      row.append(button('Revive', event => { event.stopPropagation(); reviveProject(proj.id); }));
    }
    if (!expanded) return;
    const channels = body;
      // Power allocation row — never for a sealed chat-only project.
      if (authFetch && !isSealed && status === 'active' && proj.id === activeProject) {
        const powerRow = document.createElement('div');
        powerRow.className = 'sidebar-power-row';
        powerRow.innerHTML = `<span class="power-icon">&#9889;</span><span class="power-label">${alloc}%</span>`;
        for (const pct of [0, 25, 50, 75, 100]) {
          const btn = document.createElement('button');
          btn.className = 'power-btn' + (alloc === pct ? ' active' : '');
          btn.textContent = pct === 0 ? 'Off' : pct + '%';
          btn.title = pct === 0 ? 'Turn allocation off' : `Set allocation to ${pct}%`;
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            // Optimistic UI: flip active class immediately so the user
            // sees their click landed; revert if the API rejects. Without
            // this, slow networks gave no feedback for the round-trip
            // duration and silent failures left the UI completely stale.
            const prevAlloc = proj.allocation;
            powerRow.querySelectorAll('.power-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            const labelEl = powerRow.querySelector('.power-label');
            if (labelEl) labelEl.textContent = `${pct}%`;
            authFetch(`/api/projects/${proj.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ allocation: pct }),
            }).then(res => {
              if (!res || !res.ok) throw new Error('PATCH failed');
              const idx = projects.findIndex(p => p.id === proj.id);
              if (idx !== -1) projects[idx].allocation = pct;
              renderSidebar();
            }).catch(() => {
              // Revert: restore previous active button + label
              proj.allocation = prevAlloc;
              renderSidebar();
            });
          });
          powerRow.appendChild(btn);
        }
        // Per-project agent roster — RosterSpec: explicit agents AND/OR
        // model-tier classes ("all opus-5 + all gpt-5.6-sol"), union
        // semantics. null = all agents (default). A roles matrix set via
        // the API is preserved untouched by this control.
        const rosterBtn = document.createElement('button');
        const spec = (proj.agents && typeof proj.agents === 'object' && !Array.isArray(proj.agents))
          ? proj.agents
          : (Array.isArray(proj.agents) && proj.agents.length ? { agents: proj.agents } : null);
        const pinnedBits = spec ? [...(spec.agents || []), ...(spec.classes || []).map(c => `class:${c}`)] : [];
        const pinned = !!spec;
        rosterBtn.className = 'power-btn' + (pinned ? ' active' : '');
        rosterBtn.textContent = 'Agents';
        rosterBtn.title = pinned
          ? `Pinned to: ${pinnedBits.join(', ') || '(role matrix only)'} — click to edit`
          : 'All agents may work this project — click to pin agents or model classes';
        rosterBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const existing = body.querySelector('.agent-roster-pop');
          if (existing) { existing.remove(); return; }
          const [all, classes] = await Promise.all([
            authFetch('/api/agents').then(r => r.json()).catch(() => []),
            authFetch('/api/agent-classes').then(r => r.json()).catch(() => []),
          ]);
          const pop = document.createElement('div');
          pop.className = 'agent-roster-pop';
          pop.style.cssText = 'margin:4px 0 4px 18px;padding:6px;border:1px solid var(--border,#333);border-radius:6px;background:var(--bg-elevated,#151515);font-size:12px';
          const curAgents = spec?.agents || [];
          const curClasses = spec?.classes || [];
          const escA = window.SynapseHealth ? window.SynapseHealth.escapeHtml : fallbackEscapeHtml;
          const agentRows = (Array.isArray(all) ? all : []).map(a =>
            `<label style="display:block;cursor:pointer"><input type="checkbox" data-kind="agent" value="${escA(a.id)}" ${curAgents.includes(a.id) ? 'checked' : ''}> ${escA(a.name || a.id)} <span style="opacity:.55">${escA(a.provider || '')}</span></label>`
          ).join('');
          const classRows = (Array.isArray(classes) ? classes : []).map(c =>
            `<label style="display:block;cursor:pointer"><input type="checkbox" data-kind="class" value="${escA(c.class)}" ${curClasses.includes(c.class) ? 'checked' : ''}> All ${escA(c.class)} <span style="opacity:.55">(${c.agentIds.length} agent${c.agentIds.length === 1 ? '' : 's'})</span></label>`
          ).join('');
          pop.innerHTML = `<div style="opacity:.65;margin-bottom:2px">Agents</div>` + agentRows
            + (classRows ? `<div style="opacity:.65;margin:6px 0 2px">Model classes</div>` + classRows : '')
            + `<div style="margin-top:6px;display:flex;gap:6px">
              <button class="power-btn roster-apply">Apply</button>
              <button class="power-btn roster-all">All agents</button>
            </div>`;
          pop.addEventListener('click', ev => ev.stopPropagation());
          const applyRoster = (newSpec) => authFetch(`/api/projects/${proj.id}`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ agents: newSpec }),
          }).then(res => {
            if (!res || !res.ok) throw new Error('PATCH failed');
            return res.json();
          }).then(body => {
            const idx = projects.findIndex(p => p.id === proj.id);
            if (idx !== -1) projects[idx].agents = body.agents ?? null;
            renderSidebar();
          }).catch(() => pop.remove());
          pop.querySelector('.roster-apply').addEventListener('click', () => {
            const agentsSel = [...pop.querySelectorAll('input[data-kind="agent"]:checked')].map(i => i.value);
            const classesSel = [...pop.querySelectorAll('input[data-kind="class"]:checked')].map(i => i.value);
            const roles = spec?.roles || undefined; // preserve API-set role matrix
            const next = (agentsSel.length || classesSel.length || roles)
              ? { agents: agentsSel.length ? agentsSel : undefined,
                  classes: classesSel.length ? classesSel : undefined,
                  roles }
              : null;
            applyRoster(next);
          });
          pop.querySelector('.roster-all').addEventListener('click', () => applyRoster(null));
          powerRow.after(pop);
        });
        powerRow.appendChild(rosterBtn);
        body.appendChild(powerRow);
      }

      const chList = Array.isArray(proj.channels) ? proj.channels : [];
      for (const ch of chList) {
        const chId = typeof ch === 'string' ? ch : ch.id;
        const isActiveCh = proj.id === activeProject && chId === activeChannel;
        const key = `${proj.id}/${chId}`;
        const count = unreadCounts[key] || 0;
        const chEl = document.createElement('div');
        chEl.className = 'sidebar-channel' + (isActiveCh ? ' active' : '');
        chEl.dataset.project = proj.id;
        chEl.dataset.channel = chId;
        chEl.setAttribute('role', 'treeitem');
        chEl.setAttribute('aria-level', String(level + 1));
        chEl.dataset.treeKey = 'channel:' + proj.id + ':' + chId;
        chEl.tabIndex = -1;
        if (isActiveCh) {
          chEl.setAttribute('aria-current', 'page');
        }
        const esc = window.SynapseHealth ? window.SynapseHealth.escapeHtml : fallbackEscapeHtml;
        chEl.innerHTML = `<span class="hash">#</span> ${esc(chId)}<span class="unread-badge ${count > 0 ? 'visible' : ''}" data-key="${key}">${count > 0 ? count : ''}</span>`;
        if (chId !== 'general' && status === 'active') {
          const delBtn = document.createElement('span');
          delBtn.className = 'chan-delete';
          delBtn.textContent = '\u00d7';
          delBtn.title = 'Delete channel';
          delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!confirm(`Delete #${chId}? This removes all messages.`)) return;
            if (authFetch) authFetch(`/api/projects/${proj.id}/channels/${chId}`, { method: 'DELETE' })
              .then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); })
              .catch(err => window.SynapseMessages?.showToast?.(`Failed to delete #${chId}: ${err.message}`, 'error'));
          });
          chEl.appendChild(delBtn);
        }
        chEl.addEventListener('click', () => switchChannel(proj.id, chId));
        channels.appendChild(chEl);
      }
      // "+ channel" opener — the New Channel modal lost its only opener when
      // the header buttons were deduplicated (Block #21), leaving channel
      // creation unreachable in the UI.
      if (!isSealed && status === 'active') {
        const addCh = document.createElement('div');
        addCh.className = 'sidebar-channel sidebar-add-channel';
        addCh.setAttribute('role', 'treeitem');
        addCh.setAttribute('aria-level', String(level + 1));
        addCh.setAttribute('tabindex', '-1');
        addCh.dataset.treeKey = 'add-channel:' + proj.id;
        addCh.innerHTML = '<span class="hash">+</span> channel';
        const openChannelModal = () => {
          // Anchor the modal to this project: chan-create-btn reads
          // activeProject, so switch context first.
          if (proj.id !== activeProject) switchChannel(proj.id, 'general');
          if (window.openModal) window.openModal('modal-channel');
        };
        addCh.addEventListener('click', (e) => { e.stopPropagation(); openChannelModal(); });
        addCh.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openChannelModal(); }
        });
        channels.appendChild(addCh);
      }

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

  function updateUnreadBadge(projectId, channelId) {
    const key = `${projectId}/${channelId}`;
    const badge = document.querySelector(`.unread-badge[data-key="${CSS.escape(key)}"]`);
    if (!badge) return;
    const count = unreadCounts[key] || 0;
    badge.textContent = count || '';
    badge.classList.toggle('visible', count > 0);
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

  function switchChannel(projectId, channelId) {
    persistComposerDraft();
    activeProject = projectId;
    activeChannel = channelId;
    locateTreeProject(projectId);
    // Persist for next page load — restored from websocket.js init handler.
    try {
      localStorage.setItem('synapse_last_channel', JSON.stringify({ project: projectId, channel: channelId }));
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
    life.hidden = false;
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
    actions.replaceChildren();
    if (project.sealed) return;
    if (status === 'tabled' && getLayout().capabilities.canEdit) {
      actions.append(button('Revive', () => reviveProject(project.id), { class: 'primary-action' }));
    } else {
      actions.append(button('Loops', () => window.dispatchEvent(new CustomEvent('synapse:open-loops',
        { detail: { projectId: project.id } })), { class: 'primary-action proj-loops-link' }));
      if (getLayout().capabilities.canEdit) actions.append(button('Subprojects', () => showSubprojects(project), { class: 'proj-loops-link' }));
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
    locateTreeProject(projectId);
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
    inputEl = document.getElementById('input');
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
    setProjectTreePrincipal,
    switchChannel,
    updateContextLabel,
    updateUnreadBadge,
    get activeProject() { return activeProject; },
    set activeProject(v) { activeProject = v; },
    get activeChannel() { return activeChannel; },
    set activeChannel(v) { activeChannel = v; },
    get projects() { return projects; },
    set projects(v) { projects = v; },
    get unreadCounts() { return unreadCounts; },
    persistComposerDraft,
    restoreComposerDraft,
    init,
  };
})();
