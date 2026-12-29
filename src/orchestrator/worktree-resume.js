/**
 * Restart Worktree Resume Continuity (v0.2.1-E2).
 *
 * Responsibilities:
 *  - Apply a salvaged commit `S` onto an isolated subtask worktree that was
 *    ALREADY created by `createSubtaskWorktree()` from the current campaign
 *    branch `B_now`.
 *    - NEVER pass `resumeHeadSha` or `resumeBranch` as `baseBranch` to
 *      `createSubtaskWorktree()` (corrupts `integrateSubtaskWorktree`).
 *    - NEVER use `git cherry-pick --no-commit` (breaks committed tracked
 *      deletions against the deletion guard in `git-worktrees.js`).
 *    - Case A (`B_now === origBaseSha`): `git reset --hard S`.
 *    - Case B (`B_now !== origBaseSha`): single 3-way
 *      `git merge --no-ff --no-edit S` (on conflict: `git merge --abort`,
 *      leave worktree cleanly at `B_now`, return conflict metadata).
 *  - Build the structured `[RESUMED AFTER RESTART]` handoff prompt section.
 *  - Clean up only `refs/synapse/salvage/<sanitizedTaskId>/<sanitizedSubtaskId>/*`
 *    refs on terminal `done` or `cancelled` states (failing closed if taskId or
 *    subtaskId is missing), while preserving backward-compatible read/apply
 *    handling for legacy 2-segment `refs/synapse/salvage/<subtaskId>/<attemptId>` refs.
 */

import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { createLogger } from '../logger.js';
import { assertNotRuntimeTree, isGitRepo } from './git-branches.js';
import {
  assertConfinedWorktreePath,
  isEphemeralSubtaskBranch,
} from './git-worktrees.js';
import { SALVAGE_REF_PREFIX, buildSalvageRef } from './restart-handoff.js';

const log = createLogger('worktree-resume');

const FULL_SHA_RE = /^[0-9a-f]{40,64}$/;

function runGit(cwd, args, timeoutMs = 15000) {
  try {
    const output = execFileSync(
      'git',
      ['--no-replace-objects', ...args],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
      }
    );
    return args.includes('-z') ? output : output.trim();
  } catch (err) {
    const stderr = (err.stderr || '').toString().trim();
    const stdout = (err.stdout || '').toString().trim();
    const detail = [stderr, stdout].filter(Boolean).join('\n');
    if (detail) err.message = `${err.message}\n${detail}`;
    throw err;
  }
}

function hasGitConfigValue(cwd, key) {
  try {
    const val = runGit(cwd, ['config', '--get', key]);
    return Boolean(val);
  } catch {
    return false;
  }
}

function isValidSalvageRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith(`${SALVAGE_REF_PREFIX}/`)) return false;
  const rest = ref.slice(SALVAGE_REF_PREFIX.length + 1);
  if (!rest || rest.includes('..') || rest.includes('//') || rest.endsWith('/')) return false;
  const parts = rest.split('/');
  // Support namespaced 3-segment refs (<taskId>/<subtaskId>/<attemptId>)
  // and legacy 2-segment refs (<subtaskId>/<attemptId>).
  if (parts.length !== 2 && parts.length !== 3) return false;
  return parts.every(part => part.length > 0 && !part.startsWith('-') && !part.endsWith('.lock'));
}

function normalizeVerifyRef(ref) {
  if (!ref || typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  if (trimmed.startsWith(`${SALVAGE_REF_PREFIX}/`)) {
    return isValidSalvageRef(trimmed) ? trimmed : null;
  }
  if (trimmed.startsWith('refs/heads/')) return trimmed;
  if (trimmed.startsWith('refs/')) return null;
  return `refs/heads/${trimmed}`;
}

function resolveCommitBySha(projectDir, sha) {
  if (!sha || typeof sha !== 'string') return null;
  const clean = sha.trim().toLowerCase();
  if (!FULL_SHA_RE.test(clean)) return null;
  try {
    const resolved = runGit(projectDir, ['rev-parse', '--verify', '--end-of-options', `${clean}^{commit}`]);
    return FULL_SHA_RE.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function resolveCommitByRef(projectDir, rawRef) {
  const fullRef = normalizeVerifyRef(rawRef);
  if (!fullRef) return null;
  try {
    const sha = runGit(projectDir, ['show-ref', '--verify', '--hash', fullRef]);
    if (!FULL_SHA_RE.test(sha)) return null;
    const commitSha = runGit(projectDir, ['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`]);
    return FULL_SHA_RE.test(commitSha) ? commitSha : null;
  } catch {
    return null;
  }
}

function isCommitAncestor(cwd, ancestorSha, descendantSha) {
  if (!FULL_SHA_RE.test(ancestorSha) || !FULL_SHA_RE.test(descendantSha)) return false;
  try {
    runGit(cwd, ['merge-base', '--is-ancestor', ancestorSha, descendantSha]);
    return true;
  } catch {
    return false;
  }
}

function hasMergeHead(worktreePath) {
  try {
    const gitDirRaw = runGit(worktreePath, ['rev-parse', '--git-dir']);
    const mergeHeadPath = gitDirRaw.startsWith('/')
      ? join(gitDirRaw, 'MERGE_HEAD')
      : join(worktreePath, gitDirRaw, 'MERGE_HEAD');
    return existsSync(mergeHeadPath);
  } catch {
    return false;
  }
}

function listConflictedFiles(worktreePath) {
  try {
    const out = runGit(worktreePath, ['diff', '--name-only', '--diff-filter=U', '-z']);
    if (!out) return [];
    return out.split('\0').map(p => p.trim()).filter(Boolean).sort();
  } catch {
    return [];
  }
}

/**
 * Derive the exact ref prefix `refs/synapse/salvage/<sanitizedTaskId>/<sanitizedSubtaskId>/`
 * matching `buildSalvageRef()` in `restart-handoff.js`.
 * Fails closed (returns `null`) for empty/non-string task or subtask IDs so
 * legacy or unowned refs are never cross-deleted.
 */
export function getSubtaskSalvageRefPrefix(taskId, subtaskId) {
  if (typeof taskId !== 'string' || !taskId.trim()) return null;
  if (typeof subtaskId !== 'string' || !subtaskId.trim()) return null;
  try {
    const sample = buildSalvageRef(taskId.trim(), subtaskId.trim(), 'x');
    const lastSlash = sample.lastIndexOf('/');
    if (lastSlash <= SALVAGE_REF_PREFIX.length) return null;
    const prefix = `${sample.slice(0, lastSlash)}/`;
    const rel = prefix.slice(SALVAGE_REF_PREFIX.length + 1, -1);
    const segments = rel.split('/');
    if (segments.length !== 2 || segments.some(s => !s)) return null;
    return prefix;
  } catch {
    return null;
  }
}

/**
 * Pin a settled timeout's saved commit on its task-scoped salvage ref.
 * Create-only: repeating the call is a no-op, and a ref that already points at
 * a different commit is left alone. Returns the ref, or null if it is not pinned.
 */
export function pinSubtaskSalvageRef({ projectDir, taskId, subtaskId, attemptId, headSha } = {}) {
  assertNotRuntimeTree(projectDir, 'pinSubtaskSalvageRef');
  if (!resolveCommitBySha(projectDir, headSha)) return null;
  const ref = buildSalvageRef(taskId, subtaskId, attemptId);
  try {
    runGit(projectDir, ['update-ref', '-m', 'synapse timeout salvage', ref, headSha, '0'.repeat(headSha.length)]);
  } catch { /* exists already: only acceptable when it pins the same commit */ }
  return resolveCommitByRef(projectDir, ref) === headSha ? ref : null;
}

/**
 * Apply a salvaged restart commit `S` onto an isolated subtask worktree that
 * was ALREADY created by `createSubtaskWorktree()` from the current
 * `campaignBranch` (`B_now`).
 *
 * Case A (`B_now === origBaseSha`): `git reset --hard S`.
 * Case B (`B_now !== origBaseSha`): single 3-way `git merge --no-ff --no-edit S`.
 * On Case B conflict: `git merge --abort`, leave worktree cleanly at `B_now`,
 * and return conflict metadata containing `salvageRef` and `diffCommand`.
 */
export function applySalvagedResume({
  projectDir,
  worktreePath,
  subtaskBranch = null,
  campaignBranch = null,
  resumeBranch = null,
  resumeHeadSha = null,
  origBaseSha = null,
  dirName = '.synapse-worktrees',
} = {}) {
  assertNotRuntimeTree(projectDir, 'applySalvagedResume');
  const canonicalWorktree = assertConfinedWorktreePath(projectDir, worktreePath, dirName);

  if (!isGitRepo(projectDir) || !isGitRepo(canonicalWorktree)) {
    throw new Error(`applySalvagedResume requires valid git repositories (projectDir=${projectDir})`);
  }

  // Verify the worktree is on the expected ephemeral subtask branch.
  const actualBranch = runGit(canonicalWorktree, ['symbolic-ref', '--short', 'HEAD']);
  if (subtaskBranch && actualBranch !== subtaskBranch) {
    throw new Error(
      `Refusing salvage resume: worktree is on "${actualBranch}", expected "${subtaskBranch}"`
    );
  }
  if (!isEphemeralSubtaskBranch(actualBranch)) {
    throw new Error(
      `Refusing salvage resume on non-ephemeral branch "${actualBranch}"`
    );
  }
  if (campaignBranch && actualBranch === campaignBranch) {
    throw new Error(
      `Refusing salvage resume directly on campaign branch "${campaignBranch}"`
    );
  }

  // Resolve target commit S from resumeHeadSha or verified resumeBranch.
  const shaTarget = resolveCommitBySha(projectDir, resumeHeadSha);
  const refTarget = resolveCommitByRef(projectDir, resumeBranch);
  const targetSha = shaTarget || refTarget;
  if (!targetSha) {
    const err = new Error(
      `Could not resolve salvage commit from resumeHeadSha="${resumeHeadSha || ''}" or resumeBranch="${resumeBranch || ''}"`
    );
    err.code = 'SALVAGE_UNRESOLVABLE';
    throw err;
  }

  const salvageRef = (resumeBranch && refTarget === targetSha) ? normalizeVerifyRef(resumeBranch) : targetSha;
  const currentBaseSha = runGit(canonicalWorktree, ['rev-parse', '--verify', 'HEAD']);
  const normalizedOrigBase = (origBaseSha && FULL_SHA_RE.test(String(origBaseSha).trim().toLowerCase()))
    ? String(origBaseSha).trim().toLowerCase()
    : null;

  // Case A: campaign branch has not moved since the interrupted attempt started
  // AND currentBaseSha is an ancestor of targetSha (prevents rewinding commits).
  if (normalizedOrigBase && currentBaseSha === normalizedOrigBase) {
    if (isCommitAncestor(canonicalWorktree, currentBaseSha, targetSha)) {
      runGit(canonicalWorktree, ['reset', '--hard', targetSha]);
      const headSha = runGit(canonicalWorktree, ['rev-parse', '--verify', 'HEAD']);
      if (headSha !== targetSha) {
        throw new Error(`Case A reset did not land on target commit ${targetSha} (got ${headSha})`);
      }
      log.info('Applied salvaged resume via hard reset (Case A)', {
        worktreePath: canonicalWorktree,
        subtaskBranch: actualBranch,
        baseSha: currentBaseSha,
        targetSha,
        salvageRef,
      });
      return {
        applied: true,
        mode: 'reset',
        conflict: false,
        headSha,
        baseSha: currentBaseSha,
        targetSha,
        origBaseSha: normalizedOrigBase,
        salvageRef,
        conflictFiles: [],
        diffCommand: null,
      };
    }
    log.warn('Case A skipped: currentBaseSha is not an ancestor of targetSha; falling through to Case B merge', {
      worktreePath: canonicalWorktree,
      subtaskBranch: actualBranch,
      baseSha: currentBaseSha,
      targetSha,
      origBaseSha: normalizedOrigBase,
      salvageRef,
    });
  }

  // Case B: campaign branch moved (or origBaseSha unknown) -> single 3-way merge.
  const mergeConfigArgs = [
    '-c', 'commit.gpgsign=false',
    '-c', 'merge.autoStash=false',
  ];
  if (!hasGitConfigValue(canonicalWorktree, 'user.name')) {
    mergeConfigArgs.push('-c', 'user.name=Synapse Resume');
  }
  if (!hasGitConfigValue(canonicalWorktree, 'user.email')) {
    mergeConfigArgs.push('-c', 'user.email=resume@synapse.local');
  }

  try {
    runGit(canonicalWorktree, [...mergeConfigArgs, 'merge', '--no-ff', '--no-edit', targetSha]);
  } catch (mergeErr) {
    const mergeInProgress = hasMergeHead(canonicalWorktree);
    const conflictFiles = listConflictedFiles(canonicalWorktree);
    const looksLikeConflict = mergeInProgress
      || conflictFiles.length > 0
      || /CONFLICT\b|Automatic merge failed/i.test(mergeErr.message || '');

    if (mergeInProgress) {
      try {
        runGit(canonicalWorktree, ['merge', '--abort']);
      } catch (abortErr) {
        log.warn('git merge --abort failed after salvage merge conflict', {
          worktreePath: canonicalWorktree,
          error: abortErr.message,
        });
      }
    }

    if (!looksLikeConflict) {
      throw mergeErr;
    }

    const headAfterAbort = runGit(canonicalWorktree, ['rev-parse', '--verify', 'HEAD']);
    if (headAfterAbort !== currentBaseSha) {
      throw new Error(
        `Worktree HEAD changed after merge --abort (expected ${currentBaseSha}, got ${headAfterAbort})`
      );
    }

    const diffCommand = `git diff ${currentBaseSha}...${salvageRef}`;
    log.warn('Salvaged resume 3-way merge conflicted; aborted cleanly at B_now (Case B)', {
      worktreePath: canonicalWorktree,
      subtaskBranch: actualBranch,
      baseSha: currentBaseSha,
      targetSha,
      salvageRef,
      conflictFiles,
    });
    return {
      applied: false,
      mode: 'merge_conflict',
      conflict: true,
      headSha: headAfterAbort,
      baseSha: currentBaseSha,
      targetSha,
      origBaseSha: normalizedOrigBase,
      salvageRef,
      conflictFiles,
      diffCommand,
      error: mergeErr.message,
    };
  }

  const headSha = runGit(canonicalWorktree, ['rev-parse', '--verify', 'HEAD']);
  if (!isCommitAncestor(canonicalWorktree, targetSha, headSha)) {
    throw new Error(`Case B merge did not land target commit ${targetSha} (HEAD ${headSha})`);
  }
  log.info('Applied salvaged resume via 3-way merge (Case B)', {
    worktreePath: canonicalWorktree,
    subtaskBranch: actualBranch,
    baseSha: currentBaseSha,
    targetSha,
    headSha,
    salvageRef,
  });
  return {
    applied: true,
    mode: 'merge',
    conflict: false,
    headSha,
    baseSha: currentBaseSha,
    targetSha,
    origBaseSha: normalizedOrigBase,
    salvageRef,
    conflictFiles: [],
    diffCommand: null,
  };
}

/**
 * Build a structured `[RESUMED AFTER RESTART]` (or, for `cause: 'timeout'`,
 * `[RESUMED AFTER TIMEOUT]`) handoff prompt block instructing
 * the next agent attempt to inspect git history/diff first, preserve completed
 * edits, finish remaining criteria, and verify without redoing finished work.
 */
export function buildResumedPromptSection({
  resumeBranch = null,
  resumeHeadSha = null,
  resumeChangedFiles = [],
  conflict = null,
  mode = null,
  diffCommand = null,
  applied = undefined,
  cause = null,
  priorConflict = null,
} = {}) {
  const isTimeout = cause === 'timeout';
  const tag = isTimeout ? 'RESUMED AFTER TIMEOUT' : 'RESUMED AFTER RESTART';
  const interruption = isTimeout ? 'stopped by its execution limit' : 'interrupted by a restart/shutdown';
  const conflictObj = (conflict && typeof conflict === 'object') ? conflict : null;
  const isConflicted = Boolean(conflictObj || conflict === true || mode === 'merge_conflict');
  const isNotApplied = !isConflicted && applied === false;
  const effectiveSalvageRef = conflictObj?.salvageRef || resumeBranch || resumeHeadSha || null;
  const effectiveDiffCmd = diffCommand || conflictObj?.diffCommand || (
    effectiveSalvageRef ? `git diff HEAD...${effectiveSalvageRef}` : null
  );
  const conflictFiles = Array.isArray(conflictObj?.conflictFiles)
    ? conflictObj.conflictFiles.filter(Boolean)
    : [];
  const changedList = Array.isArray(resumeChangedFiles)
    ? resumeChangedFiles.filter(Boolean)
    : [];

  const lines = [
    `[${tag}]`,
    isNotApplied
      ? `This subtask was ${interruption}. The salvaged edits were NOT automatically applied to this checkout and exist only on the salvage ref.`
      : `This subtask was ${interruption} and resumed from a salvaged snapshot.`,
    `- resumeBranch: ${resumeBranch || '(none)'}`,
    `- resumeHeadSha: ${resumeHeadSha || '(none)'}`,
  ];

  if (mode) {
    lines.push(`- resumeMode: ${mode}`);
  }

  lines.push('- resumeChangedFiles:');
  if (changedList.length > 0) {
    for (const file of changedList) {
      lines.push(`  - ${file}`);
    }
  } else {
    lines.push('  - (none recorded)');
  }

  if (isConflicted) {
    lines.push('');
    lines.push('WARNING: Automatic 3-way merge of the salvaged commit onto the current campaign branch conflicted and was aborted.');
    lines.push('The worktree is cleanly positioned at the current campaign branch HEAD (B_now).');
    lines.push(`- salvageRef: ${effectiveSalvageRef || '(unavailable)'}`);
    if (conflictFiles.length > 0) {
      lines.push(`- conflictFiles: ${conflictFiles.join(', ')}`);
    }
    if (effectiveDiffCmd) {
      lines.push(`- Inspect salvaged changes with: \`${effectiveDiffCmd}\``);
    }
    lines.push('Review the salvage diff carefully and reapply any needed completed edits on top of the current branch.');
  } else if (isNotApplied) {
    lines.push('');
    lines.push('NOTE: Salvaged edits were NOT applied to this checkout and exist only on the salvage ref.');
    lines.push(`- salvageRef: ${effectiveSalvageRef || '(unavailable)'}`);
    if (effectiveDiffCmd) {
      lines.push(`- Inspect salvaged changes with: \`${effectiveDiffCmd}\``);
    }
    lines.push('Review the salvage diff carefully and reapply any needed completed edits without redoing finished work.');
  }

  if (priorConflict?.salvageRef) {
    lines.push('');
    lines.push(`NOTE: Edits from an even earlier attempt conflicted and were never merged. They remain on ${priorConflict.salvageRef}.`);
    lines.push(`- Check with \`git diff HEAD...${priorConflict.salvageRef}\` whether anything still needs to be carried over.`);
  }

  lines.push('');
  lines.push('Instructions:');
  if (isNotApplied) {
    lines.push(`1. Run \`git log -n 3\`${effectiveDiffCmd ? ` and \`${effectiveDiffCmd}\`` : ' and `git diff`'} first to inspect the salvaged changes — they are NOT yet present in this checkout.`);
    lines.push('2. Reapply completed edits from the salvage ref — do not redo finished work.');
  } else {
    lines.push('1. Run `git log -n 3` and `git diff` first to inspect what is already present on this branch.');
    lines.push('2. Preserve completed edits from the prior attempt — do not redo finished work.');
  }
  lines.push('3. Finish only the remaining acceptance criteria for this subtask.');
  lines.push('4. Run verification tests before completing.');
  lines.push(`[/${tag}]`);

  return lines.join('\n');
}

/**
 * Delete only `refs/synapse/salvage/<sanitizedTaskId>/<sanitizedSubtaskId>/*`
 * refs for a subtask that has reached a terminal state (`done` or `cancelled`).
 * Fails closed (skips) when `taskId` or `subtaskId` is missing so legacy or
 * cross-task refs are never deleted.
 */
export function cleanupSubtaskSalvageRefs({ projectDir, taskId, subtaskId } = {}) {
  if (!projectDir || !isGitRepo(projectDir)) {
    return { deletedRefs: [], prefix: null, skipped: true };
  }
  assertNotRuntimeTree(projectDir, 'cleanupSubtaskSalvageRefs');

  const prefix = getSubtaskSalvageRefPrefix(taskId, subtaskId);
  if (!prefix) {
    return { deletedRefs: [], prefix: null, skipped: true };
  }

  let listing = '';
  try {
    listing = runGit(projectDir, ['for-each-ref', '--format=%(refname) %(objectname)', prefix]);
  } catch {
    return { deletedRefs: [], prefix, skipped: false };
  }

  const deletedRefs = [];
  for (const line of listing.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.indexOf(' ');
    if (sp <= 0) continue;
    const refName = trimmed.slice(0, sp);
    const sha = trimmed.slice(sp + 1);
    if (!refName.startsWith(`${SALVAGE_REF_PREFIX}/`) || !refName.startsWith(prefix)) continue;
    // Strict depth check: only delete exact 3-segment refs (<taskId>/<subtaskId>/<attemptId>).
    const rel = refName.slice(prefix.length);
    if (!rel || rel.includes('/')) continue;
    if (!FULL_SHA_RE.test(sha)) continue;
    try {
      runGit(projectDir, ['update-ref', '-d', refName, sha]);
      deletedRefs.push(refName);
    } catch (err) {
      log.warn('Failed to delete salvage ref (may have moved concurrently)', {
        projectDir, refName, sha, error: err.message,
      });
    }
  }

  return { deletedRefs, prefix, skipped: false };
}
