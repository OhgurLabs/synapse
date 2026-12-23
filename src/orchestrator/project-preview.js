/**
 * Optional per-project live-preview target (RFC Desktop Phase 1B).
 *
 * Null clears. Unknown keys are rejected. url is http: or https: only, with
 * no userinfo and a 4096-character cap — file:, javascript:, data:, and every
 * other scheme are refused so a preview target cannot become a local-file or
 * script load, and credentials are not stored in project config (A09/A08).
 */

export const PREVIEW_KEYS = Object.freeze([
  'url',
  'port',
  'entryFile',
  'autoOpen',
  'autoRefreshOnCommit',
  'allowPopout',
  'viewportPresets',
]);

export const DEFAULT_VIEWPORT_PRESETS = Object.freeze(['desktop', 'mobile', 'fill']);

const ALLOWED_KEYS = new Set(PREVIEW_KEYS);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VIEWPORT_PRESETS = new Set(DEFAULT_VIEWPORT_PRESETS);
const MAX_URL_LENGTH = 4096;
const MAX_ENTRY_FILE_LENGTH = 4096;

export class ProjectPreviewError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ProjectPreviewError';
    this.code = 'INVALID_PREVIEW';
    this.statusCode = statusCode;
  }
}

function fail(message) {
  throw new ProjectPreviewError(message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeUrl(value) {
  if (value == null) return null;
  if (typeof value !== 'string') fail('preview.url must be an http(s) URL or null');
  if (value.length === 0 || value.length > MAX_URL_LENGTH) {
    fail('preview.url must be an http(s) URL of at most 4096 characters');
  }
  // Reject whitespace and backslash before the parser rewrites them into a
  // different URL than the operator typed.
  if (/[\s\u0000-\u001f\u007f\\]/.test(value)) {
    fail('preview.url contains forbidden characters');
  }
  if (!/^https?:\/\//i.test(value)) {
    fail('preview.url must use http: or https:');
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail('preview.url must be an http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail('preview.url must use http: or https:');
  }
  const authority = value.slice(value.indexOf('://') + 3).split(/[/?#]/, 1)[0];
  if (authority.includes('@') || parsed.username !== '' || parsed.password !== '') {
    fail('preview.url must not include userinfo');
  }
  if (!parsed.hostname) fail('preview.url must include a host');
  if (parsed.port !== '') {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      fail('preview.url port must be an integer from 1 to 65535');
    }
  }
  if (parsed.href.length > MAX_URL_LENGTH) {
    fail('preview.url must be an http(s) URL of at most 4096 characters');
  }
  return parsed.href;
}

function normalizePort(value) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    fail('preview.port must be an integer from 1 to 65535 or null');
  }
  return value;
}

function entryFileUnsafe(value) {
  if (value.startsWith('/') || value.includes('\\') || value.includes(':')) return true;
  return value.split('/').includes('..');
}

function normalizeEntryFile(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ENTRY_FILE_LENGTH) {
    fail('preview.entryFile must be a relative path or null');
  }
  if (value !== value.trim() || /[\s\u0000-\u001f\u007f\\]/.test(value)) {
    fail('preview.entryFile must be a relative path or null');
  }
  let decoded = value;
  for (let i = 0; i < 3; i++) {
    if (entryFileUnsafe(decoded)) {
      fail('preview.entryFile must be a relative path without ".." or a scheme');
    }
    if (!decoded.includes('%')) break;
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      fail('preview.entryFile must be a relative path or null');
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (entryFileUnsafe(decoded)) {
    fail('preview.entryFile must be a relative path without ".." or a scheme');
  }
  return value;
}

function readBool(input, key, fallback) {
  if (!Object.hasOwn(input, key) || input[key] === undefined) return fallback;
  if (typeof input[key] !== 'boolean') fail(`preview.${key} must be a boolean`);
  return input[key];
}

function readPresets(input) {
  if (!Object.hasOwn(input, 'viewportPresets') || input.viewportPresets === undefined) {
    return [...DEFAULT_VIEWPORT_PRESETS];
  }
  const value = input.viewportPresets;
  if (!Array.isArray(value)) {
    fail('preview.viewportPresets must be a subset of desktop, mobile, fill');
  }
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || !VIEWPORT_PRESETS.has(item) || seen.has(item)) {
      fail('preview.viewportPresets must be a subset of desktop, mobile, fill');
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * @param {unknown} input null clears; otherwise a preview object
 * @returns {null | {
 *   url: string | null,
 *   port: number | null,
 *   entryFile: string | null,
 *   autoOpen: boolean,
 *   autoRefreshOnCommit: boolean,
 *   allowPopout: boolean,
 *   viewportPresets: string[],
 * }}
 */
export function normalizeProjectPreview(input) {
  if (input == null) return null;
  if (!isPlainObject(input)) fail('preview must be an object or null');
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key) || !ALLOWED_KEYS.has(key)) {
      const label = typeof key === 'string' ? key.slice(0, 64) : 'invalid';
      fail(`Unknown preview key "${label}"`);
    }
  }
  return {
    url: normalizeUrl(input.url),
    port: normalizePort(input.port),
    entryFile: normalizeEntryFile(input.entryFile),
    autoOpen: readBool(input, 'autoOpen', false),
    autoRefreshOnCommit: readBool(input, 'autoRefreshOnCommit', true),
    allowPopout: readBool(input, 'allowPopout', true),
    viewportPresets: readPresets(input),
  };
}
