// Registry membership, not availability, determines whether an anomaly is stale.
// Never infer agentId from a condition: ambiguous historical entries are retained.
export function isUnregisteredAgentAnomaly(entry, agents) {
  const { agentId, condition } = entry ?? {};
  if (!agents || typeof agentId !== 'string' || !agentId.trim() || Object.hasOwn(agents, agentId)) return false;
  if (condition === 'agent-anomaly') return true;
  const prefix = `agent-anomaly:${agentId}:`;
  return typeof condition === 'string'
    && condition.startsWith(prefix)
    && condition.length > prefix.length
    && condition.indexOf(':', prefix.length) === -1;
}
