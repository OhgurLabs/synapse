/**
 * @module provider-meta.js
 * @domain Shared Provider Registry Metadata & Model Formatting
 * @description Pure ES module providing:
 *   (a) cached /api/providers lookup (metadata map keyed by lowercase id
 *       with { id, label, defaultColor, locality, supportsMaxTurns } plus
 *       registry list order),
 *   (b) single generic shortModel(model, displayModel) helper preferring
 *       server-supplied displayModel and stripping path prefix, trailing
 *       .gguf, and -YYYYMMDD date tags, and
 *   (c) shared storage key constant LAST_CHANNEL_KEY.
 *
 * Safe to import directly in ES modules / Node tests, and also attaches
 * window.SynapseProviderMeta for IIFE UI modules.
 */

export const LAST_CHANNEL_KEY = 'synapse_last_channel';

/**
 * Format a model identifier for compact UI display.
 * Prefers non-blank server-supplied displayModel override; next checks
 * declarative modelLabels cached from /api/providers (scoped to provider
 * when given, or across loaded providers in registry order); otherwise
 * strips path/namespace prefixes, trailing .gguf extensions, and -YYYYMMDD
 * date tags.
 *
 * @param {string|null|undefined} model
 * @param {string|null|undefined} displayModel
 * @param {string|null|undefined} provider
 * @returns {string}
 */
export function shortModel(model, displayModel, provider) {
  if (displayModel != null) {
    const dm = String(displayModel).trim();
    if (dm) return dm;
  }
  if (!model) return '';
  const raw = String(model).trim();
  if (!raw) return '';
  let s = raw;
  const slashIdx = s.lastIndexOf('/');
  if (slashIdx !== -1 && slashIdx < s.length - 1) {
    s = s.slice(slashIdx + 1);
  }
  s = s.replace(/\.gguf$/i, '');
  s = s.replace(/-\d{8}$/, '');

  const lookupLabel = (labels) => {
    if (!labels) return null;
    if (Object.prototype.hasOwnProperty.call(labels, raw)) return labels[raw];
    if (Object.prototype.hasOwnProperty.call(labels, s)) return labels[s];
    return null;
  };

  if (provider != null && String(provider).trim()) {
    const key = String(provider).trim().toLowerCase();
    const hit = lookupLabel(providerMap[key]?.modelLabels);
    if (hit) return hit;
  } else {
    for (const id of providerOrder) {
      const hit = lookupLabel(providerMap[id]?.modelLabels);
      if (hit) return hit;
    }
  }
  return s;
}

// --- Cached /api/providers Registry Metadata ---

let providerList = [];
let providerMap = Object.create(null);
let providerOrder = [];
let loaded = false;
let inFlightPromise = null;

/**
 * Normalize a 3-digit shorthand hex color (#rgb) to canonical 6-digit #rrggbb.
 * Existing 6-digit hex colors are lowercased; non-hex CSS values are returned trimmed.
 *
 * @param {string|null|undefined} color
 * @returns {string|null}
 */
export function normalizeHexColor(color) {
  if (typeof color !== 'string') return null;
  const trimmed = color.trim();
  if (!trimmed) return null;
  const shortHex = trimmed.match(/^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/);
  if (shortHex) {
    const [, r, g, b] = shortHex;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

function normalizeProvider(entry) {
  if (!entry || typeof entry.id !== 'string') return null;
  const rawId = entry.id.trim();
  const id = rawId.toLowerCase();
  if (!id) return null;
  const meta = {
    id,
    label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : rawId,
    defaultColor: normalizeHexColor(entry.defaultColor),
    locality: typeof entry.locality === 'string' && entry.locality.trim()
      ? entry.locality.trim().toLowerCase()
      : null,
    supportsMaxTurns: Boolean(entry.supportsMaxTurns),
  };
  if (entry.defaultModel !== undefined) meta.defaultModel = entry.defaultModel;
  if (entry.modelLabels && typeof entry.modelLabels === 'object' && !Array.isArray(entry.modelLabels)) {
    const labels = Object.create(null);
    for (const [modelId, label] of Object.entries(entry.modelLabels)) {
      const k = String(modelId).trim();
      if (k && typeof label === 'string' && label.trim()) {
        labels[k] = label.trim();
      }
    }
    meta.modelLabels = labels;
  }
  return meta;
}

function buildSnapshot() {
  const mapCopy = Object.create(null);
  for (const id of providerOrder) {
    const entry = providerMap[id];
    mapCopy[id] = entry.modelLabels
      ? { ...entry, modelLabels: { ...entry.modelLabels } }
      : { ...entry };
  }
  return {
    map: mapCopy,
    order: [...providerOrder],
    list: providerList.map((p) => (p.modelLabels ? { ...p, modelLabels: { ...p.modelLabels } } : { ...p })),
    loaded,
  };
}

/**
 * Populate or replace the cached provider metadata from a raw /api/providers array.
 *
 * @param {Array<Object>} rawList
 * @returns {{ map: Object, order: string[], list: Object[], loaded: boolean }}
 */
export function setProviders(rawList) {
  if (!Array.isArray(rawList)) return buildSnapshot();
  const nextList = [];
  const nextMap = Object.create(null);
  const nextOrder = [];
  for (const entry of rawList) {
    const normalized = normalizeProvider(entry);
    if (!normalized) continue;
    if (!nextMap[normalized.id]) {
      nextOrder.push(normalized.id);
      nextList.push(normalized);
    } else {
      const idx = nextList.findIndex((p) => p.id === normalized.id);
      if (idx !== -1) nextList[idx] = normalized;
    }
    nextMap[normalized.id] = normalized;
  }
  providerList = nextList;
  providerMap = nextMap;
  providerOrder = nextOrder;
  loaded = true;
  return buildSnapshot();
}

/**
 * Clear the cached provider metadata (primarily for tests or forced reloads).
 */
export function resetProvidersCache() {
  providerList = [];
  providerMap = Object.create(null);
  providerOrder = [];
  loaded = false;
  inFlightPromise = null;
}

/**
 * Fetch and cache /api/providers metadata once (deduplicating concurrent calls).
 * Failed or unavailable fetches are not cached permanently so later calls retry.
 *
 * @param {{ authFetch?: Function, force?: boolean }} [options]
 * @returns {Promise<{ map: Object, order: string[], list: Object[], loaded: boolean }>}
 */
export async function loadProviders(options = {}) {
  const force = Boolean(options && options.force);
  if (loaded && !force) return buildSnapshot();
  if (inFlightPromise && !force) return inFlightPromise;

  const fetchFn = options?.authFetch
    || (typeof window !== 'undefined' && window.SynapseWebSocket?.authFetch)
    || (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);

  if (typeof fetchFn !== 'function') return buildSnapshot();

  const request = (async () => {
    try {
      const res = await fetchFn('/api/providers');
      if (!res || !res.ok) return buildSnapshot();
      const data = await res.json();
      return setProviders(data);
    } catch {
      return buildSnapshot();
    } finally {
      if (inFlightPromise === request) inFlightPromise = null;
    }
  })();

  inFlightPromise = request;
  return request;
}

export function getProvidersSnapshot() {
  return buildSnapshot();
}

export function getProviderMeta(providerId) {
  if (!providerId) return null;
  const key = String(providerId).trim().toLowerCase();
  if (!key || !providerMap[key]) return null;
  return { ...providerMap[key] };
}

export function getProviderOrder() {
  return [...providerOrder];
}

export function getProviderList() {
  return providerList.map((p) => ({ ...p }));
}

export function isProvidersLoaded() {
  return loaded;
}

const api = {
  LAST_CHANNEL_KEY,
  shortModel,
  normalizeHexColor,
  setProviders,
  resetProvidersCache,
  loadProviders,
  getProvidersSnapshot,
  getProviderMeta,
  getProviderOrder,
  getProviderList,
  isProvidersLoaded,
};

if (typeof window !== 'undefined') {
  window.SynapseProviderMeta = api;
}
