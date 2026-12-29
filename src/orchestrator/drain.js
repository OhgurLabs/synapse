import { execFileSync } from 'child_process';
import { performance } from 'perf_hooks';
import { INACTIVE_LOOP_PHASES } from '../loop-drain-phases.js';

const DEFAULT_IDLE_POLL_MS = 1_000;
// A cancelled or timed-out child is killed within seconds. An ended attempt
// still marked as exiting after this long, with no process, is stale.
const EXITING_ATTEMPT_STALE_MS = 60_000;
const SELF_HEAL_TASK_PREFIX = 'self-heal:';

/** Short HEAD. Fail-soft: missing git or a non-checkout returns null. */
export function readGitShortSha(cwd = process.cwd()) {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return sha || null;
  } catch {
    return null;
  }
}

/** Loop runs still in flight, excluding durable approval waits. */
export function listActiveLoopRuns(runs) {
  if (!Array.isArray(runs)) return [];
  return runs.filter(run => {
    const phase = run?.phase;
    return typeof phase === 'string' && phase.length > 0 && !INACTIVE_LOOP_PHASES.includes(phase);
  });
}

function isUnsettledAttempt(attempt, now) {
  if (!attempt) return false;
  // Self-heal dispatch registers an attempt only to own its repair worktree and
  // never finishes it. The repair itself runs under a separate attempt.
  if (String(attempt.taskId || '').startsWith(SELF_HEAL_TASK_PREFIX)) return false;
  // No age limit while active: the contract lease (12 min) is not renewed, so
  // healthy long runs outlive it. Dispatch always finishes its attempt.
  if (attempt.status === 'active') return true;
  return now - (attempt.endedAt ?? 0) < EXITING_ATTEMPT_STALE_MS;
}

/**
 * Work a restart would interrupt: sandbox processes, plus work whose process
 * has exited (or never had one) but whose result is still being committed.
 * Planners carry no attemptId, so untagged non-chat processes are matched
 * against the in-flight planning count to avoid counting a planner twice.
 */
export function listActiveExecutions({
  processes = [],
  executionContract = null,
  inFlightPlanning = 0,
  inFlightReviews = 0,
  now = Date.now(),
} = {}) {
  const active = [...processes];
  const processAttemptIds = new Set(active.map(p => p?.attemptId).filter(Boolean));
  for (const attemptId of executionContract?.getActiveAttemptIds?.() ?? []) {
    if (processAttemptIds.has(attemptId)) continue;
    if (isUnsettledAttempt(executionContract.getAttempt(attemptId), now)) {
      active.push({ pid: null, attemptId, kind: 'unsettled-attempt' });
    }
  }
  const possiblePlanners = processes.filter(p => !p?.attemptId && !p?.kind).length;
  for (let i = possiblePlanners; i < inFlightPlanning; i += 1) active.push({ pid: null, kind: 'planning' });
  for (let i = 0; i < inFlightReviews; i += 1) active.push({ pid: null, kind: 'review' });
  return active;
}

/** Timer sleep that also resolves as soon as `signal` aborts. */
function abortableSleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function countOf(value) {
  if (Array.isArray(value)) return value.length;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function cleanReason(reason) {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.replace(/[\u0000-\u001f]+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

/**
 * In-memory drain gate. Does not write pause flags. While draining, callers
 * skip starting new work; already-running executions and loop runs finish.
 */
export function createDrainController(deps = {}) {
  const getActiveExecutions = typeof deps.getActiveExecutions === 'function'
    ? deps.getActiveExecutions
    : () => [];
  const getActiveLoopRuns = typeof deps.getActiveLoopRuns === 'function'
    ? deps.getActiveLoopRuns
    : () => [];
  const broadcast = typeof deps.broadcast === 'function' ? deps.broadcast : () => {};
  const readHead = typeof deps.readHeadCommitSha === 'function'
    ? deps.readHeadCommitSha
    : () => readGitShortSha(deps.gitCwd);
  const log = deps.log || { info() {}, warn() {} };
  // Monotonic by default so a wall-clock step cannot stretch or cut a wait.
  const now = typeof deps.now === 'function' ? deps.now : () => performance.now();
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : abortableSleep;
  const idlePollMs = Number(deps.idlePollMs) > 0 ? Number(deps.idlePollMs) : DEFAULT_IDLE_POLL_MS;

  const bootCommitSha = deps.bootCommitSha !== undefined
    ? deps.bootCommitSha
    : readGitShortSha(deps.gitCwd);

  let draining = false;
  let drainStartedAt = null;
  let drainReason = null;

  function queryCount(label, read) {
    try {
      return countOf(read());
    } catch (err) {
      log.warn?.(`Drain mode: ${label} query failed`, { error: err?.message || String(err) });
      return null;
    }
  }

  function snapshotCounts() {
    const activeExecutions = queryCount('active execution', getActiveExecutions);
    const activeLoopRuns = queryCount('active loop', getActiveLoopRuns);
    const degraded = activeExecutions === null || activeLoopRuns === null;
    return {
      activeExecutions,
      activeLoopRuns,
      degraded,
      readyToRestart: draining && !degraded && activeExecutions === 0 && activeLoopRuns === 0,
    };
  }

  function status() {
    const counts = snapshotCounts();
    let headCommitSha = null;
    try {
      headCommitSha = readHead() || null;
    } catch (err) {
      log.warn?.('Drain mode: HEAD read failed', { error: err?.message || String(err) });
    }
    return {
      draining,
      drainStartedAt,
      drainReason,
      startedAt: drainStartedAt,
      reason: drainReason,
      bootCommitSha,
      headCommitSha,
      updatePending: Boolean(bootCommitSha && headCommitSha && bootCommitSha !== headCommitSha),
      activeExecutions: counts.activeExecutions,
      activeLoopRuns: counts.activeLoopRuns,
      degraded: counts.degraded,
      readyToRestart: counts.readyToRestart,
    };
  }

  function healthSummary() {
    const counts = snapshotCounts();
    return {
      draining,
      activeExecutions: counts.activeExecutions,
      activeLoopRuns: counts.activeLoopRuns,
      degraded: counts.degraded,
      readyToRestart: counts.readyToRestart,
      startedAt: drainStartedAt,
    };
  }

  function publish(msg) {
    try {
      broadcast(msg);
    } catch (err) {
      log.warn?.('Drain broadcast failed', { error: err?.message || String(err) });
    }
  }

  function start({ reason } = {}) {
    if (!draining) {
      draining = true;
      drainStartedAt = new Date().toISOString();
      drainReason = cleanReason(reason);
      publish({
        type: 'system:draining',
        draining: true,
        reason: drainReason,
        startedAt: drainStartedAt,
      });
      log.info?.('Drain mode activated', { reason: drainReason, startedAt: drainStartedAt });
    }
    return status();
  }

  function cancel() {
    const wasDraining = draining;
    draining = false;
    drainStartedAt = null;
    drainReason = null;
    if (wasDraining) {
      publish({ type: 'system:draining', draining: false });
      log.info?.('Drain mode cancelled');
    }
    return status();
  }

  /**
   * Wait until active work has finished, up to `timeoutMs`. Sets no shutdown
   * latch, so results keep being committed. A failed count is not idle, and a
   * cleared drain counts as cancelled because new work may already be starting.
   * Polls healthSummary(), not status(), which runs git on every call.
   *
   * @returns {Promise<{outcome: 'idle'|'expired'|'cancelled', activeExecutions: number|null, activeLoopRuns: number|null, degraded: boolean}>}
   */
  async function waitForIdle({ timeoutMs = 0, signal = null } = {}) {
    const deadline = now() + timeoutMs;
    for (;;) {
      const { activeExecutions, activeLoopRuns, degraded, readyToRestart } = healthSummary();
      const result = outcome => ({ outcome, activeExecutions, activeLoopRuns, degraded });
      if (signal?.aborted || !draining) return result('cancelled');
      if (readyToRestart) return result('idle');
      const remainingMs = deadline - now();
      if (remainingMs <= 0) return result('expired');
      await sleep(Math.min(idlePollMs, remainingMs), signal);
    }
  }

  function admit(kind = 'work') {
    if (!draining) return true;
    log.info?.(`Drain mode: skipping new ${kind}`);
    return false;
  }

  return {
    get bootCommitSha() { return bootCommitSha; },
    isDraining: () => draining,
    admit,
    start,
    cancel,
    status,
    healthSummary,
    waitForIdle,
  };
}
