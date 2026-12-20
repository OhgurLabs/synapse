import { realpathSync, statSync } from 'fs';
import { isAbsolute, relative, sep } from 'path';

/**
 * Fail-closed validation for generic git remotes and external working dirs.
 * Error messages never interpolate the caller-supplied remote or path: a
 * rejected URL may contain a credential, and echoing it would leak the secret.
 */
export class GitRemoteError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = 'GitRemoteError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const REMOTE_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const SHORTHAND_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\.git)?$/;
const DANGEROUS_EXACT = new Set(['/', '/etc', '/root']);
const TRANSPORT_HELPER = /(?:^|[^a-z])(ext|fd|http):{2}/i;

function reject(code, message, statusCode = 400) {
  throw new GitRemoteError(code, message, statusCode);
}

export function rootsFromEnv(name) {
  const raw = process.env[name];
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  return raw.split(',').map(part => part.trim()).filter(Boolean);
}

export function validateRemoteName(name, { defaultIfEmpty = false } = {}) {
  if (name == null || name === '') {
    if (defaultIfEmpty) return 'origin';
    reject('INVALID_REMOTE_NAME', 'remoteName must match ^[a-zA-Z0-9._-]{1,64}$ and must not start with "-" or contain ".."');
  }
  const n = String(name);
  if (
    !REMOTE_NAME_RE.test(n) ||
    n.startsWith('-') ||
    n.includes('..') ||
    n === '.' ||
    n === '..' ||
    n.includes('/') ||
    n.includes('\\')
  ) {
    reject('INVALID_REMOTE_NAME', 'remoteName must match ^[a-zA-Z0-9._-]{1,64}$ and must not start with "-" or contain ".."');
  }
  return n;
}

const BRANCH_FORBIDDEN_RE = /[\u0000-\u001f\u007f\s~^:?*\[\\]/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9._~+-]+$/;
const ENCODED_CONTROL_RE = /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;

/** Safe git branch name. Rejects option injection and reflog/path metacharacters. */
export function isSafeBranchRef(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) return false;
  if (value !== value.trim() || BRANCH_FORBIDDEN_RE.test(value)) return false;
  if (value.startsWith('-') || value.startsWith('/') || value.endsWith('/') || value.endsWith('.')) return false;
  if (value.includes('..') || value.includes('//') || value.includes('@{') || value === '@') return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) return false;
  return value.split('/').every(seg => (
    seg.length > 0 && !seg.startsWith('.') && !seg.startsWith('-') && !seg.endsWith('.lock')
  ));
}

export function assertSafeBranchRef(value) {
  if (!isSafeBranchRef(value)) {
    reject('INVALID_BRANCH', 'branch must be a safe git ref and must not start with "-"', 400);
  }
  return value;
}

function hasShellMeta(value) {
  return value.includes(';') || value.includes('`') || value.includes('$(') || value.includes('${') || value.includes('$');
}

function hasControlOrSpace(value) {
  return /[\u0000-\u001f\u007f\s]/.test(value);
}

function assertSafeRepoPath(pathPart, { absolute = false } = {}) {
  if (typeof pathPart !== 'string' || pathPart.length === 0 || pathPart.length > 1024) return false;
  if (pathPart.includes('\\') || pathPart.includes('..') || hasControlOrSpace(pathPart)) return false;
  if (pathPart.includes('%') || ENCODED_CONTROL_RE.test(pathPart) || ENCODED_TRAVERSAL_RE.test(pathPart)) return false;
  if (hasShellMeta(pathPart)) return false;
  if (absolute && !pathPart.startsWith('/')) return false;
  if (!absolute && (pathPart.startsWith('/') || pathPart.startsWith('-'))) return false;
  const segments = pathPart.split('/').filter(seg => seg.length > 0);
  if (segments.length === 0) return false;
  return segments.every(seg => PATH_SEGMENT_RE.test(seg) && !seg.startsWith('-') && seg !== '.' && seg !== '..');
}
function splitHostPort(hostport) {
  if (!hostport || hostport.startsWith('[') || hostport.startsWith('-')) return null;
  const colon = hostport.lastIndexOf(':');
  if (colon === -1) return HOST_RE.test(hostport) ? { host: hostport, port: null } : null;
  const host = hostport.slice(0, colon);
  const port = hostport.slice(colon + 1);
  if (!HOST_RE.test(host)) return null;
  if (!/^\d{1,5}$/.test(port)) return null;
  const n = Number(port);
  if (n < 1 || n > 65535) return null;
  return { host, port: n };
}

function httpsHasUserinfo(remote) {
  const match = remote.match(/^https:\/\/([^/?#]*)/i);
  if (!match) return false;
  // '@' is userinfo. A colon without '@' is a port, not a credential.
  return match[1].includes('@');
}

function sshHasPassword(remote) {
  const match = remote.match(/^ssh:\/\/([^/?#]*)/i);
  if (!match) return false;
  const authority = match[1];
  const at = authority.lastIndexOf('@');
  if (at < 0) return false;
  return authority.slice(0, at).includes(':');
}

function fileUrlToPath(remote) {
  if (/^file:\/\/[^/]/i.test(remote) && !/^file:\/\/localhost\//i.test(remote)) {
    reject('INVALID_GIT_REMOTE', 'remote file transport is not allowed');
  }
  let path = remote;
  if (/^file:\/\/localhost\//i.test(remote)) path = remote.replace(/^file:\/\/localhost/i, '');
  else path = remote.replace(/^file:\/\//i, '');
  if (path.includes('%')) {
    try { path = decodeURIComponent(path); } catch {
      reject('INVALID_GIT_REMOTE', 'remote is not an allowed git URL or allowlisted path');
    }
  }
  if (!path.startsWith('/') || hasControlOrSpace(path)) {
    reject('INVALID_GIT_REMOTE', 'remote is not an allowed git URL or allowlisted path');
  }
  return path;
}

function isDangerousPath(realPath) {
  if (typeof realPath !== 'string' || realPath.length === 0) return true;
  const normalized = realPath.length > 1 && realPath.endsWith(sep) ? realPath.slice(0, -1) : realPath;
  if (DANGEROUS_EXACT.has(normalized)) return true;
  if (normalized.startsWith('/etc/') || normalized.startsWith('/root/')) return true;
  return normalized.split(sep).includes('.ssh');
}

function usableRoots(roots) {
  const out = [];
  for (const root of roots || []) {
    if (typeof root !== 'string' || root.trim() === '' || root.includes('\0') || !isAbsolute(root)) continue;
    let real;
    try { real = realpathSync(root); } catch { continue; }
    if (isDangerousPath(real)) continue;
    out.push(real);
  }
  return out;
}

function realpathContained(dirPath, roots, code) {
  if (typeof dirPath !== 'string' || dirPath.length === 0 || dirPath.length > 4096) {
    reject(code, 'path is not allowed');
  }
  if (dirPath.includes('\0') || hasControlOrSpace(dirPath) || !isAbsolute(dirPath)) {
    reject(code, 'path is not allowed');
  }
  if (dirPath.split(sep).includes('.ssh') || isDangerousPath(dirPath)) {
    reject(code, 'path is not allowed');
  }
  let real;
  try { real = realpathSync(dirPath); } catch {
    reject(code, 'path is not allowed');
  }
  if (isDangerousPath(real)) reject(code, 'path is not allowed');
  let st;
  try { st = statSync(real); } catch {
    reject(code, 'path is not allowed');
  }
  if (!st.isDirectory()) reject(code, 'path is not allowed');
  const rootReals = usableRoots(roots);
  if (rootReals.length === 0) reject(code, 'path is not allowed');
  const inside = rootReals.some(root => {
    const rel = relative(root, real);
    return rel === '' || (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel));
  });
  if (!inside) reject(code, 'path is not allowed');
  return real;
}

export function validateGitRemote(remote, { allowedLocalRoots } = {}) {
  if (typeof remote !== 'string' || remote.length === 0 || remote.length > 2048) {
    reject('INVALID_GIT_REMOTE', 'remote is empty or not an allowed git URL');
  }
  if (remote !== remote.trim() || hasControlOrSpace(remote)) {
    reject('INVALID_GIT_REMOTE', 'remote contains whitespace or control characters');
  }
  if (ENCODED_CONTROL_RE.test(remote) || hasShellMeta(remote)) {
    reject('INVALID_GIT_REMOTE', 'remote contains encoded control characters or shell metacharacters');
  }
  if (remote.startsWith('-')) {
    reject('INVALID_GIT_REMOTE', 'remote must not start with "-"');
  }
  if (TRANSPORT_HELPER.test(remote)) {
    reject('INVALID_GIT_REMOTE', 'remote transport helper is not allowed');
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*:[^/?#@]*@/i.test(remote) || httpsHasUserinfo(remote) || sshHasPassword(remote)) {
    reject('INVALID_GIT_REMOTE', 'remote must not embed credentials');
  }

  if (/^https:\/\//i.test(remote)) {
    const match = remote.match(/^https:\/\/([^/?#@]+)(\/[^?#]*)$/i);
    if (!match || !splitHostPort(match[1]) || !assertSafeRepoPath(match[2], { absolute: true })) {
      reject('INVALID_GIT_REMOTE', 'remote is not an allowed git URL or allowlisted path');
    }
    return { remote, kind: 'https' };
  }

  if (/^ssh:\/\//i.test(remote)) {
    const match = remote.match(/^ssh:\/\/([^/?#@]+)@([^/?#@]+)(\/[^?#]*)$/i);
    if (!match) reject('INVALID_GIT_REMOTE', 'remote is not an allowed git URL or allowlisted path');
    const user = match[1];
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(user) || user.startsWith('-') || user.includes('..')) {
      reject('INVALID_GIT_REMOTE', 'remote is not an allowed git URL or allowlisted path');
    }
    if (!splitHostPort(match[2]) || !assertSafeRepoPath(match[3], { absolute: true })) {
      reject('INVALID_GIT_REMOTE', 'remote is not an allowed git URL or allowlisted path');
    }
    return { remote, kind: 'ssh' };
  }

  if (/^file:\/\//i.test(remote)) {
    const local = fileUrlToPath(remote);
    const real = realpathContained(local, allowedLocalRoots ?? rootsFromEnv('SYNAPSE_ALLOWED_GIT_ROOTS'), 'INVALID_GIT_REMOTE');
    return { remote: real, kind: 'local' };
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote) || /^[a-z][a-z0-9+.-]*:{2}/i.test(remote)) {
    reject('INVALID_GIT_REMOTE', 'remote transport is not allowed');
  }

  const scp = remote.match(/^([A-Za-z0-9._-]+)@([A-Za-z0-9][A-Za-z0-9.-]*):([^\\?#\s]+)$/);
  if (scp) {
    const user = scp[1];
    const host = scp[2];
    const path = scp[3];
    if (user.startsWith('-') || user.includes('..') || !HOST_RE.test(host) || host.startsWith('-')) {
      reject('INVALID_GIT_REMOTE', 'remote is not an allowed git URL or allowlisted path');
    }
    if (
      hasShellMeta(path) || hasControlOrSpace(path) || path.includes('%') ||
      ENCODED_CONTROL_RE.test(path) || ENCODED_TRAVERSAL_RE.test(path) ||
      !assertSafeRepoPath(path, { absolute: false }) || !path.includes('/')
    ) {
      reject('INVALID_GIT_REMOTE', 'remote is not an allowed git URL or allowlisted path');
    }
    return { remote, kind: 'scp' };
  }

  if (remote.startsWith('/')) {
    const real = realpathContained(remote, allowedLocalRoots ?? rootsFromEnv('SYNAPSE_ALLOWED_GIT_ROOTS'), 'INVALID_GIT_REMOTE');
    return { remote: real, kind: 'local' };
  }

  if (SHORTHAND_RE.test(remote) && !remote.split('/').some(seg => seg === '.' || seg === '..' || seg.startsWith('-'))) {
    return { remote, kind: 'github_shorthand' };
  }

  reject('INVALID_GIT_REMOTE', 'remote is not an allowed git URL or allowlisted path');
}

export function validateAllowedWorkingDir(dirPath, { allowedWorkspaceRoots } = {}) {
  const roots = allowedWorkspaceRoots ?? rootsFromEnv('SYNAPSE_ALLOWED_WORKSPACE_ROOTS');
  return realpathContained(dirPath, roots, 'WORKING_DIR_NOT_ALLOWED');
}

const SCOPED_REPO_FIELDS = ['mode', 'remote', 'remoteName', 'workingDir', 'branch', 'defaultBranch'];

export function prepareRepoConfigPatch(patch, {
  scopedProjectId = null,
  effectiveMode = null,
  effectiveRemote = null,
  allowedLocalRoots,
  allowedWorkspaceRoots,
} = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    reject('INVALID_REPO_CONFIG', 'repoConfig must be an object');
  }
  if (scopedProjectId && SCOPED_REPO_FIELDS.some(key => Object.prototype.hasOwnProperty.call(patch, key))) {
    reject('UNSCOPED_REQUIRED', 'changing mode, remote, remoteName, workingDir, branch, or defaultBranch requires an unscoped operator credential', 403);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'branch') && patch.branch != null && patch.branch !== '') {
    assertSafeBranchRef(patch.branch);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'defaultBranch') && patch.defaultBranch != null && patch.defaultBranch !== '') {
    assertSafeBranchRef(patch.defaultBranch);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'remoteName') && patch.remoteName != null && String(patch.remoteName).length > 0) {
    validateRemoteName(patch.remoteName);
  }
  const mode = Object.prototype.hasOwnProperty.call(patch, 'mode') && patch.mode ? patch.mode : effectiveMode;
  const remote = Object.prototype.hasOwnProperty.call(patch, 'remote') ? patch.remote : effectiveRemote;
  if ((mode === 'git' || mode === 'github') && typeof remote === 'string' && remote.length > 0) {
    const validated = validateGitRemote(remote, {
      allowedLocalRoots: allowedLocalRoots ?? rootsFromEnv('SYNAPSE_ALLOWED_GIT_ROOTS'),
    });
    if (mode === 'git' && validated.kind === 'github_shorthand') {
      reject('INVALID_GIT_REMOTE', 'git mode requires an https URL, ssh URL, SCP remote, or allowlisted local path');
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'workingDir') && patch.workingDir) {
    validateAllowedWorkingDir(patch.workingDir, {
      allowedWorkspaceRoots: allowedWorkspaceRoots ?? rootsFromEnv('SYNAPSE_ALLOWED_WORKSPACE_ROOTS'),
    });
  }
  return patch;
}
