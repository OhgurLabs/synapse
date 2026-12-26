/**
 * API keys for external harnesses (Hermes, OpenClaw, scripts, CI).
 *
 * Synapse is "worked within but operated from outside": everything the UI
 * can configure goes through the REST API, so a scoped bearer key gives an
 * external harness the full config surface without sharing the master token
 * or a browser session.
 *
 * Key format: syn_<48 hex chars>. Only the sha256 hash is stored at rest
 * (.synapse/api-keys.json, mode 0600) — the full key is shown exactly once
 * at creation. Roles map onto the existing policy matrix
 * (admin > operator > reviewer > viewer); the policy engine receives the
 * key's role as a roleHint so a viewer key cannot drive operator actions.
 *
 * Legacy records keep { scopedProjectId } and are verified exactly as before.
 * New records may also carry allowedProjects, allowActions, denyActions,
 * ownerUserId, expiresAt, and description. A legacy scopedProjectId is treated
 * as allowedProjects: [scopedProjectId] at verify time.
 */
import { readFileSync, writeFileSync, renameSync, existsSync, chmodSync, statSync } from 'fs';
import { join } from 'path';
import { randomBytes, createHash, timingSafeEqual } from 'crypto';
import { createLogger } from '../logger.js';
import { assertSafeProjectId } from '../safe-id.js';
import { isKnownGrantAction, isAdminOnlyAction, knownActionIds } from './policy.js';

const log = createLogger('api-keys');

const FILE = 'api-keys.json';
const VALID_ROLES = new Set(['admin', 'operator', 'reviewer', 'viewer']);

export class ApiKeyStoreError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ApiKeyStoreError';
    this.statusCode = statusCode;
  }
}

function assertActionList(value, label, { grantableOnly = false } = {}) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new ApiKeyStoreError(`${label} must be an array of action ids`);
  }
  const known = knownActionIds();
  const seen = new Set();
  for (const action of value) {
    if (seen.has(action)) throw new ApiKeyStoreError(`${label} contains a duplicate action`);
    seen.add(action);
    if (grantableOnly) {
      if (!isKnownGrantAction(action)) throw new ApiKeyStoreError(`unknown action: ${action}`);
    } else if (!known.has(action) && !isKnownGrantAction(action)) {
      throw new ApiKeyStoreError(`unknown action: ${action}`);
    }
  }
  return value;
}

function assertProjects(allowedProjects) {
  if (allowedProjects == null) return null;
  if (!Array.isArray(allowedProjects)) {
    throw new ApiKeyStoreError('allowedProjects must be null or an array of project ids');
  }
  const seen = new Set();
  for (const id of allowedProjects) {
    assertSafeProjectId(id);
    if (seen.has(id)) throw new ApiKeyStoreError('allowedProjects contains a duplicate project');
    seen.add(id);
  }
  return [...allowedProjects];
}

function assertExpiry(expiresAt) {
  if (expiresAt == null || expiresAt === '') return null;
  if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
    throw new ApiKeyStoreError('expiresAt must be an ISO timestamp or null');
  }
  return new Date(expiresAt).toISOString();
}

function assertDescription(description) {
  if (description == null || description === '') return '';
  if (typeof description !== 'string') throw new ApiKeyStoreError('description must be a string');
  const clean = description.trim();
  if (clean.length > 200) throw new ApiKeyStoreError('description must be at most 200 characters');
  return clean;
}

function assertNoEscalation(role, allowActions) {
  if (role === 'admin') return;
  for (const action of allowActions) {
    if (isAdminOnlyAction(action)) {
      throw new ApiKeyStoreError(`cannot grant admin-only action "${action}" to role ${role}`);
    }
  }
}

export function createApiKeyStore(synapseDir) {
  const path = join(synapseDir, FILE);
  let cachedKeys = null;
  let cachedKey = null;

  function fileKey() {
    try {
      const st = statSync(path);
      return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch {
      return null;
    }
  }

  function invalidateCache() {
    cachedKeys = null;
    cachedKey = null;
  }

  function cloneRecord(record) {
    const copy = { ...record };
    if (Array.isArray(record.allowedProjects)) copy.allowedProjects = [...record.allowedProjects];
    if (Array.isArray(record.allowActions)) copy.allowActions = [...record.allowActions];
    if (Array.isArray(record.denyActions)) copy.denyActions = [...record.denyActions];
    return copy;
  }

  function loadRaw() {
    const key = fileKey();
    if (!key) {
      invalidateCache();
      return [];
    }
    if (cachedKey === key && cachedKeys !== null) {
      return cachedKeys;
    }
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'));
      const normalized = Array.isArray(data) ? data : [];
      cachedKeys = normalized;
      cachedKey = key;
      return normalized;
    } catch {
      invalidateCache();
      return [];
    }
  }

  function load() {
    return loadRaw().map(cloneRecord);
  }

  function save(keys) {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(keys, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
    try { chmodSync(path, 0o600); } catch { /* best effort on non-POSIX */ }
    const key = fileKey();
    if (key) {
      cachedKeys = keys.map(cloneRecord);
      cachedKey = key;
    } else {
      invalidateCache();
    }
  }

  function hashKey(key) {
    return createHash('sha256').update(key).digest('hex');
  }

  function effectiveScope(record, scopedProjectId) {
    if (Array.isArray(record.allowedProjects)) return record.allowedProjects;
    if (scopedProjectId) return [scopedProjectId];
    return null;
  }

  /**
   * Create a key. Returns { key, record } — `key` is shown once, never stored.
   * The 3-argument form (name, role, scopedProjectId) is the legacy contract.
   * `extras` adds granular fields and marks the record granular.
   */
  function create(name, role = 'operator', scopedProjectId = null, extras = null) {
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new ApiKeyStoreError('name is required');
    }
    if (!VALID_ROLES.has(role)) {
      throw new ApiKeyStoreError(`role must be one of: ${[...VALID_ROLES].join(', ')}`);
    }
    const extra = extras && typeof extras === 'object' && !Array.isArray(extras) ? extras : null;
    let scope = scopedProjectId;
    if (scope !== null && scope !== undefined) assertSafeProjectId(scope);
    let allowedProjects;
    let granular = false;
    if (extra && Object.prototype.hasOwnProperty.call(extra, 'allowedProjects')) {
      allowedProjects = assertProjects(extra.allowedProjects);
      granular = true;
      if (Array.isArray(allowedProjects)) {
        scope = allowedProjects.length === 1 ? allowedProjects[0] : null;
      }
    } else if (scope) {
      allowedProjects = undefined;
    }
    const allowActions = extra && extra.allowActions !== undefined
      ? assertActionList(extra.allowActions, 'allowActions', { grantableOnly: true })
      : [];
    const denyActions = extra && extra.denyActions !== undefined
      ? assertActionList(extra.denyActions, 'denyActions')
      : [];
    if (extra && (extra.allowActions !== undefined || extra.denyActions !== undefined || extra.expiresAt !== undefined || extra.description !== undefined || extra.ownerUserId !== undefined)) {
      granular = true;
    }
    assertNoEscalation(role, allowActions);
    const expiresAt = extra ? assertExpiry(extra.expiresAt) : null;
    const description = extra ? assertDescription(extra.description) : '';
    const ownerUserId = extra && extra.ownerUserId != null ? String(extra.ownerUserId).slice(0, 80) : null;
    if (expiresAt || description || ownerUserId) granular = true;

    const keys = load();
    const cleanName = name.trim().slice(0, 64);
    if (keys.some(k => k.name === cleanName && !k.revokedAt)) {
      throw new ApiKeyStoreError(`an active key named "${cleanName}" already exists`, 409);
    }
    const key = `syn_${randomBytes(24).toString('hex')}`;
    const record = {
      id: `key_${Date.now()}_${randomBytes(3).toString('hex')}`,
      name: cleanName,
      role,
      prefix: key.slice(0, 12),
      hash: hashKey(key),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      ...(scope && { scopedProjectId: scope }),
      ...(allowedProjects !== undefined && { allowedProjects }),
      ...(allowActions.length ? { allowActions } : {}),
      ...(denyActions.length ? { denyActions } : {}),
      ...(ownerUserId && { ownerUserId }),
      ...(expiresAt && { expiresAt }),
      ...(description && { description }),
      ...(granular && { granular: true }),
    };
    keys.push(record);
    save(keys);
    log.info('API key created', { id: record.id, name: cleanName, role, prefix: record.prefix, granular });
    return { key, record: publicView(record) };
  }

  function list() {
    return load().map(publicView);
  }

  function publicView(k) {
    const view = {
      id: k.id,
      name: k.name,
      role: k.role,
      prefix: k.prefix,
      createdAt: k.createdAt,
      lastUsedAt: k.lastUsedAt,
      revokedAt: k.revokedAt,
    };
    if (k.scopedProjectId) view.scopedProjectId = k.scopedProjectId;
    if (k.allowedProjects !== undefined) view.allowedProjects = k.allowedProjects;
    else if (k.scopedProjectId) view.allowedProjects = [k.scopedProjectId];
    if (k.allowActions) view.allowActions = k.allowActions;
    if (k.denyActions) view.denyActions = k.denyActions;
    if (k.ownerUserId) view.ownerUserId = k.ownerUserId;
    if (k.expiresAt) view.expiresAt = k.expiresAt;
    if (k.description) view.description = k.description;
    if (k.granular) view.granular = true;
    return view;
  }

  function revoke(id) {
    const keys = load();
    const k = keys.find(x => x.id === id);
    if (!k) return false;
    if (!k.revokedAt) {
      k.revokedAt = new Date().toISOString();
      save(keys);
      log.info('API key revoked', { id, name: k.name });
    }
    return true;
  }

  function update(id, patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ApiKeyStoreError('update body must be an object');
    }
    const keys = load();
    const k = keys.find(x => x.id === id);
    if (!k) throw new ApiKeyStoreError('key not found', 404);
    if (k.revokedAt) throw new ApiKeyStoreError('revoked keys cannot be edited');
    if (patch.name !== undefined || patch.label !== undefined) {
      const nextName = (patch.label ?? patch.name);
      if (typeof nextName !== 'string' || !nextName.trim()) throw new ApiKeyStoreError('name is required');
      const cleanName = nextName.trim().slice(0, 64);
      if (keys.some(other => other !== k && other.name === cleanName && !other.revokedAt)) {
        throw new ApiKeyStoreError(`an active key named "${cleanName}" already exists`, 409);
      }
      k.name = cleanName;
    }
    if (patch.role !== undefined) {
      if (!VALID_ROLES.has(patch.role)) throw new ApiKeyStoreError(`role must be one of: ${[...VALID_ROLES].join(', ')}`);
      k.role = patch.role;
    }
    if (patch.allowedProjects !== undefined) {
      k.allowedProjects = assertProjects(patch.allowedProjects);
      if (Array.isArray(k.allowedProjects)) {
        if (k.allowedProjects.length === 1) k.scopedProjectId = k.allowedProjects[0];
        else delete k.scopedProjectId;
      } else {
        delete k.scopedProjectId;
      }
    }
    if (patch.allowActions !== undefined) k.allowActions = assertActionList(patch.allowActions, 'allowActions', { grantableOnly: true });
    if (patch.denyActions !== undefined) k.denyActions = assertActionList(patch.denyActions, 'denyActions');
    assertNoEscalation(k.role, k.allowActions || []);
    if (patch.expiresAt !== undefined) {
      const expiresAt = assertExpiry(patch.expiresAt);
      if (expiresAt) k.expiresAt = expiresAt;
      else delete k.expiresAt;
    }
    if (patch.description !== undefined) {
      const description = assertDescription(patch.description);
      if (description) k.description = description;
      else delete k.description;
    }
    k.granular = true;
    save(keys);
    log.info('API key updated', { id, name: k.name, role: k.role });
    return publicView(k);
  }

  const lastUsedFlush = new Map();

  /** Verify a bearer. Returns public identity or null. Expired and revoked keys fail. */
  function verify(bearer) {
    if (typeof bearer !== 'string' || !bearer.startsWith('syn_')) return null;
    const candidate = Buffer.from(hashKey(bearer));
    const keys = loadRaw();
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (k.revokedAt) continue;
      const stored = Buffer.from(k.hash || '');
      if (stored.length !== candidate.length || !timingSafeEqual(stored, candidate)) continue;
      if (k.expiresAt != null && k.expiresAt !== '') {
        const expiresAt = Date.parse(k.expiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
      }
      const now = Date.now();
      if ((lastUsedFlush.get(k.id) || 0) < now - 60_000) {
        lastUsedFlush.set(k.id, now);
        try {
          const nextKeys = keys.map(cloneRecord);
          nextKeys[i].lastUsedAt = new Date().toISOString();
          save(nextKeys);
        } catch { /* stat tracking is best-effort */ }
      }
      const scopedProjectId = k.scopedProjectId
        || (Array.isArray(k.allowedProjects) && k.allowedProjects.length === 1 ? k.allowedProjects[0] : null);
      const allowedProjects = effectiveScope(k, k.scopedProjectId);
      return {
        name: k.name,
        role: k.role,
        keyId: k.id,
        scopedProjectId: scopedProjectId || null,
        allowedProjects: Array.isArray(allowedProjects) ? [...allowedProjects] : allowedProjects,
        allowActions: Array.isArray(k.allowActions) ? [...k.allowActions] : [],
        denyActions: Array.isArray(k.denyActions) ? [...k.denyActions] : [],
        granular: k.granular === true,
        expiresAt: k.expiresAt || null,
        ownerUserId: k.ownerUserId || null,
        description: k.description || '',
      };
    }
    return null;
  }

  return {
    create, list, revoke, update, verify,
    VALID_ROLES: [...VALID_ROLES],
    _path: path,
    _exists: () => existsSync(path),
  };
}
