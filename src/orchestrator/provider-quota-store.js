import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AtomicJsonStore, controlPlaneError, own, requireRecord } from './atomic-json-store.js';
import { providerId } from './execution-windows.js';
import { AUTO_CLAIM_DEFAULTS, evaluatePace, evaluateResetDecision } from './pace-engine.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const RETENTION = 2 * WEEK;
const scopes = ['5h', 'weekly', 'both'];
const units = ['tokens', 'turns'];
const knownWindows = { '5h': 5 * HOUR, weekly: WEEK };
const invalid = message => controlPlaneError(400, 'INVALID_QUOTA', message);
const defaultWindow = (id, windowMs, resetMode) => ({
  id, windowMs, resetMode, unit: 'tokens', ceiling: null, resetAt: null, source: 'operator',
});
const iso = timestamp => new Date(timestamp).toISOString();
const finite = value => Number.isFinite(value) && value >= 0;
function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) throw invalid('Expected an ISO timestamp');
  return iso(Date.parse(value));
}
function assertFields(body, allowed) {
  for (const field of Object.keys(requireRecord(body))) {
    if (!allowed.includes(field)) throw invalid('Unknown or read-only quota field: ' + field);
  }
}

function defaultBudget(id, metering) {
  const provider = id.split(':')[0];
  const session = ['claude', 'glm', 'antigravity:gemini'].includes(id) || provider === 'claude';
  const weekly = session || ['codex', 'grok', 'antigravity:argon', 'antigravity:claude-gpt'].includes(id);
  const windows = metering === 'electricity' ? [] : [
    ...(session ? [defaultWindow('5h', 5 * HOUR, 'rolling')] : []),
    ...(weekly ? [defaultWindow('weekly', WEEK, 'fixed')] : []),
  ];
  return { bucketKey: id, provider, accountId: 'default', metering, windows, pacingEnabled: true,
    reserveFloorPct: 15, peakMultiplier: null, bankedResets: [], completedResets: [], autoClaim: { ...AUTO_CLAIM_DEFAULTS } };
}

export class ProviderQuotaStore {
  constructor(baseDir, { executionWindows, onReset = () => {} } = {}) {
    this.store = new AtomicJsonStore(join(baseDir, 'provider-quotas.json'), { buckets: {} });
    this.executionWindows = executionWindows;
    this.onReset = onReset;
    this.known = new Map();
    this.dispatches = new Map();
  }

  register(id, { local = false, modelCap = null } = {}) {
    if (!id) return;
    providerId(id);
    const budget = defaultBudget(id, local ? 'electricity' : 'metered');
    if (!local && id.startsWith('gemini:') && finite(modelCap)) {
      budget.windows.push({ ...defaultWindow('daily', DAY, 'rolling'), unit: 'turns', ceiling: modelCap, source: 'configured_dispatch_cap' });
    }
    this.known.set(id, budget);
  }

  bucket(state, id) {
    providerId(id);
    if (!own(state.buckets, id)) state.buckets[id] = {
      budget: structuredClone(this.known.get(id) ?? defaultBudget(id, 'metered')), turns: [], authoritative: null, since: {},
    };
    return state.buckets[id];
  }

  read(id) {
    providerId(id);
    const record = own(this.store.value.buckets, id);
    return record || { budget: structuredClone(this.known.get(id) ?? defaultBudget(id, 'metered')), turns: [], authoritative: null, since: {} };
  }

  put(id, body) {
    assertFields(body, ['metering', 'pacingEnabled', 'reserveFloorPct', 'peakMultiplier', 'windows', 'window5h', 'windowWeekly']);
    return this.store.transact(state => {
      const { budget } = this.bucket(state, id);
      for (const key of ['metering', 'pacingEnabled', 'reserveFloorPct', 'peakMultiplier']) {
        if (Object.hasOwn(body, key)) budget[key] = body[key];
      }
      if (!['metered', 'electricity'].includes(budget.metering) || typeof budget.pacingEnabled !== 'boolean' ||
          !finite(budget.reserveFloorPct) || budget.reserveFloorPct > 50 || (budget.peakMultiplier !== null && (!finite(budget.peakMultiplier) || budget.peakMultiplier > 1))) {
        throw invalid('Invalid metering, pacing, reserve floor, or peak multiplier');
      }
      if (body.windows !== undefined && (!Array.isArray(body.windows) || body.windows.length > 12)) throw invalid('Provide up to 12 quota windows');
      const updates = [...(body.windows || [])];
      if (body.window5h !== undefined) updates.push({ ...requireRecord(body.window5h), id: '5h' });
      if (body.windowWeekly !== undefined) updates.push({ ...requireRecord(body.windowWeekly), id: 'weekly' });
      for (const input of updates) {
        assertFields(input, ['id', 'windowMs', 'resetMode', 'unit', 'ceiling', 'resetAt', 'source']);
        const windowId = input.id;
        if (typeof windowId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(windowId)) throw invalid('Invalid window ID');
        const index = budget.windows.findIndex(window => window.id === windowId);
        const prev = budget.windows[index] || defaultWindow(windowId, own(knownWindows, windowId), windowId === 'weekly' ? 'fixed' : 'rolling');
        if ((input.source !== undefined && input.source !== 'operator') ||
            (input.resetAt != null && input.source !== 'operator')) throw invalid('An operator reset requires source operator');
        const window = { ...prev, ...input, source: 'operator' };
        if (!Number.isSafeInteger(window.windowMs) || window.windowMs < 60_000 || window.windowMs > RETENTION ||
            (own(knownWindows, windowId) && window.windowMs !== knownWindows[windowId]) ||
            !['fixed', 'rolling'].includes(window.resetMode) || !units.includes(window.unit) ||
            (window.ceiling !== null && !finite(window.ceiling))) throw invalid('Invalid quota window');
        if (window.resetAt !== null) window.resetAt = timestamp(window.resetAt);
        if (index < 0) budget.windows.push(window);
        else budget.windows[index] = window;
      }
      if (budget.windows.length > 12) throw invalid('Provide up to 12 quota windows');
      return budget;
    });
  }

  calibrate(id, body) {
    assertFields(body, ['windowId', 'ceiling', 'unit']);
    if (body.ceiling === undefined || !units.includes(body.unit)) throw invalid('Calibration requires ceiling and unit');
    this.put(id, { windows: [{ id: body.windowId, ceiling: body.ceiling, unit: body.unit }] });
    return this.telemetry(id);
  }

  recordDispatch(id, at = Date.now()) { this.dispatches.set(id, at); }

  recordTurn({ bucketKey, at = Date.now(), inputTokens = null, outputTokens = null, confidence = null, dispatchId = randomUUID() }) {
    if (!bucketKey || !Number.isFinite(at)) return;
    const current = this.read(bucketKey);
    if (current.turns.some(turn => turn.dispatchId === dispatchId)) return;
    this.store.transact(state => {
      const record = this.bucket(state, bucketKey);
      record.turns = record.turns.filter(turn => turn.at > at - RETENTION);
      record.turns.push({ at, inputTokens: finite(inputTokens) ? inputTokens : null,
        outputTokens: finite(outputTokens) ? outputTokens : null, confidence, dispatchId });
    });
    this.recordDispatch(bucketKey, Math.max(at, this.dispatches.get(bucketKey) ?? -Infinity));
  }

  noteAuthoritative(id, { resetAt, source = 'stderr_reset', exhausted = true, windowId = null, remaining = null, limit = null,
    unit = null, observedAt = Date.now(), retryAfterSec = null }) {
    resetAt = timestamp(resetAt);
    if (Date.parse(resetAt) <= observedAt || this.read(id).budget.metering === 'electricity') return;
    this.store.transact(state => {
      const record = this.bucket(state, id);
      if (Date.parse(record.authoritative?.observedAt) > observedAt) return;
      record.authoritative = { source, resetAt, exhausted, windowId, remaining: finite(remaining) ? remaining : null,
        limit: finite(limit) ? limit : null, unit, observedAt: iso(observedAt), retryAfterSec };
    });
  }

  rollover(id, now) {
    const { budget, authoritative } = this.read(id);
    const due = budget.windows.filter(window => window.resetAt && Date.parse(window.resetAt) <= now);
    const authoritativeDue = authoritative && Date.parse(authoritative.resetAt) <= now;
    if (!due.length && !authoritativeDue) return;
    const completed = this.store.transact(state => {
      const record = this.bucket(state, id);
      const completed = [];
      for (const window of record.budget.windows) {
        if (!window.resetAt || Date.parse(window.resetAt) > now) continue;
        const at = Date.parse(window.resetAt);
        const latest = at + Math.floor((now - at) / window.windowMs) * window.windowMs;
        record.since[window.id] = latest;
        window.resetAt = iso(latest + window.windowMs);
        completed.push(this.recordReset(record, { kind: 'provider_rollover', scope: window.id,
          resetAt: iso(latest), reason: 'Configured provider reset boundary passed', recoveredFromPct: null }));
      }
      if (authoritativeDue) {
        record.authoritative = null;
        const at = Date.parse(authoritative.resetAt);
        if (authoritative.windowId) record.since[authoritative.windowId] = Math.max(at, own(record.since, authoritative.windowId) ?? 0);
        if (!completed.some(reset => reset.scope === authoritative.windowId)) {
          completed.push(this.recordReset(record, { kind: 'provider_rollover',
            scope: authoritative.windowId || 'unknown', resetAt: authoritative.resetAt,
            reason: 'Observed provider reset boundary passed', recoveredFromPct: null }));
        }
      }
      return completed;
    });
    for (const reset of completed) this.onReset(id, reset);
  }

  recordReset(record, reset) {
    const entry = { id: randomUUID(), ...reset };
    record.budget.completedResets.push(entry);
    return entry;
  }

  // Keep observations and ledger projections visible independently.
  telemetry(id, { now = Date.now(), queuedWorkNeedsProvider = false, ...paceOptions } = {}) {
    this.rollover(id, now);
    const { budget, turns, authoritative, since } = this.read(id);
    const windows = budget.windows.map(window => {
      const observed = authoritative?.windowId === window.id && (!authoritative.unit || authoritative.unit === window.unit) ? authoritative : null;
      const start = Math.max(own(since, window.id) ?? -Infinity, window.resetAt ? Date.parse(window.resetAt) - window.windowMs : now - window.windowMs);
      const valid = turns.filter(turn => turn.at >= start && turn.at <= now &&
        (window.resetAt || window.resetMode !== 'rolling' || turn.at > now - window.windowMs) &&
        (window.unit === 'turns' || (turn.confidence === 'exact' && (turn.inputTokens !== null || turn.outputTokens !== null))));
      const unitsFor = turn => window.unit === 'turns' ? 1 : (turn.inputTokens ?? 0) + (turn.outputTokens ?? 0);
      const used = valid.reduce((sum, turn) => sum + unitsFor(turn), 0);
      const burnRatePerHour = valid.filter(turn => turn.at > now - HOUR).reduce((sum, turn) => sum + unitsFor(turn), 0);
      const ledgerRemaining = window.ceiling === null ? null : Math.max(0, window.ceiling - used);
      const remaining = observed?.remaining ?? ledgerRemaining;
      const ceiling = observed?.limit ?? window.ceiling;
      const oldest = valid.reduce((at, turn) => Math.min(at, turn.at), Infinity);
      const rollingReset = window.resetMode === 'rolling' && Number.isFinite(oldest) ? iso(oldest + window.windowMs) : null;
      const resetAt = observed?.resetAt ?? window.resetAt ?? rollingReset;
      const projection = remaining === null ? null : { remaining,
        method: observed?.remaining != null ? 'authoritative_remaining' : 'ledger_vs_ceiling' };
      return { ...window, ceiling, used, ledgerRemaining, remaining, projection, resetAt,
        remainingPct: ceiling > 0 && remaining !== null ? Math.min(100, remaining / ceiling * 100) : null,
        usedPct: window.ceiling > 0 ? Math.min(100, used / window.ceiling * 100) : null,
        burnRatePerHour, averageTurnCost: valid.length ? used / valid.length : null,
        hoursUntilReset: resetAt ? Math.max(0, (Date.parse(resetAt) - now) / HOUR) : null,
        hoursUntilExhaustion: remaining !== null && burnRatePerHour > 0 ? remaining / burnRatePerHour : null };
    });
    const window5h = windows.find(window => window.id === '5h') ?? null;
    const windowWeekly = windows.find(window => window.id === 'weekly') ?? null;
    const providerWindow = this.executionWindows?.providerStatus(id, now);
    const multiplier = providerWindow?.offPeak === false ? (budget.peakMultiplier ?? providerWindow.multiplier) : 1;
    const lastDispatchAt = this.dispatches.get(id) ?? turns.at(-1)?.at ?? null;
    const pace = evaluatePace({ budget, windows, authoritative, peakMultiplier: multiplier, now, lastDispatchAt, ...paceOptions });
    const telemetry = { bucketKey: id, metering: budget.metering, authoritative, windows, window5h, windowWeekly,
      projection: (windowWeekly || window5h || windows[0])?.projection ?? null, ...pace };
    telemetry.resetDecision = evaluateResetDecision({ budget, telemetry, queuedWorkNeedsProvider, now });
    return telemetry;
  }

  all(options = {}) {
    const ids = new Set([...this.known.keys(), ...Object.keys(this.store.value.buckets)]);
    const telemetry = {};
    const budgets = {};
    for (const id of ids) {
      telemetry[id] = this.telemetry(id, { ...options, queuedWorkNeedsProvider: options.needsProvider?.(id) ?? false });
      budgets[id] = structuredClone(this.read(id).budget);
    }
    return { budgets, telemetry };
  }

  addReset(id, body, now = Date.now()) {
    assertFields(body, ['scope', 'expiresAt', 'source']);
    const { scope, source = 'operator' } = body;
    const expiresAt = timestamp(body.expiresAt);
    if (!scopes.includes(scope) || Date.parse(expiresAt) <= now || typeof source !== 'string' || !source.trim() || source.length > 200) {
      throw invalid('Provide a scope, future expiry, and source');
    }
    return this.store.transact(state => {
      const bank = this.bucket(state, id).budget.bankedResets;
      const entry = { id: randomUUID(), scope, expiresAt, source, addedAt: iso(now) };
      bank.push(entry);
      return entry;
    });
  }

  deleteReset(id, resetId) {
    return this.store.transact(state => {
      const bank = this.bucket(state, id).budget.bankedResets;
      const index = bank.findIndex(reset => reset.id === resetId);
      if (index < 0) throw controlPlaneError(404, 'RESET_NOT_FOUND', 'Banked reset not found');
      bank.splice(index, 1);
      return { deleted: resetId };
    });
  }

  setAutoClaim(id, body) {
    assertFields(body, Object.keys(AUTO_CLAIM_DEFAULTS));
    return this.store.transact(state => {
      const { budget } = this.bucket(state, id);
      const next = { ...budget.autoClaim, ...body };
      if (typeof next.enabled !== 'boolean' || !finite(next.minRemainingWeeklyHoursToClaim) ||
          !finite(next.expireRescueHours) || !finite(next.minUsedPctToRescueExpiry) || next.minUsedPctToRescueExpiry > 100) {
        throw invalid('Invalid auto-claim policy');
      }
      budget.autoClaim = next;
      return next;
    });
  }

  claim(id, resetId, { kind = 'manual_claim', reason = 'Operator claimed a banked reset', now = Date.now() } = {}) {
    const telemetry = this.telemetry(id, { now });
    const result = this.store.transact(state => {
      const record = this.bucket(state, id);
      const index = record.budget.bankedResets.findIndex(reset => reset.id === resetId);
      if (index < 0) throw controlPlaneError(404, 'RESET_NOT_FOUND', 'Banked reset not found');
      const reset = record.budget.bankedResets[index];
      if (Date.parse(reset.expiresAt) <= now) throw controlPlaneError(409, 'RESET_EXPIRED', 'Banked reset expired');
      const windows = record.budget.windows.filter(window => scopes.slice(0, 2).includes(window.id) &&
        (reset.scope === 'both' || reset.scope === window.id));
      if (!windows.length || record.budget.metering === 'electricity') throw controlPlaneError(409, 'NO_RESET_WINDOW', 'No metered window matches the banked reset');
      const percentages = telemetry.windows.filter(window => windows.some(target => target.id === window.id))
        .map(window => window.remainingPct).filter(value => value !== null);
      for (const window of windows) {
        record.since[window.id] = now + 1;
        if (window.resetMode === 'fixed' || window.resetAt) window.resetAt = iso(now + window.windowMs);
      }
      if (Date.parse(record.authoritative?.resetAt) > now &&
          (reset.scope === 'both' || reset.scope === record.authoritative.windowId)) {
        record.authoritative = null;
      }
      record.budget.bankedResets.splice(index, 1);
      return this.recordReset(record, { kind, scope: reset.scope, resetAt: iso(now), reason, bankedResetId: resetId,
        recoveredFromPct: percentages.length ? Math.min(...percentages) : null });
    });
    this.onReset(id, result);
    return result;
  }

  maybeAutoClaim(id, { now = Date.now(), queuedWorkNeedsProvider = false } = {}) {
    const { budget } = this.read(id);
    if (!budget.autoClaim.enabled || budget.metering === 'electricity') return null;
    const { resetDecision: decision } = this.telemetry(id, { now, queuedWorkNeedsProvider });
    if (!['claim_now', 'rescue_expiring'].includes(decision.recommendation)) return null;
    return this.claim(id, decision.bestResetId, { kind: 'auto_claim', reason: decision.reason, now });
  }
}

// A bucket needs work when it has at least one seat eligible for a queued
// subtask. Respect manual assignment, role, roster, allocation and windows.
export function quotaWorkDemand({ stateManager, taskManager, campaignManager, agents, bucketFor, allowsRole, allowsRoster, isPaused }) {
  const needed = new Set();
  const seats = Object.entries(agents ?? {}).filter(([id, agent]) => agent.role !== 'governor' &&
    (!agent._status || ['active', 'idle'].includes(agent._status)) && !isPaused?.(id));
  for (const project of stateManager?.listProjects?.() ?? []) {
    if (project.sealed || project.allocation === 0 ||
        stateManager.isProjectAdmittedForAutonomousWork?.(project.id) === false) continue;
    for (const task of taskManager?.listTasks?.(project.id) ?? []) {
      if (!['queued', 'executing', 'planning'].includes(task.status)) continue;
      if (task.campaignId && ['paused', 'retired', 'completed', 'failed'].includes(
        campaignManager?.getCampaign?.(project.id, task.campaignId)?.status)) continue;
      const subtasks = task.subtasks ?? taskManager.getTask?.(project.id, task.id)?.subtasks ?? [];
      for (const subtask of subtasks) {
        if (subtask.status !== 'queued') continue;
        const role = subtask.suggestedRole || 'developer';
        const candidates = new Set();
        const priority = stateManager.getEffectiveAgentPriority?.(project.id);
        for (const [id, seat] of seats) {
          if (subtask.assignee && subtask.assignee !== id) continue;
          if (priority?.strict && priority.ranks?.length && !priority.ranks.includes(id)) continue;
          if (!allowsRole(seat.role, role) || !allowsRoster(project.agents, id, seat, role)) continue;
          const bucket = bucketFor(seat);
          if (bucket && stateManager.isProjectAdmittedForAutonomousWork?.(project.id, Date.now(), bucket) !== false) candidates.add(bucket);
        }
        if (candidates.size === 1) needed.add(candidates.values().next().value);
      }
    }
  }
  return needed;
}
