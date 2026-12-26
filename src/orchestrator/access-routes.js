/**
 * Admin-only user and API-key management routes.
 * Unscoped master token, legacy password session, or unscoped admin only.
 * Project-scoped principals, operators, reviewers, and viewers are rejected.
 */
import { assertSafeProjectId } from '../safe-id.js';
import {
  permissionCatalog,
  effectivePermissions,
  isAdminOnlyAction,
  isKnownGrantAction,
  knownActionIds,
  projectScopeOf,
  principalIsUnscoped,
} from './policy.js';

const ACCESS_PATH = /^\/api\/(?:access\/permissions|users(?:\/[^/]+(?:\/reset-password)?)?|api-keys(?:\/[^/]+)?)$/;

function statusError(err) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
  return { status: status >= 400 && status < 500 ? status : 400, error: err?.message || 'Invalid request' };
}

function actionDenied(authResult, action) {
  return Array.isArray(authResult?.denyActions) && authResult.denyActions.includes(action);
}

export function isUnscopedAdmin(authResult, action = null) {
  if (!authResult?.authenticated) return false;
  if (!principalIsUnscoped(authResult)) return false;
  if (actionDenied(authResult, 'access_admin')) return false;
  if (action && actionDenied(authResult, action)) return false;
  if (authResult.credentialType === 'master' || authResult.credentialType === 'disabled') return true;
  if (authResult.credentialType === 'cookie' && authResult.userId === 'default') return true;
  if ((authResult.credentialType === 'apiKey' || authResult.credentialType === 'user') && authResult.role === 'admin') {
    return true;
  }
  return false;
}

export function buildAuthMeBody(authResult, policyEngine) {
  const userId = authResult.userId;
  const userRole = policyEngine.resolveRole(userId, authResult.role);
  const scope = projectScopeOf(authResult);
  const body = {
    ok: true,
    authenticated: true,
    principal: authResult.username ? `user:${authResult.username}` : (userId || 'default'),
    userId,
    userRole,
    role: userRole,
    scopedProjectId: authResult.scopedProjectId || null,
    permissions: effectivePermissions({
      role: userRole,
      allowActions: authResult.allowActions,
      denyActions: authResult.denyActions,
    }),
    allowedProjects: scope,
    denyActions: Array.isArray(authResult.denyActions) ? authResult.denyActions : [],
  };
  if (authResult.username) body.username = authResult.username;
  return body;
}

function callerHolds(authResult, action) {
  if (!authResult || actionDenied(authResult, action) || actionDenied(authResult, 'access_admin')) return false;
  if (authResult.credentialType === 'master' || authResult.credentialType === 'disabled') return true;
  if (authResult.credentialType === 'cookie' && authResult.userId === 'default') return true;
  if (authResult.role === 'admin' && !authResult.scopedProjectId && !Array.isArray(authResult.allowedProjects)) return true;
  return false;
}

function assertCallerCanGrant(authResult, actions) {
  const known = knownActionIds();
  for (const action of actions) {
    if (!isKnownGrantAction(action) && !known.has(action)) {
      const error = new Error(`unknown action: ${action}`);
      error.statusCode = 400;
      throw error;
    }
    if (!callerHolds(authResult, action)) {
      const error = new Error(`cannot grant action you do not hold: ${action}`);
      error.statusCode = 400;
      throw error;
    }
    if (isAdminOnlyAction(action) && authResult.role !== 'admin' && authResult.credentialType !== 'master' && authResult.credentialType !== 'cookie' && authResult.credentialType !== 'disabled') {
      const error = new Error(`cannot grant admin-only action: ${action}`);
      error.statusCode = 400;
      throw error;
    }
  }
}

function readJson(body) {
  let parsed;
  try { parsed = JSON.parse(body || '{}'); } catch {
    const error = new Error('Invalid JSON body');
    error.statusCode = 400;
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const error = new Error('JSON body must be an object');
    error.statusCode = 400;
    throw error;
  }
  return parsed;
}

function assertProjectsExist(stateManager, allowedProjects) {
  if (!Array.isArray(allowedProjects) || !stateManager?.getProject) return;
  for (const id of allowedProjects) {
    assertSafeProjectId(id);
    if (!stateManager.getProject(id)) {
      const error = new Error(`project not found: ${id}`);
      error.statusCode = 400;
      throw error;
    }
  }
}

function decodePathId(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    const error = new Error('Invalid path encoding');
    error.statusCode = 400;
    throw error;
  }
}

function containsCredentialMaterial(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (key === 'passwordHash' || key === 'hash') return true;
    if (containsCredentialMaterial(child, seen)) return true;
  }
  return false;
}

function enabledAdminCount(users, exceptId = null) {
  return users.filter(user => user.role === 'admin' && user.disabled !== true && user.id !== exceptId).length;
}

export function tryHandleAccessRoutes(ctx) {
  const { req, res, path, auth, authResult, json, handleBody, stateManager } = ctx;
  if (!ACCESS_PATH.test(path)) return false;
  res.setHeader?.('Cache-Control', 'no-store');
  res.setHeader?.('Vary', 'Authorization, Cookie');
  if (!isUnscopedAdmin(authResult)) {
    json(res, { error: 'Forbidden: unscoped administrator required' }, 403);
    return true;
  }
  const users = auth?.userStore;
  const keys = auth?.apiKeys;
  if (!users || !keys) {
    json(res, { error: 'Access control unavailable' }, 503);
    return true;
  }

  const handleErr = (err) => {
    const mapped = statusError(err);
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      json(res, { error: mapped.error }, mapped.status);
    }
  };
  const finish = (fn) => {
    try { fn(); } catch (err) {
      handleErr(err);
    }
  };
  const withBody = (fn) => {
    return handleBody(req, res, raw => {
      try {
        const result = fn(readJson(raw));
        if (result instanceof Promise) {
          return result.catch(handleErr);
        }
        return result;
      } catch (err) {
        handleErr(err);
      }
    });
  };

  if (path === '/api/access/permissions' && req.method === 'GET') {
    finish(() => json(res, permissionCatalog()));
    return true;
  }

  if (path === '/api/users' && req.method === 'GET') {
    finish(() => {
      if (!isUnscopedAdmin(authResult, 'users_read')) {
        json(res, { error: 'Forbidden: unscoped administrator required' }, 403);
        return;
      }
      const listed = users.listUsers();
      if (containsCredentialMaterial({ users: listed })) {
        json(res, { error: 'Refusing to return credential material' }, 500);
        return;
      }
      json(res, { users: listed });
    });
    return true;
  }

  if (path === '/api/users' && req.method === 'POST') {
    withBody(async body => {
      if (!isUnscopedAdmin(authResult, 'users_create')) {
        json(res, { error: 'Forbidden: unscoped administrator required' }, 403);
        return;
      }
      assertCallerCanGrant(authResult, body.allowActions || []);
      assertProjectsExist(stateManager, body.allowedProjects);
      const user = await users.createUserAsync(body);
      json(res, { user }, 201);
    });
    return true;
  }

  const resetMatch = path.match(/^\/api\/users\/([^/]+)\/reset-password$/);
  if (resetMatch && req.method === 'POST') {
    withBody(async body => {
      const id = decodePathId(resetMatch[1]);
      if (!isUnscopedAdmin(authResult, 'users_reset_password')) {
        json(res, { error: 'Forbidden: unscoped administrator required' }, 403);
        return;
      }
      if (typeof body.password !== 'string') {
        json(res, { error: 'password is required' }, 400);
        return;
      }
      const user = await users.resetPasswordAsync(id, body.password);
      json(res, { user });
    });
    return true;
  }

  const userMatch = path.match(/^\/api\/users\/([^/]+)$/);
  if (userMatch && req.method === 'PATCH') {
    withBody(body => {
      const id = decodePathId(userMatch[1]);
      if (!isUnscopedAdmin(authResult, 'users_update')) {
        json(res, { error: 'Forbidden: unscoped administrator required' }, 403);
        return;
      }
      if (body.allowActions) assertCallerCanGrant(authResult, body.allowActions);
      if (body.allowedProjects !== undefined) assertProjectsExist(stateManager, body.allowedProjects);
      const current = users.getUser(id);
      if (!current) {
        json(res, { error: 'user not found' }, 404);
        return;
      }
      const self = authResult.credentialType === 'user' && authResult.userId === id;
      if (self && (body.disabled === true || (body.role && body.role !== 'admin'))) {
        json(res, { error: 'cannot remove your own administrator access' }, 400);
        return;
      }
      const demotingAdmin = current.role === 'admin' && current.disabled !== true
        && (body.disabled === true || (body.role && body.role !== 'admin'));
      if (demotingAdmin && enabledAdminCount(users.listUsers(), id) === 0) {
        json(res, { error: 'cannot disable or demote the last administrator' }, 400);
        return;
      }
      const user = users.updateUser(id, body);
      json(res, { user });
    });
    return true;
  }

  if (userMatch && req.method === 'DELETE') {
    finish(() => {
      const id = decodePathId(userMatch[1]);
      if (!isUnscopedAdmin(authResult, 'users_delete')) {
        json(res, { error: 'Forbidden: unscoped administrator required' }, 403);
        return;
      }
      const current = users.getUser(id);
      if (!current) {
        json(res, { error: 'user not found' }, 404);
        return;
      }
      if (authResult.credentialType === 'user' && authResult.userId === id) {
        json(res, { error: 'cannot delete the signed-in user' }, 400);
        return;
      }
      if (current.role === 'admin' && current.disabled !== true && enabledAdminCount(users.listUsers(), id) === 0) {
        json(res, { error: 'cannot delete the last administrator' }, 400);
        return;
      }
      users.deleteUser(id);
      json(res, { ok: true });
    });
    return true;
  }

  if (path === '/api/api-keys' && req.method === 'GET') {
    finish(() => {
      if (!isUnscopedAdmin(authResult, 'api_keys_admin')) {
        json(res, { error: 'Forbidden: unscoped administrator required' }, 403);
        return;
      }
      json(res, { keys: keys.list() });
    });
    return true;
  }

  if (path === '/api/api-keys' && req.method === 'POST') {
    withBody(body => {
      if (!isUnscopedAdmin(authResult, 'api_key_create')) {
        json(res, { error: 'Forbidden: unscoped administrator required' }, 403);
        return;
      }
      const name = body.name || body.label;
      const role = body.role || 'operator';
      assertCallerCanGrant(authResult, body.allowActions || []);
      if (role === 'admin' && !isUnscopedAdmin(authResult)) {
        json(res, { error: 'cannot grant administrator role' }, 400);
        return;
      }
      assertProjectsExist(stateManager, body.allowedProjects);
      const created = keys.create(name, role, body.scopedProjectId || null, {
        allowedProjects: body.allowedProjects,
        allowActions: body.allowActions || [],
        denyActions: body.denyActions || [],
        expiresAt: body.expiresAt,
        description: body.description,
        ownerUserId: authResult.credentialType === 'user' ? authResult.userId : body.ownerUserId,
      });
      res.setHeader?.('Cache-Control', 'no-store');
      json(res, { key: created.key, record: created.record }, 201);
    });
    return true;
  }

  const keyMatch = path.match(/^\/api\/api-keys\/([^/]+)$/);
  if (keyMatch && req.method === 'PATCH') {
    withBody(body => {
      const id = decodePathId(keyMatch[1]);
      if (!isUnscopedAdmin(authResult, 'api_keys_admin')) {
        json(res, { error: 'Forbidden: unscoped administrator required' }, 403);
        return;
      }
      if (body.allowActions) assertCallerCanGrant(authResult, body.allowActions);
      if (body.allowedProjects !== undefined) assertProjectsExist(stateManager, body.allowedProjects);
      const record = keys.update(id, body);
      json(res, { record });
    });
    return true;
  }
  if (keyMatch && req.method === 'DELETE') {
    finish(() => {
      const id = decodePathId(keyMatch[1]);
      if (!isUnscopedAdmin(authResult, 'api_key_revoke')) {
        json(res, { error: 'Forbidden: unscoped administrator required' }, 403);
        return;
      }
      const ok = keys.revoke(id);
      json(res, ok ? { ok: true } : { error: 'Key not found' }, ok ? 200 : 404);
    });
    return true;
  }

  if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'PATCH' && req.method !== 'DELETE') {
    json(res, { error: 'Method not allowed' }, 405);
    return true;
  }
  json(res, { error: 'Not found' }, 404);
  return true;
}
