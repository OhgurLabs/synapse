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
import { backendKeyFor, legacyStaticFor, isLocalInference } from './provider-inference.js';

export { backendKeyFor, isLocalInference };

export const COMPLEXITY_LEVELS = Object.freeze(['low', 'medium', 'high']);

// The descriptor capability fields Phase 1 introduces. Only these are lifted
// from descriptor.capabilities — harness-mechanics fields (execution,
// streaming, tokenReporting, …) stay on the harness descriptor axis.
const STATIC_DESCRIPTOR_CAPABILITY_FIELDS = Object.freeze([
  'locality', 'cost', 'rateLimited', 'opaqueModelId',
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
  const descriptor = getDescriptor(provider);
  const descCaps = descriptor?.capabilities
    ? { ...descriptor.capabilities, ...(descriptor.providerCapabilities?.[provider] || {}) }
    : null;
  const configConcurrency = config.sandbox?.maxPerProvider?.[provider];
  const configMaxComplexity = config.tasks?.complexityGate?.[provider];
  const configTimeoutMs = config.agents?.timeouts?.[provider];
  const caps = {
    provider,
    ...legacy,
    // Enforced-config values, read live (see header). NOTE the ?? — a cap of
    // 0 must pass through as 0, preserving the falsy-zero behavior the
    // characterization suite pins (a 0 cap currently DISABLES the cap at the
    // sandbox; whether to fix that is a deliberate Phase 2 decision, not a
    // side effect of this resolver).
    concurrency: configConcurrency ?? null, // null ⇒ unlimited (today's behavior for everything but ollama)
    maxComplexity: configMaxComplexity ?? 'high',
    defaultTimeoutMs: configTimeoutMs ?? config.agents?.timeouts?.claude ?? 900000,
  };

  // Descriptor capability fields override legacy defaults (a descriptor that
  // declares locality/cost/… is the BYOH acceptance path: new local harness
  // = descriptor, not core edits). Multi-provider descriptors like opencode
  // supply per-provider overrides via descriptor.providerCapabilities.
  // Config-backed fields only fall back to descriptor defaults when config has
  // no explicit entry for this provider, so operator env overrides stay authoritative.
  if (descCaps) {
    for (const f of STATIC_DESCRIPTOR_CAPABILITY_FIELDS) {
      if (descCaps[f] !== undefined) caps[f] = descCaps[f];
    }
    if (descCaps.concurrency !== undefined && configConcurrency === undefined) {
      caps.concurrency = descCaps.concurrency;
    }
    if (descCaps.maxComplexity !== undefined && configMaxComplexity === undefined) {
      caps.maxComplexity = descCaps.maxComplexity;
    }
    if (descCaps.defaultTimeoutMs !== undefined && configTimeoutMs === undefined) {
      caps.defaultTimeoutMs = descCaps.defaultTimeoutMs;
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
  if (isLocalInference(agentOrProvider)) return 0;
  const caps = capabilitiesFor(agentOrProvider);
  if (Object.prototype.hasOwnProperty.call(PROVIDER_COST_TIER, caps.provider)) {
    return PROVIDER_COST_TIER[caps.provider];
  }
  return typeof caps.cost === 'number' ? caps.cost : (caps.locality === 'local' ? 0 : 1);
}

/**
 * Resolve the effective per-provider and per-backend concurrency caps for an agent.
 * Single source of truth for CORE-21 / ORCH-19:
 *   - Local inference agents gate on sandbox.maxPerProvider, agent/descriptor
 *     capabilities.concurrency, and shared backendKeyFor() sandbox.maxPerBackend.
 *   - Non-local agents gate on sandbox.maxPerProvider, tasks.maxConcurrentPerProvider
 *     (for non-local cloud caps like claude/glm), and agent/descriptor capabilities.concurrency.
 *
 * @param {Object|string} agentOrProvider
 * @param {Object} [cfg=config]
 * @returns {{ providerCap: number|null, backendKey: string|null, backendCap: number|null }}
 */
export function concurrencyLimitsFor(agentOrProvider, cfg = config) {
  const agent = typeof agentOrProvider === 'string' ? { provider: agentOrProvider } : (agentOrProvider || {});
  const provider = agent.provider || 'unknown';
  const local = isLocalInference(agent);
  const backendKey = local ? backendKeyFor(agent) : null;
  const caps = capabilitiesFor(agent);

  let providerCap = null;
  if (agent.maxConcurrent !== undefined && agent.maxConcurrent !== null) {
    providerCap = agent.maxConcurrent;
  } else if (cfg?.sandbox?.maxPerProvider?.[provider] !== undefined && cfg.sandbox.maxPerProvider[provider] !== null) {
    providerCap = cfg.sandbox.maxPerProvider[provider];
  } else if (!local && cfg?.tasks?.maxConcurrentPerProvider?.[provider] !== undefined && cfg.tasks.maxConcurrentPerProvider[provider] !== null) {
    providerCap = cfg.tasks.maxConcurrentPerProvider[provider];
  } else if (caps.concurrency !== undefined && caps.concurrency !== null) {
    providerCap = caps.concurrency;
  }

  let backendCap = null;
  if (backendKey) {
    if (cfg?.sandbox?.maxPerBackend && Object.hasOwn(cfg.sandbox.maxPerBackend, backendKey)) {
      backendCap = cfg.sandbox.maxPerBackend[backendKey];
    } else if (caps.concurrency !== undefined && caps.concurrency !== null) {
      backendCap = caps.concurrency;
    } else if (cfg?.sandbox?.maxPerBackend && Object.hasOwn(cfg.sandbox.maxPerBackend, 'local-gpu')) {
      backendCap = cfg.sandbox.maxPerBackend['local-gpu'];
    }
  }

  return { providerCap, backendKey, backendCap };
}
