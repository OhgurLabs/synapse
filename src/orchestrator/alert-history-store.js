/**
 * Alert History Store — JSONL persistence for anomaly detector alert history.
 * Used by AnomalyDetector to persist resolved alerts across restarts.
 * Uses append + fsync pattern for durability.
 */

import { readFileSync, appendFileSync, openSync, readSync, writeFileSync, renameSync, unlinkSync, fsyncSync, closeSync, mkdirSync, statSync, existsSync } from 'fs';
import { randomUUID } from 'crypto';
import { isUtf8 } from 'buffer';
import { dirname } from 'path';
import { isUnregisteredAgentAnomaly } from './agent-anomaly-registry.js';
import { createLogger } from '../logger.js';
import { checkAndRotate } from './alert-rotation.js';
import config from '../config.js';

const log = createLogger('alert-history-store');

/**
 * Load alert history from a JSONL file.
 * When a registry is supplied, filter stale anomalies and atomically remove only
 * their raw lines. All retained bytes (including malformed lines) stay untouched.
 * If rewriting fails, filtered reads still prevent stale alert restoration.
 * @param {string} filePath - path to the JSONL file
 * @param {object} [options]
 * @param {object} [options.agents] - registered agents, including paused agents
 * @returns {object[]} array of parsed alert objects, empty array if file missing/empty
 */
export function loadAlertHistory(filePath, { agents } = {}) {
  try {
    const content = readFileSync(filePath);
    const alerts = [];
    let chunks = null;
    let keptStart = 0;

    for (let start = 0; start < content.length;) {
      const newline = content.indexOf(10, start);
      const end = newline === -1 ? content.length : newline + 1;
      const line = content.toString('utf8', start, end).trim();
      let alert;
      let parsed = false;
      if (line) {
        try {
          alert = JSON.parse(line);
          parsed = true;
        } catch {
          // Malformed lines are ignored by readers, but preserved on disk.
        }
      }
      if (parsed && isUnregisteredAgentAnomaly(alert, agents)) {
        // Decoding invalid UTF-8 may produce parseable JSON, but it is not safe
        // evidence for deleting the original malformed bytes. Filter only.
        if (isUtf8(content.subarray(start, end))) {
          chunks ??= [];
          chunks.push(content.subarray(keptStart, start));
          keptStart = end;
        }
      } else if (parsed) {
        alerts.push(alert);
      }
      start = end;
    }

    if (chunks) {
      chunks.push(content.subarray(keptStart));
      rewritePrunedHistory(filePath, chunks);
    }
    return alerts;
  } catch (err) {
    if (err.code === 'ENOENT') {
      // File doesn't exist yet - return empty array
      return [];
    }
    // Re-throw other errors (EACCES, etc.)
    throw err;
  }
}

// Synchronous load/rewrite cannot interleave with this process's synchronous
// appends. Write beside the source and rename only after fsync, so interruption
// never leaves a partially rewritten ledger.
function rewritePrunedHistory(filePath, chunks) {
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(tmpPath, 'wx', statSync(filePath).mode);
    writeFileSync(fd, Buffer.concat(chunks));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
  } catch (err) {
    log.warn('Failed to prune stale anomaly history; using filtered reads', { filePath, error: err.message });
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(tmpPath)) unlinkSync(tmpPath);
  }
}

/**
 * Append a single alert entry to the JSONL file.
 * Creates parent directories if needed.
 * Uses appendFileSync + fsync for durability.
 * @param {string} filePath - path to the JSONL file
 * @param {object} entry - alert object to append
 */
export function appendAlertEntry(filePath, entry) {
  try {
    // Ensure parent directory exists
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });

    // Call rotation check if writing to the anomaly alerts log
    if (filePath.endsWith('anomaly-alerts.jsonl')) {
      checkAndRotate(filePath, config.anomalyAlerts, 0.95);
    }

    // Append the entry as a single JSON line with flag 'a'.
    //
    // Guard against a file that does NOT already end in a newline. Appending
    // blindly concatenates the new record onto the last existing one:
    //     {"condition":"a",...}
    //     {"condition":"b",...}{"condition":"c",...}   <- both now unparseable
    // and loadAlertHistory silently skips malformed lines, so that is TWO
    // alert records lost with no error anywhere. Reachable whenever a previous
    // write was truncated (crash mid-append), or the file was produced by
    // anything that omits the trailing terminator.
    //
    // Empty file: nothing to separate from, so no prefix — otherwise every log
    // would start with a blank line.
    let needsSeparator = false;
    try {
      const size = statSync(filePath).size;
      if (size > 0) {
        const fdCheck = openSync(filePath, 'r');
        try {
          const tail = Buffer.alloc(1);
          readSync(fdCheck, tail, 0, 1, size - 1);
          needsSeparator = tail[0] !== 0x0a; // '\n'
        } finally {
          closeSync(fdCheck);
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err; // no file yet — nothing to separate
    }

    appendFileSync(filePath, (needsSeparator ? '\n' : '') + JSON.stringify(entry) + '\n', { flag: 'a' });

    // Open file, fsync to ensure durability, then close
    const fd = openSync(filePath, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    log.warn('Failed to append alert entry to file', { filePath, error: err.message });
    throw err;
  }
}
