import { openMenu } from './popover.js';

export const LIFECYCLE_LABELS = {
  active: 'Active', tabled: 'Tabled', completed: 'Completed', abandoned: 'Abandoned', archived: 'Archived',
};

const newLayout = () => ({ revision: null, groups: [], placements: {}, runtime: {}, capabilities: {} });
let layout = newLayout();
let generation = 0;
let indexes = null;
let view = null;
let pendingFocus = null;
let principal = null;
let initialLocated = false;
let disclosure = {};
let dragging = null;
let target = null;
let hoverTimer = null;
let scrollFrame = null;
let scrollDirection = 0;
let painted = null;
const rows = new Map();
// Focus ("drill in") history: [{ key, label, project, scroll }]. The last entry is the
// tree's temporary root; Back pops it and puts the scroll position and keyboard focus back.
let focusStack = [];
const PHONE = 768;
const phone = () => window.innerWidth <= PHONE;

export async function settingsRequest(path, method = 'GET', body, headers = {}) {
  const fetch = window.SynapseWebSocket?.authFetch;
  if (!fetch) throw new Error('The connection is not ready');
  const response = await fetch(path, {
    method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'HTTP ' + response.status), { status: response.status, result });
  return result;
}

export function element(tag, options = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(options)) {
    if (key === 'text') node.textContent = value;
    else if (key === 'on') {
      for (const [event, listener] of Object.entries(value)) node.addEventListener(event, listener);
    } else if (value !== null && value !== false && value !== undefined) {
      node.setAttribute(key, value === true ? '' : value);
    }
  }
  node.append(...children.filter(child => child != null));
  return node;
}

/** append() that skips missing parts instead of printing "null". */
export const put = (host, ...nodes) => host.append(...nodes.filter(node => node != null && node !== '' && node !== false));

export const button = (text, click, attrs = {}) =>
  element('button', { type: 'button', class: 'pace-save-btn', ...attrs, text, on: { click } });

export const field = (text, control) => element('label', { class: 'v7-field' }, text, control);
export const option = (label, value) => element('option', { value, text: label });
export const newActionKey = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), part => part.toString(16).padStart(8, '0')).join('');

export function openControlDialog(title, content) {
  const dialog = element('dialog', { class: 'v7-dialog synapse-dialog', 'aria-label': title });
  const close = () => { if (dialog.open) dialog.close(); };
  dialog.append(
    element('div', { class: 'synapse-dialog-header' }, element('h2', { text: title })),
    element('div', { class: 'synapse-dialog-body' }, content),
    element('div', { class: 'synapse-dialog-footer modal-actions' }, button('Close', close, { class: 'btn-cancel' })),
  );
  dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  return close;
}

export function getLayout() { return layout; }
export function projectRuntime(id) { return layout.runtime?.[id] ?? null; }
export function projectState(project) {
  return projectRuntime(project.id)?.lifecycle?.state ?? (project.retired ? 'abandoned' : 'active');
}

export function isTreeNodeExpanded(key, defaultOpen = false) {
  return disclosure[key] ?? defaultOpen;
}

export function isProjectExpandedInTree(project, activeId) {
  if (!project?.id) return false;
  const projectKey = 'project:' + project.id;
  const focusedEntry = focusStack.length ? focusStack[focusStack.length - 1] : null;
  if (focusedEntry && (focusedEntry.key === projectKey || focusedEntry.project?.key === projectKey)) {
    return true;
  }
  const state = projectState(project);
  if (state !== 'active' && !isTreeNodeExpanded('state:' + state, false)) return false;
  if (!isTreeNodeExpanded(projectKey, project.id === activeId && state === 'active')) return false;
  // Folder groups only render active projects; non-active projects render
  // directly under state:<state> even if layout.placements kept a groupId.
  if (state === 'active' && layout.revision) {
    const { parentByNode } = getIndexes();
    let parent = parentByNode.get(projectKey);
    while (parent) {
      const groupKey = 'group:' + parent;
      if (!isTreeNodeExpanded(groupKey, false)) return false;
      parent = parentByNode.get(groupKey);
    }
  }
  return true;
}

export function setProjectTreePrincipal(id) {
  const nextPrincipal = id || 'default';
  if (principal === nextPrincipal) return;
  principal = nextPrincipal;
  generation++;
  layout = newLayout();
  indexes = null;
  initialLocated = false;
  disclosure = {};
  focusStack = [];
  try {
    const saved = JSON.parse(localStorage.getItem('synapse:project-tree:' + principal));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) disclosure = saved;
  } catch {}
  try {
    const saved = JSON.parse(localStorage.getItem('synapse:project-tree-focus:' + principal));
    if (Array.isArray(saved)) focusStack = saved.filter(entry => typeof entry?.key === 'string');
  } catch {}
}

export async function refreshProjectTree() {
  const request = ++generation;
  const next = await settingsRequest('/api/project-tree?include=runtime');
  if (request !== generation) return layout;
  if (next.revision !== layout.revision || Boolean(next.capabilities?.canEdit) !== Boolean(layout.capabilities?.canEdit)) indexes = null;
  layout = next;
  if (!initialLocated) {
    initialLocated = true;
    if (window.SynapseInput?.activeProject) locateTreeProject(window.SynapseInput.activeProject);
  }
  view?.render();
  return layout;
}

export function locateTreeProject(projectId, { force = false } = {}) {
  if (!projectId) return;
  const project = window.SynapseInput?.projects.find(entry => entry.id === projectId);
  const state = project ? projectState(project) : 'active';
  if (!force && state !== 'active') return;
  const { parentByNode } = getIndexes();
  let parent = parentByNode.get('project:' + projectId);
  while (parent) {
    const groupKey = 'group:' + parent;
    if (force || !Object.hasOwn(disclosure, groupKey)) setExpanded(groupKey, true);
    parent = parentByNode.get(groupKey);
  }
  if (state !== 'active' && force) setExpanded('state:' + state, true);
  const projectKey = 'project:' + projectId;
  if (force || !Object.hasOwn(disclosure, projectKey)) setExpanded(projectKey, true);
}

function saveFocus() {
  if (principal == null) return;
  try { localStorage.setItem('synapse:project-tree-focus:' + principal, JSON.stringify(focusStack)); } catch {}
}

const itemFor = key => document.querySelector('#project-tree [data-tree-key="' + CSS.escape(key) + '"]');

/** Make one node the tree's temporary root. */
export function focusNode(key, label, project = null) {
  if (focusStack.at(-1)?.key === key) return;
  const tree = document.getElementById('project-tree');
  focusStack.push({ key, label, project, scroll: tree.scrollTop });
  saveFocus();
  view?.render();
  tree.scrollTop = 0;
  itemFor(key)?.focus({ preventScroll: true });
  report('Focused on ' + label);
}

/** Leave focus down to `depth` entries (default: one step back). */
export function focusBack(depth = focusStack.length - 1) {
  const left = focusStack[depth];
  if (!left) return;
  focusStack.length = depth;
  saveFocus();
  view?.render();
  document.getElementById('project-tree').scrollTop = left.scroll;
  itemFor(left.key)?.focus({ preventScroll: true });
  report(depth ? 'Back to ' + focusStack[depth - 1].label : 'Back to the whole workspace');
}

function renderFocusBar(focus) {
  const bar = document.getElementById('tree-focus-bar');
  if (!bar) return;
  const crumbs = focusStack.map((entry, index) => ({ label: entry.label, go: () => focusBack(index + 1) }));
  // A campaign opened straight from the workspace still names its project.
  if (focus?.project && !focusStack.some(entry => entry.key === focus.project.key)) {
    crumbs.splice(-1, 0, { label: focus.project.label, go: () => {
      focusStack.splice(-1, 1, { ...focus.project, project: null, scroll: focus.scroll });
      saveFocus();
      view.render();
      itemFor(focus.project.key)?.focus();
    } });
  }
  const fingerprint = JSON.stringify(focus ? crumbs.map(crumb => crumb.label) : null);
  if (bar.dataset.fingerprint === fingerprint) return;
  bar.dataset.fingerprint = fingerprint;
  bar.hidden = !focus;
  if (!focus) return bar.replaceChildren();
  bar.replaceChildren(
    button('‹ Back', () => focusBack(), { class: 'tree-back' }),
    element('span', { class: 'tree-crumbs' }, button('Workspace', () => focusBack(0), { class: 'tree-crumb' }),
      ...crumbs.flatMap((crumb, index) => [element('span', { 'aria-hidden': 'true', text: '›' }),
        index === crumbs.length - 1 ? element('span', { class: 'tree-crumb is-current', 'aria-current': 'location', title: crumb.label, text: crumb.label })
          : button(crumb.label, crumb.go, { class: 'tree-crumb', title: crumb.label })])),
  );
}

export function setExpanded(key, expanded) {
  disclosure[key] = expanded;
  if (principal == null) return;
  try { localStorage.setItem('synapse:project-tree:' + principal, JSON.stringify(disclosure)); } catch {}
}

function getIndexes() {
  if (indexes) return indexes;
  const byId = new Map(layout.groups.map(group => [group.id, group]));
  const byParent = new Map();
  const parentByNode = new Map();
  const insert = (parent, node) => {
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(node);
    parentByNode.set(node.type + ':' + node.id, parent);
  };
  for (const group of layout.groups) insert(group.parentGroupId, { type: 'group', ...group });
  for (const [id, place] of Object.entries(layout.placements)) insert(place.groupId, { type: 'project', id, ...place });
  for (const nodes of byParent.values()) nodes.sort((a, b) => a.sortOrder - b.sortOrder);
  const paths = new Map();
  const pathFor = group => {
    if (!group) return '';
    if (!paths.has(group.id)) paths.set(group.id, [pathFor(byId.get(group.parentGroupId)), group.name].filter(Boolean).join(' / '));
    return paths.get(group.id);
  };
  for (const group of layout.groups) pathFor(group);
  indexes = { byParent, parentByNode, byId, paths };
  return indexes;
}

function report(message, error = false) {
  const status = document.getElementById('project-tree-status');
  if (status) status.textContent = message;
  if (error) window.SynapseMessages?.showToast?.(message, 'error');
}

export async function editLayout(path, method, data, { focus = null, announce = 'Project layout saved' } = {}) {
  try {
    const result = await settingsRequest(path, method, { ...data, expectedRevision: layout.revision });
    if (result.group?.id) setExpanded('group:' + result.group.id, true);
    if (data.parentGroupId) {
      let parent = data.parentGroupId;
      while (parent) {
        setExpanded('group:' + parent, true);
        parent = getIndexes().parentByNode.get('group:' + parent);
      }
    }
    pendingFocus = focus;
    await refreshProjectTree();
    report(announce);
    return result;
  } catch (error) {
    if (error.result?.code === 'STALE_LAYOUT') {
      await refreshProjectTree().catch(() => {});
      report('The layout changed. Review the new order and retry.', true);
    } else report(error.message, true);
    throw error;
  }
}

export function folderSelect(value = '', excluded = null) {
  const { paths, byId } = getIndexes();
  const select = element('select', {}, option('Projects root', ''));
  for (const [id, path] of paths) {
    let node = id;
    while (node && node !== excluded) node = byId.get(node)?.parentGroupId;
    if (!excluded || node !== excluded) select.append(option(path, id));
  }
  select.value = value ?? '';
  return select;
}

export function openFolderEditor(group = null, parentId = null, onSave = null) {
  const name = element('input', { required: true, maxlength: 100, value: group?.name ?? '' });
  const parent = folderSelect(parentId);
  const form = element('form', {}, field('Folder name', name),
    ...(!group ? [field('Parent folder', parent)] : []), element('button', { class: 'pace-save-btn', text: 'Save folder' }));
  const close = openControlDialog(group ? 'Rename folder' : 'New folder', form);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      await editLayout(group ? '/api/project-groups/' + encodeURIComponent(group.id) : '/api/project-groups',
        group ? 'PATCH' : 'POST', { name: name.value, ...(!group ? { parentGroupId: parent.value || null } : {}) });
      close();
      onSave?.();
    } catch { /* Keep the form open for correction. */ }
  });
}

function nodeData(node, parentGroupId, position = null, anchor = null) {
  return { nodeType: node.type, nodeId: node.id, parentGroupId,
    ...(position ? { [position]: { nodeType: anchor.type, nodeId: anchor.id } } : {}) };
}

function moveNode(node, parent, position = null, anchor = null) {
  return editLayout('/api/project-tree/move', 'POST', nodeData(node, parent, position, anchor),
    { focus: node.type + ':' + node.id, announce: 'Moved ' + (node.name || node.id) });
}

export function openMoveDialog(node, onSave = null) {
  const { byParent, parentByNode } = getIndexes();
  const parent = folderSelect(parentByNode.get(node.type + ':' + node.id), node.type === 'group' ? node.id : null);
  const position = element('select');
  const choices = new Map();
  const update = () => {
    choices.clear();
    position.replaceChildren(option('End of folder', ''));
    for (const anchor of byParent.get(parent.value || null) ?? []) {
      if (anchor.type === node.type && anchor.id === node.id) continue;
      const label = anchor.name || window.SynapseInput?.projects.find(project => project.id === anchor.id)?.displayName || anchor.id;
      for (const side of ['before', 'after']) {
        const key = side + ':' + anchor.type + ':' + anchor.id;
        choices.set(key, { side, anchor });
        position.append(option(side === 'before' ? 'Before ' + label : 'After ' + label, key));
      }
    }
    if (position.options.length > 1) {
      const first = position.options[1].value;
      position.prepend(option('Start of folder', first));
    }
    position.value = '';
  };
  update();
  parent.addEventListener('change', update);
  const form = element('form', {}, field('Destination', parent), field('Position', position),
    element('button', { class: 'pace-save-btn', text: 'Move' }));
  const close = openControlDialog('Move ' + (node.name || node.id), form);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const selection = choices.get(position.value);
    try {
      await moveNode(node, parent.value || null, selection?.side, selection?.anchor);
      close();
      const item = document.querySelector('[data-tree-key="' + CSS.escape(node.type + ':' + node.id) + '"]');
      if (item?.isConnected) item.focus();
      onSave?.();
    } catch { /* Keep the form open for correction. */ }
  });
}

function clearPaint() {
  painted?.classList.remove('drop-before', 'drop-after', 'drop-into');
  painted = null;
  clearTimeout(hoverTimer);
  hoverTimer = null;
}

function stopDrag() {
  clearPaint();
  dragging = null;
  target = null;
  if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
  scrollFrame = null;
  scrollDirection = 0;
  document.getElementById('project-tree')?.classList.remove('project-tree-dragging');
}

function autoScroll(clientY) {
  const scroller = document.getElementById('project-tree');
  if (!scroller) return;
  const bounds = scroller.getBoundingClientRect();
  scrollDirection = clientY < bounds.top + 38 ? -1 : clientY > bounds.bottom - 38 ? 1 : 0;
  if (!scrollDirection && scrollFrame !== null) {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = null;
  }
  if (!scrollDirection || scrollFrame !== null) return;
  const frame = () => {
    scroller.scrollTop += scrollDirection * 8;
    scrollFrame = requestAnimationFrame(frame);
  };
  scrollFrame = requestAnimationFrame(frame);
}

function acceptDrop(event) {
  event.preventDefault();
  event.stopPropagation();
  const source = dragging;
  const destination = target;
  stopDrag();
  if (source && destination) moveNode(source, destination.parent, destination.side, destination.anchor).catch(() => {});
}

function attachDrop(row, node, parent, key) {
  row.addEventListener('dragover', event => {
    if (!dragging || key === dragging.type + ':' + dragging.id) return;
    event.preventDefault();
    event.stopPropagation();
    autoScroll(event.clientY);
    const rect = row.getBoundingClientRect();
    const fraction = (event.clientY - rect.top) / rect.height;
    const side = node.type === 'group' && fraction >= 0.25 && fraction <= 0.75 ? 'into' : fraction < 0.5 ? 'before' : 'after';
    if (painted === row && row.classList.contains('drop-' + side)) return;
    clearPaint();
    painted = row;
    row.classList.add('drop-' + side);
    target = side === 'into' ? { parent: node.id } : { parent, side, anchor: node };
    if (side === 'into' && !disclosure[key]) {
      hoverTimer = setTimeout(() => { setExpanded(key, true); view?.render(); }, 500);
    }
  });
  row.addEventListener('dragleave', event => {
    if (painted === row && !row.contains(event.relatedTarget)) { clearPaint(); target = null; }
  });
  row.addEventListener('drop', acceptDrop);
}

function reorder(container, children) {
  let cursor = container.firstElementChild;
  for (const child of children) {
    if (child === cursor) cursor = cursor.nextElementSibling;
    else container.insertBefore(child, cursor);
  }
  while (cursor) {
    const next = cursor.nextElementSibling;
    cursor.remove();
    cursor = next;
  }
}

const isOpen = spec => disclosure[spec.key] ?? spec.open ?? false;

/** Specs whose label matches, plus the branches leading to them (forced open). */
function filterSpecs(specs, query) {
  const out = [];
  for (const spec of specs) {
    if (spec.kind === 'note') continue;
    const children = spec.expandable ? filterSpecs(spec.children(), query) : [];
    if (children.length) out.push({ ...spec, forced: true, children: () => children });
    else if (String(spec.label).toLowerCase().includes(query)) out.push(spec);
  }
  return out;
}

/** What the row's ⋯ button, Shift+F10 and the Menu key open. */
function openRowMenu({ item, spec, root, movable }) {
  const items = [...(spec.actions?.() ?? [])];
  if (spec.focusable && !root) items.push({ label: 'Focus', run: () => focusNode(spec.key, spec.label, spec.project) });
  if (movable) items.push({ label: 'Move to…', run: () => openMoveDialog({ ...spec.place, name: spec.label }) });
  if (items.length) openMenu({ label: 'Actions for ' + spec.label, items, anchor: item.firstElementChild, returnFocus: () => item.isConnected && item.focus() });
}

function createRecord(key) {
  const record = {
    item: element('div', { role: 'treeitem', tabindex: -1, 'data-tree-key': key, class: 'sidebar-section v7-tree-item' }),
    body: element('div', { role: 'group' }),
  };
  const { item } = record;
  // sidebar.js drives these from the keyboard; the row below drives them from the pointer.
  record.toggle = () => {
    const { spec, open, root } = record;
    if (!spec.expandable || root) return;
    // Phone: one level at a time, with Back, instead of a deep indented list.
    if (!open && spec.focusable && phone()) focusNode(key, spec.label, spec.project);
    else { setExpanded(key, !open); view.render(); }
  };
  item.treeToggle = record.toggle;
  item.treeActivate = () => (record.spec.activate ? record.spec.activate() : record.toggle());
  item.onkeydown = event => {
    if (event.target !== item) return;
    if (event.key === 'Escape' && focusStack.length) focusBack();
    else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openRowMenu(record);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return record;
}

function buildRow(record, tree) {
  const { spec, item, body, open, root, movable } = record;
  const { key, place } = spec;
  const main = element('div', { class: 'tree-main', id: 'tree-label-' + key });
  const row = element('div', { class: 'sidebar-project v7-tree-row kind-' + spec.kind + (spec.className ? ' ' + spec.className : '') });
  spec.paint(main);
  if (spec.expandable && !root) {
    row.append(element('button', { type: 'button', class: 'arrow' + (open ? '' : ' collapsed'), tabindex: -1, 'aria-label': (open ? 'Collapse ' : 'Expand ') + spec.label,
      on: { click: event => { event.stopPropagation(); item.focus({ preventScroll: true }); record.toggle(); } } }, element('span', { 'aria-hidden': 'true', text: '▾' })));
  } else if (!root) row.append(element('span', { class: 'arrow-space', 'aria-hidden': 'true' }));
  row.append(main);
  if (movable) {
    const handle = button('⋮⋮', event => { event.stopPropagation(); openMoveDialog({ ...place, name: spec.label }); },
      { class: 'project-drag-handle', draggable: 'true', tabindex: -1, 'aria-label': 'Move ' + spec.label, title: 'Drag or open Move to…' });
    handle.addEventListener('dragstart', event => {
      dragging = { ...place, name: spec.label };
      event.dataTransfer.setData('text/plain', key);
      event.dataTransfer.effectAllowed = 'move';
      tree.classList.add('project-tree-dragging');
    });
    handle.addEventListener('dragend', stopDrag);
    row.append(handle);
    attachDrop(row, place, place.parent, key);
  }
  if (spec.actions || (spec.focusable && !root) || movable) {
    row.append(element('button', { type: 'button', class: 'tree-menu-btn', tabindex: -1, 'aria-haspopup': 'menu', 'aria-label': 'Actions for ' + spec.label,
      on: { click: event => { event.stopPropagation(); openRowMenu(record); } } }, element('span', { 'aria-hidden': 'true', text: '⋯' })));
  }
  row.classList.toggle('is-selected', spec.selected === true);
  row.classList.toggle('is-inert', !spec.activate && !spec.expandable);
  row.addEventListener('click', () => {
    item.focus({ preventScroll: true });
    item.treeActivate();
  });
  body.className = 'tree-children' + (spec.kind === 'folder' || spec.kind === 'state' ? ' project-folder-children' : spec.kind === 'project' ? ' sidebar-channels' : '');
  item.setAttribute('aria-labelledby', main.id);
  if (spec.expandable) item.setAttribute('aria-expanded', String(open)); else item.removeAttribute('aria-expanded');
  if (spec.current) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
  for (const [name, value] of Object.entries(spec.dataset ?? {})) item.dataset[name] = value;
  if (item.firstElementChild && item.firstElementChild !== body) item.firstElementChild.replaceWith(row);
  else item.prepend(row);
}

/**
 * Paint the whole tree into its one scrollport.
 *
 * `projectSpec(project)` returns the row spec of a project (shape documented in
 * workspace-branch.js) with `attention` for the filter and folder rollups.
 */
export function renderProjectTree({ projects, projectSpec, attentionOf, renderContext }) {
  const tree = document.getElementById('project-tree');
  if (!tree) return;
  view = { render: () => window.SynapseInput.renderSidebar() };
  const search = document.getElementById('project-search');
  const filter = document.getElementById('project-status-filter');
  if (!tree.dataset.initialized) {
    tree.dataset.initialized = 'true';
    search?.addEventListener('input', view.render);
    filter?.addEventListener('change', view.render);
    document.getElementById('project-new-folder')?.addEventListener('click', () => openFolderEditor());
    document.getElementById('project-new-project')?.addEventListener('click', () => window.openModal?.('modal-project'));
  }
  const canEdit = layout.capabilities?.canEdit === true;
  const query = search?.value.trim().toLowerCase() ?? '';
  const wanted = filter?.value ?? '';
  const editable = canEdit && !query && !wanted;
  const add = document.getElementById('btn-tree-add');
  if (add) add.hidden = !canEdit;
  const { byParent, byId, paths, parentByNode } = getIndexes();
  const byProject = new Map(projects.map(project => [project.id, project]));
  const focused = document.activeElement?.closest('[data-tree-key]')?.dataset.treeKey;
  const kept = new Set();

  // Project specs that survive the search and the filter, with matching branches forced open.
  const visible = new Map();
  for (const project of projects) {
    let spec = projectSpec(project);
    if (wanted && (wanted === 'attention' ? !spec.attention : projectState(project) !== wanted)) continue;
    if (query) {
      const path = paths.get(parentByNode.get('project:' + project.id)) ?? '';
      const named = [project.displayName, project.id, path].some(value => value?.toLowerCase().includes(query));
      const children = filterSpecs(spec.children(), query);
      if (children.length) spec = { ...spec, forced: true, children: () => children };
      else if (!named) continue;
    }
    visible.set(project.id, spec);
  }
  const active = id => visible.has(id) && projectState(byProject.get(id)) === 'active';
  const visibleFolders = new Set();
  for (const id of visible.keys()) {
    if (!active(id)) continue;
    let parent = parentByNode.get('project:' + id);
    while (parent) { visibleFolders.add(parent); parent = parentByNode.get('group:' + parent); }
  }

  const projectNode = (id, parent, canonical) => ({ ...visible.get(id), place: { type: 'project', id, parent, canonical } });
  const inFolder = id => (byParent.get(id) ?? []).flatMap(child => (child.type === 'project' ? [child.id] : inFolder(child.id)));
  function folderSpec(group, parent) {
    const attention = attentionOf(inFolder(group.id).filter(id => active(id)));
    return {
      key: 'group:' + group.id, kind: 'folder', label: group.name, fp: [attention], expandable: true, focusable: true,
      forced: Boolean(query || wanted), dataset: { attention: String(attention) }, place: { type: 'group', id: group.id, parent, canonical: true },
      paint: row => put(row, element('span', { class: 'project-node-label', text: group.name }), attentionPill(attention)),
      actions: canEdit ? () => [{ label: 'Rename folder', run: () => openFolderEditor(group) }] : null,
      children: () => nodesIn(group.id),
    };
  }
  const nodesIn = parent => (byParent.get(parent) ?? []).flatMap(node => {
    if (node.type === 'project') return active(node.id) ? [projectNode(node.id, parent, true)] : [];
    return visibleFolders.has(node.id) ? [folderSpec(node, parent)] : [];
  });

  function mount(spec, level) {
    const { key, place } = spec;
    const root = focus?.key === key;
    // On a phone a project or campaign only opens by focusing it, never inline.
    const open = Boolean(spec.expandable && (root || spec.forced || (isOpen(spec) && !(phone() && spec.focusable))));
    const movable = editable && place?.canonical === true;
    const fingerprint = JSON.stringify([spec.kind, spec.label, spec.fp, spec.dataset, spec.className, spec.selected, spec.current, open, root, movable, place?.parent, Boolean(spec.actions), Boolean(spec.activate)]);
    let record = rows.get(key);
    if (!record) rows.set(key, record = createRecord(key));
    Object.assign(record, { spec, open, root, movable });
    record.item.setAttribute('aria-level', level);
    if (record.fingerprint !== fingerprint) {
      record.fingerprint = fingerprint;
      buildRow(record, tree);
    }
    kept.add(key);
    const children = open ? spec.children() : [];
    if (children.length) {
      reorder(record.body, children.map(child => mount(child, level + 1)));
      if (!record.body.isConnected || record.body.parentElement !== record.item) record.item.append(record.body);
    } else record.body.remove();
    // Lazy branches load when they open and again when their summary moves on.
    const wantsLoad = open && spec.onExpand ? JSON.stringify(spec.fp) : null;
    if (wantsLoad && record.loadedFor !== wantsLoad) queueMicrotask(spec.onExpand);
    record.loadedFor = wantsLoad;
    return record.item;
  }

  // ── Roots: the focused node, or the whole workspace ──
  let focus = null;
  let roots = [];
  if (!query && !wanted) {
    while (focusStack.length) {
      focus = focusStack.at(-1);
      const projectId = (focus.project?.key ?? focus.key).replace(/^project:/, '');
      const spec = focus.key.startsWith('group:') ? byId.has(focus.key.slice(6)) && visibleFolders.has(focus.key.slice(6)) && folderSpec(byId.get(focus.key.slice(6)), null)
        : focus.key.startsWith('project:') ? visible.get(projectId)
          : visible.get(projectId)?.children().find(child => child.key === focus.key);
      if (spec) { roots = [{ ...spec, place: null }]; break; }
      // Still loading is not the same as gone.
      if (!projects.length || (focus.project && visible.has(projectId) && !visible.get(projectId).loaded) || (focus.key.startsWith('group:') && !layout.revision)) break;
      report(focus.label + ' is no longer available');
      focusStack.pop();
      saveFocus();
      focus = null;
    }
  }
  renderFocusBar(focus);
  if (!focus) {
    roots = nodesIn(null);
    for (const project of projects) {
      if (active(project.id) && !Object.hasOwn(layout.placements, project.id)) roots.push(projectNode(project.id, null, false));
    }
    for (const [state, label] of Object.entries(LIFECYCLE_LABELS)) {
      if (state === 'active') continue;
      const items = projects.filter(project => visible.has(project.id) && projectState(project) === state);
      if (!items.length) continue;
      roots.push({ key: 'state:' + state, kind: 'state', label, fp: [items.length], expandable: true, forced: Boolean(query || wanted),
        paint: row => row.append(element('span', { class: 'project-node-label', text: `${label} (${items.length})` })),
        children: () => items.map(project => projectNode(project.id, null, false)) });
    }
  }
  const items = roots.map(spec => mount(spec, 1));
  const empty = document.getElementById('project-tree-empty');
  if (empty) {
    empty.hidden = items.length > 0;
    empty.textContent = query ? `Nothing matches “${search.value.trim()}”.` : wanted === 'attention' ? 'Nothing needs a decision.' : wanted ? 'No projects in this state.'
      : focus ? 'Loading…' : 'No projects yet.';
  }
  if (editable && !focus) {
    const end = tree.querySelector('.project-root-drop') ?? element('div', { class: 'project-root-drop', text: 'Move to end of Projects' });
    end.ondragover = event => {
      if (!dragging) return;
      event.preventDefault();
      clearPaint();
      target = { parent: null };
      autoScroll(event.clientY);
    };
    end.ondrop = acceptDrop;
    end.ondragleave = () => { if (target?.parent === null && !target.anchor) target = null; };
    items.push(end);
  }
  reorder(tree, items);
  for (const key of rows.keys()) if (!kept.has(key)) rows.delete(key);
  const focusKey = pendingFocus ?? focused;
  if (focusKey) {
    const item = itemFor(focusKey);
    if (item && document.activeElement !== item && (pendingFocus || document.activeElement === document.body)) item.focus({ preventScroll: true });
  }
  pendingFocus = null;
  renderContext?.();
}

/** Count of open decisions. The text says so too: colour is never the only cue. */
export function attentionPill(count) {
  return count ? element('span', { class: 'tree-attention', title: `${count} need${count === 1 ? 's' : ''} a decision` }, ` ${count} `, element('span', { class: 'sr-only', text: 'need a decision' })) : null;
}
