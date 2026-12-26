/**
 * Multi-user account store.
 *
 * Persists <dataDir>/users.json mode 0600 via temp+rename. Records are rebuilt
 * onto a null-prototype object so a crafted file cannot smuggle inherited keys.
 * passwordHash is never copied into list/get responses.
 */
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'crypto';
import { readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync, existsSync, statSync } from 'fs';
import { promisify } from 'util';
import { join, dirname } from 'path';
import { createLogger } from '../logger.js';
import { assertSafeProjectId } from '../safe-id.js';
import { isKnownGrantAction, isAdminOnlyAction, knownActionIds } from './policy.js';

const log = createLogger('users');
const scryptAsync = promisify(scrypt);

export const PASSWORD_MIN = 12;
export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const ROLES = new Set(['admin', 'operator', 'reviewer', 'viewer']);
const FILE = 'users.json';
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const HASH_LEN = 32;
const FIELDS = [
  'id', 'username', 'displayName', 'role', 'allowedProjects', 'allowActions', 'denyActions',
  'passwordHash', 'tokenVersion', 'disabled', 'createdAt', 'updatedAt', 'lastLoginAt',
];

export class UserStoreError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'UserStoreError';
    this.statusCode = statusCode;
  }
}

let dummyHash = null;
let dummyHashPromise = null;
function dummyPasswordHash() {
  if (!dummyHash) dummyHash = hashPassword('dummy-password-not-a-secret');
  return dummyHash;
}

async function dummyPasswordHashAsync() {
  if (dummyHash) return dummyHash;
  if (!dummyHashPromise) {
    dummyHashPromise = hashPasswordAsync('dummy-password-not-a-secret')
      .then(hash => {
        if (!dummyHash) dummyHash = hash;
        return dummyHash;
      })
      .finally(() => { dummyHashPromise = null; });
  }
  return dummyHashPromise;
}

function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, HASH_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt:${SCRYPT_N}:${SCRYPT_R}:${SCRYPT_P}:${salt.toString('hex')}:${hash.toString('hex')}`;
}

async function hashPasswordAsync(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, HASH_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt:${SCRYPT_N}:${SCRYPT_R}:${SCRYPT_P}:${salt.toString('hex')}:${hash.toString('hex')}`;
}

function parseStoredHash(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (![SCRYPT_N].includes(N) || r !== SCRYPT_R || p !== SCRYPT_P) return null;
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (salt.length !== 16 || expected.length !== HASH_LEN) return null;
  return { N, r, p, salt, expected };
}

function verifyPassword(password, stored) {
  if (typeof password !== 'string') return false;
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  const actual = scryptSync(password, parsed.salt, parsed.expected.length, { N: parsed.N, r: parsed.r, p: parsed.p });
  return actual.length === parsed.expected.length && timingSafeEqual(actual, parsed.expected);
}

async function verifyPasswordAsync(password, stored) {
  if (typeof password !== 'string') return false;
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  const actual = await scryptAsync(password, parsed.salt, parsed.expected.length, { N: parsed.N, r: parsed.r, p: parsed.p });
  return actual.length === parsed.expected.length && timingSafeEqual(actual, parsed.expected);
}

function copyAllowlisted(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = Object.create(null);
  for (const key of FIELDS) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      const value = raw[key];
      rec[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  return rec;
}

export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    allowedProjects: user.allowedProjects ?? null,
    allowActions: Array.isArray(user.allowActions) ? [...user.allowActions] : [],
    denyActions: Array.isArray(user.denyActions) ? [...user.denyActions] : [],
    tokenVersion: user.tokenVersion,
    disabled: user.disabled === true,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    lastLoginAt: user.lastLoginAt || null,
  };
}

function assertPassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) {
    throw new UserStoreError(`password must be at least ${PASSWORD_MIN} characters`);
  }
  if (password.length > 256) throw new UserStoreError('password is too long');
}

function assertUsername(username) {
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
    throw new UserStoreError('username must match ^[a-z0-9][a-z0-9._-]{1,31}$');
  }
}

function assertRole(role) {
  if (!ROLES.has(role)) throw new UserStoreError('role must be admin, operator, reviewer, or viewer');
}

function assertActionList(value, label, { grantableOnly = false } = {}) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new UserStoreError(`${label} must be an array of action ids`);
  }
  const known = knownActionIds();
  const seen = new Set();
  for (const action of value) {
    if (seen.has(action)) throw new UserStoreError(`${label} contains a duplicate action`);
    seen.add(action);
    if (grantableOnly) {
      if (!isKnownGrantAction(action)) throw new UserStoreError(`unknown action: ${action}`);
    } else if (!known.has(action) && !isKnownGrantAction(action)) {
      throw new UserStoreError(`unknown action: ${action}`);
    }
  }
  return value;
}

function assertProjects(allowedProjects) {
  if (allowedProjects == null) return null;
  if (!Array.isArray(allowedProjects)) throw new UserStoreError('allowedProjects must be null or an array of project ids');
  const seen = new Set();
  for (const id of allowedProjects) {
    assertSafeProjectId(id);
    if (seen.has(id)) throw new UserStoreError('allowedProjects contains a duplicate project');
    seen.add(id);
  }
  return allowedProjects;
}

function assertGrantEscalation(role, allowActions) {
  if (role === 'admin') return;
  for (const action of allowActions) {
    if (isAdminOnlyAction(action)) {
      throw new UserStoreError(`cannot grant admin-only action "${action}" to role ${role}`);
    }
  }
}

function assertDisplayName(displayName, username) {
  if (displayName == null || displayName === '') return username;
  if (typeof displayName !== 'string') throw new UserStoreError('displayName must be a string');
  const clean = displayName.trim();
  if (!clean || clean.length > 64) throw new UserStoreError('displayName must be 1-64 characters');
  if (/[\u0000-\u001f]/.test(clean)) throw new UserStoreError('displayName contains control characters');
  return clean;
}

export function createUserStore(dataDir) {
  const path = join(dataDir, FILE);
  let cachedUsers = null;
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
    cachedUsers = null;
    cachedKey = null;
  }

  function load() {
    const key = fileKey();
    if (!key) {
      invalidateCache();
      return [];
    }
    if (cachedKey === key && cachedUsers !== null) {
      return cachedUsers.map(copyAllowlisted);
    }
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(parsed)) {
        invalidateCache();
        return [];
      }
      const normalized = parsed
        .map(copyAllowlisted)
        .filter(user => user && typeof user.id === 'string' && typeof user.username === 'string');
      cachedUsers = normalized;
      cachedKey = key;
      return normalized.map(copyAllowlisted);
    } catch {
      invalidateCache();
      return [];
    }
  }

  function save(users) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    const payload = users.map(user => {
      const plain = {};
      for (const key of FIELDS) {
        if (user[key] !== undefined) plain[key] = user[key];
      }
      return plain;
    });
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
    try { chmodSync(path, 0o600); } catch { /* non-POSIX */ }
    const key = fileKey();
    if (key) {
      cachedUsers = users
        .map(copyAllowlisted)
        .filter(user => user && typeof user.id === 'string' && typeof user.username === 'string');
      cachedKey = key;
    } else {
      invalidateCache();
    }
  }

  function indexByUsername(users) {
    const index = Object.create(null);
    for (const user of users) index[user.username] = user;
    return index;
  }

  function validateCreateInput(input = {}) {
    assertUsername(input.username);
    assertPassword(input.password);
    const role = input.role || 'viewer';
    assertRole(role);
    const allowActions = assertActionList(input.allowActions || [], 'allowActions', { grantableOnly: true });
    const denyActions = assertActionList(input.denyActions || [], 'denyActions');
    assertGrantEscalation(role, allowActions);
    const allowedProjects = assertProjects(input.allowedProjects === undefined ? null : input.allowedProjects);
    const displayName = assertDisplayName(input.displayName, input.username);
    return { username: input.username, password: input.password, role, allowActions, denyActions, allowedProjects, displayName };
  }

  function buildUserRecord(validated, passwordHash) {
    const now = new Date().toISOString();
    const record = Object.create(null);
    record.id = `usr_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    record.username = validated.username;
    record.displayName = validated.displayName;
    record.role = validated.role;
    record.allowedProjects = validated.allowedProjects;
    record.allowActions = validated.allowActions;
    record.denyActions = validated.denyActions;
    record.passwordHash = passwordHash;
    record.tokenVersion = 1;
    record.disabled = false;
    record.createdAt = now;
    record.updatedAt = now;
    record.lastLoginAt = null;
    return record;
  }

  function createUser(input = {}) {
    const validated = validateCreateInput(input);
    const users = load();
    if (indexByUsername(users)[validated.username]) {
      throw new UserStoreError(`username "${validated.username}" already exists`, 409);
    }
    const record = buildUserRecord(validated, hashPassword(validated.password));
    users.push(record);
    save(users);
    log.info('User created', { id: record.id, username: record.username, role: validated.role });
    return publicUser(record);
  }

  async function createUserAsync(input = {}) {
    const validated = validateCreateInput(input);
    if (indexByUsername(load())[validated.username]) {
      throw new UserStoreError(`username "${validated.username}" already exists`, 409);
    }
    const passwordHash = await hashPasswordAsync(validated.password);
    const users = load();
    if (indexByUsername(users)[validated.username]) {
      throw new UserStoreError(`username "${validated.username}" already exists`, 409);
    }
    const record = buildUserRecord(validated, passwordHash);
    users.push(record);
    save(users);
    log.info('User created', { id: record.id, username: record.username, role: validated.role });
    return publicUser(record);
  }

  function listUsers() {
    return load().map(publicUser);
  }

  function getUser(id) {
    if (typeof id !== 'string' || !id) return null;
    const user = load().find(item => item.id === id);
    return user ? publicUser(user) : null;
  }

  function getUserByUsername(username) {
    if (typeof username !== 'string' || !username) return null;
    const user = indexByUsername(load())[username] || null;
    return user ? publicUser(user) : null;
  }

  function updateUser(id, patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new UserStoreError('update body must be an object');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'password') || Object.prototype.hasOwnProperty.call(patch, 'passwordHash')) {
      throw new UserStoreError('password changes must use reset-password');
    }
    const users = load();
    const user = users.find(item => item.id === id);
    if (!user) throw new UserStoreError('user not found', 404);
    // Snapshot before mutation. allowedProjects used to be assigned first, so
    // previousScope matched the new scope and narrowing never bumped tokenVersion.
    const previousRole = user.role;
    const previousAllows = user.allowActions || [];
    const previousDenies = user.denyActions || [];
    const previousScope = user.allowedProjects;
    const previousDisabled = user.disabled === true;
    const nextRole = patch.role === undefined ? previousRole : patch.role;
    assertRole(nextRole);
    const allowActions = patch.allowActions === undefined
      ? previousAllows
      : assertActionList(patch.allowActions, 'allowActions', { grantableOnly: true });
    const denyActions = patch.denyActions === undefined
      ? previousDenies
      : assertActionList(patch.denyActions, 'denyActions');
    assertGrantEscalation(nextRole, allowActions);
    const nextProjects = patch.allowedProjects === undefined
      ? previousScope
      : assertProjects(patch.allowedProjects);
    if (patch.displayName !== undefined) user.displayName = assertDisplayName(patch.displayName, user.username);
    if (patch.disabled !== undefined) {
      if (typeof patch.disabled !== 'boolean') throw new UserStoreError('disabled must be a boolean');
      user.disabled = patch.disabled;
    }
    if (patch.allowedProjects !== undefined) user.allowedProjects = nextProjects;
    user.role = nextRole;
    user.allowActions = allowActions;
    user.denyActions = denyActions;
    const rank = { viewer: 1, support: 1, reviewer: 2, operator: 3, agent_operator: 3, admin: 4 };
    const roleNarrowed = patch.role !== undefined && nextRole !== previousRole && (rank[nextRole] || 0) < (rank[previousRole] || 0);
    const scopeNarrowed = patch.allowedProjects !== undefined && (
      (previousScope == null && Array.isArray(nextProjects)) ||
      (Array.isArray(previousScope) && Array.isArray(nextProjects) && previousScope.some(id => !nextProjects.includes(id)))
    );
    const denyTightened = patch.denyActions !== undefined && denyActions.some(action => !previousDenies.includes(action));
    const allowRemoved = patch.allowActions !== undefined && previousAllows.some(action => !allowActions.includes(action));
    const disabling = patch.disabled === true && !previousDisabled;
    if (disabling || roleNarrowed || scopeNarrowed || denyTightened || allowRemoved) {
      user.tokenVersion = (user.tokenVersion || 1) + 1;
    }
    user.updatedAt = new Date().toISOString();
    save(users);
    log.info('User updated', { id, role: user.role, disabled: user.disabled });
    return publicUser(user);
  }

  function resetPassword(id, password) {
    assertPassword(password);
    const users = load();
    const user = users.find(item => item.id === id);
    if (!user) throw new UserStoreError('user not found', 404);
    user.passwordHash = hashPassword(password);
    user.tokenVersion = (user.tokenVersion || 1) + 1;
    user.updatedAt = new Date().toISOString();
    save(users);
    log.info('User password reset', { id, tokenVersion: user.tokenVersion });
    return publicUser(user);
  }

  async function resetPasswordAsync(id, password) {
    assertPassword(password);
    if (!load().find(item => item.id === id)) throw new UserStoreError('user not found', 404);
    const passwordHash = await hashPasswordAsync(password);
    const users = load();
    const user = users.find(item => item.id === id);
    if (!user) throw new UserStoreError('user not found', 404);
    user.passwordHash = passwordHash;
    user.tokenVersion = (user.tokenVersion || 1) + 1;
    user.updatedAt = new Date().toISOString();
    save(users);
    log.info('User password reset', { id, tokenVersion: user.tokenVersion });
    return publicUser(user);
  }

  function deleteUser(id) {
    const users = load();
    const index = users.findIndex(item => item.id === id);
    if (index < 0) return false;
    const [removed] = users.splice(index, 1);
    save(users);
    log.info('User deleted', { id, username: removed.username });
    return true;
  }

  function verifyCredentials(username, password) {
    const users = load();
    const user = (typeof username === 'string' && indexByUsername(users)[username]) || null;
    const stored = user?.passwordHash || dummyPasswordHash();
    const matches = verifyPassword(typeof password === 'string' ? password : '', stored);
    if (!user || !matches || user.disabled === true) return null;
    user.lastLoginAt = new Date().toISOString();
    try { save(users); } catch (err) {
      log.warn('Failed to record lastLoginAt', { id: user.id, error: err.message });
    }
    return publicUser(user);
  }

  async function verifyCredentialsAsync(username, password) {
    const users = load();
    const user = (typeof username === 'string' && indexByUsername(users)[username]) || null;
    const stored = user?.passwordHash || await dummyPasswordHashAsync();
    const matches = await verifyPasswordAsync(typeof password === 'string' ? password : '', stored);
    if (!user || !matches || user.disabled === true) return null;
    const latest = load();
    const current = indexByUsername(latest)[username] || null;
    if (!current || current.disabled === true || current.passwordHash !== stored) return null;
    current.lastLoginAt = new Date().toISOString();
    try { save(latest); } catch (err) {
      log.warn('Failed to record lastLoginAt', { id: current.id, error: err.message });
    }
    return publicUser(current);
  }

  return {
    createUser,
    createUserAsync,
    listUsers,
    getUser,
    getUserByUsername,
    updateUser,
    resetPassword,
    resetPasswordAsync,
    deleteUser,
    verifyCredentials,
    verifyCredentialsAsync,
    PASSWORD_MIN,
    _path: path,
    _exists: () => existsSync(path),
  };
}
