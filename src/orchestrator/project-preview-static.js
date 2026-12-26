/**
 * Read-only static preview of a project workspace.
 *
 * GET/HEAD /api/projects/:id/preview and /api/projects/:id/preview/* serve
 * files confined to the project directory. The index path resolves
 * preview.entryFile, otherwise index.html, otherwise a status page that
 * lists docs/visual-review screenshots. Nothing here writes.
 *
 * U12: a sealed chat has no workspace preview and the response never leaks a
 * path. A08: generated URLs carry no credentials and errors never echo them.
 * A09: file:, javascript:, and data: are rejected; same-origin responses stay
 * script-free and separate-origin responses expose no operator API routes.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream, lstatSync, openSync, fstatSync, closeSync, readlinkSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { createLogger } from '../logger.js';
import { principalAllowsProject } from './policy.js';
import { assertSafeProjectId } from '../safe-id.js';

const log = createLogger('project-preview-static');

const PREVIEW_ROUTE = /^\/api\/projects\/([^/]+)\/preview(?:\/(.*))?$/;
const SEPARATE_ORIGIN_PREVIEW_ROUTE = /^\/preview\/([^/]+)(?:\/(.*))?$/;
const PREVIEW_TOKEN_SEGMENT_RE = /^t\/(pt1\.[^/]*)(?:\/(.*))?$/;
const PREVIEW_TOKEN_FORMAT_RE = /^pt1\.([0-9a-z]+)\.([A-Za-z0-9_-]+)$/;
const PREVIEW_TOKEN_PREFIX = 'pt1';
export const PREVIEW_TOKEN_DEFAULT_TTL_MS = 15 * 60 * 1000;
const SCHEME_RE = /(?:^|\/)(?:file|javascript|data):/i;
const MAX_RELATIVE_LENGTH = 4096;
const MAX_GALLERY = 48;
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif']);

export const PREVIEW_CODES = Object.freeze({
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  INVALID_PROJECT_ID: 'INVALID_PROJECT_ID',
  FORBIDDEN: 'FORBIDDEN',
  PROJECT_NOT_FOUND: 'PROJECT_NOT_FOUND',
  PREVIEW_UNAVAILABLE: 'PREVIEW_UNAVAILABLE',
  PREVIEW_PATH_REJECTED: 'PREVIEW_PATH_REJECTED',
  PREVIEW_FORBIDDEN: 'PREVIEW_FORBIDDEN',
  PREVIEW_NOT_FOUND: 'PREVIEW_NOT_FOUND',
  PREVIEW_FAILED: 'PREVIEW_FAILED',
  PREVIEW_TOKEN_MISSING: 'PREVIEW_TOKEN_MISSING',
  PREVIEW_TOKEN_EXPIRED: 'PREVIEW_TOKEN_EXPIRED',
  PREVIEW_TOKEN_INVALID: 'PREVIEW_TOKEN_INVALID',
});

// Workspace HTML is agent-written and served same-origin, so it must never
// execute scripts, issue authenticated requests, or post forms as the
// operator. CSS and images stay allowed for the sandboxed pane.
const PREVIEW_CSP = [
  "default-src 'self'",
  "script-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "media-src 'self'",
  "frame-src 'none'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');

export function normalizeFrameAncestors(frameAncestors) {
  const list = Array.isArray(frameAncestors)
    ? frameAncestors
    : (typeof frameAncestors === 'string' && frameAncestors.trim() ? [frameAncestors] : []);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '*' || /[\s;,'"]/.test(trimmed)) continue;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    if (parsed.username || parsed.password) continue;
    if (parsed.hostname.startsWith('[') && !/^\[[0-9a-fA-F:.]+\]$/.test(parsed.hostname)) continue;
    if (parsed.origin === 'null' || parsed.origin.includes('*')) continue;
    if (!seen.has(parsed.origin)) {
      seen.add(parsed.origin);
      out.push(parsed.origin);
    }
  }
  return out;
}

// Separate-origin previews run on a dedicated cookieless port, so ES modules,
// inline scripts, blob workers, WebGL2/Canvas2D, and framing from the
// configured control-plane origin(s) are allowed without exposing session cookies.
export function buildSeparateOriginPreviewCsp(frameAncestors) {
  const origins = normalizeFrameAncestors(frameAncestors);
  const ancestorsValue = origins.length > 0 ? origins.join(' ') : "'none'";
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${ancestorsValue}`,
  ].join('; ');
}

export const SEPARATE_ORIGIN_PREVIEW_CSP = buildSeparateOriginPreviewCsp();

function derivePreviewSigningKey(secret) {
  return createHmac('sha256', secret)
    .update('synapse-preview-token-key-v1:')
    .digest();
}

function signPreviewPayload(signingKey, projectId, expMs) {
  return createHmac('sha256', signingKey)
    .update(`${PREVIEW_TOKEN_PREFIX}\0${projectId}\0${expMs}`)
    .digest('base64url');
}

/**
 * Mint a short-lived, project-scoped HMAC-SHA256 token for separate-origin
 * workspace previews. Uses a derived sub-key so the raw server secret is
 * never embedded in or directly exposed via preview URLs.
 */
export function mintPreviewToken(projectId, secret, {
  ttlMs = PREVIEW_TOKEN_DEFAULT_TTL_MS,
  now = Date.now(),
} = {}) {
  if (typeof projectId !== 'string' || !projectId) {
    throw new Error('mintPreviewToken requires a non-empty projectId');
  }
  if (typeof secret !== 'string' || !secret) {
    throw new Error('mintPreviewToken requires a non-empty signing secret');
  }
  const safeTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.floor(ttlMs) : PREVIEW_TOKEN_DEFAULT_TTL_MS;
  const expiresAtMs = Math.floor(now + safeTtl);
  const key = derivePreviewSigningKey(secret);
  const sig = signPreviewPayload(key, projectId, expiresAtMs);
  const token = `${PREVIEW_TOKEN_PREFIX}.${expiresAtMs.toString(36)}.${sig}`;
  return {
    token,
    expiresAtMs,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

/**
 * Verify a project-scoped HMAC-SHA256 preview token in constant time.
 */
export function verifyPreviewToken(token, {
  projectId,
  secret,
  now = Date.now(),
} = {}) {
  if (token == null || token === '') {
    return { ok: false, reason: 'missing' };
  }
  if (typeof token !== 'string' || typeof projectId !== 'string' || !projectId || typeof secret !== 'string' || !secret) {
    return { ok: false, reason: 'invalid' };
  }
  const match = PREVIEW_TOKEN_FORMAT_RE.exec(token);
  if (!match) return { ok: false, reason: 'invalid' };
  const expPart = match[1];
  const sigPart = match[2];
  const expiresAtMs = parseInt(expPart, 36);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0 || expiresAtMs.toString(36) !== expPart) {
    return { ok: false, reason: 'invalid' };
  }
  const expectedSig = signPreviewPayload(derivePreviewSigningKey(secret), projectId, expiresAtMs);
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  const providedBuf = Buffer.from(sigPart, 'utf8');
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    return { ok: false, reason: 'invalid' };
  }
  if (now > expiresAtMs) {
    return { ok: false, reason: 'expired' };
  }
  return { ok: true, expiresAtMs };
}

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.glsl': 'text/plain; charset=utf-8',
  '.vert': 'text/plain; charset=utf-8',
  '.frag': 'text/plain; charset=utf-8',
  '.wgsl': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
});

function extOf(name) {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot).toLowerCase();
}

export function previewContentType(filePath) {
  const base = filePath.slice(filePath.lastIndexOf('/') + 1);
  return MIME[extOf(base)] || 'application/octet-stream';
}

function isDeniedName(name) {
  const lower = String(name).toLowerCase();
  if (lower === '.git' || lower === '.synapse') return true;
  if (lower.startsWith('.env')) return true;
  if (/\.sqlite/.test(lower)) return true;
  return false;
}

function insideRoot(root, candidate) {
  if (!root || !candidate) return false;
  const rel = relative(root, candidate);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false;
  if (isAbsolute(rel)) return false;
  return true;
}

function fullyDecode(value) {
  let cur = value;
  const passes = [cur];
  for (let i = 0; i < 3; i++) {
    if (!cur.includes('%')) break;
    let next;
    try { next = decodeURIComponent(cur); } catch { return null; }
    if (next === cur) break;
    cur = next;
    passes.push(cur);
  }
  return passes;
}

function looksUnsafe(value) {
  if (value == null) return true;
  if (value.length > MAX_RELATIVE_LENGTH) return true;
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return true;
  if (value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:/.test(value)) return true;
  if (SCHEME_RE.test(value)) return true;
  return false;
}

/**
 * Classify a raw relative suffix (not URL-normalized). Empty is the index.
 * @returns {{ ok: true, index: true } | { ok: true, index: false, segments: string[] } | { ok: false, status: number, code: string, error: string }}
 */
export function classifyPreviewRelative(relativeRaw) {
  if (relativeRaw == null || relativeRaw === '' || relativeRaw === '/') {
    return { ok: true, index: true };
  }
  if (typeof relativeRaw !== 'string' || relativeRaw.length > MAX_RELATIVE_LENGTH) {
    return rejectPath();
  }
  if (relativeRaw.endsWith('/')) {
    return { ok: false, status: 404, code: PREVIEW_CODES.PREVIEW_NOT_FOUND, error: 'Preview file not found' };
  }
  const passes = fullyDecode(relativeRaw);
  if (!passes) return rejectPath();
  for (const pass of passes) {
    if (looksUnsafe(pass)) return rejectPath();
    if (pass.split('/').some(seg => seg === '..' || seg === '.')) return rejectPath();
  }
  const decoded = passes[passes.length - 1];
  if (decoded.includes('//')) return rejectPath();
  const segments = [];
  for (const part of decoded.split('/')) {
    if (part === '') return rejectPath();
    if (part === '.' || part === '..') return rejectPath();
    if (looksUnsafe(part) || part.includes('/') || part.includes('\\') || part.includes(':')) return rejectPath();
    if (isDeniedName(part)) {
      return { ok: false, status: 403, code: PREVIEW_CODES.PREVIEW_FORBIDDEN, error: 'Preview path is not allowed' };
    }
    segments.push(part);
  }
  if (segments.length === 0) return { ok: true, index: true };
  return { ok: true, index: false, segments };
}

function rejectPath() {
  return { ok: false, status: 400, code: PREVIEW_CODES.PREVIEW_PATH_REJECTED, error: 'Preview path rejected' };
}

export function parsePreviewRoute(rawUrl, routePattern = PREVIEW_ROUTE) {
  const raw = String(rawUrl || '');
  const query = raw.indexOf('?');
  const path = query === -1 ? raw : raw.slice(0, query);
  const hash = path.indexOf('#');
  const pathname = hash === -1 ? path : path.slice(0, hash);
  const match = routePattern.exec(pathname);
  if (!match) return null;
  return { projectIdRaw: match[1], relativeRaw: match[2] ?? '' };
}

export function parseSeparateOriginPreviewRoute(rawUrl) {
  const parsed = parsePreviewRoute(rawUrl, SEPARATE_ORIGIN_PREVIEW_ROUTE);
  if (!parsed) return null;
  const tokMatch = PREVIEW_TOKEN_SEGMENT_RE.exec(parsed.relativeRaw);
  if (tokMatch) {
    return {
      projectIdRaw: parsed.projectIdRaw,
      token: tokMatch[1],
      relativeRaw: tokMatch[2] ?? '',
    };
  }
  return {
    projectIdRaw: parsed.projectIdRaw,
    token: null,
    relativeRaw: parsed.relativeRaw,
  };
}

function previewUrl(projectId, segments, { separateOrigin = false, previewToken = null } = {}) {
  const encodedId = encodeURIComponent(projectId);
  let head = separateOrigin ? `/preview/${encodedId}` : `/api/projects/${encodedId}/preview`;
  if (separateOrigin && previewToken) {
    head = `${head}/t/${encodeURIComponent(previewToken)}`;
  }
  if (!segments.length) return head;
  return `${head}/${segments.map(seg => encodeURIComponent(seg)).join('/')}`;
}

function walkContained(root, segments) {
  let current = root;
  for (const seg of segments) {
    if (isDeniedName(seg)) return { error: 'denied' };
    const next = join(current, seg);
    let st;
    try { st = lstatSync(next); } catch { return { error: 'missing' }; }
    if (st.isSymbolicLink()) {
      let link;
      try { link = readlinkSync(next); } catch { return { error: 'denied' }; }
      if (SCHEME_RE.test(link) || link.includes('\0')) return { error: 'denied' };
      const lexical = resolve(current, link);
      if (!insideRoot(root, lexical)) return { error: 'denied' };
      let real;
      try { real = realpathSync(next); } catch { return { error: 'missing' }; }
      if (!insideRoot(root, real)) return { error: 'denied' };
      const rel = relative(root, real);
      if (rel.split(sep).some(isDeniedName)) return { error: 'denied' };
      current = real;
    } else {
      current = next;
    }
  }
  let real;
  try { real = realpathSync(current); } catch { return { error: 'missing' }; }
  if (!insideRoot(root, real)) return { error: 'denied' };
  const rel = relative(root, real);
  if (rel && rel.split(sep).some(isDeniedName)) return { error: 'denied' };
  return { abs: real };
}

function openContainedFile(projectDir, segments) {
  let root;
  try { root = realpathSync(projectDir); } catch { return { error: 'unavailable' }; }
  let rootStat;
  try { rootStat = lstatSync(root); } catch { return { error: 'unavailable' }; }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { error: 'unavailable' };
  const walked = walkContained(root, segments);
  if (walked.error) return walked;
  let fd;
  try { fd = openSync(walked.abs, 'r'); } catch { return { error: 'missing' }; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeSync(fd);
      return { error: 'missing' };
    }
    let viaFd;
    try { viaFd = realpathSync(`/proc/self/fd/${fd}`); } catch {
      closeSync(fd);
      return { error: 'denied' };
    }
    if (!insideRoot(root, viaFd)) {
      closeSync(fd);
      return { error: 'denied' };
    }
    const rel = relative(root, viaFd);
    if (rel && rel.split(sep).some(isDeniedName)) {
      closeSync(fd);
      return { error: 'denied' };
    }
    return { fd, stat: st, abs: viaFd, root };
  } catch (err) {
    try { closeSync(fd); } catch { /* already closed */ }
    throw err;
  }
}

function containedDir(projectDir, segments) {
  let root;
  try { root = realpathSync(projectDir); } catch { return null; }
  const walked = walkContained(root, segments);
  if (walked.error || !walked.abs) return null;
  let st;
  try { st = lstatSync(walked.abs); } catch { return null; }
  if (!st.isDirectory() || st.isSymbolicLink()) return null;
  if (!insideRoot(root, walked.abs)) return null;
  return { root, abs: walked.abs };
}

function listVisualReview(projectDir) {
  const dir = containedDir(projectDir, ['docs', 'visual-review']);
  if (!dir) return [];
  let entries;
  try { entries = readdirSync(dir.abs, { withFileTypes: true }); } catch { return []; }
  const shots = [];
  for (const entry of entries) {
    if (shots.length >= MAX_GALLERY) break;
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const name = entry.name;
    if (!IMAGE_EXT.has(extOf(name))) continue;
    if (isDeniedName(name) || name.includes('/') || name.includes('\\') || name.includes('..')) continue;
    const opened = openContainedFile(projectDir, ['docs', 'visual-review', name]);
    if (opened.fd != null) {
      closeSync(opened.fd);
      shots.push(name);
    }
  }
  shots.sort((a, b) => a.localeCompare(b));
  return shots;
}

function htmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

export function renderPreviewStatusHtml(projectId, shots, { separateOrigin = false, previewToken = null } = {}) {
  const figures = shots.length
    ? shots.map((name) => {
      const src = previewUrl(projectId, ['docs', 'visual-review', name], { separateOrigin, previewToken });
      const safeName = htmlEscape(name);
      const safeSrc = htmlEscape(src);
      return `<figure><img src="${safeSrc}" alt="${safeName}"><figcaption>${safeName}</figcaption></figure>`;
    }).join('\n')
    : '<p>No screenshots in docs/visual-review.</p>';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Preview</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, sans-serif; margin: 1.5rem; line-height: 1.4; }
  img { max-width: 100%; height: auto; }
  figure { margin: 0 0 1.5rem; }
  figcaption { font-size: 0.9rem; }
</style>
</head>
<body>
<h1>Preview</h1>
<p>No entry file is set for this project. Add preview.entryFile or index.html to serve a page.</p>
<h2>Visual review</h2>
${figures}
</body>
</html>
`;
}

function sendJson(json, res, status, code, error) {
  json(res, { error, code }, status);
  return true;
}

function previewHeaders(contentType, length, { separateOrigin = false, csp = null } = {}) {
  const resolvedCsp = csp || (separateOrigin ? SEPARATE_ORIGIN_PREVIEW_CSP : PREVIEW_CSP);
  const headers = {
    'Content-Type': contentType,
    'Content-Length': length,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline',
    'Content-Security-Policy': resolvedCsp,
    'Referrer-Policy': 'no-referrer',
  };
  if (!separateOrigin) {
    headers['X-Frame-Options'] = 'SAMEORIGIN';
    headers.Vary = 'Authorization, Cookie';
  }
  return headers;
}

function sendFile(res, opened, head, { separateOrigin = false, csp = null } = {}) {
  const resolvedCsp = csp || (separateOrigin ? SEPARATE_ORIGIN_PREVIEW_CSP : PREVIEW_CSP);
  const headers = previewHeaders(previewContentType(opened.abs), opened.stat.size, { separateOrigin, csp: resolvedCsp });
  let stream = null;
  try {
    res.setHeader?.('Content-Security-Policy', resolvedCsp);
    if (!separateOrigin) res.setHeader?.('X-Frame-Options', 'SAMEORIGIN');
    res.writeHead(200, headers);
    if (head || opened.stat.size === 0) {
      closeSync(opened.fd);
      res.end();
      return;
    }
    stream = createReadStream(opened.abs, { fd: opened.fd, autoClose: true });
    pipeline(stream, res, (err) => {
      if (!err) return;
      if (err.code === 'ERR_STREAM_PREMATURE_CLOSE' || err.code === 'ECONNRESET' || err.code === 'EPIPE') {
        return;
      }
      log.warn('project preview stream failed', { code: PREVIEW_CODES.PREVIEW_FAILED, error: err.code || err.message });
    });
  } catch (err) {
    if (stream) {
      stream.destroy();
    } else {
      try { closeSync(opened.fd); } catch { /* fd already closed */ }
    }
    throw err;
  }
}

function sendHtml(res, html, head, { separateOrigin = false, csp = null } = {}) {
  const resolvedCsp = csp || (separateOrigin ? SEPARATE_ORIGIN_PREVIEW_CSP : PREVIEW_CSP);
  const body = Buffer.from(html, 'utf8');
  res.setHeader?.('Content-Security-Policy', resolvedCsp);
  if (!separateOrigin) res.setHeader?.('X-Frame-Options', 'SAMEORIGIN');
  res.writeHead(200, previewHeaders('text/html; charset=utf-8', body.length, { separateOrigin, csp: resolvedCsp }));
  res.end(head ? undefined : body);
}

function sendRedirect(res, location) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
  });
  res.end();
}

function indexSegments(project, projectDir) {
  const entry = project?.preview?.entryFile;
  if (typeof entry === 'string' && entry.length) {
    const classified = classifyPreviewRelative(entry);
    if (!classified.ok) return classified;
    if (classified.index) return { gallery: true };
    const opened = openContainedFile(projectDir, classified.segments);
    if (opened.fd != null) {
      closeSync(opened.fd);
      return { segments: classified.segments };
    }
    if (opened.error === 'denied') {
      return { ok: false, status: 403, code: PREVIEW_CODES.PREVIEW_FORBIDDEN, error: 'Preview path is not allowed' };
    }
    return { ok: false, status: 404, code: PREVIEW_CODES.PREVIEW_NOT_FOUND, error: 'Preview file not found' };
  }
  const index = openContainedFile(projectDir, ['index.html']);
  if (index.fd != null) {
    closeSync(index.fd);
    return { segments: ['index.html'] };
  }
  if (index.error === 'denied') {
    return { ok: false, status: 403, code: PREVIEW_CODES.PREVIEW_FORBIDDEN, error: 'Preview path is not allowed' };
  }
  return { gallery: true };
}

function handlePreviewRequest(req, res, { projectId, relativeRaw, stateManager, json, separateOrigin, csp = null, previewToken = null }) {
  const method = req.method;
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader?.('Allow', 'GET, HEAD');
    return sendJson(json, res, 405, PREVIEW_CODES.METHOD_NOT_ALLOWED, 'Method not allowed');
  }
  const project = stateManager?.getProject?.(projectId) || null;
  if (!project) {
    return sendJson(json, res, 404, PREVIEW_CODES.PROJECT_NOT_FOUND, 'Project not found');
  }
  if (project.sealed === true || !project.projectDir) {
    return sendJson(json, res, 404, PREVIEW_CODES.PREVIEW_UNAVAILABLE, 'This chat has no workspace preview');
  }
  const classified = classifyPreviewRelative(relativeRaw);
  if (!classified.ok) {
    return sendJson(json, res, classified.status, classified.code, classified.error);
  }
  const head = method === 'HEAD';
  if (classified.index) {
    const target = indexSegments(project, project.projectDir);
    if (target && target.ok === false) {
      return sendJson(json, res, target.status, target.code, target.error);
    }
    if (target?.segments) {
      sendRedirect(res, previewUrl(projectId, target.segments, { separateOrigin, previewToken }));
      return true;
    }
    const shots = listVisualReview(project.projectDir);
    sendHtml(res, renderPreviewStatusHtml(projectId, shots, { separateOrigin, previewToken }), head, { separateOrigin, csp });
    return true;
  }
  const opened = openContainedFile(project.projectDir, classified.segments);
  if (opened.fd == null) {
    if (opened.error === 'denied') {
      return sendJson(json, res, 403, PREVIEW_CODES.PREVIEW_FORBIDDEN, 'Preview path is not allowed');
    }
    if (opened.error === 'unavailable') {
      return sendJson(json, res, 404, PREVIEW_CODES.PREVIEW_UNAVAILABLE, 'This chat has no workspace preview');
    }
    return sendJson(json, res, 404, PREVIEW_CODES.PREVIEW_NOT_FOUND, 'Preview file not found');
  }
  sendFile(res, opened, head, { separateOrigin, csp });
  return true;
}

/**
 * Handle a raw preview URL. Returns false when the URL is not this route.
 * Never writes. Auth must already have succeeded; project scope is checked here
 * the same way other project reads check it.
 */
export function tryHandleProjectPreview(req, res, { stateManager, authResult, json }) {
  const parsed = parsePreviewRoute(req?.url);
  if (!parsed) return false;
  try {
    let projectId;
    try {
      projectId = assertSafeProjectId(decodeURIComponent(parsed.projectIdRaw));
    } catch {
      return sendJson(json, res, 400, PREVIEW_CODES.INVALID_PROJECT_ID, 'Invalid project ID');
    }
    if (!principalAllowsProject(authResult, projectId)) {
      return sendJson(json, res, 403, PREVIEW_CODES.FORBIDDEN, 'Requested project does not match the authorized project');
    }
    return handlePreviewRequest(req, res, {
      projectId,
      relativeRaw: parsed.relativeRaw,
      stateManager,
      json,
      separateOrigin: false,
    });
  } catch {
    log.warn('project preview request failed', { code: PREVIEW_CODES.PREVIEW_FAILED });
    if (!res.headersSent && !res.writableEnded) {
      return sendJson(json, res, 500, PREVIEW_CODES.PREVIEW_FAILED, 'Internal server error');
    }
    return true;
  }
}

/**
 * Handle a raw GET/HEAD /preview/:projectId/* (or /preview/:projectId/t/:token/*)
 * request on the separate-origin cookieless preview listener. Zero cookie auth
 * and zero Set-Cookie headers; every non-preview path (including /api/*) returns 404.
 * When requireToken is true, requests must carry a valid short-lived
 * project-scoped HMAC token.
 */
export function tryHandleSeparateOriginPreview(req, res, {
  stateManager,
  json,
  frameAncestors,
  requireToken = false,
  getSecret = null,
  secret = null,
  verifyToken = null,
}) {
  const parsed = parseSeparateOriginPreviewRoute(req?.url);
  if (!parsed) {
    return sendJson(json, res, 404, PREVIEW_CODES.PREVIEW_NOT_FOUND, 'Not found');
  }
  try {
    let projectId;
    try {
      projectId = assertSafeProjectId(decodeURIComponent(parsed.projectIdRaw));
    } catch {
      return sendJson(json, res, 400, PREVIEW_CODES.INVALID_PROJECT_ID, 'Invalid project ID');
    }
    if (requireToken) {
      const verdict = typeof verifyToken === 'function'
        ? verifyToken(parsed.token, projectId)
        : verifyPreviewToken(parsed.token, {
          projectId,
          secret: typeof getSecret === 'function' ? getSecret() : secret,
        });
      if (!verdict?.ok) {
        if (verdict?.reason === 'missing') {
          return sendJson(json, res, 401, PREVIEW_CODES.PREVIEW_TOKEN_MISSING, 'Preview authentication token required');
        }
        if (verdict?.reason === 'expired') {
          return sendJson(json, res, 403, PREVIEW_CODES.PREVIEW_TOKEN_EXPIRED, 'Preview authentication token expired');
        }
        return sendJson(json, res, 403, PREVIEW_CODES.PREVIEW_TOKEN_INVALID, 'Preview authentication token invalid');
      }
    }
    const csp = buildSeparateOriginPreviewCsp(frameAncestors);
    return handlePreviewRequest(req, res, {
      projectId,
      relativeRaw: parsed.relativeRaw,
      stateManager,
      json,
      separateOrigin: true,
      csp,
      previewToken: parsed.token || null,
    });
  } catch {
    log.warn('separate-origin preview request failed', { code: PREVIEW_CODES.PREVIEW_FAILED });
    if (!res.headersSent && !res.writableEnded) {
      return sendJson(json, res, 500, PREVIEW_CODES.PREVIEW_FAILED, 'Internal server error');
    }
    return true;
  }
}
