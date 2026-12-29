import { createHash } from 'node:crypto';
import { getDescriptor } from '../harnesses/registry.js';
import { LOCAL_PROVIDER_ALIASES, isLocalInference, legacyStaticFor } from '../provider-inference.js';

// The offline Loop evidence verifier imports the Loop engine, so route checks
// here must remain safe to import without config.js.

// Rate limit bucket semantics: cooldowns propagate per provider/model/agent depending on bucket type
// Each provider has different bucket granularity:
//   - Codex: provider-wide bucket (all codex agents share one ChatGPT Plus subscription pool)
//   - Claude: per-model bucket (opus vs sonnet are separate buckets)
//   - Gemini: per-agent bucket (each Gemini agent has independent limits)
//   - GLM: provider-wide bucket (all GLM agents share 5h and weekly limits)
//
// cooldownByReason: when the CB trips, the cooldown duration is selected by the
// dominant failure reason in the recent failure window, NOT a single fallback.
// This prevents 10-minute cloud blips (timeout/empty_response) from triggering
// the 5-hour quota-reset cooldown reserved for actual parsed rate-limit messages.
// fallbackCooldownMs: kept for backward compat when reason is missing/unknown.
const LOCAL_RATE_SEMANTICS = Object.freeze({
  propagate: 'none',
  noRateLimits: true,
  description: 'Local inference — no provider rate limits, errors are local capacity/timeouts',
});

export const RATE_LIMIT_SEMANTICS = Object.freeze({
  codex: {
    propagate: 'provider',
    fallbackCooldownMs: 60 * 60 * 1000,
    cooldownByReason: {
      rate_limit:     60 * 60 * 1000,   // 1h — parsed quota reset (ChatGPT Plus daily/weekly)
      timeout:        15 * 60 * 1000,   // 15m — codex subprocess hang/SIGKILL
      empty_response: 10 * 60 * 1000,   // 10m — codex returned no content
      transient:       5 * 60 * 1000,   // 5m  — 503/overloaded
      auth_error:      5 * 60 * 1000,   // 5m  — surface fast for operator
      unknown:        30 * 60 * 1000,   // 30m — defensive default
    },
    description: 'Shared bucket — all Codex models on one ChatGPT Plus subscription',
  },
  claude: { propagate: 'model', description: 'Per-model bucket (claude-opus-4-6 vs claude-sonnet)' },
  gemini: { propagate: 'agent', description: 'Per-agent bucket — each Gemini agent has independent limits' },
  glm: {
    propagate: 'provider',
    fallbackCooldownMs: 5 * 60 * 60 * 1000,
    cooldownByReason: {
      rate_limit:     5 * 60 * 60 * 1000, // 5h — confirmed quota message (z.ai weekly/5h bucket)
      timeout:        15 * 60 * 1000,     // 15m — z.ai cloud blip / opencode session never produced content
      empty_response: 10 * 60 * 1000,     // 10m — session opened, model emitted no text
      transient:       5 * 60 * 1000,     // 5m  — 503/overloaded
      auth_error:      5 * 60 * 1000,     // 5m  — surface fast
      unknown:        30 * 60 * 1000,     // 30m — defensive default
    },
    // Z.AI prints reset times as naive "YYYY-MM-DD HH:MM:SS" in Beijing time
    // (UTC+8) — verified 2026-08-16: quota was back at 01:28Z while the message
    // said "reset at 2026-08-16 03:51:58" (= 19:51Z the day before).
    naiveTimestampUtcOffsetMin: 480,
    description: 'Shared bucket — all GLM agents share 5h and weekly limits',
  },
  ollama: LOCAL_RATE_SEMANTICS,
  ...Object.fromEntries(LOCAL_PROVIDER_ALIASES.map(alias => [alias, LOCAL_RATE_SEMANTICS])),
  local: LOCAL_RATE_SEMANTICS,
  antigravity: {
    propagate: 'bucket',
    fallbackCooldownMs: 60 * 60 * 1000,
    cooldownByReason: {
      rate_limit:     60 * 60 * 1000,   // 1h when the message carries no reset (usually parses exact "Resets in XhYmZs")
      billing:    6 * 60 * 60 * 1000,   // 6h — subscription/quota tier exhausted; operator action
      timeout:        15 * 60 * 1000,
      empty_response: 10 * 60 * 1000,
      transient:       5 * 60 * 1000,
      auth_error:      5 * 60 * 1000,
      unknown:        30 * 60 * 1000,
    },
    description: 'Model-family buckets — antigravity:claude-gpt (shared Claude+GPT), antigravity:argon (7d), antigravity:gemini (5h + 7d)',
  },
  grok: {
    propagate: 'provider',
    fallbackCooldownMs: 60 * 60 * 1000,
    cooldownByReason: {
      rate_limit:     60 * 60 * 1000,
      billing:    6 * 60 * 60 * 1000,   // 6h — "Grok Build usage balance exhausted" (402) needs a top-up
      timeout:        15 * 60 * 1000,
      empty_response: 10 * 60 * 1000,
      transient:       5 * 60 * 1000,
      auth_error:      5 * 60 * 1000,
      unknown:        30 * 60 * 1000,
    },
    description: 'Shared bucket — one xAI Grok Build account',
  },
});

/**
 * Resolve the quota-bucket identity for a (provider, model) pair.
 * Used consistently across cooldown propagation, rate-limit circuit-breaker
 * keying, and pace accounting so separate subscription pools on one provider
 * never poison each other:
 *   - grok:        'grok' (1 shared bucket)
 *   - codex:       'codex' (1 shared bucket)
 *   - antigravity: 'antigravity:claude-gpt' (Claude Opus/Sonnet + GPT-OSS)
 *                  'antigravity:argon'      (Gemini 4 Argon 7-day bucket)
 *                  'antigravity:gemini'     (Gemini 3.8 Flash 5h + 7d buckets)
 *   - local (llama/ollama): null (no provider rate limits)
 */
export function quotaBucketKey(provider, model = null) {
  const p = String(provider || '').trim().toLowerCase();
  if (!p) return null;
  const sem = RATE_LIMIT_SEMANTICS[p];
  if (sem?.noRateLimits || sem?.propagate === 'none') return null;
  const desc = getDescriptor(p);
  const rateLimited = desc?.providerCapabilities?.[p]?.rateLimited
    ?? desc?.capabilities?.rateLimited
    ?? legacyStaticFor(p).rateLimited;
  if (rateLimited === false || isLocalInference({ provider: p, model })) return null;
  if (p === 'antigravity') {
    const m = String(model || '').toLowerCase();
    if (/argon/.test(m)) return 'antigravity:argon';
    if (/claude|opus|sonnet|haiku|gpt/.test(m)) return 'antigravity:claude-gpt';
    if (/gemini/.test(m)) return 'antigravity:gemini';
    return 'antigravity:other';
  }
  if (sem?.propagate === 'provider') return p;
  if (sem?.propagate === 'model' && model) return `${p}:${String(model).toLowerCase()}`;
  if (p === 'gemini' && model) return `gemini:${String(model).toLowerCase()}`;
  return p;
}

export function quotaKeyForAgent(agent) {
  const provider = String(agent?.provider || '').toLowerCase();
  if (!provider) return null;
  const key = isLocalInference(agent) ? provider + ':local' : quotaBucketKey(provider, agent.model) || provider;
  if (/^[a-z0-9][a-z0-9._:/@+-]{0,127}$/.test(key)) return key;
  const clean = provider.replace(/[^a-z0-9]/g, '').slice(0, 24) || 'provider';
  return clean + ':' + createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/**
 * Provider-wide circuit-breaker key for an agent (ORCH-10/D17). A local agent
 * hosted on a cloud provider name (GGUF model, private endpoint, explicit
 * backend) gets '<provider>:local', so cloud failures never gate it and its
 * failures never gate cloud peers. Cloud agents and natively local providers
 * (llama, ollama) keep the bare provider key.
 */
export function breakerProviderForAgent(agent, fallbackProvider = null) {
  const provider = agent?.provider || fallbackProvider;
  if (!provider) return null;
  return isLocalInference(agent) && !isLocalInference(String(provider).toLowerCase())
    ? `${String(provider).toLowerCase()}:local`
    : provider;
}

/** Rate-limit breaker key: the quota bucket for cloud agents, else the key above. */
export function breakerKeyForAgent(agent, fallbackProvider = null) {
  const provider = agent?.provider || fallbackProvider;
  const cloudBucket = isLocalInference(agent) ? null : quotaBucketKey(provider, agent?.model || null);
  return cloudBucket || String(breakerProviderForAgent(agent, fallbackProvider) || 'unknown').toLowerCase();
}

/** Whether a breaker opening under `key` should put `agent` on cooldown. Never for local inference. */
export function breakerOpenCoolsAgent(key, agent) {
  if (!agent || isLocalInference(agent)) return false;
  return key.includes(':') ? quotaBucketKey(agent.provider, agent.model) === key : agent.provider === key;
}

export function providerRouteAllowed(stateManager, projectId, agent, intent = 'autonomous') {
  if (!agent) return false;
  const key = quotaKeyForAgent(agent);
  if (stateManager?.projectAdmission?.(projectId, { provider: key, intent })?.allowed === false) return false;
  if (!key || isLocalInference(agent)) return true;
  return stateManager?.providerQuotas?.telemetry?.(key, { intent })?.allowed !== false;
}

export class LoopRouteDeferredError extends Error {
  constructor(agentId) {
    super(`Loop dispatch for "${agentId}" deferred by an execution window or provider pacing`);
    this.code = 'LOOP_ROUTE_DEFERRED';
    this.statusCode = 409;
  }
}
