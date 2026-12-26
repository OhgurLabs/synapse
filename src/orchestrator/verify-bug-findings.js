/**
 * verify-bug-findings.js
 *
 * Deterministic anchor and verification module for `verify-bug-findings@1`.
 *
 * Subtask 1 scope:
 * - Closed-schema validation (`validateFindingsDocument`) for findings.json
 *   envelopes (`{ findings: [...] }`) and raw JSON arrays.
 * - Hallucination-proof repo-relative location verification
 *   (`verifyFindingLocation`) enforcing `realpathSync(repoRoot)` containment,
 *   rejecting absolute paths, drive/scheme prefixes, null bytes, `..` traversal,
 *   escaping symlinks, non-regular files, non-existent paths, and out-of-bounds
 *   line numbers.
 *
 * Subtask 2 scope:
 * - Bounded non-destructive repro verifier (`parseSafeReproArgv`,
 *   `classifyReproCommandSafety`, `buildScrubbedReproEnv`,
 *   `redactReproOutput`, `executeSandboxedRepro`) enforcing a strict,
 *   fail-closed argv-only allowlist with `{ shell: false }` (zero `/bin/sh`),
 *   reusing `FIXED_CHILD_ENV` (A08), isolated `mkdtempSync` scratch execution
 *   without mutating the serving checkout (A11), strict process-group SIGKILL
 *   timeout (`repro_timeout`), pre-execution blocking of non-allowlisted
 *   commands (`repro_unsafe`), and redaction via `redactSensitive`,
 *   `scrubEnvAndSecrets`, and `extractSensitiveEnvValues`.
 *
 * Subtask 3 scope:
 * - SQLite deduplication via `self-heal-findings-store.js` (`upsertFinding`,
 *   `recordVerificationOutcome`, `markAwaitingIndependentTriage`,
 *   `recordTriageOutcome`).
 * - D10 triage-independence helpers (`checkTriageIndependence`,
 *   `enforceTriageIndependence`) rejecting same-provider triage (case/whitespace
 *   normalized) and holding findings in `awaiting_independent_triage` when no
 *   distinct second provider is online.
 * - Deterministic `verify-bug-findings@1` anchor entrypoint (`verifyBugFindings`).
 *
 * Design decisions:
 * - A01: Additive SQLite WAL persistence via `self-heal-findings-store.js`.
 * - A08: Zero inherited parent secrets in repro child env or captured/persisted output.
 * - A11: Non-destructive verification strictly isolated from the serving checkout.
 * - D10: Reject same-provider triage; hold in `awaiting_independent_triage`.
 * - D22: Explicit deterministic pass anchor with strict closed-schema validation,
 *   deterministic error codes, and bounded timeouts.
 */

import { spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { redactSensitive } from '../logger.js';
import { FIXED_CHILD_ENV } from '../verified-exec.js';
import { extractSensitiveEnvValues, scrubEnvAndSecrets } from './self-audit-harvester.js';
import {
  ensureSelfHealFindingsTable,
  markAwaitingIndependentTriage,
  recordTriageOutcome,
  recordVerificationOutcome,
  upsertFinding,
} from './self-heal-findings-store.js';

export const ANCHOR_RUNNER_ID = 'verify-bug-findings@1';

export const VALID_SEVERITIES = new Set(['P0', 'P1', 'P2']);

export const ALLOWED_ENVELOPE_KEYS = Object.freeze(['findings']);
export const REQUIRED_FINDING_KEYS = Object.freeze([
  'file',
  'line',
  'severity',
  'rootCause',
  'reproCommand',
]);
export const OPTIONAL_FINDING_KEYS = Object.freeze(['category']);
export const ALLOWED_FINDING_KEYS = Object.freeze([
  ...REQUIRED_FINDING_KEYS,
  ...OPTIONAL_FINDING_KEYS,
]);

const ALLOWED_ENVELOPE_KEY_SET = new Set(ALLOWED_ENVELOPE_KEYS);
const ALLOWED_FINDING_KEY_SET = new Set(ALLOWED_FINDING_KEYS);

const DRIVE_OR_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const CONTROL_CHAR_RE = /[\u0001-\u001F\u007F]/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const LINE_COUNT_CHUNK_BYTES = 64 * 1024;
const MAX_VERIFIED_FILE_BYTES = 64 * 1024 * 1024;

export class VerifyBugFindingsError extends Error {
  constructor(message, code = 'VERIFY_BUG_FINDINGS_ERROR', details = undefined) {
    super(message);
    this.name = 'VerifyBugFindingsError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isInsideRoot(realRoot, targetPath) {
  const rel = relative(realRoot, targetPath);
  if (!rel || isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\');
}

/**
 * Lexically validate and normalize a repo-relative POSIX file path.
 * Never touches the filesystem.
 *
 * @param {unknown} rawPath
 * @returns {{ ok: true, file: string } | { ok: false, code: string, message: string }}
 */
export function normalizeRepoRelativePath(rawPath) {
  if (typeof rawPath !== 'string') {
    return {
      ok: false,
      code: 'INVALID_FILE_PATH',
      message: 'file must be a non-empty repo-relative string',
    };
  }
  if (rawPath.includes('\0')) {
    return {
      ok: false,
      code: 'NULL_BYTE_IN_PATH',
      message: 'file must not contain null bytes',
    };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'INVALID_FILE_PATH',
      message: 'file must be a non-empty repo-relative string',
    };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'CONTROL_CHAR_IN_PATH',
      message: 'file must not contain control characters',
    };
  }
  if (DRIVE_OR_SCHEME_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'DRIVE_OR_SCHEME_REJECTED',
      message: `file must not contain a drive letter or URI scheme prefix: "${trimmed}"`,
    };
  }

  let posix = trimmed.replace(/\\/g, '/');
  if (posix.startsWith('/')) {
    return {
      ok: false,
      code: 'ABSOLUTE_PATH_REJECTED',
      message: `file must be repo-relative, not absolute: "${trimmed}"`,
    };
  }

  posix = posix.replace(/\/+/g, '/');
  while (posix.startsWith('./')) {
    posix = posix.slice(2);
  }

  const segments = [];
  for (const seg of posix.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `file must not contain path traversal segments (..): "${trimmed}"`,
      };
    }
    segments.push(seg);
  }

  if (segments.length === 0) {
    return {
      ok: false,
      code: 'INVALID_FILE_PATH',
      message: `file must resolve to a non-empty repo-relative path: "${trimmed}"`,
    };
  }

  return { ok: true, file: segments.join('/') };
}

/**
 * Validate a findings.json document (raw JSON string, Buffer, or parsed value)
 * against the closed verify-bug-findings schema.
 *
 * Accepted top-level forms:
 * - Closed envelope `{ findings: [...] }` with no unknown keys.
 * - Raw JSON array `[...]`.
 *
 * Each finding must contain only:
 * - required: `file` (non-empty repo-relative path), `line` (integer >= 1),
 *   `severity` (`P0`|`P1`|`P2`), `rootCause` (non-empty string),
 *   `reproCommand` (non-empty string)
 * - optional: `category` (non-empty string)
 *
 * @param {string | Buffer | unknown} input
 * @returns {{
 *   ok: boolean,
 *   format: 'envelope' | 'array' | null,
 *   findings: Array<Object>,
 *   errors: Array<{ code: string, message: string, path: string, index?: number, field?: string }>
 * }}
 */
export function validateFindingsDocument(input) {
  let parsed = input;

  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    const raw = Buffer.isBuffer(input) ? input.toString('utf8') : input;
    if (!raw.trim()) {
      return {
        ok: false,
        format: null,
        findings: [],
        errors: [
          {
            code: 'INVALID_JSON',
            message: 'findings document is empty',
            path: '$',
          },
        ],
      };
    }
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return {
        ok: false,
        format: null,
        findings: [],
        errors: [
          {
            code: 'INVALID_JSON',
            message: `Malformed JSON: ${err.message}`,
            path: '$',
          },
        ],
      };
    }
  }

  const errors = [];
  let format = null;
  let rawFindings = null;

  if (Array.isArray(parsed)) {
    format = 'array';
    rawFindings = parsed;
  } else if (isPlainObject(parsed)) {
    format = 'envelope';
    for (const key of Object.keys(parsed)) {
      if (!ALLOWED_ENVELOPE_KEY_SET.has(key)) {
        errors.push({
          code: 'UNKNOWN_ENVELOPE_KEY',
          message: `Unknown envelope key "${key}". Allowed keys: ${ALLOWED_ENVELOPE_KEYS.join(', ')}`,
          path: `$.${key}`,
          field: key,
        });
      }
    }
    if (!hasOwn(parsed, 'findings')) {
      errors.push({
        code: 'MISSING_FINDINGS_FIELD',
        message: 'Envelope object must contain a "findings" array',
        path: '$.findings',
        field: 'findings',
      });
    } else if (!Array.isArray(parsed.findings)) {
      errors.push({
        code: 'INVALID_FINDINGS_FIELD',
        message: '"findings" must be an array',
        path: '$.findings',
        field: 'findings',
      });
    } else {
      rawFindings = parsed.findings;
    }
  } else {
    return {
      ok: false,
      format: null,
      findings: [],
      errors: [
        {
          code: 'INVALID_DOCUMENT_TYPE',
          message: 'findings document must be a JSON object { findings: [...] } or a JSON array',
          path: '$',
        },
      ],
    };
  }

  if (rawFindings === null) {
    return {
      ok: false,
      format,
      findings: [],
      errors,
    };
  }

  const findings = [];
  const rootPrefix = format === 'envelope' ? '$.findings' : '$';

  for (let i = 0; i < rawFindings.length; i++) {
    const entry = rawFindings[i];
    const basePath = `${rootPrefix}[${i}]`;
    const entryErrorStart = errors.length;

    if (!isPlainObject(entry)) {
      errors.push({
        code: 'INVALID_FINDING_ENTRY',
        message: `Finding at index ${i} must be a plain object`,
        path: basePath,
        index: i,
      });
      continue;
    }

    for (const key of Object.keys(entry)) {
      if (!ALLOWED_FINDING_KEY_SET.has(key)) {
        errors.push({
          code: 'UNKNOWN_FINDING_KEY',
          message: `Unknown finding key "${key}". Allowed keys: ${ALLOWED_FINDING_KEYS.join(', ')}`,
          path: `${basePath}.${key}`,
          index: i,
          field: key,
        });
      }
    }

    let normalizedFile = null;
    if (!hasOwn(entry, 'file')) {
      errors.push({
        code: 'MISSING_REQUIRED_FIELD',
        message: 'Missing required field "file"',
        path: `${basePath}.file`,
        index: i,
        field: 'file',
      });
    } else {
      const pathCheck = normalizeRepoRelativePath(entry.file);
      if (!pathCheck.ok) {
        errors.push({
          code: pathCheck.code === 'INVALID_FILE_PATH' ? 'INVALID_FILE_FIELD' : pathCheck.code,
          message: pathCheck.message,
          path: `${basePath}.file`,
          index: i,
          field: 'file',
        });
      } else {
        normalizedFile = pathCheck.file;
      }
    }

    let normalizedLine = null;
    if (!hasOwn(entry, 'line')) {
      errors.push({
        code: 'MISSING_REQUIRED_FIELD',
        message: 'Missing required field "line"',
        path: `${basePath}.line`,
        index: i,
        field: 'line',
      });
    } else if (
      typeof entry.line !== 'number' ||
      !Number.isInteger(entry.line) ||
      entry.line < 1
    ) {
      errors.push({
        code: 'INVALID_LINE_FIELD',
        message: 'Field "line" must be a positive integer (>= 1)',
        path: `${basePath}.line`,
        index: i,
        field: 'line',
      });
    } else {
      normalizedLine = entry.line;
    }

    let normalizedSeverity = null;
    if (!hasOwn(entry, 'severity')) {
      errors.push({
        code: 'MISSING_REQUIRED_FIELD',
        message: 'Missing required field "severity"',
        path: `${basePath}.severity`,
        index: i,
        field: 'severity',
      });
    } else if (typeof entry.severity !== 'string' || !VALID_SEVERITIES.has(entry.severity)) {
      errors.push({
        code: 'INVALID_SEVERITY_FIELD',
        message: `Field "severity" must be one of P0, P1, P2 (got ${JSON.stringify(entry.severity)})`,
        path: `${basePath}.severity`,
        index: i,
        field: 'severity',
      });
    } else {
      normalizedSeverity = entry.severity;
    }

    let normalizedRootCause = null;
    if (!hasOwn(entry, 'rootCause')) {
      errors.push({
        code: 'MISSING_REQUIRED_FIELD',
        message: 'Missing required field "rootCause"',
        path: `${basePath}.rootCause`,
        index: i,
        field: 'rootCause',
      });
    } else if (typeof entry.rootCause !== 'string' || !entry.rootCause.trim()) {
      errors.push({
        code: 'INVALID_ROOT_CAUSE_FIELD',
        message: 'Field "rootCause" must be a non-empty string',
        path: `${basePath}.rootCause`,
        index: i,
        field: 'rootCause',
      });
    } else {
      normalizedRootCause = entry.rootCause.trim();
    }

    let normalizedReproCommand = null;
    if (!hasOwn(entry, 'reproCommand')) {
      errors.push({
        code: 'MISSING_REQUIRED_FIELD',
        message: 'Missing required field "reproCommand"',
        path: `${basePath}.reproCommand`,
        index: i,
        field: 'reproCommand',
      });
    } else if (typeof entry.reproCommand !== 'string' || !entry.reproCommand.trim()) {
      errors.push({
        code: 'INVALID_REPRO_COMMAND_FIELD',
        message: 'Field "reproCommand" must be a non-empty string',
        path: `${basePath}.reproCommand`,
        index: i,
        field: 'reproCommand',
      });
    } else {
      normalizedReproCommand = entry.reproCommand.trim();
    }

    let hasCategory = false;
    let normalizedCategory = null;
    if (hasOwn(entry, 'category')) {
      hasCategory = true;
      if (typeof entry.category !== 'string' || !entry.category.trim()) {
        errors.push({
          code: 'INVALID_CATEGORY_FIELD',
          message: 'Optional field "category" must be a non-empty string when provided',
          path: `${basePath}.category`,
          index: i,
          field: 'category',
        });
      } else {
        normalizedCategory = entry.category.trim();
      }
    }

    if (errors.length === entryErrorStart) {
      const normalized = {
        file: normalizedFile,
        line: normalizedLine,
        severity: normalizedSeverity,
        rootCause: normalizedRootCause,
        reproCommand: normalizedReproCommand,
      };
      if (hasCategory) {
        normalized.category = normalizedCategory;
      }
      findings.push(normalized);
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      format,
      findings: [],
      errors,
    };
  }

  return {
    ok: true,
    format,
    findings,
    errors: [],
  };
}

/**
 * Count logical lines in a regular file without loading the entire file into
 * memory. Empty files have 0 lines; trailing `\n` does not create an extra line.
 *
 * @param {string} realFilePath - Realpath-resolved path to a regular file.
 * @returns {{ ok: true, lineCount: number } | { ok: false, code: string, message: string }}
 */
function countFileLines(realFilePath) {
  let fd;
  try {
    const flags =
      constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    fd = openSync(realFilePath, flags);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return {
        ok: false,
        code: 'FILE_NOT_FOUND',
        message: `Referenced file does not exist: "${realFilePath}"`,
      };
    }
    return {
      ok: false,
      code: 'FILE_UNREADABLE',
      message: `Unable to open file for line verification: ${err.code || err.message}`,
    };
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return {
        ok: false,
        code: 'NOT_REGULAR_FILE',
        message: 'Referenced path is not a regular file',
      };
    }
    if (stat.size > MAX_VERIFIED_FILE_BYTES) {
      return {
        ok: false,
        code: 'FILE_TOO_LARGE',
        message: `Referenced file exceeds maximum verification size (${MAX_VERIFIED_FILE_BYTES} bytes)`,
      };
    }
    if (stat.size === 0) {
      return { ok: true, lineCount: 0 };
    }

    const buf = Buffer.allocUnsafe(Math.min(LINE_COUNT_CHUNK_BYTES, stat.size));
    let totalBytes = 0;
    let newlineCount = 0;
    let lastByte = 0;

    while (true) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      lastByte = buf[bytesRead - 1];
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 0x0a) newlineCount++;
      }
    }

    if (totalBytes === 0) {
      return { ok: true, lineCount: 0 };
    }

    const lineCount = lastByte === 0x0a ? newlineCount : newlineCount + 1;
    return { ok: true, lineCount };
  } catch (err) {
    return {
      ok: false,
      code: 'FILE_UNREADABLE',
      message: `Unable to read file for line verification: ${err.code || err.message}`,
    };
  } finally {
    closeSync(fd);
  }
}

function checkSymlinkTargetEscapes(realRoot, symlinkPath) {
  try {
    const rawTarget = readlinkSync(symlinkPath);
    const resolvedTarget = isAbsolute(rawTarget)
      ? resolve(rawTarget)
      : resolve(dirname(symlinkPath), rawTarget);
    return !isInsideRoot(realRoot, resolvedTarget);
  } catch {
    return false;
  }
}

/**
 * Verify that a finding's `file` exists as a regular file inside
 * `realpathSync(repoRoot)` and that `line` is within the file's line bounds.
 *
 * Rejects:
 * - invalid/non-directory `repoRoot`
 * - absolute paths, Windows drive prefixes, URI schemes, null bytes, control chars
 * - `..` traversal segments
 * - symlinks (including intermediate directory symlinks) whose realpath escapes `repoRoot`
 * - non-existent/hallucinated paths
 * - non-regular files (directories, FIFOs, sockets, devices)
 * - non-integer / < 1 / out-of-bounds line numbers
 *
 * @param {string} repoRoot
 * @param {{ file: unknown, line: unknown }} finding
 * @returns {{
 *   ok: true,
 *   repoRoot: string,
 *   file: string,
 *   resolvedPath: string,
 *   line: number,
 *   lineCount: number,
 *   isSymlink: boolean
 * } | {
 *   ok: false,
 *   code: string,
 *   message: string,
 *   file?: string,
 *   line?: number,
 *   lineCount?: number
 * }}
 */
export function verifyFindingLocation(repoRoot, finding) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) {
    return {
      ok: false,
      code: 'INVALID_REPO_ROOT',
      message: 'repoRoot must be a non-empty directory path',
    };
  }

  let realRoot;
  try {
    realRoot = realpathSync(resolve(repoRoot));
    if (!statSync(realRoot).isDirectory()) {
      return {
        ok: false,
        code: 'INVALID_REPO_ROOT',
        message: `repoRoot is not a directory: "${repoRoot}"`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      code: 'INVALID_REPO_ROOT',
      message: `Unable to resolve repoRoot "${repoRoot}": ${err.code || err.message}`,
    };
  }

  if (!isPlainObject(finding)) {
    return {
      ok: false,
      code: 'INVALID_FINDING_ENTRY',
      message: 'finding must be a plain object with file and line fields',
    };
  }

  const pathCheck = normalizeRepoRelativePath(finding.file);
  if (!pathCheck.ok) {
    return {
      ok: false,
      code: pathCheck.code,
      message: pathCheck.message,
      file: typeof finding.file === 'string' ? finding.file : undefined,
    };
  }
  const normalizedFile = pathCheck.file;

  if (
    typeof finding.line !== 'number' ||
    !Number.isInteger(finding.line) ||
    finding.line < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_LINE_NUMBER',
      message: 'line must be a positive integer (>= 1)',
      file: normalizedFile,
    };
  }

  const candidatePath = resolve(realRoot, normalizedFile);
  if (!isInsideRoot(realRoot, candidatePath)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Resolved path escapes repoRoot: "${normalizedFile}"`,
      file: normalizedFile,
      line: finding.line,
    };
  }

  // Walk each segment to distinguish escaping symlinks (including dangling ones)
  // and missing intermediate directories from ordinary missing files.
  const segments = normalizedFile.split('/');
  let currentPath = realRoot;
  let traversedSymlink = false;

  for (let i = 0; i < segments.length; i++) {
    currentPath = resolve(currentPath, segments[i]);
    let segLstat;
    try {
      segLstat = lstatSync(currentPath);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
        return {
          ok: false,
          code: 'FILE_NOT_FOUND',
          message: `Referenced file does not exist inside repoRoot: "${normalizedFile}"`,
          file: normalizedFile,
          line: finding.line,
        };
      }
      return {
        ok: false,
        code: 'FILE_UNREADABLE',
        message: `Unable to inspect path "${normalizedFile}": ${err.code || err.message}`,
        file: normalizedFile,
        line: finding.line,
      };
    }

    if (segLstat.isSymbolicLink()) {
      traversedSymlink = true;
      let segReal;
      try {
        segReal = realpathSync(currentPath);
      } catch (err) {
        if (checkSymlinkTargetEscapes(realRoot, currentPath)) {
          return {
            ok: false,
            code: 'SYMLINK_ESCAPES_ROOT',
            message: `Symlink target escapes repoRoot: "${normalizedFile}"`,
            file: normalizedFile,
            line: finding.line,
          };
        }
        return {
          ok: false,
          code: err.code === 'ELOOP' ? 'SYMLINK_LOOP' : 'FILE_NOT_FOUND',
          message: `Symlink cannot be resolved inside repoRoot: "${normalizedFile}"`,
          file: normalizedFile,
          line: finding.line,
        };
      }

      if (!isInsideRoot(realRoot, segReal)) {
        return {
          ok: false,
          code: 'SYMLINK_ESCAPES_ROOT',
          message: `Symlink resolves outside repoRoot: "${normalizedFile}"`,
          file: normalizedFile,
          line: finding.line,
        };
      }
    }
  }

  let realCandidate;
  try {
    realCandidate = realpathSync(candidatePath);
  } catch (err) {
    return {
      ok: false,
      code: err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 'FILE_NOT_FOUND' : 'FILE_UNREADABLE',
      message: `Unable to resolve referenced file "${normalizedFile}": ${err.code || err.message}`,
      file: normalizedFile,
      line: finding.line,
    };
  }

  if (!isInsideRoot(realRoot, realCandidate)) {
    return {
      ok: false,
      code: 'SYMLINK_ESCAPES_ROOT',
      message: `Resolved file escapes repoRoot: "${normalizedFile}"`,
      file: normalizedFile,
      line: finding.line,
    };
  }

  let finalStat;
  try {
    finalStat = lstatSync(realCandidate);
  } catch (err) {
    return {
      ok: false,
      code: 'FILE_UNREADABLE',
      message: `Unable to stat referenced file "${normalizedFile}": ${err.code || err.message}`,
      file: normalizedFile,
      line: finding.line,
    };
  }

  if (!finalStat.isFile()) {
    return {
      ok: false,
      code: 'NOT_REGULAR_FILE',
      message: `Referenced path must be a regular file: "${normalizedFile}"`,
      file: normalizedFile,
      line: finding.line,
    };
  }

  const lineResult = countFileLines(realCandidate);
  if (!lineResult.ok) {
    return {
      ok: false,
      code: lineResult.code,
      message: lineResult.message,
      file: normalizedFile,
      line: finding.line,
    };
  }

  if (finding.line > lineResult.lineCount) {
    return {
      ok: false,
      code: 'LINE_OUT_OF_BOUNDS',
      message: `Line ${finding.line} exceeds file length (${lineResult.lineCount} lines) for "${normalizedFile}"`,
      file: normalizedFile,
      line: finding.line,
      lineCount: lineResult.lineCount,
    };
  }

  return {
    ok: true,
    repoRoot: realRoot,
    file: normalizedFile,
    resolvedPath: realCandidate,
    line: finding.line,
    lineCount: lineResult.lineCount,
    isSymlink: traversedSymlink || candidatePath !== realCandidate,
  };
}

// ============================================================================
// Subtask 2: Bounded non-destructive repro verifier (A08, A11, D22)
// ============================================================================

export const DEFAULT_REPRO_TIMEOUT_MS = 10_000;
export const DEFAULT_REPRO_MAX_OUTPUT_BYTES = 256 * 1024;
export const DEFAULT_REPRO_MAX_OUTPUT_CHARS = 16 * 1024;
const TRUNCATION_MARKER = '...[truncated]';

export const ALLOWED_NPM_READONLY_SCRIPTS = Object.freeze([
  'verify:runtime-guardrails',
  'validate:openapi',
  'test',
]);
const ALLOWED_NPM_READONLY_SCRIPT_SET = new Set(ALLOWED_NPM_READONLY_SCRIPTS);

const BANNED_EXEC_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-c',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-m',
]);
const BANNED_EXEC_FLAG_PREFIXES = [
  '--eval=',
  '--print=',
  '--require=',
  '--import=',
  '--loader=',
  '--experimental-loader=',
];

const SHELL_METACHAR_RE = /[|;&><$`(){}\\]/;
const RAW_CONTROL_CHAR_RE = /[\u0001-\u0008\u000B-\u001F\u007F]/;
const SAFE_NODE_TEST_FILE_RE = /\.(?:test|spec)\.(?:js|mjs|cjs)$/;
const SAFE_DIRECT_NODE_TEST_FILE_RE = /\.test\.(?:js|mjs)$/;
const SAFE_PLAYWRIGHT_SPEC_RE = /\.(?:spec|test)\.(?:js|mjs|cjs|ts)$/;
const SAFE_TEST_PATTERN_RE = /^[A-Za-z0-9][A-Za-z0-9 _.:/+-]{0,119}$/;
const SAFE_TEST_MJS_FILTER_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
const SAFE_PLAYWRIGHT_PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,6}$/;
const SAFE_NODE_TEST_REPORTERS = new Set(['spec', 'tap', 'dot', 'junit', 'lcov']);
const SAFE_PLAYWRIGHT_REPORTERS = new Set(['list', 'line', 'dot', 'github']);

/**
 * Build a minimal, scrubbed environment for repro subprocesses.
 * Reuses `FIXED_CHILD_ENV` from `src/verified-exec.js` so zero parent process
 * environment variables or secrets are inherited (A08).
 *
 * @param {string} [scratchDir] - Optional isolated scratch temp directory used for HOME/TMPDIR.
 * @returns {Readonly<Record<string, string>>}
 */
export function buildScrubbedReproEnv(scratchDir) {
  const env = {
    PATH: FIXED_CHILD_ENV.PATH,
    NODE_ENV: FIXED_CHILD_ENV.NODE_ENV,
  };
  if (typeof scratchDir === 'string' && scratchDir.trim().length > 0) {
    env.HOME = scratchDir;
    env.TMPDIR = scratchDir;
    env.TMP = scratchDir;
    env.TEMP = scratchDir;
  }
  return Object.freeze(env);
}

/**
 * Redact secrets from repro stdout/stderr (or diagnostic strings) before
 * returning or persisting. Combines `redactSensitive` (src/logger.js) with
 * `scrubEnvAndSecrets` and `extractSensitiveEnvValues`
 * (src/orchestrator/self-audit-harvester.js).
 *
 * Redaction always runs before truncation so partial secrets cannot evade
 * pattern matching at the truncation boundary.
 *
 * @param {unknown} text
 * @param {{ env?: Record<string, unknown>, knownSecrets?: string[], includeProcessEnv?: boolean, maxChars?: number }} [options]
 * @returns {string}
 */
export function redactReproOutput(text, options = {}) {
  if (text === null || text === undefined) return '';
  const raw = Buffer.isBuffer(text) ? text.toString('utf8') : String(text);
  if (raw.length === 0) return '';

  const secretSet = new Set();
  const addSecrets = (values) => {
    for (const s of values) {
      if (typeof s === 'string' && s.length >= 4) secretSet.add(s);
    }
  };
  if (Array.isArray(options.knownSecrets)) {
    addSecrets(options.knownSecrets);
  }
  if (options.env && typeof options.env === 'object') {
    addSecrets(extractSensitiveEnvValues(options.env));
  }
  const includeProcessEnv = options.includeProcessEnv !== false;
  if (includeProcessEnv && typeof process !== 'undefined' && process?.env) {
    addSecrets(extractSensitiveEnvValues(process.env));
  }
  const knownSecrets = Array.from(secretSet).sort(
    (a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0),
  );

  let scrubbed = scrubEnvAndSecrets(raw, {
    knownSecrets,
    includeProcessEnv: false,
  });
  scrubbed = redactSensitive(scrubbed);

  const maxChars =
    Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.floor(options.maxChars)
      : DEFAULT_REPRO_MAX_OUTPUT_CHARS;

  if (scrubbed.length > maxChars) {
    return `${scrubbed.slice(0, maxChars)}${TRUNCATION_MARKER}`;
  }
  return scrubbed;
}

function failUnsafeArgv(unsafeReason) {
  return {
    ok: false,
    safe: false,
    reason: 'repro_unsafe',
    unsafeReason,
  };
}

function getBannedExecFlag(token) {
  if (BANNED_EXEC_FLAGS.has(token)) return token;
  for (const prefix of BANNED_EXEC_FLAG_PREFIXES) {
    if (token.startsWith(prefix)) return prefix.slice(0, -1);
  }
  return null;
}

/**
 * Minimal fail-closed argv tokenizer. Supports single/double quotes solely for
 * grouping whitespace inside safe arguments (such as test name patterns).
 * Performs zero backslash escaping, zero variable expansion, and rejects
 * unclosed quotes.
 */
function tokenizeSafeArgv(command) {
  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    return { ok: false, unsafeReason: 'unclosed_quote' };
  }
  if (hasToken) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    return { ok: false, unsafeReason: 'empty_or_invalid_command' };
  }
  return { ok: true, tokens };
}

function resolveRepoRootForArgv(options) {
  const raw = options?.repoRoot;
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
    return { ok: true, provided: false, realRoot: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, unsafeReason: 'invalid_repo_root' };
  }
  if (raw.includes('\0')) {
    return { ok: false, unsafeReason: 'null_byte_in_repo_root' };
  }
  try {
    const realRoot = realpathSync(raw);
    const st = statSync(realRoot);
    if (!st.isDirectory()) {
      return { ok: false, unsafeReason: 'invalid_repo_root' };
    }
    return { ok: true, provided: true, realRoot };
  } catch {
    return { ok: false, unsafeReason: 'invalid_repo_root' };
  }
}

/**
 * Validate a repo-relative file path against traversal, absolute paths,
 * drive/URI prefixes, globs, home prefixes, extension allowlist, and (when
 * `repoInfo.provided` is true) symlink escapes outside `realpathSync(repoRoot)`.
 */
function resolveContainedReproFile(rawPath, repoInfo, extRe, label) {
  if (typeof rawPath !== 'string' || !rawPath) {
    return { ok: false, unsafeReason: `invalid_${label}_path` };
  }
  if (rawPath.startsWith('-')) {
    return { ok: false, unsafeReason: `disallowed_flag:${rawPath}` };
  }
  if (rawPath.startsWith('~')) {
    return { ok: false, unsafeReason: `home_path_rejected:${rawPath}` };
  }
  if (/[*?[\]]/.test(rawPath)) {
    return { ok: false, unsafeReason: `glob_path_rejected:${rawPath}` };
  }
  if (rawPath.includes('\\')) {
    return { ok: false, unsafeReason: `backslash_path_rejected:${rawPath}` };
  }

  const normalized = normalizeRepoRelativePath(rawPath);
  if (!normalized.ok) {
    return { ok: false, unsafeReason: `${normalized.code.toLowerCase()}:${rawPath}` };
  }
  if (!extRe.test(normalized.file)) {
    return { ok: false, unsafeReason: `disallowed_${label}_path:${normalized.file}` };
  }

  if (!repoInfo.provided) {
    return { ok: true, file: normalized.file, resolvedPath: null };
  }

  const realRoot = repoInfo.realRoot;
  const candidatePath = resolve(realRoot, normalized.file);
  if (!isInsideRoot(realRoot, candidatePath)) {
    return { ok: false, unsafeReason: `path_escapes_repo_root:${normalized.file}` };
  }

  const segments = normalized.file.split('/');
  let curPath = realRoot;
  for (let i = 0; i < segments.length; i++) {
    curPath = join(curPath, segments[i]);
    let segStat;
    try {
      segStat = lstatSync(curPath);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return { ok: true, file: normalized.file, resolvedPath: candidatePath };
      }
      return { ok: false, unsafeReason: `unreadable_${label}_path:${normalized.file}` };
    }

    if (segStat.isSymbolicLink()) {
      let segReal;
      try {
        segReal = realpathSync(curPath);
      } catch (err) {
        if (err?.code === 'ELOOP') {
          return { ok: false, unsafeReason: `symlink_loop:${normalized.file}` };
        }
        if (err?.code === 'ENOENT') {
          try {
            const linkTarget = readlinkSync(curPath);
            const resolvedTarget = isAbsolute(linkTarget)
              ? resolve(linkTarget)
              : resolve(dirname(curPath), linkTarget);
            if (!isInsideRoot(realRoot, resolvedTarget)) {
              return { ok: false, unsafeReason: `symlink_escapes_repo_root:${normalized.file}` };
            }
          } catch {
            return { ok: false, unsafeReason: `symlink_escapes_repo_root:${normalized.file}` };
          }
          return { ok: false, unsafeReason: `dangling_symlink_rejected:${normalized.file}` };
        }
        return { ok: false, unsafeReason: `symlink_unresolvable:${normalized.file}` };
      }

      if (!isInsideRoot(realRoot, segReal)) {
        return { ok: false, unsafeReason: `symlink_escapes_repo_root:${normalized.file}` };
      }
    }
  }

  let realCandidate;
  try {
    realCandidate = realpathSync(candidatePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: true, file: normalized.file, resolvedPath: candidatePath };
    }
    return { ok: false, unsafeReason: `unreadable_${label}_path:${normalized.file}` };
  }

  if (!isInsideRoot(realRoot, realCandidate)) {
    return { ok: false, unsafeReason: `symlink_escapes_repo_root:${normalized.file}` };
  }

  let finalStat;
  try {
    finalStat = statSync(realCandidate);
  } catch {
    return { ok: false, unsafeReason: `unreadable_${label}_path:${normalized.file}` };
  }
  if (!finalStat.isFile()) {
    return { ok: false, unsafeReason: `not_regular_file:${normalized.file}` };
  }

  const realRel = relative(realRoot, realCandidate).replace(/\\/g, '/');
  if (!extRe.test(realRel)) {
    return { ok: false, unsafeReason: `disallowed_${label}_target:${realRel}` };
  }

  return { ok: true, file: normalized.file, resolvedPath: realCandidate };
}

function parseNodeTestArgs(tokens, repoInfo) {
  const safeFlags = [];
  const fileArgs = [];
  const resolvedFiles = [];

  for (let i = 2; i < tokens.length; i++) {
    const tok = tokens[i];
    const banned = getBannedExecFlag(tok);
    if (banned) {
      return failUnsafeArgv(`disallowed_flag:${banned}`);
    }

    if (tok === '--test-only') {
      safeFlags.push(tok);
      continue;
    }

    if (tok === '--test-name-pattern' || tok === '--test-skip-pattern') {
      const value = tokens[i + 1];
      if (typeof value !== 'string' || !SAFE_TEST_PATTERN_RE.test(value)) {
        return failUnsafeArgv(`invalid_flag_value:${tok}`);
      }
      safeFlags.push(`${tok}=${value}`);
      i++;
      continue;
    }

    if (tok.startsWith('--test-name-pattern=') || tok.startsWith('--test-skip-pattern=')) {
      const eqIdx = tok.indexOf('=');
      const flag = tok.slice(0, eqIdx);
      const value = tok.slice(eqIdx + 1);
      if (!SAFE_TEST_PATTERN_RE.test(value)) {
        return failUnsafeArgv(`invalid_flag_value:${flag}`);
      }
      safeFlags.push(tok);
      continue;
    }

    if (tok.startsWith('--test-reporter=')) {
      const value = tok.slice('--test-reporter='.length);
      if (!SAFE_NODE_TEST_REPORTERS.has(value)) {
        return failUnsafeArgv(`invalid_test_reporter:${value}`);
      }
      safeFlags.push(tok);
      continue;
    }

    if (tok.startsWith('--test-concurrency=') || tok.startsWith('--test-timeout=')) {
      const eqIdx = tok.indexOf('=');
      const flag = tok.slice(0, eqIdx);
      const value = tok.slice(eqIdx + 1);
      if (!POSITIVE_INT_RE.test(value)) {
        return failUnsafeArgv(`invalid_flag_value:${flag}`);
      }
      safeFlags.push(tok);
      continue;
    }

    if (tok.startsWith('-')) {
      return failUnsafeArgv(`disallowed_flag:${tok}`);
    }

    const fileCheck = resolveContainedReproFile(tok, repoInfo, SAFE_NODE_TEST_FILE_RE, 'test');
    if (!fileCheck.ok) {
      return failUnsafeArgv(fileCheck.unsafeReason);
    }
    fileArgs.push(fileCheck.resolvedPath ?? fileCheck.file);
    resolvedFiles.push(fileCheck.file);
  }

  if (fileArgs.length === 0) {
    return failUnsafeArgv('missing_test_file');
  }

  return {
    ok: true,
    safe: true,
    reason: null,
    unsafeReason: null,
    bin: process.execPath,
    args: ['--test', ...safeFlags, ...fileArgs],
    runnerKind: 'node_test',
    useRepoRootCwd: false,
    repoRoot: repoInfo.realRoot,
    files: resolvedFiles,
  };
}

function parseNodeTestMjsArgs(tokens, repoInfo) {
  if (repoInfo.provided) {
    const check = resolveContainedReproFile(tokens[1], repoInfo, /^test\.mjs$/, 'test_runner');
    if (!check.ok) {
      return failUnsafeArgv(check.unsafeReason);
    }
  }

  const filters = [];
  for (let i = 2; i < tokens.length; i++) {
    const tok = tokens[i];
    const banned = getBannedExecFlag(tok);
    if (banned) {
      return failUnsafeArgv(`disallowed_flag:${banned}`);
    }
    if (!SAFE_TEST_MJS_FILTER_RE.test(tok) || tok.includes('..')) {
      return failUnsafeArgv(`invalid_test_filter:${tok}`);
    }
    filters.push(tok);
  }

  return {
    ok: true,
    safe: true,
    reason: null,
    unsafeReason: null,
    bin: process.execPath,
    args: ['test.mjs', ...filters],
    runnerKind: 'node_test_mjs',
    useRepoRootCwd: true,
    repoRoot: repoInfo.realRoot,
    files: ['test.mjs'],
  };
}

function parsePlaywrightArgs(tokens, repoInfo) {
  if (tokens[1] !== 'playwright' || tokens[2] !== 'test') {
    return failUnsafeArgv(`disallowed_npx_command:${tokens.slice(1, 3).join(' ')}`);
  }

  const safeFlags = [];
  const specArgs = [];
  const resolvedFiles = [];

  for (let i = 3; i < tokens.length; i++) {
    const tok = tokens[i];
    const banned = getBannedExecFlag(tok);
    if (banned) {
      return failUnsafeArgv(`disallowed_flag:${banned}`);
    }

    if (tok === '--project') {
      const value = tokens[i + 1];
      if (typeof value !== 'string' || !SAFE_PLAYWRIGHT_PROJECT_RE.test(value)) {
        return failUnsafeArgv('invalid_flag_value:--project');
      }
      safeFlags.push(`--project=${value}`);
      i++;
      continue;
    }

    if (tok.startsWith('--project=')) {
      const value = tok.slice('--project='.length);
      if (!SAFE_PLAYWRIGHT_PROJECT_RE.test(value)) {
        return failUnsafeArgv('invalid_flag_value:--project');
      }
      safeFlags.push(tok);
      continue;
    }

    if (tok === '--reporter') {
      const value = tokens[i + 1];
      if (typeof value !== 'string' || !SAFE_PLAYWRIGHT_REPORTERS.has(value)) {
        return failUnsafeArgv(`invalid_playwright_reporter:${value ?? ''}`);
      }
      safeFlags.push(`--reporter=${value}`);
      i++;
      continue;
    }

    if (tok.startsWith('--reporter=')) {
      const value = tok.slice('--reporter='.length);
      if (!SAFE_PLAYWRIGHT_REPORTERS.has(value)) {
        return failUnsafeArgv(`invalid_playwright_reporter:${value}`);
      }
      safeFlags.push(tok);
      continue;
    }

    if (tok === '-g' || tok === '--grep') {
      const value = tokens[i + 1];
      if (typeof value !== 'string' || !SAFE_TEST_PATTERN_RE.test(value)) {
        return failUnsafeArgv(`invalid_flag_value:${tok}`);
      }
      safeFlags.push('-g', value);
      i++;
      continue;
    }

    if (tok.startsWith('--grep=')) {
      const value = tok.slice('--grep='.length);
      if (!SAFE_TEST_PATTERN_RE.test(value)) {
        return failUnsafeArgv('invalid_flag_value:--grep');
      }
      safeFlags.push('-g', value);
      continue;
    }

    if (tok.startsWith('-')) {
      return failUnsafeArgv(`disallowed_flag:${tok}`);
    }

    const specCheck = resolveContainedReproFile(tok, repoInfo, SAFE_PLAYWRIGHT_SPEC_RE, 'spec');
    if (!specCheck.ok) {
      return failUnsafeArgv(specCheck.unsafeReason);
    }
    specArgs.push(specCheck.file);
    resolvedFiles.push(specCheck.file);
  }

  if (specArgs.length === 0) {
    return failUnsafeArgv('missing_playwright_spec');
  }

  return {
    ok: true,
    safe: true,
    reason: null,
    unsafeReason: null,
    bin: 'npx',
    args: ['--no-install', 'playwright', 'test', ...safeFlags, ...specArgs],
    runnerKind: 'playwright_test',
    useRepoRootCwd: true,
    repoRoot: repoInfo.realRoot,
    files: resolvedFiles,
  };
}

/**
 * Strict, fail-closed argv-only command allowlist parser for sandboxed repro
 * execution (A08, A11, D04). Rejects all shell metacharacters, newlines,
 * variable/command substitutions, unclosed quotes, inline code/loader flags,
 * path traversal, and escaping symlinks.
 *
 * Allowlists ONLY:
 * 1. `node --test [safe flags] <repo-relative-test-file(s)>`
 * 2. `node test.mjs [safe-alphanumeric-filter(s)]`
 * 3. `node <repo-relative-file.test.js|mjs>`
 * 4. `npm run <verify:runtime-guardrails|validate:openapi|test>` (no trailing args)
 * 5. `npx playwright test [safe --project/--reporter/-g flags] <repo-relative-spec>`
 *
 * @param {string} command
 * @param {{ repoRoot?: string }} [options]
 * @returns {
 *   | { ok: true, safe: true, reason: null, unsafeReason: null, bin: string, args: string[], runnerKind: string, useRepoRootCwd: boolean, repoRoot: string | null, files: string[] }
 *   | { ok: false, safe: false, reason: 'repro_unsafe', unsafeReason: string }
 * }
 */
export function parseSafeReproArgv(command, options = {}) {
  if (typeof command !== 'string' || !command.trim()) {
    return failUnsafeArgv('empty_or_invalid_command');
  }
  if (command.includes('\0')) {
    return failUnsafeArgv('null_byte_in_command');
  }
  if (command.includes('\n') || command.includes('\r')) {
    return failUnsafeArgv('newline_in_command');
  }
  if (RAW_CONTROL_CHAR_RE.test(command)) {
    return failUnsafeArgv('control_char_in_command');
  }
  if (command.includes('$(') || command.includes('`')) {
    return failUnsafeArgv('shell_substitution_rejected');
  }
  const metaMatch = command.match(SHELL_METACHAR_RE);
  if (metaMatch) {
    return failUnsafeArgv(`shell_metacharacter_rejected:${metaMatch[0]}`);
  }

  const tokenized = tokenizeSafeArgv(command);
  if (!tokenized.ok) {
    return failUnsafeArgv(tokenized.unsafeReason);
  }
  const { tokens } = tokenized;

  const repoInfo = resolveRepoRootForArgv(options);
  if (!repoInfo.ok) {
    return failUnsafeArgv(repoInfo.unsafeReason);
  }

  const cmd = tokens[0];
  if (cmd === 'node') {
    if (tokens.length < 2) {
      return failUnsafeArgv('missing_node_argument');
    }
    const second = tokens[1];
    const bannedSecond = getBannedExecFlag(second);
    if (bannedSecond) {
      return failUnsafeArgv(`disallowed_flag:${bannedSecond}`);
    }

    // Form 1: node --test [safe flags] <repo-relative-test-file(s)>
    if (second === '--test') {
      return parseNodeTestArgs(tokens, repoInfo);
    }

    // Form 2: node test.mjs [safe-alphanumeric-filter(s)]
    if (second === 'test.mjs' || second === './test.mjs') {
      return parseNodeTestMjsArgs(tokens, repoInfo);
    }

    // Form 3: node <repo-relative-file.test.js|mjs> (no extra flags or args)
    if (second.startsWith('-')) {
      return failUnsafeArgv(`disallowed_flag:${second}`);
    }
    if (tokens.length !== 2) {
      for (const extra of tokens.slice(2)) {
        const bannedExtra = getBannedExecFlag(extra);
        if (bannedExtra) {
          return failUnsafeArgv(`disallowed_flag:${bannedExtra}`);
        }
      }
      return failUnsafeArgv('unexpected_extra_arguments');
    }

    const fileCheck = resolveContainedReproFile(
      second,
      repoInfo,
      SAFE_DIRECT_NODE_TEST_FILE_RE,
      'test',
    );
    if (!fileCheck.ok) {
      return failUnsafeArgv(fileCheck.unsafeReason);
    }
    return {
      ok: true,
      safe: true,
      reason: null,
      unsafeReason: null,
      bin: process.execPath,
      args: [fileCheck.resolvedPath ?? fileCheck.file],
      runnerKind: 'node_test_file',
      useRepoRootCwd: false,
      repoRoot: repoInfo.realRoot,
      files: [fileCheck.file],
    };
  }

  // Form 4: npm run <strictly-allowlisted-readonly-script> (no trailing args)
  if (cmd === 'npm') {
    if (tokens.length < 3 || tokens[1] !== 'run') {
      return failUnsafeArgv(`disallowed_npm_command:${tokens.slice(1).join(' ')}`);
    }
    const scriptName = tokens[2];
    if (!ALLOWED_NPM_READONLY_SCRIPT_SET.has(scriptName)) {
      return failUnsafeArgv(`disallowed_npm_script:${scriptName}`);
    }
    if (tokens.length !== 3) {
      return failUnsafeArgv('unexpected_extra_arguments');
    }
    return {
      ok: true,
      safe: true,
      reason: null,
      unsafeReason: null,
      bin: 'npm',
      args: ['run', scriptName],
      runnerKind: 'npm_readonly_script',
      useRepoRootCwd: true,
      repoRoot: repoInfo.realRoot,
      files: [],
    };
  }

  // Form 5: npx playwright test [safe flags] <repo-relative-spec>
  if (cmd === 'npx') {
    return parsePlaywrightArgs(tokens, repoInfo);
  }

  return failUnsafeArgv(`disallowed_command:${cmd}`);
}

/**
 * Statically classify whether a repro command is allowed by the strict
 * fail-closed argv-only allowlist (`parseSafeReproArgv`).
 *
 * @param {string} command
 * @param {{ scratchDir?: string, repoRoot?: string, env?: Record<string, unknown>, knownSecrets?: string[], includeProcessEnv?: boolean }} [options]
 * @returns {{ safe: boolean, reason: 'repro_unsafe' | null, unsafeReason: string | null }}
 */
export function classifyReproCommandSafety(command, options = {}) {
  const parsed = parseSafeReproArgv(command, { repoRoot: options.repoRoot });
  if (!parsed.ok) {
    return {
      safe: false,
      reason: 'repro_unsafe',
      unsafeReason: redactReproOutput(parsed.unsafeReason, options),
    };
  }
  return {
    safe: true,
    reason: null,
    unsafeReason: null,
  };
}

function killProcessGroup(child) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {}
  try {
    child.kill('SIGKILL');
  } catch {}
}

/**
 * Execute a repro command inside an isolated scratch directory created via
 * `mkdtempSync(join(tmpdir(), 'synapse-repro-'))`, with a scrubbed minimal
 * environment (`FIXED_CHILD_ENV`), strict process-group SIGKILL timeout,
 * pre-execution destructive command blocking, and secret-redacted output.
 *
 * Never executes unsafe commands and never mutates the serving checkout (A11).
 *
 * @param {string} command
 * @param {{
 *   timeoutMs?: number,
 *   maxOutputBytes?: number,
 *   maxOutputChars?: number,
 *   repoRoot?: string,
 *   env?: Record<string, unknown>,
 *   knownSecrets?: string[],
 *   includeProcessEnv?: boolean,
 * }} [options]
 * @returns {Promise<{
 *   verified: boolean,
 *   status: 'verified' | 'unverified' | 'repro_timeout' | 'repro_unsafe',
 *   reason: string,
 *   unsafeReason: string | null,
 *   exitCode: number | null,
 *   signal: string | null,
 *   stdout: string,
 *   stderr: string,
 *   timedOut: boolean,
 *   durationMs: number,
 * }>}
 */
export async function executeSandboxedRepro(command, options = {}) {
  const redactOpts = {
    env: options.env,
    knownSecrets: options.knownSecrets,
    includeProcessEnv: options.includeProcessEnv,
    maxChars: options.maxOutputChars ?? DEFAULT_REPRO_MAX_OUTPUT_CHARS,
  };

  const parsed = parseSafeReproArgv(command, { repoRoot: options.repoRoot });

  if (!parsed.ok) {
    return {
      verified: false,
      status: 'repro_unsafe',
      reason: 'repro_unsafe',
      unsafeReason: redactReproOutput(parsed.unsafeReason, redactOpts),
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      durationMs: 0,
    };
  }

  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.floor(rawTimeout)
      : DEFAULT_REPRO_TIMEOUT_MS;
  const rawMaxBytes = Number(options.maxOutputBytes);
  const maxOutputBytes =
    Number.isFinite(rawMaxBytes) && rawMaxBytes > 0
      ? Math.floor(rawMaxBytes)
      : DEFAULT_REPRO_MAX_OUTPUT_BYTES;

  const scratchDir = mkdtempSync(join(tmpdir(), 'synapse-repro-'));
  const realScratchDir = realpathSync(scratchDir);
  const childEnv = buildScrubbedReproEnv(realScratchDir);
  const startedAt = Date.now();

  try {
    return await new Promise((resolveResult) => {
      let settled = false;
      let timedOut = false;
      let overflow = false;
      let spawnError = null;
      let timer = null;
      let child = null;

      const stdoutChunks = [];
      const stderrChunks = [];
      const stdoutCounter = { bytes: 0 };
      const stderrCounter = { bytes: 0 };

      const finish = (code, signal) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        const durationMs = Math.max(0, Date.now() - startedAt);
        const stdout = redactReproOutput(Buffer.concat(stdoutChunks), redactOpts);
        const stderr = redactReproOutput(Buffer.concat(stderrChunks), redactOpts);

        if (timedOut) {
          resolveResult({
            verified: false,
            status: 'repro_timeout',
            reason: 'repro_timeout',
            unsafeReason: null,
            exitCode: typeof code === 'number' ? code : null,
            signal: signal || 'SIGKILL',
            stdout,
            stderr,
            timedOut: true,
            durationMs,
          });
          return;
        }

        if (overflow) {
          resolveResult({
            verified: false,
            status: 'unverified',
            reason: 'repro_output_too_large',
            unsafeReason: null,
            exitCode: typeof code === 'number' ? code : null,
            signal: signal || null,
            stdout,
            stderr,
            timedOut: false,
            durationMs,
          });
          return;
        }

        if (spawnError) {
          resolveResult({
            verified: false,
            status: 'unverified',
            reason: 'repro_spawn_failed',
            unsafeReason: null,
            exitCode: null,
            signal: null,
            stdout,
            stderr: stderr || redactReproOutput(spawnError.message, redactOpts),
            timedOut: false,
            durationMs,
          });
          return;
        }

        if (code === 0) {
          resolveResult({
            verified: true,
            status: 'verified',
            reason: 'repro_passed',
            unsafeReason: null,
            exitCode: 0,
            signal: null,
            stdout,
            stderr,
            timedOut: false,
            durationMs,
          });
          return;
        }

        resolveResult({
          verified: false,
          status: 'unverified',
          reason: signal ? 'repro_signaled' : 'repro_failed',
          unsafeReason: null,
          exitCode: typeof code === 'number' ? code : null,
          signal: signal || null,
          stdout,
          stderr,
          timedOut: false,
          durationMs,
        });
      };

      try {
        // Direct argv-only spawn with shell: false (zero /bin/sh invocation).
        // Resolved test-file invocations run with cwd pinned to realScratchDir (A11);
        // repo-root runners (npm run, node test.mjs, npx playwright test) use
        // realRepoRoot only when repoRoot was provided, with HOME/TMPDIR/TMP/TEMP
        // pinned to realScratchDir and FIXED_CHILD_ENV (A08).
        const cwd = parsed.useRepoRootCwd && parsed.repoRoot ? parsed.repoRoot : realScratchDir;
        child = spawn(parsed.bin, parsed.args, {
          cwd,
          env: childEnv,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
      } catch (err) {
        spawnError = err;
        finish(null, null);
        return;
      }

      const collect = (chunks, counter) => (chunk) => {
        if (counter.bytes >= maxOutputBytes) {
          if (!overflow) {
            overflow = true;
            killProcessGroup(child);
          }
          return;
        }
        const remaining = maxOutputBytes - counter.bytes;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          counter.bytes += remaining;
          if (!overflow) {
            overflow = true;
            killProcessGroup(child);
          }
          return;
        }
        counter.bytes += chunk.length;
        chunks.push(chunk);
      };

      child.stdout.on('data', collect(stdoutChunks, stdoutCounter));
      child.stderr.on('data', collect(stderrChunks, stderrCounter));
      child.on('error', (err) => {
        spawnError = err;
      });
      child.on('close', (code, signal) => {
        finish(code, signal);
      });

      timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child);
        // Destroy pipes if a detached grandchild somehow holds a descriptor open.
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, timeoutMs);
      timer.unref?.();
    });
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

// ============================================================================
// Subtask 3: SQLite dedup, D10 triage independence & anchor entrypoint
// ============================================================================

function normalizeProviderName(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildVerificationEvidencePayload(reproResult, redactOpts = {}) {
  return {
    verified: Boolean(reproResult?.verified),
    reason: redactReproOutput(reproResult?.reason ?? '', redactOpts),
    exitCode: typeof reproResult?.exitCode === 'number' ? reproResult.exitCode : null,
    signal: typeof reproResult?.signal === 'string' && reproResult.signal ? reproResult.signal : null,
    stdout: redactReproOutput(reproResult?.stdout ?? '', redactOpts),
    stderr: redactReproOutput(reproResult?.stderr ?? '', redactOpts),
    timedOut: Boolean(reproResult?.timedOut),
    unsafeReason:
      reproResult?.unsafeReason !== null && reproResult?.unsafeReason !== undefined
        ? redactReproOutput(reproResult.unsafeReason, redactOpts)
        : null,
  };
}

function redactEvidenceValue(value, redactOpts, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return redactReproOutput(value, redactOpts);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactEvidenceValue(item, redactOpts, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactEvidenceValue(v, redactOpts, seen);
  }
  return out;
}

function buildNormalizedProviderSet(availableProviders) {
  if (!Array.isArray(availableProviders)) return null;
  const set = new Set();
  for (const entry of availableProviders) {
    const normalized = normalizeProviderName(entry);
    if (normalized !== null) {
      set.add(normalized.toLowerCase());
    }
  }
  return set;
}

/**
 * Enforce D10 cross-provider triage independence.
 * Rejects missing/empty `triageProvider` or a `triageProvider` matching
 * `huntProvider` after trim + lowercase normalization with code
 * `'SAME_PROVIDER_TRIAGE'`.
 *
 * @param {unknown} huntProvider
 * @param {unknown} triageProvider
 * @returns {{
 *   ok: boolean,
 *   independent: boolean,
 *   code: null | 'INVALID_HUNT_PROVIDER' | 'SAME_PROVIDER_TRIAGE',
 *   reason: string | null,
 *   huntProvider: string | null,
 *   triageProvider: string | null,
 * }}
 */
export function checkTriageIndependence(huntProvider, triageProvider) {
  const normalizedHunt = normalizeProviderName(huntProvider);
  if (normalizedHunt === null) {
    return {
      ok: false,
      independent: false,
      code: 'INVALID_HUNT_PROVIDER',
      reason: 'huntProvider must be a non-empty string',
      huntProvider: null,
      triageProvider: null,
    };
  }

  const normalizedTriage = normalizeProviderName(triageProvider);
  if (normalizedTriage === null) {
    return {
      ok: false,
      independent: false,
      code: 'SAME_PROVIDER_TRIAGE',
      reason: 'D10 violation: triageProvider is missing or empty; independent triage requires a distinct second provider',
      huntProvider: normalizedHunt,
      triageProvider: null,
    };
  }

  if (normalizedHunt.toLowerCase() === normalizedTriage.toLowerCase()) {
    return {
      ok: false,
      independent: false,
      code: 'SAME_PROVIDER_TRIAGE',
      reason: 'D10 violation: triageProvider must differ from huntProvider',
      huntProvider: normalizedHunt,
      triageProvider: normalizedTriage,
    };
  }

  return {
    ok: true,
    independent: true,
    code: null,
    reason: null,
    huntProvider: normalizedHunt,
    triageProvider: normalizedTriage,
  };
}

/**
 * Enforce D10 triage independence against `self_heal_findings` in SQLite.
 *
 * - If no distinct second provider is supplied/online, calls
 *   `markAwaitingIndependentTriage` (leaving `triage_provider` null and
 *   `status` = `'awaiting_independent_triage'`).
 * - If an explicit `triageProvider` matches `huntProvider` (case-insensitive,
 *   trimmed), fails closed with code `'SAME_PROVIDER_TRIAGE'` and never calls
 *   `recordTriageOutcome`.
 * - Only calls `recordTriageOutcome` when a distinct second provider is
 *   supplied (and present in `availableProviders` when provided).
 *
 * @param {import('../persistence/sqlite-provider.js').Database} db
 * @param {{
 *   projectId: string,
 *   findingId: string,
 *   huntProvider: string,
 *   triageProvider?: string | null,
 *   availableProviders?: string[],
 *   status?: 'triaged' | 'resolved',
 *   severity?: 'P0' | 'P1' | 'P2',
 *   evidence?: unknown,
 *   evidenceJson?: string,
 *   reason?: string,
 *   updatedAt?: string,
 *   env?: Record<string, unknown>,
 *   knownSecrets?: string[],
 *   includeProcessEnv?: boolean,
 * }} input
 * @returns {{
 *   ok: boolean,
 *   action: 'triaged' | 'awaiting_independent_triage' | 'rejected',
 *   status: string,
 *   code: null | 'AWAITING_INDEPENDENT_TRIAGE' | 'SAME_PROVIDER_TRIAGE' | 'INVALID_HUNT_PROVIDER',
 *   reason: string | null,
 *   huntProvider: string | null,
 *   triageProvider: string | null,
 *   finding: Object | null,
 * }}
 */
export function enforceTriageIndependence(db, input) {
  if (!input || typeof input !== 'object') {
    throw new VerifyBugFindingsError(
      'enforceTriageIndependence requires an input object',
      'INVALID_INPUT',
    );
  }

  const redactOpts = {
    env: input.env,
    knownSecrets: input.knownSecrets,
    includeProcessEnv: input.includeProcessEnv,
  };

  const normalizedHunt = normalizeProviderName(input.huntProvider);
  if (normalizedHunt === null) {
    return {
      ok: false,
      action: 'rejected',
      status: 'rejected',
      code: 'INVALID_HUNT_PROVIDER',
      reason: 'huntProvider must be a non-empty string',
      huntProvider: null,
      triageProvider: null,
      finding: null,
    };
  }

  const hasExplicitTriage = normalizeProviderName(input.triageProvider) !== null;
  const availableSet = buildNormalizedProviderSet(input.availableProviders);

  const hasEvidence = input.evidence !== undefined;
  const hasEvidenceJson = input.evidenceJson !== undefined;
  const evidencePatch = {};
  if (hasEvidence) {
    evidencePatch.evidence = redactEvidenceValue(input.evidence, redactOpts);
  } else if (hasEvidenceJson) {
    evidencePatch.evidenceJson = redactReproOutput(input.evidenceJson, redactOpts);
  }

  const holdAwaiting = (awaitingReason) => {
    const updated = markAwaitingIndependentTriage(db, {
      projectId: input.projectId,
      findingId: input.findingId,
      reason: awaitingReason,
      ...evidencePatch,
      updatedAt: input.updatedAt,
    });
    const effectiveHunt = updated.huntProvider ?? normalizedHunt;
    if (
      (updated.status === 'triaged' || updated.status === 'resolved') &&
      typeof updated.triageProvider === 'string' &&
      updated.triageProvider.trim().length > 0 &&
      checkTriageIndependence(effectiveHunt, updated.triageProvider).ok
    ) {
      return {
        ok: true,
        action: 'triaged',
        status: updated.status,
        code: null,
        reason: null,
        huntProvider: effectiveHunt,
        triageProvider: updated.triageProvider,
        finding: updated,
      };
    }
    return {
      ok: false,
      action: 'awaiting_independent_triage',
      status: updated.status,
      code: 'AWAITING_INDEPENDENT_TRIAGE',
      reason: awaitingReason,
      huntProvider: normalizedHunt,
      triageProvider: updated.triageProvider ?? null,
      finding: updated,
    };
  };

  if (!hasExplicitTriage) {
    const awaitingReason =
      typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim()
        : 'no_distinct_second_provider_online';
    return holdAwaiting(awaitingReason);
  }

  const check = checkTriageIndependence(normalizedHunt, input.triageProvider);
  if (!check.ok) {
    return {
      ok: false,
      action: 'rejected',
      status: 'rejected',
      code: check.code,
      reason: check.reason,
      huntProvider: check.huntProvider,
      triageProvider: check.triageProvider,
      finding: null,
    };
  }

  if (availableSet !== null && !availableSet.has(check.triageProvider.toLowerCase())) {
    const awaitingReason =
      typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim()
        : 'triage_provider_offline';
    return holdAwaiting(awaitingReason);
  }

  try {
    const triageInput = {
      projectId: input.projectId,
      findingId: input.findingId,
      triageProvider: check.triageProvider,
      status: input.status ?? 'triaged',
      ...evidencePatch,
      updatedAt: input.updatedAt,
    };
    if (input.severity !== undefined) {
      triageInput.severity = input.severity;
    }
    const updated = recordTriageOutcome(db, triageInput);
    return {
      ok: true,
      action: 'triaged',
      status: updated.status,
      code: null,
      reason: null,
      huntProvider: check.huntProvider,
      triageProvider: check.triageProvider,
      finding: updated,
    };
  } catch (err) {
    if (err?.code === 'SAME_PROVIDER_TRIAGE') {
      return {
        ok: false,
        action: 'rejected',
        status: 'rejected',
        code: 'SAME_PROVIDER_TRIAGE',
        reason: err.message,
        huntProvider: check.huntProvider,
        triageProvider: check.triageProvider,
        finding: null,
      };
    }
    throw err;
  }
}

function makeAnchorSummary() {
  return {
    total: 0,
    deduplicated: 0,
    verified: 0,
    unverified: 0,
    reproTimeout: 0,
    reproUnsafe: 0,
    awaitingIndependentTriage: 0,
    triaged: 0,
    locationFailed: 0,
    triageRejected: 0,
  };
}

function makeAnchorVerdict({
  passed,
  reason,
  assertions,
  findings,
  errors,
  summary,
  storeVerified = false,
  dedupedStore = false,
}) {
  return {
    anchorId: ANCHOR_RUNNER_ID,
    runnerId: ANCHOR_RUNNER_ID,
    passed: Boolean(passed),
    reason,
    assertions,
    findings,
    errors,
    summary,
    storeVerified: storeVerified === true,
    dedupedStore: dedupedStore === true,
  };
}

/**
 * Deterministic `verify-bug-findings@1` anchor entrypoint.
 *
 * Pipeline (fail-closed at every stage):
 * 1. Parse and validate `findings.json` against the closed schema.
 * 2. Verify every referenced `file:line` exists inside `realpathSync(repoRoot)`
 *    within file line bounds (rejecting hallucinations, traversal, and escapes).
 * 3. Deduplicate validated findings into `self_heal_findings` via
 *    `upsertFinding` when `db` is provided (A01).
 * 4. Run each repro command inside `executeSandboxedRepro` (A08, A11, D22) and
 *    persist the redacted evidence payload via `recordVerificationOutcome`.
 * 5. Enforce D10 cross-provider triage independence via
 *    `checkTriageIndependence` / `enforceTriageIndependence` whenever triage
 *    is configured/enabled.
 *
 * @param {{
 *   findingsDocument?: string | Buffer | unknown,
 *   findings?: string | Buffer | unknown,
 *   findingsPath?: string,
 *   repoRoot: string,
 *   db?: import('../persistence/sqlite-provider.js').Database,
 *   projectId?: string,
 *   huntProvider?: string,
 *   triageProvider?: string | null,
 *   availableProviders?: string[],
 *   enforceTriage?: boolean,
 *   triageStatus?: 'triaged' | 'resolved',
 *   timeoutMs?: number,
 *   maxOutputBytes?: number,
 *   maxOutputChars?: number,
 *   env?: Record<string, unknown>,
 *   knownSecrets?: string[],
 *   includeProcessEnv?: boolean,
 *   seenAt?: string,
 *   updatedAt?: string,
 * }} options
 * @returns {Promise<{
 *   anchorId: string,
 *   runnerId: string,
 *   passed: boolean,
 *   reason: string,
 *   assertions: Array<{ name: string, passed: boolean, detail: string }>,
 *   findings: Array<Object>,
 *   errors: Array<Object>,
 *   summary: Object,
 *   storeVerified: boolean,
 *   dedupedStore: boolean,
 * }>}
 */
export async function verifyBugFindings(options = {}) {
  const summary = makeAnchorSummary();
  const redactOpts = {
    env: options.env,
    knownSecrets: options.knownSecrets,
    includeProcessEnv: options.includeProcessEnv,
    maxChars: options.maxOutputChars ?? DEFAULT_REPRO_MAX_OUTPUT_CHARS,
  };

  const hasDb = Boolean(options.db);
  const projectId = normalizeProviderName(options.projectId);
  const huntProvider = normalizeProviderName(options.huntProvider);
  const hasTriageProvider = normalizeProviderName(options.triageProvider) !== null;
  const enforceTriage =
    options.enforceTriage !== false &&
    (huntProvider !== null || hasTriageProvider || Array.isArray(options.availableProviders));

  const configErrors = [];
  if (hasDb && projectId === null) {
    configErrors.push({
      code: 'MISSING_PROJECT_ID',
      message: 'projectId is required when db persistence is enabled',
      path: '$.projectId',
    });
  }
  if (hasDb && huntProvider === null) {
    configErrors.push({
      code: 'MISSING_HUNT_PROVIDER',
      message: 'huntProvider is required when db persistence is enabled',
      path: '$.huntProvider',
    });
  }
  if (configErrors.length > 0) {
    return makeAnchorVerdict({
      passed: false,
      reason: configErrors[0].code,
      assertions: [
        { name: 'schema_valid', passed: false, detail: configErrors[0].message },
        { name: 'locations_verified', passed: false, detail: 'skipped_due_to_config_error' },
        { name: 'repros_verified', passed: false, detail: 'skipped_due_to_config_error' },
        { name: 'triage_independent', passed: false, detail: 'skipped_due_to_config_error' },
      ],
      findings: [],
      errors: configErrors,
      summary,
    });
  }

  // Stage 1: Load and validate findings document against closed schema.
  let documentInput =
    options.findingsDocument !== undefined ? options.findingsDocument : options.findings;
  if (documentInput === undefined && typeof options.findingsPath === 'string') {
    const resolvedFindingsPath = isAbsolute(options.findingsPath)
      ? options.findingsPath
      : typeof options.repoRoot === 'string' && options.repoRoot.trim()
        ? resolve(options.repoRoot, options.findingsPath)
        : resolve(options.findingsPath);
    try {
      documentInput = readFileSync(resolvedFindingsPath, 'utf8');
    } catch (err) {
      const code = err?.code === 'ENOENT' ? 'FINDINGS_FILE_NOT_FOUND' : 'FINDINGS_FILE_UNREADABLE';
      const message = `Unable to read findings file: ${err?.code || err?.message}`;
      return makeAnchorVerdict({
        passed: false,
        reason: code,
        assertions: [
          { name: 'schema_valid', passed: false, detail: message },
          { name: 'locations_verified', passed: false, detail: 'skipped_due_to_schema_error' },
          { name: 'repros_verified', passed: false, detail: 'skipped_due_to_schema_error' },
          { name: 'triage_independent', passed: false, detail: 'skipped_due_to_schema_error' },
        ],
        findings: [],
        errors: [{ code, message, path: '$' }],
        summary,
      });
    }
  }

  const validation = validateFindingsDocument(documentInput);
  if (!validation.ok) {
    const primaryCode = validation.errors[0]?.code || 'INVALID_SCHEMA';
    return makeAnchorVerdict({
      passed: false,
      reason: primaryCode,
      assertions: [
        {
          name: 'schema_valid',
          passed: false,
          detail: `${validation.errors.length} schema error(s): ${primaryCode}`,
        },
        { name: 'locations_verified', passed: false, detail: 'skipped_due_to_schema_error' },
        { name: 'repros_verified', passed: false, detail: 'skipped_due_to_schema_error' },
        { name: 'triage_independent', passed: false, detail: 'skipped_due_to_schema_error' },
      ],
      findings: [],
      errors: validation.errors,
      summary,
    });
  }

  // Stage 1b: Ensure SQLite store is healthy whenever persistence is enabled
  // (including clean-repo runs with findings: []). Schema errors above must not touch SQLite.
  let storeVerified = false;
  if (hasDb) {
    try {
      ensureSelfHealFindingsTable(options.db);
      storeVerified = true;
    } catch (err) {
      const code = typeof err?.code === 'string' && err.code ? err.code : 'STORE_INIT_FAILED';
      const detail = redactReproOutput(err?.message || code, redactOpts);
      return makeAnchorVerdict({
        passed: false,
        reason: code,
        assertions: [
          {
            name: 'schema_valid',
            passed: true,
            detail: `${validation.findings.length} finding(s) validated`,
          },
          { name: 'locations_verified', passed: false, detail: 'skipped_due_to_store_init_error' },
          { name: 'repros_verified', passed: false, detail: 'skipped_due_to_store_init_error' },
          { name: 'triage_independent', passed: false, detail: 'skipped_due_to_store_init_error' },
        ],
        findings: [],
        errors: [{ code, message: `Failed to verify self_heal_findings store: ${detail}`, path: '$.db' }],
        summary,
        storeVerified: false,
        dedupedStore: false,
      });
    }
  }

  // Upfront D10 check for explicit same-provider violation (even if findings list is empty).
  let precheckTriageResult = null;
  if (enforceTriage && hasTriageProvider) {
    const check = checkTriageIndependence(huntProvider, options.triageProvider);
    if (!check.ok) {
      precheckTriageResult = check;
    }
  }

  summary.total = validation.findings.length;
  const results = [];
  const errors = [];
  let firstLocationError = null;
  let firstReproReason = null;
  let firstTriageError = null;
  let sawAwaitingTriage = false;

  if (precheckTriageResult && !precheckTriageResult.ok) {
    firstTriageError = precheckTriageResult.code;
  }

  for (let i = 0; i < validation.findings.length; i++) {
    const finding = validation.findings[i];
    const category = finding.category ?? 'general';
    const redactedReproCmd = redactReproOutput(finding.reproCommand, redactOpts);

    // Stage 2: Hallucination-proof file:line verification.
    const location = verifyFindingLocation(options.repoRoot, finding);
    if (!location.ok) {
      summary.locationFailed++;
      if (!firstLocationError) firstLocationError = location.code;
      errors.push({
        code: location.code,
        message: location.message,
        path: `$.findings[${i}].file`,
        index: i,
      });
      results.push({
        index: i,
        findingId: null,
        created: null,
        deduplicated: null,
        file: finding.file,
        line: finding.line,
        severity: finding.severity,
        category,
        status: 'rejected',
        location: {
          ok: false,
          code: location.code,
          message: location.message,
        },
        repro: null,
        triage: null,
        error: { code: location.code, message: location.message },
      });
      continue;
    }

    // Stage 3: Deduplicate validated finding into self_heal_findings (A01).
    let findingId = null;
    let created = null;
    let deduplicated = null;
    let currentStatus = 'open';
    let currentHuntProvider = huntProvider;
    let currentTriageProvider = null;
    if (hasDb) {
      const upserted = upsertFinding(options.db, {
        projectId,
        filePath: location.file,
        line: location.line,
        category,
        severity: finding.severity,
        rootCause: finding.rootCause,
        reproCmd: redactedReproCmd,
        huntProvider,
        seenAt: options.seenAt,
      });
      findingId = upserted.finding.findingId;
      created = upserted.created;
      deduplicated = upserted.deduplicated;
      currentStatus = upserted.finding.status;
      currentHuntProvider = upserted.finding.huntProvider ?? huntProvider;
      currentTriageProvider = upserted.finding.triageProvider ?? null;
      if (deduplicated) summary.deduplicated++;
    }

    // Stage 4: Execute bounded non-destructive repro and persist redacted evidence.
    const reproResult = await executeSandboxedRepro(finding.reproCommand, {
      timeoutMs: options.timeoutMs,
      maxOutputBytes: options.maxOutputBytes,
      maxOutputChars: options.maxOutputChars,
      repoRoot: options.repoRoot,
      env: options.env,
      knownSecrets: options.knownSecrets,
      includeProcessEnv: options.includeProcessEnv,
    });

    const evidencePayload = buildVerificationEvidencePayload(reproResult, redactOpts);

    if (hasDb && findingId !== null) {
      const recorded = recordVerificationOutcome(options.db, {
        projectId,
        findingId,
        status: reproResult.status,
        reproCmd: redactedReproCmd,
        evidence: evidencePayload,
        updatedAt: options.updatedAt,
      });
      currentStatus = recorded.status;
      currentHuntProvider = recorded.huntProvider ?? currentHuntProvider;
      currentTriageProvider = recorded.triageProvider ?? null;
    } else {
      currentStatus = reproResult.status;
    }

    if (reproResult.status === 'verified') {
      summary.verified++;
    } else if (reproResult.status === 'repro_timeout') {
      summary.reproTimeout++;
      if (!firstReproReason) firstReproReason = 'repro_timeout';
    } else if (reproResult.status === 'repro_unsafe') {
      summary.reproUnsafe++;
      if (!firstReproReason) firstReproReason = 'repro_unsafe';
    } else {
      summary.unverified++;
      if (!firstReproReason) firstReproReason = evidencePayload.reason || 'unverified';
    }

    // Stage 5: Enforce D10 cross-provider triage independence.
    let triageInfo = null;
    if (enforceTriage) {
      if (precheckTriageResult && !precheckTriageResult.ok) {
        summary.triageRejected++;
        triageInfo = {
          ok: false,
          action: 'rejected',
          status: 'rejected',
          code: precheckTriageResult.code,
          reason: precheckTriageResult.reason,
          huntProvider: precheckTriageResult.huntProvider,
          triageProvider: precheckTriageResult.triageProvider,
        };
      } else if (reproResult.verified) {
        if (hasDb && findingId !== null) {
          const availableSet = buildNormalizedProviderSet(options.availableProviders);
          const requestedTriageProvider = normalizeProviderName(options.triageProvider);
          const requestedTriageOffline =
            availableSet !== null &&
            requestedTriageProvider !== null &&
            !availableSet.has(requestedTriageProvider.toLowerCase());
          const alreadyTriaged =
            (currentStatus === 'triaged' || currentStatus === 'resolved') &&
            Boolean(currentTriageProvider) &&
            checkTriageIndependence(currentHuntProvider, currentTriageProvider).ok;

          if (alreadyTriaged && (!hasTriageProvider || requestedTriageOffline)) {
            triageInfo = {
              ok: true,
              action: 'triaged',
              status: currentStatus,
              code: null,
              reason: null,
              huntProvider: currentHuntProvider,
              triageProvider: currentTriageProvider,
            };
          } else {
            const enforced = enforceTriageIndependence(options.db, {
              projectId,
              findingId,
              huntProvider,
              triageProvider: options.triageProvider,
              availableProviders: options.availableProviders,
              status: options.triageStatus ?? 'triaged',
              updatedAt: options.updatedAt,
              env: options.env,
              knownSecrets: options.knownSecrets,
              includeProcessEnv: options.includeProcessEnv,
            });
            triageInfo = {
              ok: enforced.ok,
              action: enforced.action,
              status: enforced.status,
              code: enforced.code,
              reason: enforced.reason,
              huntProvider: enforced.huntProvider,
              triageProvider: enforced.triageProvider,
            };
            if (enforced.finding) {
              currentStatus = enforced.finding.status;
              currentTriageProvider = enforced.finding.triageProvider ?? null;
            }
          }
        } else {
          const availableSet = buildNormalizedProviderSet(options.availableProviders);
          if (!hasTriageProvider) {
            triageInfo = {
              ok: false,
              action: 'awaiting_independent_triage',
              status: 'awaiting_independent_triage',
              code: 'AWAITING_INDEPENDENT_TRIAGE',
              reason: 'no_distinct_second_provider_online',
              huntProvider,
              triageProvider: null,
            };
          } else {
            const check = checkTriageIndependence(huntProvider, options.triageProvider);
            if (!check.ok) {
              triageInfo = {
                ok: false,
                action: 'rejected',
                status: 'rejected',
                code: check.code,
                reason: check.reason,
                huntProvider: check.huntProvider,
                triageProvider: check.triageProvider,
              };
            } else if (availableSet !== null && !availableSet.has(check.triageProvider.toLowerCase())) {
              triageInfo = {
                ok: false,
                action: 'awaiting_independent_triage',
                status: 'awaiting_independent_triage',
                code: 'AWAITING_INDEPENDENT_TRIAGE',
                reason: 'triage_provider_offline',
                huntProvider: check.huntProvider,
                triageProvider: null,
              };
            } else {
              triageInfo = {
                ok: true,
                action: 'triaged',
                status: options.triageStatus ?? 'triaged',
                code: null,
                reason: null,
                huntProvider: check.huntProvider,
                triageProvider: check.triageProvider,
              };
            }
          }
        }

        if (triageInfo.action === 'triaged') {
          summary.triaged++;
        } else if (triageInfo.action === 'awaiting_independent_triage') {
          summary.awaitingIndependentTriage++;
          sawAwaitingTriage = true;
        } else {
          summary.triageRejected++;
          if (!firstTriageError) firstTriageError = triageInfo.code;
        }
      }
    }

    results.push({
      index: i,
      findingId,
      created,
      deduplicated,
      file: location.file,
      line: location.line,
      severity: finding.severity,
      category,
      status: currentStatus,
      location: {
        ok: true,
        lineCount: location.lineCount,
        isSymlink: location.isSymlink,
      },
      repro: evidencePayload,
      triage: triageInfo,
      error: null,
    });
  }

  const locationsPassed = summary.locationFailed === 0;
  const reprosPassed =
    summary.unverified === 0 &&
    summary.reproTimeout === 0 &&
    summary.reproUnsafe === 0 &&
    locationsPassed;
  const triagePassed = !firstTriageError && !sawAwaitingTriage;

  let reason = 'ok';
  if (firstTriageError) {
    reason = firstTriageError;
  } else if (firstLocationError) {
    reason = firstLocationError;
  } else if (firstReproReason) {
    reason = firstReproReason;
  } else if (sawAwaitingTriage) {
    reason = 'awaiting_independent_triage';
  }

  const passed = locationsPassed && reprosPassed && triagePassed;
  const allFindingsHaveId =
    results.length === validation.findings.length &&
    results.every((entry) => typeof entry?.findingId === 'string' && SHA256_HEX_RE.test(entry.findingId));
  const dedupedStore =
    storeVerified &&
    summary.locationFailed === 0 &&
    (validation.findings.length === 0 || allFindingsHaveId);

  return makeAnchorVerdict({
    passed,
    reason,
    assertions: [
      {
        name: 'schema_valid',
        passed: true,
        detail: `${summary.total} finding(s) validated`,
      },
      {
        name: 'locations_verified',
        passed: locationsPassed,
        detail: locationsPassed
          ? `${summary.total} location(s) verified inside repoRoot`
          : `${summary.locationFailed} location(s) failed verification`,
      },
      {
        name: 'repros_verified',
        passed: reprosPassed,
        detail: reprosPassed
          ? `${summary.verified} repro(s) passed`
          : `verified=${summary.verified}, unverified=${summary.unverified}, timeout=${summary.reproTimeout}, unsafe=${summary.reproUnsafe}`,
      },
      {
        name: 'triage_independent',
        passed: triagePassed,
        detail: !enforceTriage
          ? 'triage_enforcement_skipped'
          : firstTriageError
            ? `rejected: ${firstTriageError}`
            : sawAwaitingTriage
              ? `${summary.awaitingIndependentTriage} finding(s) awaiting_independent_triage`
              : `${summary.triaged} finding(s) independently triaged`,
      },
    ],
    findings: results,
    errors,
    summary,
    storeVerified,
    dedupedStore,
  });
}
