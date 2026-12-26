/**
 * Read-only operations for the disarmed Meta-Autonomy loop packs.
 *
 * Instantiation requires every http node's operationId to be present in the
 * template registries. These adapters are that registration. They never write
 * and they fail closed unless params.operationId is listed on the project
 * (verifiedOperations or operationIds). Health reports healthy:false; the
 * list and digest reads throw rather than emit an empty success.
 */

import { collectSelfAuditSnapshot } from '../orchestrator/self-audit-harvester.js';

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const NUDGEABLE_PR_STATUSES = new Set(['open', 'changes-requested', 'approved']);
const DONE_TASK_STATUSES = new Set(['done', 'completed']);
const MAX_CAMPAIGNS = 100;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._~^/@:+-]+$/;
const MAX_GIT_REF_LENGTH = 256;
const MIN_MAX_FINDINGS = 1;
const MAX_MAX_FINDINGS = 50;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120_000;

function refuse(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export function projectAllowsOperation(project, operationId) {
  if (!project || typeof operationId !== 'string' || !operationId) return false;
  const verified = Array.isArray(project.verifiedOperations) ? project.verifiedOperations : [];
  const registered = Array.isArray(project.operationIds) ? project.operationIds : [];
  return verified.includes(operationId) || registered.includes(operationId);
}

/**
 * Build live, read-only telemetry accessor functions for `createMetaAutonomyOperations`.
 * Absent sources remain `undefined` so `self-audit-snapshot@1` reports explicit `unavailable`
 * status rather than fabricating zeros.
 *
 * @param {{
 *   agentCooldowns?: Map<string, object> | Array<object> | Record<string, object> | Function | null,
 *   timelineStore?: { query?: Function } | null,
 *   telemetryStore?: { getRecent?: Function } | null,
 *   getLogs?: Function | Array<string | object> | string | null,
 *   eventLimit?: number,
 *   logLimit?: number,
 * }} [deps]
 */
export function createLiveSelfAuditSources({
  agentCooldowns = null,
  timelineStore = null,
  telemetryStore = null,
  getLogs = null,
  eventLimit = 100,
  logLimit = 200,
} = {}) {
  const safeEventLimit = Number.isInteger(eventLimit) && eventLimit > 0 ? Math.min(eventLimit, 500) : 100;
  const safeLogLimit = Number.isInteger(logLimit) && logLimit > 0 ? Math.min(logLimit, 1000) : 200;

  const cooldowns = agentCooldowns
    ? () => {
        if (typeof agentCooldowns === 'function') return agentCooldowns();
        if (agentCooldowns instanceof Map) {
          return Array.from(agentCooldowns.entries()).map(([agentId, entry]) => (
            entry && typeof entry === 'object' && !Array.isArray(entry)
              ? { agentId, ...entry }
              : { agentId, value: entry }
          ));
        }
        return agentCooldowns;
      }
    : undefined;

  const hasTimeline = typeof timelineStore?.query === 'function';
  const hasTelemetry = typeof telemetryStore?.getRecent === 'function';
  const events = (hasTimeline || hasTelemetry)
    ? (ctx) => {
        const projectId = ctx?.projectId || null;
        const out = [];
        let attempted = 0;
        let succeeded = 0;
        let lastError = null;
        if (hasTimeline) {
          attempted += 1;
          try {
            const res = timelineStore.query({ limit: safeEventLimit });
            const rows = Array.isArray(res) ? res : (Array.isArray(res?.events) ? res.events : null);
            if (rows) {
              out.push(...rows);
              succeeded += 1;
            }
          } catch (err) {
            lastError = err;
          }
        }
        if (projectId && hasTelemetry) {
          attempted += 1;
          try {
            const rows = telemetryStore.getRecent(projectId, safeEventLimit);
            if (Array.isArray(rows)) {
              out.push(...rows);
              succeeded += 1;
            }
          } catch (err) {
            lastError = err;
          }
        }
        if (attempted > 0 && succeeded === 0 && lastError) throw lastError;
        return out;
      }
    : undefined;

  const logs = typeof getLogs === 'function'
    ? (ctx) => getLogs({ ...(ctx || {}), limit: safeLogLimit })
    : (Array.isArray(getLogs) || typeof getLogs === 'string' ? () => getLogs : undefined);

  return {
    ...(cooldowns !== undefined ? { cooldowns } : {}),
    ...(events !== undefined ? { events } : {}),
    ...(logs !== undefined ? { logs } : {}),
  };
}

function clockIso(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw refuse('OPERATION_CLOCK_INVALID');
  return date.toISOString();
}

function probePrStore(prStore, projectId) {
  try {
    return Boolean(projectId && prStore && Array.isArray(prStore.listPRs(projectId)));
  } catch {
    return false;
  }
}

function probeLoopDb(loopStore) {
  try {
    if (!loopStore?.db) return false;
    const manifests = loopStore.db.prepare('SELECT loop_id, loop_version, manifest_hash, manifest_json FROM loop_manifests LIMIT 1').all();
    const runs = loopStore.db.prepare('SELECT run_id, loop_id, loop_version, manifest_hash, phase, run_json FROM loop_runs LIMIT 1').all();
    const approvals = loopStore.db.prepare('SELECT event_id, run_id, principal_id, principal_kind, approved_source_sha, review_sha256, anchor_set_sha256 FROM approval_events LIMIT 1').all();
    return Array.isArray(manifests) && Array.isArray(runs) && Array.isArray(approvals);
  } catch {
    return false;
  }
}

function requireAllowed(project, operationId) {
  if (!projectAllowsOperation(project, operationId)) throw refuse('OPERATION_NOT_VERIFIED');
}

function boundedInteger(value, minimum, maximum) {
  return Number.isInteger(value) && value >= minimum && value <= maximum;
}

function isSafeGitRef(ref) {
  if (typeof ref !== 'string') return false;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > MAX_GIT_REF_LENGTH || trimmed.startsWith('-')) return false;
  if (trimmed.includes('..') || trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) {
    return false;
  }
  return SAFE_GIT_REF_RE.test(trimmed);
}

/**
 * @param {{
 *   stateManager?: object,
 *   prStore?: object,
 *   campaignManager?: object,
 *   taskManager?: object,
 *   loopStore?: object,
 *   getProjectDir?: (projectId: string, project: object) => string | null | undefined,
 *   anomalyDetector?: object,
 *   anomalyHistoryStore?: object,
 *   executionContract?: object,
 *   collectSelfAuditSnapshot?: (options?: object) => Promise<object>,
 *   env?: Record<string, unknown>,
 *   knownSecrets?: string[],
 *   logs?: string | Array<string | object> | (() => string | Array<string | object>),
 *   events?: Array<string | object> | (() => Array<string | object>),
 *   cooldowns?: Array<object> | Map<string, object> | Record<string, object> | (() => unknown),
 *   now?: () => Date,
 * }} deps
 * @returns {Record<string, Function>} operation adapters keyed by operationId
 */
export function createMetaAutonomyOperations({
  stateManager,
  prStore,
  campaignManager,
  taskManager,
  loopStore,
  getProjectDir,
  anomalyDetector,
  anomalyHistoryStore,
  executionContract,
  collectSelfAuditSnapshot: collectSnapshot = collectSelfAuditSnapshot,
  env,
  knownSecrets,
  logs,
  events,
  cooldowns,
  now = () => new Date(),
} = {}) {
  const projectFor = (scope) => {
    const projectId = scope?.projectId;
    if (!projectId || typeof stateManager?.getProject !== 'function') return null;
    return stateManager.getProject(projectId) || null;
  };

  const resolveProjectDir = (project, projectId) => {
    if (typeof getProjectDir === 'function') {
      const resolved = getProjectDir(projectId, project);
      if (typeof resolved === 'string' && resolved.trim()) return resolved.trim();
    }
    if (projectId && typeof stateManager?.resolveGitRepoRoot === 'function') {
      const resolved = stateManager.resolveGitRepoRoot(projectId);
      if (typeof resolved === 'string' && resolved.trim()) return resolved.trim();
    }
    if (typeof project?.projectDir === 'string' && project.projectDir.trim()) {
      return project.projectDir.trim();
    }
    return undefined;
  };

  const readTasksFor = (projectId) => {
    if (!projectId) return undefined;
    if (typeof taskManager?.listTasksReadOnly === 'function') {
      return () => taskManager.listTasksReadOnly(projectId);
    }
    if (typeof taskManager?.listTasks === 'function') {
      return () => taskManager.listTasks(projectId);
    }
    return undefined;
  };

  return {
    'read-health-watch@1': async ({ params, scope } = {}) => {
      const project = projectFor(scope);
      const operationId = params?.operationId;
      const operationRegistered = projectAllowsOperation(project, operationId);
      const prStoreOk = operationRegistered && probePrStore(prStore, scope?.projectId);
      const loopDbOk = operationRegistered && probeLoopDb(loopStore);
      return {
        observedAt: clockIso(now),
        healthy: Boolean(operationRegistered && prStoreOk && loopDbOk),
        measurements: {
          uptimeSec: Math.floor(process.uptime()),
          heapUsedMb: Math.round(process.memoryUsage().heapUsed / (1024 * 1024)),
          prStoreHealthy: prStoreOk ? 1 : 0,
          loopDbHealthy: loopDbOk ? 1 : 0,
          operationRegistered: operationRegistered ? 1 : 0,
        },
      };
    },

    'list-stale-prs@1': async ({ params, scope } = {}) => {
      const project = projectFor(scope);
      requireAllowed(project, params?.operationId);
      const maxAgeHours = params?.maxAgeHours;
      const limit = params?.limit;
      if (!boundedInteger(maxAgeHours, 1, 168) || !boundedInteger(limit, 1, 20)) {
        throw refuse('OPERATION_PARAMS_INVALID');
      }
      if (!scope?.projectId || typeof prStore?.listPRs !== 'function') throw refuse('OPERATION_STORE_UNAVAILABLE');
      let listed;
      try {
        listed = prStore.listPRs(scope.projectId);
      } catch {
        throw refuse('OPERATION_STORE_UNAVAILABLE');
      }
      if (!Array.isArray(listed)) throw refuse('OPERATION_STORE_UNAVAILABLE');
      const nowMs = Date.parse(clockIso(now));
      const stale = [];
      for (const pr of listed) {
        if (!pr || !NUDGEABLE_PR_STATUSES.has(pr.status)) continue;
        if (typeof pr.id !== 'string' || !ID.test(pr.id)) throw refuse('OPERATION_RESULT_INVALID');
        const createdMs = Date.parse(pr.createdAt);
        if (!Number.isFinite(createdMs)) throw refuse('OPERATION_RESULT_INVALID');
        const ageHours = (nowMs - createdMs) / 3_600_000;
        if (!Number.isFinite(ageHours)) throw refuse('OPERATION_RESULT_INVALID');
        if (ageHours < maxAgeHours) continue;
        const emitted = Math.floor(ageHours);
        if (!Number.isInteger(emitted) || emitted < 0) throw refuse('OPERATION_RESULT_INVALID');
        stale.push({ prId: pr.id, ageHours: emitted });
      }
      stale.sort((left, right) => right.ageHours - left.ageHours || (left.prId < right.prId ? -1 : Number(left.prId > right.prId)));
      return { observedAt: new Date(nowMs).toISOString(), prs: stale.slice(0, limit) };
    },

    'read-campaign-progress@1': async ({ params, scope } = {}) => {
      const project = projectFor(scope);
      requireAllowed(project, params?.operationId);
      if (!scope?.projectId || typeof campaignManager?.listCampaigns !== 'function') {
        throw refuse('OPERATION_STORE_UNAVAILABLE');
      }
      let campaigns;
      try {
        campaigns = campaignManager.listCampaigns(scope.projectId);
      } catch {
        throw refuse('OPERATION_STORE_UNAVAILABLE');
      }
      if (!Array.isArray(campaigns)) throw refuse('OPERATION_STORE_UNAVAILABLE');
      if (campaigns.length > MAX_CAMPAIGNS) throw refuse('OPERATION_RESULT_UNBOUNDED');
      const rows = [];
      for (const campaign of campaigns) {
        if (!campaign || typeof campaign.id !== 'string' || !ID.test(campaign.id) ||
            typeof campaign.status !== 'string' || !campaign.status) {
          throw refuse('OPERATION_RESULT_INVALID');
        }
        const seen = new Set();
        let totalTasks = 0;
        let doneTasks = 0;
        for (const milestone of Array.isArray(campaign.milestones) ? campaign.milestones : []) {
          for (const taskId of Array.isArray(milestone?.tasks) ? milestone.tasks : []) {
            if (typeof taskId !== 'string' || !taskId || seen.has(taskId)) continue;
            seen.add(taskId);
            if (typeof taskManager?.getTask !== 'function') throw refuse('OPERATION_STORE_UNAVAILABLE');
            let task;
            try {
              task = taskManager.getTask(scope.projectId, taskId);
            } catch {
              throw refuse('OPERATION_STORE_UNAVAILABLE');
            }
            if (!task) continue;
            totalTasks += 1;
            if (DONE_TASK_STATUSES.has(task.status)) doneTasks += 1;
          }
        }
        rows.push({ campaignId: campaign.id, status: campaign.status, doneTasks, totalTasks });
      }
      rows.sort((left, right) => left.campaignId < right.campaignId ? -1 : Number(left.campaignId > right.campaignId));
      return { observedAt: clockIso(now), campaigns: rows };
    },

    'self-audit-snapshot@1': async ({ params, scope } = {}) => {
      const project = projectFor(scope);
      requireAllowed(project, params?.operationId);
      const rawBaseRef = params?.baseRef;
      let baseBranch;
      if (rawBaseRef !== undefined) {
        if (!isSafeGitRef(rawBaseRef)) throw refuse('OPERATION_PARAMS_INVALID');
        baseBranch = rawBaseRef.trim();
      }
      const maxFindings = params?.maxFindings;
      if (maxFindings !== undefined && !boundedInteger(maxFindings, MIN_MAX_FINDINGS, MAX_MAX_FINDINGS)) {
        throw refuse('OPERATION_PARAMS_INVALID');
      }
      const timeoutMs = params?.timeoutMs;
      if (timeoutMs !== undefined && !boundedInteger(timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)) {
        throw refuse('OPERATION_PARAMS_INVALID');
      }
      if (typeof collectSnapshot !== 'function') throw refuse('OPERATION_STORE_UNAVAILABLE');
      const observedNow = clockIso(now);
      const projectId = scope?.projectId;
      const projectDir = resolveProjectDir(project, projectId);
      const tasks = readTasksFor(projectId);
      const logsSource = typeof logs === 'function' ? () => logs({ projectId }) : logs;
      const eventsSource = typeof events === 'function' ? () => events({ projectId }) : events;
      const cooldownsSource = typeof cooldowns === 'function' ? () => cooldowns({ projectId }) : cooldowns;
      const snapshotOpts = {
        now: observedNow,
        ...(projectDir ? { projectDir } : { gitDiff: false, runtimeGuardrails: false }),
        ...(tasks !== undefined ? { tasks } : {}),
        ...(anomalyDetector !== undefined ? { anomalyDetector } : {}),
        ...(anomalyHistoryStore !== undefined ? { anomalyHistoryStore } : {}),
        ...(executionContract !== undefined ? { executionContract } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(knownSecrets !== undefined ? { knownSecrets } : {}),
        ...(logsSource !== undefined ? { logs: logsSource } : {}),
        ...(eventsSource !== undefined ? { events: eventsSource } : {}),
        ...(cooldownsSource !== undefined ? { cooldowns: cooldownsSource } : {}),
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        ...(timeoutMs !== undefined ? { gitTimeoutMs: timeoutMs } : {}),
      };
      const snapshot = await collectSnapshot(snapshotOpts);
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        throw refuse('OPERATION_RESULT_INVALID');
      }
      return snapshot;
    },
  };
}
