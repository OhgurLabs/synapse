import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'fs';
import { join, dirname, resolve as pathResolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from '../logger.js';
import {
  validateGitRemote,
  validateRemoteName,
  validateAllowedWorkingDir,
  rootsFromEnv,
  GitRemoteError,
  isSafeBranchRef,
  assertSafeBranchRef,
} from './git-remotes.js';

const log = createLogger('git-branches');

// ── Runtime-tree guardrail ───────────────────────────────────────────────────
// The orchestrator RUNTIME tree must never be branch-switched by the campaign
// machinery. Branch switches change the source under the running process
// and can prevent it from restarting. Self-hosting projects must set
// projectDir to a separate clone so campaigns can work safely.
const RUNTIME_ROOT = (() => {
  try {
    const moduleRoot = pathResolve(dirname(fileURLToPath(import.meta.url)), '../..');
    return realpathSync(process.env.SYNAPSE_ROOT_DIR || moduleRoot);
  } catch { return null; }
})();

export function assertNotRuntimeTree(projectDir, op) {
  if (!RUNTIME_ROOT || !projectDir) return;
  let real;
  try { real = realpathSync(projectDir); } catch { return; } // missing dir: other guards handle
  if (real === RUNTIME_ROOT) {
    throw new Error(
      `Refusing to ${op} on the orchestrator runtime tree (${real}). A self-hosting ` +
      `project's projectDir must be a separate clone, outside the ` +
      `runtime dir — branch-switching it crash-loops the orchestrator. Fix projectDir ` +
      `in .synapse/projects/<id>/config.json.`
    );
  }
}

/** @type {Map<string, Promise<any>>} per-repo async integration mutex */
const repoIntegrationLocks = new Map();

function realpathOrResolve(p) {
  try {
    return realpathSync(p);
  } catch {
    return pathResolve(String(p || ''));
  }
}

function normalizeRepoKey(projectDir) {
  return realpathOrResolve(projectDir);
}

/**
 * Run `fn` under a per-repository async mutex so concurrent subtask integrations,
 * campaign merges, PR merges, and orphan worktree pruning never interleave git
 * index/HEAD mutations.
 */
export async function withRepoIntegrationLock(projectDir, fn) {
  const key = normalizeRepoKey(projectDir);
  const prev = repoIntegrationLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chain = prev.then(() => current, () => current);
  repoIntegrationLocks.set(key, chain);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (repoIntegrationLocks.get(key) === chain) {
      repoIntegrationLocks.delete(key);
    }
  }
}

export function isRepoIntegrationBusy(projectDir) {
  return Boolean(projectDir && repoIntegrationLocks.has(normalizeRepoKey(projectDir)));
}

const PROTECTED_BRANCHES = new Set(['main', 'master']);
const BRANCH_PREFIX = 'synapse/campaign-';
const DEFAULT_REPO_CONFIG = Object.freeze({ mode: 'local', autoInit: false, branch: 'main' });

// Per-projectDir "we already warned about mode:none" set so we don't log on
// every heartbeat — operator gets one info-level message per project and
// then the runtime stays quiet.
const noneModeNoticed = new Set();

const HARDENED_GIT_CONFIG = ['-c', 'protocol.ext.allow=never', '-c', 'protocol.fd.allow=never', '-c', 'core.fsmonitor='];

function runGit(cwd, args, timeoutMs = 10000, env = undefined) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      ...(env ? { env } : {}),
    }).trim();
  } catch (err) {
    // execFileSync throws an Error whose .message is just the command string
    // ("Command failed: git checkout X") and stashes git's actual stderr on
    // .stderr. Catch sites in this file log err.message and lose the real
    // reason — which made debugging the "Failed to checkout branch" cluster
    // on 2026-06-04 require manual git invocations. Append stderr to message
    // so every catch site surfaces the actual git output by default.
    const stderr = (err.stderr || '').toString().trim();
    if (stderr) err.message = `${err.message}\nstderr: ${stderr}`;
    throw err;
  }
}

// Remote configure/fetch/push. Never shell:true. `-c` flags and `--` stop
// ext:: transport helpers and option injection even if a caller bypasses
// validateGitRemote. stderr is scrubbed so a credential URL cannot leak.
function runGitHardened(cwd, args, timeoutMs = 10000) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  try {
    return runGit(cwd, [...HARDENED_GIT_CONFIG, ...args], timeoutMs, env);
  } catch (err) {
    err.message = String(err.message || '').replace(/\/\/[^/\s]*:[^@\s]*@/g, '//***@');
    throw err;
  }
}

function publicGitError(err) {
  return String(err?.message || 'git command failed').replace(/\/\/[^/\s]*:[^@\s]*@/g, '//***@').split('\n').slice(-3).join(' | ');
}

// Like runGit but returns the process exit code instead of throwing — for
// commands whose EXIT CODE is the signal (e.g. `git diff --cached --quiet`,
// which exits 1 to mean "staged changes exist"). runGit's execFileSync would
// treat that non-zero exit as a thrown error.
function gitExitCode(cwd, args, timeoutMs = 10000) {
  try {
    execFileSync('git', args, { cwd, stdio: 'ignore', timeout: timeoutMs });
    return 0;
  } catch (err) {
    return typeof err.status === 'number' ? err.status : 1;
  }
}

// Stage all changes and commit — but ONLY if `git add -A` actually staged
// something. A dirty submodule or nested-worktree gitlink is reported by
// `git status` (Y column = M) yet CANNOT be staged by `git add -A`, so an
// unconditional `git commit` fails with "nothing to commit" (exit 1, empty
// stderr) and can repeatedly block campaign-branch creation.
//
// The robust test is `git diff --cached --quiet` (index vs HEAD): exit 0 ⇒
// nothing staged ⇒ skip the commit. A `git status --porcelain` non-empty
// check is NOT sufficient here — the dirty submodule keeps the tree dirty
// (Y=M) even when nothing is staged (X=space), so it would still fire the
// doomed commit. Returns true iff a commit was made.
// Tracked-file removals the pre-branch auto-commit would record if it ran.
//
// The two shapes are complementary, and a guard that checks only one leaves the
// other open:
//   - `staged`   -- already removed from the index (e.g. `git rm`). Invisible to
//                   `ls-files --deleted`, because the index no longer lists it.
//   - `worktree` -- still in the index but missing from the working tree. This is
//                   the incident shape: exactly what `git add -A` would stage.
export function pendingTrackedRemovals(projectDir) {
  const collect = (args) => {
    try {
      return runGit(projectDir, args).split('\n').map((line) => line.trim()).filter(Boolean);
    } catch {
      // No HEAD yet (freshly initialised repo) or no index: nothing to refuse.
      return [];
    }
  };
  return {
    staged: collect(['diff', '--cached', '--name-only', '--diff-filter=D']),
    worktree: collect(['ls-files', '--deleted']),
  };
}

// DELETION GUARD (2026-08-20). `git add -A` stages DELETIONS as readily as edits,
// so whenever a tracked file was transiently absent this step committed its
// removal onto the protected trunk. The audit of the 37 main-only auto-commits
// attributes 50 real source-path deletions to it, including
// src/orchestrator/test/test-helpers.js, whose loss also took
// tenant-auth-security.test.js down with it.
//
// Both callers exist to clear a tree whose TRACKED FILES ARE MODIFIED -- that is
// what makes `git checkout` refuse. Removals were always collateral, never the
// point. The guard therefore FAILS CLOSED: it refuses the step rather than
// silently proceeding, so the caller returns null/false with HEAD unmoved and
// lifecycle's existing "campaign branch unavailable" path blocks the subtask.
// A blocked dispatch is recoverable; a deletion committed to trunk is not.
//
// Any already-staged removal is unstaged first, so a later code path that
// reaches a `git commit` cannot land the very removal just refused.
//
// The happy path is deliberately unchanged: with no pending removals this runs
// the original `git add -A` verbatim, preserving the dirty-submodule/gitlink
// behaviour documented above.
//
// Escape hatch: SYNAPSE_ALLOW_DESTRUCTIVE_AUTO_COMMIT=true restores the old
// behaviour. Guarded by git-branches-prebranch-nondestructive.test.js.
// SQLite database/WAL/SHM runtime files must never be staged by the
// pre-branch auto-commit, even when a repository lacks a .gitignore.
const SQLITE_RUNTIME_PATHSPEC_EXCLUDES = Object.freeze([
  ':!*.sqlite*',
]);

function commitAllIfStaged(projectDir, message) {
  if (process.env.SYNAPSE_ALLOW_DESTRUCTIVE_AUTO_COMMIT !== 'true') {
    const { staged, worktree } = pendingTrackedRemovals(projectDir);
    const removals = [...new Set([...staged, ...worktree])];
    if (removals.length > 0) {
      if (staged.length > 0) {
        // Restore the index entries from HEAD so nothing is left staged for
        // removal; the working tree is left exactly as the agent left it.
        runGit(projectDir, ['reset', '-q', 'HEAD', '--', ...staged]);
      }
      log.error('Refusing pre-branch auto-commit: it would record the removal of tracked files', {
        projectDir, paths: removals,
      });
      throw new Error(
        'Refusing pre-branch auto-commit: it would record the removal of tracked file(s) '
        + `from the protected branch: ${removals.join(', ')}. Restore them `
        + '(git checkout -- <path>) or commit the removal deliberately, then retry. '
        + 'Override with SYNAPSE_ALLOW_DESTRUCTIVE_AUTO_COMMIT=true.',
      );
    }
  }
  runGit(projectDir, ['add', '-A', '--', '.', ...SQLITE_RUNTIME_PATHSPEC_EXCLUDES]);
  if (gitExitCode(projectDir, ['diff', '--cached', '--quiet']) !== 0) {
    runGit(projectDir, ['commit', '-m', message]);
    return true;
  }
  return false;
}

function resolveRepoConfig(repoConfig) {
  if (!repoConfig || typeof repoConfig !== 'object') return DEFAULT_REPO_CONFIG;
  return {
    mode: repoConfig.mode || DEFAULT_REPO_CONFIG.mode,
    autoInit: repoConfig.autoInit !== false ? !!repoConfig.autoInit : false,
    branch: isSafeBranchRef(repoConfig.branch) ? repoConfig.branch : DEFAULT_REPO_CONFIG.branch,
    remote: repoConfig.remote || null,
    remoteName: repoConfig.remoteName || 'origin',
    syncFromOrigin: repoConfig.syncFromOrigin !== false,
    workingDir: typeof repoConfig.workingDir === 'string' && repoConfig.workingDir.trim()
      ? repoConfig.workingDir.trim()
      : null,
    selfModifying: repoConfig.selfModifying === true,
  };
}

/**
 * True iff `projectDir` is the root of a git repo (top-level `.git`).
 * Cheap, no subprocess.
 */
export function isGitRepo(projectDir) {
  if (!projectDir) return false;
  try {
    return existsSync(join(projectDir, '.git'));
  } catch {
    return false;
  }
}

/**
 * Initialize a fresh git repo at `projectDir` and make an initial commit so
 * subsequent `git checkout -b` calls have a HEAD to fork from. Idempotent —
 * if the dir is already a git repo, returns true without changes.
 *
 * Used for repoConfig.mode='local' (and 'github') with autoInit=true. Always
 * commits with a synapse-attributed author so operator's normal git identity
 * is preserved when they take over later.
 */
/**
 * Ensure `<gitCommonDir>/info/exclude` ignores local Synapse runtime artifacts
 * (worktree dir and Python bytecode caches) without mutating any tracked `.gitignore`.
 */
export function ensureLocalInfoExcludes(projectDir, { dirName = '.synapse-worktrees', patterns = [] } = {}) {
  try {
    const commonDirRaw = runGit(projectDir, ['rev-parse', '--git-common-dir']);
    const commonDir = pathResolve(projectDir, commonDirRaw);
    const infoDir = join(commonDir, 'info');
    mkdirSync(infoDir, { recursive: true });
    const excludePath = join(infoDir, 'exclude');
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    const present = new Set(existing.split('\n').map(line => line.trim()).filter(Boolean));
    const additions = [];
    const entry = `/${dirName}/`;
    const entryNoSlash = `${dirName}/`;
    if (dirName && !present.has(entry) && !present.has(entryNoSlash) && !present.has(dirName)) {
      additions.push(entry);
    }
    if (!present.has('__pycache__/') && !present.has('/__pycache__/') && !present.has('__pycache__')) {
      additions.push('__pycache__/');
    }
    for (const pattern of patterns) {
      if (pattern && !present.has(pattern)) additions.push(pattern);
    }
    if (additions.length > 0) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      writeFileSync(excludePath, `${existing}${prefix}${additions.join('\n')}\n`, 'utf8');
    }
  } catch (err) {
    log.debug('Could not update .git/info/exclude (non-fatal)', {
      projectDir, error: err.message,
    });
  }
}

export function ensureRepoInitialized(projectDir, { branch = 'main' } = {}) {
  if (!projectDir) return false;
  if (!isSafeBranchRef(branch)) {
    log.error('Refusing auto-init: branch ref is not allowed', { projectDir });
    return false;
  }
  if (isGitRepo(projectDir)) return true;
  try {
    runGit(projectDir, ['init', '-b', branch]);
    // Configure a synapse-attributed author so the operator's `git config
    // --global user.*` (if any) doesn't pollute commits; if they want their
    // identity on these commits later, they can amend or set per-repo.
    try {
      runGit(projectDir, ['config', 'user.email', 'synapse@localhost']);
      runGit(projectDir, ['config', 'user.name', 'Synapse']);
    } catch { /* not fatal — global may already cover it */ }
    // Keep .synapse-worktrees/ and __pycache__/ out of git status without
    // mutating any tracked .gitignore file.
    ensureLocalInfoExcludes(projectDir);

    // Write a sensible .gitignore BEFORE the initial commit. Without this,
    // the later `git add -A` (e.g. "auto-commit before campaign branch")
    // slurps .synapse/ runtime state into git, which then trips the
    // runtime-state-tracking guardrail on every agent dispatch. Concrete
    // ignore list mirrors the dev-repo's expectations: anything under
    // .synapse/ is operator-private runtime state.
    const gitignorePath = join(projectDir, '.gitignore');
    if (!existsSync(gitignorePath)) {
      const lines = [
        '# Synapse runtime state — never commit',
        '.synapse/',
        '',
        '# Common',
        'node_modules/',
        '*.log',
        '*.log.*',
        '*.tmp',
        '*.bak',
        '*.bak.*',
        '.DS_Store',
        '',
        '# SQLite artifacts — test runs regenerate these constantly; tracking',
        '# them inflates every broad commit past the agent commit guard',
        'test-db/',
        '*.db',
        '*.db-shm',
        '*.db-wal',
        '*.sqlite',
        '*.sqlite-shm',
        '*.sqlite-wal',
        '*.err',
        '',
      ].join('\n');
      try {
        writeFileSync(gitignorePath, lines);
      } catch (gErr) {
        log.warn('Failed to write .gitignore (continuing)', { projectDir, error: gErr.message });
      }
    }
    // Stage + commit the .gitignore so it's part of the very first commit
    // (so even the campaign branch base sees it).
    try {
      runGit(projectDir, ['add', '.gitignore']);
    } catch { /* no-op if already committed somewhere */ }
    runGit(projectDir, ['commit', '--allow-empty', '-m', 'synapse: initial commit (auto-init with .gitignore)']);
    log.info('Auto-initialized git repo', { projectDir, branch });
    return true;
  } catch (err) {
    log.error('Failed to auto-init git repo', { projectDir, error: err.message });
    return false;
  }
}

export function campaignBranchName(campaignId) {
  return `${BRANCH_PREFIX}${campaignId}`;
}

export function getCurrentBranch(projectDir) {
  try {
    return runGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  } catch {
    return null;
  }
}

export function isProtectedBranch(branchName) {
  return PROTECTED_BRANCHES.has(branchName);
}

export function branchExists(projectDir, branchName) {
  try {
    runGit(projectDir, ['rev-parse', '--verify', branchName]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The commit `ref` points at in the project's working tree, or null when there is no such commit
 * (no repository, a missing branch, a refused working directory). Read-only.
 */
export function resolveCommitSha(projectDir, cfg, ref) {
  if (!projectDir || !isSafeBranchRef(ref)) return null;
  try {
    const sha = runGit(resolveGitWorkDir(projectDir, cfg, 'resolve a commit'), ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Create a per-campaign git branch in `projectDir`. The `repoConfig` argument
 * (optional, defaults to mode='local' with no auto-init) controls behavior:
 *
 *   mode='none'   — skip silently, return null. Used by projects that don't
 *                   want any git operations (file-only sandboxes etc).
 *   mode='local'  — create the branch as usual. With autoInit=true, init the
 *                   repo first if projectDir isn't a git repo yet.
 *   mode='github' — same as local. Push happens elsewhere, behind the
 *                   SYNAPSE_ENABLE_GITHUB_PUSH flag.
 *   mode='git'    — same as local, plus ensure the validated remote and
 *                   sync from it. Push is behind SYNAPSE_ENABLE_GIT_PUSH.
 *
 * Returns the branch name on success, null on skip/failure.
 */
export function createCampaignBranch(projectDir, campaignId, repoConfig) {
  const cfg = resolveRepoConfig(repoConfig);
  const branchName = campaignBranchName(campaignId);

  if (cfg.mode === 'none') {
    const key = projectDir || '<unknown>';
    if (!noneModeNoticed.has(key)) {
      log.info('Skipping branch creation: repoConfig.mode is "none"', { projectDir });
      noneModeNoticed.add(key);
    }
    return null;
  }

  try {
    projectDir = resolveGitWorkDir(projectDir, cfg, 'create a campaign branch');
  } catch (err) {
    log.error('Refusing campaign branch: working directory rejected', {
      code: err.code || 'WORKING_DIR_NOT_ALLOWED', error: err.message,
    });
    return null;
  }

  // Auto-init when configured. Without this, mode=local on a non-git
  // projectDir falls through to "Cannot create branch — not a git repo"
  // and the campaign stalls behind the runtime guardrail.
  if (cfg.autoInit && !isGitRepo(projectDir)) {
    if (!ensureRepoInitialized(projectDir, { branch: cfg.branch })) {
      log.warn('Auto-init failed — falling back to no-branch behavior', { projectDir });
      return null;
    }
  }

  try {
    if (branchExists(projectDir, branchName)) {
      log.info('Campaign branch already exists', { branchName });
      return branchName;
    }
    const current = getCurrentBranch(projectDir);
    if (!current) {
      log.warn('Cannot create branch — not a git repo', { projectDir });
      return null;
    }

    // Two projects sharing one working tree: when project Bravo's campaign
    // arrives, the HEAD is whatever Alpha's last branch was. Always fork off
    // the configured base branch (default 'main') so a project's campaign
    // history is rooted in main, not in another project's WIP branch.
    const baseBranch = cfg.branch || 'main';
    if (current !== baseBranch && branchExists(projectDir, baseBranch)) {
      const status = runGit(projectDir, ['status', '--porcelain']);
      if (status && status.trim().length > 0 && PROTECTED_BRANCHES.has(current)) {
        log.warn('Working tree dirty on protected branch — committing before branching', {
          branch: current, projectDir,
        });
        commitAllIfStaged(projectDir, 'synapse: auto-commit before campaign branch');
      }
      // Move to the base before forking. If the tree is dirty on a non-
      // protected branch, git will refuse the checkout — let the existing
      // dirty-tree handling below (one more pass) commit and retry once.
      try {
        runGit(projectDir, ['checkout', baseBranch]);
      } catch {
        commitAllIfStaged(projectDir, 'synapse: auto-commit before campaign branch');
        runGit(projectDir, ['checkout', baseBranch]);
      }
    } else if (PROTECTED_BRANCHES.has(current)) {
      const status = runGit(projectDir, ['status', '--porcelain']);
      if (status && status.trim().length > 0) {
        log.warn('Working tree dirty on protected branch — committing before branching', {
          branch: current, projectDir,
        });
        commitAllIfStaged(projectDir, 'synapse: auto-commit before campaign branch');
      }
    }
    // Sync-in (2026-08-15): fast-forward the base branch from origin so the
    // campaign forks from CURRENT code. Only when the tree is clean and the
    // update is a pure fast-forward; anything else is logged, never forced.
    // mode=git configures <remoteName> first and fetches that remote; a
    // rejected remote skips sync rather than fetching a stale origin.
    if (cfg.syncFromOrigin) {
      const syncRemote = prepareGitModeRemote(projectDir, cfg);
      if (syncRemote) syncBaseFromOrigin(projectDir, baseBranch, syncRemote);
    }
    runGit(projectDir, ['checkout', '-b', branchName]);
    log.info('Created campaign branch', { branchName, fromBranch: baseBranch });
    return branchName;
  } catch (err) {
    log.error('Failed to create campaign branch', { branchName, error: err.message });
    return null;
  }
}

export function checkoutBranch(projectDir, branchName) {
  try {
    assertNotRuntimeTree(projectDir, `checkout branch ${branchName}`);
    const current = getCurrentBranch(projectDir);
    if (current === branchName) return true;
    // Mirror createCampaignBranch's dirty-tree handling — `git checkout` refuses
    // with "Your local changes would be overwritten" when tracked files are
    // modified. Agents legitimately modify tracked files mid-task and synapse's
    // checkout cadence can race that. Auto-commit the WIP first so the switch
    // succeeds; the committed state preserves agent work. Without this, the
    // failure cascades to lifecycle.js "Blocking subtask because campaign
    // branch is unavailable" and every dispatch into this project stalls until
    // an operator manually commits (observed 725×/12h on a busy test project
    // on 2026-06-04).
    const status = runGit(projectDir, ['status', '--porcelain']);
    if (status && status.trim().length > 0) {
      log.warn('Working tree dirty — committing before checkout', { branchName, projectDir });
      commitAllIfStaged(projectDir, 'synapse: auto-commit before campaign branch');
    }
    if (!branchExists(projectDir, branchName) && branchName.startsWith(BRANCH_PREFIX)) {
      log.info('Campaign branch does not exist on disk — creating on checkout', { branchName, projectDir });
      runGit(projectDir, ['checkout', '-b', branchName]);
    } else {
      runGit(projectDir, ['checkout', branchName]);
    }
    log.info('Checked out branch', { from: current, to: branchName });
    return true;
  } catch (err) {
    log.error('Failed to checkout branch', { branchName, error: err.message });
    return false;
  }
}

/**
 * Merge a campaign branch back into main. Honors repoConfig.mode — skips
 * for 'none', proceeds normally for 'local' and 'github'. When 'github' AND
 * SYNAPSE_ENABLE_GITHUB_PUSH=true, the merge result includes a push attempt
 * (currently a no-op stub — wire-up lands when the flag flips).
 */
/**
 * Commit specific paths on the CURRENTLY checked-out branch. Best-effort:
 * returns true on success (including "nothing to commit"), false if not a git
 * repo or the commit fails.
 *
 * Used by the UI agent-config save path (saveAgentsConfig). `.synapse/agents.json`
 * is a governance-protected file. NOTE (design updated post-2026-08-01):
 * agents.json itself is now MEMORY-AUTHORITATIVE — the integrity check
 * recognises the orchestrator's own writes by disk === serializeAgentsConfig()
 * and restores from memory (saveAgentsConfig), never via git. This commit
 * matters for the OTHER governance files and for history/audit: a committed
 * edit is recognised as legitimate via isPathCommittedClean (the git-revert
 * arm only applies to non-agents.json governance files), and an uncommitted
 * UI edit was the 2026-06-15 ship-blocker. Best-effort on non-git installs.
 *
 * Deliberately does NOT switch branches and does NOT call assertNotRuntimeTree:
 * committing a single file on the current branch never swaps the running
 * process's code (only branch-switching does), so it is safe on the runtime tree.
 * Restricts the commit to the given pathspec so unrelated agent WIP in the
 * working tree is not swept in.
 */
export function commitPaths(projectDir, paths, message) {
  try {
    if (!isGitRepo(projectDir)) return false;
    const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
    if (list.length === 0) return false;
    runGit(projectDir, ['add', '--', ...list]);
    // Nothing staged for these paths (content already == HEAD)? Success, no commit.
    const staged = runGit(projectDir, ['diff', '--cached', '--name-only', '--', ...list]);
    if (!staged || staged.trim().length === 0) return true;
    runGit(projectDir, ['commit', '-m', message || 'synapse: operator config update', '--', ...list]);
    log.info('Committed operator config change', { projectDir, paths: list });
    return true;
  } catch (err) {
    log.warn('commitPaths failed', { projectDir, error: err.message });
    return false;
  }
}

/**
 * True iff `filePath` is git-tracked in `projectDir` AND has no uncommitted
 * changes vs HEAD (working tree identical to the committed version).
 *
 * This is the governance integrity check's discriminator between a legitimate
 * committed operator edit and an agent's uncommitted mid-task tampering. An
 * agent is locked out (chmod 444) during its task and cannot commit, so a
 * governance file that is tracked-and-clean-vs-HEAD can only be a committed
 * operator change. Returns false for untracked files (e.g. an un-gitignored
 * .env) — those have no HEAD to compare against and KEEP the snapshot-based
 * revert protection. Best-effort: any git error → false (fail safe = treat as
 * tampering).
 */
export function isPathCommittedClean(projectDir, filePath) {
  try {
    if (!isGitRepo(projectDir)) return false;
    // Tracked? ls-files --error-unmatch exits non-zero (throws) for untracked paths.
    runGit(projectDir, ['ls-files', '--error-unmatch', '--', filePath]);
    // Clean vs HEAD? diff --quiet exits 1 (throws) when there are differences.
    runGit(projectDir, ['diff', '--quiet', 'HEAD', '--', filePath]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Does the workspace have a git remote named origin?
 * @param {string} projectDir
 * @returns {string|null} origin URL or null
 */
export function getRemoteUrl(projectDir, remoteName = 'origin') {
  try { return runGit(projectDir, ['remote', 'get-url', '--', remoteName]).trim() || null; } catch { return null; }
}

export function getOriginUrl(projectDir) {
  return getRemoteUrl(projectDir, 'origin');
}

function isLiveRuntimePath(dir) {
  let real;
  try { real = realpathSync(dir); } catch { return false; }
  const roots = [];
  if (RUNTIME_ROOT) roots.push(RUNTIME_ROOT);
  for (const candidate of rootsFromEnv('SYNAPSE_LIVE_RUNTIME_ROOTS')) {
    try { roots.push(realpathSync(candidate)); } catch { roots.push(candidate); }
  }
  return roots.some(root => {
    if (!root) return false;
    const base = root.length > 1 && root.endsWith(sep) ? root.slice(0, -1) : root;
    return real === base || real.startsWith(base + sep);
  });
}

/**
 * One working directory for every git op. An external repoConfig.workingDir
 * replaces projectDir only after the allowlist, directory, and runtime-tree
 * checks. selfModifying bypasses the runtime-tree refusal for that external
 * directory only — projectDir itself stays under assertNotRuntimeTree.
 */
export function resolveGitWorkDir(projectDir, cfg, op = 'run git') {
  const resolved = cfg && Object.prototype.hasOwnProperty.call(cfg, 'workingDir')
    ? cfg
    : resolveRepoConfig(cfg);
  if (!resolved.workingDir) {
    assertNotRuntimeTree(projectDir, op);
    return projectDir;
  }
  const dir = validateAllowedWorkingDir(resolved.workingDir, {
    allowedWorkspaceRoots: rootsFromEnv('SYNAPSE_ALLOWED_WORKSPACE_ROOTS'),
  });
  if (resolved.selfModifying !== true) {
    assertNotRuntimeTree(dir, op);
    if (isLiveRuntimePath(dir)) {
      throw new GitRemoteError(
        'RUNTIME_TREE_FORBIDDEN',
        'external workingDir must not be the orchestrator runtime tree unless repoConfig.selfModifying is true',
        403,
      );
    }
  }
  return dir;
}

function remoteUrlsMatch(current, desired, kind) {
  if (current === desired) return true;
  if (kind !== 'local') return false;
  try { return realpathSync(current) === realpathSync(desired); } catch { return false; }
}

/**
 * Point <remoteName> at a validated repoConfig.remote. mode must be 'git'.
 * Local bare paths are installed only after the allowlist realpath check.
 * GitHub owner/repo shorthand is not a filesystem path and is refused here.
 */
export function ensureGitRemote(projectDir, repoConfig) {
  const cfg = resolveRepoConfig(repoConfig);
  if (cfg.mode !== 'git') {
    throw new GitRemoteError('NOT_GIT_MODE', 'ensureGitRemote requires repoConfig.mode "git"');
  }
  const dir = resolveGitWorkDir(projectDir, cfg);
  const validated = validateGitRemote(cfg.remote, {
    allowedLocalRoots: rootsFromEnv('SYNAPSE_ALLOWED_GIT_ROOTS'),
  });
  if (validated.kind === 'github_shorthand') {
    throw new GitRemoteError('INVALID_GIT_REMOTE', 'git mode requires an https URL, ssh URL, SCP remote, or allowlisted local path');
  }
  const remoteName = validateRemoteName(cfg.remoteName, { defaultIfEmpty: true });
  const url = validated.remote;
  const current = getRemoteUrl(dir, remoteName);
  if (current == null) {
    runGitHardened(dir, ['remote', 'add', remoteName, '--', url]);
  } else if (!remoteUrlsMatch(current, url, validated.kind)) {
    runGitHardened(dir, ['remote', 'set-url', remoteName, '--', url]);
  }
  return { configured: true, remoteName, remote: url, kind: validated.kind, projectDir: dir };
}

function prepareGitModeRemote(projectDir, cfg) {
  if (cfg.mode !== 'git') return 'origin';
  if (!cfg.remote) return null;
  try {
    const installed = ensureGitRemote(projectDir, cfg);
    return installed.remoteName;
  } catch (err) {
    log.warn('Refusing git sync: remote failed validation', { projectDir, code: err.code || 'INVALID_GIT_REMOTE' });
    return null;
  }
}

function assertSafeRef(ref) {
  if (!isSafeBranchRef(ref)) {
    throw new GitRemoteError('INVALID_REF', 'ref is not allowed');
  }
  return assertSafeBranchRef(ref);
}

/**
 * Push the configured branch (and tags) for mode=git.
 * SYNAPSE_ENABLE_GIT_PUSH must be the string 'true'. Anything else skips
 * with structured info and does not invoke git. Mirrors the GitHub flag.
 */
export function pushGitRemote(projectDir, repoConfig, { refs = null, tags = true } = {}) {
  const cfg = resolveRepoConfig(repoConfig);
  if (cfg.mode !== 'git') {
    return { pushed: false, skipped: true, reason: 'not_git_mode' };
  }
  if (process.env.SYNAPSE_ENABLE_GIT_PUSH !== 'true') {
    return {
      pushed: false,
      skipped: true,
      reason: 'git_push_disabled',
      detail: 'SYNAPSE_ENABLE_GIT_PUSH is not true',
    };
  }
  try {
    const dir = resolveGitWorkDir(projectDir, cfg, 'push');
    const installed = ensureGitRemote(projectDir, cfg);
    if (installed.projectDir !== dir) {
      throw new GitRemoteError('WORKING_DIR_MISMATCH', 'push directory does not match the resolved working directory');
    }
    const remoteName = installed.remoteName;
    const requested = Array.isArray(refs) && refs.length > 0 ? refs : [cfg.branch || 'main'];
    const refspecs = requested.map(ref => {
      const safe = assertSafeRef(ref);
      return safe.includes(':') ? safe : `${safe}:${safe}`;
    });
    runGitHardened(dir, ['push', '--', remoteName, ...refspecs], 60000);
    if (tags) runGitHardened(dir, ['push', '--tags', '--', remoteName], 60000);
    return { pushed: true, skipped: false, reason: 'pushed', remoteName };
  } catch (err) {
    return { pushed: false, skipped: false, reason: 'push_failed', error: publicGitError(err), code: err.code || 'PUSH_FAILED' };
  }
}

/**
 * Fetch and fast-forward the base branch from the validated git remote.
 * Non-git modes keep the origin sync path unchanged.
 */
export function syncGitRemote(projectDir, repoConfig) {
  const cfg = resolveRepoConfig(repoConfig);
  const dir = resolveGitWorkDir(projectDir, cfg, 'sync from origin');
  if (cfg.mode !== 'git') {
    return syncBaseFromOrigin(dir, cfg.branch || 'main', 'origin');
  }
  const installed = ensureGitRemote(projectDir, cfg);
  if (installed.projectDir !== dir) {
    throw new GitRemoteError('WORKING_DIR_MISMATCH', 'sync directory does not match the resolved working directory');
  }
  return syncBaseFromOrigin(dir, cfg.branch || 'main', installed.remoteName);
}

/**
 * Fast-forward `baseBranch` (must be checked out) from origin/<baseBranch>.
 * Never merges, never rebases, never touches a dirty tree. Returns a small
 * result object; failures are reported, not thrown (campaign start must not
 * be blocked by a network hiccup or by drift the operator has to reconcile).
 *
 * @param {string} projectDir
 * @param {string} baseBranch
 * @returns {{ synced: boolean, reason: string, before?: string, after?: string }}
 */
export function syncBaseFromOrigin(projectDir, baseBranch, remoteName = 'origin') {
  let name;
  let branch;
  try {
    name = validateRemoteName(remoteName || 'origin', { defaultIfEmpty: true });
    branch = assertSafeRef(baseBranch);
  } catch (err) {
    log.warn('Sync-in skipped: unsafe ref', { code: err.code || 'INVALID_REF' });
    return { synced: false, reason: 'invalid_ref' };
  }
  if (!getRemoteUrl(projectDir, name)) {
    return { synced: false, reason: name === 'origin' ? 'no_origin' : 'no_remote' };
  }
  const status = runGit(projectDir, ['status', '--porcelain']);
  if (status && status.trim().length > 0) {
    log.warn('Sync-in skipped: working tree dirty', { projectDir, baseBranch });
    return { synced: false, reason: 'dirty_tree' };
  }
  try {
    runGitHardened(projectDir, ['fetch', '--quiet', '--', name, branch], 30000);
  } catch (err) {
    log.warn('Sync-in skipped: fetch failed', { projectDir, error: err.message });
    return { synced: false, reason: 'fetch_failed' };
  }
  const before = runGit(projectDir, ['rev-parse', '--short', 'HEAD']).trim();
  try {
    runGitHardened(projectDir, ['merge', '--ff-only', '--', `${name}/${branch}`]);
  } catch (err) {
    // Not fast-forwardable: the workspace has commits origin lacks (or vice
    // versa with divergence). That is exactly the drift promote/reconcile is
    // for — surface it loudly, do not fork silently from stale code.
    log.warn('Sync-in: base branch is not fast-forwardable from origin — workspace has diverged; reconcile before the next campaign', {
      projectDir, baseBranch, error: err.message.split('\n')[0],
    });
    return { synced: false, reason: 'diverged' };
  }
  const after = runGit(projectDir, ['rev-parse', '--short', 'HEAD']).trim();
  if (before !== after) log.info('Sync-in: base branch fast-forwarded from origin', { projectDir, baseBranch, before, after });
  return { synced: true, reason: before === after ? 'up_to_date' : 'fast_forwarded', before, after };
}

/**
 * Promote (self-hosting): push the workspace's protected branch to origin,
 * fast-forward only. Origin is the live tree (receive.denyCurrentBranch=
 * updateInstead applies the push to the running checkout). Refuses unless
 * origin/<branch> is an ancestor of the local branch — divergence must be
 * reconciled by the operator, never forced. Does NOT restart anything.
 *
 * @param {string} projectDir
 * @param {object} repoConfig
 * @returns {{ ok: boolean, reason?: string, branch: string, from?: string, to?: string, error?: string }}
 */
export function promoteToOrigin(projectDir, repoConfig) {
  const cfg = resolveRepoConfig(repoConfig);
  const branch = cfg.branch || 'main';
  try {
    projectDir = resolveGitWorkDir(projectDir, cfg, 'promote');
  } catch (err) {
    return { ok: false, reason: 'working_dir_rejected', branch, error: err.message };
  }
  if (!isSafeBranchRef(branch)) return { ok: false, reason: 'invalid_ref', branch: 'main' };
  if (!getOriginUrl(projectDir)) return { ok: false, reason: 'no_origin', branch };
  try { runGitHardened(projectDir, ['fetch', '--quiet', '--', 'origin', branch], 30000); }
  catch (err) { return { ok: false, reason: 'fetch_failed', branch, error: err.message }; }
  const local = runGit(projectDir, ['rev-parse', branch]).trim();
  const remote = runGit(projectDir, ['rev-parse', `origin/${branch}`]).trim();
  if (local === remote) return { ok: true, reason: 'up_to_date', branch, from: remote.slice(0, 8), to: local.slice(0, 8) };
  if (gitExitCode(projectDir, ['merge-base', '--is-ancestor', `origin/${branch}`, branch]) !== 0) {
    // Distinguish "workspace merely behind" (sync-in will fix it) from real
    // divergence (both sides have commits the other lacks — reconcile).
    const behind = gitExitCode(projectDir, ['merge-base', '--is-ancestor', branch, `origin/${branch}`]) === 0;
    return { ok: false, reason: behind ? 'behind_origin' : 'diverged', branch, from: remote.slice(0, 8), to: local.slice(0, 8),
      error: behind
        ? `${branch} is behind origin/${branch}; nothing to promote — sync-in (fast-forward from origin) first`
        : `origin/${branch} and ${branch} have diverged; reconcile the workspace first (never forced)` };
  }
  try {
    runGitHardened(projectDir, ['push', '--', 'origin', `${branch}:${branch}`], 60000);
  } catch (err) {
    // Typical: origin's checked-out tree is dirty (updateInstead refuses).
    return { ok: false, reason: 'push_failed', branch, from: remote.slice(0, 8), to: local.slice(0, 8), error: err.message.split('\n').slice(-3).join(' | ') };
  }
  log.info('Promoted workspace branch to origin', { projectDir, branch, from: remote.slice(0, 8), to: local.slice(0, 8) });
  return { ok: true, reason: 'pushed', branch, from: remote.slice(0, 8), to: local.slice(0, 8) };
}

export async function mergeCampaignBranch(projectDir, campaignId, campaignTitle, repoConfig, options = {}) {
  const cfg = resolveRepoConfig(repoConfig);
  const branchName = campaignBranchName(campaignId);
  const expectedSourceSha = options?.expectedSourceSha ?? null;
  const expectedTargetSha = options?.expectedTargetSha ?? null;
  const EXPECTED_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

  if (cfg.mode === 'none') {
    return { success: true, skipped: true, reason: 'repoConfig.mode is "none"' };
  }

  let resolvedDir;
  try {
    resolvedDir = resolveGitWorkDir(projectDir, cfg, 'merge a campaign branch');
  } catch (err) {
    log.error('Failed to merge campaign branch', { branchName, error: err.message });
    return { success: false, error: err.message };
  }

  if (expectedSourceSha !== null && !EXPECTED_SHA_RE.test(String(expectedSourceSha))) {
    return { success: false, reason: 'invalid_expected_sha', error: 'Invalid expectedSourceSha' };
  }
  if (expectedTargetSha !== null && !EXPECTED_SHA_RE.test(String(expectedTargetSha))) {
    return { success: false, reason: 'invalid_expected_sha', error: 'Invalid expectedTargetSha' };
  }

  // Only legal when the caller already holds withRepoIntegrationLock(resolvedDir).
  const runLocked = options?.skipLock === true
    ? (fn) => Promise.resolve().then(fn)
    : (fn) => withRepoIntegrationLock(resolvedDir, fn);

  return runLocked(() => {
    try {
      // Report tracked modifications before checkout so callers know which
      // paths to clean up. Leave untracked file conflicts to Git's checkout.
      const dirty = String(runGit(resolvedDir, ['status', '--porcelain', '--untracked-files=no']) || '').trim();
      if (dirty) {
        const lines = dirty.split('\n').filter(Boolean);
        const shown = lines.slice(0, 10).map(l => l.trim()).join(', ');
        log.error('Refusing campaign merge: working tree is dirty', {
          branchName, campaignId, dirtyCount: lines.length,
        });
        return {
          success: false,
          error: `Working tree is dirty (${lines.length} path(s)) - commit, stash, or ignore them before merging: ${shown}${lines.length > 10 ? ', ...' : ''}`,
        };
      }
      const targetBranch = cfg.branch || 'main';
      if (!branchExists(resolvedDir, branchName)) {
        log.error('Campaign branch not found for merge', { branchName });
        return { success: false, error: 'Branch not found' };
      }
      let currentSourceSha = null;
      try {
        currentSourceSha = String(runGit(resolvedDir, ['rev-parse', '--verify', `refs/heads/${branchName}^{commit}`]) || '').trim() || null;
      } catch { currentSourceSha = null; }
      if (expectedSourceSha && currentSourceSha !== expectedSourceSha) {
        log.warn('Refusing campaign merge: source branch moved from expected SHA', {
          branchName, campaignId,
        });
        return { success: false, reason: 'source_moved', currentSourceSha, error: 'Source branch moved from expected SHA' };
      }
      let currentTargetSha = null;
      try {
        currentTargetSha = String(runGit(resolvedDir, ['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`]) || '').trim() || null;
      } catch { currentTargetSha = null; }
      if (expectedTargetSha && currentTargetSha !== expectedTargetSha) {
        log.warn('Refusing campaign merge: target branch moved from expected SHA', {
          targetBranch, campaignId,
        });
        return { success: false, reason: 'target_moved', currentTargetSha, error: 'Target branch moved from expected SHA' };
      }
      const current = getCurrentBranch(resolvedDir);
      if (current !== targetBranch) {
        runGit(resolvedDir, ['checkout', targetBranch]);
      }
      if (expectedTargetSha || expectedSourceSha) {
        let postCheckoutTargetSha = null;
        try {
          postCheckoutTargetSha = String(runGit(resolvedDir, ['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`]) || '').trim() || null;
        } catch { postCheckoutTargetSha = null; }
        if (expectedTargetSha && postCheckoutTargetSha !== expectedTargetSha) {
          return { success: false, reason: 'target_moved', currentTargetSha: postCheckoutTargetSha, error: 'Target branch moved before merge' };
        }
        currentTargetSha = postCheckoutTargetSha;
      }
      const mergeMsg = `Merge campaign: ${campaignTitle}\n\nCampaign-ID: ${campaignId}\nBranch: ${branchName}\nMerged-by: synapse`;
      let mergeCommit = null;
      if (expectedSourceSha) {
        if (!isSafeBranchRef(targetBranch)) {
          return { success: false, reason: 'invalid_ref', error: 'Invalid target branch ref' };
        }
        const pinnedTargetSha = expectedTargetSha || currentTargetSha;
        if (!pinnedTargetSha || !EXPECTED_SHA_RE.test(pinnedTargetSha)) {
          return { success: false, reason: 'merge_failed', error: 'Could not resolve pinned target commit SHA' };
        }
        let mergeTreeSha;
        try {
          const treeOut = String(runGit(resolvedDir, ['merge-tree', '--write-tree', pinnedTargetSha, expectedSourceSha]) || '');
          mergeTreeSha = (treeOut.split('\n')[0] || '').trim();
        } catch (treeErr) {
          const firstLine = String(treeErr?.stdout || '').split('\n')[0]?.trim() || '';
          if (treeErr?.status === 1 && EXPECTED_SHA_RE.test(firstLine)) {
            return { success: false, reason: 'conflict', error: 'Merge conflict' };
          }
          throw treeErr;
        }
        if (!EXPECTED_SHA_RE.test(mergeTreeSha)) {
          return { success: false, reason: 'merge_failed', error: 'Failed to compute merge tree' };
        }
        // Fail before creating/updating refs if an untracked file in the worktree would be overwritten.
        runGit(resolvedDir, ['read-tree', '-n', '-m', '-u', pinnedTargetSha, mergeTreeSha]);
        mergeCommit = String(runGit(
          resolvedDir,
          ['commit-tree', mergeTreeSha, '-p', pinnedTargetSha, '-p', expectedSourceSha, '-m', mergeMsg],
        ) || '').trim() || null;
        if (!mergeCommit || !EXPECTED_SHA_RE.test(mergeCommit)) {
          return { success: false, reason: 'merge_failed', error: 'Failed to create merge commit' };
        }
        const parentLine = String(runGit(resolvedDir, ['rev-list', '--parents', '-n', '1', mergeCommit]) || '').trim();
        const [verifiedCommit, ...parents] = parentLine.split(/\s+/);
        if (
          verifiedCommit !== mergeCommit
          || parents.length !== 2
          || parents[0] !== pinnedTargetSha
          || parents[1] !== expectedSourceSha
        ) {
          return {
            success: false,
            reason: 'parent_mismatch',
            error: 'Merge commit parents did not match pinned target/source SHAs',
          };
        }
        try {
          runGit(resolvedDir, ['update-ref', `refs/heads/${targetBranch}`, mergeCommit, pinnedTargetSha]);
        } catch (casErr) {
          let actualTargetSha = null;
          try {
            actualTargetSha = String(runGit(resolvedDir, ['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`]) || '').trim() || null;
          } catch { actualTargetSha = null; }
          if (actualTargetSha && actualTargetSha !== pinnedTargetSha) {
            log.warn('Refusing campaign merge: target branch moved before CAS update', {
              targetBranch, campaignId,
            });
            return {
              success: false,
              reason: 'target_moved',
              currentTargetSha: actualTargetSha,
              error: 'Target branch moved before merge',
            };
          }
          throw casErr;
        }
        runGit(resolvedDir, ['read-tree', '-m', '-u', pinnedTargetSha, mergeCommit]);
        currentSourceSha = expectedSourceSha;
        currentTargetSha = pinnedTargetSha;
      } else {
        runGit(resolvedDir, ['merge', '--no-ff', currentSourceSha || branchName, '-m', mergeMsg]);
        try {
          mergeCommit = String(runGit(resolvedDir, ['rev-parse', 'HEAD']) || '').trim() || null;
        } catch { mergeCommit = null; }
      }
      log.info('Merged campaign branch', { branchName, campaignId, mergeCommit });

      // GitHub push (gated). The flag is OFF by default for beta — the schema
      // and configuration are present, but the actual push is held back until
      // an explicit operator opt-in. When the flag flips, this branch + the
      // merge commit get pushed to repoConfig.remote via the gh CLI.
      if (cfg.mode === 'github' && process.env.SYNAPSE_ENABLE_GITHUB_PUSH === 'true' && cfg.remote) {
        try {
          runGit(resolvedDir, ['push', 'origin', targetBranch]);
          runGit(resolvedDir, ['push', 'origin', branchName]);
          log.info('Pushed campaign branch + merge to GitHub', { branchName, remote: cfg.remote });
        } catch (pushErr) {
          log.error('GitHub push failed (merge already committed locally)', {
            branchName, remote: cfg.remote, error: pushErr.message,
          });
          return { success: true, mergeCommit, currentSourceSha, currentTargetSha, pushFailed: true, pushError: pushErr.message };
        }
      }
      if (cfg.mode === 'git') {
        const pushResult = pushGitRemote(resolvedDir, repoConfig, {
          refs: [targetBranch, branchName],
          tags: true,
        });
        if (pushResult.skipped) {
          log.info('Git push skipped', { branchName, reason: pushResult.reason });
          return {
            success: true,
            mergeCommit,
            currentSourceSha,
            currentTargetSha,
            pushSkipped: true,
            pushSkipReason: pushResult.reason,
            push: pushResult,
          };
        }
        if (!pushResult.pushed) {
          log.error('Git push failed (merge already committed locally)', {
            branchName, error: pushResult.error,
          });
          return { success: true, mergeCommit, currentSourceSha, currentTargetSha, pushFailed: true, pushError: pushResult.error };
        }
      }
      return { success: true, mergeCommit, currentSourceSha, currentTargetSha };
    } catch (err) {
      try { runGit(resolvedDir, ['merge', '--abort']); } catch {}
      log.error('Failed to merge campaign branch', { branchName, error: err.message });
      return { success: false, error: err.message };
    }
  });
}

export function rollbackLastMerge(projectDir) {
  try {
    runGit(projectDir, ['revert', '-m', '1', 'HEAD', '--no-edit']);
    log.info('Rolled back last merge commit');
    return { success: true };
  } catch (err) {
    log.error('Failed to rollback merge', { error: err.message });
    return { success: false, error: err.message };
  }
}

export function deleteCampaignBranch(projectDir, campaignId, repoConfig) {
  const cfg = resolveRepoConfig(repoConfig);
  if (cfg.mode === 'none') return true;
  const branchName = campaignBranchName(campaignId);
  try {
    projectDir = resolveGitWorkDir(projectDir, cfg, 'delete a campaign branch');
    const current = getCurrentBranch(projectDir);
    if (current === branchName) {
      runGit(projectDir, ['checkout', cfg.branch || 'main']);
    }
    if (branchExists(projectDir, branchName)) {
      runGit(projectDir, ['branch', '-d', branchName]);
      log.info('Deleted campaign branch', { branchName });
    }
    return true;
  } catch (err) {
    log.error('Failed to delete campaign branch', { branchName, error: err.message });
    return false;
  }
}


// ─── Retirement: archive and restore a campaign branch ────────────────────
//
// Retiring a campaign must never destroy its work. `deleteCampaignBranch()` drops
// the ref outright, and on 2026-08-20 an audit found a campaign branch carrying 79
// commits and 84 source files that existed nowhere else — one rejected campaign away
// from being reaped. So retirement ARCHIVES: the commit is preserved under
// `refs/archive/<branch>-<timestamp>` and only then is the working ref removed.
// Revive restores the branch from that ref.
//
// The archive ref is verified to resolve to the same commit BEFORE the branch ref is
// deleted. If verification fails, nothing is deleted and the caller gets an error.

function archiveRefName(branchName, stamp) {
  return `refs/archive/${branchName}-${stamp}`;
}

/**
 * Archive a campaign branch: create refs/archive/<branch>-<stamp>, verify it, then
 * delete the branch ref.
 * @returns {{success: boolean, archivedRef?: string, commit?: string, error?: string, skipped?: boolean}}
 */
export function archiveCampaignBranch(projectDir, campaignId, repoConfig, stamp = null) {
  const cfg = resolveRepoConfig(repoConfig);
  const branchName = campaignBranchName(campaignId);

  if (cfg.mode === 'none') {
    return { success: true, skipped: true, reason: 'repoConfig.mode is "none"' };
  }
  try {
    projectDir = resolveGitWorkDir(projectDir, cfg, 'archive a campaign branch');
  } catch (err) {
    return { success: false, error: err.message };
  }
  if (!branchExists(projectDir, branchName)) {
    return { success: true, skipped: true, reason: `Branch ${branchName} does not exist` };
  }

  const when = stamp || new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const archivedRef = archiveRefName(branchName, when);

  try {
    const commit = String(runGit(projectDir, ['rev-parse', branchName]) || '').trim();
    if (!commit) return { success: false, error: `Could not resolve ${branchName}` };

    runGit(projectDir, ['update-ref', archivedRef, commit]);

    // Verify BEFORE deleting anything.
    const verified = String(runGit(projectDir, ['rev-parse', archivedRef]) || '').trim();
    if (verified !== commit) {
      log.error('Archive verification failed — branch left intact', {
        branchName, archivedRef, expected: commit, actual: verified,
      });
      return { success: false, error: `Archive ref ${archivedRef} did not verify; branch left intact` };
    }

    // Never delete the branch we are standing on.
    const current = getCurrentBranch(projectDir);
    if (current === branchName) {
      runGit(projectDir, ['checkout', cfg.branch || 'main']);
    }
    runGit(projectDir, ['branch', '-D', branchName]);

    log.info('Archived campaign branch', { branchName, archivedRef, commit, campaignId });
    return { success: true, archivedRef, commit, branchName };
  } catch (err) {
    log.error('Failed to archive campaign branch', { branchName, campaignId, error: err.message });
    return { success: false, error: err.message };
  }
}

/**
 * Restore a campaign branch from its archive ref (the revive path).
 * @returns {{success: boolean, branchName?: string, commit?: string, error?: string}}
 */
export function restoreCampaignBranch(projectDir, campaignId, archivedRef, repoConfig) {
  const cfg = resolveRepoConfig(repoConfig);
  const branchName = campaignBranchName(campaignId);

  if (cfg.mode === 'none') {
    return { success: true, skipped: true, reason: 'repoConfig.mode is "none"' };
  }
  try {
    projectDir = resolveGitWorkDir(projectDir, cfg, 'restore a campaign branch');
  } catch (err) {
    return { success: false, error: err.message };
  }
  if (!archivedRef) {
    return { success: false, error: 'No archived ref recorded for this campaign' };
  }
  if (branchExists(projectDir, branchName)) {
    return { success: true, skipped: true, reason: `Branch ${branchName} already exists`, branchName };
  }

  try {
    const commit = String(runGit(projectDir, ['rev-parse', archivedRef]) || '').trim();
    if (!commit) return { success: false, error: `Archived ref ${archivedRef} does not resolve` };

    runGit(projectDir, ['branch', branchName, commit]);

    const restored = String(runGit(projectDir, ['rev-parse', branchName]) || '').trim();
    if (restored !== commit) {
      return { success: false, error: `Restored ${branchName} points at ${restored}, expected ${commit}` };
    }

    // The archive ref is deliberately KEPT: a restored branch can be retired again,
    // and an extra ref costs nothing while a lost commit costs everything.
    log.info('Restored campaign branch from archive', { branchName, archivedRef, commit, campaignId });
    return { success: true, branchName, commit, archivedRef };
  } catch (err) {
    log.error('Failed to restore campaign branch', { branchName, archivedRef, error: err.message });
    return { success: false, error: err.message };
  }
}
