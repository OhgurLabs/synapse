/**
 * Restart-Safe Handoff & Detached Worktree Salvage (v0.2.1-E1).
 *
 * Responsibilities:
 *  - Atomically persist, read, and clear `.synapse/restart-handoff.json`
 *    (tmp file in same directory + fsync + rename) capturing interrupted
 *    executing/claimed subtasks, planning tasks, active loop runs, and
 *    `interruptedAt`.
 *  - Salvage settled git worktrees in parallel using a detached temporary
 *    `GIT_INDEX_FILE` + `GIT_OPTIONAL_LOCKS=0` + plumbing (`read-tree`,
 *    `update-index`, `write-tree`, `commit-tree`, `update-ref`) so the live
 *    worktree index and checked-out branch are NEVER mutated.
 *  - Strictly skip worktrees where `settled !== true` (e.g., D-state or
 *    unverified cgroups), recording `status: 'retained_unsettled'` without
 *    touching them.
 *  - Reuse `findProtectedVaultPaths` from `git-worktrees.js` plus an expanded
 *    secret/build denylist and a 5 MiB per-file cap (invariants A08, A11, A12).
 *  - Pin salvaged commits under `refs/synapse/salvage/<taskId>/<subtaskId>/<attemptId>`.
 */

import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, resolve as pathResolve } from 'path';
import config from '../config.js';
import { createLogger } from '../logger.js';
import { assertNotRuntimeTree, isGitRepo } from './git-branches.js';
import {
  assertConfinedWorktreePath,
  findProtectedVaultPaths,
} from './git-worktrees.js';

const log = createLogger('restart-handoff');

export const RESTART_HANDOFF_FILENAME = 'restart-handoff.json';
export const RESTART_HANDOFF_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_SALVAGE_CONCURRENCY = 4;
export const DEFAULT_GIT_TIMEOUT_MS = 10000;
export const DEFAULT_SALVAGE_TOTAL_BUDGET_MS = 8000;
export const SALVAGE_REF_PREFIX = 'refs/synapse/salvage';

const FULL_SHA_RE = /^[0-9a-f]{40,64}$/;

/**
 * Expanded secret denylist:
 *  - `.env`, `.env.*`, `.env*`
 *  - `auth.json`
 *  - `credentials`, `.credentials`, `credentials.*`, `credentials/**`
 *  - `*.pem`, `*.key`, `*.p12`, `*.pfx`
 */
const SALVAGE_SECRET_RE = /(?:^|\/)(?:\.env[^/]*|auth\.json|\.?credentials[^/]*(?:\/|$)|[^/]*\.(?:pem|key|p12|pfx))$/i;
const SALVAGE_SECRET_DIR_RE = /(?:^|\/)\.?credentials[^/]*(?:\/|$)/i;

/**
 * Build/dependency artifact directories excluded from salvage commits.
 */
const SALVAGE_BUILD_DIR_RE = /(?:^|\/)(?:node_modules|dist|build)(?:\/|$)/i;

function normalizeRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

function sanitizeRefToken(val, maxLen = 64) {
  let token = String(val || 'unknown')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .replace(/\.lock$/i, '_lock')
    .slice(0, maxLen);
  token = token.replace(/^[.-]+|[.-]+$/g, '').replace(/\.lock$/i, '_lock');
  return token || 'unknown';
}

function sanitizeRefTokenStrict(val, label, maxLen = 64) {
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`buildSalvageRef requires a non-empty ${label}`);
  }
  let token = val.trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .replace(/\.lock$/i, '_lock')
    .slice(0, maxLen);
  token = token.replace(/^[.-]+|[.-]+$/g, '').replace(/\.lock$/i, '_lock');
  if (!token) {
    throw new Error(`buildSalvageRef ${label} produces an empty ref segment`);
  }
  return token;
}

export function buildSalvageRef(taskId, subtaskId, attemptId) {
  const safeTask = sanitizeRefTokenStrict(taskId, 'taskId', 64);
  const safeSub = sanitizeRefTokenStrict(subtaskId, 'subtaskId', 64);
  const safeAtt = sanitizeRefTokenStrict(attemptId, 'attemptId', 64);
  return `${SALVAGE_REF_PREFIX}/${safeTask}/${safeSub}/${safeAtt}`;
}

/**
 * Classify a relative worktree path against protected vault paths and the
 * expanded secret/build denylist.
 *
 * Returns `'vault' | 'secret' | 'build' | null`.
 */
export function classifySalvagePath(rawPath) {
  const rel = normalizeRelPath(rawPath);
  if (!rel) return null;
  if (findProtectedVaultPaths([rel]).length > 0) return 'vault';
  if (SALVAGE_BUILD_DIR_RE.test(rel)) return 'build';
  if (SALVAGE_SECRET_DIR_RE.test(rel) || SALVAGE_SECRET_RE.test(rel)) return 'secret';
  return null;
}

export function getRestartHandoffPath(baseDir) {
  return join(baseDir, '.synapse', RESTART_HANDOFF_FILENAME);
}

/**
 * Atomically write `.synapse/restart-handoff.json` via same-directory temp file,
 * fsync, and rename.
 */
export function writeRestartHandoff(baseDir, handoff = {}) {
  if (!baseDir || typeof baseDir !== 'string') {
    throw new Error('writeRestartHandoff requires a valid baseDir string');
  }
  const synapseDir = join(baseDir, '.synapse');
  mkdirSync(synapseDir, { recursive: true });
  const targetPath = join(synapseDir, RESTART_HANDOFF_FILENAME);
  const tmpName = `.${RESTART_HANDOFF_FILENAME}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  const tmpPath = join(synapseDir, tmpName);

  const payload = {
    ...(handoff && typeof handoff === 'object' ? handoff : {}),
    schemaVersion: RESTART_HANDOFF_SCHEMA_VERSION,
    interruptedAt: handoff?.interruptedAt || new Date().toISOString(),
    subtasks: Array.isArray(handoff?.subtasks) ? handoff.subtasks : [],
    planningTasks: Array.isArray(handoff?.planningTasks) ? handoff.planningTasks : [],
    activeLoopRuns: Array.isArray(handoff?.activeLoopRuns) ? handoff.activeLoopRuns : [],
  };

  const json = `${JSON.stringify(payload, null, 2)}\n`;
  const buf = Buffer.from(json, 'utf8');
  let fd = null;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }

  return { path: targetPath, handoff: payload };
}

/**
 * Read `.synapse/restart-handoff.json`. Returns `null` if missing or corrupt.
 */
export function readRestartHandoff(baseDir) {
  if (!baseDir || typeof baseDir !== 'string') return null;
  const targetPath = getRestartHandoffPath(baseDir);
  let raw;
  try {
    raw = readFileSync(targetPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    log.warn('Failed to read restart handoff file', { targetPath, error: err.message });
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log.warn('Ignoring malformed restart handoff payload (expected object)', { targetPath });
      return null;
    }
    return {
      ...parsed,
      schemaVersion: parsed.schemaVersion ?? RESTART_HANDOFF_SCHEMA_VERSION,
      interruptedAt: parsed.interruptedAt || null,
      subtasks: Array.isArray(parsed.subtasks) ? parsed.subtasks : [],
      planningTasks: Array.isArray(parsed.planningTasks) ? parsed.planningTasks : [],
      activeLoopRuns: Array.isArray(parsed.activeLoopRuns) ? parsed.activeLoopRuns : [],
    };
  } catch (err) {
    log.warn('Ignoring corrupt restart handoff JSON', { targetPath, error: err.message });
    return null;
  }
}

/**
 * Remove `.synapse/restart-handoff.json`. Returns `true` if removed, `false` if absent.
 */
export function clearRestartHandoff(baseDir) {
  if (!baseDir || typeof baseDir !== 'string') return false;
  const targetPath = getRestartHandoffPath(baseDir);
  try {
    unlinkSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function runGitAsync(cwd, args, { env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, input = null } = {}) {
  return new Promise((resolve, reject) => {
    const fullArgs = [
      '--no-replace-objects',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'commit.gpgsign=false',
      ...args,
    ];
    const child = execFile(
      'git',
      fullArgs,
      {
        cwd,
        env,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || '').trim();
          if (detail) err.message = `${err.message}\nstderr: ${detail}`;
          reject(err);
          return;
        }
        resolve(args.includes('-z') ? stdout : String(stdout || '').trim());
      }
    );
    if (input !== null && child.stdin) {
      child.stdin.on('error', () => { /* child may exit early */ });
      child.stdin.end(input);
    }
  });
}

function parseNulPaths(output) {
  if (!output) return [];
  return output
    .split('\0')
    .map(normalizeRelPath)
    .filter(Boolean);
}

function emptyResult(entry, status, error = null) {
  return {
    subtaskId: entry?.subtaskId ?? null,
    attemptId: entry?.attemptId ?? null,
    projectId: entry?.projectId ?? null,
    taskId: entry?.taskId ?? null,
    worktreePath: entry?.worktreePath ?? null,
    resumeBranch: null,
    sourceBranch: entry?.subtaskBranch ?? null,
    resumeHeadSha: null,
    resumeChangedFiles: [],
    status,
    blockedPaths: [],
    skippedOversize: [],
    error,
  };
}

function remainingMs(deadline, gitTimeoutMs) {
  if (!Number.isFinite(deadline)) return gitTimeoutMs;
  const left = deadline - Date.now();
  return Math.max(250, Math.min(gitTimeoutMs, left));
}

async function expandUntrackedCandidates(worktreePath, env, timeoutFn) {
  const topRaw = await runGitAsync(
    worktreePath,
    ['ls-files', '-z', '--others', '--exclude-standard', '--directory'],
    { env, timeoutMs: timeoutFn() }
  );
  const topEntries = parseNulPaths(topRaw);
  const candidates = [];
  const blockedDirs = [];

  for (const entry of topEntries) {
    if (entry.endsWith('/')) {
      if (classifySalvagePath(entry)) {
        blockedDirs.push(entry);
        continue;
      }
      const nestedRaw = await runGitAsync(
        worktreePath,
        ['ls-files', '-z', '--others', '--exclude-standard', '--', entry],
        { env, timeoutMs: timeoutFn() }
      );
      candidates.push(...parseNulPaths(nestedRaw));
    } else {
      candidates.push(entry);
    }
  }
  return { candidates, blockedDirs };
}

/**
 * Salvage a single worktree using a detached temporary `GIT_INDEX_FILE`.
 * Strictly refuses to touch any worktree where `entry.settled !== true`.
 */
export async function salvageSingleWorktree(entry = {}, options = {}) {
  if (entry?.settled !== true) {
    return emptyResult(entry, 'retained_unsettled');
  }

  const maxFileBytes = Number.isFinite(options.maxFileBytes) && options.maxFileBytes >= 0
    ? options.maxFileBytes
    : DEFAULT_MAX_FILE_BYTES;
  const gitTimeoutMs = Number.isFinite(options.gitTimeoutMs) && options.gitTimeoutMs > 0
    ? options.gitTimeoutMs
    : DEFAULT_GIT_TIMEOUT_MS;
  const deadline = Number.isFinite(options.deadline) ? options.deadline : Infinity;
  const timeoutFn = () => remainingMs(deadline, gitTimeoutMs);

  const {
    projectDir,
    worktreePath,
    taskId,
    subtaskId,
    attemptId,
    subtaskBranch = null,
    baseSha = null,
  } = entry;

  if (!projectDir || !worktreePath || !existsSync(worktreePath)) {
    return emptyResult(entry, 'missing', 'worktree_missing');
  }

  try {
    const dirName = entry.worktreeDirName
      || entry.dirName
      || options.dirName
      || config.worktrees?.dirName
      || '.synapse-worktrees';
    assertNotRuntimeTree(projectDir, 'salvageWorktree');
    assertNotRuntimeTree(worktreePath, 'salvageWorktree');
    assertConfinedWorktreePath(projectDir, worktreePath, dirName);
  } catch (err) {
    return emptyResult(entry, 'error', err.message);
  }

  if (!isGitRepo(projectDir) || !isGitRepo(worktreePath)) {
    return emptyResult(entry, 'missing', 'not_a_git_repo');
  }

  const effectiveAttemptId = (typeof attemptId === 'string' && attemptId.trim()) ? attemptId : 'unknown';
  let salvageRef;
  try {
    salvageRef = buildSalvageRef(taskId, subtaskId, effectiveAttemptId);
  } catch (err) {
    return emptyResult(entry, 'error', err.message);
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'synapse-salvage-'));
  const tmpIndexPath = join(tmpDir, 'index');
  const readOnlyEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
  };
  const detachedEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_INDEX_FILE: tmpIndexPath,
  };

  try {
    const headSha = await runGitAsync(worktreePath, ['rev-parse', '--verify', 'HEAD'], {
      env: readOnlyEnv,
      timeoutMs: timeoutFn(),
    });
    if (!FULL_SHA_RE.test(headSha)) {
      return emptyResult(entry, 'error', 'invalid_head_sha');
    }

    let actualBranch = null;
    try {
      const sym = await runGitAsync(worktreePath, ['symbolic-ref', '--short', 'HEAD'], {
        env: readOnlyEnv,
        timeoutMs: timeoutFn(),
      });
      if (sym) actualBranch = sym;
    } catch {
      actualBranch = null;
    }
    const sourceBranch = actualBranch || subtaskBranch || null;

    // Inspect committed work ahead of baseSha (if baseSha is valid and different).
    let hasAheadCommits = false;
    let committedChangedFiles = [];
    if (baseSha && FULL_SHA_RE.test(baseSha) && baseSha !== headSha) {
      try {
        const countRaw = await runGitAsync(
          worktreePath,
          ['rev-list', '--count', `${baseSha}..${headSha}`],
          { env: readOnlyEnv, timeoutMs: timeoutFn() }
        );
        const aheadCount = Number(countRaw);
        if (Number.isSafeInteger(aheadCount) && aheadCount > 0) {
          hasAheadCommits = true;
          const diffRaw = await runGitAsync(
            worktreePath,
            ['diff', '--no-renames', '--name-only', '-z', baseSha, headSha],
            { env: readOnlyEnv, timeoutMs: timeoutFn() }
          );
          committedChangedFiles = parseNulPaths(diffRaw);
        }
      } catch {
        hasAheadCommits = false;
      }
    }

    // Collect tracked changes relative to HEAD without locking/refreshing the live index.
    const trackedDiffRaw = await runGitAsync(
      worktreePath,
      ['diff', '--no-renames', '--name-only', '-z', 'HEAD'],
      { env: readOnlyEnv, timeoutMs: timeoutFn() }
    );
    const trackedChanged = parseNulPaths(trackedDiffRaw);
    const { candidates: untrackedFiles, blockedDirs } = await expandUntrackedCandidates(
      worktreePath,
      readOnlyEnv,
      timeoutFn
    );

    const allDirty = [...new Set([...trackedChanged, ...untrackedFiles])];
    const blockedSet = new Set(blockedDirs);
    const oversizeSet = new Set();
    const toAdd = [];
    const toRemove = [];
    const trackedChangedSet = new Set(trackedChanged);

    for (const rel of allDirty) {
      if (classifySalvagePath(rel)) {
        blockedSet.add(rel);
        continue;
      }
      const absPath = pathResolve(worktreePath, rel);
      let stat;
      try {
        stat = lstatSync(absPath);
      } catch (err) {
        if (err?.code === 'ENOENT' && trackedChangedSet.has(rel)) {
          toRemove.push(rel);
        }
        continue;
      }
      if (stat.isDirectory()) {
        // Nested git repo/submodule directory; skip rather than failing update-index.
        continue;
      }
      if (stat.isFile() && stat.size > maxFileBytes) {
        oversizeSet.add(rel);
        continue;
      }
      if (stat.isFile() || stat.isSymbolicLink()) {
        toAdd.push(rel);
      }
    }

    const blockedPaths = [...blockedSet].sort();
    const skippedOversize = [...oversizeSet].sort();

    let salvageCommitSha = null;
    let dirtyChangedFiles = [];

    if (toAdd.length > 0 || toRemove.length > 0) {
      await runGitAsync(worktreePath, ['read-tree', headSha], {
        env: detachedEnv,
        timeoutMs: timeoutFn(),
      });

      const stdinPaths = [...toAdd, ...toRemove].join('\0') + '\0';
      await runGitAsync(
        worktreePath,
        ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'],
        { env: detachedEnv, timeoutMs: timeoutFn(), input: stdinPaths }
      );

      const treeSha = await runGitAsync(worktreePath, ['write-tree'], {
        env: detachedEnv,
        timeoutMs: timeoutFn(),
      });
      const headTreeSha = await runGitAsync(worktreePath, ['rev-parse', `${headSha}^{tree}`], {
        env: detachedEnv,
        timeoutMs: timeoutFn(),
      });

      if (treeSha !== headTreeSha) {
        const msg = `chore(salvage): restart handoff WIP (${sanitizeRefToken(taskId, 48)}/${sanitizeRefToken(subtaskId, 48)}/${sanitizeRefToken(effectiveAttemptId, 48)})`;
        salvageCommitSha = await runGitAsync(
          worktreePath,
          [
            '-c', 'user.name=Synapse Salvage',
            '-c', 'user.email=salvage@synapse.local',
            'commit-tree', treeSha, '-p', headSha, '-m', msg,
          ],
          { env: detachedEnv, timeoutMs: timeoutFn() }
        );
        dirtyChangedFiles = [...toAdd, ...toRemove];
      }
    }

    const targetSha = salvageCommitSha || (hasAheadCommits ? headSha : null);
    if (!targetSha) {
      const status = (blockedPaths.length > 0 || skippedOversize.length > 0)
        ? 'blocked_only'
        : 'clean';
      return {
        subtaskId: subtaskId ?? null,
        attemptId: attemptId ?? null,
        projectId: entry.projectId ?? null,
        taskId: entry.taskId ?? null,
        worktreePath,
        resumeBranch: null,
        sourceBranch,
        resumeHeadSha: status === 'clean' ? headSha : null,
        resumeChangedFiles: [],
        status,
        blockedPaths,
        skippedOversize,
        error: null,
      };
    }

    await runGitAsync(
      projectDir,
      ['update-ref', '-m', 'synapse restart-handoff salvage', salvageRef, targetSha],
      { env: readOnlyEnv, timeoutMs: timeoutFn() }
    );
    const verifiedSha = await runGitAsync(
      projectDir,
      ['show-ref', '--verify', '--hash', salvageRef],
      { env: readOnlyEnv, timeoutMs: timeoutFn() }
    );
    if (verifiedSha !== targetSha) {
      return {
        ...emptyResult(entry, 'error', 'salvage_ref_verify_failed'),
        sourceBranch,
        blockedPaths,
        skippedOversize,
      };
    }

    const resumeChangedFiles = [...new Set([...committedChangedFiles, ...dirtyChangedFiles])].sort();
    return {
      subtaskId: subtaskId ?? null,
      attemptId: attemptId ?? null,
      projectId: entry.projectId ?? null,
      taskId: entry.taskId ?? null,
      worktreePath,
      resumeBranch: salvageRef,
      sourceBranch,
      resumeHeadSha: targetSha,
      resumeChangedFiles,
      status: 'salvaged',
      blockedPaths,
      skippedOversize,
      error: null,
    };
  } catch (err) {
    log.warn('Detached worktree salvage failed', {
      projectDir,
      worktreePath,
      subtaskId,
      attemptId,
      error: err.message,
    });
    return emptyResult(entry, 'error', err.message);
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * Salvage multiple worktrees in parallel with bounded concurrency and a total
 * time budget. Entries with `settled !== true` are immediately returned as
 * `status: 'retained_unsettled'` without touching the worktree.
 */
export async function salvageWorktrees(entries = [], options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];

  const concurrency = Math.max(1, Number(options.concurrency) || DEFAULT_SALVAGE_CONCURRENCY);
  const totalBudgetMs = Number.isFinite(options.totalBudgetMs) && options.totalBudgetMs > 0
    ? options.totalBudgetMs
    : DEFAULT_SALVAGE_TOTAL_BUDGET_MS;
  const deadline = Date.now() + totalBudgetMs;

  const results = new Array(entries.length);
  const settledIndices = [];

  for (let i = 0; i < entries.length; i++) {
    if (entries[i]?.settled !== true) {
      results[i] = emptyResult(entries[i], 'retained_unsettled');
    } else {
      settledIndices.push(i);
    }
  }

  let cursor = 0;
  async function worker() {
    while (true) {
      const slot = cursor++;
      if (slot >= settledIndices.length) return;
      const idx = settledIndices[slot];
      const entry = entries[idx];
      if (Date.now() >= deadline) {
        results[idx] = emptyResult(entry, 'error', 'salvage_budget_exceeded');
        continue;
      }
      results[idx] = await salvageSingleWorktree(entry, {
        ...options,
        deadline,
      });
    }
  }

  const workerCount = Math.min(concurrency, settledIndices.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
