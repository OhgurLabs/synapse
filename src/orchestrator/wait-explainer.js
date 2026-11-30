import { rosterAllowsAgentAnyRole } from '../roster.js';

const reason = (code, message, details = {}) => ({ code, message, ...details });

function withCooldown(code, message, cooldownUntil, now) {
  const resetMs = typeof cooldownUntil === 'string' ? Date.parse(cooldownUntil) : cooldownUntil;
  const resetAt = Number.isFinite(resetMs) && resetMs > now && resetMs <= 8.64e15
    ? new Date(resetMs).toISOString() : null;
  return reason(code, message, resetAt ? { resetAt } : {});
}

function escalationAgeMs(escalation, now) {
  const stamp = Date.parse(escalation?.updatedAt || escalation?.createdAt || '');
  return Number.isFinite(stamp) ? Math.max(0, now - stamp) : null;
}

/**
 * Consult and upward-escalation waits. These win over roster and pace blockers
 * because the task is already held or parked for a specific next step.
 */
export function explainEscalation(escalation, now = Date.now()) {
  if (!escalation?.phase || escalation.phase === 'resolved') return null;
  const details = {
    consultId: escalation.consultId || null,
    escalationId: escalation.escalationId || escalation.id || null,
    targetTier: escalation.targetTier || escalation.toTier || null,
    targetAgent: escalation.targetAgent || null,
    ageMs: escalationAgeMs(escalation, now),
  };
  if (escalation.phase === 'consulting') {
    return reason('awaiting_l2_consult', 'Waiting on an L2 consult. Owner still holds the task.', details);
  }
  if (escalation.phase === 'escalated') {
    const tier = escalation.toTier || escalation.targetTier || escalation.tier;
    if (tier === 'human') {
      return reason('escalated_to_human', 'Waiting for an operator.', details);
    }
    if (tier === 'L2' || tier === 'L3') {
      return reason('escalated_to_l2', 'Ownership moved to the next tier.', details);
    }
  }
  return null;
}

/** Explain current observed blockers without claiming slots, probing providers or mutating state. */
export function explainWait({
  run = null, manifest = null, project = null, roster = project?.agents, priority = null,
  agents = {}, isPaused = () => false, getPool = () => null, getCooldown = () => null,
  projectAdmission = null, getWindow = () => null, getQuota = () => null,
  intent = 'autonomous', now = Date.now(), task = null, escalation = null,
} = {}) {
  if (run?.phase === 'terminal' || run?.phase === 'cancelling' || run?.phase === 'finalizing') return null;
  const escalationWait = explainEscalation(escalation || task?.escalation, now);
  if (escalationWait) return escalationWait;
  if (run?.phase === 'awaiting_approval') {
    return reason('awaiting_approval', 'Waiting for operator approval of the verified source.');
  }
  if (run?.phase === 'running') {
    const pending = (manifest?.nodes || []).find(node =>
      node.kind === 'anchor' && !run.selectedAttempts?.[node.nodeId] &&
      (node.dependsOn || []).every(id => Boolean(run.selectedAttempts?.[id])));
    return pending ? reason('pending_anchor', 'Waiting for Anchor proof.', { nodeId: pending.nodeId }) : null;
  }
  if (projectAdmission?.allowed === false) {
    if (projectAdmission.code === 'outside_execution_window') {
      return reason('outside_execution_window', 'The project is outside its execution window.', { nextWakeAt: projectAdmission.nextWakeAt ?? null });
    }
    if (projectAdmission.code === 'project_lifecycle_hold') return reason('project_lifecycle_hold', 'The project is on a lifecycle hold.');
  }
  if (project?.allocation === 0) {
    return reason('allocation_zero', 'Project allocation is 0%.');
  }

  const configured = Object.entries(agents).filter(([, agent]) => agent && (!agent._status || ['active', 'idle'].includes(agent._status)));
  const onRoster = configured.filter(([id, agent]) => rosterAllowsAgentAnyRole(roster, id, agent));
  if (configured.length && !onRoster.length) {
    return reason('roster_filter', 'The project roster excludes all active agents.');
  }
  const strict = priority?.strict === true && Array.isArray(priority.ranks) && priority.ranks.length > 0;
  const candidates = strict ? onRoster.filter(([id]) => priority.ranks.includes(id)) : onRoster;
  if (onRoster.length && !candidates.length) {
    return reason('strict_rank_filter', 'Strict rank filtering excludes all active agents on the project roster.');
  }
  if (!candidates.length) return null;

  const blockers = candidates.map(([id, agent]) => {
    if (isPaused(id)) return reason('operator_pause', 'Eligible agents are paused by an operator.');
    const window = getWindow(id, agent, now);
    if (window?.allowed === false && window.code === 'provider_peak_window') {
      return reason('provider_peak_window', 'The provider is outside its off-peak window.', { nextOffPeakAt: window.nextOffPeakAt ?? null });
    }
    const cooldown = getCooldown(id, agent, now);
    if (cooldown?.blocked) {
      return withCooldown('provider_cooldown', 'Eligible routes are blocked by provider or agent cooldown.',
        cooldown.pinCooldownUntil ?? cooldown.cooldownUntil, now);
    }
    const quota = getQuota(id, agent, now);
    if (intent === 'autonomous' && ['reserve_only', 'exhausted'].includes(quota?.paceState)) {
      return withCooldown('provider_quota_reserve', 'The remaining provider quota is reserved or exhausted.', quota.resetAt, now);
    }
    if (intent === 'autonomous' && quota?.paceState === 'throttled' && quota.allowed !== true) {
      return withCooldown('provider_pacing_throttle', 'Provider dispatch is pacing to its remaining quota.', quota.resetAt, now);
    }
    const pool = getPool(id, agent, now);
    if (pool?.evicted) {
      return withCooldown('pool_eviction', 'Eligible shared pools are in eviction cooldown.', pool.cooldownUntil, now);
    }
    if (pool && Number.isFinite(pool.used) && Number.isFinite(pool.limit) && pool.used >= pool.limit) {
      return reason('pool_capacity', 'Eligible shared pools are at capacity.');
    }
    return null;
  });
  if (blockers.some(blocker => !blocker)) return null;
  const first = blockers[0];
  if (blockers.every(b => b.code === first.code)) {
    return blockers.every(b => b.resetAt === first.resetAt) ? first : reason(first.code, first.message);
  }
  return reason('multiple_blockers', 'Eligible routes have multiple blockers.',
    { blockers: [...new Set(blockers.map(b => b.code))] });
}
