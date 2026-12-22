import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AtomicJsonStore, controlPlaneError, own } from './atomic-json-store.js';
import { previewProjectRetirement, retireProject, reviveProject, validateReason } from './retirement.js';
import { previewDisposableWorktrees } from './git-worktrees.js';

const exits = {
  active: ['tabled', 'completed', 'abandoned'],
  tabled: ['active', 'completed', 'abandoned'],
  completed: ['active', 'archived'],
  abandoned: ['active', 'archived'],
  archived: [],
};
const terminal = new Set(['completed', 'abandoned', 'archived']);
const conflict = (code, message, blockers = []) => controlPlaneError(409, code, message, { blockers });
const timestamp = () => new Date().toISOString();

function failedBeforeEffects(operation) {
  // A failed operation that never recorded an item has no side effects to
  // resume. A later transition may supersede it. Any recorded item (a partial
  // retirement, evidence pin, schedule skip) must keep the same operation so
  // retry stays idempotent.
  return operation?.phase === 'failed' && Object.keys(operation.items ?? {}).length === 0;
}
function setProjectRecord(records, id, value) {
  Object.defineProperty(records, id, { value, enumerable: true, configurable: true, writable: true });
}

export class ProjectLifecycle {
  constructor(baseDir, stateManager) {
    this.store = new AtomicJsonStore(join(baseDir, 'project-lifecycle.json'), { projects: {}, operations: {} });
    this.stateManager = stateManager;
    this.services = {};
    this.running = new Set();
    this.retirementRevival = new Set();
  }

  configure(services) { Object.assign(this.services, services); }

  restoreRetiredProject(id, revive) {
    if (this.retirementRevival.has(id)) return revive();
    this.retirementRevival.add(id);
    try { return revive(); } finally { this.retirementRevival.delete(id); }
  }


  get(id) {
    const config = this.stateManager.getProject(id);
    if (!config) return null;
    return structuredClone(own(this.store.value.projects, id) ?? {
      state: config.retired ? 'abandoned' : 'active', version: 0, changedAt: config.retired?.at ?? null,
      changedBy: config.retired?.by ?? null, reason: config.retired?.reason ?? null,
      savedAllocation: config.retired?.snapshot?.allocation ?? null, archivedFrom: null, finalSnapshotId: null,
      operationId: null, resumedAt: null,
    });
  }

  isHeld(id) {
    const lifecycle = this.get(id);
    return Boolean(lifecycle && (lifecycle.state !== 'active' || lifecycle.operationId));
  }

  isReadOnly(id) {
    const lifecycle = this.get(id);
    if (!lifecycle) return false;
    const operation = this.operation(lifecycle.operationId);
    return terminal.has(lifecycle.state) || terminal.has(operation?.to);
  }

  operation(id) { return structuredClone(own(this.store.value.operations, id) ?? null); }

  info(id) {
    const lifecycle = this.get(id);
    if (!lifecycle) throw controlPlaneError(404, 'PROJECT_NOT_FOUND', 'Project not found');
    const config = this.stateManager.getProject(id);
    return { ...lifecycle, effectiveAllocation: this.isHeld(id) ? 0 : config.allocation ?? 100,
      allowedTransitions: config.sealed ? [] : lifecycle.state === 'archived'
        ? [lifecycle.archivedFrom].filter(Boolean) : exits[lifecycle.state],
      operation: this.operation(lifecycle.operationId),
    };
  }

  preview(id, to) {
    const lifecycle = this.info(id);
    const project = this.stateManager.getProject(id);
    if (!Object.hasOwn(exits, to)) throw controlPlaneError(400, 'INVALID_TRANSITION', 'Unknown lifecycle state');
    const { campaignManager, taskManager, snapshotManager, loopStore } = this.services;
    const retirement = previewProjectRetirement({ campaignManager, taskManager, stateManager: this.stateManager }, { projectId: id });
    const campaigns = campaignManager?.listCampaigns?.(id) ?? [];
    const tasks = (taskManager?.listTasks?.(id) ?? []).filter(task => !['done', 'failed', 'cancelled', 'completed'].includes(task.status));
    const live = snapshotManager?.listLiveAttempts?.(id) ?? [];
    const runs = (loopStore?.listRuns?.() ?? []).filter(run => run.provenance?.scope?.projectId === id && run.phase !== 'terminal');
    const blockers = [];
    if (!lifecycle.allowedTransitions.includes(to)) blockers.push({ code: 'TRANSITION_NOT_ALLOWED' });
    if (terminal.has(to) && to !== lifecycle.archivedFrom) {
      const shared = campaigns.filter(campaign => (campaign.projectIds?.length ?? 0) > 1 &&
        !['completed', 'failed', 'retired'].includes(campaign.status));
      if (shared.length) blockers.push({ code: 'SHARED_CAMPAIGNS', campaigns: shared.map(({ id, projectIds }) => ({ id, projectIds })) });
    }
    if (to === 'completed' && lifecycle.state !== 'archived') {
      if (tasks.length) blockers.push({ code: 'UNRESOLVED_TASKS', taskIds: tasks.map(task => task.id) });
      if (retirement.campaigns.length) blockers.push({ code: 'UNRESOLVED_CAMPAIGNS', campaignIds: retirement.campaigns.map(campaign => campaign.id) });
      const pending = runs.filter(run => !['running', 'finalizing', 'cancelling'].includes(run.phase));
      if (pending.length) blockers.push({ code: 'UNRESOLVED_RUNS', runIds: pending.map(run => run.runId) });
    }
    return { ...retirement, to, lifecycle, blockers, liveAttempts: live, runs: runs.map(({ runId, phase }) => ({ runId, phase })),
      cleanup: to === 'abandoned' ? previewDisposableWorktrees(project.projectDir, {
        shared: (this.stateManager.listProjects?.() ?? []).some(other => other.id !== id && other.projectDir &&
          (other.projectDir === project.projectDir || other.gitRepoRoot === project.projectDir)),
      }) : [] };
  }

  async transition(id, { to, reason = '', expectedVersion, idempotencyKey = null, legacy = false, reviveCampaigns = true }, actor) {
    const lifecycle = this.info(id);
    if (typeof reason !== 'string' || reason.length > 4000) throw controlPlaneError(400, 'INVALID_REASON', 'Provide a reason of up to 4000 characters');
    reason = reason.trim();
    if (!legacy && !Number.isSafeInteger(expectedVersion)) throw controlPlaneError(400, 'INVALID_VERSION', 'expectedVersion must be an integer');
    if (idempotencyKey !== null && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200)) {
      throw controlPlaneError(400, 'INVALID_IDEMPOTENCY_KEY', 'Invalid Idempotency-Key');
    }
    if (idempotencyKey) {
      const prior = Object.values(this.store.value.operations).find(operation =>
        operation.projectId === id && operation.actor === actor && operation.idempotencyKey === idempotencyKey);
      if (prior) {
        if (prior.to !== to || prior.reason !== reason || (!legacy && prior.expectedVersion !== expectedVersion)) {
          throw conflict('IDEMPOTENCY_CONFLICT', 'Idempotency-Key already identifies a different transition');
        }
        return await this.advance(prior.id);
      }
    }
    const superseded = failedBeforeEffects(lifecycle.operation) ? lifecycle.operation : null;
    if (lifecycle.operation && !superseded) {
      const current = lifecycle.operation;
      if (current.to === to && current.reason === reason && current.actor === actor &&
          (legacy || (!current.idempotencyKey && !idempotencyKey && current.expectedVersion === expectedVersion))) {
        return await this.advance(current.id);
      }
      if (!legacy && lifecycle.version !== expectedVersion) throw conflict('STALE_LIFECYCLE', 'The project lifecycle changed');
      throw conflict('TRANSITION_IN_PROGRESS', 'A lifecycle transition is in progress', [{ code: 'PENDING_TRANSITION', operationId: current.id }]);
    }
    if (!legacy && lifecycle.version !== expectedVersion) throw conflict('STALE_LIFECYCLE', 'The project lifecycle changed');
    if (legacy || to === 'abandoned' || (to === 'active' && lifecycle.state === 'abandoned')) {
      const valid = validateReason(reason);
      if (!valid.ok) throw controlPlaneError(400, 'INVALID_REASON', valid.error);
    }
    if (legacy && lifecycle.state === to) {
      return { lifecycle, operation: null, legacyResult: { retired: this.stateManager.getProject(id).retired,
        chain: [{ step: 'precheck', status: 'skipped', detail: 'Project already has the requested lifecycle state' }] } };
    }

    if (to === 'active' && lifecycle.state === 'completed' && !reason) {
      throw controlPlaneError(400, 'INVALID_REASON', 'A reopening reason is required');
    }
    const preview = this.preview(id, to);
    if (preview.blockers.length) throw conflict('LIFECYCLE_BLOCKED', 'The lifecycle transition has blockers', preview.blockers);
    if (['completed', 'archived'].includes(to) && !this.services.snapshotManager?.createProjectEvidence) {
      throw controlPlaneError(503, 'EVIDENCE_UNAVAILABLE', 'Verified project snapshots are unavailable');
    }
    const config = this.stateManager.getProject(id);
    const operation = { id: randomUUID(), projectId: id, from: lifecycle.state, to, reason, actor,
      idempotencyKey, expectedVersion: expectedVersion ?? lifecycle.version, reviveCampaigns, phase: 'draining', startedAt: timestamp(),
      prior: { allocation: lifecycle.savedAllocation ?? config.allocation ?? 100,
        mode: config.retired?.snapshot?.mode ?? config.mode ?? 'static' },
      campaignIds: preview.campaigns.map(campaign => campaign.id), items: {} };
    this.store.transact(state => {
      if (superseded) Object.assign(state.operations[superseded.id], { phase: 'superseded', supersededBy: operation.id });
      state.operations[operation.id] = operation;
      setProjectRecord(state.projects, id, { ...lifecycleRecord(lifecycle), version: lifecycle.version + 1, operationId: operation.id });
    });
    this.notify(id);
    return await this.advance(operation.id);
  }

  async advance(operationId) {
    const operation = this.operation(operationId);
    const { projectId: id, to, from, prior } = operation;
    const lifecycle = this.info(id);
    if (['committed', 'superseded'].includes(operation.phase)) return { lifecycle, operation, legacyResult: operation.legacyResult, pending: false };
    if (this.running.has(id)) return { lifecycle, operation, legacyResult: operation.legacyResult,
      pending: ['draining', 'applying'].includes(operation.phase) };
    if (lifecycle.operationId && lifecycle.operationId !== operationId) {
      throw conflict('TRANSITION_IN_PROGRESS', 'A lifecycle transition is in progress', [{ code: 'PENDING_TRANSITION', operationId: lifecycle.operationId }]);
    }
    if (!lifecycle.operationId && (lifecycle.state !== from || lifecycle.version !== operation.expectedVersion + 1)) {
      throw conflict('STALE_LIFECYCLE', 'The project lifecycle changed');
    }
    this.running.add(id);
    try {
      const { campaignManager, taskManager, snapshotManager, loopStore, scheduleManager } = this.services;
      const live = (snapshotManager?.listLiveAttempts?.(id) ?? []).concat(this.services.listLiveAttempts?.(id) ?? []);
      const unresolved = loopStore?.listRuns?.().some(run =>
        run.phase !== 'terminal' && run.provenance?.scope?.projectId === id &&
        loopStore.findUnresolvedEffectForLoop?.(run.pin?.loopId));
      if (live.length || unresolved || this.services.isRepoBusy?.(id)) {
        return { lifecycle, operation, pending: true };
      }
      this.store.transact(state => {
        Object.assign(state.operations[operationId], { phase: 'applying', error: null });
        if (state.projects[id]) state.projects[id].operationId = operationId;
      });
      const track = (key, value) => this.store.transact(state => { state.operations[operationId].items[key] = value; });
      const deps = { campaignManager, taskManager, stateManager: this.stateManager };
      let legacyResult = operation.items.retirement;
      let finalSnapshotId = lifecycle.finalSnapshotId;
      if (to === 'abandoned' && from !== 'archived' && !legacyResult) {
        const result = retireProject(deps, { projectId: id, reason: operation.reason, operatorId: operation.actor,
          savedSnapshot: prior, campaignIds: operation.campaignIds, completedCampaigns: operation.items.campaigns ?? {},
          onCampaign: details => {
            operation.items.campaigns = { ...operation.items.campaigns, [details.id]: details };
            track('campaigns', operation.items.campaigns);
          } });
        if (!result.ok) throw controlPlaneError(409, 'RETIREMENT_INCOMPLETE', result.error, {
          blockers: [{ code: 'RETIREMENT_STEP_FAILED' }], chain: result.chain,
        });
        track('retirement', result);
        legacyResult = result;
      }
      if (to === 'active') {
        if (from !== 'abandoned') {
          this.stateManager.restoreProjectAllocation(id, prior.allocation);
          legacyResult = { restored: prior, chain: [], revivedCampaigns: [] };
        }
        if (from === 'abandoned' && !legacyResult) {
          const result = reviveProject(deps, { projectId: id, reason: operation.reason, operatorId: operation.actor,
            reviveCampaigns: operation.reviveCampaigns });
          if (!result.ok) throw controlPlaneError(409, 'REVIVE_INCOMPLETE', result.error, {
            blockers: [{ code: 'REVIVE_STEP_FAILED' }], chain: result.chain,
          });
          track('retirement', result);
          legacyResult = result;
        }
        if (!operation.items.schedules) {
          const resumedAt = timestamp();
          scheduleManager?.skipMissed?.(id, new Date(resumedAt));
          this.services.skipLoopOccurrences?.(id, resumedAt);
          track('schedules', resumedAt);
          operation.items.schedules = resumedAt;
        }
      }
      if ((to === 'completed' && from !== 'archived') || to === 'archived') {
        if (to === 'completed') {
          const blockers = this.preview(id, to).blockers;
          if (blockers.length) throw conflict('LIFECYCLE_BLOCKED', 'The project has unresolved work', blockers);
        }
        finalSnapshotId = operation.items.evidence ?? (await snapshotManager.createProjectEvidence(id, {
          reason: operation.reason || 'Project ' + to, operationId, kind: to,
          loopRuns: (loopStore?.listRuns?.() ?? []).filter(run => run.provenance?.scope?.projectId === id),
          prs: this.services.prStore?.listPRs?.(id) ?? [],
        })).snapshotId;
        if (!operation.items.evidence) track('evidence', finalSnapshotId);
      }
      if (from === 'archived' && !snapshotManager?.verifyProjectEvidence?.(id, finalSnapshotId)) {
        throw conflict('EVIDENCE_UNAVAILABLE', 'The archive could not be verified');
      }
      const next = {
        state: to, version: lifecycle.version, changedAt: timestamp(), changedBy: operation.actor,
        reason: operation.reason || null, savedAllocation: to === 'active' ? null : prior.allocation,
        archivedFrom: to === 'archived' ? from : null, finalSnapshotId, operationId: null,
        resumedAt: operation.items.schedules ?? lifecycle.resumedAt,
      };
      this.store.transact(state => {
        setProjectRecord(state.projects, id, next);
        Object.assign(state.operations[operationId], { phase: 'committed', completedAt: next.changedAt, legacyResult: legacyResult ?? null });
      });
      this.notify(id);
      return { lifecycle: this.info(id), operation: this.operation(operationId), legacyResult };
    } catch (error) {
      this.store.transact(state => {
        const op = state.operations[operationId];
        if (op) {
          Object.assign(op, { phase: 'failed', error: { code: error.code || 'TRANSITION_FAILED', message: error.message } });
          if (failedBeforeEffects(op) && state.projects[id]?.operationId === operationId) {
            state.projects[id].operationId = null;
          }
        }
      });
      if (!error.controlPlane && Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 500) {
        error.controlPlane = true;
      }
      throw error;
    } finally { this.running.delete(id); }
  }

  notify(id) {
    try { this.services.onChange?.(id); }
    catch (error) { this.services.onError?.(id, error); }
  }

  updateOperation(id, patch) {
    this.store.transact(state => Object.assign(state.operations[id], patch));
  }

  async advancePending() {
    for (const opId of Object.keys(this.store.value.operations)) {
      const operation = this.operation(opId);
      if (operation && ['draining', 'applying'].includes(operation.phase)) {
        try { await this.advance(operation.id); } catch (error) { this.services.onError?.(operation.projectId, error); }
      }
    }
  }
}

function lifecycleRecord({ state, version, changedAt, changedBy, reason, savedAllocation, archivedFrom, finalSnapshotId, operationId, resumedAt }) {
  return { state, version, changedAt, changedBy, reason, savedAllocation, archivedFrom, finalSnapshotId, operationId, resumedAt };
}
