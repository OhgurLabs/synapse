import { shutdownTracing as defaultShutdownTracing } from '../tracing.js';
import { resetOmpRpcPool as defaultResetOmpRpcPool } from '../agents/omp-rpc-pool.js';
import {
  writeRestartHandoff as defaultWriteRestartHandoff,
  salvageWorktrees as defaultSalvageWorktrees,
} from './restart-handoff.js';
import { join } from 'path';
import { writeFileSync, mkdirSync } from 'fs';
import { INACTIVE_LOOP_PHASES } from '../loop-drain-phases.js';

const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 12_000;
const TOTAL_SHUTDOWN_BUDGET_MS = 22_000;
const DEFAULT_DRAIN_POLL_MS = 100;
const MAX_OMP_CLOSE_TIMEOUT_MS = 2_500;
const MAX_SANDBOX_KILL_TIMEOUT_MS = 2_000;
const MAX_CGROUP_KILL_TIMEOUT_MS = 2_000;
const MAX_SALVAGE_BUDGET_MS = 4_000;
// EX_TEMPFAIL: non-zero so both Restart=always and Restart=on-failure bring
// Synapse back up after an authorized ADMIN_RESTART (exit 0 leaves
// Restart=on-failure units stopped).
export const ADMIN_RESTART_EXIT_CODE = 75;

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/** TRUNCATE so a clean shutdown leaves a 0-byte wal before close unlinks it. */
export function checkpointSqliteWal(db) {
  if (!db || typeof db.pragma !== 'function') return;
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err) {
    console.error('[shutdown] wal_checkpoint failed:', errorMessage(err));
  }
}

export function checkpointCloseable(resource) {
  if (!resource || typeof resource !== 'object') return;
  checkpointSqliteWal(resource.db);
  const handles = resource._dbs;
  if (handles && typeof handles.values === 'function') {
    for (const handle of handles.values()) checkpointSqliteWal(handle?.db);
  }
}

/**
 * Collect in-flight executing/claimed subtasks, planning tasks, and active
 * loop runs for atomic handoff persistence when drain expires with live work.
 */
function snapshotInFlightWork({ stateManager, taskManager, executionContract, loopStore, rootDir, interruptedAt, worktreesConfig = null }) {
  const subtasks = [];
  const planningTasks = [];
  const activeLoopRuns = [];

  if (taskManager) {
    const projects = typeof stateManager?.listProjects === 'function'
      ? stateManager.listProjects()
      : [];
    for (const proj of projects) {
      if (!proj?.id) continue;
      const lifecycleState = stateManager?.projectLifecycle?.get?.(proj.id)?.state;
      if (lifecycleState && ['completed', 'abandoned', 'archived'].includes(lifecycleState)) continue;
      let tasks = [];
      try {
        const data = typeof taskManager.load === 'function'
          ? taskManager.load(proj.id)
          : (typeof taskManager.listTasks === 'function' ? { tasks: taskManager.listTasks(proj.id) } : null);
        tasks = Array.isArray(data?.tasks) ? data.tasks : (Array.isArray(data) ? data : []);
      } catch (err) {
        console.error(`[shutdown] failed to load tasks for ${proj.id}:`, errorMessage(err));
        continue;
      }
      const projectDir = stateManager?.getProject?.(proj.id)?.projectDir || proj.projectDir || rootDir || null;
      for (const task of tasks) {
        if (!task?.id) continue;
        if (task.status === 'planning') {
          planningTasks.push({
            projectId: proj.id,
            taskId: task.id,
            title: task.title || null,
            interruptedAt,
            interruptedByShutdown: true,
          });
        }
        for (const st of (task.subtasks || [])) {
          if (st?.status !== 'executing' && st?.status !== 'claimed') continue;
          const attemptId = st.meta?.attemptId || null;
          const attempt = attemptId ? executionContract?.getAttempt?.(attemptId) : null;
          subtasks.push({
            projectId: proj.id,
            taskId: task.id,
            subtaskId: st.id,
            status: st.status,
            assignee: st.assignee || null,
            attemptId,
            subtaskBranch: st.meta?.subtaskBranch || attempt?.subtaskBranch || null,
            worktreePath: st.meta?.worktreePath || attempt?.worktreePath || null,
            worktreeDirName: st.meta?.worktreeDirName || attempt?.worktreeDirName || worktreesConfig?.dirName || null,
            baseSha: st.meta?.baseSha || attempt?.baseSha || null,
            projectDir,
            resumeSessionId: st.meta?.resumeSessionId
              || st.meta?.lastDispatch?.sessionId
              || st.meta?.sessionId
              || null,
            interruptedAt,
            interruptedByShutdown: true,
          });
        }
      }
    }
  }

  if (loopStore) {
    try {
      if (typeof loopStore.listRunningRunOwners === 'function') {
        for (const entry of loopStore.listRunningRunOwners()) {
          if (!entry?.runId) continue;
          activeLoopRuns.push({
            runId: entry.runId,
            loopId: entry.run?.pin?.loopId || entry.run?.loopId || null,
            phase: entry.run?.phase || 'running',
            interruptedAt,
            interruptedByShutdown: true,
          });
        }
      } else if (typeof loopStore.listRuns === 'function') {
        for (const run of loopStore.listRuns()) {
          const phase = run?.phase;
          if (typeof phase !== 'string' || !phase || INACTIVE_LOOP_PHASES.includes(phase)) continue;
          activeLoopRuns.push({
            runId: run.runId,
            loopId: run.pin?.loopId || run.loopId || null,
            phase,
            interruptedAt,
            interruptedByShutdown: true,
          });
        }
      }
    } catch (err) {
      console.error('[shutdown] failed to snapshot active loop runs:', errorMessage(err));
    }
  }

  return { subtasks, planningTasks, activeLoopRuns };
}

function persistInterruptedFlags(taskManager, { subtasks, planningTasks, interruptedAt }) {
  if (!taskManager) return;
  const byProject = new Map();
  const ensure = (pid) => {
    if (!byProject.has(pid)) byProject.set(pid, { subtaskIds: new Map(), planningIds: new Set() });
    return byProject.get(pid);
  };
  for (const st of subtasks) {
    if (!st.projectId || !st.taskId || !st.subtaskId) continue;
    const bucket = ensure(st.projectId);
    if (!bucket.subtaskIds.has(st.taskId)) bucket.subtaskIds.set(st.taskId, new Map());
    bucket.subtaskIds.get(st.taskId).set(st.subtaskId, st);
  }
  for (const pt of planningTasks) {
    if (!pt.projectId || !pt.taskId) continue;
    ensure(pt.projectId).planningIds.add(pt.taskId);
  }

  for (const [projectId, bucket] of byProject.entries()) {
    try {
      if (typeof taskManager._saveWithRetry === 'function') {
        taskManager._saveWithRetry(projectId, (data) => {
          for (const task of (data?.tasks || [])) {
            if (bucket.planningIds.has(task.id)) {
              task.metadata = {
                ...(task.metadata && typeof task.metadata === 'object' ? task.metadata : {}),
                interruptedByShutdown: true,
                interruptedAt,
              };
            }
            const subMap = bucket.subtaskIds.get(task.id);
            if (subMap) {
              for (const st of (task.subtasks || [])) {
                const entry = subMap.get(st.id);
                if (!entry) continue;
                st.meta = {
                  ...(st.meta && typeof st.meta === 'object' ? st.meta : {}),
                  interruptedByShutdown: true,
                  interruptedAt: entry.interruptedAt || interruptedAt,
                };
              }
            }
          }
          return data;
        });
      } else if (typeof taskManager.updateSubtask === 'function') {
        for (const [taskId, subMap] of bucket.subtaskIds.entries()) {
          for (const [subtaskId, entry] of subMap.entries()) {
            taskManager.updateSubtask(projectId, taskId, subtaskId, {
              meta: {
                interruptedByShutdown: true,
                interruptedAt: entry.interruptedAt || interruptedAt,
              },
            }, 'system');
          }
        }
      }
    } catch (err) {
      console.error(`[shutdown] failed to mark interrupted flags for ${projectId}:`, errorMessage(err));
    }
  }
}

function persistSalvageMetadata(taskManager, salvageResults, entryByKey, interruptedAt) {
  if (!taskManager || !Array.isArray(salvageResults) || salvageResults.length === 0) return;
  const byProject = new Map();
  for (const res of salvageResults) {
    if (!res?.projectId || !res?.taskId || !res?.subtaskId) continue;
    if (!byProject.has(res.projectId)) byProject.set(res.projectId, []);
    byProject.get(res.projectId).push(res);
  }
  for (const [projectId, items] of byProject.entries()) {
    try {
      if (typeof taskManager._saveWithRetry === 'function') {
        taskManager._saveWithRetry(projectId, (data) => {
          for (const res of items) {
            const task = (data?.tasks || []).find(t => t.id === res.taskId);
            const st = task?.subtasks?.find(s => s.id === res.subtaskId);
            if (!st) continue;
            const entry = entryByKey.get(`${res.projectId}:${res.taskId}:${res.subtaskId}`);
            const patch = {
              interruptedByShutdown: true,
              interruptedAt: entry?.interruptedAt || interruptedAt,
              salvageStatus: res.status,
              ...(entry?.worktreeDirName ? { worktreeDirName: entry.worktreeDirName } : {}),
              ...(entry?.resumeSessionId !== undefined ? { resumeSessionId: entry.resumeSessionId } : {}),
            };
            if (res.status === 'salvaged') {
              patch.resumeBranch = res.resumeBranch ?? null;
              patch.resumeHeadSha = res.resumeHeadSha ?? null;
              patch.resumeChangedFiles = Array.isArray(res.resumeChangedFiles) ? res.resumeChangedFiles : [];
            } else if (res.status === 'retained_unsettled') {
              patch.retainedUnsettled = true;
            }
            st.meta = {
              ...(st.meta && typeof st.meta === 'object' ? st.meta : {}),
              ...patch,
            };
          }
          return data;
        });
      } else if (typeof taskManager.updateSubtask === 'function') {
        for (const res of items) {
          const entry = entryByKey.get(`${res.projectId}:${res.taskId}:${res.subtaskId}`);
          const patch = {
            interruptedByShutdown: true,
            interruptedAt: entry?.interruptedAt || interruptedAt,
            salvageStatus: res.status,
            ...(entry?.worktreeDirName ? { worktreeDirName: entry.worktreeDirName } : {}),
            ...(entry?.resumeSessionId !== undefined ? { resumeSessionId: entry.resumeSessionId } : {}),
          };
          if (res.status === 'salvaged') {
            patch.resumeBranch = res.resumeBranch ?? null;
            patch.resumeHeadSha = res.resumeHeadSha ?? null;
            patch.resumeChangedFiles = Array.isArray(res.resumeChangedFiles) ? res.resumeChangedFiles : [];
          } else if (res.status === 'retained_unsettled') {
            patch.retainedUnsettled = true;
          }
          taskManager.updateSubtask(projectId, res.taskId, res.subtaskId, { meta: patch }, 'system');
        }
      }
    } catch (err) {
      console.error(`[shutdown] failed to persist salvage metadata for ${projectId}:`, errorMessage(err));
    }
  }
}

/**
 * Build the orchestrator's ordered, idempotent shutdown sequence.
 *
 * Dependencies are injected so the sequence can be exercised without sending
 * a real process signal or terminating the test process.
 */
export function createShutdownHandler(deps = {}) {
  const {
    config,
    sandbox,
    poolArbiter,
    executionContract,
    drainController,
    lifecycle,
    loopStore,
    taskManager,
    unlockAllGovernanceLocks = null,
    killAllAttemptCgroups = null,
    salvageWorktrees = defaultSalvageWorktrees,
    writeRestartHandoff = defaultWriteRestartHandoff,
    shutdownDrainTimeoutMs,
    drainPollMs = DEFAULT_DRAIN_POLL_MS,
    stopHeartbeat,
    stopWatchdog,
    stopStrategist,
    schedulerLoop,
    triggerLoop,
    workflowLoop,
    telemetryStore,
    alertMonitor,
    anomalyDetector,
    performanceStore,
    cbTransitionStore,
    crossProjectScanner,
    approvalTimeoutWatcher,
    stateManager,
    mcpConnectionManager,
    baseDir,
    websocketDeltaServer,
    monitoringAgent,
    gracefulDegradation,
    getWss,
    closeApiServer,
    closeables = [],
    closeOmpRpcPool = defaultResetOmpRpcPool,
    exit = code => process.exit(code),
    shutdownTracing = defaultShutdownTracing,
  } = deps;

  let shutdownPromise = null;
  let installed = false;

  const rawDrainTimeout = shutdownDrainTimeoutMs !== undefined
    ? shutdownDrainTimeoutMs
    : config?.executionContract?.shutdownDrainTimeoutMs;
  const effectiveDrainTimeoutMs = (rawDrainTimeout !== undefined && rawDrainTimeout !== null && Number.isFinite(Number(rawDrainTimeout)) && Number(rawDrainTimeout) >= 0)
    ? Math.floor(Number(rawDrainTimeout))
    : DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;

  function runSyncSafe(label, operation) {
    if (typeof operation !== 'function') return undefined;
    try {
      return operation();
    } catch (err) {
      console.error(`[shutdown] ${label} failed:`, errorMessage(err));
      return undefined;
    }
  }

  async function runStep(label, operation) {
    if (typeof operation !== 'function') return undefined;
    try {
      return await operation();
    } catch (err) {
      console.error(`[shutdown] ${label} failed:`, errorMessage(err));
      return undefined;
    }
  }

  /**
   * Run a teardown primitive that must positively confirm settlement.
   * Absent optional hooks are treated as settled no-ops; invoked hooks that
   * throw, reject, return undefined, or omit `settled === true` fail closed
   * to `{ settled: false }` so salvage refuses to touch unsettled worktrees.
   */
  async function runTeardownStep(label, hook, invoke) {
    if (typeof hook !== 'function') {
      return { settled: true, stuckPids: [] };
    }
    try {
      const res = await invoke();
      const stuckPids = Array.isArray(res?.stuckPids) ? res.stuckPids : [];
      const settled = Boolean(
        res && typeof res === 'object' && res.settled === true && stuckPids.length === 0,
      );
      if (!settled && res?.settled !== false) {
        console.error(`[shutdown] ${label} did not confirm settled teardown`);
      }
      return { settled, stuckPids };
    } catch (err) {
      console.error(`[shutdown] ${label} failed:`, errorMessage(err));
      return { settled: false, stuckPids: [] };
    }
  }

  function readDrainSnapshot() {
    if (!drainController) return null;
    try {
      if (typeof drainController.healthSummary === 'function') {
        return drainController.healthSummary();
      }
      if (typeof drainController.status === 'function') {
        return drainController.status();
      }
    } catch (err) {
      console.error('[shutdown] drain status read failed:', errorMessage(err));
      return { draining: true, activeExecutions: null, activeLoopRuns: null, degraded: true, readyToRestart: false };
    }
    return null;
  }

  function isQuiescent(snapshot) {
    if (!snapshot) return true;
    return !snapshot.degraded
      && snapshot.activeExecutions === 0
      && snapshot.activeLoopRuns === 0;
  }

  async function closeWebSocketServer() {
    const server = typeof getWss === 'function' ? getWss() : null;
    if (!server) return;

    const clients = [...(server.clients || [])];
    let announced = 0;
    for (const client of clients) {
      try {
        if (typeof client.close === 'function') {
          client.close(1001, 'Server restarting');
          announced += 1;
        }
      } catch {
        // A client may disappear between iteration and close. Continue closing
        // the server so one stale socket cannot block the whole shutdown.
      }
    }
    if (announced > 0) {
      const deadline = Date.now() + 500;
      const stillOpen = () => clients.some(client => client.readyState !== 3);
      while (stillOpen() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    for (const client of clients) {
      try {
        if (client.readyState === 3) continue;
        if (typeof client.terminate === 'function') client.terminate();
      } catch {
        // Already gone. Keep closing the rest.
      }
    }

    if (typeof server.close !== 'function') return;
    await new Promise((resolve, reject) => {
      try {
        server.close(err => err ? reject(err) : resolve());
      } catch (err) {
        reject(err);
      }
    });
  }

  async function performShutdown(signal, options = {}) {
    const shutdownStartMs = Date.now();
    const overallDeadlineMs = shutdownStartMs + TOTAL_SHUTDOWN_BUDGET_MS;
    const remainingBudgetMs = () => Math.max(0, overallDeadlineMs - Date.now());
    const rootDir = baseDir || stateManager?.baseDir || null;
    const requestedDrainTimeout = options?.mode === 'checkpoint'
      ? 0
      : (options?.drainTimeoutMs !== undefined && options?.drainTimeoutMs !== null
          && Number.isFinite(Number(options.drainTimeoutMs)) && Number(options.drainTimeoutMs) >= 0
        ? Math.floor(Number(options.drainTimeoutMs))
        : effectiveDrainTimeoutMs);
    console.log(`[shutdown] ${signal} received, cleaning up...`);

    // 1. Synchronous latches FIRST — before any await/microtask yield — so
    //    seekAndExecute catch/finally discards and punitive writes are
    //    suppressed, exit 143 never trips SharedPoolArbiter eviction, and
    //    drainController immediately blocks new work admission.
    runSyncSafe('lifecycle shutdown latch', () => lifecycle?.beginShutdown?.(signal));
    const activePoolArbiter = poolArbiter || executionContract?.poolArbiter || null;
    const poolBeginResult = runSyncSafe('pool arbiter shutdown guard', () => activePoolArbiter?.beginShutdown?.(signal));
    runSyncSafe('MCP shutdown latch', () => mcpConnectionManager?.beginShutdown?.(signal));
    runSyncSafe('drain controller start', () => drainController?.start?.({ reason: `shutdown:${signal}` }));
    if (poolBeginResult && typeof poolBeginResult.then === 'function') {
      await runStep('pool arbiter shutdown guard await', () => poolBeginResult);
    }

    // 2. Stop accepting or scheduling new work before draining active resources.
    await runStep('alert monitor stop', () => alertMonitor?.stop?.());
    await runStep('anomaly detector stop', () => anomalyDetector?.stop?.());
    await runStep('graceful degradation stop', () => gracefulDegradation?.stop?.());
    await runStep('cross-project scanner stop', () => crossProjectScanner?.stop?.());
    await runStep('approval timeout watcher stop', () => approvalTimeoutWatcher?.stop?.());
    await runStep('heartbeat stop', stopHeartbeat);
    await runStep('watchdog stop', stopWatchdog);
    await runStep('strategist stop', stopStrategist);
    await runStep('scheduler loop stop', () => schedulerLoop?.stop?.());
    await runStep('trigger loop stop', () => triggerLoop?.stop?.());
    await runStep('workflow loop stop', () => workflowLoop?.stop?.());

    // 3. Bounded drain wait until activeExecutions === 0 && activeLoopRuns === 0.
    let drained = true;
    if (drainController) {
      let snap = readDrainSnapshot();
      drained = isQuiescent(snap);
      if (!drained && requestedDrainTimeout > 0) {
        const cappedWaitMs = Math.min(requestedDrainTimeout, remainingBudgetMs());
        const drainDeadline = Date.now() + cappedWaitMs;
        const stepMs = Math.max(10, Number(drainPollMs) || DEFAULT_DRAIN_POLL_MS);
        while (!drained && Date.now() < drainDeadline) {
          const sleepFor = Math.min(stepMs, Math.max(1, drainDeadline - Date.now()));
          await new Promise(resolve => {
            const t = setTimeout(resolve, sleepFor);
            t.unref?.();
          });
          snap = readDrainSnapshot();
          drained = isQuiescent(snap);
        }
      }
    }

    // 4. Snapshot interrupted work into .synapse/restart-handoff.json and
    //    persist interruptedByShutdown flags BEFORE teardown & store close.
    const interruptedAt = new Date().toISOString();
    let handoffSnapshot = { subtasks: [], planningTasks: [], activeLoopRuns: [] };
    if (!drained) {
      handoffSnapshot = snapshotInFlightWork({
        stateManager,
        taskManager,
        executionContract,
        loopStore,
        rootDir,
        interruptedAt,
        worktreesConfig: config?.worktrees || null,
      });
      if (rootDir && typeof writeRestartHandoff === 'function') {
        await runStep('restart handoff write', () => writeRestartHandoff(rootDir, {
          signal,
          interruptedAt,
          subtasks: handoffSnapshot.subtasks,
          planningTasks: handoffSnapshot.planningTasks,
          activeLoopRuns: handoffSnapshot.activeLoopRuns,
        }));
      }
      persistInterruptedFlags(taskManager, {
        subtasks: handoffSnapshot.subtasks,
        planningTasks: handoffSnapshot.planningTasks,
        interruptedAt,
      });
    }

    const deltaServer = websocketDeltaServer
      ? (typeof websocketDeltaServer === 'function' ? websocketDeltaServer() : websocketDeltaServer)
      : null;
    await runStep('WebSocket delta server stop', () => deltaServer?.stop?.());
    await runStep('WebSocket server close', closeWebSocketServer);
    await runStep('API server close', closeApiServer);

    // Flush buffered data while its backing stores are still open.
    await runStep('monitoring agent flush', () => monitoringAgent?.flush?.());
    await runStep('monitoring agent stop', () => monitoringAgent?.stop?.());
    await runStep('telemetry cleanup timer stop', () => telemetryStore?.stopCleanupTimer?.());
    await runStep('performance store flush', () => performanceStore?.flush?.());
    await runStep('MCP disconnection', () => mcpConnectionManager?.disconnectAll?.());

    // 5. Bounded async teardown: warm omp RPC pool -> sandbox -> attempt cgroups.
    //    Require positive settlement (`settled === true` and no stuckPids) from
    //    every invoked teardown hook before salvage; absent hooks are no-ops.
    const ompRes = await runTeardownStep(
      'warm omp rpc pool close',
      closeOmpRpcPool,
      () => closeOmpRpcPool({
        timeoutMs: Math.min(MAX_OMP_CLOSE_TIMEOUT_MS, Math.max(0, remainingBudgetMs())),
      }),
    );
    const sandboxRes = await runTeardownStep(
      'sandbox process cleanup',
      sandbox?.killAll,
      () => sandbox.killAll('shutdown', {
        timeoutMs: Math.min(MAX_SANDBOX_KILL_TIMEOUT_MS, Math.max(0, remainingBudgetMs())),
      }),
    );
    const cgroupRes = await runTeardownStep(
      'attempt cgroup cleanup',
      killAllAttemptCgroups,
      () => killAllAttemptCgroups({
        timeoutMs: Math.min(MAX_CGROUP_KILL_TIMEOUT_MS, Math.max(0, remainingBudgetMs())),
      }),
    );

    const stuckPidsSet = new Set([
      ...ompRes.stuckPids,
      ...sandboxRes.stuckPids,
      ...cgroupRes.stuckPids,
    ]);
    const teardownSettled = ompRes.settled === true
      && sandboxRes.settled === true
      && cgroupRes.settled === true
      && stuckPidsSet.size === 0;
    const stuckPids = [...stuckPidsSet];

    // 6. Parallel detached GIT_INDEX_FILE salvage ONLY for settled worktrees
    //    BEFORE closing stores (unsettled/D-state skipped as retained_unsettled).
    let salvagedCount = 0;
    let retainedUnsettledCount = 0;
    let handoffUpdatedAfterTeardown = false;
    if (!drained && handoffSnapshot.subtasks.length > 0 && typeof salvageWorktrees === 'function') {
      const entryByKey = new Map();
      const salvageEntries = [];
      for (const st of handoffSnapshot.subtasks) {
        const key = `${st.projectId}:${st.taskId}:${st.subtaskId}`;
        entryByKey.set(key, st);
        if (st.worktreePath && st.projectDir) {
          salvageEntries.push({
            ...st,
            settled: st.settled !== false && teardownSettled,
          });
        }
      }
      if (salvageEntries.length > 0) {
        const salvageBudgetMs = Math.min(MAX_SALVAGE_BUDGET_MS, Math.max(500, remainingBudgetMs()));
        const salvageResults = await runStep('worktree salvage', () => salvageWorktrees(salvageEntries, {
          totalBudgetMs: salvageBudgetMs,
          ...(config?.worktrees?.dirName ? { dirName: config.worktrees.dirName } : {}),
        }));
        if (Array.isArray(salvageResults) && salvageResults.length > 0) {
          const resultByKey = new Map();
          for (const res of salvageResults) {
            if (!res) continue;
            if (res.status === 'salvaged') salvagedCount += 1;
            if (res.status === 'retained_unsettled') retainedUnsettledCount += 1;
            if (res.projectId && res.taskId && res.subtaskId) {
              resultByKey.set(`${res.projectId}:${res.taskId}:${res.subtaskId}`, res);
            }
          }
          persistSalvageMetadata(taskManager, salvageResults, entryByKey, interruptedAt);

          if (rootDir && typeof writeRestartHandoff === 'function') {
            const enrichedSubtasks = handoffSnapshot.subtasks.map(st => {
              const res = resultByKey.get(`${st.projectId}:${st.taskId}:${st.subtaskId}`);
              if (!res) return st;
              return {
                ...st,
                salvageStatus: res.status,
                ...(res.status === 'salvaged' ? {
                  resumeBranch: res.resumeBranch ?? null,
                  resumeHeadSha: res.resumeHeadSha ?? null,
                  resumeChangedFiles: Array.isArray(res.resumeChangedFiles) ? res.resumeChangedFiles : [],
                } : {}),
                ...(res.status === 'retained_unsettled' ? { retainedUnsettled: true } : {}),
                ...(Array.isArray(res.blockedPaths) && res.blockedPaths.length > 0 ? { blockedPaths: res.blockedPaths } : {}),
                ...(Array.isArray(res.skippedOversize) && res.skippedOversize.length > 0 ? { skippedOversize: res.skippedOversize } : {}),
              };
            });
            handoffSnapshot = { ...handoffSnapshot, subtasks: enrichedSubtasks };
            handoffUpdatedAfterTeardown = true;
            await runStep('restart handoff update after salvage', () => writeRestartHandoff(rootDir, {
              signal,
              interruptedAt,
              teardownSettled,
              stuckPids,
              subtasks: handoffSnapshot.subtasks,
              planningTasks: handoffSnapshot.planningTasks,
              activeLoopRuns: handoffSnapshot.activeLoopRuns,
            }));
          }
        }
      }
    }
    if (!drained && !teardownSettled && !handoffUpdatedAfterTeardown && rootDir && typeof writeRestartHandoff === 'function') {
      await runStep('restart handoff update after unsettled teardown', () => writeRestartHandoff(rootDir, {
        signal,
        interruptedAt,
        teardownSettled,
        stuckPids,
        subtasks: handoffSnapshot.subtasks,
        planningTasks: handoffSnapshot.planningTasks,
        activeLoopRuns: handoffSnapshot.activeLoopRuns,
      }));
    }

    // 7. Restore all locked governance/source files before exiting so restart
    //    never encounters stale chmod-444 locks.
    await runStep('governance locks unlock', () => unlockAllGovernanceLocks?.());

    await runStep('circuit-breaker transition store close', () => cbTransitionStore?.close?.());
    for (const entry of closeables) {
      const label = entry?.label || entry?.name || 'resource';
      const resource = entry?.resource || entry;
      await runStep(`${label} checkpoint`, () => { checkpointCloseable(resource); });
      await runStep(`${label} close`, () => resource?.close?.());
    }

    await runStep('tracing shutdown', shutdownTracing);

    const interruptedCount = handoffSnapshot.subtasks.length
      + handoffSnapshot.planningTasks.length
      + handoffSnapshot.activeLoopRuns.length;
    const cleanShutdown = Boolean(drained && interruptedCount === 0 && teardownSettled);

    const exitCode = signal === 'ADMIN_RESTART' ? ADMIN_RESTART_EXIT_CODE : 0;

    if (rootDir) {
      await runStep('recovery marker write', () => {
        const synapseDir = join(rootDir, '.synapse');
        mkdirSync(synapseDir, { recursive: true });
        writeFileSync(join(synapseDir, 'last-shutdown.json'), JSON.stringify({
          shutdownAt: new Date().toISOString(),
          signal,
          exitCode,
          cleanShutdown,
          drained,
          interruptedCount,
          salvagedCount,
          retainedUnsettledCount,
          teardownSettled,
          stuckPids,
        }, null, 2));
      });
    }

    exit(exitCode);
  }

  function shutdown(signal = 'manual', options = {}) {
    if (!shutdownPromise) shutdownPromise = performShutdown(signal, options);
    return shutdownPromise;
  }

  const onSigterm = () => { void shutdown('SIGTERM'); };
  const onSigint = () => { void shutdown('SIGINT'); };

  return {
    shutdown,
    install() {
      if (installed) return;
      installed = true;
      process.on('SIGTERM', onSigterm);
      process.on('SIGINT', onSigint);
    },
    uninstall() {
      if (!installed) return;
      installed = false;
      process.removeListener('SIGTERM', onSigterm);
      process.removeListener('SIGINT', onSigint);
    },
  };
}
