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
let disclosure = {};
let dragging = null;
let target = null;
let hoverTimer = null;
let scrollFrame = null;
let scrollDirection = 0;
let painted = null;
const rows = new Map();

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

export function setProjectTreePrincipal(id) {
  if (principal === id) return;
  principal = id;
  generation++;
  layout = newLayout();
  indexes = null;
  disclosure = {};
  try { disclosure = JSON.parse(localStorage.getItem('synapse:project-tree:' + id)) ?? {}; } catch {}
}

export async function refreshProjectTree() {
  const request = ++generation;
  const next = await settingsRequest('/api/project-tree?include=runtime');
  if (request !== generation) return layout;
  if (next.revision !== layout.revision || Boolean(next.capabilities?.canEdit) !== Boolean(layout.capabilities?.canEdit)) indexes = null;
  const initial = !layout.runtime || !Object.keys(layout.runtime).length;
  layout = next;
  if (initial && window.SynapseInput?.activeProject) locateTreeProject(window.SynapseInput.activeProject);
  view?.render();
  return layout;
}

export function locateTreeProject(projectId) {
  const { parentByNode } = getIndexes();
  let parent = parentByNode.get('project:' + projectId);
  while (parent) {
    setExpanded('group:' + parent, true);
    parent = parentByNode.get('group:' + parent);
  }
  const project = window.SynapseInput?.projects.find(entry => entry.id === projectId);
  const state = project ? projectState(project) : 'active';
  if (state !== 'active') setExpanded('state:' + state, true);
  setExpanded('project:' + projectId, true);
}

export function setExpanded(key, expanded) {
  disclosure[key] = expanded;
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
  const scroller = document.getElementById('sidebar');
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

export function renderProjectTree({ projects, activeProject, activeChannel, renderProject, renderContext }) {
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
  const lifecycle = filter?.value ?? '';
  const editable = canEdit && !query && !lifecycle;
  for (const id of ['project-new-folder', 'project-new-project']) {
    const control = document.getElementById(id);
    if (control) control.hidden = !canEdit;
  }
  const { byParent, paths, parentByNode } = getIndexes();
  const byProject = new Map(projects.map(project => [project.id, project]));
  const focused = document.activeElement?.closest('[data-tree-key]')?.dataset.treeKey;
  const kept = new Set();
  const matches = project => {
    if (lifecycle && projectState(project) !== lifecycle) return false;
    const path = paths.get(parentByNode.get('project:' + project.id)) ?? '';
    return !query || [project.displayName, project.id, path].some(value => value?.toLowerCase().includes(query));
  };
  const visibleProjects = new Set(projects.filter(matches).map(project => project.id));
  const visibleFolders = new Set();
  if (query || lifecycle) {
    for (const id of visibleProjects) {
      let parent = parentByNode.get('project:' + id);
      while (parent) { visibleFolders.add(parent); parent = parentByNode.get('group:' + parent); }
    }
  }

  function visit(node, level, parent, canonical) {
    const key = node.type + ':' + node.id;
    const project = node.type === 'project' ? byProject.get(node.id) : null;
    const status = project ? projectState(project) : null;
    const runtime = project ? projectRuntime(project.id) : null;
    const expanded = Boolean(query || lifecycle) || (disclosure[key] ?? (project?.id === activeProject));
    const label = project ? project.displayName || project.id : node.name;
    const fingerprint = JSON.stringify([label, level, parent, project, expanded, runtime, canonical, editable, canEdit, activeProject === node.id, activeProject === node.id ? activeChannel : null, query]);
    let record = rows.get(key);
    if (!record || record.fingerprint !== fingerprint) {
      const item = record?.item ?? element('div', { role: 'treeitem', tabindex: -1, 'data-tree-key': key });
      const row = element('div', { class: 'sidebar-project v7-tree-row' });
      const name = element('span', { class: 'project-node-label', text: label, id: 'tree-label-' + key });
      const body = element('div', { role: 'group', class: project ? 'sidebar-channels' : 'project-folder-children' });
      item.className = 'sidebar-section v7-tree-item';
      item.setAttribute('aria-labelledby', name.id);
      item.setAttribute('aria-level', level);
      item.setAttribute('aria-expanded', String(expanded));
      const toggle = () => { setExpanded(key, !expanded); view.render(); };
      item.onkeydown = event => {
        if (event.target !== item) return;
        if (editable && canonical && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
          event.preventDefault();
          openMoveDialog({ ...node, name: label });
        }
      };
      row.addEventListener('click', () => {
        item.focus({ preventScroll: true });
        toggle();
      });
      item.treeToggle = toggle;
      row.append(element('span', { class: 'arrow' + (expanded ? '' : ' collapsed'), 'aria-hidden': 'true', text: '▾' }), name);
      if (editable && canonical) {
        const handle = button('⋮⋮', event => { event.stopPropagation(); openMoveDialog({ ...node, name: label }); },
          { class: 'project-drag-handle', draggable: 'true', tabindex: -1, 'aria-label': 'Move ' + label, title: 'Drag or open Move to…' });
        handle.addEventListener('dragstart', event => {
          dragging = { ...node, name: label };
          event.dataTransfer.setData('text/plain', key);
          event.dataTransfer.effectAllowed = 'move';
          tree.classList.add('project-tree-dragging');
        });
        handle.addEventListener('dragend', stopDrag);
        row.append(handle);
        attachDrop(row, node, parent, key);
      }
      if (project) {
        item.dataset.project = project.id;
        renderProject({ project, row, body, status, runtime, expanded, level, matchedPath: query ? paths.get(parentByNode.get(key)) : null, canEdit });
      }
      item.replaceChildren(row, ...(expanded ? [body] : []));
      record = { item, body, fingerprint };
      rows.set(key, record);
    }
    kept.add(key);
    if (!project && expanded) {
      const children = (byParent.get(node.id) ?? []).filter(child => child.type === 'group'
        ? (!query && !lifecycle) || visibleFolders.has(child.id)
        : visibleProjects.has(child.id) && projectState(byProject.get(child.id)) === 'active');
      reorder(record.body, children.map(child => visit(child, level + 1, node.id, canonical)));
    }
    return record.item;
  }

  const root = [];
  for (const node of byParent.get(null) ?? []) {
    if (node.type === 'project' ? visibleProjects.has(node.id) && projectState(byProject.get(node.id)) === 'active'
      : (!query && !lifecycle) || visibleFolders.has(node.id)) root.push(visit(node, 1, null, true));
  }
  for (const project of projects) {
    if (visibleProjects.has(project.id) && projectState(project) === 'active' && !Object.hasOwn(layout.placements, project.id)) {
      root.push(visit({ type: 'project', id: project.id }, 1, null, false));
    }
  }
  for (const [state, label] of Object.entries(LIFECYCLE_LABELS)) {
    if (state === 'active') continue;
    const items = projects.filter(project => visibleProjects.has(project.id) && projectState(project) === state);
    if (!items.length) continue;
    const item = visit({ type: 'state', id: state, name: label }, 1, null, false);
    const record = rows.get('state:' + state);
    if (item.getAttribute('aria-expanded') === 'true') {
      reorder(record.body, items.map(project => visit({ type: 'project', id: project.id }, 2, null, false)));
    }
    root.push(item);
  }
  if (editable) {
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
    root.push(end);
  }
  reorder(tree, root);
  for (const key of rows.keys()) if (!kept.has(key)) rows.delete(key);
  const focusKey = pendingFocus ?? focused;
  if (focusKey) {
    const item = tree.querySelector('[data-tree-key="' + CSS.escape(focusKey) + '"]');
    if (item && document.activeElement !== item && (pendingFocus || document.activeElement === document.body)) item.focus({ preventScroll: true });
  }
  pendingFocus = null;
  renderContext?.();
}
