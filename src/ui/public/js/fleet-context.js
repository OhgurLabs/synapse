/**
 * Fleet Context panel. Reads GET /api/fleet/context and draws the live
 * occupancy DAG. Token bars are approximate composition, not billing.
 */
const SEGMENTS = [
  ['systemPrompt', 'System'],
  ['toolSchemas', 'Tools'],
  ['userMessages', 'User'],
  ['injectedContext', 'Injected'],
  ['skillInjections', 'Skills'],
  ['assistantMessages', 'Assistant'],
  ['toolResults', 'Results'],
  ['freeWindow', 'Free'],
];

function authFetch(url, opts = {}) {
  if (window.SynapseWebSocket && typeof window.SynapseWebSocket.authFetch === 'function') {
    return window.SynapseWebSocket.authFetch(url, opts);
  }
  return fetch(url, { credentials: 'same-origin', ...opts });
}

function emptyDag() {
  return {
    nodes: [],
    edges: [],
    totals: { agents: 0, running: 0, workItems: 0, messages: 0, tokensInContext: 0 },
  };
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function depthOf(id, byId, seen = new Set()) {
  if (!id || seen.has(id)) return 0;
  seen.add(id);
  const parent = byId.get(id)?.parentId;
  return parent ? 1 + depthOf(parent, byId, seen) : 0;
}

function ancestors(id, byId) {
  const path = [];
  const seen = new Set();
  let cur = id;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    path.push(cur);
    cur = byId.get(cur)?.parentId || null;
  }
  return path;
}

function mcpChips(breakdown) {
  return Object.entries(breakdown || {})
    .filter(([key, value]) => key.startsWith('mcp:') && Number(value) > 0)
    .map(([key, value]) => `${key} ${value}`);
}

function renderBar(breakdown) {
  const bar = el('div', 'fleet-bar');
  bar.setAttribute('role', 'img');
  const parts = SEGMENTS.map(([key]) => Math.max(0, Number(breakdown?.[key]) || 0));
  const total = parts.reduce((sum, n) => sum + n, 0) || 1;
  const labels = [];
  SEGMENTS.forEach(([key, label], index) => {
    const tokens = parts[index];
    if (!tokens) return;
    const seg = el('span', 'fleet-seg');
    seg.dataset.seg = key;
    seg.style.flex = `${tokens} 0 0`;
    seg.title = `${label} ${tokens}`;
    bar.appendChild(seg);
    labels.push(`${label} ${tokens}`);
  });
  bar.setAttribute('aria-label', labels.join(', ') || 'Empty context window');
  return bar;
}

export function renderFleet(root, dag, state) {
  const data = dag && Array.isArray(dag.nodes) ? dag : emptyDag();
  const totals = data.totals || emptyDag().totals;
  root.replaceChildren();
  root.appendChild(el('h2', 'fleet-title', 'Fleet Context'));
  root.appendChild(el('p', 'fleet-note', 'Approximate occupancy, 4 characters per token. Not billing and not a gate.'));
  if (state?.error) {
    const banner = el('div', 'fleet-error', state.error);
    banner.setAttribute('role', 'alert');
    root.appendChild(banner);
    return;
  }

  const kpis = el('div', 'fleet-kpis');
  for (const [key, label] of [['agents', 'Agents'], ['running', 'Running'], ['workItems', 'Work items'], ['messages', 'Messages']]) {
    const card = el('div', 'fleet-kpi');
    card.dataset.kpi = key;
    card.appendChild(el('span', 'fleet-kpi-value', String(totals[key] ?? 0)));
    card.appendChild(el('span', 'fleet-kpi-label', label));
    kpis.appendChild(card);
  }
  root.appendChild(kpis);

  const legend = el('div', 'fleet-legend');
  for (const [key, label] of SEGMENTS) {
    const item = el('span', 'fleet-legend-item');
    const swatch = el('i', 'fleet-swatch');
    swatch.dataset.seg = key;
    item.append(swatch, document.createTextNode(label));
    legend.appendChild(item);
  }
  root.appendChild(legend);

  const graph = el('div', 'fleet-graph');
  graph.setAttribute('role', 'tree');
  graph.setAttribute('aria-label', 'Agent context graph');
  if (!data.nodes.length) {
    graph.appendChild(el('div', 'fleet-empty', 'Fleet is idle. No agents are holding context.'));
    root.appendChild(graph);
    return;
  }

  const byId = new Map(data.nodes.map(node => [node.id, node]));
  const ordered = [...data.nodes].sort((a, b) => depthOf(a.id, byId) - depthOf(b.id, byId) || a.label.localeCompare(b.label));
  const active = new Set(state.selected ? ancestors(state.selected, byId) : []);
  for (const node of ordered) {
    const depth = Math.min(depthOf(node.id, byId), 6);
    const button = el('button', 'fleet-node');
    button.type = 'button';
    button.dataset.id = node.id;
    button.style.setProperty('--depth', String(depth));
    button.setAttribute('aria-pressed', String(state.selected === node.id));
    if (active.has(node.id)) button.classList.add('on-path');
    if (state.selected === node.id) button.classList.add('is-selected');
    const head = el('div', 'fleet-node-head');
    head.appendChild(el('span', 'fleet-node-label', node.label || node.id));
    const status = el('span', `fleet-status fleet-status-${node.contextPressure?.status || 'ok'}`, node.status || 'idle');
    head.appendChild(status);
    const pct = Number(node.contextPressure?.pct || 0).toFixed(1);
    head.appendChild(el('span', 'fleet-pct', `${pct}%`));
    button.appendChild(head);
    button.appendChild(renderBar(node.contextBreakdown));
    const chips = mcpChips(node.contextBreakdown);
    const reclaim = (data.edges || []).find(edge => edge.kind === 'compact' && edge.to === node.id && edge.reclaimed > 0);
    if (chips.length || reclaim) {
      const row = el('div', 'fleet-chips');
      for (const chip of chips) row.appendChild(el('span', 'fleet-chip', chip));
      if (reclaim) row.appendChild(el('span', 'fleet-chip fleet-chip-reclaim', `reclaimed ${reclaim.reclaimed}`));
      button.appendChild(row);
    }
    button.addEventListener('click', () => {
      state.selected = state.selected === node.id ? null : node.id;
      renderFleet(root, data, state);
    });
    graph.appendChild(button);
  }
  root.appendChild(graph);
}

function hidePeers() {
  const ids = ['loops-view', 'prs-view', 'project-canvas-header', 'transcript-stage', 'messages', 'thread-filter-bar', 'input-area'];
  for (const id of ids) {
    const node = document.getElementById(id);
    if (node) node.style.display = 'none';
  }
  for (const id of ['nav-tab-projects', 'nav-tab-loops', 'nav-tab-prs']) {
    const tab = document.getElementById(id);
    if (!tab) continue;
    tab.classList.remove('active');
    tab.setAttribute('aria-selected', 'false');
  }
}

async function openFleet(root, state) {
  hidePeers();
  const tab = document.getElementById('nav-tab-fleet');
  if (tab) {
    tab.classList.add('active');
    tab.setAttribute('aria-selected', 'true');
  }
  root.style.display = 'flex';
  state.error = null;
  try {
    const res = await authFetch('/api/fleet/context');
    if (!res || !res.ok) {
      const status = res && res.status ? res.status : 0;
      state.error = status === 403
        ? 'Fleet context is not available for this credential (403).'
        : status
          ? `Fleet context failed to load (${status}).`
          : 'Fleet context failed to load.';
      state.dag = null;
    } else {
      state.error = null;
      state.dag = await res.json();
    }
  } catch {
    state.error = 'Fleet context failed to load.';
    state.dag = null;
  }
  renderFleet(root, state.dag, state);
}

function init() {
  const root = document.getElementById('fleet-view');
  const tab = document.getElementById('nav-tab-fleet');
  if (!root || !tab) return;
  const state = { selected: null, dag: emptyDag() };
  renderFleet(root, state.dag, state);
  tab.addEventListener('click', () => { openFleet(root, state); });
  window.SynapseFleet = {
    init: () => {},
    open: () => openFleet(root, state),
    render: dag => renderFleet(root, dag, state),
  };
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}
