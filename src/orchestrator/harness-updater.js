/**
 * Safe Node wrapper around ops/scripts/synapse-harness-update.sh.
 * Enforces strict harness-name allowlisting and uses execFile (never shell).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const ALLOWED_HARNESS_NAMES = Object.freeze(['omp', 'claude', 'codex', 'grok', 'opencode', 'agy']);
const ALLOWED_SET = new Set(ALLOWED_HARNESS_NAMES);
const SAFE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

const FORWARDED_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SYNAPSE_HARNESS_PATH',
  'SYNAPSE_HARNESS_BIN_DIR',
  'SYNAPSE_HARNESS_PIN_FILE',
  'SYNAPSE_HARNESS_RELEASE_ROOT',
  'SYNAPSE_HARNESS_LIBC',
  'SYNAPSE_HARNESS_RUNNER',
  'SYNAPSE_HARNESS_ACTIVE_FILE',
  'SYNAPSE_STATE_DIR',
  'SYNAPSE_HARNESS_ENV',
];

export class HarnessUpdaterError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function parseHarnessOnlyList(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : null;
  if (!items) {
    throw new HarnessUpdaterError(400, 'INVALID_HARNESS_NAME', 'only must be a comma-separated string or array of harness names');
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string') {
      throw new HarnessUpdaterError(400, 'INVALID_HARNESS_NAME', 'Harness name must be a string');
    }
    const name = item.trim();
    if (!name || !SAFE_NAME_RE.test(name) || !ALLOWED_SET.has(name)) {
      throw new HarnessUpdaterError(
        400,
        'INVALID_HARNESS_NAME',
        `Unsupported or unsafe harness name: ${name.slice(0, 40)}`,
      );
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

export function resolveHarnessUpdaterScript(overridePath = null) {
  const candidate = overridePath
    || process.env.SYNAPSE_HARNESS_UPDATER_SCRIPT
    || join(REPO_ROOT, 'ops', 'scripts', 'synapse-harness-update.sh');
  if (!candidate || typeof candidate !== 'string' || !existsSync(candidate)) {
    return null;
  }
  return candidate;
}

function buildSafeEnv(extraEnv = null) {
  const env = { LC_ALL: 'C' };
  for (const key of FORWARDED_ENV_KEYS) {
    if (typeof process.env[key] === 'string' && process.env[key].length > 0) {
      env[key] = process.env[key];
    }
  }
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (typeof val === 'string') env[key] = val;
    }
  }
  return env;
}

function defaultExecFile(file, args, opts) {
  return new Promise((resolve) => {
    execFile(file, args, opts, (error, stdout, stderr) => {
      resolve({
        exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        error: error || null,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

export async function runHarnessUpdater({
  mode = 'check',
  only,
  force = false,
  scriptPath = null,
  env: extraEnv = null,
  execFileFn = defaultExecFile,
  timeoutMs,
} = {}) {
  const effectiveTimeoutMs = timeoutMs ?? (mode === 'apply' ? 300_000 : 60_000);
  if (!['check', 'dry-run', 'apply'].includes(mode)) {
    throw new HarnessUpdaterError(400, 'INVALID_MODE', `Invalid mode: ${mode}`);
  }
  const onlyList = parseHarnessOnlyList(only);
  const resolvedScript = resolveHarnessUpdaterScript(scriptPath);
  if (!resolvedScript) {
    throw new HarnessUpdaterError(503, 'HARNESS_UPDATER_UNAVAILABLE', 'Harness updater script is not installed in this environment');
  }

  const args = [`--${mode}`, '--json'];
  if (onlyList.length > 0) {
    args.push('--only', onlyList.join(','));
  }
  if (force === true && mode === 'apply') {
    args.push('--force');
  }

  const res = await execFileFn(resolvedScript, args, {
    shell: false,
    timeout: effectiveTimeoutMs,
    maxBuffer: 1024 * 1024,
    env: buildSafeEnv(extraEnv),
  });

  let parsed = null;
  if (res.stdout.trim()) {
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      parsed = null;
    }
  }

  if (res.exitCode === 0 && parsed) {
    return { statusCode: 200, payload: parsed };
  }
  if (res.exitCode === 75) {
    return {
      statusCode: 409,
      payload: {
        ...(parsed && typeof parsed === 'object' ? parsed : {}),
        ok: false,
        code: 'HARNESS_UPDATE_LOCKED',
        error: 'Harness updater lock is currently held by another process',
      },
    };
  }
  if (res.exitCode === 2) {
    throw new HarnessUpdaterError(400, 'INVALID_HARNESS_ARGS', res.stderr.trim() || 'Invalid harness updater arguments');
  }
  if (parsed && typeof parsed === 'object') {
    return { statusCode: parsed.ok ? 200 : 502, payload: parsed };
  }
  throw new HarnessUpdaterError(
    502,
    'HARNESS_UPDATER_FAILED',
    res.stderr.trim() || res.error?.message || `Harness updater exited with code ${res.exitCode}`,
  );
}
