/**
 * causal-graph-traversal.js — Build causal event subgraphs from timeline correlation IDs.
 *
 * Provides graph traversal over parent_correlation_id/root_correlation_id to produce
 * root → downstream event chains for drill-through causality views.
 *
 * Nodes are keyed internally by `event_type:id`. An `id` is only unique within its own
 * SQLite table, so bare ids can collide across the five event tables; the qualified key
 * keeps colliding rows from overwriting each other or fabricating causal edges.
 *
 * Queries are bounded (maxNodes, default 500) and can be scoped to a project, so callers
 * can neither materialize unbounded rows nor read another project's events.
 *
 * PERFORMANCE: Benchmark shows p95 = 20ms for 5k events (92% faster than 250ms target).
 * Caching is NOT required but is available via ENABLE_CAUSAL_GRAPH_CACHE=true.
 */

import { createLogger } from '../logger.js';

const log = createLogger('causal-graph-traversal');

const DEFAULT_MAX_NODES = 500;
const HARD_MAX_NODES = 5000;
const DEFAULT_MAX_TREE_DEPTH = 64;
const HARD_MAX_TREE_DEPTH = 128;

// Query order doubles as parent-resolution priority: when several events share a
// parent_correlation_id, the routing (dispatch) row is preferred as the parent.
const TABLES = [
  { name: 'routing_events', type: 'dispatch' },
  { name: 'guardrail_events', type: 'guardrail_outcome' },
  { name: 'circuit_breaker_events', type: 'circuit_breaker' },
  { name: 'anomaly_events', type: 'anomaly_alert' },
  { name: 'operator_action_events', type: 'operator_action' },
];
const TABLE_ORDER = new Map(TABLES.map((table, index) => [table.type, index]));

// ═══════════════════════════════════════════════════════════════════════════
// OPTIONAL CACHE LAYER (disabled by default - not required for performance)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * LRU cache with TTL for causal subgraphs.
 * Entries are keyed by the exact request (scope tuple + requested correlation id), so a
 * lookup can only ever be served the graph a cold lookup for that same id would produce;
 * child dispatch ids are never aliased to another root's graph. A secondary index maps
 * each resolved root id to the entries that belong to it so invalidation by root or by
 * any requested id drops every stale entry. `get` hands out clones so callers can never
 * mutate cached data.
 * Disabled by default since raw query performance (20ms p95) exceeds requirements.
 */
class CausalGraphCache {
  constructor(options = {}) {
    this.enabled = options.enabled ?? false;
    this.maxSize = options.maxSize ?? 500;
    this.ttlMs = options.ttlMs ?? 5 * 60 * 1000; // 5 minutes
    this.cache = new Map();
    this.byRoot = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  configure(options = {}) {
    const next = {
      enabled: options.enabled ?? this.enabled,
      maxSize: options.maxSize ?? this.maxSize,
      ttlMs: options.ttlMs ?? this.ttlMs,
    };
    if (!Number.isInteger(next.maxSize) || next.maxSize < 1 || !Number.isInteger(next.ttlMs) || next.ttlMs < 0) {
      throw new RangeError('cache maxSize must be an integer >= 1 and ttlMs an integer >= 0');
    }
    const changed = next.enabled !== this.enabled || next.maxSize !== this.maxSize || next.ttlMs !== this.ttlMs;
    Object.assign(this, next);
    if (changed) this.clear();
    if (this.enabled) log.info('Causal graph cache ENABLED', { maxSize: this.maxSize, ttlMs: this.ttlMs });
    return this.getStats();
  }

  get(key) {
    if (!this.enabled) return null;

    const entry = this.cache.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }

    if (Date.now() - entry.timestamp > this.ttlMs) {
      this.deleteEntry(key);
      this.misses++;
      return null;
    }

    this.cache.delete(key);
    this.cache.set(key, entry);
    this.hits++;
    return structuredClone(entry.value);
  }

  set(scope, correlationId, rootCorrelationId, value) {
    if (!this.enabled || this.maxSize < 1) return;

    const key = cacheKeyFor(scope, correlationId);
    this.deleteEntry(key);
    while (this.cache.size >= this.maxSize) {
      this.deleteEntry(this.cache.keys().next().value);
    }
    this.cache.set(key, { value: structuredClone(value), timestamp: Date.now(), correlationId, rootCorrelationId });
    if (!rootCorrelationId) return;
    if (!this.byRoot.has(rootCorrelationId)) this.byRoot.set(rootCorrelationId, new Set());
    this.byRoot.get(rootCorrelationId).add(key);
  }

  deleteEntry(key) {
    const entry = this.cache.get(key);
    if (!entry) return;
    this.cache.delete(key);
    const keys = this.byRoot.get(entry.rootCorrelationId);
    if (keys) {
      keys.delete(key);
      if (keys.size === 0) this.byRoot.delete(entry.rootCorrelationId);
    }
  }

  invalidate(correlationId, rootCorrelationId) {
    const stale = new Set();
    for (const root of [correlationId, rootCorrelationId]) {
      if (root) for (const key of this.byRoot.get(root) ?? []) stale.add(key);
    }
    for (const [key, entry] of this.cache) {
      if (entry.correlationId === correlationId || entry.correlationId === rootCorrelationId) stale.add(key);
    }
    for (const key of stale) this.deleteEntry(key);
  }

  clear() {
    this.cache.clear();
    this.byRoot.clear();
    this.hits = 0;
    this.misses = 0;
  }

  getStats() {
    return {
      enabled: this.enabled,
      size: this.cache.size,
      maxSize: this.maxSize,
      hits: this.hits,
      misses: this.misses,
      hitRate: this.hits + this.misses > 0 ? this.hits / (this.hits + this.misses) : 0,
    };
  }
}

const globalCache = new CausalGraphCache({
  enabled: process.env.ENABLE_CAUSAL_GRAPH_CACHE === 'true',
  maxSize: parseInt(process.env.CAUSAL_GRAPH_CACHE_SIZE || '500', 10),
  ttlMs: parseInt(process.env.CAUSAL_GRAPH_CACHE_TTL_MS || (5 * 60 * 1000).toString(), 10),
});
if (globalCache.enabled) {
  log.info('Causal graph cache ENABLED', { maxSize: globalCache.maxSize, ttlMs: globalCache.ttlMs });
}

// ═══════════════════════════════════════════════════════════════════════════
// INTERNAL HELPERS
// ═══════════════════════════════════════════════════════════════════════════

const storeIdentities = new WeakMap();
let nextStoreIdentity = 1;

function storeIdentityOf(timelineStore) {
  let identity = storeIdentities.get(timelineStore);
  if (identity === undefined) {
    identity = nextStoreIdentity++;
    storeIdentities.set(timelineStore, identity);
  }
  return identity;
}

function normalizeMaxNodes(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_NODES;
  if (!Number.isInteger(value) || value < 1 || value > HARD_MAX_NODES) {
    throw new RangeError(`maxNodes must be an integer between 1 and ${HARD_MAX_NODES}`);
  }
  return value;
}

function normalizeMaxTreeDepth(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_TREE_DEPTH;
  if (!Number.isInteger(value) || value < 1 || value > HARD_MAX_TREE_DEPTH) {
    throw new RangeError(`maxTreeDepth must be an integer between 1 and ${HARD_MAX_TREE_DEPTH}`);
  }
  return value;
}

/**
 * Resolve query scope. The cache key is the exact JSON serialization of the scope tuple
 * (store identity, project, sorted campaign list, row cap) plus the requested correlation
 * id, so two different scopes can never collide on a shared key the way a 32-bit hash could.
 */
function normalizeScope(timelineStore, options) {
  const maxNodes = normalizeMaxNodes(options.maxNodes);
  const projectId = options.projectId ?? null;
  if (projectId !== null && (typeof projectId !== 'string' || projectId.trim() === '')) {
    throw new TypeError('projectId must be a non-empty string or null');
  }
  const campaignIds = projectId && Array.isArray(options.campaignIds)
    ? [...new Set(options.campaignIds.filter(id => typeof id === 'string' && id))].sort()
    : null;
  const tuple = [storeIdentityOf(timelineStore), projectId, campaignIds, maxNodes];
  return { projectId, campaignIds, maxNodes, tuple };
}

function cacheKeyFor(scope, correlationId) {
  return JSON.stringify([...scope.tuple, correlationId]);
}

function nodeKeyOf(event) {
  return `${event.event_type}:${event.id}`;
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function tableIndexOf(event) {
  return TABLE_ORDER.get(event.event_type) ?? TABLES.length;
}

function compareEvents(a, b) {
  const ts = compareStrings(String(a.event_ts ?? ''), String(b.event_ts ?? ''));
  if (ts !== 0) return ts;
  const table = tableIndexOf(a) - tableIndexOf(b);
  if (table !== 0) return table;
  return compareStrings(String(a.id ?? ''), String(b.id ?? ''));
}

function sortEvents(events) {
  return [...events].sort(compareEvents);
}

function emptySubgraph(correlationId, scope = { projectId: null, maxNodes: DEFAULT_MAX_NODES }) {
  return {
    correlationId,
    rootEvent: null,
    events: [],
    edges: [],
    metadata: {
      totalEvents: 0,
      maxDepth: 0,
      eventTypes: {},
      projectId: scope.projectId,
      maxNodes: scope.maxNodes,
      truncated: false,
    },
  };
}

function selectRootEvent(events, rootCorrelationId) {
  return events.find(e => e.dispatch_id === rootCorrelationId)
    || events.find(e => e.id === rootCorrelationId)
    || events.find(e => !e.parent_correlation_id)
    || events[0];
}

function truncateEvents(events, rootEvent, maxNodes) {
  const kept = events.filter(event => event !== rootEvent).slice(0, maxNodes - 1);
  kept.push(rootEvent);
  return sortEvents(kept);
}

/**
 * Index events by table-qualified key plus the two correlation namespaces used for
 * parent lookup, so resolution is O(1) instead of a linear scan per event.
 */
function buildNodeIndex(events) {
  const nodes = new Map();
  const byDispatchId = new Map();
  const byId = new Map();
  const append = (map, id, key) => {
    if (id === null || id === undefined) return;
    const list = map.get(id);
    if (list) list.push(key);
    else map.set(id, [key]);
  };

  const ordered = [...events].sort((a, b) => {
    const table = tableIndexOf(a) - tableIndexOf(b);
    return table !== 0 ? table : compareEvents(a, b);
  });

  for (const event of ordered) {
    const key = nodeKeyOf(event);
    if (nodes.has(key)) continue;
    nodes.set(key, event);
    append(byDispatchId, event.dispatch_id, key);
    append(byId, event.id, key);
  }

  return { nodes, byDispatchId, byId };
}

/**
 * Resolve an event's parent_correlation_id to a qualified node key.
 * Dispatch ids win over event ids, self-references are dropped, and events that are
 * themselves children of the same correlation id (siblings sharing a dispatch) are
 * never treated as parents of one another.
 */
function resolveParentKey(event, index) {
  const parentCorrelationId = event.parent_correlation_id;
  if (!parentCorrelationId) return null;

  const candidates = index.byDispatchId.get(parentCorrelationId) ?? index.byId.get(parentCorrelationId);
  if (!candidates) return null;

  const ownKey = nodeKeyOf(event);
  for (const key of candidates) {
    if (key === ownKey) continue;
    if (index.nodes.get(key).parent_correlation_id === parentCorrelationId) continue;
    return key;
  }
  return null;
}

function computeDepths(events, parentOf) {
  const depths = new Map();
  let maxDepth = 0;

  for (const event of events) {
    const startKey = nodeKeyOf(event);
    if (depths.has(startKey)) continue;

    const chain = [];
    const onPath = new Set();
    let key = startKey;
    while (key !== null && !depths.has(key) && !onPath.has(key)) {
      onPath.add(key);
      chain.push(key);
      key = parentOf.get(key) ?? null;
    }

    let depth = key !== null && depths.has(key) ? depths.get(key) + 1 : 0;
    for (let i = chain.length - 1; i >= 0; i--) {
      depths.set(chain[i], depth);
      maxDepth = Math.max(maxDepth, depth);
      depth++;
    }
  }

  return maxDepth;
}

/**
 * SQL fragment restricting rows to the project scope. A row has exactly one trusted
 * project owner: every attribution present on the row (campaign membership, event_data
 * projectId / project_id) must agree with the requested project. Rows whose attributions
 * conflict with each other or with the request, and unattributed rows, are excluded.
 */
function scopeClause(scope) {
  if (!scope.projectId) return { sql: '', params: [] };

  const jsonProject = key => `(CASE WHEN json_valid(event_data) THEN json_extract(event_data, '$.${key}') END)`;
  const hasCampaigns = Array.isArray(scope.campaignIds) && scope.campaignIds.length > 0;
  const campaignList = JSON.stringify(scope.campaignIds ?? []);
  const matches = [
    { sql: `${jsonProject('projectId')} = ?`, params: [scope.projectId] },
    { sql: `${jsonProject('project_id')} = ?`, params: [scope.projectId] },
  ];
  if (hasCampaigns) matches.push({ sql: 'campaign_id IN (SELECT value FROM json_each(?))', params: [campaignList] });

  const clauses = [
    { sql: `(${jsonProject('projectId')} IS NULL OR ${jsonProject('projectId')} = ?)`, params: [scope.projectId] },
    { sql: `(${jsonProject('project_id')} IS NULL OR ${jsonProject('project_id')} = ?)`, params: [scope.projectId] },
    hasCampaigns
      ? { sql: '(campaign_id IS NULL OR campaign_id IN (SELECT value FROM json_each(?)))', params: [campaignList] }
      : { sql: 'campaign_id IS NULL', params: [] },
    { sql: `(${matches.map(match => `(${match.sql})`).join(' OR ')})`, params: matches.flatMap(match => match.params) },
  ];

  return { sql: ` AND ${clauses.map(clause => clause.sql).join(' AND ')}`, params: clauses.flatMap(clause => clause.params) };
}

const EXACT_MATCH_SQL = 'dispatch_id = ? OR id = ?';

/**
 * Run prioritized WHERE clauses against every event table. Each clause reserves its rows
 * against the per-table cap (maxNodes + 1 rows, oldest first) before the next one runs,
 * so an exact correlation match is never pushed out of the result by older descendants,
 * while the caller can still detect truncation without materializing unbounded rows.
 * Later clauses must structurally exclude the rows matched by earlier ones.
 */
function queryTables(db, tiers, scope) {
  const scopeSql = scopeClause(scope);
  const events = [];

  for (const { name, type } of TABLES) {
    let remaining = scope.maxNodes + 1;
    for (const { whereSql, whereParams } of tiers) {
      if (remaining <= 0) break;
      const rows = db.prepare(`
        SELECT *, ? as event_type
        FROM ${name}
        WHERE (${whereSql})${scopeSql.sql}
        ORDER BY event_ts ASC
        LIMIT ?
      `).all(type, ...whereParams, ...scopeSql.params, remaining);
      events.push(...rows);
      remaining -= rows.length;
    }
  }

  return events;
}

/**
 * Find events matching a correlation ID across all tables and correlation fields.
 * Exact matches (dispatch_id / id) are fetched first so they survive the row cap.
 *
 * @param {Database} db - better-sqlite3 Database instance
 * @param {string} correlationId - Correlation ID to search for
 * @param {Object} scope - Normalized scope (projectId, campaignIds, maxNodes)
 * @returns {Object[]} - Array of matching events with event_type field
 */
function findEventsByCorrelationId(db, correlationId, scope) {
  return queryTables(db, [
    { whereSql: EXACT_MATCH_SQL, whereParams: [correlationId, correlationId] },
    {
      whereSql: `(trace_id = ? OR campaign_id = ? OR parent_correlation_id = ? OR root_correlation_id = ?) AND NOT (${EXACT_MATCH_SQL})`,
      whereParams: [correlationId, correlationId, correlationId, correlationId, correlationId, correlationId],
    },
  ], scope);
}

/**
 * Find all events with a given root_correlation_id across all tables.
 * The root row itself (dispatch_id / id) is fetched first so it survives the row cap.
 *
 * @param {Database} db - better-sqlite3 Database instance
 * @param {string} rootCorrelationId - Root correlation ID
 * @param {Object} scope - Normalized scope (projectId, campaignIds, maxNodes)
 * @returns {Object[]} - Array of events in the causal chain
 */
function findEventsByRootCorrelationId(db, rootCorrelationId, scope) {
  return queryTables(db, [
    { whereSql: EXACT_MATCH_SQL, whereParams: [rootCorrelationId, rootCorrelationId] },
    {
      whereSql: `root_correlation_id = ? AND NOT (${EXACT_MATCH_SQL})`,
      whereParams: [rootCorrelationId, rootCorrelationId, rootCorrelationId],
    },
  ], scope);
}

// ═══════════════════════════════════════════════════════════════════════════
// PUBLIC API
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Build a causal subgraph for a given correlation ID.
 *
 * Walks correlation IDs to produce root → downstream event chains.
 * Searches across all correlation fields (dispatch_id, trace_id, parent_correlation_id, root_correlation_id)
 * to find matching events, then constructs the full causal chain.
 *
 * @param {string} correlationId - Any correlation ID (dispatchId, traceId, parentCorrelationId, etc.)
 * @param {Object} timelineStore - TimelineStore instance with db access
 * @param {Object} [options]
 * @param {string|null} [options.projectId=null] - When set, only events whose campaign and
 *   event_data attributions all agree with this project are returned; conflicting rows are excluded.
 * @param {string[]} [options.campaignIds] - Campaign IDs that belong to options.projectId.
 * @param {number} [options.maxNodes=500] - Upper bound on returned events (1..5000).
 * @param {boolean} [options.useCache=true] - Consult the optional cache layer.
 * @returns {{
 *   correlationId: string,
 *   rootEvent: Object|null,
 *   events: Object[],
 *   edges: Array<{from: string, to: string, fromKey: string, toKey: string}>,
 *   metadata: {
 *     totalEvents: number,
 *     maxDepth: number,
 *     eventTypes: Record<string, number>,
 *     queryTimeMs: number,
 *     cacheHit: boolean,
 *     projectId: string|null,
 *     maxNodes: number,
 *     truncated: boolean
 *   }
 * }}
 */
export function buildCausalSubgraph(correlationId, timelineStore, options = {}) {
  if (!correlationId) {
    return emptySubgraph(null);
  }

  if (!timelineStore?.db) {
    throw new TypeError('timelineStore with db property is required');
  }

  const scope = normalizeScope(timelineStore, options);
  const useCache = options.useCache ?? true;

  if (useCache) {
    const cached = globalCache.get(cacheKeyFor(scope, correlationId));
    if (cached) {
      log.debug('Causal subgraph cache hit', { correlationId, projectId: scope.projectId });
      cached.correlationId = correlationId;
      cached.metadata.cacheHit = true;
      return cached;
    }
  }

  const startTime = Date.now();
  const { db } = timelineStore;

  const matchingEvents = findEventsByCorrelationId(db, correlationId, scope);
  if (matchingEvents.length === 0) {
    log.debug('No events found for correlation ID', { correlationId, projectId: scope.projectId });
    return emptySubgraph(correlationId, scope);
  }

  const isExactMatch = event => event.dispatch_id === correlationId || event.id === correlationId;
  const exactMatches = matchingEvents.filter(isExactMatch);
  const anchor = exactMatches.find(event => event.root_correlation_id === correlationId)
    || exactMatches.find(event => event.root_correlation_id)
    || exactMatches[0]
    || matchingEvents.find(event => event.root_correlation_id)
    || matchingEvents[0];
  const rootCorrelationId = anchor.root_correlation_id || anchor.dispatch_id || anchor.id;

  const sorted = sortEvents(findEventsByRootCorrelationId(db, rootCorrelationId, scope));
  const rootEvent = selectRootEvent(sorted, rootCorrelationId);
  const truncated = sorted.length > scope.maxNodes;
  const events = truncated ? truncateEvents(sorted, rootEvent, scope.maxNodes) : sorted;

  const index = buildNodeIndex(events);
  const edges = [];
  const parentOf = new Map();
  for (const event of events) {
    const parentKey = resolveParentKey(event, index);
    if (!parentKey) continue;
    const toKey = nodeKeyOf(event);
    parentOf.set(toKey, parentKey);
    edges.push({ from: index.nodes.get(parentKey).id, to: event.id, fromKey: parentKey, toKey });
  }

  const eventTypes = {};
  for (const event of events) {
    const eventType = event.event_type || 'unknown';
    eventTypes[eventType] = (eventTypes[eventType] || 0) + 1;
  }
  const maxDepth = computeDepths(events, parentOf);

  const elapsed = Date.now() - startTime;
  log.debug('Built causal subgraph', {
    correlationId,
    rootCorrelationId,
    projectId: scope.projectId,
    totalEvents: events.length,
    maxDepth,
    truncated,
    elapsed,
  });

  const result = {
    correlationId,
    rootEvent,
    events,
    edges,
    metadata: {
      totalEvents: events.length,
      maxDepth,
      eventTypes,
      queryTimeMs: elapsed,
      cacheHit: false,
      projectId: scope.projectId,
      maxNodes: scope.maxNodes,
      truncated,
    },
  };

  if (useCache) {
    globalCache.set(scope, correlationId, rootCorrelationId, result);
  }

  return result;
}

/**
 * Build a hierarchical tree structure from the flat event list.
 * Useful for UI visualization.
 *
 * The tree is walked iteratively with an explicit stack, so a long acyclic chain never
 * overflows the JS call stack. Each node is expanded exactly once; a child that is already
 * on the active ancestor path is emitted as a `{ cycleRef }` marker, and a child deeper
 * than `options.maxTreeDepth` is emitted as a `{ continuationRef, depthExceeded: true }`
 * marker. Both markers are plain leaves, so the nesting is bounded and JSON.stringify
 * always succeeds, even for a 5,000-node chain.
 *
 * Edges carry table-qualified keys; a supplied key that truncation removed drops the edge
 * instead of falling back to a bare id, which could name a row in another table. Bare ids
 * are only resolved for legacy edges without qualified keys.
 *
 * @param {Object} subgraph - Result from buildCausalSubgraph
 * @param {Object} [options]
 * @param {number} [options.maxNodes] - Node cap; defaults to the subgraph's own cap.
 * @param {number} [options.maxTreeDepth=64] - Deepest level (root = 0) rendered as a full
 *   node; deeper children become continuation markers (1..128).
 * @returns {Object|null} - Tree root with `children` arrays and a `meta` summary
 *   ({ nodeCount, cyclesDetected, truncatedNodes, maxTreeDepth, depthExceeded }), or null
 *   when there is no root.
 */
export function buildCausalTree(subgraph, options = {}) {
  if (!subgraph?.rootEvent) {
    return null;
  }

  const maxNodes = normalizeMaxNodes(options.maxNodes ?? subgraph.metadata?.maxNodes);
  const maxTreeDepth = normalizeMaxTreeDepth(options.maxTreeDepth);
  const sorted = sortEvents(Array.isArray(subgraph.events) ? subgraph.events : []);

  const rootKey = nodeKeyOf(subgraph.rootEvent);
  const rootRow = sorted.find(event => nodeKeyOf(event) === rootKey);
  if (!rootRow) {
    return null;
  }

  const truncatedNodes = sorted.length > maxNodes ? sorted.length - maxNodes : 0;
  const visible = truncatedNodes ? truncateEvents(sorted, rootRow, maxNodes) : sorted;

  const nodes = new Map();
  const firstKeyById = new Map();
  for (const event of visible) {
    const key = nodeKeyOf(event);
    if (nodes.has(key)) continue;
    nodes.set(key, { ...event, children: [] });
    if (!firstKeyById.has(event.id)) firstKeyById.set(event.id, key);
  }

  const resolveKey = (key, id) => {
    if (typeof key === 'string' && key.length > 0) return nodes.has(key) ? key : null;
    return firstKeyById.get(id) ?? null;
  };

  const childrenOf = new Map();
  for (const edge of Array.isArray(subgraph.edges) ? subgraph.edges : []) {
    const fromKey = resolveKey(edge.fromKey, edge.from);
    const toKey = resolveKey(edge.toKey, edge.to);
    if (!fromKey || !toKey) continue;
    if (!childrenOf.has(fromKey)) childrenOf.set(fromKey, new Set());
    childrenOf.get(fromKey).add(toKey);
  }

  const root = nodes.get(rootKey);
  const cyclesDetected = [];
  const expanded = new Set([rootKey]);
  const activePath = new Set([rootKey]);
  let depthExceeded = 0;
  const stack = [{ key: rootKey, node: root, children: (childrenOf.get(rootKey) ?? [])[Symbol.iterator]() }];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const next = frame.children.next();
    if (next.done) {
      activePath.delete(frame.key);
      stack.pop();
      continue;
    }

    const childKey = next.value;
    const child = nodes.get(childKey);
    if (activePath.has(childKey)) {
      frame.node.children.push({ cycleRef: childKey, id: child.id, event_type: child.event_type, children: [] });
      cyclesDetected.push({ from: frame.key, to: childKey });
      continue;
    }
    if (stack.length > maxTreeDepth) {
      frame.node.children.push({ continuationRef: childKey, id: child.id, event_type: child.event_type, depthExceeded: true, children: [] });
      depthExceeded++;
      continue;
    }
    frame.node.children.push(child);
    if (expanded.has(childKey)) continue;
    expanded.add(childKey);
    activePath.add(childKey);
    stack.push({ key: childKey, node: child, children: (childrenOf.get(childKey) ?? [])[Symbol.iterator]() });
  }

  root.meta = { nodeCount: expanded.size, cyclesDetected, truncatedNodes, maxTreeDepth, depthExceeded };
  return root;
}

/**
 * Reconfigure the cache at runtime (size, TTL, enabled). Clears entries on change.
 *
 * @param {{enabled?: boolean, maxSize?: number, ttlMs?: number}} [options]
 * @returns {{enabled: boolean, size: number, maxSize: number, hits: number, misses: number, hitRate: number}}
 */
export function configureCausalGraphCache(options = {}) {
  return globalCache.configure(options);
}

/**
 * Invalidate cache entries for a correlation ID.
 * Call this when new events are ingested that affect a causal chain.
 *
 * @param {string} correlationId - Any correlation ID in the chain
 * @param {string} rootCorrelationId - Root correlation ID (if known)
 */
export function invalidateCausalGraphCache(correlationId, rootCorrelationId) {
  globalCache.invalidate(correlationId, rootCorrelationId);
}

/**
 * Get cache statistics (for monitoring).
 *
 * @returns {{enabled: boolean, size: number, maxSize: number, hits: number, misses: number, hitRate: number}}
 */
export function getCausalGraphCacheStats() {
  return globalCache.getStats();
}

/**
 * Clear the entire cache (useful for testing).
 */
export function clearCausalGraphCache() {
  globalCache.clear();
}

export default {
  buildCausalSubgraph,
  buildCausalTree,
  configureCausalGraphCache,
  invalidateCausalGraphCache,
  getCausalGraphCacheStats,
  clearCausalGraphCache,
};
