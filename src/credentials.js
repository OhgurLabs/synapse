// Credential vault — encrypted secret storage per project.
// AES-256-GCM encryption at rest with a master key derived from the auth token.
// Zero npm dependencies — Node.js crypto built-ins only.
//
// Storage: .synapse/projects/:projectId/credentials.json (encrypted values)
// Reference pattern: {{credential:name}} in workflow templates and agent env
//
// Credentials are never exposed in API list responses or logs.
// Only the vault's resolve() function can decrypt values for injection.

import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, renameSync, openSync, closeSync, statSync, unlinkSync } from 'fs';
import { join, dirname } from 'path';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';
import { createLogger } from './logger.js';
import { validateId } from './state.js';

const log = createLogger('credentials');

const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32;      // 256 bits
const IV_LENGTH = 16;       // 128 bits
const TAG_LENGTH = 16;      // 128 bits auth tag
const SALT_LENGTH = 16;     // for key derivation
const DEFAULT_DERIVED_KEY_CACHE_MAX = 64;
const MAX_CREDENTIALS = 100;
const MAX_NAME_LENGTH = 64;
const MAX_VALUE_LENGTH = 8192;

function deriveKey(masterSecret, salt) {
  return scryptSync(masterSecret, salt, KEY_LENGTH);
}

function encrypt(plaintext, masterSecret, keyCache = null) {
  const salt = randomBytes(SALT_LENGTH);
  const wasCached = keyCache ? keyCache.has(salt) : false;
  const key = keyCache ? keyCache.getOrDerive(salt) : deriveKey(masterSecret, salt);
  try {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    if (keyCache && !wasCached) keyCache.store(salt, key);
    // Format: salt:iv:tag:ciphertext (all hex)
    return [salt, iv, tag, encrypted].map(b => b.toString('hex')).join(':');
  } catch (err) {
    if (!wasCached) key.fill(0);
    throw err;
  }
}

function decrypt(encoded, masterSecret, keyCache = null) {
  const parts = encoded.split(':');
  if (parts.length !== 4) throw new Error('Invalid encrypted format');
  const [salt, iv, tag, ciphertext] = parts.map(p => Buffer.from(p, 'hex'));
  const wasCached = keyCache ? keyCache.has(salt) : false;
  const key = keyCache ? keyCache.getOrDerive(salt) : deriveKey(masterSecret, salt);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);
    const plaintext = decipher.update(ciphertext) + decipher.final('utf-8');
    if (keyCache && !wasCached) keyCache.store(salt, key);
    return plaintext;
  } catch (err) {
    if (!wasCached) key.fill(0);
    throw err;
  }
}

export class CredentialVault {
  constructor(baseDir, masterSecret, options = {}) {
    this.baseDir = baseDir;
    if (!masterSecret) throw new Error('CredentialVault requires a masterSecret');
    this._masterSecret = masterSecret;
    const max = options?.derivedKeyCacheMax;
    this._derivedKeyCacheMax = Number.isInteger(max) && max > 0 ? max : DEFAULT_DERIVED_KEY_CACHE_MAX;
    this._derivedKeyCache = new Map();
    this._tokenCacheVersion = 0;
    this._keyCacheOps = {
      has: (salt) => this._derivedKeyCache.has(salt.toString('hex')),
      getOrDerive: (salt) => this._getOrDeriveKey(salt),
      store: (salt, key) => this._storeDerivedKey(salt, key),
    };
  }

  _getOrDeriveKey(salt) {
    const saltHex = salt.toString('hex');
    const cached = this._derivedKeyCache.get(saltHex);
    if (cached) {
      this._derivedKeyCache.delete(saltHex);
      this._derivedKeyCache.set(saltHex, cached);
      return cached;
    }
    return deriveKey(this._masterSecret, salt);
  }

  _storeDerivedKey(salt, key) {
    const saltHex = salt.toString('hex');
    const existing = this._derivedKeyCache.get(saltHex);
    if (existing) {
      this._derivedKeyCache.delete(saltHex);
      if (existing !== key && Buffer.isBuffer(existing)) existing.fill(0);
    }
    this._derivedKeyCache.set(saltHex, key);
    while (this._derivedKeyCache.size > this._derivedKeyCacheMax) {
      const oldestKey = this._derivedKeyCache.keys().next().value;
      const oldestBuf = this._derivedKeyCache.get(oldestKey);
      this._derivedKeyCache.delete(oldestKey);
      if (Buffer.isBuffer(oldestBuf)) oldestBuf.fill(0);
    }
  }

  _evictDerivedKeyForEncoded(encoded) {
    if (typeof encoded !== 'string') return;
    const colon = encoded.indexOf(':');
    if (colon <= 0) return;
    const saltHex = encoded.slice(0, colon);
    const existing = this._derivedKeyCache.get(saltHex);
    if (existing) {
      this._derivedKeyCache.delete(saltHex);
      if (Buffer.isBuffer(existing)) existing.fill(0);
    }
  }

  _clearDerivedKeyCache() {
    for (const buf of this._derivedKeyCache.values()) {
      if (Buffer.isBuffer(buf)) buf.fill(0);
    }
    this._derivedKeyCache.clear();
  }

  getMutationVersion() {
    return this._tokenCacheVersion;
  }

  _path(projectId) {
    validateId(projectId, 'project ID');
    return join(this.baseDir, '.synapse', 'projects', projectId, 'credentials.json');
  }

  _load(projectId) {
    const p = this._path(projectId);
    if (!existsSync(p)) return { credentials: [], version: 0 };
    try {
      return JSON.parse(readFileSync(p, 'utf-8'));
    } catch { return { credentials: [], version: 0 }; }
  }

  _save(projectId, data) {
    const p = this._path(projectId);
    mkdirSync(dirname(p), { recursive: true });
    data.version = (data.version || 0) + 1;
    writeFileSync(p, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    // mode option only applies at creation — tighten pre-existing files too
    try { chmodSync(p, 0o600); } catch { /* non-POSIX */ }
  }

  // List credentials — NEVER returns decrypted values
  list(projectId) {
    const data = this._load(projectId);
    return data.credentials.map(({ name, description, createdAt, updatedAt }) => ({
      name, description, createdAt, updatedAt,
    }));
  }

  // Check if a credential exists
  has(projectId, name) {
    const data = this._load(projectId);
    return data.credentials.some(c => c.name === name);
  }

  // Create or update a credential
  set(projectId, name, value, description) {
    if (!name || typeof name !== 'string') throw new Error('Credential name required');
    if (name.length > MAX_NAME_LENGTH) throw new Error(`Name max ${MAX_NAME_LENGTH} chars`);
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name)) throw new Error('Name must be alphanumeric (start with letter, allow _ and -)');
    if (!value || typeof value !== 'string') throw new Error('Credential value required');
    if (value.length > MAX_VALUE_LENGTH) throw new Error(`Value max ${MAX_VALUE_LENGTH} chars`);

    const data = this._load(projectId);
    const now = new Date().toISOString();
    const encrypted = encrypt(value, this._masterSecret, this._keyCacheOps);
    const existing = data.credentials.find(c => c.name === name);

    if (existing) {
      this._evictDerivedKeyForEncoded(existing.encrypted);
      existing.encrypted = encrypted;
      existing.description = description ?? existing.description;
      existing.updatedAt = now;
      log.info('Credential updated', { projectId, name });
    } else {
      if (data.credentials.length >= MAX_CREDENTIALS) {
        throw new Error(`Max ${MAX_CREDENTIALS} credentials per project`);
      }
      data.credentials.push({
        name,
        encrypted,
        description: description || null,
        createdAt: now,
        updatedAt: now,
      });
      log.info('Credential created', { projectId, name });
    }

    this._save(projectId, data);
    this._tokenCacheVersion++;
    return { name, description: description || existing?.description || null };
  }

  // Get decrypted value — ONLY for internal use (agent injection, workflow interpolation)
  resolve(projectId, name) {
    const data = this._load(projectId);
    const cred = data.credentials.find(c => c.name === name);
    if (!cred) return null;
    try {
      return decrypt(cred.encrypted, this._masterSecret, this._keyCacheOps);
    } catch (err) {
      log.error('Credential decrypt failed', { projectId, name, error: err.message });
      return null;
    }
  }

  // Delete a credential
  remove(projectId, name) {
    const data = this._load(projectId);
    const idx = data.credentials.findIndex(c => c.name === name);
    if (idx === -1) return false;
    data.credentials.splice(idx, 1);
    this._save(projectId, data);
    this._clearDerivedKeyCache();
    this._tokenCacheVersion++;
    log.info('Credential removed', { projectId, name });
    return true;
  }

  // Resolve all {{credential:name}} references in a string
  interpolate(projectId, text) {
    if (!text || typeof text !== 'string') return text;
    return text.replace(/\{\{credential:([a-zA-Z][a-zA-Z0-9_-]*)\}\}/g, (match, name) => {
      const value = this.resolve(projectId, name);
      if (value === null) {
        log.warn('Credential not found during interpolation', { projectId, name });
        return match; // leave placeholder if not found
      }
      return value;
    });
  }

  _globalAgentTokensPath() {
    return join(this.baseDir, '.synapse', 'agent-tokens.json');
  }

  _loadGlobalAgentTokens() {
    const p = this._globalAgentTokensPath();
    if (!existsSync(p)) return { credentials: [] };
    try {
      return JSON.parse(readFileSync(p, 'utf-8'));
    } catch {
      return { credentials: [] };
    }
  }

  _withGlobalTokensLock(fn) {
    const p = this._globalAgentTokensPath();
    const lockPath = `${p}.lock`;
    mkdirSync(dirname(p), { recursive: true });
    const ownerToken = `${process.pid}:${Date.now()}:${randomBytes(8).toString('hex')}`;
    const deadline = Date.now() + 5000;
    let fd = null;
    while (fd === null) {
      try {
        fd = openSync(lockPath, 'wx', 0o600);
        writeFileSync(fd, ownerToken, 'utf8');
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        try {
          const ageMs = Date.now() - statSync(lockPath).mtimeMs;
          const holderRaw = readFileSync(lockPath, 'utf8').trim();
          const holderPid = Number(holderRaw.split(':')[0]);
          let holderAlive = false;
          if (Number.isInteger(holderPid) && holderPid > 1) {
            try { process.kill(holderPid, 0); holderAlive = true; } catch (e) { holderAlive = e?.code === 'EPERM'; }
          }
          if (!holderAlive && ageMs > 30_000) {
            try {
              if (readFileSync(lockPath, 'utf8').trim() === holderRaw) unlinkSync(lockPath);
            } catch {}
            continue;
          }
        } catch {}
        if (Date.now() >= deadline) throw new Error(`Timed out locking ${lockPath}`);
        const waitUntil = Date.now() + 5;
        while (Date.now() < waitUntil) { /* spin */ }
      }
    }
    try {
      return fn();
    } finally {
      try { closeSync(fd); } catch {}
      try {
        if (readFileSync(lockPath, 'utf8') === ownerToken) unlinkSync(lockPath);
      } catch {}
    }
  }

  _saveGlobalAgentTokens(data) {
    const p = this._globalAgentTokensPath();
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, p);
  }

  listGlobalAgentTokens() {
    const data = this._loadGlobalAgentTokens();
    return (data.credentials || []).map(c => ({
      name: c.name,
      description: c.description || null,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    }));
  }

  resolveGlobalAgentToken(name) {
    const data = this._loadGlobalAgentTokens();
    const cred = (data.credentials || []).find(c => c.name === name);
    if (!cred) return null;
    try {
      return decrypt(cred.encrypted, this._masterSecret, this._keyCacheOps);
    } catch (err) {
      log.error('Global agent token decrypt failed', { name, error: err.message });
      return null;
    }
  }

  /**
   * Provision a cryptographically random bearer token for an external agent harness.
   * Stored under `agent-token-<name>` in either global scope (`projectId === null`) or project scope.
   * Returns the plaintext secret ONCE.
   */
  provisionAgentToken(agentName, { projectId = null, description = null } = {}) {
    if (typeof agentName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(agentName.trim())) {
      throw new Error('Invalid agentName: must be 1-48 alphanumeric/dash/underscore chars');
    }
    const cleanName = agentName.trim();
    const credName = `agent-token-${cleanName}`;
    const secret = `syn_agent_${randomBytes(24).toString('hex')}`;
    const now = new Date().toISOString();

    if (projectId) {
      this.set(projectId, credName, secret, description || `MCP agent bearer token for ${cleanName}`);
      return {
        name: credName,
        agentName: cleanName,
        projectId,
        scope: 'project',
        token: secret,
        createdAt: now,
      };
    }

    const encrypted = encrypt(secret, this._masterSecret, this._keyCacheOps);
    this._withGlobalTokensLock(() => {
      const data = this._loadGlobalAgentTokens();
      const existing = data.credentials.find(c => c.name === credName);
      if (existing) {
        this._evictDerivedKeyForEncoded(existing.encrypted);
        existing.encrypted = encrypted;
        existing.description = description || existing.description || `Global MCP agent bearer token for ${cleanName}`;
        existing.updatedAt = now;
      } else {
        data.credentials.push({
          name: credName,
          encrypted,
          description: description || `Global MCP agent bearer token for ${cleanName}`,
          createdAt: now,
          updatedAt: now,
        });
      }
      this._saveGlobalAgentTokens(data);
    });
    this._tokenCacheVersion++;
    log.info('Global agent token provisioned', { credName });
    return {
      name: credName,
      agentName: cleanName,
      projectId: null,
      scope: 'global',
      token: secret,
      createdAt: now,
    };
  }

  /**
   * Revoke an agent token (`agent-token-<name>`) from global or project scope without touching other credentials.
   */
  revokeAgentToken(agentName, { projectId = null } = {}) {
    const cleanName = String(agentName || '').trim().replace(/^agent-token-/, '');
    if (!cleanName) return false;
    const credName = `agent-token-${cleanName}`;
    if (projectId) {
      return this.remove(projectId, credName);
    }
    return this._withGlobalTokensLock(() => {
      const data = this._loadGlobalAgentTokens();
      const idx = data.credentials.findIndex(c => c.name === credName);
      if (idx === -1) return false;
      data.credentials.splice(idx, 1);
      this._saveGlobalAgentTokens(data);
      this._clearDerivedKeyCache();
      this._tokenCacheVersion++;
      log.info('Global agent token revoked', { credName });
      return true;
    });
  }
}
