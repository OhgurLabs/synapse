/**
 * Safe Node wrapper around ops/scripts/synapse-harness-update.sh.
 * Enforces strict harness-name allowlisting and uses execFile (never shell).
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const ALLOWED_HARNESS_NAMES = Object.freeze(['omp', 'claude', 'codex', 'grok', 'opencode', 'agy']);
const ALLOWED_SET = new Set(ALLOWED_HARNESS_NAMES);
const SAFE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const PIN_FILE_NAME = 'harness-pins.sha256';
const PIN_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const PIN_SHA256_RE = /^[0-9a-fA-F]{64}$/;
const PIN_ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const PIN_ENTRY_FIELDS = new Set(['tool', 'version', 'sha256', 'asset']);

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
    for (const key of FORWARDED_ENV_KEYS) {
      if (typeof extraEnv[key] === 'string') env[key] = extraEnv[key];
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

function isSafeAbsolutePath(value) {
  return typeof value === 'string'
    && value.startsWith('/')
    && value !== '/'
    && !value.includes('..')
    && /^[A-Za-z0-9._+/-]+$/.test(value);
}

function resolveEffectiveEnv(env) {
  return buildSafeEnv(env || null);
}

/**
 * Mirror ops/scripts/synapse-harness-update.sh init_paths pin resolution.
 * Explicit SYNAPSE_HARNESS_PIN_FILE paths are absolutized and reject "..".
 * The default ${SYNAPSE_STATE_DIR:-$HOME/.local/state}/harness-pins.sha256
 * is reported as existing only when it is a regular non-symlink file, and
 * is never created here.
 */
function resolveWithExistingAncestor(targetPath) {
  const abs = resolve(targetPath);
  const trailing = [];
  let cur = abs;
  while (cur !== dirname(cur)) {
    try {
      const real = realpathSync(cur);
      return trailing.length ? join(real, ...trailing.reverse()) : real;
    } catch {
      trailing.push(basename(cur));
      cur = dirname(cur);
    }
  }
  return abs;
}

function isLiveSynapseOptPath(absPath) {
  const normalized = resolve(absPath);
  const canonical = resolveWithExistingAncestor(normalized);
  const LIVE_OPT_RE = /^\/opt(\/synapse(\/.*)?)?$/;
  return LIVE_OPT_RE.test(normalized) || LIVE_OPT_RE.test(canonical);
}

export function resolveHarnessPinPath(env = process.env) {
  const effective = resolveEffectiveEnv(env);
  let stateRoot;
  if (typeof effective.SYNAPSE_STATE_DIR === 'string' && effective.SYNAPSE_STATE_DIR.length > 0) {
    stateRoot = effective.SYNAPSE_STATE_DIR;
  } else {
    if (typeof effective.HOME !== 'string' || effective.HOME.length === 0) {
      throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PIN_PATH', 'HOME is required to resolve the default pin path');
    }
    stateRoot = join(effective.HOME, '.local', 'state');
  }
  if (!isSafeAbsolutePath(stateRoot) || isLiveSynapseOptPath(stateRoot)) {
    throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PIN_PATH', 'Unsafe state directory for harness pins');
  }

  if (Object.prototype.hasOwnProperty.call(effective, 'SYNAPSE_HARNESS_PIN_FILE')) {
    const raw = effective.SYNAPSE_HARNESS_PIN_FILE;
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PIN_PATH', 'Pin file path must not be empty');
    }
    if (raw.includes('..')) {
      throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PIN_PATH', 'Pin file path must not contain ..');
    }
    let pinPath;
    if (raw.startsWith('/')) {
      pinPath = raw;
    } else {
      pinPath = resolve(process.cwd(), raw);
      try {
        pinPath = realpathSync(pinPath);
      } catch {
        // Missing relative files stay fail-closed in load_pins.
      }
    }
    pinPath = resolve(pinPath);
    if (!isSafeAbsolutePath(pinPath) || isLiveSynapseOptPath(pinPath)) {
      throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PIN_PATH', 'Unsafe pin file path');
    }
    let exists = false;
    try {
      const stat = lstatSync(pinPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PIN_PATH', 'Pin file path must be a regular file, not a symlink');
      }
      exists = true;
    } catch (err) {
      if (err instanceof HarnessUpdaterError) throw err;
      if (err?.code !== 'ENOENT') {
        throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PIN_PATH', 'Unsafe pin file path');
      }
      exists = false;
    }
    return { path: pinPath, explicit: true, exists };
  }

  const pinPath = join(stateRoot, PIN_FILE_NAME);
  if (!isSafeAbsolutePath(pinPath)) {
    throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PIN_PATH', 'Unsafe default pin file path');
  }
  let exists = false;
  try {
    const stat = lstatSync(pinPath);
    exists = stat.isFile() && !stat.isSymbolicLink();
  } catch {
    exists = false;
  }
  return { path: pinPath, explicit: false, exists };
}

function validatePinEntries(entries) {
  if (!Array.isArray(entries)) {
    throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PINS', 'entries must be an array');
  }
  const seen = new Set();
  const normalized = [];
  for (const [index, entry] of entries.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PINS', `Pin entry ${index} must be an object`);
    }
    for (const key of Object.keys(entry)) {
      if (!PIN_ENTRY_FIELDS.has(key)) {
        throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PINS', `Unknown pin field: ${key}`);
      }
    }
    const tool = entry.tool;
    if (typeof tool !== 'string' || !ALLOWED_SET.has(tool)) {
      throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PINS', 'Unsupported or unsafe harness name');
    }
    if (seen.has(tool)) {
      throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PINS', `Duplicate pin: ${tool}`);
    }
    seen.add(tool);
    const version = entry.version;
    if (
      typeof version !== 'string'
      || version === 'latest'
      || version === '@latest'
      || version.includes('..')
      || !PIN_VERSION_RE.test(version)
    ) {
      throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PINS', `Unsafe pin version for ${tool}`);
    }
    const sha256 = entry.sha256;
    if (typeof sha256 !== 'string' || !PIN_SHA256_RE.test(sha256)) {
      throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PINS', `Unsafe pin checksum for ${tool}`);
    }
    let asset = null;
    if (Object.prototype.hasOwnProperty.call(entry, 'asset') && entry.asset !== null && entry.asset !== undefined) {
      if (typeof entry.asset !== 'string') {
        throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PINS', `Unsafe pin asset for ${tool}`);
      }
      if (entry.asset !== '') {
        if (entry.asset.includes('..') || !PIN_ASSET_RE.test(entry.asset)) {
          throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PINS', `Unsafe pin asset for ${tool}`);
        }
        asset = entry.asset;
      }
    }
    normalized.push({
      tool,
      version,
      sha256: sha256.toLowerCase(),
      asset,
    });
  }
  return normalized;
}

function formatPinEntries(entries) {
  if (entries.length === 0) return '';
  return entries.map(entry => (
    entry.asset
      ? `${entry.tool} ${entry.version} ${entry.sha256} ${entry.asset}`
      : `${entry.tool} ${entry.version} ${entry.sha256}`
  )).join('\n') + '\n';
}

function parsePinValidationResult(res, label) {
  let parsed = null;
  if (res.stdout.trim()) {
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      parsed = null;
    }
  }
  if (res.exitCode === 0 && parsed && parsed.mode === 'validate-pins' && parsed.ok === true && Array.isArray(parsed.pins)) {
    return parsed.pins;
  }
  if (res.exitCode === 2) {
    throw new HarnessUpdaterError(400, 'INVALID_HARNESS_PINS', res.stderr.trim() || `${label} rejected by load_pins`);
  }
  throw new HarnessUpdaterError(
    502,
    'HARNESS_UPDATER_FAILED',
    res.stderr.trim() || res.error?.message || `Harness pin validation exited with code ${res.exitCode}`,
  );
}

function pinChildEnv(env, pinPath) {
  const merged = { ...(env && typeof env === 'object' ? env : {}), SYNAPSE_HARNESS_PIN_FILE: pinPath };
  return buildSafeEnv(merged);
}

export async function readHarnessPins({
  env = null,
  scriptPath = null,
  execFileFn = defaultExecFile,
  timeoutMs = 30_000,
} = {}) {
  const resolvedScript = resolveHarnessUpdaterScript(scriptPath);
  if (!resolvedScript) {
    throw new HarnessUpdaterError(503, 'HARNESS_UPDATER_UNAVAILABLE', 'Harness updater script is not installed in this environment');
  }
  const resolvedPin = resolveHarnessPinPath(env || process.env);
  if (resolvedPin.explicit && !resolvedPin.exists) {
    return { exists: false, entries: [] };
  }
  let childEnv;
  if (resolvedPin.explicit || resolvedPin.exists) {
    childEnv = pinChildEnv(env, resolvedPin.path);
  } else {
    childEnv = buildSafeEnv(env);
    delete childEnv.SYNAPSE_HARNESS_PIN_FILE;
  }
  const res = await execFileFn(resolvedScript, ['--validate-pins', '--json'], {
    shell: false,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    env: childEnv,
  });
  const pins = parsePinValidationResult(res, 'Pin file');
  const entries = pins.map(pin => ({
    tool: pin.tool,
    version: pin.version,
    sha256: pin.sha256,
    asset: typeof pin.asset === 'string' && pin.asset.length > 0 ? pin.asset : null,
  }));
  return { exists: resolvedPin.exists, entries };
}

let pinWriteQueue = Promise.resolve();

export async function saveHarnessPins(entries, opts = {}) {
  const run = pinWriteQueue.then(() => saveHarnessPinsUnlocked(entries, opts), () => saveHarnessPinsUnlocked(entries, opts));
  pinWriteQueue = run.catch(() => {});
  return run;
}

async function saveHarnessPinsUnlocked(entries, {
  env = null,
  scriptPath = null,
  execFileFn = defaultExecFile,
  timeoutMs = 30_000,
} = {}) {
  const normalized = validatePinEntries(entries);
  const resolvedScript = resolveHarnessUpdaterScript(scriptPath);
  if (!resolvedScript) {
    throw new HarnessUpdaterError(503, 'HARNESS_UPDATER_UNAVAILABLE', 'Harness updater script is not installed in this environment');
  }
  const resolvedPin = resolveHarnessPinPath(env || process.env);
  const targetPath = resolvedPin.path;
  const targetDir = dirname(targetPath);
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const content = formatPinEntries(normalized);
  let tempPath = null;
  try {
    tempPath = join(targetDir, `.${PIN_FILE_NAME}.${randomBytes(8).toString('hex')}.tmp`);
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    chmodSync(tempPath, 0o600);
    const res = await execFileFn(resolvedScript, ['--validate-pins', '--json'], {
      shell: false,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: pinChildEnv(env, tempPath),
    });
    parsePinValidationResult(res, 'Pin file');
    renameSync(tempPath, targetPath);
    tempPath = null;
    return normalized;
  } finally {
    if (tempPath) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup of an uncommitted temp file.
      }
    }
  }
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
