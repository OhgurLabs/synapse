// API authentication — pre-shared token, auto-generated on first run.
// Supports token rotation with grace period for seamless client updates.
// Session cookies for browser-based access (login once, stay logged in).
// Optional SYNAPSE_PASSWORD for human-memorable login from phone/remote.
// Zero npm dependencies — Node.js crypto built-ins only.

import { randomBytes, timingSafeEqual, createHash, createHmac, createCipheriv, createDecipheriv, scryptSync } from 'crypto';
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'fs';
import { join, dirname } from 'path';
import { createLogger } from './logger.js';
import { createApiKeyStore } from './orchestrator/api-key-store.js';
import { createUserStore } from './orchestrator/user-store.js';

const log = createLogger('auth');

const TOKEN_BYTES = 32; // 256-bit
// SYNAPSE_AUTH_TOKEN becomes the master credential, the session HMAC key and the
// credential-vault key, with no rotation — it must carry at least the same entropy
// as a generated token. Anything shorter refuses to start.
const MIN_ENV_TOKEN_BYTES = 32;

// ─── Auth-at-rest encryption (machine-keyed AES-256-GCM) ────────────────────
// auth.json is encrypted using a key derived from /etc/machine-id + a fixed salt.
// A stolen auth.json is useless without the machine it was generated on.
// The CredentialVault uses the auth token as its own master secret separately.

let _machineKeyCache = null;
function _getMachineKey(keyDir) {
  if (_machineKeyCache) return _machineKeyCache;
  let entropy;
  try {
    entropy = readFileSync('/etc/machine-id', 'utf-8').trim();
    if (!entropy) throw new Error('empty machine-id');
  } catch {
    // No /etc/machine-id (macOS, some containers): use a persisted random
    // secret instead of guessable hostname/username, which would make the
    // at-rest encryption decorative.
    const secretPath = join(keyDir, '.machine-key');
    try {
      entropy = readFileSync(secretPath, 'utf-8').trim();
      if (!entropy) throw new Error('empty');
    } catch {
      entropy = randomBytes(32).toString('hex');
      mkdirSync(keyDir, { recursive: true });
      writeFileSync(secretPath, entropy, { mode: 0o600 });
    }
  }
  // Fixed salt scoped to this feature — changing it would invalidate all auth files
  _machineKeyCache = scryptSync(entropy, 'synapse-auth-at-rest-v1', 32);
  return _machineKeyCache;
}

function _encryptAuthData(plainObj, keyDir) {
  const key = _getMachineKey(keyDir);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const text = JSON.stringify(plainObj);
  const encrypted = Buffer.concat([cipher.update(text, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    _encrypted: true,
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    data: encrypted.toString('hex'),
  };
}

function _decryptAuthData(envelope, keyDir) {
  const key = _getMachineKey(keyDir);
  const iv = Buffer.from(envelope.iv, 'hex');
  const tag = Buffer.from(envelope.tag, 'hex');
  const ciphertext = Buffer.from(envelope.data, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = decipher.update(ciphertext) + decipher.final('utf-8');
  return JSON.parse(plain);
}

export function encryptAuthData(plainObj, keyDir) {
  return _encryptAuthData(plainObj, keyDir);
}

export function decryptAuthData(envelope, keyDir) {
  return _decryptAuthData(envelope, keyDir);
}
// ────────────────────────────────────────────────────────────────────────────
const DEFAULT_EXPIRY_DAYS = 30;
const DEFAULT_GRACE_MS = 60 * 60 * 1000; // 1 hour grace for old token after rotation
const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60; // 30 days
const COOKIE_NAME = 'synapse_session';

function safeEqual(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

function parseCookies(req) {
  const header = req.headers?.cookie;
  if (!header) return {};
  const cookies = {};
  header.split(';').forEach(part => {
    const eq = part.indexOf('=');
    if (eq < 0) return;
    cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  });
  return cookies;
}

export function createAuth(config, baseDir) {
  const enabled = config.auth.enabled;
  const expiryDays = config.auth.tokenExpiryDays ?? DEFAULT_EXPIRY_DAYS;
  const gracePeriodMs = config.auth.graceMs ?? DEFAULT_GRACE_MS;
  const tokenPath = join(baseDir, '.synapse', 'auth.json');
  const synapseDir = join(baseDir, '.synapse');
  const apiKeys = createApiKeyStore(synapseDir);
  const userStore = createUserStore(synapseDir);
  const password = process.env.SYNAPSE_PASSWORD || null;
  let token = null;
  let previousToken = null;     // old token during grace period
  let graceExpiresAt = null;    // when old token stops working
  let tokenExpiresAt = null;    // when current token expires

  function generateToken() {
    return randomBytes(TOKEN_BYTES).toString('hex');
  }

  function saveTokenData(data) {
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, JSON.stringify(_encryptAuthData(data, dirname(tokenPath)), null, 2), { mode: 0o600 });
    // mode option only applies at creation — tighten pre-existing files too
    try { chmodSync(tokenPath, 0o600); } catch { /* non-POSIX */ }
  }

  function loadOrGenerate() {
    // ENV override takes priority — no rotation/expiry for ENV tokens
    if (process.env.SYNAPSE_AUTH_TOKEN) {
      const raw = process.env.SYNAPSE_AUTH_TOKEN;
      // Whitespace or control characters anywhere (padding, stray newline from an
      // env file, whitespace-only) must not count towards the entropy floor.
      if (/[\s\x00-\x1f\x7f]/.test(raw) || Buffer.byteLength(raw, 'utf8') < MIN_ENV_TOKEN_BYTES) {
        throw new Error(
          `SYNAPSE_AUTH_TOKEN must be at least ${MIN_ENV_TOKEN_BYTES} bytes with no whitespace/control characters — refusing to start with a weak master token`
        );
      }
      token = raw;
      tokenExpiresAt = null; // ENV tokens don't expire
      return token;
    }
    // Try loading from disk
    try {
      const raw = JSON.parse(readFileSync(tokenPath, 'utf-8'));
      // Decrypt if encrypted envelope; migrate plaintext files transparently
      const data = raw._encrypted ? _decryptAuthData(raw, dirname(tokenPath)) : raw;
      if (!raw._encrypted && data.token) {
        // Migrate: re-save in encrypted form. Non-fatal — governance may have the file
        // locked (444) from a previous session; migration will complete on next restart.
        try {
          saveTokenData(data);
          log.info('auth.json migrated to encrypted-at-rest format', { path: tokenPath });
        } catch (err) {
          log.warn('auth.json encryption migration deferred', { reason: err.code || err.message });
        }
      }
      if (data.token) {
        // Check if expired
        if (data.expiresAt && new Date(data.expiresAt) <= new Date()) {
          log.info('Token expired, rotating', { expiredAt: data.expiresAt });
          return rotate(data.token);
        }
        token = data.token;
        tokenExpiresAt = data.expiresAt ? new Date(data.expiresAt) : null;
        // Restore grace state if present
        if (data.previousToken && data.graceExpiresAt && new Date(data.graceExpiresAt) > new Date()) {
          previousToken = data.previousToken;
          graceExpiresAt = new Date(data.graceExpiresAt);
        }
        return token;
      }
    } catch { /* file missing or corrupt — generate */ }
    // Generate new token
    token = generateToken();
    const now = new Date();
    tokenExpiresAt = expiryDays > 0 ? new Date(now.getTime() + expiryDays * 86400000) : null;
    saveTokenData({
      token,
      created: now.toISOString(),
      expiresAt: tokenExpiresAt?.toISOString() || null,
    });
    log.info('Generated new auth token', { path: tokenPath, expiresAt: tokenExpiresAt?.toISOString() });
    return token;
  }

  // Rotate: generate new token, keep old one valid during grace period
  function rotate(oldToken) {
    const newToken = generateToken();
    const now = new Date();
    const prior = oldToken || token;
    const grace = new Date(now.getTime() + gracePeriodMs);
    const expiry = expiryDays > 0 ? new Date(now.getTime() + expiryDays * 86400000) : null;
    saveTokenData({
      token: newToken,
      created: now.toISOString(),
      expiresAt: expiry?.toISOString() || null,
      previousToken: prior,
      graceExpiresAt: grace.toISOString(),
    });
    previousToken = prior;
    graceExpiresAt = grace;
    token = newToken;
    tokenExpiresAt = expiry;
    log.info('Token rotated', { gracePeriodMs, expiresAt: tokenExpiresAt?.toISOString() });
    return newToken;
  }

  function validate(candidate) {
    if (!enabled || !token) return true;
    if (!candidate || typeof candidate !== 'string') return false;
    // Check current token — rejected once tokenExpiresAt has passed, even without a restart
    if (isCurrentToken(candidate)) return true;
    // Check previous token during grace period
    if (previousToken && graceExpiresAt && new Date() < graceExpiresAt) {
      if (safeEqual(previousToken, candidate)) return true;
    }
    return false;
  }

  // Check credential — accepts token OR password
  function checkCredential(input) {
    if (!input || typeof input !== 'string') return false;
    if (isCurrentToken(input)) return true;
    // Check password (if configured)
    if (password && safeEqual(password, input)) return true;
    return false;
  }

  // ─── Session Cookies (HMAC-signed, stateless) ───────────────────

  function _hmacSign(data, key) {
    // Separate explicit login cookies from cookies issued before this restriction.
    return createHmac('sha256', key).update('browser-session-v2:').update(data).digest('hex').slice(0, 32);
  }

  // SYNAPSE_PASSWORD is a static credential with no expiry of its own, so a
  // password login is signed with its own key instead of the expiring master
  // token — otherwise a login after tokenExpiresAt would mint a dead cookie.
  function _passwordSessionKey(master) {
    return createHmac('sha256', master).update('synapse-password-session-v1:').update(password).digest();
  }

  function createSession(credential) {
    const ts = `${Date.now().toString(36)}-${randomBytes(16).toString('hex')}`;
    if (password && !isCurrentToken(credential) && safeEqual(password, credential)) {
      return `pw.${ts}.${_hmacSign(ts, _passwordSessionKey(token))}`;
    }
    return `${ts}.${_hmacSign(ts, token)}`;
  }

  function createUserSession(user) {
    const payload = Buffer.from(JSON.stringify({
      v: 1,
      userId: user.id,
      username: user.username,
      tokenVersion: user.tokenVersion,
      role: user.role,
      iat: Date.now(),
    })).toString('base64url');
    const sig = _hmacSign(`user:${payload}`, token);
    return `u1.${payload}.${sig}`;
  }

  function validateUserSession(cookie) {
    const unauthenticated = { authenticated: false, userId: null };
    const parts = cookie.split('.');
    if (parts.length !== 3 || parts[0] !== 'u1') return unauthenticated;
    const payload = parts[1];
    const sig = parts[2];
    if (!payload || !sig) return unauthenticated;
    const currentOk = safeEqual(_hmacSign(`user:${payload}`, token), sig);
    const graceOk = !currentOk && previousToken && graceExpiresAt && new Date() < graceExpiresAt
      && safeEqual(_hmacSign(`user:${payload}`, previousToken), sig);
    if (!currentOk && !graceOk) return unauthenticated;
    let data;
    try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return unauthenticated; }
    const age = Date.now() - Number(data?.iat);
    if (!(age >= 0 && age < SESSION_MAX_AGE_S * 1000)) return unauthenticated;
    const user = userStore.getUser(data.userId);
    if (!user || user.disabled || user.tokenVersion !== data.tokenVersion || user.username !== data.username) {
      return unauthenticated;
    }
    const scope = Array.isArray(user.allowedProjects) ? user.allowedProjects : null;
    return {
      authenticated: true,
      userId: user.id,
      username: user.username,
      role: user.role,
      tokenVersion: user.tokenVersion,
      credentialType: 'user',
      allowedProjects: scope,
      allowActions: user.allowActions || [],
      denyActions: user.denyActions || [],
      scopedProjectId: scope && scope.length === 1 ? scope[0] : null,
      granular: true,
    };
  }

  function validateSession(cookie) {
    if (!cookie || typeof cookie !== 'string') return { authenticated: false, userId: null };
    if (cookie.startsWith('u1.')) return validateUserSession(cookie);
    if (cookie.startsWith('pw.')) return _validatePasswordSession(cookie.slice(3));
    const dot = cookie.indexOf('.');
    if (dot < 0) return { authenticated: false, userId: null };
    const ts = cookie.slice(0, dot);
    const sig = cookie.slice(dot + 1);
    if (!/^[0-9a-z]+-[0-9a-f]{32}$/.test(ts) || !sig) return { authenticated: false, userId: null };
    const age = Date.now() - parseInt(ts.split('-', 1)[0], 36);
    if (!(age >= 0 && age < SESSION_MAX_AGE_S * 1000)) return { authenticated: false, userId: null };
    // Verify HMAC with current token (an expired token no longer vouches for sessions)
    if (currentTokenIsLive() && safeEqual(_hmacSign(ts, token), sig)) {
      return { authenticated: true, userId: 'default' };
    }
    // Try previous token during grace period
    if (previousToken && graceExpiresAt && new Date() < graceExpiresAt) {
      if (safeEqual(_hmacSign(ts, previousToken), sig)) {
        return { authenticated: true, userId: 'default' };
      }
    }
    return { authenticated: false, userId: null };
  }

  // A password session is bound to the master token that signed it (or its
  // predecessor during the grace period) and to the configured password — not
  // to tokenExpiresAt.
  function _validatePasswordSession(cookie) {
    const fail = { authenticated: false, userId: null };
    if (!password) return fail;
    const dot = cookie.indexOf('.');
    if (dot < 0) return fail;
    const ts = cookie.slice(0, dot);
    const sig = cookie.slice(dot + 1);
    if (!/^[0-9a-z]+-[0-9a-f]{32}$/.test(ts) || !sig) return fail;
    const age = Date.now() - parseInt(ts.split('-')[0], 36);
    if (!(age >= 0 && age < SESSION_MAX_AGE_S * 1000)) return fail;
    if (token && safeEqual(_hmacSign(ts, _passwordSessionKey(token)), sig)) return { authenticated: true, userId: 'default' };
    if (previousToken && graceExpiresAt && new Date() < graceExpiresAt &&
        safeEqual(_hmacSign(ts, _passwordSessionKey(previousToken)), sig)) {
      return { authenticated: true, userId: 'default' };
    }
    return fail;
  }

  function getSessionCookie(req) {
    return parseCookies(req)[COOKIE_NAME] || null;
  }

  function setSessionCookie(res, credential) {
    const session = createSession(credential);
    const parts = [
      `${COOKIE_NAME}=${session}`,
      `Path=/`,
      `HttpOnly`,
      `SameSite=Lax`,
      `Max-Age=${SESSION_MAX_AGE_S}`,
    ];
    // Append existing Set-Cookie headers (don't overwrite)
    const existing = res.getHeader('Set-Cookie');
    const cookies = existing ? [].concat(existing, parts.join('; ')) : [parts.join('; ')];
    res.setHeader('Set-Cookie', cookies);
  }

  function setUserSessionCookie(res, user) {
    const session = createUserSession(user);
    const parts = [
      `${COOKIE_NAME}=${session}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${SESSION_MAX_AGE_S}`,
    ];
    const existing = res.getHeader('Set-Cookie');
    const cookies = existing ? [].concat(existing, parts.join('; ')) : [parts.join('; ')];
    res.setHeader('Set-Cookie', cookies);
  }

  function clearSessionCookie(res) {
    const parts = [
      `${COOKIE_NAME}=`,
      `Path=/`,
      `HttpOnly`,
      `SameSite=Lax`,
      `Max-Age=0`,
    ];
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  // Extract token from Authorization header, query param, or session cookie
  function extractToken(req) {
    const authHeader = req.headers?.authorization;
    if (authHeader?.startsWith('Bearer ')) return authHeader.slice(7);
    const url = new URL(req.url, 'http://localhost');
    const qp = url.searchParams.get('token');
    if (qp) return qp;
    return null;
  }

  // Full auth check: master token OR API key OR session cookie.
  // API keys (syn_*) carry a role — surfaced so the policy engine can scope
  // what an external harness is allowed to do.
  function isAuthenticated(req) {
    if (!enabled) return { authenticated: true, userId: 'default', credentialType: 'disabled' };
    const candidate = extractToken(req);
    if (candidate && validate(candidate)) return { authenticated: true, userId: 'default', credentialType: 'master' };
    if (candidate && candidate.startsWith('syn_')) {
      const keyResult = apiKeys.verify(candidate);
      if (keyResult) {
        return {
          authenticated: true, userId: `apikey:${keyResult.name}`, credentialType: 'apiKey',
          role: keyResult.role, apiKeyId: keyResult.keyId, scopedProjectId: keyResult.scopedProjectId || null,
          allowedProjects: keyResult.allowedProjects ?? null,
          allowActions: keyResult.allowActions || [],
          denyActions: keyResult.denyActions || [],
          granular: keyResult.granular === true,
        };
      }
    }
    // Check session cookie
    if (candidate || req.headers?.authorization) return { authenticated: false, userId: null };
    const sessionResult = validateSession(getSessionCookie(req));
    return sessionResult.authenticated ? { ...sessionResult, credentialType: sessionResult.credentialType || 'cookie' } : sessionResult;
  }

  // REST middleware: returns true if request is authorized
  function checkRequest(req, res) {
    if (!enabled) return true;
    const url = new URL(req.url, 'http://localhost');
    // Health endpoint always public
    if (url.pathname === '/api/health') return true;
    // OpenAPI spec always public
    if (url.pathname === '/api/openapi.json') return true;
    // Login endpoint always public (handles its own auth)
    if (url.pathname === '/api/auth/login' && req.method === 'POST') return true;
    // Token info endpoint
    if (url.pathname === '/api/auth/info' && req.method === 'GET') {
      if (!isAuthenticated(req).authenticated) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return false;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        expiresAt: tokenExpiresAt?.toISOString() || null,
        graceActive: !!(previousToken && graceExpiresAt && new Date() < graceExpiresAt),
        graceExpiresAt: graceExpiresAt?.toISOString() || null,
        isEnvToken: !!process.env.SYNAPSE_AUTH_TOKEN,
        hasPassword: !!password,
      }));
      return false; // consumed
    }
    if (isAuthenticated(req).authenticated) return true;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return false;
  }

  // WS upgrade check: token OR session cookie
  function checkUpgrade(req) {
    const identity = isAuthenticated(req);
    if (identity.credentialType !== 'cookie' && identity.credentialType !== 'user') return identity;
    if (isAllowedWebSocketOrigin(req, config.server?.publicOrigin)) return identity;
    return { authenticated: false, userId: null, statusCode: 403 };
  }

  function getToken() { return token; }
  function currentTokenIsLive() {
    return !tokenExpiresAt || tokenExpiresAt > new Date();
  }
  function isCurrentToken(candidate) {
    return currentTokenIsLive() && safeEqual(token, candidate);
  }
  function isEnabled() { return enabled; }
  function getExpiresAt() { return tokenExpiresAt; }
  function getGraceExpiresAt() { return graceExpiresAt; }
  function hasPassword() { return !!password; }

  // Initialize — always generate/load token (used for credential vault encryption even if API auth disabled)
  loadOrGenerate();

  if (password) {
    log.info('Password login enabled (SYNAPSE_PASSWORD set)');
  }

  return {
    validate, extractToken, checkRequest, checkUpgrade,
    getToken, isCurrentToken, isEnabled, getExpiresAt, getGraceExpiresAt, rotate, hasPassword,
    // Session methods
    checkCredential, isAuthenticated,
    createSession, createUserSession, validateSession, getSessionCookie,
    setSessionCookie, setUserSessionCookie, clearSessionCookie,
    // API keys for external harnesses (Hermes/OpenClaw/scripts)
    apiKeys,
    userStore,
  };
}

function isAllowedWebSocketOrigin(req, publicOrigin) {
  try {
    const origin = new URL(req.headers.origin);
    if (req.headers.origin !== origin.origin || !['http:', 'https:'].includes(origin.protocol)) return false;
    if (origin.origin === publicOrigin) return true;
    if (!req.headers.host) return false;
    const protocol = req.socket?.encrypted ? 'https:' : 'http:';
    const host = new URL(`${protocol}//${req.headers.host}`);
    if (origin.origin === host.origin) return true;
    const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
    return origin.protocol === host.protocol && origin.port === host.port &&
      loopback.has(origin.hostname) && loopback.has(host.hostname);
  } catch {
    return false;
  }
}
