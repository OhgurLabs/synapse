/**
 * Settings → Access Control (Users & API Keys).
 * DOM is built with createElement / textContent only. User-controlled strings
 * never enter innerHTML.
 */
const ROLE_CLASS = { admin: 'admin', operator: 'operator', reviewer: 'reviewer', viewer: 'viewer' };

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null || value === false) continue;
      if (key === 'text') node.textContent = String(value);
      else if (key === 'class') node.className = value;
      else node.setAttribute(key, String(value));
    }
  }
  for (const child of children || []) {
    if (child) node.append(child);
  }
  return node;
}

function authFetch(url, opts) {
  const fn = window.SynapseWebSocket?.authFetch;
  return fn ? fn(url, opts) : fetch(url, opts);
}

async function readJson(res) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || `HTTP ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

function badge(text, kind) {
  return el('span', { class: `ac-badge ${kind || ''}`, text });
}

function chips(items, kind) {
  const wrap = el('span', { class: 'ac-chips' });
  const list = items && items.length ? items : ['—'];
  for (const item of list) wrap.append(el('span', { class: `ac-chip ${kind || ''}`, text: item }));
  return wrap;
}

function overrideChips(record) {
  const allows = record.allowActions || [];
  const denies = record.denyActions || [];
  if (!allows.length && !denies.length) return chips(['role defaults']);
  const wrap = el('span', { class: 'ac-chips' });
  for (const action of allows) wrap.append(el('span', { class: 'ac-chip allow', text: `allow ${action}` }));
  for (const action of denies) wrap.append(el('span', { class: 'ac-chip deny', text: `deny ${action}` }));
  return wrap;
}

function scopeLabel(record) {
  if (Array.isArray(record.allowedProjects)) return record.allowedProjects.length ? record.allowedProjects : ['none'];
  if (record.scopedProjectId) return [record.scopedProjectId];
  return ['all'];
}

function fmtTime(value) {
  if (!value) return 'never';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function forbiddenNotice(container) {
  const notice = el('div', { class: 'settings-forbidden', role: 'status' });
  notice.append(
    el('strong', { text: 'Access Control is for administrators' }),
    el('span', { text: 'Your role can view and run work, but cannot manage users, roles or API keys. Ask an administrator for a change.' }),
  );
  container.replaceChildren(notice);
}

// Same admin test the server applies: the master credential is user
// 'default'; everyone else needs the admin role. Unknown → ask the server.
const sessionIsNonAdmin = () => {
  const auth = window.SynapseAuth;
  return !!auth?.userId && auth.userId !== 'default' && auth.userRole !== 'admin';
};

export function renderAccessControl(container, revealed) {
  if (!container) return;
  // A known non-admin gets one plain sentence and no request at all.
  if (sessionIsNonAdmin()) { forbiddenNotice(container); return; }
  container.replaceChildren(el('div', { class: 'settings-loading', text: 'Loading access control…' }));
  load(container, revealed).catch(err => {
    // An identity the server refuses gets the same sentence instead of a wall
    // of "Forbidden" rows. /api/users is requested first so this is one 403.
    if (err.status === 403) { forbiddenNotice(container); return; }
    container.replaceChildren(el('div', { class: 'ac-error', text: err.message || 'Failed to load access control' }));
  });
}

async function load(container, revealed) {
  const userRes = await authFetch('/api/users');
  if (!userRes.ok) await readJson(userRes); // throws with .status (403 → forbidden notice)
  const [permRes, keyRes, projectRes] = await Promise.all([
    authFetch('/api/access/permissions'),
    authFetch('/api/api-keys'),
    authFetch('/api/projects'),
  ]);
  const catalog = await readJson(permRes);
  const users = (await readJson(userRes)).users || [];
  const keys = (await readJson(keyRes)).keys || [];
  const projects = projectRes.ok ? await projectRes.json().catch(() => []) : [];
  const projectIds = Array.isArray(projects) ? projects.map(project => project.id).filter(Boolean) : [];
  paint(container, { catalog, users, keys, projectIds }, revealed);
}

function paint(container, state, revealed) {
  const root = el('div', { class: 'ac-panel' });
  root.append(el('div', { class: 'ac-head' }, [
    el('h2', { class: 'ac-title', text: 'Access Control (Users & API Keys)' }),
    el('p', { class: 'settings-hint', text: 'Unscoped administrators manage people and keys. Deny always wins. Project scope blocks every other project, including settings and key changes.' }),
  ]));
  const reveal = el('div');
  root.append(reveal);
  root.append(sectionUsers(state, () => renderAccessControl(container), reveal));
  root.append(sectionKeys(state, () => renderAccessControl(container), reveal));
  container.replaceChildren(root);
  root.querySelector('#ac-create-user')?.addEventListener('click', () => openEditor({
    mode: 'user-create', title: 'Create User', record: { role: 'operator', allowActions: [], denyActions: [], allowedProjects: null }, state, reload: () => renderAccessControl(container),
  }));
  root.querySelector('#ac-create-key')?.addEventListener('click', () => openEditor({
    mode: 'key-create', title: 'Create API Key', record: { role: 'operator', allowActions: [], denyActions: [], allowedProjects: null }, state, reload: (next) => renderAccessControl(container, next), revealHost: root,
  }));
  if (revealed?.key) showReveal(root, revealed.key, revealed.name || 'new key');
}

function sectionUsers(state, reload, reveal) {
  const body = el('div', { class: 'ac-scroll' });
  if (!state.users.length) body.append(el('div', { class: 'ac-empty', text: 'No users yet. Master password and token login still work.' }));
  else body.append(userTable(state, reload));
  return el('section', { class: 'ac-section' }, [
    el('div', { class: 'ac-toolbar' }, [
      el('h3', { text: 'Users' }),
      el('button', { class: 'ac-btn primary', type: 'button', text: 'Create User', id: 'ac-create-user' }),
    ]),
    body,
  ]);
}

function userTable(state, reload) {
  const table = el('table', { class: 'ac-table' });
  const head = el('tr');
  for (const label of ['User', 'Role', 'Projects', 'Overrides', 'Status', '']) head.append(el('th', { text: label }));
  table.append(el('thead', null, [head]));
  const tbody = el('tbody');
  for (const user of state.users) {
    const actions = el('div', { class: 'ac-actions' });
    actions.append(actionButton('Edit Permissions', () => openEditor({
      mode: 'user-edit', title: `Edit ${user.username}`, record: user, state, reload,
    })));
    actions.append(actionButton('Reset Password', () => openEditor({
      mode: 'reset-password', title: `Reset password for ${user.username}`, record: user, state, reload,
    })));
    actions.append(actionButton(user.disabled ? 'Enable' : 'Disable', () => patchUser(user, { disabled: !user.disabled }, reload)));
    actions.append(actionButton('Delete', () => removeUser(user, reload), 'danger'));
    const row = el('tr');
    row.append(cell('User', el('div', null, [
      el('span', { class: 'ac-name', text: user.displayName || user.username }),
      el('span', { class: 'ac-sub', text: user.username }),
    ])));
    row.append(cell('Role', badge(user.role, ROLE_CLASS[user.role] || 'viewer')));
    row.append(cell('Projects', chips(scopeLabel(user))));
    row.append(cell('Overrides', chips([
      `allow ${user.allowActions?.length || 0}`,
      `deny ${user.denyActions?.length || 0}`,
    ])));
    row.append(cell('Status', badge(user.disabled ? 'Disabled' : 'Active', user.disabled ? 'off' : 'ok')));
    row.append(cell('', actions));
    tbody.append(row);
  }
  table.append(tbody);
  return table;
}

function sectionKeys(state, reload, revealHost) {
  const body = el('div', { class: 'ac-scroll' });
  const active = state.keys.filter(key => !key.revokedAt);
  if (!active.length) body.append(el('div', { class: 'ac-empty', text: 'No active API keys.' }));
  else body.append(keyTable(active, state, reload, revealHost));
  const section = el('section', { class: 'ac-section' }, [
    el('div', { class: 'ac-toolbar' }, [
      el('h3', { text: 'API Keys' }),
      el('button', { class: 'ac-btn primary', type: 'button', text: 'Create API Key', id: 'ac-create-key' }),
    ]),
    body,
  ]);
  section.dataset.revealHost = '1';
  return section;
}

function keyTable(keys, state, reload, revealHost) {
  const table = el('table', { class: 'ac-table' });
  const head = el('tr');
  for (const label of ['Key', 'Role', 'Projects', 'Overrides', 'Expiry', 'Last used', '']) head.append(el('th', { text: label }));
  table.append(el('thead', null, [head]));
  const tbody = el('tbody');
  for (const key of keys) {
    const actions = el('div', { class: 'ac-actions' });
    actions.append(actionButton('Edit Permissions', () => openEditor({
      mode: 'key-edit', title: `Edit ${key.name}`, record: key, state, reload, revealHost,
    })));
    actions.append(actionButton('Revoke', () => revokeKey(key, reload), 'danger'));
    const row = el('tr');
    row.append(cell('Key', el('div', null, [
      el('span', { class: 'ac-name', text: key.name }),
      el('span', { class: 'ac-sub', text: `${key.prefix || 'syn_'}…` }),
    ])));
    row.append(cell('Role', badge(key.role, ROLE_CLASS[key.role] || 'viewer')));
    row.append(cell('Projects', chips(scopeLabel(key))));
    row.append(cell('Overrides', overrideChips(key)));
    row.append(cell('Expiry', el('span', { text: key.expiresAt ? fmtTime(key.expiresAt) : 'none' })));
    row.append(cell('Last used', el('span', { text: fmtTime(key.lastUsedAt) })));
    row.append(cell('', actions));
    tbody.append(row);
  }
  table.append(tbody);
  return table;
}

function cell(label, child) {
  const td = el('td', { 'data-label': label });
  td.append(child);
  return td;
}

function showActionError(err) {
  const host = document.querySelector('.ac-panel') || document.querySelector('#settings-panel-access');
  if (!host) return;
  host.querySelectorAll('.ac-toast').forEach(node => node.remove());
  const note = el('div', { class: 'ac-error ac-toast', text: err?.message || 'Action failed' });
  host.prepend(note);
}

function actionButton(text, onClick, kind) {
  const button = el('button', { class: `ac-btn ${kind || ''}`, type: 'button', text });
  button.addEventListener('click', () => {
    Promise.resolve().then(() => onClick()).catch(err => showActionError(err));
  });
  return button;
}

function roleDefaults(state, role) {
  return new Set((state.catalog.roles || []).find(item => item.id === role)?.actions || []);
}

function openEditor({ mode, title, record, state, reload, revealHost }) {
  const overlay = el('div', { class: 'ac-overlay', role: 'dialog', 'aria-modal': 'true' });
  const modal = el('div', { class: 'ac-modal' });
  modal.append(el('h3', { text: title }));
  const error = el('div', { class: 'ac-error' });
  error.hidden = true;
  const fields = {};
  if (mode === 'user-create' || mode === 'reset-password') {
    if (mode === 'user-create') fields.username = field(modal, 'Username', 'text', '');
    fields.password = field(modal, 'Password (12+ characters)', 'password', '');
    if (mode === 'user-create') fields.displayName = field(modal, 'Display name', 'text', '');
  }
  if (mode === 'key-create') {
    fields.name = field(modal, 'Key name', 'text', '');
    fields.description = field(modal, 'Description', 'text', '');
    fields.expiresAt = field(modal, 'Expires at (optional ISO)', 'text', '');
  }
  if (mode === 'key-edit') {
    fields.name = field(modal, 'Key name', 'text', record.name || '');
    fields.description = field(modal, 'Description', 'text', record.description || '');
    fields.expiresAt = field(modal, 'Expires at (optional ISO)', 'text', record.expiresAt || '');
  }
  if (mode !== 'reset-password') {
    fields.role = selectField(modal, 'Role preset', state.catalog.roles || [], record.role || 'operator');
    fields.projects = projectPicker(modal, state.projectIds, record);
    fields.matrix = matrix(modal, state, record, () => fields.role.value);
    fields.role.addEventListener('change', () => fields.matrix.refresh());
  }
  modal.append(error);
  const actions = el('div', { class: 'ac-modal-actions' });
  const cancel = el('button', { class: 'ac-btn', type: 'button', text: 'Cancel' });
  const save = el('button', { class: 'ac-btn primary', type: 'button', text: mode === 'key-create' ? 'Create API Key' : 'Save' });
  cancel.addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', event => { if (event.target === overlay) overlay.remove(); });
  save.addEventListener('click', async () => {
    save.disabled = true;
    error.hidden = true;
    try {
      await submitEditor({ mode, record, fields, reload, revealHost });
      overlay.remove();
    } catch (err) {
      error.hidden = false;
      error.textContent = err.message || 'Save failed';
      save.disabled = false;
    }
  });
  actions.append(cancel, save);
  modal.append(actions);
  overlay.append(modal);
  document.body.append(overlay);
  (modal.querySelector('input, select') || save).focus();
}

function field(parent, label, type, value) {
  const input = el('input', { class: 'pace-input', type, autocomplete: 'off' });
  input.value = value;
  const wrap = el('div', { class: 'ac-field' }, [el('label', { text: label }), input]);
  parent.append(wrap);
  return input;
}

function selectField(parent, label, roles, selected) {
  const select = el('select', { class: 'settings-select' });
  for (const role of roles) {
    const option = el('option', { value: role.id, text: role.label });
    if (role.id === selected) option.selected = true;
    select.append(option);
  }
  parent.append(el('div', { class: 'ac-field' }, [el('label', { text: label }), select]));
  return select;
}

function projectPicker(parent, projectIds, record) {
  const all = !Array.isArray(record.allowedProjects) && !record.scopedProjectId;
  const selected = new Set(Array.isArray(record.allowedProjects) ? record.allowedProjects : (record.scopedProjectId ? [record.scopedProjectId] : []));
  const box = el('div', { class: 'ac-projects' });
  const allInput = el('input', { type: 'checkbox' });
  allInput.checked = all;
  const allLabel = el('label', { class: 'ac-check' }, [allInput, document.createTextNode('All projects')]);
  box.append(allLabel);
  const inputs = [];
  for (const id of projectIds) {
    const input = el('input', { type: 'checkbox' });
    input.checked = selected.has(id);
    input.disabled = all;
    inputs.push({ id, input });
    box.append(el('label', { class: 'ac-check' }, [input, document.createTextNode(id)]));
  }
  allInput.addEventListener('change', () => {
    for (const item of inputs) item.input.disabled = allInput.checked;
  });
  parent.append(el('div', { class: 'ac-field' }, [el('label', { text: 'Project scope' }), box]));
  return {
    value() {
      if (allInput.checked) return null;
      return inputs.filter(item => item.input.checked).map(item => item.id);
    },
  };
}

function matrix(parent, state, record, roleValue) {
  const allow = new Set(record.allowActions || []);
  const deny = new Set(record.denyActions || []);
  const groups = el('div', { class: 'ac-grid' });
  const rows = [];
  for (const group of state.catalog.groups || []) {
    const block = el('div', { class: 'ac-group' }, [el('h4', { text: group.group })]);
    for (const action of group.actions || []) {
      const allowInput = el('input', { type: 'checkbox' });
      const denyInput = el('input', { type: 'checkbox' });
      allowInput.checked = allow.has(action.id);
      denyInput.checked = deny.has(action.id);
      allowInput.addEventListener('change', () => { if (allowInput.checked) denyInput.checked = false; });
      denyInput.addEventListener('change', () => { if (denyInput.checked) allowInput.checked = false; });
      const label = el('span', { class: 'ac-action' });
      label.append(document.createTextNode(action.label));
      const hit = el('span', { class: 'role-hit', text: '' });
      label.append(hit);
      block.append(el('div', { class: 'ac-row' }, [
        label,
        el('label', { class: 'ac-check' }, [allowInput, document.createTextNode('Allow')]),
        el('label', { class: 'ac-check' }, [denyInput, document.createTextNode('Deny')]),
      ]));
      rows.push({ id: action.id, adminOnly: action.adminOnly === true, allowInput, denyInput, hit });
    }
    groups.append(block);
  }
  function refresh() {
    const defaults = roleDefaults(state, roleValue());
    for (const row of rows) {
      row.hit.textContent = defaults.has(row.id) ? 'in role' : '';
      if (row.adminOnly && roleValue() !== 'admin') {
        row.allowInput.checked = false;
        row.allowInput.disabled = true;
      } else row.allowInput.disabled = false;
    }
  }
  refresh();
  parent.append(el('div', { class: 'ac-field' }, [
    el('span', { class: 'ac-matrix-label', text: 'Granular overrides' }),
    el('p', { class: 'ac-note', text: 'Unchecked means the role preset applies. Allow adds a grant. Deny always overrides the role and any allow.' }),
    groups,
  ]));
  return {
    refresh,
    allowActions: () => rows.filter(row => row.allowInput.checked).map(row => row.id),
    denyActions: () => rows.filter(row => row.denyInput.checked).map(row => row.id),
  };
}

async function submitEditor({ mode, record, fields, reload, revealHost }) {
  if (mode === 'reset-password') {
    await readJson(await authFetch(`/api/users/${encodeURIComponent(record.id)}/reset-password`, jsonBody({ password: fields.password.value })));
    reload();
    return;
  }
  const permissions = fields.matrix ? {
    role: fields.role.value,
    allowedProjects: fields.projects.value(),
    allowActions: fields.matrix.allowActions(),
    denyActions: fields.matrix.denyActions(),
  } : {};
  if (mode === 'user-create') {
    await readJson(await authFetch('/api/users', jsonBody({
      username: fields.username.value.trim(),
      password: fields.password.value,
      displayName: fields.displayName.value.trim(),
      ...permissions,
    })));
    reload();
    return;
  }
  if (mode === 'user-edit') {
    await readJson(await authFetch(`/api/users/${encodeURIComponent(record.id)}`, {
      ...jsonBody(permissions),
      method: 'PATCH',
    }));
    reload();
    return;
  }
  if (mode === 'key-create') {
    const created = await readJson(await authFetch('/api/api-keys', jsonBody({
      name: fields.name.value.trim(),
      description: fields.description.value.trim(),
      expiresAt: fields.expiresAt.value.trim() || null,
      ...permissions,
    })));
    reload({ key: created.key, name: fields.name.value.trim() });
    return;
  }
  await readJson(await authFetch(`/api/api-keys/${encodeURIComponent(record.id)}`, {
    ...jsonBody({
      label: fields.name.value.trim(),
      description: fields.description.value.trim(),
      expiresAt: fields.expiresAt.value.trim() || null,
      ...permissions,
    }),
    method: 'PATCH',
  }));
  reload();
}

function jsonBody(body) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function showReveal(revealHost, key, name) {
  const host = revealHost?.querySelector?.(':scope > div:nth-child(2)') || document.querySelector('.ac-panel > div:nth-child(2)');
  if (!host || !key) return;
  const input = el('input', { class: 'pace-input', type: 'text', readonly: 'readonly', 'aria-label': 'New API key' });
  input.value = key;
  const copy = el('button', { class: 'ac-btn primary', type: 'button', text: 'Copy key' });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(key);
      copy.textContent = 'Copied';
    } catch {
      input.focus();
      input.select();
      copy.textContent = 'Select and copy';
    }
  });
  const dismiss = el('button', { class: 'ac-btn', type: 'button', text: 'Dismiss' });
  const banner = el('div', { class: 'ac-reveal' }, [
    el('strong', { text: `API key “${name}” — shown once` }),
    el('p', { text: 'Copy it now. Synapse stores only a hash, and this value will not be shown again.' }),
    el('div', { class: 'ac-reveal-row' }, [input, copy, dismiss]),
  ]);
  dismiss.addEventListener('click', () => banner.remove());
  host.replaceChildren(banner);
}

async function patchUser(user, patch, reload) {
  if (!window.confirm(`${patch.disabled ? 'Disable' : 'Enable'} ${user.username}?`)) return;
  await readJson(await authFetch(`/api/users/${encodeURIComponent(user.id)}`, { ...jsonBody(patch), method: 'PATCH' }));
  reload();
}

async function removeUser(user, reload) {
  if (!window.confirm(`Delete user ${user.username}? This cannot be undone.`)) return;
  await readJson(await authFetch(`/api/users/${encodeURIComponent(user.id)}`, { method: 'DELETE' }));
  reload();
}

async function revokeKey(key, reload) {
  if (!window.confirm(`Revoke key ${key.name}? Harnesses using it lose access immediately.`)) return;
  await readJson(await authFetch(`/api/api-keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' }));
  reload();
}
