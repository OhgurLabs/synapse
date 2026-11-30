// provider-capabilities.js — Phase 1 of the BYOH de-ollama migration.
//
// The string 'ollama' is used across core logic as a proxy for a bundle of
// capabilities (local, zero-cost, GPU-slot-limited, never rate-limited,
// opaque GGUF model id). This module makes that bundle EXPLICIT: a resolver
// that answers "what are this agent's provider capabilities?" from
//   agent overrides  >  descriptor capability fields  >  legacy defaults
// where the legacy defaults reproduce today's name-keyed behavior exactly,
// so day-one behavior is identical by construction.
//
// PHASE 1 CONTRACT: nothing in core logic reads this module yet. Phase 2
// migrates the name-check sites onto it one at a time, behind the
// characterization suite (src/provider-capability-characterization.test.js).
//
// Numbers that are ENFORCED from config (concurrency caps, timeouts,
// complexity gate) are read from config AT CALL TIME rather than copied
// here — the resolver must never drift from the values production enforces.

import config from './config.js';
import { getDescriptor } from './harnesses/registry.js';
import { PROVIDER_COST_TIER } from './tasks.js';
import { legacyStaticFor } from './provider-inference.js';

export { backendKeyFor, isLocalInference } from './provider-inference.js';

export const COMPLEXITY_LEVELS = Object.freeze(['low', 'medium', 'high']);

// The new descriptor capability fields Phase 1 introduces. Only these are
// lifted from descriptor.capabilities — the pre-existing harness-mechanics
// fields (execution, streaming, tokenReporting, …) are a different axis.
const DESCRIPTOR_CAPABILITY_FIELDS = Object.freeze([
  'locality', 'cost', 'rateLimited', 'concurrency', 'maxComplexity', 'defaultTimeoutMs', 'opaqueModelId',
]);

/**
 * Resolve the capability bundle for an agent (or bare provider id).
 *
 * @param {Object|string} agentOrProvider - agent-like object ({provider,
 *   timeout?, maxConcurrent?, maxComplexity?}) or a provider id string
 * @returns {{provider: string, locality: 'local'|'cloud', cost: number,
 *   rateLimited: boolean, concurrency: number|null,
 *   maxComplexity: 'low'|'medium'|'high', defaultTimeoutMs: number,
 *   opaqueModelId: boolean}}
 */
export function capabilitiesFor(agentOrProvider) {
  const agent = typeof agentOrProvider === 'string' ? { provider: agentOrProvider } : (agentOrProvider || {});
  const provider = agent.provider || 'unknown';

  const legacy = legacyStaticFor(provider);
  const caps = {
    provider,
    ...legacy,
    // Enforced-config values, read live (see header). NOTE the ?? — a cap of
    // 0 must pass through as 0, preserving the falsy-zero behavior the
    // characterization suite pins (a 0 cap currently DISABLES the cap at the
    // sandbox; whether to fix that is a deliberate Phase 2 decision, not a
    // side effect of this resolver).
    concurrency: config.sandbox?.maxPerProvider?.[provider] ?? null, // null ⇒ unlimited (today's behavior for everything but ollama)
    maxComplexity: config.tasks?.complexityGate?.[provider] ?? 'high',
    defaultTimeoutMs: config.agents?.timeouts?.[provider] ?? config.agents?.timeouts?.claude ?? 900000,
  };

  // Descriptor capability fields override legacy defaults (a descriptor that
  // declares locality/cost/… is the BYOH acceptance path: new local harness
  // = descriptor, not core edits).
  const descriptor = getDescriptor(provider);
  if (descriptor?.capabilities) {
    for (const f of DESCRIPTOR_CAPABILITY_FIELDS) {
      if (descriptor.capabilities[f] !== undefined) caps[f] = descriptor.capabilities[f];
    }
  }

  // Agent-level overrides win over everything (operator intent).
  if (agent.maxConcurrent !== undefined) caps.concurrency = agent.maxConcurrent;
  if (agent.maxComplexity !== undefined && COMPLEXITY_LEVELS.includes(agent.maxComplexity)) caps.maxComplexity = agent.maxComplexity;
  if (agent.timeout !== undefined && Number.isFinite(agent.timeout)) caps.defaultTimeoutMs = agent.timeout;

  return caps;
}

/** locality === 'local' — the routing/budget discriminator Phase 2 migrates to. */
export function isLocal(agentOrProvider) {
  return capabilitiesFor(agentOrProvider).locality === 'local';
}

/** rateLimited === false ⇒ fallback-eligible, "always available". */
export function isRateLimited(agentOrProvider) {
  return capabilitiesFor(agentOrProvider).rateLimited === true;
}

/**
 * Cost tier, mirroring tasks.js PROVIDER_COST_TIER exactly (the ladder the
 * cheapest-first router sorts by). Unknown providers get tier 1, same as
 * getAgentCostTier's fallback.
 */
export function costTier(agentOrProvider) {
  const caps = capabilitiesFor(agentOrProvider);
  if (Object.prototype.hasOwnProperty.call(PROVIDER_COST_TIER, caps.provider)) {
    return PROVIDER_COST_TIER[caps.provider];
  }
  return caps.locality === 'local' ? 0 : 1;
}
