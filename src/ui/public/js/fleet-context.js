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

function isHistoricalNode(node) {
  const status = String(node?.status || '').toLowerCase();
  const kind = String(node?.kind || '').toLowerCase();
  // Running, executing, thinking, and idle nodes stay in the main list even
  // when a stale-pressure flag is present.
  if (status === 'running' || status === 'thinking' || status === 'executing' || status === 'idle') return false;
  if (['completed', 'stopped', 'offline', 'retired', 'historical', 'done', 'cancelled', 'abandoned', 'inactive'].includes(status)) return true;
  if (status === 'failed' && kind === 'task') return true;
  if (node?.historical === true) return true;
  if (node?.current === false) return true;
  if (node?.contextPressure?.current === false) return true;
  return false;
}

function isSharedPoolsSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.pools && typeof value.pools === 'object') return true;
  if (value.defaultLimit != null && Number.isFinite(Number(value.defaultLimit))) return true;
  return false;
}

function renderSharedPoolsSlot(root, state) {
  if (!root || !state) return;
  const healthApi = typeof window !== 'undefined' ? window.SynapseHealth : null;
  const existing = typeof root.querySelector === 'function' ? root.querySelector('.fleet-shared-pools-slot') : null;
  if (!isSharedPoolsSnapshot(state.sharedPools) || !healthApi || typeof healthApi.buildSharedPoolsSectionHtml !== 'function') {
    if (existing && typeof existing.remove === 'function') existing.remove();
    return;
  }
  const slot = existing || el('div', 'fleet-shared-pools-slot');
  slot.innerHTML = healthApi.buildSharedPoolsSectionHtml(state.sharedPools);
  if (typeof healthApi.wireSharedPoolActions === 'function') {
    healthApi.wireSharedPoolActions(slot, () => {
      void loadPools(root, state);
    });
  }
  if (!existing) root.appendChild(slot);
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
    renderSharedPoolsSlot(root, state);
    return;
  }

  const kpis = el('div', 'fleet-kpis');
  for (const [key, label] of [['agents', 'Registered'], ['running', 'Active'], ['workItems', 'Work items'], ['messages', 'Messages']]) {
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
    const empty = el('div', 'fleet-empty', 'Fleet is idle. No agents are holding context.');
    const work = window.SynapseShellNav?.counts?.() || { tasks: 0, campaigns: 0 };
    if (work.tasks + work.campaigns > 0) {
      const open = el('button', 'fleet-empty-action', 'Open Work');
      open.type = 'button';
      open.dataset.action = 'work';
      empty.appendChild(open);
    }
    graph.appendChild(empty);
    root.appendChild(graph);
    renderSharedPoolsSlot(root, state);
    return;
  }

  const byId = new Map(data.nodes.map(node => [node.id, node]));
  const statusRank = node => {
    const status = String(node?.status || '').toLowerCase();
    if (status === 'running' || status === 'thinking' || status === 'executing') return 0;
    if (status === 'paused') return 2;
    return 1;
  };
  const compareNodes = (a, b) => {
    const rankDiff = statusRank(a) - statusRank(b);
    if (rankDiff) return rankDiff;
    return depthOf(a.id, byId) - depthOf(b.id, byId)
      || String(a.label || a.id).localeCompare(String(b.label || b.id));
  };
  const ordered = [...data.nodes].sort(compareNodes);
  const activeNodes = ordered.filter(node => !isHistoricalNode(node));
  const historicalNodes = ordered.filter(node => isHistoricalNode(node));
  const active = new Set(state.selected ? ancestors(state.selected, byId) : []);
  const nodeButton = node => {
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
    const pctValue = node.contextPressure && typeof node.contextPressure.pct === 'number' ? node.contextPressure.pct : null;
    head.appendChild(el('span', 'fleet-pct', pctValue == null ? '—' : `${pctValue.toFixed(1)}%`));
    const messagesValue = node.messageCount != null && Number.isFinite(Number(node.messageCount)) ? Number(node.messageCount) : null;
    head.appendChild(el('span', 'fleet-messages', messagesValue == null ? '—' : `${messagesValue} ${messagesValue === 1 ? 'message' : 'messages'}`));
    button.appendChild(head);
    if (node.contextBreakdown) button.appendChild(renderBar(node.contextBreakdown));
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
    return button;
  };
  for (const node of activeNodes) graph.appendChild(nodeButton(node));
  if (historicalNodes.length) {
    const history = el('div', 'fleet-history');
    const toggle = el('button', 'fleet-history-toggle', `Completed & historical items (${historicalNodes.length})`);
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(!!state.historicalOpen));
    toggle.addEventListener('click', () => {
      state.historicalOpen = !state.historicalOpen;
      renderFleet(root, data, state);
    });
    history.appendChild(toggle);
    if (state.historicalOpen) {
      const body = el('div', 'fleet-history-body');
      for (const node of historicalNodes) body.appendChild(nodeButton(node));
      history.appendChild(body);
    }
    graph.appendChild(history);
  }
  root.appendChild(graph);
  renderSharedPoolsSlot(root, state);
}

async function fetchPoolsSnapshot() {
  try {
    const res = await authFetch('/api/pools');
    if (!res || !res.ok) return null;
    const body = await res.json().catch(() => null);
    return isSharedPoolsSnapshot(body) ? body : null;
  } catch {
    return null;
  }
}

async function loadPools(root, state) {
  state.sharedPools = await fetchPoolsSnapshot();
  renderSharedPoolsSlot(root, state);
  return state.sharedPools;
}

// Tab/panel switching is owned by shell-nav; this module loads on the view event.
async function loadFleet(root, state) {
  state.error = null;
  const poolsPromise = fetchPoolsSnapshot();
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
  state.sharedPools = await poolsPromise;
  renderFleet(root, state.dag, state);
}

function init() {
  const root = document.getElementById('fleet-view');
  const tab = document.getElementById('nav-tab-fleet');
  if (!root || !tab) return;
  const state = { selected: null, historicalOpen: false, dag: emptyDag(), sharedPools: null };
  renderFleet(root, state.dag, state);
  window.addEventListener('synapse:view-changed', ev => {
    if (ev?.detail?.view === 'fleet') void loadFleet(root, state);
  });
  window.SynapseFleet = {
    init: () => {},
    open: () => { window.SynapseShellNav?.show('fleet'); },
    render: dag => renderFleet(root, dag, state),
    renderPools: sharedPools => {
      state.sharedPools = isSharedPoolsSnapshot(sharedPools) ? sharedPools : null;
      renderSharedPoolsSlot(root, state);
    },
    refreshPools: () => loadPools(root, state),
  };
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}
