import { execFileSync } from 'child_process';

const INACTIVE_LOOP_PHASES = new Set(['terminal', 'queued']);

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

/** Loop runs still in flight. Queued and terminal runs are not active. */
export function listActiveLoopRuns(runs) {
  if (!Array.isArray(runs)) return [];
  return runs.filter(run => {
    const phase = run?.phase;
    return typeof phase === 'string' && phase.length > 0 && !INACTIVE_LOOP_PHASES.has(phase);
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
  };
}
