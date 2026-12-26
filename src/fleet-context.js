/**
 * Fleet context occupancy. Heuristic composition (4 characters per token),
 * not a billing total and not a loop gate. The durable log is append-only;
 * resume reads the head and index only so a large log stays O(agents) memory.
 *
 * Projection over the existing event path. Not a new context channel and not
 * a workflow graph. An edge is recorded only when a parent link or an
 * admitted compaction actually exists.
 */
import { createHash } from 'crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createLogger } from './logger.js';

const log = createLogger('fleet-context');

export const CHARS_PER_TOKEN = 4;
export const WARN_PCT = 70;
export const CRITICAL_PCT = 90;
export const DEFAULT_MAX_TOKENS = 200_000;
export const HEAD_BYTE_CAP = 256 * 1024;

const OCCUPIED = Object.freeze([
  'systemPrompt', 'toolSchemas', 'userMessages', 'injectedContext',
  'skillInjections', 'assistantMessages', 'toolResults',
]);
const BODY_KEYS = new Set(['summary', 'content', 'message', 'messages', 'body', 'text', 'prompt', 'olderText', 'parts']);

export function heuristicTokens(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
  if (value == null || value === '') return 0;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** Explicit source only. Missing source is `unknown`, never guessed. */
export function toolSource(tool) {
  if (!tool || typeof tool !== 'object') return 'unknown';
  if (typeof tool.source === 'string' && tool.source) return tool.source;
  if (typeof tool.server === 'string' && tool.server) return `mcp:${tool.server}`;
  return 'unknown';
}

function segmentTokens(value) {
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => {
      if (typeof item === 'number') return sum + Math.max(0, Math.round(item));
      if (item && typeof item.tokens === 'number' && Number.isFinite(item.tokens)) {
        return sum + Math.max(0, Math.round(item.tokens));
      }
      if (item && typeof item === 'object') {
        return sum + heuristicTokens(item.text ?? item.schema ?? item.content ?? '');
      }
      return sum + heuristicTokens(item);
    }, 0);
  }
  return heuristicTokens(value);
}

function attributeMcp(toolSchemas) {
  const out = new Map();
  if (!Array.isArray(toolSchemas)) return out;
  for (const item of toolSchemas) {
    const source = toolSource(item);
    if (!source.startsWith('mcp:') || source.length <= 4) continue;
    const tokens = item && typeof item.tokens === 'number'
      ? Math.max(0, Math.round(item.tokens))
      : heuristicTokens(item?.text ?? item?.schema ?? item?.content ?? '');
    out.set(source, (out.get(source) || 0) + tokens);
  }
  return out;
}

export function occupiedTokens(breakdown) {
  if (!breakdown) return 0;
  return OCCUPIED.reduce((sum, key) => sum + (Number(breakdown[key]) || 0), 0);
}

export function pressureFromUsed(usedTokens, maxTokens, source = 'heuristic', extra = {}) {
  const used = Math.max(0, Math.round(Number(usedTokens) || 0));
  const max = Math.max(0, Math.round(Number(maxTokens) || 0));
  const pct = max > 0 ? Math.round((used / max) * 1000) / 10 : 0;
  const status = pct >= CRITICAL_PCT ? 'critical' : pct >= WARN_PCT ? 'warn' : 'ok';
  const current = Object.prototype.hasOwnProperty.call(extra, 'current') ? extra.current : source !== 'usage';
  return {
    usedTokens: used,
    maxTokens: max,
    pct,
    status,
    source,
    current,
    ...(extra.pressureTokens != null ? { pressureTokens: extra.pressureTokens } : {}),
  };
}

export function emptyBreakdown(maxTokens = DEFAULT_MAX_TOKENS) {
  const max = Math.max(0, Math.round(Number(maxTokens) || 0));
  return {
    systemPrompt: 0,
    toolSchemas: 0,
    userMessages: 0,
    injectedContext: 0,
    skillInjections: 0,
    assistantMessages: 0,
    toolResults: 0,
    freeWindow: max,
  };
}

export function buildBreakdown(parts = {}, maxTokens = DEFAULT_MAX_TOKENS) {
  const max = Math.max(0, Math.round(Number(maxTokens) || 0));
  const breakdown = emptyBreakdown(max);
  for (const key of OCCUPIED) breakdown[key] = segmentTokens(parts[key]);
  for (const [source, tokens] of attributeMcp(parts.toolSchemas)) breakdown[source] = tokens;
  breakdown.freeWindow = Math.max(0, max - occupiedTokens(breakdown));
  return breakdown;
}

function applyCompactionDelta(breakdown, shadowed, replacement, maxTokens) {
  const next = { ...emptyBreakdown(maxTokens), ...breakdown };
  let remain = Math.max(0, Math.round(Number(shadowed) || 0));
  for (const key of ['userMessages', 'assistantMessages', 'toolResults', 'injectedContext']) {
    const have = Math.max(0, Math.round(Number(next[key]) || 0));
    const take = Math.min(have, remain);
    next[key] = have - take;
    remain -= take;
  }
  next.injectedContext = (Number(next.injectedContext) || 0) + Math.max(0, Math.round(Number(replacement) || 0));
  next.freeWindow = Math.max(0, Math.round(Number(maxTokens) || 0) - occupiedTokens(next));
  return next;
}

function stripBody(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripBody);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key.startsWith('_') || BODY_KEYS.has(key)) continue;
    out[key] = item && typeof item === 'object' ? stripBody(item) : item;
  }
  return out;
}

function writeAtomic(path, text) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function readJsonFile(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    log.warn('fleet context file is corrupt; resuming from an empty head', {
      file: label,
      error: err.message,
    });
    return null;
  }
}

function rememberProject(head, projectId) {
  if (projectId) head.projectId = String(projectId);
}

function summaryDigest(summary) {
  if (typeof summary !== 'string') return null;
  return {
    summarySha256: createHash('sha256').update(summary).digest('hex'),
    summaryBytes: Buffer.byteLength(summary),
    summaryChars: summary.length,
  };
}

function projectAllowed(projectId, allowProject) {
  if (typeof allowProject !== 'function') return true;
  return Boolean(projectId) && allowProject(projectId) === true;
}

function countMessages(parts) {
  if (!parts) return 0;
  let n = 0;
  if (segmentTokens(parts.userMessages) > 0) n += 1;
  if (segmentTokens(parts.assistantMessages) > 0) n += 1;
  if (segmentTokens(parts.toolResults) > 0) n += 1;
  return n;
}

export function createFleetContextStore({
  dir,
  eventBus = null,
  now = () => Date.now(),
  defaultMaxTokens = DEFAULT_MAX_TOKENS,
  maxHeadBytes = HEAD_BYTE_CAP,
} = {}) {
  if (!dir) throw new Error('fleet context store requires a directory');
  mkdirSync(dir, { recursive: true });
  const eventsPath = join(dir, 'events.jsonl');
  const headPath = join(dir, 'head.json');
  const indexPath = join(dir, 'index.json');
  const heads = new Map();
  const open = new Map();
  let nextSeq = 1;
  let byteLength = 0;

  function emit(type, payload) {
    if (!eventBus || typeof eventBus.emit !== 'function') return;
    try {
      const ret = eventBus.emit(type, payload);
      if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    } catch { /* observers must not roll back the fold */ }
  }

  function persist() {
    const agents = {};
    for (const [id, head] of heads) agents[id] = head;
    let text = JSON.stringify({ version: 1, updatedAt: new Date(now()).toISOString(), agents });
    if (Buffer.byteLength(text) > maxHeadBytes) {
      const ranked = [...heads.entries()].sort((a, b) => String(a[1].updatedAt || '').localeCompare(String(b[1].updatedAt || '')));
      while (ranked.length > 1 && Buffer.byteLength(text) > maxHeadBytes) {
        const [drop] = ranked.shift();
        heads.delete(drop);
        delete agents[drop];
        text = JSON.stringify({ version: 1, updatedAt: new Date(now()).toISOString(), agents });
      }
    }
    writeAtomic(headPath, text);
    writeAtomic(indexPath, JSON.stringify({
      version: 1,
      nextSeq,
      byteLength,
      open: Object.fromEntries(open),
    }));
  }

  function append(type, fields) {
    const seq = nextSeq++;
    const record = { type, seq, ts: new Date(now()).toISOString(), ...fields };
    const line = `${JSON.stringify(record)}\n`;
    appendFileSync(eventsPath, line);
    byteLength += Buffer.byteLength(line);
    return record;
  }

  function ensure(id, seed = {}) {
    const key = String(id);
    let head = heads.get(key);
    if (!head) {
      const maxTokens = seed.maxTokens || defaultMaxTokens;
      head = {
        id: key,
        parentId: seed.parentId || null,
        label: seed.label || key,
        status: seed.status || 'idle',
        kind: seed.kind || (seed.parentId ? 'subagent' : 'agent'),
        tokens: 0,
        costUsd: 0,
        steps: 0,
        elapsedMs: 0,
        messageCount: 0,
        firstSeen: now(),
        updatedAt: new Date(now()).toISOString(),
        contextPressure: pressureFromUsed(0, maxTokens, 'heuristic', { current: true }),
        contextBreakdown: emptyBreakdown(maxTokens),
        projectId: seed.projectId ? String(seed.projectId) : null,
        compactionState: null,
        admitted: false,
        lastDelta: null,
        lastCompactSeq: null,
        measureSeq: 0,
        _preSummaryUsed: null,
        _preSummaryBreakdown: null,
        _summaryApplied: false,
      };
      heads.set(key, head);
    } else {
      rememberProject(head, seed.projectId);
    }
    return head;
  }

  function revertSummary(head) {
    if (!head._summaryApplied) return;
    const max = head.contextPressure?.maxTokens || defaultMaxTokens;
    head.contextBreakdown = head._preSummaryBreakdown
      ? { ...head._preSummaryBreakdown }
      : buildBreakdown({ userMessages: head._preSummaryUsed || 0 }, max);
    head.contextPressure = pressureFromUsed(occupiedTokens(head.contextBreakdown), max, 'heuristic', { current: true });
    head.tokens = head.contextPressure.usedTokens;
    head._summaryApplied = false;
    head._preSummaryUsed = null;
    head._preSummaryBreakdown = null;
    head.lastDelta = null;
    head.lastCompactSeq = null;
  }

  function load() {
    heads.clear();
    open.clear();
    nextSeq = 1;
    byteLength = 0;
    if (existsSync(indexPath)) {
      const index = readJsonFile(indexPath, 'index.json');
      if (index && typeof index === 'object') {
        nextSeq = index.nextSeq || 1;
        byteLength = index.byteLength || 0;
        for (const [id, meta] of Object.entries(index.open || {})) open.set(id, meta);
      }
    }
    if (existsSync(headPath)) {
      const parsed = readJsonFile(headPath, 'head.json');
      if (parsed && typeof parsed === 'object') {
        for (const [id, head] of Object.entries(parsed.agents || {})) heads.set(id, head);
      }
    }
    let dirty = false;
    for (const [id, meta] of open) {
      const head = ensure(id, meta);
      revertSummary(head);
      head.compactionState = 'orphaned';
      head.admitted = false;
      dirty = true;
    }
    if (dirty) persist();
    return api;
  }

  function observe(input = {}) {
    const id = input.id || input.agentId;
    if (!id) throw new Error('observe requires an id');
    const head = ensure(id, input);
    const maxTokens = input.maxTokens || head.contextPressure?.maxTokens || defaultMaxTokens;
    rememberProject(head, input.projectId);
    if (input.parentId !== undefined) head.parentId = input.parentId;
    if (input.label) head.label = input.label;
    if (input.status) head.status = input.status;
    if (input.kind) head.kind = input.kind;
    if (typeof input.costUsd === 'number') head.costUsd = input.costUsd;
    if (typeof input.steps === 'number') head.steps = input.steps;
    else head.steps += 1;
    head.elapsedMs = typeof input.elapsedMs === 'number'
      ? input.elapsedMs
      : Math.max(0, now() - (head.firstSeen || now()));
    const parts = input.parts || {};
    head.contextBreakdown = buildBreakdown(parts, maxTokens);
    head.contextPressure = pressureFromUsed(occupiedTokens(head.contextBreakdown), maxTokens, 'heuristic', { current: true });
    head.tokens = head.contextPressure.usedTokens;
    head.messageCount = (head.messageCount || 0) + (input.messageCount ?? countMessages(parts));
    head.measureSeq = nextSeq;
    head.updatedAt = new Date(now()).toISOString();
    head._summaryApplied = false;
    head._preSummaryBreakdown = null;
    append('context:observe', {
      agentId: head.id,
      projectId: input.projectId || head.projectId || null,
      parentId: head.parentId,
      measureSeq: head.measureSeq,
      contextPressure: stripBody(head.contextPressure),
      contextBreakdown: stripBody(head.contextBreakdown),
    });
    persist();
    return snapshot(head.id);
  }

  function noteUsage({ agentId, pressureTokens, maxTokens, seq = null } = {}) {
    const head = ensure(agentId || 'unknown', { maxTokens });
    const sample = Math.max(0, Math.round(Number(pressureTokens) || 0));
    const sampleSeq = seq == null ? -1 : seq;
    const hasComposition = head.measureSeq > 0 || head._summaryApplied === true || head.admitted === true;
    if (hasComposition && head.lastCompactSeq != null && sampleSeq < head.lastCompactSeq) {
      head.contextPressure = { ...head.contextPressure, pressureTokens: sample, current: true };
      persist();
      return snapshot(head.id);
    }
    if (!hasComposition) {
      const max = maxTokens || head.contextPressure.maxTokens || defaultMaxTokens;
      head.contextPressure = pressureFromUsed(0, max, 'usage', { current: false, pressureTokens: sample });
      head.tokens = 0;
      head.contextBreakdown = emptyBreakdown(max);
      persist();
      return snapshot(head.id);
    }
    head.contextPressure = { ...head.contextPressure, pressureTokens: sample };
    persist();
    return snapshot(head.id);
  }

  function beginCompaction(meta = {}) {
    const id = meta.agentId || meta.id;
    if (!id) throw new Error('beginCompaction requires agentId');
    const head = ensure(id, meta);
    rememberProject(head, meta.projectId);
    const record = append('compaction:start', {
      agentId: id,
      projectId: meta.projectId || head.projectId || null,
      channelId: meta.channelId || null,
      threadId: meta.threadId || null,
      parentId: meta.parentId || head.parentId || null,
      reason: meta.reason || 'threshold',
    });
    open.set(id, { seq: record.seq, startedAt: record.ts, reason: record.reason });
    head.compactionState = 'open';
    head.admitted = false;
    head.updatedAt = record.ts;
    emit('compaction:start', record);
    persist();
    return record;
  }

  function recordCompactionSummary(meta = {}) {
    const id = meta.agentId || meta.id;
    const head = ensure(id, meta);
    rememberProject(head, meta.projectId);
    const shadowed = Math.max(0, Math.round(Number(meta.shadowedTokenCount) || 0));
    const replacement = Math.max(0, Math.round(Number(meta.replacementTokens) || 0));
    const delta = replacement - shadowed;
    const max = head.contextPressure?.maxTokens || meta.maxTokens || defaultMaxTokens;
    if (!head._summaryApplied) {
      head._preSummaryUsed = head.contextPressure?.usedTokens || 0;
      head._preSummaryBreakdown = { ...head.contextBreakdown };
      head.contextBreakdown = applyCompactionDelta(head.contextBreakdown, shadowed, replacement, max);
      head.contextPressure = pressureFromUsed(occupiedTokens(head.contextBreakdown), max, 'projected', {
        current: true,
        pressureTokens: head.contextPressure?.pressureTokens,
      });
      head.tokens = head.contextPressure.usedTokens;
      head._summaryApplied = true;
      head.lastDelta = delta;
    }
    const digest = summaryDigest(meta.summary);
    const record = append('compaction:summary', {
      agentId: id,
      projectId: meta.projectId || head.projectId || null,
      reason: meta.reason || 'threshold',
      shadowedTokenCount: shadowed,
      replacementTokens: replacement,
      delta,
      ...(digest || {}),
    });
    head.lastCompactSeq = record.seq;
    head.updatedAt = record.ts;
    emit('compaction:summary', record);
    persist();
    return record;
  }

  function finishCompaction(meta = {}) {
    const id = meta.agentId || meta.id;
    const head = ensure(id, meta);
    rememberProject(head, meta.projectId);
    const admitted = meta.admitted !== false
      && head._summaryApplied === true
      && meta.reason !== 'below-minimum'
      && meta.reason !== 'empty-summary'
      && meta.reason !== 'error';
    if (!admitted) revertSummary(head);
    const record = append('compaction:end', {
      agentId: id,
      projectId: meta.projectId || head.projectId || null,
      admitted,
      reason: meta.reason || (admitted ? 'threshold' : 'not-admitted'),
      delta: admitted ? head.lastDelta : 0,
      reclaimed: admitted ? Math.max(0, -(head.lastDelta || 0)) : 0,
    });
    open.delete(id);
    head.compactionState = admitted ? 'ended' : 'failed';
    head.admitted = admitted;
    if (!admitted) {
      head.lastDelta = null;
      head.lastCompactSeq = null;
    }
    head.updatedAt = record.ts;
    emit('compaction:end', record);
    persist();
    return record;
  }

  function snapshot(id) {
    const head = heads.get(String(id));
    if (!head) return null;
    return {
      id: head.id,
      projectId: head.projectId || null,
      parentId: head.parentId || null,
      label: head.label || head.id,
      status: head.status || 'idle',
      kind: head.kind || 'agent',
      tokens: head.tokens || 0,
      costUsd: head.costUsd || 0,
      steps: head.steps || 0,
      elapsedMs: typeof head.elapsedMs === 'number' ? head.elapsedMs : Math.max(0, now() - (head.firstSeen || now())),
      messageCount: head.messageCount || 0,
      contextPressure: {
        usedTokens: head.contextPressure?.usedTokens || 0,
        maxTokens: head.contextPressure?.maxTokens || defaultMaxTokens,
        pct: head.contextPressure?.pct || 0,
        status: head.contextPressure?.status || 'ok',
        source: head.contextPressure?.source || 'heuristic',
        current: head.contextPressure?.current !== false,
        ...(head.contextPressure?.pressureTokens != null ? { pressureTokens: head.contextPressure.pressureTokens } : {}),
      },
      contextBreakdown: stripBody(head.contextBreakdown || emptyBreakdown()),
      compactionState: head.compactionState,
      admitted: head.admitted === true,
      lastDelta: head.lastDelta,
      lastCompactSeq: head.lastCompactSeq,
    };
  }

  function publicHeads({ allowProject } = {}) {
    return [...heads.keys()].map(snapshot).filter(head => head && projectAllowed(head.projectId, allowProject));
  }

  function compactEdges(opts = {}) {
    const edges = [];
    for (const head of publicHeads(opts)) {
      if (!head.admitted || head.lastDelta == null || head.lastCompactSeq == null) continue;
      edges.push({
        id: `compact:${head.id}:${head.lastCompactSeq}`,
        from: head.id,
        to: head.id,
        kind: 'compact',
        delta: head.lastDelta,
        reclaimed: Math.max(0, -head.lastDelta),
        seq: head.lastCompactSeq,
      });
    }
    return edges;
  }

  const api = {
    load,
    observe,
    noteUsage,
    beginCompaction,
    recordCompactionSummary,
    finishCompaction,
    failCompaction: meta => finishCompaction({ ...meta, admitted: false, reason: meta?.reason || 'error' }),
    snapshot,
    publicHeads,
    compactEdges,
    paths: { eventsPath, headPath, indexPath },
  };
  return api;
}

function isRunning(id, agent, thinking) {
  const status = agent?._status || agent?.status;
  if (status === 'running' || status === 'thinking') return true;
  if (!thinking) return false;
  const list = Array.isArray(thinking) ? thinking : [...thinking];
  return list.some(key => key === id || (typeof key === 'string' && key.endsWith(`#${id}`)));
}

// A node without a current occupancy sample has no telemetry to show. Returning
// null lets the UI render an em dash instead of a misleading 0.0%.
function publicPressure(pressure, maxTokens = DEFAULT_MAX_TOKENS) {
  if (!pressure || pressure.current === false) return null;
  return {
    usedTokens: pressure.usedTokens || 0,
    maxTokens: pressure.maxTokens || maxTokens,
    pct: pressure.pct || 0,
    status: pressure.status || 'ok',
    current: true,
  };
}

const ACTIVE_TASK_STATUSES = new Set([
  'queued', 'planning', 'executing', 'reviewing', 'deferred', 'sleeping', 'awaiting_operator',
]);

function isAgentIdentity(id) {
  return typeof id === 'string' && id.length > 0 && id !== 'system';
}

// A task row has no context window of its own: its occupancy and message count
// belong to the agent executing it. Resolve that agent from the live subtask or
// the persisted dispatch breadcrumb so executing rows show real telemetry.
function subtaskAgentId(subtask) {
  return subtask?.meta?.lastDispatch?.agentId || subtask?.lastDispatch?.agentId || null;
}

function taskAgentId(task, byId) {
  const subs = Array.isArray(task.subtasks) ? task.subtasks : [];
  const activeSub = subs.find(st => st && (st.status === 'claimed' || st.status === 'executing') && isAgentIdentity(st.assignee))
    || [...subs].reverse().find(st => st && (isAgentIdentity(st.assignee) || isAgentIdentity(subtaskAgentId(st))))
    || null;
  const dispatchAgent = subtaskAgentId(activeSub)
    || subs.map(subtaskAgentId).find(isAgentIdentity)
    || task.lastDispatch?.agentId
    || task.meta?.lastDispatch?.agentId
    || null;
  for (const candidate of [activeSub?.assignee, dispatchAgent, task.assignedTo, task.agentId, task.parentId]) {
    if (isAgentIdentity(candidate) && byId.has(candidate)) return candidate;
  }
  return null;
}

export function buildFleetDag({ agents = {}, tasks = [], thinking = [], store = null, now = Date.now(), allowProject = null } = {}) {
  const headOpts = typeof allowProject === 'function' ? { allowProject } : {};
  const byId = new Map();
  for (const head of store?.publicHeads?.(headOpts) || []) {
    if (!projectAllowed(head.projectId, allowProject)) continue;
    const pressure = publicPressure(head.contextPressure);
    const hasTelemetry = pressure !== null;
    byId.set(head.id, {
      id: head.id,
      projectId: head.projectId || null,
      parentId: head.parentId || null,
      label: head.label || head.id,
      status: head.status || 'idle',
      kind: head.kind || (head.parentId ? 'subagent' : 'agent'),
      tokens: hasTelemetry ? (head.tokens || 0) : null,
      costUsd: head.costUsd || 0,
      steps: head.steps || 0,
      elapsedMs: head.elapsedMs || 0,
      messageCount: hasTelemetry ? (head.messageCount || 0) : ((head.messageCount || 0) > 0 ? head.messageCount : null),
      contextPressure: pressure,
      contextBreakdown: hasTelemetry ? (head.contextBreakdown || emptyBreakdown(head.contextPressure?.maxTokens)) : null,
    });
  }
  for (const [id, agent] of Object.entries(agents || {})) {
    if (!agent) continue;
    const existing = byId.get(id);
    const projectId = agent.projectId || agent.project || existing?.projectId || null;
    if (!projectAllowed(projectId, allowProject)) {
      if (existing) byId.delete(id);
      continue;
    }
    byId.set(id, {
      id,
      projectId,
      parentId: agent.parentId ?? existing?.parentId ?? null,
      label: agent.name || agent.label || existing?.label || id,
      status: isRunning(id, agent, thinking) ? 'running' : (agent._status || agent.status || existing?.status || 'idle'),
      kind: existing?.kind || (agent.parentId ? 'subagent' : 'agent'),
      tokens: existing?.tokens ?? null,
      costUsd: existing?.costUsd ?? 0,
      steps: existing?.steps ?? 0,
      elapsedMs: existing?.elapsedMs ?? 0,
      messageCount: existing?.messageCount ?? null,
      contextPressure: existing?.contextPressure ?? null,
      contextBreakdown: existing?.contextBreakdown ?? null,
    });
  }
  for (const task of tasks || []) {
    if (!task?.id || byId.has(task.id)) continue;
    const projectId = task.projectId || task.project || null;
    if (!projectAllowed(projectId, allowProject)) continue;
    const telemetryAgentId = taskAgentId(task, byId);
    const parentCandidate = task.parentId || task.assignedTo || task.agentId || telemetryAgentId;
    const parentId = parentCandidate && byId.has(parentCandidate) ? parentCandidate : null;
    const agentNode = telemetryAgentId ? byId.get(telemetryAgentId) : null;
    const active = ACTIVE_TASK_STATUSES.has(String(task.status || '').toLowerCase());
    const telemetry = active && agentNode
      ? {
          tokens: agentNode.tokens,
          costUsd: agentNode.costUsd,
          steps: agentNode.steps,
          elapsedMs: agentNode.elapsedMs,
          messageCount: agentNode.messageCount,
          contextPressure: agentNode.contextPressure,
          contextBreakdown: agentNode.contextBreakdown,
        }
      : {
          tokens: null,
          costUsd: null,
          steps: null,
          elapsedMs: null,
          messageCount: null,
          contextPressure: null,
          contextBreakdown: null,
        };
    byId.set(task.id, {
      id: task.id,
      projectId,
      parentId,
      label: task.title || task.name || task.id,
      status: task.status || 'pending',
      kind: 'task',
      ...telemetry,
    });
  }
  const nodes = [...byId.values()];
  if (typeof allowProject === 'function') {
    for (const node of nodes) {
      if (node.parentId && !byId.has(node.parentId)) node.parentId = null;
    }
  }
  const edges = [];
  for (const node of nodes) {
    if (!node.parentId) continue;
    if (typeof allowProject === 'function' && !byId.has(node.parentId)) continue;
    const kind = node.kind === 'task' ? 'task' : 'spawn';
    edges.push({ id: `${kind}:${node.parentId}->${node.id}`, from: node.parentId, to: node.id, kind });
  }
  for (const edge of store?.compactEdges?.(headOpts) || []) {
    if (typeof allowProject === 'function' && (!byId.has(edge.from) || !byId.has(edge.to))) continue;
    edges.push(edge);
  }
  const agentNodes = nodes.filter(node => node.kind !== 'task');
  return {
    approximate: true,
    tokenHeuristic: '4-chars-per-token',
    nodes,
    edges,
    totals: {
      agents: agentNodes.length,
      running: agentNodes.filter(node => node.status === 'running' || node.status === 'thinking').length,
      workItems: nodes.filter(node => node.kind === 'task').length,
      // Tasks inherit their executing agent's telemetry for display; totals
      // count the agents once so the same messages are not double-counted.
      messages: agentNodes.reduce((sum, node) => sum + (node.messageCount || 0), 0),
      tokensInContext: agentNodes.reduce((sum, node) => sum + (node.tokens || 0), 0),
    },
    generatedAt: new Date(now).toISOString(),
  };
}

/** Feed occupancy from a prompt the context builder already assembled. */
export function observePromptContext(store, info) {
  if (!store || typeof store.observe !== 'function' || !info?.agentId) return;
  try {
    const systemText = info.systemText || '';
    const userText = info.userText || '';
    let rest = info.joined || '';
    if (systemText && rest.startsWith(systemText)) rest = rest.slice(systemText.length);
    const at = userText ? rest.lastIndexOf(userText) : -1;
    const injected = at >= 0 ? (rest.slice(0, at) + rest.slice(at + userText.length)) : rest;
    store.observe({
      id: String(info.agentId),
      projectId: info.projectId || null,
      parentId: info.parentId || null,
      label: info.label || String(info.agentId),
      kind: info.parentId ? 'subagent' : 'agent',
      status: info.status || undefined,
      maxTokens: info.maxTokens,
      parts: {
        systemPrompt: systemText,
        userMessages: userText,
        injectedContext: injected,
        skillInjections: info.skillInjections || [],
        toolSchemas: info.toolSchemas || [],
        assistantMessages: info.assistantMessages || '',
        toolResults: info.toolResults || '',
      },
    });
  } catch { /* occupancy must not block the prompt */ }
}

/**
 * Record the prompt a live dispatch actually sent, including chat-protocol
 * turns that pass a prebuilt prompt and never call formatContext.
 * messageDelta is the new messages this observation adds; token parts replace
 * the current occupancy snapshot. Project id is stored so scoped reads stay isolated.
 */
export function recordDispatchOccupancy(store, info = {}) {
  if (!store || typeof store.observe !== 'function' || !info?.agentId) return null;
  const prompt = typeof info.prompt === 'string' ? info.prompt : '';
  const reply = typeof info.assistantText === 'string' ? info.assistantText : '';
  const inputTokens = Number.isFinite(info.inputTokens) && info.inputTokens > 0 ? Math.round(info.inputTokens) : null;
  const outputTokens = Number.isFinite(info.outputTokens) && info.outputTokens > 0 ? Math.round(info.outputTokens) : null;
  const hasBody = prompt.length > 0 || reply.length > 0 || inputTokens != null || outputTokens != null;
  if (!hasBody) return null;
  const messageCount = Number.isFinite(info.messageDelta)
    ? Math.max(0, Math.round(info.messageDelta))
    : (prompt || inputTokens != null ? 1 : 0) + (reply || outputTokens != null ? 1 : 0);
  try {
    return store.observe({
      id: String(info.agentId),
      projectId: info.projectId || null,
      parentId: info.parentId || null,
      label: info.label || String(info.agentId),
      kind: info.parentId ? 'subagent' : 'agent',
      status: info.status || undefined,
      maxTokens: info.maxTokens,
      messageCount,
      parts: {
        userMessages: inputTokens ?? prompt,
        assistantMessages: outputTokens ?? reply,
      },
    });
  } catch {
    return null;
  }
}
