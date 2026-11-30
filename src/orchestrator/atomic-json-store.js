import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function controlPlaneError(statusCode, code, message, details = {}) {
  return Object.assign(new Error(message), { statusCode, code, controlPlane: true, ...details });
}

// Synchronous transactions serialize edits within the orchestrator. Publish the
// new in-memory value only after the replacement has been written successfully.
export class AtomicJsonStore {
  constructor(path, initial) {
    this.path = path;
    try { this.value = JSON.parse(readFileSync(path, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.value = initial;
    }
  }

  transact(edit) {
    const next = structuredClone(this.value);
    const result = edit(next);
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true });
    const temp = this.path + '.' + randomUUID() + '.tmp';
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(next));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, this.path);
    } finally { rmSync(temp, { force: true }); }
    this.value = next;
    return structuredClone(result);
  }
}

export function requireRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw controlPlaneError(400, 'INVALID_BODY', 'Expected a JSON object');
  }
  return value;
}

export function own(record, key) {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
