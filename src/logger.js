// src/logger.js

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const LOG_LEVELS = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const DEFAULT_LOG_LEVEL = 'info';

function getConfiguredLevel() {
  return LOG_LEVELS[process.env.SYNAPSE_LOG_LEVEL?.toLowerCase()] ?? LOG_LEVELS[DEFAULT_LOG_LEVEL];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_MAX_SIZE_BYTES = 10 * 1024 * 1024;
const MIN_MAX_SIZE_BYTES = 1;
const MAX_MAX_SIZE_BYTES = 1024 * 1024 * 1024; // 1 GiB
const DEFAULT_MAX_FILES = 5;
const MIN_MAX_FILES = 1;
const MAX_MAX_FILES = 100;
const ROTATE_RETRY_BACKOFF_MS = 60_000;
const MAX_WRITE_BACKLOG = 1000;
const DROP_WARN_INTERVAL_MS = 10_000;

let fileHandle = null;
let currentFileSize = 0;
let currentLogPath = null;
let currentFileIno = null;
let currentFileDev = null;

// Cache ensured log directories (resolved absolute path) so ensureLogDirectory()
// avoids redundant mkdir syscalls on every write.
const ensuredDirs = new Set();

// Per-path timestamp (ms) until which rotation retries are suppressed after a
// non-ENOENT rename error (prevents stderr storms on persistent FS failures).
const rotateBackoffUntil = new Map();

// File-transport work runs strictly one operation at a time: a queued write can
// never re-open a handle that shutdownLogger() already closed, and a retargeted
// log path always closes the previous file before the new one is opened.
// Backlog is bounded so stalled disk I/O cannot grow memory unboundedly.
let writeChain = Promise.resolve();
let pendingWrites = 0;
let droppedWrites = 0;
let lastDropWarnAt = 0;

function serialize(task, { droppable = false } = {}) {
  if (droppable && pendingWrites >= MAX_WRITE_BACKLOG) {
    droppedWrites += 1;
    const now = Date.now();
    if (now - lastDropWarnAt >= DROP_WARN_INTERVAL_MS) {
      const count = droppedWrites;
      droppedWrites = 0;
      lastDropWarnAt = now;
      console.error(`[logger] File log backlog full (${MAX_WRITE_BACKLOG}); dropped ${count} log entries`);
    }
    return Promise.resolve();
  }

  pendingWrites += 1;
  const run = async () => {
    try {
      return await task();
    } finally {
      pendingWrites -= 1;
    }
  };
  const result = writeChain.then(run, run);
  writeChain = result.catch(() => {});
  return result;
}

function closeFile() {
  const handle = fileHandle;
  fileHandle = null;
  currentLogPath = null;
  currentFileSize = 0;
  currentFileIno = null;
  currentFileDev = null;
  return handle ? handle.close() : undefined;
}

function parseBoundedPositiveInt(raw, fallback, min, max) {
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const parsed = Number(String(raw).trim());
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

function getLogConfig() {
  return {
    enabled: process.env.SYNAPSE_LOG_FILE_ENABLED !== 'false',
    directory: process.env.SYNAPSE_LOG_FILE_DIR || path.join(process.cwd(), '.synapse', 'logs'),
    filename: process.env.SYNAPSE_LOG_FILE_NAME || 'synapse.log',
    maxSizeBytes: parseBoundedPositiveInt(
      process.env.SYNAPSE_LOG_FILE_MAX_SIZE,
      DEFAULT_MAX_SIZE_BYTES,
      MIN_MAX_SIZE_BYTES,
      MAX_MAX_SIZE_BYTES,
    ),
    maxFiles: parseBoundedPositiveInt(
      process.env.SYNAPSE_LOG_FILE_MAX_FILES,
      DEFAULT_MAX_FILES,
      MIN_MAX_FILES,
      MAX_MAX_FILES,
    ),
    outputTargets: (process.env.SYNAPSE_LOG_OUTPUT_TARGETS || 'console,file').split(',').map(t => t.trim()),
  };
}

// Credential patterns to redact from all log output.
// Ordered from most-specific to least-specific to avoid partial matches.
const REDACT_PATTERNS = [
  /sk-ant-[a-zA-Z0-9\-_]{20,}/g,          // Anthropic API keys
  /sk-proj-[a-zA-Z0-9\-_]{20,}/g,         // OpenAI project keys
  /sk-[a-zA-Z0-9]{40,}/g,                 // OpenAI legacy keys
  /AIza[a-zA-Z0-9\-_]{35}/g,             // Google API keys
  /xox[bpoa]-[a-zA-Z0-9\-]{10,}/g,       // Slack tokens (bot/person/oauth/app)
  /gh[pousr]_[a-zA-Z0-9]{36,}/g,         // GitHub tokens
  /Bearer\s+[a-zA-Z0-9\-_.~+/]+=*/g,     // Generic Bearer tokens
];

function redactString(s) {
  return REDACT_PATTERNS.reduce((acc, pattern) => acc.replace(pattern, '[REDACTED]'), s);
}

function redactSensitive(value) {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (value instanceof Error) {
    return redactSensitive({ name: value.name, message: value.message, stack: value.stack, code: value.code });
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactSensitive(v);
    return out;
  }
  return value;
}

async function ensureLogDirectory(dir) {
  const resolved = path.resolve(dir);
  if (ensuredDirs.has(resolved)) return true;
  try {
    await fs.mkdir(resolved, { recursive: true });
    ensuredDirs.add(resolved);
    return true;
  } catch (err) {
    console.error(`[logger] Failed to create log directory ${resolved}: ${err.message}`);
    return false;
  }
}

async function openLogFileWithRecovery(dir, logPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let handle = null;
    try {
      handle = await fs.open(logPath, 'a');
      const st = await handle.stat();
      fileHandle = handle;
      currentLogPath = logPath;
      currentFileSize = st.size;
      currentFileIno = st.ino;
      currentFileDev = st.dev;
      return true;
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      if (err.code === 'ENOENT' && attempt === 0) {
        ensuredDirs.delete(path.resolve(dir));
        if (!await ensureLogDirectory(dir)) return false;
        continue;
      }
      console.error(`[logger] Failed to open log file ${logPath}: ${err.message}`);
      return false;
    }
  }
  return false;
}

async function rotateLogs(logPath, config) {
  if (!config.enabled) return false;

  const backoffUntil = rotateBackoffUntil.get(logPath) || 0;
  if (Date.now() < backoffUntil) {
    return false;
  }

  // Close the active file handle and reset currentFileSize BEFORE renaming.
  try {
    await closeFile();
  } catch (err) {
    console.error(`[logger] Failed to close log file before rotation: ${err.message}`);
  }

  for (let i = config.maxFiles - 1; i >= 1; i--) {
    const oldPath = `${logPath}.${i}`;
    const newPath = `${logPath}.${i + 1}`;
    try {
      await fs.rename(oldPath, newPath);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        rotateBackoffUntil.set(logPath, Date.now() + ROTATE_RETRY_BACKOFF_MS);
        console.error(`[logger] Failed to rotate log file ${oldPath}: ${err.message}`);
        return false;
      }
    }
  }

  try {
    await fs.rename(logPath, `${logPath}.1`);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      rotateBackoffUntil.set(logPath, Date.now() + ROTATE_RETRY_BACKOFF_MS);
      console.error(`[logger] Failed to rotate log file: ${err.message}`);
      return false;
    }
  }

  rotateBackoffUntil.delete(logPath);
  return true;
}

async function writeToFile(logEntry) {
  // Enqueue synchronously so ordering with other writes and shutdown is exact.
  return serialize(async () => {
    const config = getLogConfig();
    if (!config.enabled) return;

    const dir = path.resolve(config.directory);
    const logPath = path.join(dir, config.filename);
    const line = JSON.stringify(logEntry) + '\n';
    const lineBytes = Buffer.byteLength(line, 'utf8');

    if (!await ensureLogDirectory(dir)) return;

    if (fileHandle && currentLogPath !== logPath) {
      await closeFile().catch(err => {
        console.error(`[logger] Failed to close previous log file: ${err.message}`);
      });
    }

    // Recover cleanly if the open file was unlinked, its directory was removed,
    // or another process replaced it with a different inode.
    if (fileHandle && currentLogPath === logPath) {
      let needsReopen = false;
      try {
        const pathStat = await fs.stat(logPath);
        if (currentFileIno !== null && (pathStat.ino !== currentFileIno || pathStat.dev !== currentFileDev)) {
          needsReopen = true;
        }
      } catch (err) {
        if (err.code === 'ENOENT') {
          needsReopen = true;
        }
      }
      if (needsReopen) {
        await closeFile().catch(() => {});
        ensuredDirs.delete(dir);
        if (!await ensureLogDirectory(dir)) return;
      }
    }

    if (!fileHandle) {
      if (!await openLogFileWithRecovery(dir, logPath)) return;
    }

    if (currentFileSize + lineBytes > config.maxSizeBytes) {
      await rotateLogs(logPath, config);
      if (!fileHandle) {
        if (!await openLogFileWithRecovery(dir, logPath)) return;
      }
    }

    try {
      await fileHandle.write(line);
      currentFileSize += lineBytes;
    } catch (err) {
      console.error(`[logger] Failed to write to log file: ${err.message}`);
      await closeFile().catch(() => {});
      if (err.code === 'ENOENT') {
        ensuredDirs.delete(dir);
        if (await ensureLogDirectory(dir) && await openLogFileWithRecovery(dir, logPath)) {
          try {
            await fileHandle.write(line);
            currentFileSize += lineBytes;
          } catch (retryErr) {
            console.error(`[logger] Failed to retry log file write: ${retryErr.message}`);
            await closeFile().catch(() => {});
          }
        }
      }
    }
  }, { droppable: true });
}

/**
 * Logs a message with structured JSON output to configured targets.
 * All string values are scrubbed for known credential patterns before output.
 * @param {string} level - The log level (e.g., 'debug', 'info', 'warn', 'error').
 * @param {string} module - The module tag for the log entry (e.g., 'webhooks', 'lifecycle').
 * @param {string} message - The main log message.
 * @param {object} [data={}] - Additional data to include in the log entry.
 */
async function log(level, module, message, data = {}) {
  if (LOG_LEVELS[level] < getConfiguredLevel()) {
    return;
  }

  const logEntry = redactSensitive({
    timestamp: new Date().toISOString(),
    level: level.toUpperCase(),
    module: module,
    message: message,
    ...data,
  });

  const config = getLogConfig();
  const line = JSON.stringify(logEntry) + '\n';

  if (config.outputTargets.includes('console')) {
    process.stdout.write(line);
  }

  if (config.outputTargets.includes('file')) {
    await writeToFile(logEntry);
  }
}

/**
 * Creates a logger instance for a specific module.
 * @param {string} module - The name of the module (e.g., 'webhooks', 'lifecycle').
 * @returns {{debug: Function, info: Function, warn: Function, error: Function}}
 */
export {
  redactSensitive,
  getLogConfig,
  MAX_WRITE_BACKLOG,
  ROTATE_RETRY_BACKOFF_MS,
};

export async function shutdownLogger() {
  // Queued behind every already-enqueued write: drains them, then closes.
  try {
    await serialize(async () => {
      await closeFile();
      ensuredDirs.clear();
      rotateBackoffUntil.clear();
      droppedWrites = 0;
      lastDropWarnAt = 0;
    });
  } catch (err) {
    console.error(`[logger] Failed to close log file: ${err.message}`);
  }
}

/**
 * Normalize logger call args to Synapse's convention `(message: string, data: object)`.
 *
 * 527+ call sites in src/mcp/, src/registry/, and src/orchestrator/ accidentally
 * use the pino convention `(meta: object, message: string)`. Without this
 * normalizer, the string slot gets serialized as an iterable — producing
 * char-by-char output like `{"0":"F","1":"a","2":"i",...}` for what should
 * have been "Failed to connect". The logger now detects either calling style
 * and forwards a consistent `(string, object)` pair to `log()`.
 *
 * Detection: if arg1 is non-null object AND arg2 is string, it's pino-style.
 * Anything else falls through to the documented `(message, data)` convention.
 */
function normalizeArgs(a, b) {
  if (a && typeof a === 'object' && !Array.isArray(a) && typeof b === 'string') {
    return [b, a];
  }
  return [a, b];
}

export function createLogger(module) {
  const invoke = (level, a, b) => {
    const [m, d] = normalizeArgs(a, b);
    return log(level, module, m, d).catch(err => {
      console.error(`[logger] ${module} ${level} transport failed: ${err.message}`);
    });
  };
  return {
    debug: (a, b) => invoke('debug', a, b),
    info:  (a, b) => invoke('info', a, b),
    warn:  (a, b) => invoke('warn', a, b),
    error: (a, b) => invoke('error', a, b),
  };
}
