/**
 * Read-only operations for the disarmed Meta-Autonomy loop packs.
 *
 * Instantiation requires every http node's operationId to be present in the
 * template registries. These adapters are that registration. They never write
 * and they fail closed unless params.operationId is listed on the project
 * (verifiedOperations or operationIds). Health reports healthy:false; the
 * list and digest reads throw rather than emit an empty success.
 */

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const NUDGEABLE_PR_STATUSES = new Set(['open', 'changes-requested', 'approved']);
const DONE_TASK_STATUSES = new Set(['done', 'completed']);
const MAX_CAMPAIGNS = 100;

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

/**
 * @param {{ stateManager?: object, prStore?: object, campaignManager?: object, taskManager?: object, loopStore?: object, now?: () => Date }} deps
 * @returns {Record<string, Function>} operation adapters keyed by operationId
 */
export function createMetaAutonomyOperations({
  stateManager,
  prStore,
  campaignManager,
  taskManager,
  loopStore,
  now = () => new Date(),
} = {}) {
  const projectFor = (scope) => {
    const projectId = scope?.projectId;
    if (!projectId || typeof stateManager?.getProject !== 'function') return null;
    return stateManager.getProject(projectId) || null;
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
  };
}
