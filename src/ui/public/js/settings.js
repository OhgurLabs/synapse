import { projectState, refreshProjectTree, LIFECYCLE_LABELS, projectRuntime, openControlDialog, element } from './project-tree.js';
import { renderChatSettings, renderLayoutManagement, renderProjectManagement, renderProviders } from './sprint-b-settings.js';
import { renderAccessControl } from './access-control.js';
import { escapeHtml as esc } from './markdown-sanitize.js';
import { bindProjectEscalation, projectEscalationMarkup } from './projects.js';

export function initSettings() {
  const authFetch = () => window.SynapseWebSocket?.authFetch;

  // One description line per tab; label and order live on the nav buttons in
  // index.html so the markup stays the single source for both.
  const TAB_DESC = {
    projects: 'Project mode, allocation, vision, review policy and per-project Git settings.',
    tasks: 'How tasks are queued and limited across projects.',
    routing: 'Which model or agent handles a request, in priority order.',
    pacing: 'Spend and rate ceilings per provider bucket.',
    circuitbreaker: 'When a failing provider is paused and for how long.',
    escalation: 'Who is consulted and when work escalates.',
    selfheal: 'Bounded remediation, daily heal budget, cooldowns, and Tier-1/Tier-2 merge policy.',
    providers: 'Provider health and remaining quota.',
    apikeys: 'Scoped keys for automation.',
    access: 'Users, roles and permissions. Admins only.',
    chat: 'Composer and conversation behaviour.',
    timezone: 'Time zone used in schedules and timestamps.',
  };
  // Read-only roles that cannot hold keys (API Keys). Access Control is for
  // administrators only (see sessionIsNonAdmin).
  const NO_KEY_ROLES = ['viewer', 'support'];
  const LAST_TAB_KEY = 'synapse:settings-last-tab';

  const isPhone = () => window.matchMedia('(max-width: 768px)').matches;
  // Same admin test the server applies: the master credential is user
  // 'default'; everyone else needs the admin role. A missing identity is
  // left to the server to decide (nothing is disabled).
  const sessionIsNonAdmin = () => {
    const auth = window.SynapseAuth;
    return !!auth?.userId && auth.userId !== 'default' && auth.userRole !== 'admin';
  };
  // Self-heal mutation controls stay disabled for read-only/non-operator roles
  // (viewer, support, or authenticated non-admin/non-operator userId !== 'default').
  // Missing identity is left for the authoritative server RBAC check (A07).
  const sessionIsNonOperatorForSelfHeal = () => {
    const auth = window.SynapseAuth;
    if (!auth) return false;
    const role = typeof auth.userRole === 'string' ? auth.userRole.toLowerCase() : '';
    if (NO_KEY_ROLES.includes(role)) return true;
    return !!auth.userId && auth.userId !== 'default' && role !== 'admin' && role !== 'operator';
  };
  const tabLabel = (tab) => document.querySelector(`.settings-tab[data-tab="${tab}"]`)?.textContent?.trim() || '';

  // The toast names the section it came from ("Time Zone: saved UTC") unless
  // the message already starts with it.
  function sectioned(msg) {
    const label = tabLabel(document.querySelector('.settings-tab.active')?.dataset.tab);
    const head = (label.split(/\s+/)[0] || '').toLowerCase();
    return head && !msg.toLowerCase().includes(head) ? `${label}: ${msg}` : msg;
  }

  function toast(msg, type = 'info') {
    const tc = document.getElementById('toast-container');
    if (!tc) return;
    const t = document.createElement('div');
    // `toast ${type}` — the loaded stylesheet keys severity off `.toast.error`
    // etc.; the old `toast-${type}` form matched nothing and every settings
    // toast rendered uncoloured.
    t.className = `toast ${type}`;
    const text = document.createElement('span');
    text.className = 'toast-text';
    text.textContent = sectioned(String(msg));
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'toast-dismiss';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => t.remove());
    t.append(text, dismiss);
    tc.appendChild(t);
    setTimeout(() => t.remove(), 3500);
  }

  function applyAdminGating() {
    const nonAdmin = sessionIsNonAdmin();
    const disabled = { access: nonAdmin, apikeys: nonAdmin && NO_KEY_ROLES.includes(window.SynapseAuth?.userRole || '') };
    for (const [tab, off] of Object.entries(disabled)) {
      document.querySelector(`.settings-tab[data-tab="${tab}"]`)?.toggleAttribute('disabled', off);
    }
    return disabled;
  }

  // Phone: Settings is two-level. The nav list is the first screen; a tab
  // opens as a subview with a Back button. Desktop shows nav + panel side by side.
  function showNavList() {
    document.body.classList.remove('settings-subview');
    const back = document.getElementById('settings-back-btn');
    if (back) back.hidden = true;
  }

  function enterSubview() {
    document.body.classList.add('settings-subview');
    const back = document.getElementById('settings-back-btn');
    if (back) back.hidden = false;
    const panel = document.getElementById('settings-panel-' + (document.querySelector('.settings-tab.active')?.dataset.tab || ''));
    if (panel) {
      // The content is still loading, so focus the panel region itself.
      panel.tabIndex = -1;
      panel.focus({ preventScroll: true });
    }
  }

  function rememberedTab(disabled) {
    let last = 'projects';
    try { last = sessionStorage.getItem(LAST_TAB_KEY) || 'projects'; } catch {}
    return document.querySelector(`.settings-tab[data-tab="${last}"]`) && !disabled[last] ? last : 'projects';
  }

  let escapeListenerAttached = false;

  function hasActiveInnerOverlayOrMenu(e) {
    if (document.querySelector('dialog[open]')) return true;
    if (document.querySelector('.modal-base-overlay.visible')) return true;
    if (document.querySelector('.ac-overlay')) return true;
    if (document.querySelector('[role="menu"]:not([hidden]), [role="listbox"]:not([hidden])')) return true;
    if (typeof e.target?.closest === 'function' && e.target.closest('[aria-expanded="true"]')) return true;
    const overlay = document.getElementById('modal-settings');
    const visibleLegacyModals = Array.from(document.querySelectorAll('.modal-overlay.visible'));
    if (visibleLegacyModals.length > 0 && visibleLegacyModals[visibleLegacyModals.length - 1] !== overlay) {
      return true;
    }
    return false;
  }

  function onSettingsEscapeKeyDown(e) {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const overlay = document.getElementById('modal-settings');
    if (!overlay || !overlay.classList.contains('visible')) {
      detachEscapeListener();
      return;
    }
    if (hasActiveInnerOverlayOrMenu(e)) return;
    const search = document.getElementById('settings-search');
    if (search && e.target === search && search.value) return;
    e.preventDefault();
    e.stopImmediatePropagation?.();
    closeSettingsModal();
  }

  function attachEscapeListener() {
    if (escapeListenerAttached) return;
    document.addEventListener('keydown', onSettingsEscapeKeyDown);
    escapeListenerAttached = true;
  }

  function detachEscapeListener() {
    if (!escapeListenerAttached) return;
    document.removeEventListener('keydown', onSettingsEscapeKeyDown);
    escapeListenerAttached = false;
  }

  // Opens on `initialTab` when given, else the last-used tab on desktop or the
  // nav list on phone.
  function openSettingsModal(initialTab) {
    const overlay = document.getElementById('modal-settings');
    if (!overlay) return;
    // Delegate to the shared modal machinery so scroll-lock, initial focus,
    // and focus-restore all apply (direct classList toggling bypassed them).
    if (window.openModal) { window.openModal('modal-settings'); }
    else { overlay.classList.add('visible'); }
    attachEscapeListener();
    const disabled = applyAdminGating();
    const wanted = initialTab && !disabled[initialTab] ? initialTab : '';
    clearSettingsSearch();
    if (isPhone()) {
      showNavList();
      // Focus the dialog container: focusing an input would pop the keyboard.
      const panel = document.getElementById('settings-panel');
      if (panel) { panel.tabIndex = -1; panel.focus({ preventScroll: true }); }
      if (wanted) switchTab(wanted);
    } else {
      switchTab(wanted || rememberedTab(disabled));
      document.getElementById('settings-search')?.focus();
    }
  }

  function closeSettingsModal() {
    detachEscapeListener();
    showNavList();
    if (window.closeModal) { window.closeModal('modal-settings'); return; }
    const overlay = document.getElementById('modal-settings');
    if (overlay) overlay.classList.remove('visible');
  }

  // Open Settings straight onto one tab (sidebar "Access control", Loops
  // schedule hint, activity Escalations).
  function openTo(tab) {
    openSettingsModal(tab);
    if (!isPhone()) document.querySelector('#modal-settings .settings-body')?.scrollTo?.({ top: 0 });
  }

  // The Routing tab and project blocks share this agent-priority editor.
  // Up/Down + Rank/Unrank buttons — no drag dependency; matches the table
  // conventions of this modal. state lives in closure; Save posts
  // { ranks, strict } (or null when nothing is ranked), Clear posts null.
  function priorityEditor(mount, { current, agentIds, title, hint, onSave, onClear }) {
    let ranks = (current?.ranks || []).filter(id => agentIds.includes(id));
    let strict = current?.strict === true;
    const render = () => {
      const unranked = agentIds.filter(id => !ranks.includes(id));
      let h = `<div class="repo-config-title" style="margin-top:8px">${esc(title)}</div>`;
      h += `<div class="settings-hint">${esc(hint)}</div>`;
      if (ranks.length === 0) h += `<div class="settings-hint" style="font-style:italic">No ranks set — legacy default ordering applies.</div>`;
      ranks.forEach((id, i) => {
        h += `<div class="prio-row">`
          + `<span style="width:28px;opacity:.7">#${i + 1}</span><span style="flex:1">${esc(id)}</span>`
          + `<button class="pace-save-btn prio-up" data-id="${esc(id)}"${i === 0 ? ' disabled' : ''}>&#8593;</button>`
          + `<button class="pace-save-btn prio-down" data-id="${esc(id)}"${i === ranks.length - 1 ? ' disabled' : ''}>&#8595;</button>`
          + `<button class="pace-save-btn prio-remove" data-id="${esc(id)}">Unrank</button></div>`;
      });
      if (unranked.length) {
        h += `<div class="settings-hint" style="margin-top:4px">Unranked (follow ranked agents in default order):</div>`;
        unranked.forEach(id => {
          h += `<div class="prio-row prio-unranked">`
            + `<span style="width:28px"></span><span style="flex:1">${esc(id)}</span>`
            + `<button class="pace-save-btn prio-add" data-id="${esc(id)}">Rank</button></div>`;
        });
      }
      h += `<div style="margin-top:6px;display:flex;gap:8px;align-items:center">`
        + `<label>Strict <select class="settings-select prio-strict">`
        + `<option value="false"${!strict ? ' selected' : ''}>Off — fall through ranks</option>`
        + `<option value="true"${strict ? ' selected' : ''}>On — queue for top-ranked</option>`
        + `</select></label>`
        + `<button class="pace-save-btn prio-save">Save Priority</button>`
        + `<button class="pace-save-btn prio-clear">Clear</button></div>`;
      mount.innerHTML = h;
      const move = (id, d) => { const i = ranks.indexOf(id); const j = i + d; if (i < 0 || j < 0 || j >= ranks.length) return; [ranks[i], ranks[j]] = [ranks[j], ranks[i]]; render(); };
      mount.querySelectorAll('.prio-up').forEach(b => b.addEventListener('click', () => move(b.dataset.id, -1)));
      mount.querySelectorAll('.prio-down').forEach(b => b.addEventListener('click', () => move(b.dataset.id, 1)));
      mount.querySelectorAll('.prio-remove').forEach(b => b.addEventListener('click', () => { ranks = ranks.filter(x => x !== b.dataset.id); render(); }));
      mount.querySelectorAll('.prio-add').forEach(b => b.addEventListener('click', () => { ranks.push(b.dataset.id); render(); }));
      mount.querySelector('.prio-strict')?.addEventListener('change', (e) => { strict = e.target.value === 'true'; });
      mount.querySelector('.prio-save')?.addEventListener('click', () => onSave(ranks.length ? { ranks: [...ranks], strict } : null));
      mount.querySelector('.prio-clear')?.addEventListener('click', () => { ranks = []; strict = false; onClear(); render(); });
    };
    render();
  }

  function revealSettingsTab(tab) {
    document.querySelector(`.settings-tab[data-tab="${tab}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // Search: every space-separated term must appear in the button's label or
  // its data-keywords. Groups with no match hide; Enter opens the first hit.
  function applySettingsSearch() {
    const search = document.getElementById('settings-search');
    if (!search) return null;
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let first = null;
    let matches = 0;
    document.querySelectorAll('.settings-tab').forEach(btn => {
      const hay = `${btn.textContent} ${btn.dataset.keywords || ''}`.toLowerCase();
      const hit = terms.every(term => hay.includes(term));
      btn.hidden = !hit;
      if (hit) { matches += 1; if (!first) first = btn; }
    });
    document.querySelectorAll('.settings-nav-group').forEach(group => {
      group.hidden = !group.querySelector('.settings-tab:not([hidden])');
    });
    const empty = document.getElementById('settings-search-empty');
    if (empty) {
      empty.hidden = matches > 0;
      if (!matches) empty.textContent = `No setting matches '${search.value.trim()}'`;
    }
    return first;
  }

  function clearSettingsSearch() {
    const search = document.getElementById('settings-search');
    if (!search) return;
    search.value = '';
    applySettingsSearch();
  }

  function initSettingsSearch() {
    const search = document.getElementById('settings-search');
    if (!search) return;
    search.addEventListener('input', applySettingsSearch);
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        applySettingsSearch()?.click();
      } else if (e.key === 'Escape' && search.value) {
        // First Esc clears the search; the next one closes Settings.
        e.stopPropagation();
        clearSettingsSearch();
      }
    });
  }

  function switchTab(tab) {
    document.querySelectorAll('.settings-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
    document.querySelectorAll('.settings-tab-panel').forEach(p => p.style.display = p.id === `settings-panel-${tab}` ? '' : 'none');
    const desc = document.getElementById('settings-panel-desc');
    if (desc) desc.textContent = TAB_DESC[tab] || '';
    try { sessionStorage.setItem(LAST_TAB_KEY, tab); } catch {}
    if (isPhone() && document.getElementById('modal-settings')?.classList.contains('visible')) enterSubview();
    revealSettingsTab(tab);
    const loaders = {
      providers: () => renderProviders(document.getElementById('settings-panel-providers')),
      chat: () => renderChatSettings(document.getElementById('settings-panel-chat')),
      projects: loadProjects, pacing: loadPacing, routing: loadRouting, circuitbreaker: loadCircuitBreaker, tasks: loadTasks, escalation: loadEscalation, selfheal: loadSelfHeal, timezone: loadTimezone, apikeys: loadApiKeys,
      access: () => renderAccessControl(document.getElementById('settings-panel-access')),
    };
    if (loaders[tab]) loaders[tab]();
  }

  async function loadProjects() {
    const af = authFetch();
    if (!af) return;
    const container = document.getElementById('settings-panel-projects');
    if (!container) return;
    container.innerHTML = '<div class="settings-loading">Loading...</div>';
    try {
      const [res] = await Promise.all([af('/api/projects'), refreshProjectTree()]);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      // Retired projects stay in the list — they still own history and can be
      // revived — but they drop below the live ones.
      const projects = (await res.json())
        .filter(p => p.sealed !== true)
        .sort((a, b) => Number(projectState(a) !== 'active') - Number(projectState(b) !== 'active'));
      let html = '<div id="project-layout-management"></div>';
      html += '<div class="settings-hint">Continuous projects auto-generate new campaigns from the vision when all milestones complete. Static projects pause when campaigns finish.</div>';
      html += '<table class="settings-pace-table settings-table"><thead><tr><th>Project</th><th>Mode</th><th>Allocation</th><th></th></tr></thead><tbody>';
      // Sealed projects (the `default` chat surface) are excluded — the
      // sidebar already hides their allocation controls; rendering mode/repo
      // editors for them here offered knobs that don't apply.
      for (const p of projects) {
        const mode = p.mode || 'static';
        const rc = p.repoConfig || { mode: 'local', branch: 'main', autoInit: true };
        const rcMode = rc.mode || 'local';
        const rcBranch = esc(rc.branch || 'main');
        const rcRemote = esc(rc.remote || '');
        const rcRemoteName = esc(rc.remoteName || 'origin');
        const rcWorkingDir = esc(rc.workingDir || '');
        const rcAutoInit = rc.autoInit !== false;
        const status = projectState(p);
        html += `<tr><td>${esc(p.displayName || p.id)} · ${LIFECYCLE_LABELS[status]}</td>`;
        if (status !== 'active' || projectRuntime(p.id)?.lifecycle?.operationId) {
          html += `<td colspan="3">Allocation off</td></tr><tr><td colspan="4"><div class="sprint-project-management" data-project="${esc(p.id)}"></div></td></tr>`;
          continue;
        }
        const knownModes = new Set(['static', 'continuous', 'oneshot']);
        const modeOption = (value, label) => `<option value="${value}"${mode === value ? ' selected' : ''}>${label}</option>`;
        const unknownMode = knownModes.has(mode) ? '' : `<option value="${esc(mode)}" selected>${esc(mode)}</option>`;
        html += `<td><select class="settings-select" data-project="${esc(p.id)}" data-field="mode">${modeOption('static', 'Static')}${modeOption('continuous', 'Continuous')}${modeOption('oneshot', 'One-shot')}${unknownMode}</select></td>`;
        html += `<td><input type="number" class="pace-input" data-project="${esc(p.id)}" data-field="allocation" value="${p.allocation ?? 0}" min="0" max="100" step="5" style="width:60px"></td>`;
        html += `<td><button class="pace-save-btn proj-save-btn" data-project="${esc(p.id)}">Save</button></td></tr>`;
        // Repository sub-row — repoConfig editor. Lives directly under each
        // project so the operator never has to hunt for the gate that
        // controls "where does this project's code land." A disclosure whose
        // summary names the current mode keeps the row to one line until used.
        const repoModeLabel = { none: 'None', local: 'Local', github: 'GitHub', git: 'Git Remote' }[rcMode] || rcMode;
        html += `<tr class="repo-config-row" data-project="${esc(p.id)}"><td colspan="4">`;
        html += `<div class="repo-config-block">`;
        html += `<details class="repo-config"><summary>Repository · <strong>${esc(repoModeLabel)}</strong></summary>`;
        html += `<div class="repo-config-row-fields">`;
        html += `<label class="repo-mode-label"><input type="radio" name="repo-mode-${esc(p.id)}" value="none"${rcMode==='none'?' checked':''}> None <span class="repo-mode-hint">— no git ops</span></label>`;
        html += `<label class="repo-mode-label"><input type="radio" name="repo-mode-${esc(p.id)}" value="local"${rcMode==='local'?' checked':''}> Local <span class="repo-mode-hint">— branch + commit, no push</span></label>`;
        html += `<label class="repo-mode-label"><input type="radio" name="repo-mode-${esc(p.id)}" value="github"${rcMode==='github'?' checked':''}> GitHub <span class="repo-mode-hint">— local + push to remote (beta: push gated)</span></label>`;
        html += `<label class="repo-mode-label"><input type="radio" name="repo-mode-${esc(p.id)}" value="git"${rcMode==='git'?' checked':''}> Git Remote <span class="repo-mode-hint">— fetch/push via git (push gated)</span></label>`;
        html += `</div>`;
        html += `<div class="repo-config-detail">`;
        html += `<label class="repo-field-label">Base branch:</label>`;
        html += `<input type="text" class="repo-input" data-project="${esc(p.id)}" data-field="branch" value="${rcBranch}" placeholder="main">`;
        html += `<label class="repo-field-label repo-remote-label">Remote URL:</label>`;
        html += `<input type="text" class="repo-input repo-remote-input" data-project="${esc(p.id)}" data-field="remote" value="${rcRemote}" placeholder="owner/repo, git@host:org/repo.git, or https://..." autocomplete="off" spellcheck="false">`;
        html += `<label class="repo-field-label repo-remote-name-label">Remote name:</label>`;
        html += `<input type="text" class="repo-input repo-remote-name-input" data-project="${esc(p.id)}" data-field="remoteName" value="${rcRemoteName}" placeholder="origin" autocomplete="off" spellcheck="false">`;
        html += `<label class="repo-field-label repo-working-dir-label">Local repo path (allowlisted):</label>`;
        html += `<input type="text" class="repo-input repo-working-dir-input" data-project="${esc(p.id)}" data-field="workingDir" value="${rcWorkingDir}" placeholder="empty = project workspace" autocomplete="off" spellcheck="false">`;
        html += `<label class="repo-field-label"><input type="checkbox" class="repo-autoinit" data-project="${esc(p.id)}"${rcAutoInit?' checked':''}> Auto-init repo if missing</label>`;
        html += `<button class="repo-save-btn" data-project="${esc(p.id)}">Save Repository</button>`;
        html += `<div class="settings-hint repo-working-dir-hint">Must be inside SYNAPSE_ALLOWED_WORKSPACE_ROOTS. Empty uses the project workspace.</div>`;
        html += `</div>`;
        html += `</details>`;
        // Vision editor — continuous mode generates campaigns FROM this text;
        // the hint above referenced it but no UI could set it (P1).
        html += `<div class="repo-config-title" style="margin-top:8px">Vision</div>`;
        html += `<div class="settings-hint">Continuous projects generate new campaigns from this vision when milestones complete.</div>`;
        html += `<textarea class="vision-input" data-project="${esc(p.id)}" rows="3" placeholder="What should this project become? Continuous mode plans campaigns toward this.">${esc(p.vision || '')}</textarea>`;
        html += `<button class="pace-save-btn vision-save-btn" data-project="${esc(p.id)}">Save Vision</button>`;
        // #105 per-project agent priority override (falls back to the global
        // default from the Routing tab when cleared).
        html += `<div class="prio-project-mount" data-project="${esc(p.id)}"></div>`;
        // Review policy (operator ruling 2026-08-15): architects and reviewers
        // review; developers are workers. This opt-in lets a developer take a
        // review ONLY when no reviewer/architect is available on this project.
        html += `<div class="repo-config-title" style="margin-top:8px">Review Policy</div>`;
        html += `<label class="repo-field-label"><input type="checkbox" class="review-dev-fallback" data-project="${esc(p.id)}"${p.reviewDeveloperFallback?' checked':''}> Allow developers to review when no reviewer/architect is available</label>`;
        html += `<div class="settings-hint">Off (default): reviews go to reviewers, then architects; if none is free the audit is skipped rather than handed to a worker.</div>`;
        html += projectEscalationMarkup(p);
        html += `</div><div class="sprint-project-management" data-project="${esc(p.id)}"></div>`;
        html += `</td></tr>`;
      }
      html += '</tbody></table>';
      container.innerHTML = html;
      bindProjectEscalation(container, af, toast);
      renderLayoutManagement(container.querySelector('#project-layout-management'), projects, loadProjects);
      for (const project of projects) {
        const mount = container.querySelector(`.sprint-project-management[data-project="${CSS.escape(project.id)}"]`);
        if (mount) renderProjectManagement(mount, project, loadProjects);
      }

      // #105 per-project priority editors. Offer all agents; the API enforces
      // roster membership (400 with the offending ids) — server-side
      // validation stays authoritative.
      try {
        const agentsRes = await af('/api/agents');
        const agentIds = agentsRes.ok ? (await agentsRes.json()).map(a => a.id) : [];
        if (agentIds.length) {
          for (const p of projects) {
            const mount = container.querySelector(`.prio-project-mount[data-project="${CSS.escape(p.id)}"]`);
            if (!mount) continue;
            const patchProject = async (agentPriority) => {
              try {
                const res = await af(`/api/projects/${encodeURIComponent(p.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentPriority }) });
                if (!res.ok) throw new Error((await res.json()).error || 'HTTP ' + res.status);
                toast(agentPriority ? `Priority override saved for ${p.id}` : `Priority override cleared for ${p.id} (inherits global)`, 'success');
              } catch (e) { toast('Priority save failed: ' + e.message, 'error'); }
            };
            priorityEditor(mount, {
              current: p.agentPriority || null,
              agentIds,
              title: 'Agent Priority (override)',
              hint: p.agentPriority ? 'Overriding the global default from the Routing tab.' : 'Inheriting the global default (Routing tab). Rank agents here to override for this project only.',
              onSave: patchProject,
              onClear: () => patchProject(null),
            });
          }
        }
      } catch { /* additive — project controls still work */ }

      // Review policy toggle — saves immediately (single boolean, no form).
      container.querySelectorAll('.review-dev-fallback').forEach(cb => {
        cb.addEventListener('change', async () => {
          const proj = cb.dataset.project;
          const value = cb.checked;
          cb.disabled = true;
          try {
            const res = await af(`/api/projects/${encodeURIComponent(proj)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reviewDeveloperFallback: value }) });
            if (!res.ok) throw new Error((await res.json()).error || 'HTTP ' + res.status);
            toast(value ? `Developer review fallback enabled for ${proj}` : `Developer review fallback disabled for ${proj}`, 'success');
          } catch (e) {
            cb.checked = !value;
            toast('Review policy save failed: ' + e.message, 'error');
          } finally { cb.disabled = false; }
        });
      });

      // .proj-save-btn, not .pace-save-btn: that class is shared for styling
      // by the vision, priority and retirement buttons in this panel, and a
      // click on any of them used to ALSO re-PATCH mode + allocation.
      container.querySelectorAll('.proj-save-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const proj = btn.dataset.project;
          const modeSelect = container.querySelector(`select[data-project="${CSS.escape(proj)}"][data-field="mode"]`);
          const allocInput = container.querySelector(`input[data-project="${CSS.escape(proj)}"][data-field="allocation"]`);
          const mode = modeSelect ? modeSelect.value : '';
          const allocation = parseInt(allocInput?.value || '0', 10);
          if (!Number.isFinite(allocation) || allocation < 0 || allocation > 100) {
            toast('Allocation must be a number 0–100', 'error');
            return;
          }
          if (modeSelect && !mode) {
            toast('Project mode is missing', 'error');
            return;
          }
          btn.disabled = true;
          btn.textContent = '...';
          try {
            if (modeSelect) {
              const modeRes = await af(`/api/projects/${encodeURIComponent(proj)}/mode`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) });
              if (!modeRes.ok) throw new Error('mode: ' + modeRes.status);
            }
            const allocRes = await af(`/api/projects/${encodeURIComponent(proj)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allocation }) });
            if (!allocRes.ok) throw new Error('alloc: ' + allocRes.status);
            toast(`${proj} updated`, 'success');
            btn.disabled = false;
            btn.textContent = 'Save';
          } catch (e) { toast('Failed: ' + e.message, 'error'); btn.disabled = false; btn.textContent = 'Save'; }
        });
      });

      // Repository config save — PATCH /api/projects/:id with { repoConfig }.
      // Branch and remote fields are always sent; the backend's normalizer
      // discards `remote` when mode is neither github nor git.
      container.querySelectorAll('.repo-save-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const proj = btn.dataset.project;
          const modeRadio = container.querySelector(`input[name="repo-mode-${CSS.escape(proj)}"]:checked`);
          const branchIn = container.querySelector(`.repo-input[data-project="${CSS.escape(proj)}"][data-field="branch"]`);
          const remoteIn = container.querySelector(`.repo-input[data-project="${CSS.escape(proj)}"][data-field="remote"]`);
          const remoteNameIn = container.querySelector(`.repo-input[data-project="${CSS.escape(proj)}"][data-field="remoteName"]`);
          const workingDirIn = container.querySelector(`.repo-input[data-project="${CSS.escape(proj)}"][data-field="workingDir"]`);
          const autoInit = container.querySelector(`.repo-autoinit[data-project="${CSS.escape(proj)}"]`);
          const repoConfig = {
            mode: modeRadio?.value || 'local',
            branch: (branchIn?.value || '').trim() || 'main',
            remote: (remoteIn?.value || '').trim(),
            remoteName: (remoteNameIn?.value || '').trim() || 'origin',
            workingDir: (workingDirIn?.value || '').trim() || null,
            autoInit: autoInit?.checked === true,
          };
          btn.disabled = true;
          btn.textContent = '...';
          try {
            const res = await af(`/api/projects/${encodeURIComponent(proj)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ repoConfig }),
            });
            if (!res.ok) {
              const errBody = await res.text().catch(() => '');
              throw new Error(errBody || ('HTTP ' + res.status));
            }
            toast(`${proj} repo: ${repoConfig.mode}`, 'success');
            btn.disabled = false;
            btn.textContent = 'Save Repository';
          } catch (e) {
            toast('Repo save failed: ' + e.message, 'error');
            btn.disabled = false;
            btn.textContent = 'Save Repository';
          }
        });
      });

      container.querySelectorAll('.vision-save-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const proj = btn.dataset.project;
          const ta = container.querySelector(`.vision-input[data-project="${CSS.escape(proj)}"]`);
          const vision = (ta?.value || '').trim();
          btn.disabled = true;
          btn.textContent = '...';
          try {
            const res = await af(`/api/projects/${encodeURIComponent(proj)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ vision }),
            });
            if (!res.ok) {
              const err = await res.json().catch(() => ({}));
              throw new Error(err.error || 'HTTP ' + res.status);
            }
            toast(`${proj} vision saved`, 'success');
          } catch (e) { toast('Vision save failed: ' + e.message, 'error'); }
          btn.disabled = false;
          btn.textContent = 'Save Vision';
        });
      });

      // Show/enable the remote URL and remote name for github and git.
      const refreshRemoteVisibility = (proj) => {
        const checked = container.querySelector(`input[name="repo-mode-${CSS.escape(proj)}"]:checked`);
        const row = container.querySelector(`.repo-config-row[data-project="${CSS.escape(proj)}"]`);
        if (!row) return;
        const mode = checked?.value || 'local';
        const showRemote = mode === 'github' || mode === 'git';
        const showWorkingDir = mode === 'local' || mode === 'github' || mode === 'git';
        for (const sel of ['.repo-remote-label', '.repo-remote-input', '.repo-remote-name-label', '.repo-remote-name-input']) {
          const el = row.querySelector(sel);
          if (el) el.style.display = showRemote ? '' : 'none';
        }
        for (const sel of ['.repo-working-dir-label', '.repo-working-dir-input', '.repo-working-dir-hint']) {
          const el = row.querySelector(sel);
          if (el) el.style.display = showWorkingDir ? '' : 'none';
        }
      };
      container.querySelectorAll('.repo-config-row').forEach(row => {
        const proj = row.dataset.project;
        refreshRemoteVisibility(proj);
        row.querySelectorAll(`input[name="repo-mode-${CSS.escape(proj)}"]`).forEach(r => {
          r.addEventListener('change', () => refreshRemoteVisibility(proj));
        });
      });
    } catch (e) { container.innerHTML = `<div class="settings-error">Failed: ${esc(e.message)}</div>`; }
  }

  async function loadPacing() {
    const af = authFetch();
    if (!af) return;
    const container = document.getElementById('settings-panel-pacing');
    if (!container) return;
    container.innerHTML = '<div class="settings-loading">Loading...</div>';
    try {
      const res = await af('/api/settings/pace');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      renderPacing(data, container);
    } catch (e) { container.innerHTML = `<div class="settings-error">Failed: ${esc(e.message)}</div>`; }
  }

  function renderPacing(data, container) {
    const defaults = data.defaults || {};
    const dailyDefaults = data.dailyDefaults || {};
    const pace = data.pace || {};
    const localProviders = data.localProviders || [];
    const windowMs = data.windowMs || 3600000;
    const windowLabel = windowMs >= 3600000 ? `${windowMs / 3600000}h` : `${Math.round(windowMs / 60000)}m`;

    let html = `<div class="settings-section-title">Per-Bucket Dispatch Caps (rolling ${windowLabel} &amp; 24h windows)</div>`;
    html += '<div class="settings-hint">Caps spread weekly quotas across 7 days so buckets cannot burn out in 2 days. Local providers are unlimited.</div>';
    html += `<table class="settings-pace-table settings-table"><thead><tr><th>Bucket</th><th>${windowLabel} Usage</th><th>Max / ${windowLabel}</th><th>24h Usage</th><th>Max / 24h</th><th>Status</th><th></th></tr></thead><tbody>`;
    const provSet = new Set(['claude', 'codex', 'gemini', 'glm', 'grok', 'antigravity:gemini', 'antigravity:claude-gpt', 'antigravity:argon', 'ollama', 'llama']);
    Object.keys(defaults).forEach(p => provSet.add(p));
    Object.keys(dailyDefaults).forEach(p => provSet.add(p));
    Object.keys(pace).forEach(p => provSet.add(p));
    localProviders.forEach(p => provSet.add(p));
    for (const prov of [...provSet].sort()) {
      const isLocal = localProviders.includes(prov);
      const paceInfo = pace[prov];
      const used = paceInfo?.used ?? 0;
      const max = paceInfo?.max ?? (isLocal ? Infinity : (defaults[prov] ?? 0));
      const dailyUsed = paceInfo?.dailyUsed ?? 0;
      const dailyMax = paceInfo?.dailyMax ?? (isLocal ? Infinity : (dailyDefaults[prov] ?? ''));
      const blocked = paceInfo?.blocked ?? false;
      const statusText = blocked ? `blocked (${paceInfo?.blockedWindow || windowLabel})` : 'ok';
      if (isLocal) {
        html += `<tr class="pace-local"><td>${esc(prov)}</td><td>${used}</td><td>Unlimited</td><td>${dailyUsed}</td><td>Unlimited</td><td><span class="pace-badge pace-unlimited">local</span></td><td></td></tr>`;
      } else {
        // data-label names each cell when the phone card layout stacks the row.
        html += `<tr><td>${esc(prov)}</td><td data-label="Used (${windowLabel})">${used} / ${max}</td>`;
        html += `<td data-label="${windowLabel} cap"><input type="number" class="pace-input" data-provider="${esc(prov)}" value="${max}" min="0" max="1000" step="1" style="width:64px"></td>`;
        html += `<td data-label="Used (24h)">${dailyUsed}${dailyMax !== '' && dailyMax !== null ? ' / ' + dailyMax : ''}</td>`;
        html += `<td data-label="24h cap"><input type="number" class="pace-daily-input" data-provider="${esc(prov)}" value="${dailyMax ?? ''}" min="0" max="5000" step="1" placeholder="-" style="width:68px"></td>`;
        html += `<td data-label="Status"><span class="pace-badge ${blocked ? 'pace-blocked' : 'pace-ok'}">${esc(statusText)}</span></td>`;
        html += `<td><button class="pace-save-btn" data-provider="${esc(prov)}">Save</button></td></tr>`;
      }
    }
    html += '</tbody></table>';
    container.innerHTML = html;

    container.querySelectorAll('.pace-save-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const prov = btn.dataset.provider;
        const input = container.querySelector(`.pace-input[data-provider="${prov}"]`);
        const dailyInput = container.querySelector(`.pace-daily-input[data-provider="${prov}"]`);
        const val = parseInt(input?.value, 10);
        if (isNaN(val) || val < 0) { toast('Invalid hourly value', 'error'); return; }
        const payload = { provider: prov, maxPerWindow: val };
        if (dailyInput && dailyInput.value !== '') {
          const dVal = parseInt(dailyInput.value, 10);
          if (isNaN(dVal) || dVal < 0) { toast('Invalid daily value', 'error'); return; }
          payload.maxPerDay = dVal;
        }
        btn.disabled = true; btn.textContent = '...';
        try {
          const af = authFetch();
          const res = await af('/api/settings/pace', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          toast(`${prov}: ${val}/${windowLabel}${payload.maxPerDay !== undefined ? `, ${payload.maxPerDay}/24h` : ''}`, 'success');
          loadPacing();
        } catch (e) { toast('Failed: ' + e.message, 'error'); btn.disabled = false; btn.textContent = 'Save'; }
      });
    });
  }

  async function loadRouting() {
    const af = authFetch();
    if (!af) return;
    const container = document.getElementById('settings-panel-routing');
    if (!container) return;
    container.innerHTML = '<div class="settings-loading">Loading...</div>';
    try {
      const res = await af('/api/settings/routing');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const enabled = data.enabled !== false;
      const localFirst = data.localFirst !== false;
      const floorWeight = data.floorWeight ?? 0.05;
      const costWeight = data.costWeight ?? 0;
      container.innerHTML = `
        <div class="settings-section-title">Routing</div>
        <div class="settings-hint">Controls how Synapse selects agents for dispatch.</div>
        <table class="settings-pace-table settings-table"><thead><tr><th>Setting</th><th>Value</th><th></th></tr></thead><tbody>
        <tr><td>Directed Routing</td><td><select class="settings-select" id="routing-enabled"><option value="true"${enabled?' selected':''}>Enabled</option><option value="false"${!enabled?' selected':''}>Disabled</option></select></td><td></td></tr>
        <tr><td>Local-First Preference</td><td><select class="settings-select" id="routing-localfirst"><option value="true"${localFirst?' selected':''}>Enabled</option><option value="false"${!localFirst?' selected':''}>Disabled</option></select></td><td></td></tr>
        <tr><td>Floor Weight (min %)</td><td><input type="number" class="pace-input" id="routing-floor" value="${floorWeight}" min="0.01" max="0.5" step="0.01" style="width:70px"></td><td rowspan="2"><button class="pace-save-btn" id="routing-save">Save</button></td></tr>
        <tr><td>Cost Weight<div class="settings-hint" style="margin:2px 0 0">0 = performance only, 1 = cost only</div></td><td><input type="number" class="pace-input" id="routing-costweight" value="${costWeight}" min="0" max="1" step="0.05" style="width:70px"></td></tr>
        </tbody></table>
        <div id="routing-priority-mount"></div>`;
      document.getElementById('routing-save')?.addEventListener('click', async () => {
        const btn = document.getElementById('routing-save');
        btn.disabled = true; btn.textContent = '...';
        try {
          const payload = { enabled: document.getElementById('routing-enabled')?.value === 'true', localFirst: document.getElementById('routing-localfirst')?.value === 'true', floorWeight: parseFloat(document.getElementById('routing-floor')?.value || '0.05'), costWeight: parseFloat(document.getElementById('routing-costweight')?.value || '0') };
          if (!Number.isFinite(payload.floorWeight) || !Number.isFinite(payload.costWeight)) { toast('Weights must be numbers', 'error'); btn.disabled = false; btn.textContent = 'Save'; return; }
          const res = await af('/api/settings/routing', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          toast('Routing settings saved', 'success');
        } catch (e) { toast('Failed: ' + e.message, 'error'); }
        btn.disabled = false; btn.textContent = 'Save';
      });
      // #105 global default rank ("set it once and call it a day");
      // per-project overrides live in the Projects tab.
      try {
        const [prioRes, agentsRes] = await Promise.all([af('/api/settings/agent-priority'), af('/api/agents')]);
        const current = prioRes.ok ? (await prioRes.json()).agentPriority : null;
        const agentIds = agentsRes.ok ? (await agentsRes.json()).map(a => a.id) : [];
        const mount = document.getElementById('routing-priority-mount');
        if (mount && agentIds.length) {
          const patchGlobal = async (agentPriority) => {
            try {
              const res = await af('/api/settings/agent-priority', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentPriority }) });
              if (!res.ok) throw new Error((await res.json()).error || 'HTTP ' + res.status);
              toast(agentPriority ? 'Default agent priority saved' : 'Default agent priority cleared', 'success');
            } catch (e) { toast('Priority save failed: ' + e.message, 'error'); }
          };
          priorityEditor(mount, {
            current, agentIds,
            title: 'Agent Priority — Default Rank Order',
            hint: 'Replaces cost tiers for task routing: rank agents in the order you want them assigned work. Chat replies still route by relevance and roster. Projects can override this in the Projects tab.',
            onSave: patchGlobal,
            onClear: () => patchGlobal(null),
          });
        }
      } catch { /* priority editor is additive — routing controls still work */ }
    } catch (e) { container.innerHTML = `<div class="settings-error">Failed: ${esc(e.message)}</div>`; }
  }

  async function loadCircuitBreaker() {
    const af = authFetch();
    if (!af) return;
    const container = document.getElementById('settings-panel-circuitbreaker');
    if (!container) return;
    container.innerHTML = '<div class="settings-loading">Loading...</div>';
    try {
      const res = await af('/api/settings/circuitbreaker');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const threshold = data.failureThreshold ?? 5;
      const cooldown = Math.round((data.cooldownMs ?? 60000) / 1000);
      const failureAgeMin = Math.round((data.maxFailureAgeMs ?? 3600000) / 60000);
      container.innerHTML = `
        <div class="settings-section-title">Circuit Breaker</div>
        <div class="settings-hint">Protects against cascading failures. When an agent fails N times, it enters cooldown before retry.</div>
        <table class="settings-pace-table settings-table"><thead><tr><th>Setting</th><th>Value</th><th></th></tr></thead><tbody>
        <tr><td>Failure Threshold</td><td><input type="number" class="pace-input" id="cb-threshold" value="${threshold}" min="1" max="50" step="1" style="width:70px"></td><td rowspan="3"><button class="pace-save-btn" id="cb-save">Save</button></td></tr>
        <tr><td>Cooldown (seconds)</td><td><input type="number" class="pace-input" id="cb-cooldown" value="${cooldown}" min="5" max="600" step="5" style="width:70px"></td></tr>
        <tr><td>Failure Memory (minutes)<div class="settings-hint" style="margin:2px 0 0">Failures older than this are ignored when counting toward the threshold</div></td><td><input type="number" class="pace-input" id="cb-failureage" value="${failureAgeMin}" min="1" max="1440" step="1" style="width:70px"></td></tr>
        </tbody></table>`;
      document.getElementById('cb-save')?.addEventListener('click', async () => {
        const btn = document.getElementById('cb-save');
        btn.disabled = true; btn.textContent = '...';
        try {
          const payload = { failureThreshold: parseInt(document.getElementById('cb-threshold')?.value || '5', 10), cooldownMs: parseInt(document.getElementById('cb-cooldown')?.value || '60', 10) * 1000, maxFailureAgeMs: parseInt(document.getElementById('cb-failureage')?.value || '60', 10) * 60000 };
          const res = await af('/api/settings/circuitbreaker', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          toast('Circuit breaker settings saved', 'success');
        } catch (e) { toast('Failed: ' + e.message, 'error'); }
        btn.disabled = false; btn.textContent = 'Save';
      });
    } catch (e) { container.innerHTML = `<div class="settings-error">Failed: ${esc(e.message)}</div>`; }
  }

  async function loadTasks() {
    const af = authFetch();
    if (!af) return;
    const container = document.getElementById('settings-panel-tasks');
    if (!container) return;
    container.innerHTML = '<div class="settings-loading">Loading...</div>';
    try {
      const [tasksRes, poolsRes] = await Promise.all([
        af('/api/settings/tasks'),
        Promise.resolve().then(() => af('/api/pools')).catch((err) => ({ ok: false, status: 0, _error: err?.message || 'Network error' })),
      ]);
      if (!tasksRes.ok) throw new Error('HTTP ' + tasksRes.status);
      const data = await tasksRes.json();
      const pickupSlots = data.pickupSlots ?? 3;
      const stuckTimeout = Math.round((data.stuckSubtaskTimeoutMs ?? 600000) / 1000);
      const maxRequeues = data.maxRequeues ?? 1;

      let currentPoolSessions = null;
      let poolsError = '';
      if (poolsRes && poolsRes.ok) {
        const poolsData = await poolsRes.json().catch(() => ({}));
        const rawDefault = poolsData?.defaultLimit ?? poolsData?.maxConcurrentPoolSessions;
        if (Number.isInteger(rawDefault) && rawDefault >= 1) {
          currentPoolSessions = rawDefault;
        }
      } else if (poolsRes) {
        const errBody = typeof poolsRes.json === 'function' ? await poolsRes.json().catch(() => ({})) : {};
        poolsError = errBody?.error || errBody?.message || poolsRes._error || (poolsRes.status ? ('HTTP ' + poolsRes.status) : 'Unavailable');
      }
      const initialPoolValue = currentPoolSessions !== null ? String(currentPoolSessions) : '';
      const poolHint = poolsError
        ? `Default cap across shared provider pools (could not load: ${esc(poolsError)}).`
        : 'Default cap across shared provider pools (leave blank to keep current value).';

      container.innerHTML = `
        <div class="settings-section-title">Tasks & Lifecycle</div>
        <div class="settings-hint">Controls task execution concurrency and timeouts.</div>
        <table class="settings-pace-table settings-table"><thead><tr><th>Setting</th><th>Value</th><th></th></tr></thead><tbody>
        <tr><td>Pickup Slots (concurrent)</td><td><input type="number" class="pace-input" id="task-slots" value="${esc(pickupSlots)}" min="1" max="20" step="1" style="width:70px"></td><td rowspan="4"><button class="pace-save-btn" id="task-save">Save</button></td></tr>
        <tr><td>Stuck Timeout (seconds)<div class="settings-hint" style="margin:2px 0 0">Local OpenAI-compatible servers use a longer built-in override (30 min) — this value applies to cloud providers.</div></td><td><input type="number" class="pace-input" id="task-stuck" value="${esc(stuckTimeout)}" min="60" max="3600" step="30" style="width:70px"></td></tr>
        <tr><td>Max Requeues</td><td><input type="number" class="pace-input" id="task-requeues" value="${esc(maxRequeues)}" min="0" max="5" step="1" style="width:70px"></td></tr>
        <tr><td>Max Concurrent Pool Sessions<div class="settings-hint" style="margin:2px 0 0">${poolHint}</div><div class="field-error" id="task-pool-error" role="alert" hidden></div></td><td><input type="number" class="pace-input" id="task-pool-sessions" value="${esc(initialPoolValue)}" min="1" max="64" step="1" placeholder="Unchanged" style="width:70px"></td></tr>
        </tbody></table>`;
      document.getElementById('task-save')?.addEventListener('click', async () => {
        const btn = document.getElementById('task-save');
        const poolInput = document.getElementById('task-pool-sessions');
        const poolErrorEl = document.getElementById('task-pool-error');
        const setPoolError = (msg) => {
          if (!poolErrorEl) return;
          poolErrorEl.textContent = msg;
          poolErrorEl.hidden = !msg;
        };
        setPoolError('');
        const rawPool = String(poolInput?.value ?? '').trim();
        let nextPoolSessions = null;
        if (rawPool !== '') {
          const parsed = /^\d+$/.test(rawPool) ? parseInt(rawPool, 10) : NaN;
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 64) {
            const msg = 'Max concurrent pool sessions must be a whole number (1–64).';
            setPoolError(msg);
            toast(msg, 'error');
            return;
          }
          if (parsed !== currentPoolSessions) {
            nextPoolSessions = parsed;
          }
        }
        btn.disabled = true; btn.textContent = '...';
        let tasksSaved = false;
        try {
          const payload = { pickupSlots: parseInt(document.getElementById('task-slots')?.value || '3', 10), stuckSubtaskTimeoutMs: parseInt(document.getElementById('task-stuck')?.value || '600', 10) * 1000, maxRequeues: parseInt(document.getElementById('task-requeues')?.value || '1', 10) };
          const res = await af('/api/settings/tasks', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
          if (!res.ok) {
            const body = typeof res.json === 'function' ? await res.json().catch(() => ({})) : {};
            throw new Error(body?.error || body?.message || ('HTTP ' + res.status));
          }
          tasksSaved = true;
          if (nextPoolSessions !== null) {
            const poolPatchRes = await af('/api/pools/config', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ maxConcurrentPoolSessions: nextPoolSessions }),
            });
            const poolBody = typeof poolPatchRes.json === 'function' ? await poolPatchRes.json().catch(() => ({})) : {};
            if (!poolPatchRes.ok) {
              const poolErrMsg = poolBody?.error || poolBody?.message || ('HTTP ' + poolPatchRes.status);
              setPoolError('Pool sessions not saved: ' + poolErrMsg);
              toast('Task settings saved; pool sessions failed: ' + poolErrMsg, 'error');
              return;
            }
            const persisted = poolBody?.defaultLimit ?? poolBody?.maxConcurrentPoolSessions ?? poolBody?.sharedPools?.defaultLimit ?? nextPoolSessions;
            if (Number.isInteger(persisted) && persisted >= 1) {
              currentPoolSessions = persisted;
              if (poolInput) poolInput.value = String(persisted);
            }
            if (poolBody?.persisted === false) {
              const warnMsg = poolBody.warning || 'Pool override was not persisted and will revert on restart.';
              setPoolError(warnMsg);
              toast('Task settings saved; pool sessions NOT persisted: ' + warnMsg, 'error');
              return;
            }
            toast(`Task & pool settings saved (max ${currentPoolSessions ?? nextPoolSessions} pool sessions)`, 'success');
          } else {
            toast('Task settings saved', 'success');
          }
        } catch (e) {
          if (tasksSaved) {
            setPoolError('Pool sessions not saved: ' + e.message);
            toast('Task settings saved; pool sessions failed: ' + e.message, 'error');
          } else {
            toast('Failed: ' + e.message, 'error');
          }
        } finally {
          btn.disabled = false; btn.textContent = 'Save';
        }
      });
    } catch (e) { container.innerHTML = `<div class="settings-error">Failed: ${esc(e.message)}</div>`; }
  }

  function escalationAge(ageMs) {
    if (!Number.isFinite(ageMs)) return '';
    const seconds = Math.max(0, Math.round(ageMs / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    return `${minutes}m ${seconds % 60}s`;
  }

  async function loadEscalation() {
    const af = authFetch();
    if (!af) return;
    const container = document.getElementById('settings-panel-escalation');
    if (!container) return;
    container.innerHTML = '<div class="settings-loading">Loading...</div>';
    try {
      const res = await af('/api/escalation-policy');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const enabled = data.enabled !== false;
      const maxRetries = data.maxRetriesBeforeConsult ?? 2;
      const maxConsults = data.maxConsultsPerTask ?? 2;
      const maxHops = data.maxEscalationHops ?? 2;
      const cross = data.preferCrossProvider !== false;
      const human = data.escalateToHumanOnL3Block !== false;
      const timeout = data.consultTimeoutSec ?? 90;
      const active = Array.isArray(data.active) ? data.active : [];
      let queue = '';
      if (active.length === 0) {
        queue = '<div class="settings-hint">No active escalations.</div>';
      } else {
        queue = `<table class="settings-pace-table settings-table"><thead><tr><th>Project</th><th>Task</th><th>Phase</th><th>Tier</th><th>Target</th><th>Age</th><th>Note</th><th></th></tr></thead><tbody>`;
        for (const row of active) {
          const id = esc(row.id || '');
          queue += `<tr><td>${esc(row.projectId || '')}</td><td>${esc(row.taskId || '')}</td><td>${esc(row.phase || '')}</td><td>${esc(row.toTier || row.targetTier || '')}</td><td>${esc(row.targetAgent || '')}</td><td>${esc(escalationAge(row.ageMs))}</td>`;
          queue += `<td><input type="text" class="pace-input esc-note" data-id="${id}" placeholder="Operator note" style="width:140px"></td>`;
          queue += `<td><button class="pace-save-btn esc-resolve" data-id="${id}" type="button">Resolve</button></td></tr>`;
        }
        queue += '</tbody></table>';
      }
      container.innerHTML = `
        <div class="settings-section-title">Escalation</div>
        <div class="settings-hint">L1 keeps the task while it consults L2. Ownership moves only on an upward escalation, and only as far as L3 before a human.</div>
        <table class="settings-pace-table settings-table"><thead><tr><th>Setting</th><th>Value</th><th></th></tr></thead><tbody>
        <tr><td>Enabled</td><td><input type="checkbox" id="esc-enabled"${enabled ? ' checked' : ''}></td><td rowspan="7"><button class="pace-save-btn" id="esc-save" type="button">Save</button></td></tr>
        <tr><td>Max retries before consult</td><td><input type="number" class="pace-input" id="esc-retries" value="${Number(maxRetries)}" min="1" max="20" step="1" style="width:70px"></td></tr>
        <tr><td>Max consults per task</td><td><input type="number" class="pace-input" id="esc-consults" value="${Number(maxConsults)}" min="1" max="20" step="1" style="width:70px"></td></tr>
        <tr><td>Max escalation hops</td><td><input type="number" class="pace-input" id="esc-hops" value="${Number(maxHops)}" min="1" max="10" step="1" style="width:70px"></td></tr>
        <tr><td>Prefer cross-provider</td><td><input type="checkbox" id="esc-cross"${cross ? ' checked' : ''}></td></tr>
        <tr><td>Escalate to human on L3 block</td><td><input type="checkbox" id="esc-human"${human ? ' checked' : ''}></td></tr>
        <tr><td>Consult timeout (seconds)</td><td><input type="number" class="pace-input" id="esc-timeout" value="${Number(timeout)}" min="5" max="600" step="5" style="width:70px"></td></tr>
        </tbody></table>
        <div class="settings-section-title" style="margin-top:14px">Active escalations</div>
        ${queue}`;
      document.getElementById('esc-save')?.addEventListener('click', async () => {
        const btn = document.getElementById('esc-save');
        btn.disabled = true;
        btn.textContent = '...';
        try {
          const payload = {
            enabled: document.getElementById('esc-enabled')?.checked === true,
            maxRetriesBeforeConsult: parseInt(document.getElementById('esc-retries')?.value || '2', 10),
            maxConsultsPerTask: parseInt(document.getElementById('esc-consults')?.value || '2', 10),
            maxEscalationHops: parseInt(document.getElementById('esc-hops')?.value || '2', 10),
            preferCrossProvider: document.getElementById('esc-cross')?.checked === true,
            escalateToHumanOnL3Block: document.getElementById('esc-human')?.checked === true,
            consultTimeoutSec: parseInt(document.getElementById('esc-timeout')?.value || '90', 10),
          };
          const saved = await af('/api/escalation-policy', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
          const body = await saved.json().catch(() => ({}));
          if (!saved.ok) throw new Error(body.error || ('HTTP ' + saved.status));
          toast('Escalation policy saved', 'success');
        } catch (e) { toast('Failed: ' + e.message, 'error'); }
        btn.disabled = false;
        btn.textContent = 'Save';
      });
      container.querySelectorAll('.esc-resolve').forEach(resolveBtn => {
        resolveBtn.addEventListener('click', () => {
          const id = resolveBtn.dataset.id;
          const seeded = container.querySelector(`.esc-note[data-id="${CSS.escape(id)}"]`)?.value || '';
          const note = element('input', { type: 'text', class: 'pace-input', value: seeded, placeholder: 'Operator note' });
          const error = element('p', { class: 'field-error', role: 'alert', hidden: true, text: 'An operator note is required.' });
          let close = () => {};
          const submit = async (action) => {
            const value = note.value.trim();
            if (!value) {
              error.hidden = false;
              note.classList.add('is-invalid');
              note.setAttribute('aria-invalid', 'true');
              note.focus();
              return;
            }
            note.classList.remove('is-invalid');
            try {
              const resolved = await af(`/api/escalations/${encodeURIComponent(id)}/resolve`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, note: value }),
              });
              const body = await resolved.json().catch(() => ({}));
              if (!resolved.ok) throw new Error(body.error || ('HTTP ' + resolved.status));
              close();
              toast(action === 'fail' ? 'Escalation failed' : 'Escalation resumed', 'success');
              loadEscalation();
            } catch (e) {
              error.hidden = false;
              error.textContent = e.message;
            }
          };
          close = openControlDialog('Resolve escalation', element('div', {},
            element('p', { class: 'settings-hint', text: 'Resume returns the task to its owner. Fail stops it. A note is required.' }),
            element('label', { class: 'v7-field' }, 'Operator note', note),
            error,
            element('div', { class: 'v7-control-row' },
              element('button', { type: 'button', class: 'pace-save-btn', text: 'Resume', on: { click: () => submit('resume') } }),
              element('button', { type: 'button', class: 'pace-save-btn', text: 'Fail', on: { click: () => submit('fail') } }),
            ),
          ));
        });
      });
    } catch (e) { container.innerHTML = `<div class="settings-error">Failed: ${esc(e.message)}</div>`; }
  }

  // ── Self-Heal — bounded remediation policy & Pause-all status ──────────
  function normalizeSelfHealLimits(limits) {
    const pick = (entry, fallbackMin, fallbackMax) => {
      const min = Number.isFinite(entry?.min) ? entry.min : fallbackMin;
      const max = Number.isFinite(entry?.max) ? entry.max : fallbackMax;
      return { min, max };
    };
    return {
      maxHealsPerDay: pick(limits?.maxHealsPerDay, 0, 100),
      cooldownHours: pick(limits?.cooldownHours, 0, 8760),
    };
  }

  function formatPausedTargetSummary(entry) {
    if (typeof entry === 'string') return entry;
    if (!entry || typeof entry !== 'object') return 'unknown target';
    const parts = [];
    if (entry.projectId) parts.push(String(entry.projectId));
    if (entry.targetBranch) parts.push(`branch ${entry.targetBranch}`);
    if (entry.error) parts.push(`(${entry.error})`);
    else if (entry.reason) parts.push(`(${entry.reason})`);
    return parts.length ? parts.join(' · ') : 'unknown target';
  }

  function renderSelfHealPanel(container, data) {
    const cfg = (data && typeof data.config === 'object' && data.config) ? data.config : (data || {});
    const limits = normalizeSelfHealLimits(data?.limits);
    const selfHealEnabled = cfg.selfHealEnabled === true;
    const allowP2 = cfg.allowP2 === true;
    const tier1AutoMergeEnabled = cfg.tier1AutoMergeEnabled === true;
    const maxHealsPerDay = Number.isFinite(Number(cfg.maxHealsPerDay)) ? Number(cfg.maxHealsPerDay) : 3;
    const cooldownHours = Number.isFinite(Number(cfg.cooldownHours)) ? Number(cfg.cooldownHours) : 24;
    const pauseAllActive = data?.pauseAllActive === true || data?.paused === true;
    const pausedTargets = Array.isArray(data?.pausedTargets) ? data.pausedTargets : [];
    const readOnly = sessionIsNonOperatorForSelfHeal();
    const disabledAttr = readOnly ? ' disabled' : '';

    const targetsHtml = pausedTargets.length === 0
      ? '<div class="selfheal-paused-targets-empty">No target branches paused for auto-merge.</div>'
      : `<ul class="selfheal-paused-targets">${pausedTargets.map((t, idx) => {
        const projectId = (t && typeof t === 'object' && typeof t.projectId === 'string') ? t.projectId.trim() : '';
        const targetBranch = (t && typeof t === 'object' && typeof t.targetBranch === 'string') ? t.targetBranch.trim() : '';
        const canResume = Boolean(projectId && targetBranch);
        const resumeBtnHtml = canResume
          ? `<button type="button" class="selfheal-resume-btn" data-selfheal-resume-idx="${idx}" data-project-id="${esc(projectId)}" data-target-branch="${esc(targetBranch)}"${disabledAttr}>Resume auto-merge</button>`
          : '';
        return `<li class="selfheal-paused-target-item"><span class="selfheal-paused-target-summary">${esc(formatPausedTargetSummary(t))}</span>${resumeBtnHtml}</li>`;
      }).join('')}</ul>`;

    const statusBadgeClass = pauseAllActive ? 'selfheal-status-badge is-halted' : 'selfheal-status-badge is-ready';
    const statusBadgeLabel = pauseAllActive ? 'Halted — Pause all active' : 'Pause all inactive';
    const statusDetail = pauseAllActive
      ? 'Active and queued self-heals are halted immediately until Pause all is cleared.'
      : (selfHealEnabled
        ? 'Self-heal dispatch is enabled within daily budget and cooldown bounds.'
        : 'Self-heal dispatch is currently disabled (fail-closed default).');

    container.innerHTML = `
      <div class="settings-section-title">Self-Heal</div>
      <div class="settings-hint">Bounded remediation creates campaign-linked repair tasks in isolated worktrees with cross-provider independent review.</div>
      ${readOnly ? '<div class="settings-forbidden" role="status"><strong>Read-only access</strong><span>Your role cannot modify self-heal settings. Server access control enforces permissions.</span></div>' : ''}
      <div class="selfheal-status${pauseAllActive ? ' is-halted' : ''}" id="selfheal-status" role="status" aria-live="polite">
        <div class="selfheal-status-row">
          <span class="${statusBadgeClass}" id="selfheal-pause-indicator">${esc(statusBadgeLabel)}</span>
          <span class="selfheal-status-detail">${esc(statusDetail)}</span>
        </div>
        <div class="selfheal-targets-block">
          <div class="selfheal-targets-title">Paused targets (${pausedTargets.length})</div>
          ${targetsHtml}
        </div>
      </div>
      <div class="selfheal-tier-warning" id="selfheal-tier2-warning" role="note">
        <strong>Tier-2 operator-only gate (D06/A13):</strong> Protected paths (auth, RBAC, governance, sandbox/containment, config/secrets, and unmapped/ambiguous paths) unconditionally reject auto-merge/auto-promote and require explicit operator Approve &amp; Close even when Tier-1 auto-merge is enabled.
      </div>
      <div class="selfheal-form">
        <label class="selfheal-toggle-row" for="selfheal-enabled">
          <input type="checkbox" id="selfheal-enabled"${selfHealEnabled ? ' checked' : ''}${disabledAttr}>
          <span class="selfheal-toggle-copy">
            <span class="selfheal-toggle-title">Enable Self-Heal remediation</span>
            <span class="selfheal-toggle-desc">Allows dispatching campaign-linked red-to-green repair tasks.</span>
          </span>
        </label>
        <label class="selfheal-toggle-row" for="selfheal-allow-p2">
          <input type="checkbox" id="selfheal-allow-p2"${allowP2 ? ' checked' : ''}${disabledAttr}>
          <span class="selfheal-toggle-copy">
            <span class="selfheal-toggle-title">Allow P2 findings (opt-in)</span>
            <span class="selfheal-toggle-desc">When off, only P0 and P1 findings are eligible for automated remediation.</span>
          </span>
        </label>
        <label class="selfheal-toggle-row" for="selfheal-tier1-automerge">
          <input type="checkbox" id="selfheal-tier1-automerge"${tier1AutoMergeEnabled ? ' checked' : ''}${disabledAttr}>
          <span class="selfheal-toggle-copy">
            <span class="selfheal-toggle-title">Enable Tier-1 auto-merge (opt-in)</span>
            <span class="selfheal-toggle-desc">Eligible Tier-1 fixes auto-merge with a 5-minute /api/health canary rollback guard. Tier-2 paths remain operator-only.</span>
          </span>
        </label>
        <div class="selfheal-number-grid">
          <div class="selfheal-field">
            <label for="selfheal-max-per-day">Max heals per day</label>
            <input type="number" class="pace-input selfheal-input" id="selfheal-max-per-day" value="${esc(String(maxHealsPerDay))}" min="${esc(String(limits.maxHealsPerDay.min))}" max="${esc(String(limits.maxHealsPerDay.max))}" step="1"${disabledAttr}>
            <span class="selfheal-field-hint">Integer between ${esc(String(limits.maxHealsPerDay.min))} and ${esc(String(limits.maxHealsPerDay.max))}.</span>
          </div>
          <div class="selfheal-field">
            <label for="selfheal-cooldown-hours">Cooldown (hours)</label>
            <input type="number" class="pace-input selfheal-input" id="selfheal-cooldown-hours" value="${esc(String(cooldownHours))}" min="${esc(String(limits.cooldownHours.min))}" max="${esc(String(limits.cooldownHours.max))}" step="any"${disabledAttr}>
            <span class="selfheal-field-hint">Number between ${esc(String(limits.cooldownHours.min))} and ${esc(String(limits.cooldownHours.max))}.</span>
          </div>
        </div>
        <p class="field-error selfheal-error" id="selfheal-error" role="alert" hidden></p>
        <div class="selfheal-actions">
          <button type="button" class="pace-save-btn selfheal-save-btn" id="selfheal-save"${disabledAttr}>Save</button>
        </div>
      </div>`;

    const saveBtn = document.getElementById('selfheal-save');
    const errorEl = document.getElementById('selfheal-error');
    const maxInput = document.getElementById('selfheal-max-per-day');
    const cooldownInput = document.getElementById('selfheal-cooldown-hours');

    const clearFieldError = () => {
      if (errorEl) {
        errorEl.hidden = true;
        errorEl.textContent = '';
      }
      maxInput?.classList.remove('is-invalid');
      maxInput?.removeAttribute('aria-invalid');
      cooldownInput?.classList.remove('is-invalid');
      cooldownInput?.removeAttribute('aria-invalid');
    };

    const showFieldError = (message, fieldEl) => {
      if (errorEl) {
        errorEl.hidden = false;
        errorEl.textContent = String(message);
      }
      if (fieldEl) {
        fieldEl.classList.add('is-invalid');
        fieldEl.setAttribute('aria-invalid', 'true');
        fieldEl.focus?.();
      }
    };

    container.querySelectorAll('.selfheal-resume-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (sessionIsNonOperatorForSelfHeal()) return;
        const projectId = btn.getAttribute('data-project-id') || '';
        const targetBranch = btn.getAttribute('data-target-branch') || '';
        if (!projectId || !targetBranch) return;
        const af = authFetch();
        if (!af) return;

        clearFieldError();
        btn.disabled = true;
        btn.textContent = 'Resuming...';
        try {
          const res = await af(`/api/self-heal/targets/${encodeURIComponent(targetBranch)}/resume`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId }),
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status));
          toast(`Auto-merge resumed for ${targetBranch}`, 'success');

          const reread = await af('/api/self-heal/config');
          if (reread.ok) {
            const fresh = await reread.json().catch(() => null);
            if (fresh) {
              renderSelfHealPanel(container, fresh);
              return;
            }
          }
          renderSelfHealPanel(container, {
            ...data,
            pausedTargets: Array.isArray(body.pausedTargets) ? body.pausedTargets : [],
            pauseAllActive: typeof body.pauseAllActive === 'boolean' ? body.pauseAllActive : pauseAllActive,
            paused: typeof body.paused === 'boolean' ? body.paused : pauseAllActive,
          });
        } catch (e) {
          const msg = e?.message || 'Resume failed';
          showFieldError(msg, null);
          toast('Failed: ' + msg, 'error');
        } finally {
          if (btn.isConnected !== false) {
            btn.disabled = sessionIsNonOperatorForSelfHeal();
            btn.textContent = 'Resume auto-merge';
          }
        }
      });
    });

    saveBtn?.addEventListener('click', async () => {
      if (sessionIsNonOperatorForSelfHeal()) return;
      clearFieldError();

      const rawMax = String(maxInput?.value ?? '').trim();
      const parsedMax = rawMax === '' ? NaN : Number(rawMax);
      if (!Number.isInteger(parsedMax) || parsedMax < limits.maxHealsPerDay.min || parsedMax > limits.maxHealsPerDay.max) {
        const msg = `Max heals per day must be an integer between ${limits.maxHealsPerDay.min} and ${limits.maxHealsPerDay.max}.`;
        showFieldError(msg, maxInput);
        toast(msg, 'error');
        return;
      }

      const rawCooldown = String(cooldownInput?.value ?? '').trim();
      const parsedCooldown = rawCooldown === '' ? NaN : Number(rawCooldown);
      if (!Number.isFinite(parsedCooldown) || parsedCooldown < limits.cooldownHours.min || parsedCooldown > limits.cooldownHours.max) {
        const msg = `Cooldown hours must be a number between ${limits.cooldownHours.min} and ${limits.cooldownHours.max}.`;
        showFieldError(msg, cooldownInput);
        toast(msg, 'error');
        return;
      }

      const af = authFetch();
      if (!af) return;

      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving...';
      try {
        const payload = {
          selfHealEnabled: document.getElementById('selfheal-enabled')?.checked === true,
          allowP2: document.getElementById('selfheal-allow-p2')?.checked === true,
          tier1AutoMergeEnabled: document.getElementById('selfheal-tier1-automerge')?.checked === true,
          maxHealsPerDay: parsedMax,
          cooldownHours: parsedCooldown,
        };
        const saved = await af('/api/self-heal/config', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const body = await saved.json().catch(() => ({}));
        if (!saved.ok) throw new Error(body.error || ('HTTP ' + saved.status));
        toast('Self-Heal settings saved', 'success');

        const reread = await af('/api/self-heal/config');
        if (reread.ok) {
          const fresh = await reread.json().catch(() => body);
          renderSelfHealPanel(container, fresh);
          return;
        }
        renderSelfHealPanel(container, body);
      } catch (e) {
        const msg = e?.message || 'Save failed';
        showFieldError(msg, null);
        toast('Failed: ' + msg, 'error');
      } finally {
        if (saveBtn.isConnected !== false) {
          saveBtn.disabled = sessionIsNonOperatorForSelfHeal();
          saveBtn.textContent = 'Save';
        }
      }
    });
  }

  async function loadSelfHeal() {
    const af = authFetch();
    if (!af) return;
    const container = document.getElementById('settings-panel-selfheal');
    if (!container) return;
    container.innerHTML = '<div class="settings-loading">Loading...</div>';
    try {
      const res = await af('/api/self-heal/config');
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status));
      renderSelfHealPanel(container, body);
    } catch (e) { container.innerHTML = `<div class="settings-error">Failed: ${esc(e.message)}</div>`; }
  }
  // The server's own zone is not necessarily the operator's: a host on
  // Etc/UTC evaluated "0 9 * * *" as 09:00 UTC while the operator meant their
  // own 9am. This surfaces the setting AND what it currently resolves to, so
  // the zone in play is never a guess.
  async function loadTimezone() {
    const af = authFetch();
    if (!af) return;
    const container = document.getElementById('settings-panel-timezone');
    if (!container) return;
    container.innerHTML = '<div class="settings-loading">Loading...</div>';
    try {
      const res = await af('/api/settings/timezone');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();

      // The server sends the list from the host's tzdata — the same
      // zone1970.tab + iso3166.tab that Ubuntu's own picker uses. That table
      // is curated (312 populated-place zones, not Intl's 418 which include
      // aliases), already uses modern names (Kyiv, Kolkata — ICU still reports
      // the legacy spellings as canonical), and carries country codes plus the
      // tzdb's own descriptors ("Pacific", "most of Ukraine"), which is what
      // lets this read the way people actually name zones.
      const zones = Array.isArray(data.zones) ? data.zones : [];
      const current = data.timezone || '';

      const offsetOf = (z) => {
        try {
          const p = new Intl.DateTimeFormat('en-US', { timeZone: z, timeZoneName: 'shortOffset' })
            .formatToParts(new Date()).find((x) => x.type === 'timeZoneName');
          return p ? p.value.replace(/^GMT$/, 'GMT+0') : '';
        } catch { return ''; }
      };
      const opt = (value, label) =>
        `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}</option>`;

      // Group by country. A zone can serve several (Asia/Dubai covers five),
      // so it appears under each — that is how someone in Oman finds it.
      const byCountry = {};
      for (const z of zones) {
        const names = z.countryNames?.length ? z.countryNames : ['Other'];
        for (const name of names) (byCountry[name] ||= []).push(z);
      }

      // City + the tzdb's own note, which is where "Pacific" comes from.
      //
      // The note is scoped to the COUNTRY GROUP it is rendered in, per the
      // zone1970.tab header: comments are "present if and only if countries
      // have multiple timezones, and useful only for those countries."
      // Asia/Dubai carries "Crozet" because it also serves the French Southern
      // Territories — showing that under United Arab Emirates (a single-zone
      // country) labels Dubai with an island 5,000km away. Same trap put
      // "AST - QC (Lower North Shore)" — a Canadian note — on Puerto Rico.
      const labelFor = (z, country) => {
        const city = z.id.split('/').slice(1).join('/').replace(/_/g, ' ') || z.id;
        const off = offsetOf(z.id);
        const disambiguating = (byCountry[country] || []).length > 1;
        // Antarctica/Casey's note is just "Casey" — no point in "Casey — Casey".
        const useful = disambiguating && z.note && z.note.toLowerCase() !== city.toLowerCase();
        return useful ? `${city} — ${z.note} (${off})` : `${city} (${off})`;
      };

      // Fixed offsets for anyone whose situation is not covered by a named
      // zone. NOTE the POSIX inversion: Etc/GMT+5 is really UTC-5, so labels
      // show the TRUE offset.
      const utcOffsets = [];
      for (let h = 14; h >= -12; h--) {
        utcOffsets.push([
          h === 0 ? 'UTC' : `Etc/GMT${h > 0 ? '-' : '+'}${Math.abs(h)}`,
          h === 0 ? 'UTC+00:00' : `UTC${h > 0 ? '+' : '-'}${String(Math.abs(h)).padStart(2, '0')}:00`,
        ]);
      }

      const picker = zones.length
        ? `<select class="pace-input settings-tz-select" id="tz-select">
             <option value=""${current ? '' : ' selected'}>Follow server (${esc(data.hostTimezone)})</option>
             ${Object.keys(byCountry).sort().map((country) => `<optgroup label="${esc(country)}">${
                 byCountry[country].map((z) => opt(z.id, labelFor(z, country))).join('')
               }</optgroup>`).join('')}
             <optgroup label="Fixed UTC offset (no daylight saving)">${utcOffsets.map(([id, l]) => opt(id, l)).join('')}</optgroup>
           </select>`
        : `<input type="text" class="pace-input settings-tz-select" id="tz-select" value="${esc(current)}" placeholder="e.g. Europe/Berlin, Asia/Tokyo, UTC (blank = follow server)">`;

      const sourceNote = data.zoneSource === 'tzdata'
        ? `${zones.length} zones from system tzdata`
        : `${zones.length} zones from the JS runtime (host has no tzdata; names may be outdated)`;

      container.innerHTML = `
        <div class="settings-section-title">Timezone</div>
        <div class="settings-hint">The zone cron schedules are evaluated in and times are shown in. Leave on "Follow server" to use the host zone. A schedule can still pin its own zone with <code>--tz</code>.</div>
        <table class="settings-pace-table settings-table"><thead><tr><th>Setting</th><th>Value</th><th></th></tr></thead><tbody>
        <tr><td>Instance timezone</td><td>${picker}</td><td><button class="pace-save-btn" id="tz-save">Save</button></td></tr>
        <tr><td>Currently effective<div class="settings-hint" style="margin:2px 0 0">What the setting resolves to right now.</div></td><td colspan="2"><strong id="tz-effective">${esc(data.effective)}</strong> &mdash; <span id="tz-now">${esc(data.nowInEffective)}</span></td></tr>
        <tr><td>Server (host) zone</td><td colspan="2">${esc(data.hostTimezone)}</td></tr>
        <tr><td>Zone list source</td><td colspan="2"><span class="settings-hint">${esc(sourceNote)}</span></td></tr>
        </tbody></table>`;

      document.getElementById('tz-save')?.addEventListener('click', async () => {
        const btn = document.getElementById('tz-save');
        btn.disabled = true; btn.textContent = '...';
        try {
          const value = document.getElementById('tz-select')?.value || '';
          const res = await af('/api/settings/timezone', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ timezone: value === '' ? null : value }),
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status));
          // Reflect the new zone immediately — a save that changes nothing
          // visible is indistinguishable from one that failed.
          const effEl = document.getElementById('tz-effective');
          const nowEl = document.getElementById('tz-now');
          if (effEl && body.effective) effEl.textContent = body.effective;
          if (nowEl && body.nowInEffective) nowEl.textContent = body.nowInEffective;
          toast(`Timezone set to ${body.effective || 'server default'}`, 'success');
        } catch (e) { toast('Failed: ' + e.message, 'error'); }
        btn.disabled = false; btn.textContent = 'Save';
      });
    } catch (e) { container.innerHTML = `<div class="settings-error">Failed: ${esc(e.message)}</div>`; }
  }

  // ── API keys — bearer credentials for external harnesses ──────────────
  async function loadApiKeys() {
    const af = authFetch();
    if (!af) return;
    const container = document.getElementById('settings-panel-apikeys');
    if (!container) return;
    container.innerHTML = '<div class="settings-loading">Loading...</div>';
    try {
      const res = await af('/api/keys');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const keys = await res.json();
      let html = '<div class="settings-section-title">API Keys</div>';
      html += '<div class="settings-hint">Feed a key to an external harness (Hermes, OpenClaw, scripts) as <code>Authorization: Bearer syn_…</code> — it can drive everything this UI can, scoped by role. Keys are shown once at creation.</div>';
      html += '<div class="settings-hint">This panel manages role-only keys. For per-action allow/deny overrides and project scope, use the <button type="button" class="pace-save-btn" id="apikey-open-access-control">Access Control</button> tab.</div>';
      html += '<div class="settings-inline-form">';
      html += '<input type="text" class="pace-input" id="apikey-name" placeholder="key name (e.g. hermes-laptop)">';
      html += '<select class="settings-select" id="apikey-role"><option value="operator">operator — full control</option><option value="reviewer">reviewer — approvals only</option><option value="viewer">viewer — read only</option></select>';
      html += '<button class="pace-save-btn" id="apikey-create-btn">Create Key</button></div>';
      if (keys.length === 0) {
        html += '<div class="settings-hint">No keys yet.</div>';
      } else {
        html += '<table class="settings-pace-table settings-table"><thead><tr><th>Name</th><th>Role</th><th>Prefix</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>';
        for (const k of keys) {
          const created = k.createdAt ? new Date(k.createdAt).toLocaleDateString() : '';
          const used = k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : 'never';
          html += `<tr${k.revokedAt ? ' style="opacity:.45"' : ''}><td>${esc(k.name)}</td><td>${esc(k.role)}</td><td><code>${esc(k.prefix)}…</code></td><td>${esc(created)}</td><td>${esc(used)}</td>`;
          html += `<td>${k.revokedAt ? 'revoked' : `<button class="pace-save-btn apikey-revoke-btn" data-id="${esc(k.id)}" data-name="${esc(k.name)}">Revoke</button>`}</td></tr>`;
        }
        html += '</tbody></table>';
      }
      container.innerHTML = html;
      document.getElementById('apikey-open-access-control')?.addEventListener('click', () => openTo('access'));

      document.getElementById('apikey-create-btn')?.addEventListener('click', async () => {
        const name = document.getElementById('apikey-name')?.value.trim();
        const role = document.getElementById('apikey-role')?.value || 'operator';
        if (!name) { toast('Key name required', 'error'); return; }
        try {
          const cres = await af('/api/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, role }) });
          const data = await cres.json().catch(() => ({}));
          if (!cres.ok || data.error) throw new Error(data.error || 'HTTP ' + cres.status);
          // Shown exactly once — copyable prompt, same pattern as webhook secrets.
          window.prompt(`API key "${name}" (${role}) — copy it now, it is shown only once:`, data.key);
          toast(`Key "${name}" created`, 'success');
          loadApiKeys();
        } catch (e) { toast('Key create failed: ' + e.message, 'error'); }
      });
      container.querySelectorAll('.apikey-revoke-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          if (!confirm(`Revoke key "${btn.dataset.name}"? Harnesses using it lose access immediately.`)) return;
          try {
            const rres = await af(`/api/keys/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
            if (!rres.ok) throw new Error('HTTP ' + rres.status);
            toast('Key revoked', 'success');
            loadApiKeys();
          } catch (e) { toast('Revoke failed: ' + e.message, 'error'); }
        });
      });
    } catch (e) { container.innerHTML = `<div class="settings-error">Failed: ${esc(e.message)}</div>`; }
  }

  async function toggleAllPause(pause) {
    const af = authFetch();
    if (!af) return;
    try {
      const res = await af(pause ? '/api/agents/all/pause' : '/api/agents/all/resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: pause ? JSON.stringify({ reason: 'Operator all-pause' }) : '{}' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const count = (data.results || []).filter(r => r.paused || r.resumed).length;
      const noun = count === 1 ? 'agent' : 'agents';
      toast(pause ? `Paused ${count} ${noun}` : `Resumed ${count} ${noun}`, 'success');
      // After a successful pause, allPaused should reflect the new state
      // (true if we just paused, false if we just resumed). The previous
      // !pause inverted this, leaving the button stuck in pause mode after
      // every pause action — second click ran pause again instead of
      // flipping to resume.
      updateAllPauseButton(pause);
      if (window.SynapseAgents?.refreshAgentHealth) window.SynapseAgents.refreshAgentHealth();
      // Header "X ready" widget reads from /api/health and must be refreshed
      // explicitly — refreshAgentHealth only updates the per-agent badges.
      if (window.SynapseBudget?.updateBudgetWidget) window.SynapseBudget.updateBudgetWidget();
    } catch (e) { toast('Failed: ' + e.message, 'error'); }
  }

  function updateAllPauseButton(allPaused) {
    const btn = document.getElementById('btn-all-pause');
    if (!btn) return;
    btn.textContent = allPaused ? 'Resume all' : 'Pause all';
    btn.title = allPaused ? 'Resume All Agents' : 'Pause All Agents';
    btn.setAttribute('aria-label', btn.title);
    btn.dataset.action = allPaused ? 'resume' : 'pause';
    btn.classList.toggle('all-resume', allPaused);
  }

  document.getElementById('btn-settings')?.addEventListener('click', () => openSettingsModal());
  document.getElementById('activity-escalations')?.addEventListener('click', () => openTo('escalation'));
  document.getElementById('btn-access-control')?.addEventListener('click', () => openTo('access'));
  document.getElementById('settings-back-btn')?.addEventListener('click', () => {
    // Back returns to the nav list and to the tab that was just open.
    const tab = document.querySelector('.settings-tab.active');
    showNavList();
    if (isPhone()) (tab || document.getElementById('settings-search'))?.focus();
  });
  initSettingsSearch();
  document.getElementById('settings-close-btn')?.addEventListener('click', closeSettingsModal);
  // Keep the Escape listener and phone subview state in sync if the overlay is
  // closed externally (e.g., via modals.js) instead of closeSettingsModal.
  const settingsOverlay = document.getElementById('modal-settings');
  let settingsObserver = null;
  if (settingsOverlay) {
    settingsObserver = new MutationObserver(() => {
      if (!settingsOverlay.classList.contains('visible')) {
        detachEscapeListener();
        showNavList();
      }
    });
    settingsObserver.observe(settingsOverlay, { attributes: true, attributeFilter: ['class'] });
  }
  // Sign out — POST /api/auth/logout existed with zero UI callers; there was
  // no way to end a session short of clearing the cookie by hand.
  document.getElementById('settings-logout-btn')?.addEventListener('click', async () => {
    try {
      const af = authFetch();
      if (af) await af('/api/auth/logout', { method: 'POST' });
    } catch { /* cookie may already be gone */ }
    window.location.href = '/login';
  });
  document.getElementById('modal-settings')?.addEventListener('click', (e) => { if (e.target.id === 'modal-settings') closeSettingsModal(); });
  document.getElementById('btn-all-pause')?.addEventListener('click', () => {
    const btn = document.getElementById('btn-all-pause');
    toggleAllPause((btn?.dataset.action || 'pause') === 'pause');
  });
  document.querySelectorAll('.settings-tab').forEach(tab => tab.addEventListener('click', () => {
    if (!tab.disabled) switchTab(tab.dataset.tab);
  }));

  let gaugeIntervalId = setInterval(() => {
    if (typeof document !== 'undefined' && (document.hidden === true || document.visibilityState === 'hidden')) return;
    if (!document.getElementById('modal-settings')?.classList.contains('visible')) return;
    const tab = document.querySelector('.settings-tab.active')?.dataset.tab;
    if (tab === 'chat' || tab === 'providers') {
      document.getElementById('settings-panel-' + tab)?.refreshGauges?.().catch(() => {});
    }
  }, 15_000);

  function dispose() {
    detachEscapeListener();
    if (settingsObserver) {
      settingsObserver.disconnect();
      settingsObserver = null;
    }
    if (gaugeIntervalId !== null) {
      clearInterval(gaugeIntervalId);
      gaugeIntervalId = null;
    }
  }

  return {
    openSettingsModal,
    closeSettingsModal,
    openTo,
    switchTab,
    toggleAllPause,
    updateAllPauseButton,
    toast,
    dispose,

  };
}
