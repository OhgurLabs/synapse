// steering-delivery.js — Prompt injection helpers and soft worktree delivery
// for in-flight steering. Interrupt abort/salvage/redispatch stays in
// lifecycle.js so it uses the existing cancelAttempt path and A08
// preserveTimeoutWorktree. This module never emits an RPC.

import { randomBytes } from 'crypto';
import { existsSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createLogger } from '../logger.js';
import { ensureWorktreeDirExcluded } from './git-worktrees.js';
import { resolveSteeringStore } from './steering-store.js';

const log = createLogger('steering-delivery');

export const STEERING_FILE_NAME = '.synapse-steering.md';

const TERMINAL_TASK_STATUSES = new Set(['done', 'failed', 'cancelled']);

export function prependSteeringBlock(prompt, block) {
  const text = String(block || '').trim();
  const body = String(prompt || '');
  if (!text) return body;
  if (body.startsWith(text)) return body;
  return `${text}\n\n${body}`;
}

/**
 * Ack method for a pickup. Interrupt redispatch keeps its own method;
 * a written worktree file is the soft next-turn path; otherwise the
 * block was injected into the prompt only.
 */
export function executionAckMethod({ redispatch = false, fileWritten = false } = {}) {
  if (redispatch) return 'interrupt_redispatch';
  if (fileWritten) return 'worktree+next_turn';
  return 'prompt';
}

/** Positive finite rev, or null so omitted and null warm hashes stay equal. */
export function steeringRevFrom(steering) {
  const rev = steering?.rev;
  return Number.isFinite(rev) && rev > 0 ? rev : null;
}

function emptySteeringContext(projectDir, store = null) {
  return { block: '', rev: 0, directives: [], store, projectDir: projectDir || null };
}

export function readSteeringRev(projectDir, projectId) {
  if (!projectDir || !projectId) return null;
  try {
    const store = resolveSteeringStore(projectDir, projectId);
    if (!store || typeof store.getSteeringRev !== 'function') return null;
    return steeringRevFrom({ rev: store.getSteeringRev({ projectId }) });
  } catch (err) {
    log.warn('Failed to read steering rev', { projectId, error: err?.message });
    return null;
  }
}

export function loadSteeringContext(projectDir, projectId, { campaignId = null, taskId = null } = {}) {
  if (!projectDir || !projectId) return emptySteeringContext(projectDir);
  try {
    const store = resolveSteeringStore(projectDir, projectId);
    if (!store || typeof store.resolveSteering !== 'function') {
      return emptySteeringContext(projectDir);
    }
    const resolved = store.resolveSteering({ projectId, campaignId, taskId });
    const rev = steeringRevFrom(resolved);
    if (rev === null) return emptySteeringContext(projectDir, store);
    return {
      block: typeof resolved?.block === 'string' ? resolved.block : '',
      rev,
      directives: Array.isArray(resolved?.directives) ? resolved.directives : [],
      store,
      projectDir,
    };
  } catch (err) {
    log.warn('Failed to load steering context', { projectId, error: err?.message });
    return emptySteeringContext(projectDir);
  }
}

export function writeSteeringFileAtomic(worktreePath, contents) {
  if (!worktreePath || !existsSync(worktreePath)) {
    throw new Error(`Steering worktree not found: ${worktreePath || ''}`);
  }
  const target = join(worktreePath, STEERING_FILE_NAME);
  const tmp = join(worktreePath, `.${STEERING_FILE_NAME}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(tmp, String(contents ?? ''), 'utf8');
  renameSync(tmp, target);
  return target;
}

export function excludeAndWriteSteeringFile({ projectDir, worktreePath, block }) {
  if (projectDir) ensureWorktreeDirExcluded(projectDir);
  return writeSteeringFileAtomic(worktreePath, block);
}

export function removeSteeringFile(worktreePath) {
  if (!worktreePath) return false;
  const target = join(worktreePath, STEERING_FILE_NAME);
  if (!existsSync(target)) return false;
  unlinkSync(target);
  return true;
}

export function acknowledgeDirectives(store, {
  projectId,
  directives,
  agentId,
  subtaskId,
  method,
  at,
} = {}) {
  if (!store || !Array.isArray(directives) || directives.length === 0) return [];
  const acked = [];
  for (const directive of directives) {
    acked.push(store.acknowledge({
      projectId,
      id: directive.id,
      agentId,
      subtaskId,
      rev: directive.rev,
      method,
      at,
    }));
  }
  return acked;
}

export function affectedTasks(tasks, directive) {
  const active = (Array.isArray(tasks) ? tasks : []).filter(task =>
    task && !TERMINAL_TASK_STATUSES.has(task.status));
  if (!directive || directive.scope === 'project') return active;
  if (directive.scope === 'campaign') return active.filter(task => task.campaignId === directive.targetId);
  if (directive.scope === 'task') return active.filter(task => task.id === directive.targetId);
  return active;
}

export function inFlightSteeringTargets(tasks) {
  const targets = [];
  for (const task of tasks || []) {
    for (const subtask of task?.subtasks || []) {
      if (subtask?.status !== 'claimed' && subtask?.status !== 'executing') continue;
      targets.push({ task, subtask });
    }
  }
  return targets;
}
