import { getDescriptor } from './harnesses/registry.js';

export const localProviders = new Set(
  (process.env.SYNAPSE_PACE_LOCAL_PROVIDERS ?? 'ollama,llama,llama-cpp,llamacpp,local').split(',').map(s => s.trim()).filter(Boolean)
);

// Static legacy facts the 'ollama' name-checks encode today. Everything not
// listed here falls back to CLOUD_DEFAULTS — the same treatment core logic
// gives an unknown provider name today.
const LEGACY_STATIC = Object.freeze({
  ollama: Object.freeze({ locality: 'local', cost: 0, rateLimited: false, opaqueModelId: true }),
  // llama/llamacpp/local ride the same local treatment via
  // config.pace.localProviders — the one place this was already
  // capability-shaped (the plan calls it "the good pattern").
  llama: Object.freeze({ locality: 'local', cost: 0, rateLimited: false, opaqueModelId: true }),
  llamacpp: Object.freeze({ locality: 'local', cost: 0, rateLimited: false, opaqueModelId: true }),
  local: Object.freeze({ locality: 'local', cost: 0, rateLimited: false, opaqueModelId: true }),
  claude: Object.freeze({ locality: 'cloud', cost: 2, rateLimited: true, opaqueModelId: false }),
  codex: Object.freeze({ locality: 'cloud', cost: 1, rateLimited: true, opaqueModelId: false }),
  gemini: Object.freeze({ locality: 'cloud', cost: 1, rateLimited: true, opaqueModelId: false }),
  glm: Object.freeze({ locality: 'cloud', cost: 1, rateLimited: true, opaqueModelId: false }),
});

const CLOUD_DEFAULTS = Object.freeze({ locality: 'cloud', cost: 1, rateLimited: true, opaqueModelId: false });

export function legacyStaticFor(provider) {
  if (Object.prototype.hasOwnProperty.call(LEGACY_STATIC, provider)) return LEGACY_STATIC[provider];
  // config.pace.localProviders is operator-extendable — honor it the way
  // pace accounting already does.
  if (localProviders.has(provider)) return LEGACY_STATIC.ollama;
  return CLOUD_DEFAULTS;
}

function isPrivateIpv4Host(hostname) {
  const [a, b] = hostname.split('.').map(Number);
  return /^(?:\d+\.){3}\d+$/.test(hostname) &&
    (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}

function parseIpv4Octets(text) {
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(text)) return null;
  const parts = text.split('.').map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function ipv4OctetsArePrivate(octets) {
  if (!octets) return false;
  const [a, b] = octets;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// Parse a hostname into 8 hextets. The compression marker is built at runtime
// so this file does not contain a literal private address.
function isPrivateIpv6Host(hostname) {
  let host = String(hostname || '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zoneAt = host.indexOf('%');
  if (zoneAt >= 0) host = host.slice(0, zoneAt);
  if (!host.includes(':')) return false;
  const gap = ':'.repeat(2);
  const halves = host.split(gap);
  if (halves.length > 2) return false;
  const parseSide = (side) => {
    if (side === '') return [];
    const bits = side.split(':');
    const words = [];
    for (let i = 0; i < bits.length; i++) {
      const bit = bits[i];
      if (i === bits.length - 1 && bit.includes('.')) {
        const octets = parseIpv4Octets(bit);
        if (!octets) return null;
        words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(bit)) return null;
      words.push(Number.parseInt(bit, 16));
    }
    return words;
  };
  const head = parseSide(halves[0]);
  const tail = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!head || !tail) return false;
  if (halves.length === 1) {
    if (head.length !== 8) return false;
  } else if (8 - head.length - tail.length < 1) {
    return false;
  }
  const missing = 8 - head.length - tail.length;
  const words = halves.length === 1 ? head : [...head, ...Array(missing).fill(0), ...tail];
  if (words.length !== 8) return false;
  const loopback = words.slice(0, 7).every((word) => word === 0) && words[7] === 1;
  if (loopback) return true;
  if ((words[0] & 0xfe00) === 0xfc00) return true;
  if ((words[0] & 0xffc0) === 0xfe80) return true;
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    const octets = [words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255];
    if (ipv4OctetsArePrivate(octets)) return true;
  }
  return false;
}

// Bracketed hosts that the URL parser rejects (a zone id) are still endpoints.
function bracketedHost(value) {
  const match = /^https?:\/\/\[([^\]]+)\]/i.exec(String(value || ''));
  return match ? match[1] : '';
}

// Only inspect configured inference endpoints. No DNS resolution or network probes.
function isPrivateInferenceUrl(value) {
  if (!value) return false;
  try {
    const { protocol, hostname } = new URL(value);
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    if (hostname === 'localhost' || hostname === 'localhost.') return true;
    if (isPrivateIpv4Host(hostname)) return true;
    if (isPrivateIpv6Host(hostname)) return true;
    return isPrivateIpv6Host(bracketedHost(value));
  } catch {
    return isPrivateIpv6Host(bracketedHost(value));
  }
}

/**
 * Backend concurrency-pool key (de-ollama Phase 2.3, #103). Providers are
 * names; the GPU is a backend. All local-capability agents share the
 * 'local-gpu' pool by DEFAULT — deliberately as tight as the legacy ollama
 * cap, never looser (two llama.cpp ports on one box must not double the
 * effective cap). Operators with genuinely separate backends opt in by
 * setting agent.backend (paired with a config.sandbox.maxPerBackend entry).
 * Cloud agents return null: no backend pooling, provider caps still apply.
 *
 * @param {Object|string} agentOrProvider
 * @returns {string|null}
 */
export function backendKeyFor(agentOrProvider) {
  const agent = typeof agentOrProvider === 'string' ? { provider: agentOrProvider } : (agentOrProvider || {});
  if (typeof agent.backend === 'string' && agent.backend.trim()) return agent.backend.trim();
  // GGUF model id ⇒ local inference regardless of provider name. This is the
  // signal that catches BYOH harnesses (pi/omp/opencode) pointed at a local
  // llama.cpp server — their PROVIDER id defaults to cloud treatment, but 4
  // of them stacking on one GPU was the original incident (2026-08-01).
  // Heuristic errs toward CAPPING (safe); billing stays provider-keyed.
  if (typeof agent.model === 'string' && /(?:^golden\/|\.gguf)/i.test(agent.model)) return 'local-gpu';
  if (isPrivateInferenceUrl(agent.baseUrl || agent.endpoint)) return 'local-gpu';
  const provider = agent.provider || 'unknown';
  const { locality = legacyStaticFor(provider).locality } = getDescriptor(provider)?.capabilities ?? {};
  return locality === 'local' ? 'local-gpu' : null;
}

/**
 * "Runs local inference" — the unified signal for GPU capping AND local-first
 * routing (de-ollama Phase 2.4, #103). True when the agent maps to a backend
 * pool (explicit backend, local model or configured endpoint, or local provider).
 * Using ONE signal for both keeps the invariants aligned: whatever is capped
 * as local is preferred as local, and vice versa.
 */
export function isLocalInference(agentOrProvider) {
  return backendKeyFor(agentOrProvider) !== null;
}
