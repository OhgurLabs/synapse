/**
 * steering.js — Compact in-flight Steer panel.
 *
 * Lists active and retired directives by Project / Campaign / Task.
 * Writes go through the dispatch_steer API. This module never invents a
 * role or an author — the credential is the only authority.
 *
 * @namespace window.SynapseSteering
 */
(function () {
  'use strict';

  const TEXT_LIMIT = 2000;
  const SCOPES = ['project', 'campaign', 'task'];
  const SCOPE_LABEL = { project: 'Project', campaign: 'Campaign', task: 'Task' };

  const state = {
    projectId: null,
    campaignId: null,
    scope: 'project',
    mode: 'soft',
    pinned: false,
    directives: [],
    editingId: null,
    editDraft: null,
    loadSeq: 0,
    writeInFlight: false,
    error: '',
    panel: null,
  };

  function isViewerRole() {
    return window.SynapseAuth?.userRole === 'viewer';
  }

  function authFetch(url, opts) {
    const fn = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (typeof fn === 'function') return fn(url, opts);
    return fetch(url, opts);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function activeProject() {
    return (window.SynapseInput && window.SynapseInput.activeProject) || null;
  }

  function directivesFrom(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.directives)) return payload.directives;
    return [];
  }

  async function readJson(res) {
    if (!res) return {};
    const text = await res.text();
    if (!text) return {};
    try { return JSON.parse(text); } catch { return { error: text }; }
  }

  function upsert(directive) {
    if (!directive || !directive.id) return;
    const index = state.directives.findIndex(row => row.id === directive.id);
    if (index === -1) state.directives.push(directive);
    else state.directives[index] = Object.assign({}, state.directives[index], directive);
  }

  function sortRows(rows) {
    return rows.slice().sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
  }

  function ensureSteerControl() {
    const actions = document.getElementById('project-header-actions');
    if (!actions) return;
    const existing = actions.querySelector('#btn-steer');
    if (isViewerRole()) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    const btn = el('button', 'btn-icon-header steer-open steer-primary', 'Steer');
    btn.type = 'button';
    btn.id = 'btn-steer';
    btn.setAttribute('data-close-popover', '');
    btn.setAttribute('aria-label', 'Steer');
    actions.append(btn);
  }

  function watchHeaderActions() {
    const actions = document.getElementById('project-header-actions');
    if (!actions || actions.dataset.steerWatch === '1') return;
    actions.dataset.steerWatch = '1';
    ensureSteerControl();
    const observer = new MutationObserver(() => ensureSteerControl());
    observer.observe(actions, { childList: true });
  }

  function setError(message) {
    state.error = message || '';
    const node = state.panel && state.panel.querySelector('#steer-error');
    if (!node) return;
    node.hidden = !state.error;
    node.textContent = state.error;
  }

  function syncComposer() {
    const panel = state.panel;
    if (!panel) return;
    panel.querySelectorAll('[data-steer-mode]').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.steerMode === state.mode));
    });
    const pin = panel.querySelector('#steer-pin');
    if (pin) pin.setAttribute('aria-pressed', String(state.pinned));
    const scope = panel.querySelector('#steer-scope');
    if (scope && scope.value !== state.scope) scope.value = state.scope;
    const targetWrap = panel.querySelector('#steer-target-wrap');
    const target = panel.querySelector('#steer-target');
    const needsTarget = state.scope !== 'project';
    if (targetWrap) targetWrap.hidden = !needsTarget;
    if (target && needsTarget && state.campaignId && state.scope === 'campaign' && !target.value) {
      target.value = state.campaignId;
    }
  }

  function ackBadge(ack) {
    const agent = ack && ack.agentId ? String(ack.agentId) : 'agent';
    const subtask = ack && ack.subtaskId ? String(ack.subtaskId) : 'subtask';
    const rev = ack && ack.rev != null ? String(ack.rev) : '?';
    const badge = el('span', 'steer-ack', agent + ' · ' + subtask + ' · rev ' + rev);
    badge.dataset.agent = agent;
    badge.dataset.subtask = subtask;
    badge.dataset.rev = rev;
    return badge;
  }

  function rowActions(row, editing) {
    const actions = el('div', 'steer-row-actions');
    if (isViewerRole()) return actions;
    if (editing) {
      actions.append(
        actionButton('Save', 'save', 'primary'),
        actionButton('Cancel', 'cancel', 'secondary'),
      );
      return actions;
    }
    actions.append(actionButton('Edit', 'edit', 'secondary'));
    const pin = actionButton(row.pinned ? 'Unpin' : 'Pin', 'pin', 'secondary');
    pin.setAttribute('aria-pressed', String(Boolean(row.pinned)));
    actions.append(pin);
    if (row.active) actions.append(actionButton('Retire', 'retire', 'danger'));
    return actions;
  }

  function actionButton(label, action, variant) {
    const cls = variant === 'primary'
      ? 'steer-primary'
      : (variant === 'danger' ? 'steer-btn steer-btn-danger' : 'steer-btn');
    const btn = el('button', cls, label);
    btn.type = 'button';
    btn.dataset.steerAction = action;
    return btn;
  }

  function renderRow(row) {
    const item = el('li', 'steer-row');
    item.dataset.steerId = row.id;
    item.dataset.scope = row.scope || 'project';
    item.dataset.mode = row.mode || 'soft';
    item.dataset.pinned = String(Boolean(row.pinned));
    item.dataset.active = String(Boolean(row.active));
    item.dataset.rev = String(row.rev == null ? '' : row.rev);

    const meta = el('div', 'steer-row-meta');
    meta.append(el('span', 'steer-chip', row.mode === 'interrupt' ? 'interrupt' : 'soft'));
    meta.append(el('span', 'steer-chip', 'rev ' + (row.rev == null ? '?' : row.rev)));
    if (row.pinned) meta.append(el('span', 'steer-chip steer-chip-pin', 'Pinned'));
    meta.append(el('span', 'steer-chip', row.active ? 'Active' : 'Retired'));
    if (row.targetId) meta.append(el('span', 'steer-chip', String(row.targetId)));
    item.append(meta);

    if (state.editingId === row.id) {
      const field = el('textarea', 'steer-edit-text');
      field.value = state.editDraft != null ? state.editDraft : (row.text || '');
      field.maxLength = TEXT_LIMIT;
      field.setAttribute('aria-label', 'Edit steering directive');
      field.addEventListener('input', () => { state.editDraft = field.value; });
      item.append(field);
    } else {
      item.append(el('p', 'steer-row-text', row.text || ''));
    }

    const acks = Array.isArray(row.acknowledgedBy) ? row.acknowledgedBy : [];
    if (acks.length) {
      const list = el('div', 'steer-acks');
      acks.forEach(ack => list.append(ackBadge(ack)));
      item.append(list);
    }
    item.append(rowActions(row, state.editingId === row.id));
    return item;
  }

  function captureActiveDraft() {
    if (!state.panel || !state.editingId) return;
    const activeField = state.panel.querySelector('.steer-row[data-steer-id="' + CSS.escape(state.editingId) + '"] .steer-edit-text');
    if (activeField) state.editDraft = activeField.value;
  }

  function renderList() {
    const root = state.panel && state.panel.querySelector('#steer-lists');
    if (!root) return;
    captureActiveDraft();
    root.replaceChildren();
    SCOPES.forEach(scope => {
      const section = el('section', 'steer-scope');
      section.dataset.scope = scope;
      section.append(el('h3', 'steer-scope-title', SCOPE_LABEL[scope]));
      const rows = sortRows(state.directives.filter(row => row.scope === scope));
      if (!rows.length) {
        section.append(el('p', 'steer-empty', 'None'));
      } else {
        const list = el('ul', 'steer-rows');
        rows.forEach(row => list.append(renderRow(row)));
        section.append(list);
      }
      root.append(section);
    });
  }

  function ensurePanel() {
    if (state.panel) return state.panel;
    const panel = el('div', 'steer-panel');
    panel.id = 'steer-panel';
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'steer-panel-title');

    const sheet = el('div', 'steer-sheet');
    const header = el('div', 'steer-header');
    header.append(el('h2', 'steer-title', 'Steer'));
    header.querySelector('h2').id = 'steer-panel-title';
    const close = el('button', 'steer-btn', 'Close');
    close.type = 'button';
    close.id = 'steer-close';
    close.setAttribute('aria-label', 'Close steering');
    header.append(close);
    sheet.append(header);

    const form = el('form', 'steer-compose');
    form.id = 'steer-compose';
    const scopeLabel = el('label', 'steer-field', 'Scope');
    const scope = el('select');
    scope.id = 'steer-scope';
    scope.setAttribute('aria-label', 'Steering scope');
    SCOPES.forEach(value => {
      const option = el('option', '', SCOPE_LABEL[value]);
      option.value = value;
      scope.append(option);
    });
    scopeLabel.append(scope);
    form.append(scopeLabel);

    const targetWrap = el('label', 'steer-field', 'Target');
    targetWrap.id = 'steer-target-wrap';
    targetWrap.hidden = true;
    const target = el('input');
    target.id = 'steer-target';
    target.type = 'text';
    target.maxLength = 200;
    target.autocomplete = 'off';
    target.setAttribute('aria-label', 'Steering target');
    target.placeholder = 'Campaign or task id';
    targetWrap.append(target);
    form.append(targetWrap);

    const modes = el('div', 'steer-modes');
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', 'Delivery mode');
    ['soft', 'interrupt'].forEach(mode => {
      const btn = el('button', 'steer-btn', mode === 'soft' ? 'Soft' : 'Interrupt');
      btn.type = 'button';
      btn.dataset.steerMode = mode;
      btn.setAttribute('aria-pressed', String(mode === 'soft'));
      modes.append(btn);
    });
    const pin = el('button', 'steer-btn', 'Pin');
    pin.type = 'button';
    pin.id = 'steer-pin';
    pin.setAttribute('aria-pressed', 'false');
    pin.setAttribute('aria-label', 'Pin directive');
    modes.append(pin);
    form.append(modes);

    const text = el('textarea', 'steer-text');
    text.id = 'steer-text';
    text.maxLength = TEXT_LIMIT;
    text.required = true;
    text.placeholder = 'Directive for the next turn';
    text.setAttribute('aria-label', 'Steering directive');
    form.append(text);

    const submit = el('button', 'steer-primary', 'Queue steering');
    submit.type = 'submit';
    submit.id = 'steer-create';
    form.append(submit);
    sheet.append(form);

    const error = el('div', 'steer-error');
    error.id = 'steer-error';
    error.hidden = true;
    error.setAttribute('role', 'alert');
    sheet.append(error);
    sheet.append(el('div', 'steer-lists'));
    sheet.querySelector('.steer-lists').id = 'steer-lists';
    panel.append(sheet);
    document.body.append(panel);

    close.addEventListener('click', closePanel);
    panel.addEventListener('click', event => {
      if (event.target === panel) closePanel();
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      void createDirective();
    });
    scope.addEventListener('change', () => {
      state.scope = scope.value;
      syncComposer();
    });
    modes.addEventListener('click', event => {
      const modeBtn = event.target.closest('[data-steer-mode]');
      if (modeBtn) {
        state.mode = modeBtn.dataset.steerMode;
        syncComposer();
        return;
      }
      if (event.target.closest('#steer-pin')) {
        state.pinned = !state.pinned;
        syncComposer();
      }
    });
    sheet.addEventListener('click', event => {
      const btn = event.target.closest('[data-steer-action]');
      if (!btn) return;
      const row = btn.closest('.steer-row');
      if (!row) return;
      void onRowAction(row.dataset.steerId, btn.dataset.steerAction, row);
    });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || panel.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      closePanel();
    });

    state.panel = panel;
    return panel;
  }

  function openPanel(options) {
    const opts = options || {};
    const projectId = opts.projectId || activeProject();
    ensurePanel();
    if (state.projectId !== projectId) {
      state.directives = [];
    }
    state.projectId = projectId;
    state.campaignId = opts.campaignId || null;
    state.scope = opts.scope || (state.campaignId ? 'campaign' : 'project');
    state.mode = 'soft';
    state.pinned = false;
    state.editingId = null;
    state.editDraft = null;
    state.error = '';
    setError('');
    const form = state.panel.querySelector('#steer-compose');
    if (form) form.hidden = isViewerRole();
    const text = state.panel.querySelector('#steer-text');
    if (text) text.value = '';
    const target = state.panel.querySelector('#steer-target');
    if (target) target.value = state.scope === 'campaign' && state.campaignId ? state.campaignId : '';
    syncComposer();
    state.panel.hidden = false;
    renderList();
    if (projectId) void load(projectId);
    const focus = isViewerRole() ? state.panel.querySelector('#steer-close') : state.panel.querySelector('#steer-text');
    if (focus) focus.focus();
  }

  function closePanel() {
    if (!state.panel) return;
    state.panel.hidden = true;
    state.editingId = null;
    state.editDraft = null;
  }

  async function load(projectId) {
    const seq = ++state.loadSeq;
    let res;
    try {
      res = await authFetch('/api/projects/' + encodeURIComponent(projectId) + '/steering');
    } catch {
      if (seq === state.loadSeq) setError('Steering failed to load.');
      return;
    }
    if (seq !== state.loadSeq) return;
    const payload = await readJson(res);
    if (seq !== state.loadSeq) return;
    if (!res || !res.ok) {
      setError(res && res.status === 403
        ? 'Steering requires dispatch_steer.'
        : 'Steering failed to load' + (res && res.status ? ' (' + res.status + ').' : '.'));
      return;
    }
    setError('');
    state.directives = directivesFrom(payload);
    renderList();
  }

  function endpoint(projectId, steerId) {
    const base = '/api/projects/' + encodeURIComponent(projectId) + '/steering';
    return steerId ? base + '/' + encodeURIComponent(steerId) : base;
  }

  async function write(method, url, body) {
    const opts = { method, headers: { 'Content-Type': 'application/json' } };
    if (body !== undefined) opts.body = JSON.stringify(body);
    const res = await authFetch(url, opts);
    const payload = await readJson(res);
    return { res, payload };
  }

  async function createDirective() {
    const projectId = state.projectId || activeProject();
    if (!projectId) {
      setError('Open a project before steering.');
      return;
    }
    const textEl = state.panel.querySelector('#steer-text');
    const text = textEl ? textEl.value.trim() : '';
    if (!text) {
      setError('Steering text is required.');
      return;
    }
    if (text.length > TEXT_LIMIT) {
      setError('Steering text is capped at 2000 characters.');
      return;
    }
    const targetEl = state.panel.querySelector('#steer-target');
    const rawTarget = targetEl && targetEl.value.trim();
    const targetId = state.scope === 'project'
      ? null
      : (rawTarget || (state.scope === 'campaign' ? state.campaignId : null) || null);
    if (state.scope !== 'project' && !targetId) {
      setError('Campaign and task steering need a target id.');
      return;
    }
    if (state.writeInFlight) return;
    state.writeInFlight = true;
    const submitBtn = state.panel.querySelector('#steer-create');
    if (submitBtn) submitBtn.disabled = true;
    let result;
    try {
      result = await write('POST', endpoint(projectId), {
        scope: state.scope,
        targetId,
        mode: state.mode,
        text,
        pinned: state.pinned,
      });
    } catch {
      setError('Steering was not queued.');
      return;
    } finally {
      state.writeInFlight = false;
      if (submitBtn) submitBtn.disabled = false;
    }
    if (state.projectId !== projectId) return;
    if (!result.res || (result.res.status !== 201 && result.res.status !== 200)) {
      setError((result.payload && result.payload.error) || 'Steering was not queued.');
      return;
    }
    setError('');
    upsert(result.payload);
    if (textEl) textEl.value = '';
    state.pinned = false;
    syncComposer();
    renderList();
  }

  async function onRowAction(id, action, rowEl) {
    const row = state.directives.find(item => item.id === id);
    if (!row) return;
    if (action === 'edit') {
      state.editingId = id;
      state.editDraft = row.text || '';
      renderList();
      const field = state.panel.querySelector('.steer-row[data-steer-id="' + CSS.escape(id) + '"] .steer-edit-text');
      if (field) field.focus();
      return;
    }
    if (action === 'cancel') {
      state.editingId = null;
      state.editDraft = null;
      renderList();
      return;
    }
    if (action === 'save') {
      const field = rowEl.querySelector('.steer-edit-text');
      const text = field ? field.value.trim() : '';
      if (!text) {
        setError('Steering text is required.');
        return;
      }
      if (text.length > TEXT_LIMIT) {
        setError('Steering text is capped at 2000 characters.');
        return;
      }
      await patchDirective(row, { text });
      return;
    }
    if (action === 'pin') {
      await patchDirective(row, { pinned: !row.pinned });
      return;
    }
    if (action === 'retire') await retireDirective(row);
  }

  async function patchDirective(row, body) {
    const projectId = row.projectId || state.projectId;
    if (state.writeInFlight) return;
    state.writeInFlight = true;
    let result;
    try {
      result = await write('PATCH', endpoint(projectId, row.id), body);
    } catch {
      setError('Steering was not updated.');
      return;
    } finally {
      state.writeInFlight = false;
    }
    if (state.projectId !== projectId) return;
    if (!result.res || !result.res.ok) {
      setError((result.payload && result.payload.error) || 'Steering was not updated.');
      return;
    }
    setError('');
    state.editingId = null;
    state.editDraft = null;
    upsert(result.payload);
    renderList();
  }

  async function retireDirective(row) {
    const projectId = row.projectId || state.projectId;
    if (state.writeInFlight) return;
    state.writeInFlight = true;
    let result;
    try {
      result = await write('DELETE', endpoint(projectId, row.id));
    } catch {
      setError('Steering was not retired.');
      return;
    } finally {
      state.writeInFlight = false;
    }
    if (state.projectId !== projectId) return;
    if (!result.res || !result.res.ok) {
      setError((result.payload && result.payload.error) || 'Steering was not retired.');
      return;
    }
    setError('');
    upsert(result.payload && result.payload.id ? result.payload : Object.assign({}, row, { active: false }));
    renderList();
  }

  function onSteeringUpdated(msg) {
    if (!msg) return;
    const directive = msg.directive;
    if (!directive || !directive.id) return;
    const projectId = msg.projectId || directive.projectId;
    if (state.projectId && projectId && projectId !== state.projectId) return;
    if (!state.projectId && projectId) state.projectId = projectId;
    upsert(directive);
    if (state.panel && !state.panel.hidden) renderList();
  }

  function mountCampaign(projectId, campaignId) {
    const panel = document.getElementById('campaign-detail-panel');
    if (!panel || !projectId || isViewerRole()) return;
    const host = el('section', 'steer-campaign-mount');
    host.dataset.projectId = projectId;
    host.dataset.campaignId = campaignId || '';
    const btn = el('button', 'steer-primary', 'Steer this campaign');
    btn.type = 'button';
    btn.addEventListener('click', () => openPanel({
      projectId,
      campaignId: campaignId || null,
      scope: campaignId ? 'campaign' : 'project',
    }));
    host.append(btn);
    panel.append(host);
  }

  function init() {
    watchHeaderActions();
    document.addEventListener('click', event => {
      const btn = event.target.closest && event.target.closest('#btn-steer');
      if (!btn) return;
      openPanel({ projectId: activeProject(), scope: 'project' });
    });
    window.addEventListener('synapse:project-changed', () => ensureSteerControl());
  }

  window.SynapseSteering = {
    init,
    open: openPanel,
    close: closePanel,
    mountCampaign,
    onSteeringUpdated,
    ensureControl: ensureSteerControl,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
