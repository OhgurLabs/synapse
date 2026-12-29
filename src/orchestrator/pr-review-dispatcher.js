// src/orchestrator/pr-review-dispatcher.js
// ─────────────────────────────────────────────────────────────────────────────
// PR Workflow Phase 2 — Automated review dispatch
//
// Listens for `pr:opened` events from PrStore. On each event:
//   1. Pick an eligible reviewer agent (role=reviewer, id != PR.author,
//      active, not busy/cooling, not author's own PR)
//   2. Compute the diff: git diff <target>...<source> in projectDir
//   3. Build a review prompt (similar shape to buildAuditPrompt)
//   4. Dispatch via reviewer.send() with a turn limit + timeout
//   5. Parse the response for VERDICT: APPROVED|CHANGES_REQUESTED|COMMENT
//   6. Submit verdict via PrStore.addReview with current sourceBranch HEAD SHA
//
// Design choices (per Phase 2 converged design, deliberation MD section R3):
//   - Direct .send() dispatch matches the strategist pattern (architect.send,
//     researcher.send) — NOT through the campaign/subtask system. The reviewer
//     is invoked as an internal orchestration call, not a discoverable subtask.
//   - Verdict comes from STRUCTURED TEXT response parsing. Matches the existing
//     audit/summary pattern. No new tool surface needed for v1.
//   - Diff is INLINE in the prompt with 24000-char default truncation. Phase 2.5 could
//     switch to tool-call delivery for large diffs.
//   - If no reviewer is available, log warn + post a chat notice. PR stays
//     open; operator can review manually via the existing HTTP endpoints.
//   - Soft-fail at every step. The PR record is the source of truth; a failed
//     review dispatch doesn't corrupt PR state.
// ─────────────────────────────────────────────────────────────────────────────

import { execFile, execFileSync } from 'child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'util';
import { createLogger } from '../logger.js';

const execFileAsync = promisify(execFile);
import { rosterAllowsAgent } from '../roster.js';
import { breakerKeyForAgent, breakerProviderForAgent, quotaKeyForAgent, recordProviderTurn } from './agent-interaction.js';
import { normalizeManualProviderName } from './circuit-breaker.js';
import { PrStore } from '../pr-store.js';
import { isAgentPaused as defaultIsAgentPaused } from './agents.js';
import { resolveSteeringStore } from './steering-store.js';
import { isLocalInference } from '../provider-capabilities.js';
import { validateReviewAuthorizationItems } from './lifecycle.js';

const log = createLogger('pr-review-dispatcher');

/**
 * Re-validate branch names at the review sink. openPR already validates, but
 * computeDiff/getSourceSha must not shell-interpolate even if a future caller
 * bypasses openPR or loads pre-validation PR JSON.
 * @returns {string|null}
 */
function validatedBranch(name, field) {
  try {
    return PrStore.assertValidBranchName(name, field);
  } catch (err) {
    log.warn('rejected invalid branch name', { field, error: err.message });
    return null;
  }
}

const DEFAULT_REVIEW_MAX_TURNS = 5;
export const DEFAULT_DIFF_BUDGET_CHARS = 24000;
export const DEFAULT_REVIEW_TIMEOUT_MS = 5 * 60 * 1000; // 5 min inactivity deadline (also fallback when provider emits no progress)
export const DEFAULT_REVIEW_HARD_CEILING_MS = 30 * 60 * 1000; // 30 min hosted safety ceiling
export const DEFAULT_LOCAL_REVIEW_HARD_CEILING_MS = 60 * 60 * 1000; // 60 min local-inference safety ceiling
const DEFAULT_REVIEW_MAX_IDENTICAL_PROGRESS = 6; // consecutive identical chunks/tool calls before aborting as stall loop

/**
 * Resolve inactivity deadline and hard ceiling for a PR review dispatch.
 * Preserves explicit config limits while letting actively progressing reviews
 * cross the 5-minute inactivity mark up to a bounded safety ceiling.
 * Providers that never emit progress events stop at `inactivityMs`.
 */
export function resolveReviewTimeouts(reviewer, prConfig = {}) {
  const configuredTimeout = Number(prConfig?.reviewTimeoutMs);
  const hasExplicitTimeout = Number.isFinite(configuredTimeout) && configuredTimeout > 0;
  const configuredInactivity = Number(prConfig?.reviewInactivityTimeoutMs);
  let inactivityMs = (Number.isFinite(configuredInactivity) && configuredInactivity > 0)
    ? configuredInactivity
    : (hasExplicitTimeout ? configuredTimeout : DEFAULT_REVIEW_TIMEOUT_MS);

  const configuredHardCeiling = Number(prConfig?.reviewHardCeilingMs);
  const hasExplicitHardCeiling = Number.isFinite(configuredHardCeiling) && configuredHardCeiling > 0;
  const configuredLocalCeiling = Number(prConfig?.localReviewHardCeilingMs);
  const local = isLocalInference(reviewer);

  let defaultHardCeiling;
  if (local) {
    defaultHardCeiling = (Number.isFinite(configuredLocalCeiling) && configuredLocalCeiling > 0)
      ? configuredLocalCeiling
      : DEFAULT_LOCAL_REVIEW_HARD_CEILING_MS;
  } else if (hasExplicitTimeout && configuredTimeout < DEFAULT_REVIEW_TIMEOUT_MS) {
    defaultHardCeiling = Math.max(inactivityMs * 4, inactivityMs);
  } else {
    defaultHardCeiling = DEFAULT_REVIEW_HARD_CEILING_MS;
  }

  const hardCeilingMs = hasExplicitHardCeiling
    ? configuredHardCeiling
    : Math.max(inactivityMs, defaultHardCeiling);
  inactivityMs = Math.min(inactivityMs, hardCeilingMs);
  return { inactivityMs, hardCeilingMs };
}

function stableSignatureValue(val) {
  if (val == null) return '';
  if (typeof val === 'string') return val.trim().replace(/\s+/g, ' ').slice(0, 500);
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    if (Array.isArray(val)) return '[' + val.map(stableSignatureValue).join(',') + ']';
    const keys = Object.keys(val).sort();
    return '{' + keys.map(k => `${k}:${stableSignatureValue(val[k])}`).join(',') + '}';
  } catch {
    return String(val).slice(0, 500);
  }
}

/**
 * Classify an onActivity progress notification from a reviewer harness.
 * Heartbeats, zero-byte notifications, and whitespace-only chunks are ignored.
 * Meaningful text/tool events carry a normalized signature for loop detection.
 */
const RAW_STREAMING_TOOL_FRAME_RE = /"type"\s*:\s*"(?:tool_execution_update|tool_execution_end|tool_result)"/i;
function isRawStreamingToolFrame(norm) {
  return Boolean(norm && norm.startsWith('{') && RAW_STREAMING_TOOL_FRAME_RE.test(norm));
}

export function classifyReviewProgress(event) {
  if (event == null || event === false) return { meaningful: false, signature: null };
  if (typeof event === 'number') {
    return (Number.isFinite(event) && event > 0)
      ? { meaningful: true, signature: null }
      : { meaningful: false, signature: null };
  }
  if (Buffer.isBuffer(event)) {
    const norm = event.toString('utf8', 0, 512).trim().replace(/\s+/g, ' ');
    if (!norm) return { meaningful: false, signature: null };
    if (isRawStreamingToolFrame(norm)) return { meaningful: true, signature: null };
    return { meaningful: true, signature: `text:${norm.slice(0, 500)}` };
  }
  if (typeof event === 'string') {
    const norm = event.trim().replace(/\s+/g, ' ');
    if (!norm) return { meaningful: false, signature: null };
    if (isRawStreamingToolFrame(norm)) return { meaningful: true, signature: null };
    return { meaningful: true, signature: `text:${norm.slice(0, 500)}` };
  }
  if (typeof event === 'object') {
    const kind = String(event.kind || event.type || '').trim().toLowerCase();
    if (event.heartbeat === true || kind === 'heartbeat' || kind === 'ping' || kind === 'keepalive') {
      return { meaningful: false, signature: null };
    }
    if (event.signature != null) {
      const sig = stableSignatureValue(event.signature);
      return sig ? { meaningful: true, signature: `sig:${sig}` } : { meaningful: false, signature: null };
    }
    const isStreamingToolOutput = kind === 'tool_execution_update' || kind === 'tool_execution_end' || kind === 'tool_result';
    if (!isStreamingToolOutput && (event.tool || event.toolName)) {
      const toolName = String(event.tool || event.toolName).trim();
      if (!toolName) return { meaningful: false, signature: null };
      const argPayload = event.args ?? event.input ?? event.params ?? event.target ?? event.path ?? '';
      const hasArgs = argPayload !== '' && argPayload !== null && argPayload !== undefined;
      return {
        meaningful: true,
        signature: hasArgs ? `tool:${toolName}:${stableSignatureValue(argPayload)}` : null,
      };
    }
    for (const key of ['text', 'chunk', 'delta', 'message']) {
      if (typeof event[key] === 'string') {
        const norm = event[key].trim().replace(/\s+/g, ' ');
        if (!norm) return { meaningful: false, signature: null };
        if (isStreamingToolOutput || isRawStreamingToolFrame(norm)) {
          return { meaningful: true, signature: null };
        }
        return { meaningful: true, signature: `text:${norm.slice(0, 500)}` };
      }
    }
    if (Number.isFinite(event.bytes) && event.bytes > 0) {
      return { meaningful: true, signature: null };
    }
  }
  return { meaningful: false, signature: null };
}
const DEFAULT_MAX_ATTEMPTS_PER_REVIEWER = 2;
const DEFAULT_RETRY_BASE_BACKOFF_MS = 60 * 1000; // 1 min base exponential backoff
const DEFAULT_RETRY_MAX_BACKOFF_MS = 15 * 60 * 1000; // 15 min max exponential backoff
const DEFAULT_TIMEOUT_COOLDOWN_MS = 15 * 60 * 1000; // 15 min local PR-timeout cooldown
const DEFAULT_TIMEOUT_STREAK_THRESHOLD = 2; // consecutive timeouts before local cooldown
const DEFAULT_MAX_TRACKED_PRS = 500; // bounded cap for per-PR failure tracking Map
const DEFAULT_MAX_RECOVERY_ROUNDS = 2; // bounded fresh rounds after exhaustion on a meaningful eligibility change

// Verdict markers the reviewer agent must include on the final non-empty line.
const VERDICT_REGEX = /^\s*VERDICT:\s*(APPROVED|CHANGES[\s_-]?REQUESTED|COMMENT)\s*$/i;
const FENCE_OPEN_REGEX = /^\s*(`{3,}|~{3,})(.*)$/;
const AUTHORIZATION_KEY_RE = /"authorization(?:Items)?"\s*:/;
const IGNORED_FENCE_LANG_RE = /^(?:diff|patch)\b/i;

function normalizeVerdict(rawVerdict) {
  const v = rawVerdict.toUpperCase().replace(/[\s_-]/g, '');
  if (v === 'APPROVED') return 'approved';
  if (v === 'CHANGESREQUESTED') return 'changes-requested';
  // Phase 1.1 enum is 'commented' (past tense); must match PrStore.REVIEW_STATUSES
  return 'commented';
}

/**
 * Extract JSON object blocks containing "authorization" or "authorizationItems"
 * from review body lines before the final verdict marker. Ignores diff lines
 * (+/-), blockquotes (>), diff/patch fences, and inline backtick examples.
 * Returns { blocks: string[], truncated: boolean }.
 */
function extractAuthorizationBlocks(lines, endIdx) {
  const blocks = [];
  const proseLines = [];
  let activeFence = null;
  let fenceLines = [];

  const scanTextForJsonObjects = (text) => {
    let i = 0;
    while (i < text.length) {
      if (text[i] !== '{') { i += 1; continue; }
      const start = i;
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (; i < text.length; i += 1) {
        const ch = text[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            const candidate = text.slice(start, i + 1);
            if (AUTHORIZATION_KEY_RE.test(candidate)) blocks.push(candidate);
            i += 1;
            break;
          }
        }
      }
      if (depth > 0) {
        const tail = text.slice(start);
        if (AUTHORIZATION_KEY_RE.test(tail)) return { truncated: true };
        break;
      }
    }
    return { truncated: false };
  };

  for (let i = 0; i < endIdx; i += 1) {
    const raw = lines[i].text;
    if (activeFence) {
      const closeRe = new RegExp(`^\\s*${activeFence.char}{${activeFence.len},}\\s*$`);
      if (closeRe.test(raw)) {
        if (!activeFence.ignored) {
          const fencedText = fenceLines.join('\n');
          if (AUTHORIZATION_KEY_RE.test(fencedText)) {
            const beforeLen = blocks.length;
            const res = scanTextForJsonObjects(fencedText);
            if (res.truncated) return { blocks: [], truncated: true };
            if (blocks.length === beforeLen) {
              blocks.push(fencedText.trim());
            }
          }
        }
        activeFence = null;
        fenceLines = [];
      } else {
        fenceLines.push(raw);
      }
      continue;
    }
    const fenceOpen = raw.match(FENCE_OPEN_REGEX);
    if (fenceOpen) {
      const char = fenceOpen[1][0];
      const info = (fenceOpen[2] || '').trim();
      if (char !== '`' || !info.includes('`')) {
        activeFence = { char, len: fenceOpen[1].length, ignored: IGNORED_FENCE_LANG_RE.test(info) };
        fenceLines = [];
        continue;
      }
    }
    if (/^\s*[+\->]/.test(raw)) continue;
    const withoutInlineCode = raw.replace(/`[^`]*`/g, '');
    proseLines.push(withoutInlineCode);
  }

  if (proseLines.length > 0) {
    const res = scanTextForJsonObjects(proseLines.join('\n'));
    if (res.truncated) return { blocks: [], truncated: true };
  }
  return { blocks, truncated: false };
}

/**
 * Parse and validate optional structured authorization blocks alongside the
 * final verdict. Returns { ok: false } to fail closed on malformed, truncated,
 * or invalid non-defect authorization items. Disguised defects and mixed real
 * findings downgrade the verdict to 'changes-requested' and keep quality
 * findings separate from authorization items.
 */
function parseAuthorizationFromBody(lines, lastIdx, finalStatus) {
  const extracted = extractAuthorizationBlocks(lines, lastIdx);
  if (extracted.truncated) return { ok: false };
  if (extracted.blocks.length === 0) return { ok: true, hasAuth: false, status: finalStatus };

  const rawAuthValues = [];
  const findings = [];
  for (const block of extracted.blocks) {
    let obj;
    try {
      obj = JSON.parse(block);
    } catch {
      return { ok: false };
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false };
    if (Object.hasOwn(obj, 'authorizationItems')) rawAuthValues.push(obj.authorizationItems);
    if (Object.hasOwn(obj, 'authorization')) rawAuthValues.push(obj.authorization);
    if (Object.hasOwn(obj, 'findings')) {
      if (!Array.isArray(obj.findings)) return { ok: false };
      findings.push(...obj.findings);
    }
  }
  if (rawAuthValues.length === 0) return { ok: true, hasAuth: false, status: finalStatus };

  const items = [];
  const errors = [];
  for (const val of rawAuthValues) {
    const res = validateReviewAuthorizationItems(val);
    items.push(...res.items);
    errors.push(...res.errors);
  }
  const otherErrors = errors.filter(e => !e.startsWith('defect_disguised_as_authorization'));
  if (otherErrors.length > 0) return { ok: false };

  const disguisedErrors = errors.filter(e => e.startsWith('defect_disguised_as_authorization'));
  if (disguisedErrors.length > 0) {
    for (const item of items) {
      const itemRes = validateReviewAuthorizationItems([item]);
      if (itemRes.errors.some(e => e.startsWith('defect_disguised_as_authorization'))) {
        findings.push({
          severity: item.severity || 'moderate',
          file: item.file || null,
          line: item.line || null,
          issue: item.issue || item.description || item.reason || item.authority,
          fix: item.fix || item.suggestion || null,
        });
      }
    }
  }

  const status = findings.length > 0 ? 'changes-requested' : finalStatus;
  if (items.length === 0 && findings.length === 0 && errors.length === 0) {
    return { ok: true, hasAuth: false, status };
  }
  return {
    ok: true,
    hasAuth: true,
    status,
    ...(items.length > 0 ? { authorizationItems: items } : {}),
    ...(findings.length > 0 ? { findings } : {}),
    ...(errors.length > 0 ? { authorizationErrors: errors } : {}),
  };
}

/**
 * Parse the reviewer agent's text response for a verdict marker.
 * Only the final non-empty line is accepted (anchored full-line match, ignoring
 * trailing blank lines), matching the contract in buildReviewPrompt.
 * Returns null (fail closed) if the final non-empty line is not a valid verdict
 * marker, sits inside an unclosed fenced code block, conflicts with an
 * earlier unquoted standalone verdict line, or carries malformed/invalid
 * authorizationItems. Fenced code blocks, diff lines (+/-), blockquotes (>),
 * and inline backtick spans are ignored during the earlier-line conflict scan.
 * Returns { status, summary, authorizationItems?, findings?, authorizationErrors? }
 * on success, null on failure.
 *
 * Why the regex tolerates "CHANGES REQUESTED" + "CHANGES_REQUESTED" +
 * "CHANGES-REQUESTED": different agents normalize formatting differently
 * (claude tends to use spaces, codex uses underscores). Matching all three
 * avoids the brittle "verbatim VERDICT: CHANGES_REQUESTED required" trap.
 */
export function parseVerdict(responseText) {
  if (!responseText || typeof responseText !== 'string') return null;

  const lines = [];
  const lineRe = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  let lm;
  while ((lm = lineRe.exec(responseText)) !== null) {
    if (lm[0].length === 0) break;
    lines.push({ text: lm[1], start: lm.index });
  }

  let lastIdx = lines.length - 1;
  while (lastIdx >= 0 && lines[lastIdx].text.trim().length === 0) {
    lastIdx -= 1;
  }
  if (lastIdx < 0) return null;

  const lastLine = lines[lastIdx];
  const finalMatch = lastLine.text.match(VERDICT_REGEX);
  if (!finalMatch) return null;
  const finalStatus = normalizeVerdict(finalMatch[1]);

  let activeFence = null;
  for (let i = 0; i < lastIdx; i += 1) {
    const raw = lines[i].text;
    if (activeFence) {
      const closeRe = new RegExp(`^\\s*${activeFence.char}{${activeFence.len},}\\s*$`);
      if (closeRe.test(raw)) activeFence = null;
      continue;
    }
    const fenceOpen = raw.match(FENCE_OPEN_REGEX);
    if (fenceOpen) {
      const char = fenceOpen[1][0];
      const info = fenceOpen[2] || '';
      // CommonMark: backtick fence info strings cannot contain backticks
      // (avoids treating single-line ```inline``` as opening a fence).
      if (char !== '`' || !info.includes('`')) {
        activeFence = { char, len: fenceOpen[1].length };
        continue;
      }
    }
    // Ignore diff lines (+/-), blockquotes (>), and inline backtick spans.
    if (/^\s*[+\->]/.test(raw)) continue;
    const withoutInlineCode = raw.replace(/`[^`]*`/g, '');
    if (withoutInlineCode !== raw) continue;
    const earlierMatch = raw.match(VERDICT_REGEX);
    if (earlierMatch && normalizeVerdict(earlierMatch[1]) !== finalStatus) {
      return null;
    }
  }
  if (activeFence) return null;

  const auth = parseAuthorizationFromBody(lines, lastIdx, finalStatus);
  if (!auth.ok) return null;

  // Summary is everything strictly BEFORE the final matched verdict line.
  const summary = responseText.slice(0, lastLine.start).trim() || '(no summary provided)';
  if (!auth.hasAuth) return { status: auth.status, summary };
  return {
    status: auth.status,
    summary,
    ...(auth.authorizationItems ? { authorizationItems: auth.authorizationItems } : {}),
    ...(auth.findings ? { findings: auth.findings } : {}),
    ...(auth.authorizationErrors ? { authorizationErrors: auth.authorizationErrors } : {}),
  };
}

/**
 * Run git diff target..source in the project dir; truncate over budget.
 * Returns null on git error (not a repo, branches missing, etc.).
 */
export function computeDiff(projectDir, targetBranch, sourceBranch, budgetChars = DEFAULT_DIFF_BUDGET_CHARS) {
  const target = validatedBranch(targetBranch, 'targetBranch');
  const source = validatedBranch(sourceBranch, 'sourceBranch');
  if (!target || !source) return null;
  try {
    // argv array — never shell. Range is a single git revspec argument.
    const diff = execFileSync(
      'git',
      ['diff', '--no-color', `${target}...${source}`, '--'],
      {
        cwd: projectDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 1024 * 1024 * 4,
      },
    );
    if (diff.length === 0) return '(no changes between branches)';
    if (diff.length > budgetChars) {
      return diff.slice(0, budgetChars) + '\n\n... (diff truncated at ' + budgetChars + ' chars)';
    }
    return diff;
  } catch (err) {
    log.warn('computeDiff failed', { projectDir, targetBranch: target, sourceBranch: source, error: err.message });
    return null;
  }
}

/**
 * Async variant of computeDiff using promisify(execFile).
 * Preserves branch validation, --no-color, maxBuffer, empty marker, and truncation.
 * Returns null on git error.
 */
export async function computeDiffAsync(projectDir, targetBranch, sourceBranch, budgetChars = DEFAULT_DIFF_BUDGET_CHARS) {
  const target = validatedBranch(targetBranch, 'targetBranch');
  const source = validatedBranch(sourceBranch, 'sourceBranch');
  if (!target || !source) return null;
  try {
    // argv array — never shell. Range is a single git revspec argument.
    const { stdout: diff } = await execFileAsync(
      'git',
      ['diff', '--no-color', `${target}...${source}`, '--'],
      {
        cwd: projectDir,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024 * 4,
      },
    );
    if (diff.length === 0) return '(no changes between branches)';
    if (diff.length > budgetChars) {
      return diff.slice(0, budgetChars) + '\n\n... (diff truncated at ' + budgetChars + ' chars)';
    }
    return diff;
  } catch (err) {
    log.warn('computeDiffAsync failed', { projectDir, targetBranch: target, sourceBranch: source, error: err.message });
    return null;
  }
}

const COMMIT_SHA_REGEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/**
 * Validate that a resolved commit SHA is a non-empty 40- or 64-char hex digest.
 * @returns {string|null}
 */
function validateCommitSha(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return COMMIT_SHA_REGEX.test(trimmed) ? trimmed : null;
}

/**
 * Read source branch HEAD SHA for approval-binding. Returns null on git error
 * or if git output is not a valid 40- or 64-char hex commit SHA.
 */
function getSourceSha(projectDir, sourceBranch) {
  const source = validatedBranch(sourceBranch, 'sourceBranch');
  if (!source) return null;
  try {
    const out = execFileSync('git', ['rev-parse', source], {
      cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    const sha = validateCommitSha(out);
    if (!sha) {
      log.warn('getSourceSha returned invalid commit SHA', { projectDir, sourceBranch: source, output: String(out).trim().slice(0, 80) });
    }
    return sha;
  } catch (err) {
    log.warn('getSourceSha failed', { projectDir, sourceBranch: source, error: err.message });
    return null;
  }
}

/**
 * Async variant of getSourceSha using promisify(execFile) for approval-binding.
 * Preserves branch validation and exact SHA validation. Returns null on git error
 * or if git output is not a valid 40- or 64-char hex commit SHA.
 */
export async function getSourceShaAsync(projectDir, sourceBranch) {
  const source = validatedBranch(sourceBranch, 'sourceBranch');
  if (!source) return null;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', source], {
      cwd: projectDir,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 4,
    });
    const sha = validateCommitSha(stdout);
    if (!sha) {
      log.warn('getSourceShaAsync returned invalid commit SHA', { projectDir, sourceBranch: source, output: String(stdout).trim().slice(0, 80) });
    }
    return sha;
  } catch (err) {
    log.warn('getSourceShaAsync failed', { projectDir, sourceBranch: source, error: err.message });
    return null;
  }
}

/**
 * Build the review-mode prompt. Matches buildAuditPrompt's shape:
 * persona (if available) → MODE marker → context → verdict instruction → diff.
 */
export function buildReviewPrompt(reviewerAgent, pr, diff, projectId, steeringBlock = '') {
  const lines = [];
  if (reviewerAgent?.persona) {
    lines.push(reviewerAgent.persona);
    lines.push('---');
  }
  lines.push('MODE: PR REVIEW');
  lines.push(`PR: ${pr.id}`);
  lines.push(`Project: ${projectId}`);
  lines.push(`Branch: ${pr.sourceBranch} → ${pr.targetBranch}`);
  lines.push(`Author: ${pr.author}${pr.authorRole ? ` (${pr.authorRole})` : ''}`);
  if (pr.title) lines.push(`Title: ${pr.title}`);
  if (pr.description) lines.push(`Description: ${pr.description}`);
  if (pr.verificationProof) {
    const vp = pr.verificationProof;
    lines.push('');
    lines.push('--- ATTACHED VERIFICATION PROOF ---');
    lines.push(`Overall Pass: ${vp.overallPass ? 'YES' : 'NO'} | Files Changed: ${vp.filesChanged ?? 'n/a'} | Smoke Import: ${vp.smokeImportPass === undefined ? 'n/a' : (vp.smokeImportPass ? 'PASS' : 'FAIL')}`);
    if (vp.verifyCommand) lines.push(`Verify Command: ${vp.verifyCommand} (${vp.verifyPass ? 'PASS' : 'FAIL'})`);
    if (vp.verifyOutput) lines.push(`Verify Output: ${String(vp.verifyOutput).slice(0, 400)}`);
    lines.push('--- END PROOF ---');
  }
  lines.push('');
  lines.push('Perform a single-pass Two-Axis Review on the diff below:');
  lines.push('[Axis 1: Spec, Done Criteria & Verification]');
  lines.push('- Correctness: does the change actually deliver what the PR title/description and done criteria require?');
  lines.push('- Verification: are tests/checks present, meaningful, and green for the changed behavior?');
  lines.push('[Axis 2: Repo Standards, Safety & Smells]');
  lines.push('- Quality & Conventions: check AGENTS.md / surrounding style, missed edge cases, silent error swallowing, or race conditions.');
  lines.push('- Safety: any destructive operations, secret leaks, unprotected main-branch writes, or governance violations?');
  lines.push('');
  lines.push('On the LAST LINE of your response, output EXACTLY one of:');
  lines.push('  VERDICT: APPROVED');
  lines.push('  VERDICT: CHANGES_REQUESTED');
  lines.push('  VERDICT: COMMENT');
  lines.push('Above that line, write your review summary in 1–3 paragraphs.');
  lines.push('');
  lines.push('Missing permission is not a defect. If the change is correct but touches a protected or control file that only the operator may promote, keep VERDICT: APPROVED and include a separate JSON block above the VERDICT line:');
  lines.push('```json');
  lines.push('{"authorizationItems": [{"file": "path/to/protected-file", "authority": "operator approval", "reason": "why it needs the operator"}], "findings": []}');
  lines.push('```');
  lines.push('Report every real defect in "findings" with VERDICT: CHANGES_REQUESTED, never as an authorization item.');
  lines.push('');
  const steeringText = String(steeringBlock || '').trim();
  if (steeringText) {
    lines.push('--- STEERING (binding review criteria) ---');
    lines.push('These operator steering directives are binding review criteria. Do not approve a diff that violates them.');
    lines.push(steeringText);
    lines.push('--- END STEERING ---');
    lines.push('');
  }
  lines.push('--- DIFF ---');
  lines.push(diff || '(diff unavailable)');
  lines.push('--- END DIFF ---');
  return lines.join('\n');
}

function parseAttemptCount(raw, fallback) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, raw);
  if (raw && typeof raw === 'object') {
    if (typeof raw.attempts === 'number' && Number.isFinite(raw.attempts)) return Math.max(0, raw.attempts);
    if (typeof raw.count === 'number' && Number.isFinite(raw.count)) return Math.max(0, raw.count);
  }
  return fallback;
}

// A durable reviewDispatch record is keyed by a source SHA the store accepts (pr-store DISPATCH_SHA).
const RECORD_SHA_RE = /^[A-Za-z0-9]{1,64}$/;
// PR statuses an automatic review can still run for. merged and closed are terminal.
const REVIEWABLE_PR_STATUSES = Object.freeze(['open', 'approved', 'changes-requested']);

// Wake time (ms) that a projectAdmission decision advertises, or NaN when it names none.
function admissionWakeAtMs(admission) {
  const wake = admission?.nextWakeAt || admission?.nextOffPeakAt || admission?.nextResetAt;
  return wake ? Date.parse(wake) : NaN;
}

// Why projectAdmission denied an agent: a project-wide hold, otherwise a provider quota or window limit.
function admissionDenialReason(stateManager, projectId, admission, nowMs) {
  if (admission?.code === 'project_lifecycle_hold'
    || stateManager?.isProjectAdmittedForAutonomousWork?.(projectId, nowMs) === false) {
    return 'project_held';
  }
  return 'quota_exhausted';
}

// The selectReviewer wake hint for a denied projectAdmission decision, or null when it names
// no future wake (the caller then falls back to bounded backoff).
function admissionWakeMeta(admission, reason, nowMs) {
  const wakeAtMs = admissionWakeAtMs(admission);
  if (!Number.isFinite(wakeAtMs) || wakeAtMs <= nowMs) return null;
  return reason === 'project_held'
    ? { projectHoldWakeAtMs: wakeAtMs, hasUnknownWakeCandidate: false }
    : { quotaWakeAtMs: wakeAtMs, hasUnknownWakeCandidate: false };
}

/**
 * Eligibility filter for review candidates.
 *
 * Rules:
 *   - id !== PR.author (R1 reviewer != author invariant; addReview enforces too)
 *   - role === 'reviewer' (preferred) or role === 'architect' with 'review' skill
 *   - _status === 'active'  (not inactive/paused/failed)
 *   - not governor
 *   - not busy             (no in-flight cookie)
 *   - not cooling          (circuit-breaker / cooldown)
 *   - project roster & admission checks, pace gate
 *
 * Optional deps fields for rotation/backoff:
 *   - excludeReviewers (Set|Array): reviewer IDs skipped completely.
 *   - deprioritizeReviewers (Set|Map): reviewer IDs tried only after all healthy
 *     eligible candidates across every tier are exhausted. If a Map, values may
 *     be numeric attempt counts (or objects with attempts/count).
 *   - failedAttemptsByReviewer (Map|Object): per-reviewer failure counts used to
 *     deprioritize failing reviewers and order fallback by fewest attempts first
 *     (breaking ties by tier/cross-provider order).
 *
 * When eligible candidates existed but every one was excluded, sets
 * outMeta.allExcluded = true.
 */
export function selectReviewer(deps, projectId, authorId, outMeta = null) {
  const {
    getAgents,
    busyAgents,
    isAgentCoolingDown,
    isAgentPaused,
    stateManager,
    circuitBreaker,
    isPaceAllowed,
    excludeReviewers,
    deprioritizeReviewers,
    failedAttemptsByReviewer,
    now = Date.now,
  } = deps;
  const checkNow = typeof now === 'function' ? now() : Date.now();
  const checkPaused = typeof isAgentPaused === 'function' ? isAgentPaused : defaultIsAgentPaused;
  const excludedSet = excludeReviewers instanceof Set
    ? excludeReviewers
    : (Array.isArray(excludeReviewers) ? new Set(excludeReviewers) : new Set());
  const deprioSetOrMap = (deprioritizeReviewers instanceof Set || deprioritizeReviewers instanceof Map)
    ? deprioritizeReviewers
    : null;
  const hasFailedMap = failedAttemptsByReviewer instanceof Map;
  const hasFailedObj = !hasFailedMap && failedAttemptsByReviewer != null && typeof failedAttemptsByReviewer === 'object';

  const getFailedEntry = (id) => {
    if (hasFailedMap) {
      return failedAttemptsByReviewer.has(id) ? { found: true, value: failedAttemptsByReviewer.get(id) } : { found: false };
    }
    if (hasFailedObj && Object.prototype.hasOwnProperty.call(failedAttemptsByReviewer, id)) {
      return { found: true, value: failedAttemptsByReviewer[id] };
    }
    return { found: false };
  };

  const isDeprioritized = (id) => {
    if (deprioSetOrMap && deprioSetOrMap.has(id)) return true;
    const entry = getFailedEntry(id);
    return entry.found && parseAttemptCount(entry.value, 0) > 0;
  };

  const getAttemptCount = (id) => {
    const entry = getFailedEntry(id);
    if (entry.found) return parseAttemptCount(entry.value, 1);
    if (deprioSetOrMap instanceof Map && deprioSetOrMap.has(id)) {
      return parseAttemptCount(deprioSetOrMap.get(id), 1);
    }
    return 1;
  };

  const agents = getAgents();
  const authorProvider = authorId && agents[authorId] ? agents[authorId].provider : null;
  const projRoster = stateManager?.getProject?.(projectId)?.agents || null;
  let paceDeferredMinSec = Infinity;
  let quotaWakeAtMs = Infinity;
  let projectHoldWakeAtMs = Infinity;
  let hasUnknownWakeCandidate = false;
  let structuralCandidates = 0;

  const rejectionReasons = (id, agent, tierIndex, recordWake = false) => {
    const reasons = [];
    let admissionWakeMs = NaN;
    if (!agent) return ['role'];
    if (tierIndex === -1 || agent.role === 'governor') reasons.push('role');
    if (id === authorId) reasons.push('author');
    if (projRoster && !rosterAllowsAgent(projRoster, id, agent, 'reviewer')) reasons.push('roster');
    // Structurally ineligible agents (PR author, off-roster, governor/wrong role) must
    // short-circuit before transient checks so they never pollute pace/quota/hold wake metadata.
    if (reasons.length > 0) return reasons;
    if ((agent._status && agent._status !== 'active')
      || agent.status === 'inactive' || agent.status === 'failed' || agent.status === 'paused' || agent.paused === true
      || checkPaused(id)) {
      reasons.push('reviewer_paused');
    }
    if (stateManager?.isProjectAdmittedForAutonomousWork?.(projectId, checkNow, quotaKeyForAgent(agent)) === false) {
      const admission = stateManager?.projectAdmission?.(projectId, { now: checkNow, provider: quotaKeyForAgent(agent), includeNext: true });
      reasons.push(admissionDenialReason(stateManager, projectId, admission, checkNow));
      const parsedWake = admissionWakeAtMs(admission);
      if (Number.isFinite(parsedWake)) admissionWakeMs = parsedWake;
    }
    if (busyAgents && busyAgents.has && busyAgents.has(id)) reasons.push('reviewer_busy');
    if (isAgentCoolingDown && isAgentCoolingDown(id, projectId)) reasons.push('reviewer_cooldown');
    if (circuitBreaker && typeof circuitBreaker.getStateProvider === 'function') {
      const bKey = breakerKeyForAgent(agent);
      const bProvider = breakerProviderForAgent(agent);
      if (circuitBreaker.getStateProvider(bProvider) === 'open'
        || (bKey && bKey !== bProvider && circuitBreaker.getStateProvider(bKey) === 'open')) {
        reasons.push('breaker_open');
      }
    }
    if (typeof isPaceAllowed === 'function') {
      const p = isPaceAllowed(agent.provider, agent.model, { agent });
      if (!p.allowed) {
        reasons.push('pace_limited');
        if (recordWake && Number.isFinite(p.nextFreeSec) && p.nextFreeSec < paceDeferredMinSec) {
          paceDeferredMinSec = p.nextFreeSec;
        }
      }
    }
    if (excludedSet.has(id)) reasons.push('reviewers_backed_off');
    if (recordWake) {
      const isQuotaBlocked = reasons.includes('quota_exhausted');
      const isHoldBlocked = reasons.includes('project_held');
      const hasKnownAdmissionWake = (isQuotaBlocked || isHoldBlocked)
        && Number.isFinite(admissionWakeMs) && admissionWakeMs > checkNow;
      if (hasKnownAdmissionWake) {
        if (isHoldBlocked && admissionWakeMs < projectHoldWakeAtMs) projectHoldWakeAtMs = admissionWakeMs;
        if (isQuotaBlocked && admissionWakeMs < quotaWakeAtMs) quotaWakeAtMs = admissionWakeMs;
      } else if (reasons.length > 0) {
        hasUnknownWakeCandidate = true;
      }
    }
    return reasons;
  };

  const isEligible = (id, agent) => {
    if (id === authorId) return false;
    if (!agent) return false;
    if (agent._status && agent._status !== 'active') return false;
    if (agent.status === 'inactive' || agent.status === 'failed' || agent.status === 'paused' || agent.paused === true) return false;
    if (checkPaused(id)) return false;
    if (agent.role === 'governor') return false;
    if (stateManager?.isProjectAdmittedForAutonomousWork?.(projectId, checkNow, quotaKeyForAgent(agent)) === false) return false;
    if (projRoster && !rosterAllowsAgent(projRoster, id, agent, 'reviewer')) return false;
    if (busyAgents && busyAgents.has && busyAgents.has(id)) return false;
    if (isAgentCoolingDown && isAgentCoolingDown(id, projectId)) return false;
    if (circuitBreaker && typeof circuitBreaker.getStateProvider === 'function') {
      const bKey = breakerKeyForAgent(agent);
      const bProvider = breakerProviderForAgent(agent);
      if (circuitBreaker.getStateProvider(bProvider) === 'open') return false;
      if (bKey && bKey !== bProvider && circuitBreaker.getStateProvider(bKey) === 'open') return false;
    }
    if (typeof isPaceAllowed === 'function') {
      const p = isPaceAllowed(agent.provider, agent.model, { agent });
      if (!p.allowed) {
        if (!excludedSet.has(id) && Number.isFinite(p.nextFreeSec) && p.nextFreeSec < paceDeferredMinSec) {
          paceDeferredMinSec = p.nextFreeSec;
        }
        return false;
      }
    }
    return true;
  };

  const tiers = [
    (id, a) => a.role === 'reviewer' && (!authorProvider || a.provider !== authorProvider),
    (id, a) => a.role === 'reviewer',
    (id, a) => a.role === 'architect' && Array.isArray(a.skills) && a.skills.includes('review') && (!authorProvider || a.provider !== authorProvider),
    (id, a) => a.role === 'architect' && Array.isArray(a.skills) && a.skills.includes('review'),
  ];
  const getTierIndex = (id, agent) => {
    for (let i = 0; i < tiers.length; i++) {
      if (tiers[i](id, agent)) return i;
    }
    return -1;
  };

  const healthyByTier = tiers.map(() => []);
  const deprioritized = [];
  let excludedEligibleCount = 0;
  const rejections = [];

  for (const [id, agent] of Object.entries(agents)) {
    if (!agent) continue;
    const tierIndex = getTierIndex(id, agent);
    const structurallyEligible = tierIndex !== -1 && id !== authorId && agent.role !== 'governor'
      && (!projRoster || rosterAllowsAgent(projRoster, id, agent, 'reviewer'));
    if (structurallyEligible) structuralCandidates++;
    if (outMeta && tierIndex !== -1) {
      const reasons = rejectionReasons(id, agent, tierIndex, structurallyEligible && !excludedSet.has(id));
      if (reasons.length) rejections.push({ id, reasons });
    }
    if (tierIndex === -1) continue;
    if (!isEligible(id, agent)) continue;
    if (excludedSet.has(id)) {
      excludedEligibleCount++;
      continue;
    }
    if (isDeprioritized(id)) {
      deprioritized.push({ id, agent, tierIndex, attempts: getAttemptCount(id) });
    } else {
      healthyByTier[tierIndex].push({ id, agent });
    }
  }

  for (let i = 0; i < healthyByTier.length; i++) {
    if (healthyByTier[i].length > 0) {
      const { id, agent } = healthyByTier[i][0];
      agent.id ??= id;
      return agent;
    }
  }

  if (deprioritized.length > 0) {
    deprioritized.sort((a, b) => (a.attempts - b.attempts) || (a.tierIndex - b.tierIndex));
    const { id, agent } = deprioritized[0];
    agent.id ??= id;
    return agent;
  }

  if (outMeta) {
    if (excludedEligibleCount > 0) {
      outMeta.allExcluded = true;
    }
    if (Number.isFinite(paceDeferredMinSec)) {
      outMeta.paceDeferred = true;
      outMeta.nextFreeSec = paceDeferredMinSec;
    }
    if (Number.isFinite(quotaWakeAtMs)) {
      outMeta.quotaWakeAtMs = quotaWakeAtMs;
    }
    if (Number.isFinite(projectHoldWakeAtMs)) {
      outMeta.projectHoldWakeAtMs = projectHoldWakeAtMs;
    }
    const earliestWakeAtMs = Math.min(quotaWakeAtMs, projectHoldWakeAtMs);
    if (Number.isFinite(earliestWakeAtMs)) {
      outMeta.nextWakeAtMs = earliestWakeAtMs;
    }
    outMeta.hasUnknownWakeCandidate = hasUnknownWakeCandidate;
    outMeta.rejections = rejections;
    outMeta.structuralCandidates = structuralCandidates;
    outMeta.impossibleRoster = structuralCandidates === 0;
  }
  return null;
}

/**
 * Race two promises: agent send + timeout. Mirrors execution.js's withTimeout
 * pattern. If withTimeout is provided in deps, use it; else local fallback.
 */
function resolveReviewSteeringBlock(projectDir, projectId, pr) {
  if (!projectDir || !projectId) return '';
  try {
    const taskId = Array.isArray(pr?.taskIds) && pr.taskIds.length === 1 ? pr.taskIds[0] : null;
    return resolveSteeringStore(projectDir, projectId).resolveSteeringBlock({
      projectId,
      campaignId: pr?.campaignId || null,
      taskId,
    });
  } catch (err) {
    log.warn('Steering block unavailable for review', { projectId, error: err.message });
    return '';
  }
}

function withTimeoutFallback(promise, ms, agentId) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`review timeout (${ms}ms) for ${agentId}`)), ms
    );
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createPrReviewDispatcher(deps) {
  const {
    getAgents,
    prStore,
    events,
    stateManager,
    addMessage,
    PROJECT_DIR,
    busyAgents,
    isAgentCoolingDown,
    isAgentPaused = defaultIsAgentPaused,
    withTimeout,
    config,
    circuitBreaker = null,
    isPaceAllowed = null,
    recordPaceDispatch = null,
    drainController = null,
    now = Date.now,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = deps;
  const clock = typeof now === 'function' ? now : Date.now;
  const scheduleTimer = typeof setTimeoutFn === 'function' ? setTimeoutFn : setTimeout;
  const cancelTimer = typeof clearTimeoutFn === 'function' ? clearTimeoutFn : clearTimeout;
  const bootId = randomUUID();
  const inFlightPrs = new Set();
  const inFlightForcePrs = new Set();
  const inFlightControllers = new Map(); // prId -> { token, controller, abortExternal, sha }
  const pendingRereviewPrs = new Map();
  const lastReviewedShaByPr = new Map();
  const lastWaitNoticeByPr = new Map(); // `${projectId}:${prId}` -> last announced reason code
  let eligibilityPassTimer = null;
  let disposed = false;
  let nextTerminalEpoch = 1;
  // Per-PR terminal generation epoch bumped on clearPrFailureState(prId, { clearAll: true })
  // while a dispatchReview for that PR is in flight.
  const prTerminalEpoch = new Map();
  // Bounded per-(prId, sha, reviewerId) dispatch failure/timeout tracking.
  // Maps prId -> { sha, reviewers: Map<reviewerId, { attempts, lastFailureAt, nextRetryAt, timeoutStreak, lastReason }>, exhausted, exhaustedWarned, shaAttempts, shaNextRetryAt, lastShaReason }.
  const failuresByPr = new Map();
  // Deduplicated per-PR retry timers (unref()'d, cleared on terminal/reset/success/exhaustion).
  // Maps prId -> { timer, dueAt, shaKey }.
  const pendingRetryTimers = new Map();
  // Strictly local per-reviewer PR-timeout cooldown state (never mutates global cooldown/circuit breaker).
  // Maps reviewerId -> { timeoutStreak, cooldownUntil, lastTimeoutAt }.
  const reviewerTimeoutState = new Map();

  const reviewMaxTurns = config?.pr?.reviewMaxTurns || DEFAULT_REVIEW_MAX_TURNS;
  const maxIdenticalProgressStreak = Number.isInteger(config?.pr?.reviewMaxIdenticalProgress) && config.pr.reviewMaxIdenticalProgress >= 2
    ? config.pr.reviewMaxIdenticalProgress
    : DEFAULT_REVIEW_MAX_IDENTICAL_PROGRESS;
  const diffBudget = config?.pr?.diffBudgetChars || DEFAULT_DIFF_BUDGET_CHARS;
  const maxAttemptsPerReviewer = Number.isInteger(config?.pr?.maxAttemptsPerReviewer) && config.pr.maxAttemptsPerReviewer >= 1
    ? config.pr.maxAttemptsPerReviewer
    : DEFAULT_MAX_ATTEMPTS_PER_REVIEWER;
  const retryBaseBackoffMs = Number.isFinite(config?.pr?.retryBaseBackoffMs) && config.pr.retryBaseBackoffMs >= 0
    ? config.pr.retryBaseBackoffMs
    : DEFAULT_RETRY_BASE_BACKOFF_MS;
  const configuredMaxBackoffMs = Number.isFinite(config?.pr?.retryMaxBackoffMs) && config.pr.retryMaxBackoffMs >= 0
    ? config.pr.retryMaxBackoffMs
    : DEFAULT_RETRY_MAX_BACKOFF_MS;
  const effectiveMaxBackoffMs = Math.max(configuredMaxBackoffMs, retryBaseBackoffMs);
  const reviewerTimeoutCooldownMs = Number.isFinite(config?.pr?.reviewerTimeoutCooldownMs) && config.pr.reviewerTimeoutCooldownMs >= 0
    ? config.pr.reviewerTimeoutCooldownMs
    : DEFAULT_TIMEOUT_COOLDOWN_MS;
  const timeoutStreakThreshold = Number.isInteger(config?.pr?.timeoutStreakThreshold) && config.pr.timeoutStreakThreshold >= 1
    ? config.pr.timeoutStreakThreshold
    : DEFAULT_TIMEOUT_STREAK_THRESHOLD;
  const maxTrackedPrFailures = Number.isInteger(config?.pr?.maxTrackedPrFailures) && config.pr.maxTrackedPrFailures >= 1
    ? config.pr.maxTrackedPrFailures
    : DEFAULT_MAX_TRACKED_PRS;
  const maxTrackedReviewers = Math.max(100, maxTrackedPrFailures);
  const maxRecoveryRounds = Number.isInteger(config?.pr?.maxRecoveryRounds) && config.pr.maxRecoveryRounds >= 0
    ? config.pr.maxRecoveryRounds
    : DEFAULT_MAX_RECOVERY_ROUNDS;

  // ─── Durable automatic-review state helpers ──────────────────────────────
  function storeSupportsDispatch() {
    return typeof prStore?.setReviewDispatch === 'function' && typeof prStore?.getReviewDispatch === 'function';
  }

  function getPersistedDispatch(projectId, prId) {
    if (typeof prStore?.getReviewDispatch === 'function') {
      try { return prStore.getReviewDispatch(projectId, prId); } catch { return null; }
    }
    if (typeof prStore?.getPR === 'function') {
      try { return prStore.getPR(projectId, prId)?.reviewDispatch ?? null; } catch { return null; }
    }
    return null;
  }

  function persistDispatch(projectId, prId, record) {
    if (typeof prStore?.setReviewDispatch !== 'function') return null;
    try { return prStore.setReviewDispatch(projectId, prId, record); }
    catch (err) {
      log.warn('Could not persist PR review state', { prId, reason: err.message });
      return null;
    }
  }

  function clearPersistedDispatch(projectId, prId) {
    if (typeof prStore?.clearReviewDispatch !== 'function') return false;
    try { return prStore.clearReviewDispatch(projectId, prId); }
    catch { return false; }
  }

  function attemptsByReviewerFromRecord(record) {
    if (!record?.reviewers) return {};
    return Object.fromEntries([...record.reviewers.entries()]
      .filter(([, entry]) => entry && Number.isFinite(entry.attempts) && entry.attempts > 0)
      .map(([id, entry]) => [id, entry.attempts]));
  }

  function computeEligibilityFingerprint(projectId, authorId) {
    const agentsMap = getAgents() || {};
    const project = stateManager?.getProject?.(projectId) || null;
    const projRoster = project?.agents ?? null;
    const parts = [];
    for (const [id, agent] of Object.entries(agentsMap)) {
      if (!agent || id === authorId || agent.role === 'governor') continue;
      const roleOk = agent.role === 'reviewer'
        || (agent.role === 'architect' && Array.isArray(agent.skills) && agent.skills.includes('review'));
      if (!roleOk) continue;
      if (projRoster && !rosterAllowsAgent(projRoster, id, agent, 'reviewer')) continue;
      const breakerStates = [];
      if (circuitBreaker && typeof circuitBreaker.getStateProvider === 'function') {
        const bKey = breakerKeyForAgent(agent);
        const bProvider = breakerProviderForAgent(agent);
        if (bKey) breakerStates.push(circuitBreaker.getStateProvider(bKey));
        breakerStates.push(circuitBreaker.getStateProvider(bProvider));
      }
      parts.push([
        id,
        agent.provider || '',
        agent.model || '',
        agent._status || '',
        agent.paused === true || (typeof isAgentPaused === 'function' && isAgentPaused(id)),
        breakerStates,
      ]);
    }
    parts.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return JSON.stringify({ roster: projRoster ?? null, agents: parts });
  }

  function hasStructuralCandidate(pr) {
    const agentsMap = getAgents() || {};
    const project = stateManager?.getProject?.(pr.projectId) || null;
    const projRoster = project?.agents ?? null;
    for (const [id, agent] of Object.entries(agentsMap)) {
      if (!agent || id === pr.author || agent.role === 'governor') continue;
      const roleOk = agent.role === 'reviewer'
        || (agent.role === 'architect' && Array.isArray(agent.skills) && agent.skills.includes('review'));
      if (!roleOk) continue;
      if (projRoster && !rosterAllowsAgent(projRoster, id, agent, 'reviewer')) continue;
      return true;
    }
    return false;
  }

  const PRE_REVIEW_FAILURE_REASONS = new Set(['sha_resolution_failed', 'diff_failed']);
  const FAILURE_WAIT_REASONS = new Set([
    'timeout', 'send_failed', 'parse_failed', 'reviewers_backed_off',
    'sha_resolution_failed', 'diff_failed',
  ]);

  function restoreFailureRecordFromPersisted(pr, shaKey) {
    if (!storeSupportsDispatch() || !shaKey) return null;
    const persisted = getPersistedDispatch(pr.projectId, pr.id);
    if (!persisted || persisted.sourceSha !== shaKey) return null;
    const nowMs = clock();
    const persistedFailureBackoffAt = persisted.failureBackoffUntil ? Date.parse(persisted.failureBackoffUntil) : NaN;
    const persistedWakeAt = persisted.nextWakeAt ? Date.parse(persisted.nextWakeAt) : NaN;
    const isFailureWait = persisted.state === 'waiting' && FAILURE_WAIT_REASONS.has(persisted.reason);
    const futureWakeAt = (Number.isFinite(persistedFailureBackoffAt) && persistedFailureBackoffAt > nowMs)
      ? persistedFailureBackoffAt
      : ((isFailureWait && Number.isFinite(persistedWakeAt) && persistedWakeAt > nowMs) ? persistedWakeAt : 0);
    const isPreReviewFailure = PRE_REVIEW_FAILURE_REASONS.has(persisted.reason);
    const persistedShaAttempts = Number.isSafeInteger(persisted.shaAttempts) && persisted.shaAttempts > 0
      ? persisted.shaAttempts
      : 0;
    const hasUncappedReviewer = Object.values(persisted.attemptsByReviewer || {})
      .some((count) => Number.isFinite(count) && count > 0 && count < maxAttemptsPerReviewer);
    const existing = failuresByPr.get(pr.id);
    if (existing && existing.sha === shaKey) {
      if (!existing.recoveryRounds && persisted.recoveryRounds) existing.recoveryRounds = persisted.recoveryRounds;
      if (!existing.eligibilityFingerprint && persisted.eligibilityFingerprint) {
        existing.eligibilityFingerprint = persisted.eligibilityFingerprint;
      }
      if (persistedShaAttempts > (existing.shaAttempts || 0)) {
        existing.shaAttempts = persistedShaAttempts;
      }
      if (futureWakeAt && (isPreReviewFailure || (persistedShaAttempts > 0 && persistedShaAttempts < maxAttemptsPerReviewer && !hasUncappedReviewer))) {
        existing.shaNextRetryAt = Math.max(existing.shaNextRetryAt || 0, futureWakeAt);
      }
      for (const [reviewerId, count] of Object.entries(persisted.attemptsByReviewer || {})) {
        if (!Number.isFinite(count) || count <= 0) continue;
        const entry = existing.reviewers.get(reviewerId);
        if (entry) {
          if (count > entry.attempts) entry.attempts = count;
          if (futureWakeAt && !isPreReviewFailure) {
            entry.nextRetryAt = Math.max(entry.nextRetryAt || 0, futureWakeAt);
          }
        } else {
          existing.reviewers.set(reviewerId, {
            attempts: count,
            lastFailureAt: 0,
            nextRetryAt: futureWakeAt && !isPreReviewFailure ? futureWakeAt : 0,
            timeoutStreak: 0,
            lastReason: persisted.reason || null,
          });
        }
      }
      return existing;
    }
    const record = getOrCreatePrFailureRecord(pr.id, shaKey);
    record.recoveryRounds = persisted.recoveryRounds || 0;
    record.eligibilityFingerprint = persisted.eligibilityFingerprint || null;
    if (persisted.state === 'exhausted') {
      record.exhausted = true;
      record.exhaustedWarned = true;
      record.shaAttempts = Math.max(persistedShaAttempts, ...Object.values(persisted.attemptsByReviewer || {}));
      record.shaNextRetryAt = 0;
      record.lastShaReason = persisted.reason || null;
    } else if (persistedShaAttempts > 0 || (futureWakeAt && isPreReviewFailure)) {
      if (persistedShaAttempts > 0) record.shaAttempts = persistedShaAttempts;
      if (futureWakeAt && (isPreReviewFailure || (persistedShaAttempts > 0 && persistedShaAttempts < maxAttemptsPerReviewer && !hasUncappedReviewer))) {
        record.shaNextRetryAt = futureWakeAt;
      }
      record.lastShaReason = persisted.reason || null;
    }
    for (const [reviewerId, count] of Object.entries(persisted.attemptsByReviewer || {})) {
      if (!Number.isFinite(count) || count <= 0) continue;
      record.reviewers.set(reviewerId, {
        attempts: count,
        lastFailureAt: 0,
        nextRetryAt: futureWakeAt && !isPreReviewFailure ? futureWakeAt : 0,
        timeoutStreak: 0,
        lastReason: persisted.reason || null,
      });
    }
    return record;
  }

  function waitBackoffMs(waitCount) {
    const raw = retryBaseBackoffMs * (2 ** Math.max(0, (waitCount || 1) - 1));
    return Math.max(1, Math.min(effectiveMaxBackoffMs, raw));
  }

  function earliestBackedOffWakeAtMs(pr, sourceSha, selectMeta, nowMs, opts = {}) {
    if (!selectMeta || !Array.isArray(selectMeta.rejections)) return NaN;
    const record = failuresByPr.get(pr.id);
    const matchingRecord = record && record.sha === sourceSha ? record : null;
    const force = Boolean(opts.force);
    let earliest = Infinity;
    for (const rejection of selectMeta.rejections) {
      const reasons = rejection?.reasons || [];
      if (reasons.includes('author') || reasons.includes('roster') || reasons.includes('role')) continue;
      if (reasons.length !== 1 || reasons[0] !== 'reviewers_backed_off') continue;
      const reviewerId = rejection.id;
      const entry = matchingRecord?.reviewers?.get(reviewerId);
      if (entry && entry.attempts >= maxAttemptsPerReviewer) continue;
      const perPrRetryAt = (entry && entry.attempts > 0 && Number.isFinite(entry.nextRetryAt) && entry.nextRetryAt > nowMs)
        ? entry.nextRetryAt
        : NaN;
      const localCooldownState = !force ? reviewerTimeoutState.get(reviewerId) : null;
      const cooldownUntil = (localCooldownState && Number.isFinite(localCooldownState.cooldownUntil) && localCooldownState.cooldownUntil > nowMs)
        ? localCooldownState.cooldownUntil
        : NaN;
      // A reviewer is eligible again only after both its per-PR backoff and local cooldown expire.
      let reviewerWakeAt = NaN;
      if (Number.isFinite(perPrRetryAt) && Number.isFinite(cooldownUntil)) {
        reviewerWakeAt = Math.max(perPrRetryAt, cooldownUntil);
      } else if (Number.isFinite(perPrRetryAt)) {
        reviewerWakeAt = perPrRetryAt;
      } else if (Number.isFinite(cooldownUntil)) {
        reviewerWakeAt = cooldownUntil;
      }
      if (Number.isFinite(reviewerWakeAt) && reviewerWakeAt < earliest) {
        earliest = reviewerWakeAt;
      }
    }
    return Number.isFinite(earliest) ? earliest : NaN;
  }

  function resolveNextWakeAt(pr, sourceSha, { reason, selectMeta = null, nowMs, opts = {} }) {
    const prev = getPersistedDispatch(pr.projectId, pr.id);
    const same = prev && prev.sourceSha === sourceSha;
    const prevWait = same ? (prev.waitCount || 0) : 0;
    const waitCount = opts.recheck ? Math.max(1, prevWait) : prevWait + 1;
    const backoffWakeAtMs = nowMs + waitBackoffMs(waitCount);
    let candidateWakeAtMs = backoffWakeAtMs;
    if (reason === 'pace_limited' && selectMeta && Number.isFinite(selectMeta.nextFreeSec)) {
      candidateWakeAtMs = nowMs + Math.max(0, selectMeta.nextFreeSec * 1000);
    } else if (selectMeta) {
      const knownWakeAtMs = reason === 'quota_exhausted'
        ? selectMeta.quotaWakeAtMs
        : (reason === 'project_held'
          ? selectMeta.projectHoldWakeAtMs
          : (reason === 'reviewers_backed_off'
            ? earliestBackedOffWakeAtMs(pr, sourceSha, selectMeta, nowMs, opts)
            : NaN));
      if (Number.isFinite(knownWakeAtMs) && knownWakeAtMs > nowMs) {
        candidateWakeAtMs = selectMeta.hasUnknownWakeCandidate
          ? Math.min(knownWakeAtMs, backoffWakeAtMs)
          : knownWakeAtMs;
      }
    }
    // Preserve an earlier still-future persisted wake across unrelated rechecks of the same wait.
    if (opts.recheck && same && prev.state === 'waiting' && prev.reason === reason) {
      const prevWakeAt = prev.nextWakeAt ? Date.parse(prev.nextWakeAt) : NaN;
      if (Number.isFinite(prevWakeAt) && prevWakeAt > nowMs) {
        return Math.min(prevWakeAt, candidateWakeAtMs);
      }
    }
    return candidateWakeAtMs;
  }

  // Explicit intent belongs to one source revision: a forced dispatch stamps it on the first
  // record it writes for that revision, and every later rewrite of the same revision keeps it.
  // A verdict, a head change, or close/merge removes the record, which ends the request.
  function explicitReviewFor(prev, same, forced) {
    return forced === true || Boolean(same && prev.explicitReview === true);
  }

  function resolveCarriedFailureBackoffUntil(prev, inheritPrev, reason = null, nextWakeAtMs = NaN) {
    let prevFailureMs = (inheritPrev && prev?.failureBackoffUntil) ? Date.parse(prev.failureBackoffUntil) : NaN;
    if (!Number.isFinite(prevFailureMs) && inheritPrev && prev?.state === 'waiting'
      && FAILURE_WAIT_REASONS.has(prev.reason) && prev.nextWakeAt) {
      prevFailureMs = Date.parse(prev.nextWakeAt);
    }
    let nextFailureMs = Number.isFinite(prevFailureMs) ? prevFailureMs : NaN;
    if (reason && FAILURE_WAIT_REASONS.has(reason) && Number.isFinite(nextWakeAtMs)) {
      nextFailureMs = Number.isFinite(nextFailureMs) ? Math.max(nextFailureMs, nextWakeAtMs) : nextWakeAtMs;
    }
    return Number.isFinite(nextFailureMs) ? new Date(nextFailureMs).toISOString() : null;
  }

  function persistWaiting(pr, sourceSha, { reason, nextWakeAtMs, opts = {}, attemptsByReviewer = null, shaAttempts = null, recoveryRounds = null, eligibilityFingerprint = null, forced = false, resetBudget = false }) {
    if (!storeSupportsDispatch()) return { stored: null, prev: null, prevReason: null, nextWakeAtMs };
    const prev = getPersistedDispatch(pr.projectId, pr.id);
    const same = prev && prev.sourceSha === sourceSha;
    const inheritPrev = same && !resetBudget;
    const prevReason = same ? (prev.reason ?? null) : null;
    const prevWait = same ? (prev.waitCount || 0) : 0;
    const waitCount = opts.recheck ? prevWait : prevWait + 1;
    const nextWakeAtIso = Number.isFinite(nextWakeAtMs) ? new Date(nextWakeAtMs).toISOString() : null;
    const failureBackoffUntilIso = resolveCarriedFailureBackoffUntil(prev, inheritPrev, reason, nextWakeAtMs);
    const effectiveShaAttempts = shaAttempts ?? (inheritPrev ? (prev.shaAttempts || 0) : 0);
    const record = {
      sourceSha,
      state: 'waiting',
      reason,
      nextWakeAt: nextWakeAtIso,
      ...(failureBackoffUntilIso ? { failureBackoffUntil: failureBackoffUntilIso } : {}),
      waitCount,
      reclaimCount: same ? (prev.reclaimCount || 0) : 0,
      attemptsByReviewer: attemptsByReviewer ?? (inheritPrev ? prev.attemptsByReviewer : {}),
      ...(effectiveShaAttempts > 0 ? { shaAttempts: effectiveShaAttempts } : {}),
      recoveryRounds: recoveryRounds ?? (inheritPrev ? prev.recoveryRounds : 0),
      eligibilityFingerprint: eligibilityFingerprint ?? (inheritPrev ? prev.eligibilityFingerprint : null),
      explicitReview: explicitReviewFor(prev, same, forced),
    };
    if (opts.recheck && !resetBudget && same && prev.state === 'waiting' && prev.reason === reason) {
      // Same reason: keep the wait count (no new retry budget consumed) but refresh the wake time.
      if (nextWakeAtIso === prev.nextWakeAt && failureBackoffUntilIso === (prev.failureBackoffUntil ?? null)) {
        return { unchanged: true, prev, prevReason, nextWakeAtMs: prev.nextWakeAt ? Date.parse(prev.nextWakeAt) : nextWakeAtMs };
      }
      const stored = persistDispatch(pr.projectId, pr.id, record);
      return { stored, prev, prevReason, record, nextWakeAtMs };
    }
    const stored = persistDispatch(pr.projectId, pr.id, record);
    return { stored, prev, prevReason, record, nextWakeAtMs };
  }

  function persistImpossible(pr, sourceSha, forced = false, { resetBudget = false } = {}) {
    const prev = getPersistedDispatch(pr.projectId, pr.id);
    const same = prev && prev.sourceSha === sourceSha;
    const inheritPrev = same && !resetBudget;
    const prevReason = same ? (prev.reason ?? null) : null;
    const shaAttempts = inheritPrev ? (prev.shaAttempts || 0) : 0;
    const record = {
      sourceSha,
      state: 'impossible',
      reason: 'no_eligible_reviewer',
      nextWakeAt: null,
      waitCount: same ? (prev.waitCount || 0) : 0,
      reclaimCount: same ? (prev.reclaimCount || 0) : 0,
      attemptsByReviewer: inheritPrev ? prev.attemptsByReviewer : {},
      ...(shaAttempts > 0 ? { shaAttempts } : {}),
      recoveryRounds: inheritPrev ? prev.recoveryRounds : 0,
      eligibilityFingerprint: inheritPrev ? prev.eligibilityFingerprint : null,
      explicitReview: explicitReviewFor(prev, same, forced),
    };
    const stored = persistDispatch(pr.projectId, pr.id, record);
    clearRetryTimer(pr.id);
    return { stored, prev, prevReason, record };
  }

  function persistExhausted(pr, shaKey, observedSourceSha, reason, forced = false) {
    const record = failuresByPr.get(pr.id);
    const prev = getPersistedDispatch(pr.projectId, pr.id);
    const same = prev && prev.sourceSha === shaKey;
    const recoveryRounds = record?.recoveryRounds ?? (same ? prev.recoveryRounds : 0);
    const eligibilityFingerprint = computeEligibilityFingerprint(pr.projectId, pr.author);
    if (record) {
      record.recoveryRounds = recoveryRounds || 0;
      record.eligibilityFingerprint = eligibilityFingerprint;
    }
    const attemptsByReviewer = attemptsByReviewerFromRecord(record);
    const shaAttempts = (record && record.sha === shaKey && Number.isFinite(record.shaAttempts))
      ? record.shaAttempts
      : (same ? (prev.shaAttempts || 0) : 0);
    const stored = persistDispatch(pr.projectId, pr.id, {
      sourceSha: shaKey,
      state: 'exhausted',
      reason: reason || 'reviewers_exhausted',
      nextWakeAt: null,
      waitCount: same ? (prev.waitCount || 0) : 0,
      reclaimCount: same ? (prev.reclaimCount || 0) : 0,
      attemptsByReviewer,
      ...(shaAttempts > 0 ? { shaAttempts } : {}),
      recoveryRounds: recoveryRounds || 0,
      eligibilityFingerprint,
      explicitReview: explicitReviewFor(prev, same, forced),
    });
    clearRetryTimer(pr.id);
    return { stored, prev, record, eligibilityFingerprint };
  }

  function persistClaim(pr, sourceSha, reviewerId, nowMs, forced = false, { resetBudget = false } = {}) {
    if (!storeSupportsDispatch()) return { token: null, stored: null, supported: false };
    const prev = getPersistedDispatch(pr.projectId, pr.id);
    const same = prev && prev.sourceSha === sourceSha;
    const inheritPrev = same && !resetBudget;
    const token = randomUUID();
    const shaAttempts = inheritPrev ? (prev.shaAttempts || 0) : 0;
    const claim = {
      token,
      bootId,
      reviewer: reviewerId,
      sourceSha,
      startedAt: new Date(nowMs).toISOString(),
    };
    const stored = persistDispatch(pr.projectId, pr.id, {
      sourceSha,
      state: 'claimed',
      reason: null,
      nextWakeAt: null,
      waitCount: same ? (prev.waitCount || 0) : 0,
      reclaimCount: same ? (prev.reclaimCount || 0) : 0,
      claim,
      attemptsByReviewer: inheritPrev ? prev.attemptsByReviewer : {},
      ...(shaAttempts > 0 ? { shaAttempts } : {}),
      recoveryRounds: inheritPrev ? prev.recoveryRounds : 0,
      eligibilityFingerprint: inheritPrev ? prev.eligibilityFingerprint : null,
      // The claim carries the request, so the failure, exhaustion and recovery records that
      // rewrite this revision inherit it from here.
      explicitReview: explicitReviewFor(prev, same, forced),
    });
    return { token: stored ? token : null, stored, supported: true };
  }

  function isClaimHeld(pr, token, observedSourceSha, { allowNonOpen = false } = {}) {
    if (!token) return true;
    const current = getPersistedDispatch(pr.projectId, pr.id);
    if (!current || current.state !== 'claimed') return false;
    if (current.claim?.token !== token) return false;
    if (observedSourceSha && current.sourceSha !== observedSourceSha) return false;
    if (typeof prStore?.getPR === 'function') {
      const latest = prStore.getPR(pr.projectId, pr.id);
      if (!latest || latest.status === 'merged' || latest.status === 'closed') return false;
      if (!allowNonOpen && latest.status !== 'open') return false;
    }
    return true;
  }

  function hasPendingExplicitWait(projectId, prId, sha) {
    if (!sha || !storeSupportsDispatch()) return false;
    const persisted = getPersistedDispatch(projectId, prId);
    return Boolean(persisted && persisted.explicitReview === true && persisted.sourceSha === sha);
  }

  function hasSubmittedVerdict(pr, sha) {
    if (!sha) return false;
    let source = pr;
    if (typeof prStore?.getPR === 'function') {
      try {
        const latest = prStore.getPR(pr.projectId, pr.id);
        if (latest) source = latest;
      } catch { /* fall back to the passed PR */ }
    }
    const reviews = Array.isArray(source?.reviews) ? source.reviews : [];
    return reviews.some(review => review
      && review.reviewedSourceSha === sha
      && review.dispatchOutcome === 'verdict'
      && ['approved', 'changes-requested', 'commented'].includes(review.status));
  }

  function announceWait(pr, reason, message, prevReason = undefined) {
    const key = `${pr.projectId}:${pr.id}`;
    const effectivePrevReason = prevReason !== undefined
      ? prevReason
      : (getPersistedDispatch(pr.projectId, pr.id)?.reason ?? null);
    const last = lastWaitNoticeByPr.get(key);
    if (last === reason || (last === undefined && effectivePrevReason === reason)) return;
    lastWaitNoticeByPr.set(key, reason);
    try {
      addMessage(pr.projectId, '#general', 'System', message, 'system', {});
    } catch (_) { /* addMessage soft-fail */ }
  }

  function clearWaitNotice(pr) {
    lastWaitNoticeByPr.delete(`${pr.projectId}:${pr.id}`);
  }

  function pickWaitReason(selectMeta) {
    if (!selectMeta) return 'no_reviewer';
    if (selectMeta.paceDeferred) return 'pace_limited';
    const counts = new Map();
    for (const rejection of selectMeta.rejections || []) {
      const reasons = rejection.reasons || [];
      if (reasons.includes('author') || reasons.includes('roster') || reasons.includes('role')) continue;
      for (const reason of reasons) {
        counts.set(reason, (counts.get(reason) || 0) + 1);
      }
    }
    const priority = ['project_held', 'quota_exhausted', 'pace_limited', 'reviewer_paused', 'reviewer_busy',
      'reviewer_cooldown', 'breaker_open', 'reviewers_backed_off', 'no_reviewer'];
    if (selectMeta.allExcluded && counts.has('reviewers_backed_off')) return 'reviewers_backed_off';
    for (const reason of priority) {
      if (counts.has(reason)) return reason;
    }
    return selectMeta.allExcluded ? 'reviewers_backed_off' : 'no_reviewer';
  }

  function waitMessage(pr, reason, sourceSha) {
    const shortSha = (sourceSha || '').slice(0, 9) || 'current revision';
    const labels = {
      project_held: 'the project is on hold',
      draining: 'Synapse is preparing to restart',
      quota_exhausted: 'the reviewer has reached its usage limit',
      pace_limited: 'the reviewer is pacing to stay within its usage limit',
      reviewer_busy: 'the reviewer is busy with other work',
      reviewer_cooldown: 'the reviewer is in a cooldown period',
      reviewer_paused: 'the reviewer is paused',
      breaker_open: "the reviewer's provider is failing",
      reviewers_backed_off: 'reviewers are backing off after recent failures',
      restart_reclaimed: 'the previous review was interrupted by a restart',
      timeout: 'the reviewer did not respond in time',
      send_failed: 'the review request could not be sent',
      parse_failed: "the reviewer's answer could not be read",
      sha_resolution_failed: 'the source branch could not be read',
      diff_failed: 'the diff could not be read',
    };
    const label = labels[reason] || 'no reviewer is available right now';
    return `PR ${pr.id} automatic review waiting for ${shortSha} — ${label}.`;
  }

  function persistFailureWait(pr, shaKey, observedSourceSha, reason, nextWakeAtMs, forced = false) {
    const record = failuresByPr.get(pr.id);
    const attemptsByReviewer = attemptsByReviewerFromRecord(record);
    const shaAttempts = (record && (record.sha === shaKey || record.sha === observedSourceSha) && Number.isFinite(record.shaAttempts))
      ? record.shaAttempts
      : null;
    const recoveryRounds = record?.recoveryRounds ?? 0;
    const eligibilityFingerprint = record?.eligibilityFingerprint ?? null;
    const wakeMs = Number.isFinite(nextWakeAtMs) ? nextWakeAtMs : null;
    return persistWaiting(pr, observedSourceSha || shaKey, {
      reason,
      nextWakeAtMs: wakeMs,
      opts: {},
      attemptsByReviewer,
      shaAttempts,
      recoveryRounds,
      eligibilityFingerprint,
      forced,
    });
  }

  function agentMatchesProvider(agent, provider, { subBucketPrefix = false, strictLocal = false } = {}) {
    if (!agent || !provider) return false;
    const normProvider = normalizeManualProviderName(provider);
    const bKey = breakerKeyForAgent(agent);
    const bProvider = breakerProviderForAgent(agent);
    const qKey = quotaKeyForAgent(agent);
    const normBKey = bKey ? normalizeManualProviderName(bKey) : null;
    const normBProvider = bProvider ? normalizeManualProviderName(bProvider) : null;
    const normQKey = qKey ? normalizeManualProviderName(qKey) : null;
    const normAgentProvider = agent.provider ? normalizeManualProviderName(agent.provider) : null;
    if (strictLocal) {
      return normBKey === normProvider
        || normBProvider === normProvider
        || normQKey === normProvider
        || (normBProvider === normAgentProvider && normAgentProvider === normProvider);
    }
    const bucketPrefix = subBucketPrefix && typeof provider === 'string' && provider.includes(':')
      ? normalizeManualProviderName(provider.split(':')[0])
      : null;
    return normAgentProvider === normProvider
      || agent.model === provider
      || normBProvider === normProvider
      || normBKey === normProvider
      || normQKey === normProvider
      || (bucketPrefix !== null && normAgentProvider === bucketPrefix);
  }

  function prMatchesRecoveredProvider(pr, persisted, recoveredProviders) {
    if (!recoveredProviders || recoveredProviders.size === 0) return false;
    const agentsMap = getAgents() || {};
    const project = stateManager?.getProject?.(pr.projectId) || null;
    const projRoster = project?.agents ?? null;
    const attemptedIds = Object.keys(persisted?.attemptsByReviewer || {});
    const candidateAgents = attemptedIds.length > 0
      ? attemptedIds
          .filter((id) => {
            const agent = agentsMap[id];
            if (!agent) return false;
            if (projRoster && !rosterAllowsAgent(projRoster, id, agent, 'reviewer')) return false;
            return true;
          })
          .map((id) => agentsMap[id])
      : Object.entries(agentsMap)
          .filter(([id, agent]) => {
            if (!agent || id === pr.author || agent.role === 'governor') return false;
            const roleOk = agent.role === 'reviewer'
              || (agent.role === 'architect' && Array.isArray(agent.skills) && agent.skills.includes('review'));
            if (!roleOk) return false;
            if (projRoster && !rosterAllowsAgent(projRoster, id, agent, 'reviewer')) return false;
            return true;
          })
          .map(([, agent]) => agent);
    for (const agent of candidateAgents) {
      for (const provider of recoveredProviders) {
        if (agentMatchesProvider(agent, provider, { strictLocal: true })) return true;
      }
    }
    return false;
  }

  function maybeRecoverExhausted(pr, persisted, { recoveredProviders = null } = {}) {
    if (!persisted || persisted.state !== 'exhausted' || !persisted.sourceSha) return null;
    const currentFingerprint = computeEligibilityFingerprint(pr.projectId, pr.author);
    const fingerprintChanged = Boolean(persisted.eligibilityFingerprint && currentFingerprint !== persisted.eligibilityFingerprint);
    const providerRecovered = !fingerprintChanged && prMatchesRecoveredProvider(pr, persisted, recoveredProviders);
    if (!fingerprintChanged && !providerRecovered) return null;
    const rounds = persisted.recoveryRounds || 0;
    if (rounds >= maxRecoveryRounds) {
      log.info('PR review exhaustion recovery cap reached', { prId: pr.id, recoveryRounds: rounds });
      return null;
    }
    // A granted round means the reviewer's eligibility genuinely changed; drop the
    // local PR-timeout cooldown for the reviewers that were exhausted so the
    // recovered configuration can actually be tried once (bounded by rounds).
    for (const reviewerId of Object.keys(persisted.attemptsByReviewer || {})) {
      clearReviewerTimeoutState(reviewerId);
    }
    clearPrFailureState(pr.id);
    clearRetryTimer(pr.id);
    persistDispatch(pr.projectId, pr.id, {
      sourceSha: persisted.sourceSha,
      state: 'waiting',
      reason: persisted.reason || 'reviewers_exhausted',
      nextWakeAt: null,
      waitCount: persisted.waitCount || 0,
      reclaimCount: persisted.reclaimCount || 0,
      attemptsByReviewer: {},
      recoveryRounds: rounds + 1,
      eligibilityFingerprint: currentFingerprint,
      explicitReview: persisted.explicitReview === true,
    });
    log.info('Granting bounded PR review recovery round after eligibility change', {
      prId: pr.id,
      recoveryRound: rounds + 1,
      maxRecoveryRounds,
      trigger: providerRecovered ? 'provider_recovery' : 'eligibility_change',
    });
    return { recoveryRound: true };
  }

  function setReviewerTimeoutState(reviewerId, state) {
    if (reviewerTimeoutState.has(reviewerId)) {
      reviewerTimeoutState.delete(reviewerId);
    }
    reviewerTimeoutState.set(reviewerId, state);
    while (reviewerTimeoutState.size > maxTrackedReviewers) {
      const oldestId = reviewerTimeoutState.keys().next().value;
      if (oldestId === undefined) break;
      reviewerTimeoutState.delete(oldestId);
    }
  }

  function clearReviewerTimeoutState(reviewerId) {
    reviewerTimeoutState.delete(reviewerId);
  }

  function isReviewerInLocalCooldown(reviewerId, nowMs) {
    const state = reviewerTimeoutState.get(reviewerId);
    if (!state || !state.cooldownUntil) return false;
    if (nowMs < state.cooldownUntil) return true;
    // Cooldown expired — reset streak so reviewer gets a clean retry.
    state.cooldownUntil = 0;
    state.timeoutStreak = 0;
    return false;
  }

  function clearRetryTimer(prId) {
    if (!prId) return;
    const entry = pendingRetryTimers.get(prId);
    if (!entry) return;
    cancelTimer(entry.timer);
    pendingRetryTimers.delete(prId);
  }

  function clearRetryTimers() {
    for (const entry of pendingRetryTimers.values()) {
      cancelTimer(entry.timer);
    }
    pendingRetryTimers.clear();
  }

  function getOrCreatePrFailureRecord(prId, shaKey) {
    let record = failuresByPr.get(prId);
    if (record) {
      failuresByPr.delete(prId);
      if (record.sha !== shaKey) {
        record = {
          sha: shaKey,
          reviewers: new Map(),
          exhausted: false,
          exhaustedWarned: false,
          shaAttempts: 0,
          shaNextRetryAt: 0,
          lastShaReason: null,
          recoveryRounds: 0,
          eligibilityFingerprint: null,
        };
      }
      failuresByPr.set(prId, record);
      return record;
    }
    record = {
      sha: shaKey,
      reviewers: new Map(),
      exhausted: false,
      exhaustedWarned: false,
      shaAttempts: 0,
      shaNextRetryAt: 0,
      lastShaReason: null,
      recoveryRounds: 0,
      eligibilityFingerprint: null,
    };
    failuresByPr.set(prId, record);
    while (failuresByPr.size > maxTrackedPrFailures) {
      const oldestPrId = failuresByPr.keys().next().value;
      if (oldestPrId === undefined) break;
      failuresByPr.delete(oldestPrId);
      clearRetryTimer(oldestPrId);
    }
    return record;
  }

  function isPrOpenInStore(projectId, prId) {
    if (typeof prStore?.getPR !== 'function') return true;
    const latest = prStore.getPR(projectId, prId);
    return Boolean(latest && latest.status === 'open');
  }

  function isPrTerminalInStore(projectId, prId) {
    if (typeof prStore?.getPR !== 'function') return false;
    const latest = prStore.getPR(projectId, prId);
    return Boolean(!latest || latest.status === 'merged' || latest.status === 'closed');
  }

  // Only an open PR is woken for an automatic review, except for a persisted explicit
  // new-review request, which stays wakeable while its PR is approved or changes-requested.
  function isWakeablePr(latest) {
    if (!latest || latest.status === 'merged' || latest.status === 'closed') return false;
    return latest.status === 'open' || latest.reviewDispatch?.explicitReview === true;
  }

  // `force` covers a forced dispatch whose record for this revision is not written yet.
  function isPrWakeable(projectId, prId, { force = false } = {}) {
    if (typeof prStore?.getPR !== 'function') return true;
    return force === true ? !isPrTerminalInStore(projectId, prId) : isWakeablePr(prStore.getPR(projectId, prId));
  }

  function isDispatchSuperseded(prId, projectId, entryEpoch, startedOpen = false) {
    if (disposed) return true;
    if ((prTerminalEpoch.get(prId) || 0) !== entryEpoch) return true;
    if (isPrTerminalInStore(projectId, prId)) return true;
    if (startedOpen && !isPrOpenInStore(projectId, prId)) return true;
    return false;
  }

  function supersededReason() {
    return disposed ? 'disposed' : 'pr_superseded';
  }

  // A newer head that reached the PR while a dispatch was resolving its SHA or diff. Before the
  // claim there is no in-flight controller for pr:updated to abort, so that event only queues
  // the re-review (pendingRereviewPrs); a head the store advanced to meanwhile is read as the
  // same signal. Returns the PR to hand off to, or null while observedSourceSha is still the head.
  // entryHeadSha is the stored head when the dispatch began.
  function supersedingHead(pr, projectId, observedSourceSha, entryHeadSha) {
    const queued = pendingRereviewPrs.get(pr.id);
    if (queued) {
      const queuedSha = queued.newHeadSha ?? queued.headSha;
      if (typeof queuedSha === 'string' && COMMIT_SHA_REGEX.test(queuedSha) && queuedSha !== observedSourceSha) return queued;
    }
    if (typeof prStore?.getPR !== 'function') return null;
    let latest = null;
    try { latest = prStore.getPR(projectId, pr.id); } catch { return null; }
    // Only a head the store moved to since this dispatch began supersedes. A store that already
    // lagged the branch on entry is no change; the post-review SHA check still covers it.
    const latestSha = latest?.headSha;
    if (typeof latestSha === 'string' && COMMIT_SHA_REGEX.test(latestSha)
      && latestSha !== observedSourceSha && latestSha !== entryHeadSha) {
      return latest;
    }
    return null;
  }

  function clearPrFailureState(prId, { clearAll = false } = {}) {
    if (!prId) return;
    clearRetryTimer(prId);
    failuresByPr.delete(prId);
    if (clearAll) {
      if (inFlightPrs.has(prId)) {
        prTerminalEpoch.set(prId, nextTerminalEpoch++);
      }
      lastReviewedShaByPr.delete(prId);
      pendingRereviewPrs.delete(prId);
      const active = inFlightControllers.get(prId);
      if (active) {
        try { active.abortExternal('pr_superseded'); } catch { /* ignore */ }
      }
    }
  }

  function recordShaDispatchFailure(prId, shaKey, reason, nowMs) {
    if (disposed || !prId) return false;
    const record = getOrCreatePrFailureRecord(prId, shaKey);
    if (record.exhausted) return false;
    const attempts = (record.shaAttempts || 0) + 1;
    const rawBackoff = retryBaseBackoffMs * (2 ** Math.max(0, attempts - 1));
    const backoffMs = Math.min(effectiveMaxBackoffMs, rawBackoff);
    record.shaAttempts = attempts;
    record.shaNextRetryAt = nowMs + backoffMs;
    record.lastShaReason = reason;
    return attempts < maxAttemptsPerReviewer;
  }

  function getEarliestNextRetryAt(prId, shaKey, nowMs, { includeDue = false } = {}) {
    const record = failuresByPr.get(prId);
    if (!record || record.sha !== shaKey || record.exhausted) return null;
    const isEligibleTime = (ts) => Number.isFinite(ts) && (includeDue ? ts >= nowMs : ts > nowMs);
    let earliest = Infinity;
    for (const entry of record.reviewers.values()) {
      if (!entry || entry.attempts <= 0) continue;
      if (entry.attempts >= maxAttemptsPerReviewer) continue;
      if (isEligibleTime(entry.nextRetryAt) && entry.nextRetryAt < earliest) {
        earliest = entry.nextRetryAt;
      }
    }
    if (Number.isFinite(earliest)) return earliest;
    if (record.shaAttempts > 0 && record.shaAttempts < maxAttemptsPerReviewer && isEligibleTime(record.shaNextRetryAt)) {
      return record.shaNextRetryAt;
    }
    return null;
  }

  // A wake of a persisted explicit request continues that request: still forced, because its
  // head may already carry a verdict, but with the attempt budget already spent.
  function resumeOptions(record, base) {
    return record?.explicitReview === true ? { ...base, force: true, resume: true } : base;
  }

  // Arms one wake per PR. Returns the wake time (ms) now armed for it — an earlier timer kept
  // for the same SHA, or the new one — or null when nothing is armed.
  function scheduleRetry(pr, shaKey, { delayMs = null, retryAt = null, trigger = null, includeDue = false, force = false } = {}) {
    if (disposed || !pr || !pr.id || !pr.projectId) return null;
    if (!isPrWakeable(pr.projectId, pr.id, { force })) return null;
    const nowMs = clock();
    const targetAt = Number.isFinite(retryAt)
      ? retryAt
      : (Number.isFinite(delayMs)
        ? nowMs + Math.max(0, delayMs)
        : getEarliestNextRetryAt(pr.id, shaKey, nowMs, { includeDue }));
    if (!Number.isFinite(targetAt)) return null;

    const existing = pendingRetryTimers.get(pr.id);
    if (existing) {
      if (existing.shaKey === shaKey && existing.dueAt <= targetAt) {
        return existing.dueAt;
      }
      cancelTimer(existing.timer);
      pendingRetryTimers.delete(pr.id);
    }

    const boundedDelayMs = Math.max(0, targetAt - nowMs);
    const prId = pr.id;
    const projectId = pr.projectId;
    const timer = scheduleTimer(() => {
      const current = pendingRetryTimers.get(prId);
      if (current && current.timer === timer) {
        pendingRetryTimers.delete(prId);
      }
      if (disposed) return;
      const latest = prStore?.getPR?.(projectId, prId);
      if (!isWakeablePr(latest)) return;
      dispatchReview(latest, resumeOptions(latest.reviewDispatch, trigger ? { trigger } : {})).catch(err => {
        log.warn('Scheduled PR review retry failed', { prId, error: err.message });
      });
    }, boundedDelayMs);
    if (typeof timer.unref === 'function') timer.unref();
    pendingRetryTimers.set(prId, { timer, dueAt: targetAt, shaKey });
    return targetAt;
  }

  // Returns the wake time (ms) armed for the PR after this failure, or null when none is.
  function scheduleNextRetryAfterFailure(pr, shaKey, reason, trigger, forced = false) {
    if (disposed || !pr || !pr.id || !pr.projectId) return null;
    if (!isPrWakeable(pr.projectId, pr.id, { force: forced })) return null;
    const nowMs = clock();
    const nextRetryAt = getEarliestNextRetryAt(pr.id, shaKey, nowMs, { includeDue: true });
    if (Number.isFinite(nextRetryAt)) {
      return scheduleRetry(pr, shaKey, { retryAt: nextRetryAt, trigger, force: forced });
    }
    if (recordShaDispatchFailure(pr.id, shaKey, reason, nowMs)) {
      return scheduleRetry(pr, shaKey, { trigger, includeDue: true, force: forced });
    }
    return null;
  }

  function isShaExhausted(prId, shaKey) {
    const record = failuresByPr.get(prId);
    return Boolean(record && record.sha === shaKey && record.exhausted === true);
  }

  // A failure before any reviewer is chosen (the source SHA or the diff could not be read)
  // spends one of the SHA's own attempts. Mirror it into the durable record so the UI and a
  // restart see the same wait, and stop cleanly as exhausted once the attempts run out. Only
  // a wakeable PR's review is tracked (see isPrWakeable), and only under a SHA the store can key.
  function recordPreReviewFailure(pr, failKey, reason, trigger, forced = false) {
    if (disposed || isShaExhausted(pr.id, failKey)) return;
    const capped = !recordShaDispatchFailure(pr.id, failKey, reason, clock());
    const wakeAtMs = capped ? null : scheduleRetry(pr, failKey, { trigger, includeDue: true, force: forced });
    if (!isPrWakeable(pr.projectId, pr.id, { force: forced }) || !RECORD_SHA_RE.test(failKey)) return;
    if (!capped) {
      const { prevReason } = persistFailureWait(pr, failKey, failKey, reason, wakeAtMs, forced);
      announceWait(pr, reason, waitMessage(pr, reason, failKey), prevReason);
      return;
    }
    const record = failuresByPr.get(pr.id);
    if (record) {
      record.exhausted = true;
      record.exhaustedWarned = true;
    }
    clearRetryTimer(pr.id);
    log.warn('PR review paused — source revision could not be prepared', {
      prId: pr.id, projectId: pr.projectId, reason, sourceSha: failKey, maxAttemptsPerReviewer,
    });
    const { prev } = persistExhausted(pr, failKey, failKey, reason, forced);
    announceWait(pr, reason, waitMessage(pr, reason, failKey), prev?.sourceSha === failKey ? prev.reason ?? null : null);
  }

  function recordDispatchFailure(prId, shaKey, reviewerId, reason, nowMs) {
    if (disposed || !prId || !reviewerId) return;
    const record = getOrCreatePrFailureRecord(prId, shaKey);
    const prev = record.reviewers.get(reviewerId) || {
      attempts: 0,
      lastFailureAt: 0,
      nextRetryAt: 0,
      timeoutStreak: 0,
      lastReason: null,
    };
    const attempts = prev.attempts + 1;
    const isTimeout = reason === 'timeout';
    const timeoutStreak = isTimeout ? prev.timeoutStreak + 1 : 0;
    const rawBackoff = retryBaseBackoffMs * (2 ** Math.max(0, attempts - 1));
    const backoffMs = Math.min(effectiveMaxBackoffMs, rawBackoff);
    record.reviewers.set(reviewerId, {
      attempts,
      lastFailureAt: nowMs,
      nextRetryAt: nowMs + backoffMs,
      timeoutStreak,
      lastReason: reason,
    });

    if (isTimeout) {
      const prevRevState = reviewerTimeoutState.get(reviewerId);
      const baseStreak = prevRevState && (!prevRevState.cooldownUntil || nowMs < prevRevState.cooldownUntil)
        ? prevRevState.timeoutStreak
        : 0;
      const revStreak = baseStreak + 1;
      const cooldownUntil = revStreak >= timeoutStreakThreshold
        ? nowMs + reviewerTimeoutCooldownMs
        : (prevRevState?.cooldownUntil && nowMs < prevRevState.cooldownUntil ? prevRevState.cooldownUntil : 0);
      setReviewerTimeoutState(reviewerId, {
        timeoutStreak: revStreak,
        cooldownUntil,
        lastTimeoutAt: nowMs,
      });
      if (revStreak >= timeoutStreakThreshold) {
        log.warn('Reviewer placed on local PR-timeout cooldown', {
          reviewerId,
          prId,
          timeoutStreak: revStreak,
          cooldownMs: reviewerTimeoutCooldownMs,
          cooldownUntil,
        });
      }
    }
  }

  function buildReviewerFilters(prId, shaKey, nowMs, { force = false } = {}) {
    const excludeReviewers = new Set();
    const deprioritizeReviewers = new Map();
    const failedAttemptsByReviewer = new Map();

    if (!force) {
      for (const [reviewerId] of reviewerTimeoutState) {
        if (isReviewerInLocalCooldown(reviewerId, nowMs)) {
          excludeReviewers.add(reviewerId);
        }
      }
    }

    const record = failuresByPr.get(prId);
    if (record && record.sha === shaKey) {
      for (const [reviewerId, entry] of record.reviewers) {
        if (!entry || entry.attempts <= 0) continue;
        failedAttemptsByReviewer.set(reviewerId, entry.attempts);
        deprioritizeReviewers.set(reviewerId, entry.attempts);
        if (entry.attempts >= maxAttemptsPerReviewer || nowMs < entry.nextRetryAt) {
          excludeReviewers.add(reviewerId);
        }
      }
    }

    return { excludeReviewers, deprioritizeReviewers, failedAttemptsByReviewer };
  }

  function markExhaustedIfAllCapped(pr, shaKey, observedSourceSha, reason = null, forced = false) {
    const record = failuresByPr.get(pr.id);
    if (!record || record.sha !== shaKey) return false;

    const cappedReviewers = new Set();
    for (const [reviewerId, entry] of record.reviewers) {
      if (entry && entry.attempts >= maxAttemptsPerReviewer) {
        cappedReviewers.add(reviewerId);
      }
    }
    if (cappedReviewers.size === 0) return false;

    // Omit transient busy/global-cooldown/pace/circuit-breaker/quota-admission filters
    // so a temporarily unavailable peer does not permanently mark this (prId, sha) as exhausted.
    const probeStateManager = stateManager && typeof stateManager.getProject === 'function'
      ? { getProject: (pid) => stateManager.getProject(pid) }
      : null;
    const probe = selectReviewer(
      {
        getAgents,
        isAgentPaused: () => false,
        stateManager: probeStateManager,
        excludeReviewers: cappedReviewers,
        now: clock,
      },
      pr.projectId,
      pr.author,
      { paceDeferred: false, nextFreeSec: 0, allExcluded: false }
    );
    if (probe) return false;

    record.exhausted = true;
    clearRetryTimer(pr.id);
    persistExhausted(pr, shaKey, observedSourceSha, reason || record.lastShaReason || 'reviewers_exhausted', forced);
    if (!record.exhaustedWarned) {
      record.exhaustedWarned = true;
      const attemptsByReviewer = Object.fromEntries(
        [...record.reviewers.entries()].map(([id, entry]) => [id, entry.attempts])
      );
      log.warn('PR review paused — all eligible reviewers exhausted for SHA', {
        prId: pr.id,
        projectId: pr.projectId,
        headSha: observedSourceSha || null,
        shaKey,
        attemptsByReviewer,
        maxAttemptsPerReviewer,
      });
      try {
        addMessage(pr.projectId, '#general', 'System',
          `PR ${pr.id} automatic review paused — all eligible reviewers exhausted for ${(observedSourceSha || shaKey).slice(0, 9)} (a reviewer configuration or provider change will retry a bounded number of times).`,
          'system', {});
      } catch (_) { /* addMessage soft-fail */ }
    }
    return true;
  }

  /**
   * Core dispatch flow. Called from pr:opened / pr:updated subscribers and
   * exposed for direct invocation (smoke tests, manual re-review).
   *
   * opts.force is an explicit new-review request. It may target a head that already carries a
   * verdict, on an approved or changes-requested PR, and it starts a fresh attempt budget.
   * A request that has to wait is persisted with the wait (explicitReview); the wakes that
   * continue it pass opts.resume too, which stays forced but keeps the budget already spent.
   */
  async function dispatchReview(pr, opts = {}) {
    if (disposed) return { ok: false, reason: 'disposed' };
    if (!pr || !pr.projectId || !pr.id) {
      log.warn('dispatchReview: invalid pr payload', { pr });
      return { ok: false, reason: 'invalid_pr' };
    }
    const projectId = pr.projectId;
    if (!isPrWakeable(projectId, pr.id, { force: Boolean(opts.force) })) {
      // Preserve already_reviewed_sha on non-open PRs whose current head already carries a
      // submitted automatic verdict; manual approvals/rejections still fail closed as pr_superseded.
      if (!opts.force && typeof prStore?.getPR === 'function') {
        const latest = prStore.getPR(projectId, pr.id);
        const headForCheck = latest?.headSha || pr.headSha;
        if (latest
          && latest.status !== 'merged'
          && latest.status !== 'closed'
          && headForCheck
          && (!pr.headSha || pr.headSha === headForCheck)
          && hasSubmittedVerdict(latest, headForCheck)) {
          if (!hasPendingExplicitWait(projectId, pr.id, headForCheck)) {
            clearRetryTimer(pr.id);
            clearPersistedDispatch(projectId, pr.id);
          }
          log.info('Skipping review dispatch — head SHA already reviewed', {
            prId: pr.id, projectId, headSha: headForCheck,
          });
          return { ok: false, reason: 'already_reviewed_sha' };
        }
      }
      log.info('Skipping review dispatch — PR is not wakeable', {
        prId: pr.id, projectId, force: Boolean(opts.force),
      });
      return { ok: false, reason: 'pr_superseded' };
    }

    if (inFlightPrs.has(pr.id)) {
      if (opts.trigger === 'update') pendingRereviewPrs.set(pr.id, pr);
      log.info('Skipping review dispatch — review already in flight for PR', { prId: pr.id, projectId });
      return { ok: false, reason: 'review_in_flight' };
    }

    const projectDir = stateManager?.getProject?.(projectId)?.projectDir || PROJECT_DIR;
    let observedSourceSha = null;
    const resolveWaitSha = async () => {
      try {
        const sha = await getSourceShaAsync(projectDir, pr.sourceBranch);
        if (sha) return sha;
      } catch { /* fall through */ }
      return typeof pr.headSha === 'string' && RECORD_SHA_RE.test(pr.headSha) ? pr.headSha : null;
    };
    const entryEpoch = prTerminalEpoch.get(pr.id) || 0;
    const storedAtEntry = typeof prStore?.getPR === 'function' ? prStore.getPR(projectId, pr.id) : null;
    const startedOpen = Boolean(storedAtEntry && storedAtEntry.status === 'open');
    inFlightPrs.add(pr.id);
    if (opts.force) inFlightForcePrs.add(pr.id);
    // The stored head as this dispatch began, to tell a head the store advanced to meanwhile
    // from one the store already lagged behind on entry.
    const entryHeadSha = storedAtEntry?.headSha ?? null;
    // Nothing was claimed, spent or announced before the claim; queueing the newer head lets
    // the finally below hand off to it exactly once, as it does for an aborted in-flight review.
    const abortSupersededHead = (supersededBy) => {
      if (!pendingRereviewPrs.has(pr.id)) pendingRereviewPrs.set(pr.id, supersededBy);
      log.info('Aborting review dispatch before claim — PR head advanced while the review was being prepared', {
        prId: pr.id, projectId, observedSourceSha, currentTipSha: supersededBy.newHeadSha ?? supersededBy.headSha ?? null,
      });
      return { ok: false, reason: 'sha_superseded' };
    };
    try {
      const freshExplicit = Boolean(opts.force && !opts.resume);
      const held = stateManager?.isProjectAdmittedForAutonomousWork?.(projectId, clock()) === false;
      const draining = typeof drainController?.isDraining === 'function' && drainController.isDraining();
      if (held || draining) {
        const reason = draining ? 'draining' : 'project_held';
        const waitSha = await resolveWaitSha();
        if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
          return { ok: false, reason: supersededReason() };
        }
        if (waitSha) {
          observedSourceSha = waitSha;
          const supersededDuringWait = supersedingHead(pr, projectId, waitSha, entryHeadSha);
          if (supersededDuringWait) return abortSupersededHead(supersededDuringWait);
          if (!opts.force && (lastReviewedShaByPr.get(pr.id) === waitSha || hasSubmittedVerdict(pr, waitSha))) {
            if (!hasPendingExplicitWait(projectId, pr.id, waitSha)) {
              clearRetryTimer(pr.id);
              clearPersistedDispatch(projectId, pr.id);
            }
            log.info('Skipping review wait — head SHA already reviewed', {
              prId: pr.id, projectId, headSha: waitSha,
            });
            return { ok: false, reason: 'already_reviewed_sha' };
          }
          if (freshExplicit) {
            clearPrFailureState(pr.id);
          }
          const nowMsWait = clock();
          let selectMeta = null;
          if (!draining && held) {
            const admission = stateManager?.projectAdmission?.(projectId, { now: nowMsWait, includeNext: true });
            selectMeta = admissionWakeMeta(admission, 'project_held', nowMsWait);
          }
          const nextWakeAtMs = resolveNextWakeAt(pr, waitSha, { reason, selectMeta, nowMs: nowMsWait, opts });
          const { prevReason } = persistWaiting(pr, waitSha, { reason, nextWakeAtMs, opts, forced: Boolean(opts.force), resetBudget: freshExplicit });
          announceWait(pr, reason, waitMessage(pr, reason, waitSha), prevReason);
          scheduleRetry(pr, waitSha, { retryAt: nextWakeAtMs, trigger: opts.trigger, force: Boolean(opts.force) });
        }
        return { ok: false, reason };
      }
      // A fresh explicit request starts a new attempt budget; a resumed one keeps its own.
      if (freshExplicit) {
        clearPrFailureState(pr.id);
      }
      // P0-9 / B1: Require an immutable resolved source SHA BEFORE computing diff.
      // Never fall back to mutable pr.sourceBranch as diff target or pr.headSha as observedSourceSha.
      observedSourceSha = await getSourceShaAsync(projectDir, pr.sourceBranch);
      if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
        return { ok: false, reason: supersededReason() };
      }
      if (!observedSourceSha) {
        if (pr.headSha && (!opts.force || opts.resume)) {
          const restored = restoreFailureRecordFromPersisted(pr, pr.headSha);
          const persistedPre = getPersistedDispatch(projectId, pr.id);
          if (opts.recheck && restored && !restored.exhausted
            && persistedPre && persistedPre.sourceSha === pr.headSha
            && persistedPre.state === 'waiting' && persistedPre.reason === 'sha_resolution_failed'
            && Number.isFinite(restored.shaNextRetryAt) && restored.shaNextRetryAt > clock()) {
            scheduleRetry(pr, pr.headSha, { retryAt: restored.shaNextRetryAt, trigger: opts.trigger, force: Boolean(opts.force) });
            return { ok: false, reason: 'sha_resolution_failed' };
          }
        }
        recordPreReviewFailure(pr, pr.headSha || '__no_sha__', 'sha_resolution_failed', opts.trigger, Boolean(opts.force));
        log.warn('Source SHA resolution failed; aborting review dispatch', {
          prId: pr.id, projectId, sourceBranch: pr.sourceBranch,
        });
        return { ok: false, reason: 'sha_resolution_failed' };
      }
      const supersededDuringResolve = supersedingHead(pr, projectId, observedSourceSha, entryHeadSha);
      if (supersededDuringResolve) return abortSupersededHead(supersededDuringResolve);
      if (opts.recoveryRound) {
        const persisted = getPersistedDispatch(pr.projectId, pr.id);
        const existing = failuresByPr.get(pr.id);
        if (existing && existing.sha === observedSourceSha) {
          existing.exhausted = false;
          existing.exhaustedWarned = false;
          existing.recoveryRounds = persisted?.recoveryRounds ?? existing.recoveryRounds ?? 0;
          existing.eligibilityFingerprint = persisted?.eligibilityFingerprint ?? existing.eligibilityFingerprint ?? null;
        } else {
          const fresh = getOrCreatePrFailureRecord(pr.id, observedSourceSha);
          fresh.recoveryRounds = persisted?.recoveryRounds ?? 0;
          fresh.eligibilityFingerprint = persisted?.eligibilityFingerprint ?? null;
        }
      } else if (!opts.force || opts.resume) {
        restoreFailureRecordFromPersisted(pr, observedSourceSha);
      }
      // Terminal for this SHA, so it precedes the diff: redispatching an
      // already-reviewed head costs one rev-parse, not a full git diff.
      if (!opts.force && (lastReviewedShaByPr.get(pr.id) === observedSourceSha || hasSubmittedVerdict(pr, observedSourceSha))) {
        if (!hasPendingExplicitWait(projectId, pr.id, observedSourceSha)) {
          clearRetryTimer(pr.id);
          clearPersistedDispatch(projectId, pr.id);
        }
        log.info('Skipping review dispatch — head SHA already reviewed', {
          prId: pr.id, projectId, headSha: observedSourceSha,
        });
        return { ok: false, reason: 'already_reviewed_sha' };
      }

      // The diff is needed to review, never to select a reviewer. A dispatch for a
      // SHA that already has a durable record is a wake of a known-waiting PR: it runs
      // the local eligibility check first and resolves the diff only once a reviewer
      // is found, so repeated wakes never run git diff. A first evaluation resolves
      // the diff up front so an empty diff ends the dispatch before a wait is recorded.
      const persistedForSha = getPersistedDispatch(projectId, pr.id);
      const isWake = Boolean(persistedForSha && persistedForSha.sourceSha === observedSourceSha);
      if (opts.recheck && (!opts.force || opts.resume) && isWake
        && persistedForSha.state === 'waiting' && PRE_REVIEW_FAILURE_REASONS.has(persistedForSha.reason)) {
        const failureRec = failuresByPr.get(pr.id);
        if (failureRec && failureRec.sha === observedSourceSha && !failureRec.exhausted
          && Number.isFinite(failureRec.shaNextRetryAt) && failureRec.shaNextRetryAt > clock()) {
          scheduleRetry(pr, observedSourceSha, { retryAt: failureRec.shaNextRetryAt, trigger: opts.trigger, force: Boolean(opts.force) });
          return { ok: false, reason: persistedForSha.reason };
        }
      }
      // Resolves the diff for this SHA, or the reason that ends the dispatch.
      const resolveDiff = async () => {
        const text = await computeDiffAsync(projectDir, pr.targetBranch, observedSourceSha, diffBudget);
        if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
          return { reason: supersededReason() };
        }
        if (text === null) {
          recordPreReviewFailure(pr, observedSourceSha, 'diff_failed', opts.trigger, Boolean(opts.force));
          log.warn('Diff computation failed; aborting review dispatch', { prId: pr.id });
          return { reason: 'diff_failed' };
        }
        if (text === '(no changes between branches)' || !text.trim()) {
          // Nothing to review at this SHA: drop any wait so later wakes skip the PR.
          clearRetryTimer(pr.id);
          clearPersistedDispatch(projectId, pr.id);
          log.info('Skipping review dispatch — diff between branches is empty', {
            prId: pr.id, projectId, sourceBranch: pr.sourceBranch, targetBranch: pr.targetBranch,
          });
          return { reason: 'empty_diff' };
        }
        return { diff: text };
      };
      let diff = null;
      if (!isWake) {
        const resolved = await resolveDiff();
        if (!resolved.diff) return { ok: false, reason: resolved.reason };
        diff = resolved.diff;
      }

      const shaKey = observedSourceSha || '__no_sha__';
      const existingFailure = failuresByPr.get(pr.id);
      if (existingFailure && observedSourceSha && existingFailure.sha !== observedSourceSha) {
        clearPrFailureState(pr.id);
      }
      const existingTimer = pendingRetryTimers.get(pr.id);
      if (existingTimer && observedSourceSha && existingTimer.shaKey !== observedSourceSha) {
        clearRetryTimer(pr.id);
      }
      if (!opts.force && isShaExhausted(pr.id, shaKey)) {
        clearRetryTimer(pr.id);
        log.info('Skipping review dispatch — all eligible reviewers exhausted for SHA', {
          prId: pr.id, projectId, headSha: observedSourceSha,
        });
        return { ok: false, reason: 'reviewers_exhausted', allExcluded: true };
      }

      log.info('Dispatching review', { prId: pr.id, projectId, author: pr.author, headSha: observedSourceSha });

      const runSelectReviewer = (nowForSelect, extraExcluded = null) => {
        const filters = buildReviewerFilters(pr.id, shaKey, nowForSelect, { force: Boolean(opts.force) });
        const excludeReviewers = extraExcluded && extraExcluded.size > 0
          ? [...new Set([...(filters.excludeReviewers || []), ...extraExcluded])]
          : filters.excludeReviewers;
        const meta = { paceDeferred: false, nextFreeSec: 0, allExcluded: false };
        const picked = selectReviewer(
          {
            getAgents,
            busyAgents,
            isAgentCoolingDown,
            isAgentPaused,
            stateManager,
            circuitBreaker,
            isPaceAllowed,
            excludeReviewers,
            deprioritizeReviewers: filters.deprioritizeReviewers,
            failedAttemptsByReviewer: filters.failedAttemptsByReviewer,
            now: clock,
          },
          projectId,
          pr.author,
          meta
        );
        return { reviewer: picked, selectMeta: meta };
      };

      const handleNoReviewer = (meta, nowMsWait, { returnExactWaitReason = false } = {}) => {
        if (meta.impossibleRoster === true) {
          const { prevReason } = persistImpossible(pr, observedSourceSha, Boolean(opts.force), { resetBudget: freshExplicit });
          announceWait(pr, 'no_eligible_reviewer',
            `PR ${pr.id} automatic review cannot run — no agent in this project's roster can review ${observedSourceSha.slice(0, 9)}.`,
            prevReason);
          log.warn('No structurally eligible reviewer agent for PR', { prId: pr.id, projectId, author: pr.author });
          return { ok: false, reason: 'no_reviewer', impossible: true };
        }
        const failureRecord = failuresByPr.get(pr.id);
        if (meta.allExcluded && markExhaustedIfAllCapped(pr, shaKey, observedSourceSha, failureRecord?.lastShaReason, Boolean(opts.force))) {
          return { ok: false, reason: 'reviewers_exhausted', allExcluded: true };
        }
        const reason = pickWaitReason(meta);
        const nextWakeAtMs = resolveNextWakeAt(pr, observedSourceSha, { reason, selectMeta: meta, nowMs: nowMsWait, opts });
        const attemptsByReviewer = attemptsByReviewerFromRecord(failureRecord);
        const { prevReason } = persistWaiting(pr, observedSourceSha, { reason, nextWakeAtMs, opts, attemptsByReviewer, forced: Boolean(opts.force), resetBudget: freshExplicit });
        announceWait(pr, reason, waitMessage(pr, reason, observedSourceSha), prevReason);
        scheduleRetry(pr, shaKey, { retryAt: nextWakeAtMs, trigger: opts.trigger, force: Boolean(opts.force) });
        log.info('PR review waiting for reviewer availability', {
          prId: pr.id, projectId, author: pr.author, headSha: observedSourceSha,
          reason, nextWakeAt: new Date(nextWakeAtMs).toISOString(),
        });
        if (meta.paceDeferred) return { ok: false, reason: 'pace_limited', nextFreeSec: meta.nextFreeSec };
        if (meta.allExcluded) return { ok: false, reason: 'reviewers_backed_off', allExcluded: true };
        if (returnExactWaitReason && (reason === 'quota_exhausted' || reason === 'project_held' || reason === 'reviewer_busy')) {
          return { ok: false, reason };
        }
        return { ok: false, reason: 'no_reviewer' };
      };

      let { reviewer, selectMeta } = runSelectReviewer(clock());
      if (!reviewer) {
        return handleNoReviewer(selectMeta, clock());
      }

      // A reviewer is available: only now does a wake pay for the diff.
      let awaitedDiffAfterSelect = false;
      if (diff === null) {
        awaitedDiffAfterSelect = true;
        const resolved = await resolveDiff();
        if (!resolved.diff) return { ok: false, reason: resolved.reason };
        diff = resolved.diff;
      }
      // The last await before the claim: a head that arrived during it ends this dispatch
      // here, so no claim, pace slot or reviewer turn is spent on a revision already replaced.
      const supersededBeforeClaim = supersedingHead(pr, projectId, observedSourceSha, entryHeadSha);
      if (supersededBeforeClaim) return abortSupersededHead(supersededBeforeClaim);

    if (typeof drainController?.isDraining === 'function' && drainController.isDraining()) {
      const nowMsWait = clock();
      const nextWakeAtMs = resolveNextWakeAt(pr, observedSourceSha, { reason: 'draining', nowMs: nowMsWait, opts });
      const { prevReason } = persistWaiting(pr, observedSourceSha, {
        reason: 'draining', nextWakeAtMs, opts,
        attemptsByReviewer: attemptsByReviewerFromRecord(failuresByPr.get(pr.id)),
        forced: Boolean(opts.force),
        resetBudget: freshExplicit,
      });
      announceWait(pr, 'draining', waitMessage(pr, 'draining', observedSourceSha), prevReason);
      scheduleRetry(pr, shaKey, { retryAt: nextWakeAtMs, trigger: opts.trigger, force: Boolean(opts.force) });
      return { ok: false, reason: 'draining' };
    }

    const tryReserveReviewer = (agentId, timeoutMs) => {
      if (!busyAgents || !agentId) return { reserved: true, token: null };
      if (typeof busyAgents.tryCheckout === 'function') {
        const token = busyAgents.tryCheckout(agentId, { type: 'reviewing', projectId, timeoutMs });
        return token ? { reserved: true, token } : { reserved: false, token: null };
      }
      if (typeof busyAgents.has === 'function' && typeof busyAgents.add === 'function') {
        if (busyAgents.has(agentId)) return { reserved: false, token: null };
        busyAgents.add(agentId);
        return { reserved: true, token: null };
      }
      if (typeof busyAgents.checkout === 'function') {
        if (typeof busyAgents.has === 'function' && busyAgents.has(agentId)) {
          return { reserved: false, token: null };
        }
        const token = busyAgents.checkout(agentId, { type: 'reviewing', projectId, timeoutMs }) || null;
        return { reserved: true, token };
      }
      return { reserved: true, token: null };
    };
    const unmarkReviewerBusy = (agentId, expectedToken = null) => {
      if (!busyAgents || !agentId) return;
      if (typeof busyAgents.delete === 'function') busyAgents.delete(agentId);
      else if (typeof busyAgents.checkin === 'function') busyAgents.checkin(agentId, expectedToken);
    };

    // Synchronously revalidate reviewer eligibility after any await (diff resolution) and
    // atomically reserve the reviewer BEFORE persistClaim / recordPaceDispatch so two
    // concurrent wakes can never claim or overwrite the same reviewer cookie.
    let reviewToken = null;
    let inactivityMs = 0;
    let hardCeilingMs = 0;
    const failedReservationIds = new Set();
    if (awaitedDiffAfterSelect) {
      ({ reviewer, selectMeta } = runSelectReviewer(clock()));
      if (!reviewer) {
        return handleNoReviewer(selectMeta, clock(), { returnExactWaitReason: true });
      }
    }
    while (reviewer) {
      // Selection and the diff are not atomic with admission: a concurrent dispatch can spend the
      // reviewer's last quota in between. Re-check against the selected reviewer's own bucket and
      // keep the reset time it advertises.
      if (stateManager?.isProjectAdmittedForAutonomousWork?.(projectId, clock(), quotaKeyForAgent(reviewer)) === false) {
        const nowMsWait = clock();
        const admission = stateManager?.projectAdmission?.(projectId, { now: nowMsWait, provider: quotaKeyForAgent(reviewer), includeNext: true });
        const reason = admissionDenialReason(stateManager, projectId, admission, nowMsWait);
        const admissionMeta = admissionWakeMeta(admission, reason, nowMsWait);
        const nextWakeAtMs = resolveNextWakeAt(pr, observedSourceSha, { reason, selectMeta: admissionMeta, nowMs: nowMsWait, opts });
        const { prevReason } = persistWaiting(pr, observedSourceSha, {
          reason, nextWakeAtMs, opts,
          attemptsByReviewer: attemptsByReviewerFromRecord(failuresByPr.get(pr.id)),
          forced: Boolean(opts.force),
          resetBudget: freshExplicit,
        });
        announceWait(pr, reason, waitMessage(pr, reason, observedSourceSha), prevReason);
        scheduleRetry(pr, shaKey, { retryAt: nextWakeAtMs, trigger: opts.trigger, force: Boolean(opts.force) });
        return { ok: false, reason };
      }
      ({ inactivityMs, hardCeilingMs } = resolveReviewTimeouts(reviewer, config?.pr));
      const reservation = tryReserveReviewer(reviewer.id, hardCeilingMs);
      if (reservation.reserved) {
        reviewToken = reservation.token;
        break;
      }
      failedReservationIds.add(reviewer.id);
      ({ reviewer, selectMeta } = runSelectReviewer(clock(), failedReservationIds));
      if (!reviewer) {
        return handleNoReviewer(selectMeta, clock(), { returnExactWaitReason: true });
      }
    }

    const prompt = buildReviewPrompt(reviewer, pr, diff, projectId, resolveReviewSteeringBlock(projectDir, projectId, pr));
    log.info('Reviewer selected', { prId: pr.id, reviewerId: reviewer.id, reviewerName: reviewer.name ?? null, diffLen: diff.length });

    let reviewerReleased = false;
    const releaseReservedReviewer = () => {
      if (reviewerReleased) return;
      reviewerReleased = true;
      unmarkReviewerBusy(reviewer.id, reviewToken);
    };

    let claimResult;
    try {
      claimResult = persistClaim(pr, observedSourceSha, reviewer.id, clock(), Boolean(opts.force), { resetBudget: freshExplicit });
    } catch (claimErr) {
      releaseReservedReviewer();
      throw claimErr;
    }
    if (claimResult.supported && !claimResult.stored) {
      releaseReservedReviewer();
      const reason = ((opts.force ? isPrTerminalInStore(projectId, pr.id) : !isPrOpenInStore(projectId, pr.id))
        || isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen))
        ? supersededReason()
        : 'claim_failed';
      log.warn('Aborting review dispatch — claim could not be persisted', { prId: pr.id, reviewer: reviewer.id, reason });
      return { ok: false, reason };
    }
    const claimToken = claimResult.token;
    clearRetryTimer(pr.id);
    if (typeof recordPaceDispatch === 'function') {
      try {
        recordPaceDispatch(reviewer.provider, reviewer.model, reviewer);
      } catch (paceErr) {
        releaseReservedReviewer();
        throw paceErr;
      }
    }

    const controller = new AbortController();
    const attemptToken = Symbol('pr-review-attempt');
    const startedAt = clock();
    let timedOut = false;
    let settled = false;
    let stopReason = null;
    let lastSignature = null;
    let identicalStreak = 0;
    let inactivityTimer = null;
    let hardCeilingTimer = null;
    let rejectDeadline = null;

    const deadlinePromise = new Promise((_, reject) => {
      rejectDeadline = reject;
    });
    deadlinePromise.catch(() => {});

    const clearDeadlineTimers = () => {
      if (inactivityTimer != null) { cancelTimer(inactivityTimer); inactivityTimer = null; }
      if (hardCeilingTimer != null) { cancelTimer(hardCeilingTimer); hardCeilingTimer = null; }
    };

    const triggerTimeout = (kind) => {
      if (settled) return;
      settled = true;
      timedOut = true;
      stopReason = kind;
      clearDeadlineTimers();
      try { controller.abort(kind); } catch { /* ignore */ }
      const elapsedSec = Math.max(0, Math.round((clock() - startedAt) / 1000));
      const err = new Error(`${reviewer.id} timed out after ${elapsedSec}s (${kind})`);
      err.code = 'REVIEW_TIMEOUT';
      err.timeoutKind = kind;
      rejectDeadline(err);
    };

    const triggerExternalAbort = (reason) => {
      if (settled) return;
      settled = true;
      stopReason = reason;
      clearDeadlineTimers();
      try { controller.abort(reason); } catch { /* ignore */ }
      const err = new Error(`${reviewer.id} review aborted (${reason})`);
      err.code = 'REVIEW_ABORTED';
      rejectDeadline(err);
    };

    const armInactivityTimer = (delayMs) => {
      if (inactivityTimer != null) { cancelTimer(inactivityTimer); inactivityTimer = null; }
      if (settled) return;
      const clamped = Math.max(1, Math.floor(delayMs));
      inactivityTimer = scheduleTimer(() => triggerTimeout('inactivity'), clamped);
      if (typeof inactivityTimer?.unref === 'function') inactivityTimer.unref();
    };

    hardCeilingTimer = scheduleTimer(() => triggerTimeout('hard_ceiling'), hardCeilingMs);
    if (typeof hardCeilingTimer?.unref === 'function') hardCeilingTimer.unref();
    armInactivityTimer(inactivityMs);

    const onActivity = (event, detail = undefined, _stream = undefined, meta = undefined) => {
      if (settled) return;
      const payload = meta !== undefined ? meta : (detail !== undefined ? detail : event);
      const { meaningful, signature } = classifyReviewProgress(payload);
      if (!meaningful) return;
      const elapsed = Math.max(0, clock() - startedAt);
      const remaining = hardCeilingMs - elapsed;
      if (remaining <= 0) {
        triggerTimeout('hard_ceiling');
        return;
      }
      if (signature !== null) {
        if (signature === lastSignature) {
          identicalStreak += 1;
          if (identicalStreak >= maxIdenticalProgressStreak) {
            log.warn('PR reviewer emitted repeated identical progress — aborting stall loop', {
              prId: pr.id, reviewer: reviewer.id, identicalStreak, elapsedMs: elapsed, lastSignature,
            });
            triggerTimeout('stall_loop');
            return;
          }
        } else {
          lastSignature = signature;
          identicalStreak = 1;
        }
      }
      armInactivityTimer(Math.min(inactivityMs, remaining));
    };

    inFlightControllers.set(pr.id, {
      token: attemptToken,
      controller,
      abortExternal: triggerExternalAbort,
      sha: observedSourceSha,
    });

    let rawResponse;
    let sendPromiseRef = null;
    let sendSettled = false;
    try {
      const sendPromise = Promise.resolve().then(() => reviewer.send(prompt, projectDir, {
        maxTurns: reviewMaxTurns,
        signal: controller.signal,
        onActivity,
        inactivityTimeoutMs: inactivityMs,
        hardCeilingMs,
        timeoutMs: hardCeilingMs,
      }));
      sendPromiseRef = sendPromise;
      sendPromise.finally(() => { sendSettled = true; }).catch(() => {});
      sendPromise.catch(() => {});
      const racedSend = typeof withTimeout === 'function'
        ? withTimeout(sendPromise, hardCeilingMs, reviewer.id)
        : sendPromise;
      racedSend.catch(() => {});
      rawResponse = await Promise.race([racedSend, deadlinePromise]);
      settled = true;
    } catch (err) {
      settled = true;
      const isTimeout = timedOut || controller.signal.aborted || /timeout/i.test(err?.message || '');
      if (isTimeout && !controller.signal.aborted) {
        try { controller.abort(stopReason || 'timeout'); } catch { /* ignore */ }
      }
      const reason = isTimeout ? 'timeout' : 'send_failed';
      if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
        log.info('Skipping failure recording and retry scheduling — PR superseded or dispatcher disposed while review was in flight', {
          prId: pr.id, reviewer: reviewer.id, disposed, reason,
        });
        return { ok: false, reason: supersededReason() };
      }
      if (stopReason === 'sha_superseded') {
        log.info('Aborted in-flight review because PR head advanced to a newer SHA — handing off without failure penalty', {
          prId: pr.id, reviewer: reviewer.id, observedSourceSha,
        });
        return { ok: false, reason: 'sha_superseded' };
      }
      if (!isClaimHeld(pr, claimToken, observedSourceSha, { allowNonOpen: Boolean(opts.force) })) {
        log.info('Discarding in-flight review failure — claim lost', { prId: pr.id, reviewer: reviewer.id, reason });
        return { ok: false, reason: 'claim_lost' };
      }
      recordDispatchFailure(pr.id, shaKey, reviewer.id, reason, clock());
      if (!markExhaustedIfAllCapped(pr, shaKey, observedSourceSha, reason, Boolean(opts.force))) {
        const wakeAtMs = scheduleNextRetryAfterFailure(pr, shaKey, reason, opts.trigger, Boolean(opts.force));
        persistFailureWait(pr, shaKey, observedSourceSha, reason, wakeAtMs, Boolean(opts.force));
      }
      log.error('Reviewer dispatch failed', {
        prId: pr.id, reviewer: reviewer.id, error: err.message, timedOut: isTimeout, timeoutKind: stopReason,
      });
      return { ok: false, reason, error: err.message };
    } finally {
      settled = true;
      clearDeadlineTimers();
      if (inFlightControllers.get(pr.id)?.token === attemptToken) {
        inFlightControllers.delete(pr.id);
      }
      // On sha_superseded external abort, defer releasing the reviewer cookie until the aborted
      // child exits teardown (bounded by safety timer) so the immediate re-dispatch of the new
      // SHA cannot collide with the exiting sandbox process (duplicate spawn error).
      if (stopReason === 'sha_superseded' && sendPromiseRef && !sendSettled) {
        const teardownSafetyMs = Math.max(10_000, Number(config?.pr?.abortTeardownGraceMs) || 15_000);
        const releaseAndWake = () => {
          releaseReservedReviewer();
          if (!disposed) scheduleEligibilityPass(projectId, { agentId: reviewer.id });
        };
        const safetyTimer = scheduleTimer(releaseAndWake, teardownSafetyMs);
        if (typeof safetyTimer?.unref === 'function') safetyTimer.unref();
        sendPromiseRef.finally(() => {
          cancelTimer(safetyTimer);
          releaseAndWake();
        }).catch(() => {});
      } else {
        releaseReservedReviewer();
      }
    }
    if (timedOut && typeof rawResponse === 'undefined') {
      if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
        return { ok: false, reason: supersededReason() };
      }
      if (!isClaimHeld(pr, claimToken, observedSourceSha, { allowNonOpen: Boolean(opts.force) })) {
        log.info('Discarding in-flight review timeout — claim lost', { prId: pr.id, reviewer: reviewer.id });
        return { ok: false, reason: 'claim_lost' };
      }
      recordDispatchFailure(pr.id, shaKey, reviewer.id, 'timeout', clock());
      if (!markExhaustedIfAllCapped(pr, shaKey, observedSourceSha, 'timeout', Boolean(opts.force))) {
        const wakeAtMs = scheduleNextRetryAfterFailure(pr, shaKey, 'timeout', opts.trigger, Boolean(opts.force));
        persistFailureWait(pr, shaKey, observedSourceSha, 'timeout', wakeAtMs, Boolean(opts.force));
      }
      return { ok: false, reason: 'timeout' };
    }
    if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
      log.info('Discarding in-flight review response — PR superseded or dispatcher disposed', {
        prId: pr.id, reviewer: reviewer.id, disposed,
      });
      return { ok: false, reason: supersededReason() };
    }
    if (!isClaimHeld(pr, claimToken, observedSourceSha, { allowNonOpen: Boolean(opts.force) })) {
      log.info('Discarding in-flight review response — claim lost', { prId: pr.id, reviewer: reviewer.id });
      return { ok: false, reason: 'claim_lost' };
    }
    clearReviewerTimeoutState(reviewer.id);

    recordProviderTurn(stateManager, reviewer, rawResponse);
    // Normalize response → string (matches commit 0df374f8 + d950e914 pattern)
    const text = typeof rawResponse === 'string' ? rawResponse
      : (rawResponse?.text != null ? String(rawResponse.text)
                                   : (rawResponse == null ? '' : String(rawResponse)));

    const parsed = parseVerdict(text);
    if (!parsed) {
      log.error('Reviewer response missing VERDICT marker', {
        prId: pr.id, reviewer: reviewer.id, responseLen: text.length,
        tail: text.slice(-200),
      });
      // Persist a 'commented' review with the raw text so operator can see what happened.
      // (Phase 1.1 enum is 'commented'; previously this used 'comment' which threw.)
      try {
        prStore.addReview(projectId, pr.id, {
          reviewer: reviewer.id,
          status: 'commented',
          summary: text.slice(0, 2000) + (text.length > 2000 ? '\n... (truncated)' : ''),
          approvedSourceSha: null,
          reviewedSourceSha: observedSourceSha,
          dispatchOutcome: 'parse_failed',
        });
      } catch (e) {
        log.warn('Fallback commented-review write failed', { prId: pr.id, error: e.message });
      }
      recordDispatchFailure(pr.id, shaKey, reviewer.id, 'parse_failed', clock());
      if (!markExhaustedIfAllCapped(pr, shaKey, observedSourceSha, 'parse_failed', Boolean(opts.force))) {
        const wakeAtMs = scheduleNextRetryAfterFailure(pr, shaKey, 'parse_failed', opts.trigger, Boolean(opts.force));
        persistFailureWait(pr, shaKey, observedSourceSha, 'parse_failed', wakeAtMs, Boolean(opts.force));
      }
      return { ok: false, reason: 'parse_failed' };
    }

    // P0-9 / B1 & B2: Verify live source branch HEAD resolves and matches observedSourceSha
    // after reviewer.send() completes. Never fall back to prStore.headSha or a post-review SHA.
    const liveBranchSha = await getSourceShaAsync(projectDir, pr.sourceBranch);
    if (isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
      log.info('Discarding post-review result — PR superseded or dispatcher disposed during SHA verification', {
        prId: pr.id, reviewer: reviewer.id, disposed,
      });
      return { ok: false, reason: supersededReason() };
    }
    if (!isClaimHeld(pr, claimToken, observedSourceSha, { allowNonOpen: Boolean(opts.force) })) {
      log.info('Discarding post-review result — claim lost during SHA verification', {
        prId: pr.id, reviewer: reviewer.id,
      });
      return { ok: false, reason: 'claim_lost' };
    }
    if (!liveBranchSha) {
      const shortObs = observedSourceSha.slice(0, 9);
      log.warn('Discarding review status transition — could not verify live source branch SHA after review', {
        prId: pr.id, reviewer: reviewer.id, observedSourceSha, verdict: parsed.status,
      });
      try {
        prStore.addReview(projectId, pr.id, {
          reviewer: reviewer.id,
          status: 'commented',
          summary: `[Unverified review for ${shortObs}; source branch SHA could not be verified post-review]\n${parsed.summary}`,
          approvedSourceSha: null,
          reviewedSourceSha: observedSourceSha,
          dispatchOutcome: 'unverified',
        });
      } catch (verifyErr) {
        log.warn('Unverified review comment write failed', { prId: pr.id, error: verifyErr.message });
      }
      clearPersistedDispatch(projectId, pr.id);
      return { ok: false, reason: 'sha_verification_failed', observedSourceSha, currentTipSha: null };
    }
    if (liveBranchSha !== observedSourceSha) {
      const shortObs = observedSourceSha.slice(0, 9);
      const shortCur = liveBranchSha.slice(0, 9);
      log.info('Discarding stale review status transition — branch head advanced during review', {
        prId: pr.id, reviewer: reviewer.id, observedSourceSha, currentTipSha: liveBranchSha, verdict: parsed.status,
      });
      try {
        prStore.addReview(projectId, pr.id, {
          reviewer: reviewer.id,
          status: 'commented',
          summary: `[Stale review for ${shortObs}; branch advanced to ${shortCur}]\n${parsed.summary}`,
          approvedSourceSha: null,
          reviewedSourceSha: observedSourceSha,
          dispatchOutcome: 'stale',
        });
      } catch (staleErr) {
        log.warn('Stale review comment write failed', { prId: pr.id, error: staleErr.message });
      }
      clearPersistedDispatch(projectId, pr.id);
      return { ok: false, reason: 'stale_review', observedSourceSha, currentTipSha: liveBranchSha };
    }

    if (!isClaimHeld(pr, claimToken, observedSourceSha, { allowNonOpen: Boolean(opts.force) })) {
      log.info('Discarding post-review verdict — claim lost', { prId: pr.id, reviewer: reviewer.id });
      return { ok: false, reason: 'claim_lost' };
    }
    // Bind approval strictly to the exact SHA that was diffed, reviewed, and re-verified post-await.
    const sourceSha = parsed.status === 'approved' ? observedSourceSha : null;
    const authorizationRequirement = (
      parsed.status === 'approved'
      && Array.isArray(parsed.authorizationItems)
      && parsed.authorizationItems.length > 0
      && !parsed.authorizationErrors?.length
    )
      ? { approvedSourceSha: sourceSha, items: parsed.authorizationItems }
      : null;

    try {
      const updated = prStore.addReview(projectId, pr.id, {
        reviewer: reviewer.id,
        reviewerRole: reviewer.role,
        status: parsed.status,
        summary: parsed.summary,
        approvedSourceSha: sourceSha,
        reviewedSourceSha: observedSourceSha,
        dispatchOutcome: 'verdict',
        ...(Array.isArray(parsed.findings) ? { findings: parsed.findings } : {}),
        ...(authorizationRequirement ? { authorizationRequirement } : {}),
      });
      if (observedSourceSha) lastReviewedShaByPr.set(pr.id, observedSourceSha);
      clearPersistedDispatch(projectId, pr.id);
      clearWaitNotice(pr);
      clearPrFailureState(pr.id);
      log.info('Review submitted', {
        prId: pr.id, reviewer: reviewer.id, status: parsed.status,
        approvedSourceSha: sourceSha, hasAuthorizationRequirement: Boolean(authorizationRequirement),
        newPrStatus: updated.status,
      });
      try {
        addMessage(projectId, '#general', 'System',
          `PR ${pr.id} reviewed by @${reviewer.id}: ${parsed.status}` +
          (parsed.status === 'approved' && (pr.requiresOperatorApproval || authorizationRequirement)
            ? ' (awaiting operator merge)' : ''),
          'system', {});
      } catch (_) { /* addMessage soft-fail */ }
      return {
        ok: true,
        prStatus: updated.status,
        reviewerId: reviewer.id,
        verdict: parsed.status,
        ...(authorizationRequirement ? { authorizationRequirement } : {}),
      };
    } catch (err) {
      clearPersistedDispatch(projectId, pr.id);
      log.error('addReview failed', { prId: pr.id, reviewer: reviewer.id, error: err.message });
      return { ok: false, reason: 'addReview_failed', error: err.message };
    }
    } finally {
      let handedOff = false;
      try {
        if (!isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)) {
          const queued = pendingRereviewPrs.get(pr.id);
          if (queued) {
            pendingRereviewPrs.delete(pr.id);
            const latest = prStore?.getPR?.(projectId, pr.id) || queued;
            const latestSha = latest?.headSha || await getSourceShaAsync(projectDir, latest.sourceBranch) || null;
            const freshLatest = prStore?.getPR?.(projectId, pr.id) || latest;
            const isTerminal = !freshLatest || freshLatest.status === 'merged' || freshLatest.status === 'closed';
            if (!isDispatchSuperseded(pr.id, projectId, entryEpoch, startedOpen)
              && !isTerminal
              && (!latestSha || (latestSha !== observedSourceSha && lastReviewedShaByPr.get(pr.id) !== latestSha))) {
              inFlightPrs.delete(pr.id);
              prTerminalEpoch.delete(pr.id);
              handedOff = true;
              dispatchReview(freshLatest, { trigger: 'update' }).catch(err => {
                log.error('dispatchReview queued re-review error', { prId: pr?.id, error: err.message });
              });
            }
          }
        }
      } finally {
        inFlightForcePrs.delete(pr.id);
        if (!handedOff) {
          inFlightPrs.delete(pr.id);
          prTerminalEpoch.delete(pr.id);
        }
      }
    }
  }

  // ─── Eligibility-change wakes and startup reconciliation ─────────────────
  // providers: pace-setting keys, which may be a 'provider:bucket' sub-key. bucketKeys: quota
  // bucket resets, which concern exactly that bucket.
  const pendingEligibility = {
    all: false,
    projects: new Set(),
    agentIds: new Set(),
    providers: new Set(),
    bucketKeys: new Set(),
    recoveredProviders: new Set(),
  };
  const reconcileQueue = [];
  let reconcileActive = 0;
  const RECONCILE_CONCURRENCY = 2;

  function listProjectIds() {
    try { return (stateManager?.listProjects?.() || []).map(project => project?.id).filter(Boolean); }
    catch { return []; }
  }

  // Open PRs, plus approved and changes-requested ones. Only a persisted explicit new-review
  // request keeps the latter wakeable; both passes check for it before acting.
  function listReviewablePrEntries(projectId) {
    if (typeof prStore?.listPRs !== 'function') return [];
    try {
      return prStore.listPRs(projectId, { status: REVIEWABLE_PR_STATUSES }) || [];
    } catch { return []; }
  }

  function projectAffectedByAgent(projectId, agentId) {
    if (!agentId) return true;
    const project = stateManager?.getProject?.(projectId);
    const roster = project?.agents ?? null;
    if (!roster) return true;
    const agent = (getAgents() || {})[agentId];
    if (!agent) return true;
    return rosterAllowsAgent(roster, agentId, agent, 'reviewer') || rosterAllowsAgent(roster, agentId, agent, 'developer');
  }

  // A pace-setting key may be a bare model name (config.pace.maxPerModel) or, with
  // subBucketPrefix, a 'provider:bucket' sub-key: the provider-level pace caps behind such a
  // key apply to every agent of that provider, not only to the one model it names.
  function projectAffectedByProvider(projectId, provider, { subBucketPrefix = false } = {}) {
    if (!provider) return true;
    const agentsMap = getAgents() || {};
    const project = stateManager?.getProject?.(projectId);
    const roster = project?.agents ?? null;
    for (const [id, agent] of Object.entries(agentsMap)) {
      if (!agent) continue;
      if (roster && !rosterAllowsAgent(roster, id, agent, 'reviewer')) continue;
      if (agentMatchesProvider(agent, provider, { subBucketPrefix })) {
        return true;
      }
    }
    return false;
  }

  function pumpReconcileQueue() {
    while (!disposed && reconcileActive < RECONCILE_CONCURRENCY && reconcileQueue.length > 0) {
      const { pr, opts } = reconcileQueue.shift();
      let livePr = pr;
      if (typeof prStore?.getPR === 'function') {
        try {
          livePr = pr?.projectId && pr?.id ? prStore.getPR(pr.projectId, pr.id) : null;
        } catch {
          livePr = null;
        }
        if (!isWakeablePr(livePr)) {
          log.info('Skipping queued reconcile review — PR is no longer wakeable', {
            prId: pr?.id, projectId: pr?.projectId, status: livePr?.status ?? null,
          });
          continue;
        }
      }
      reconcileActive++;
      dispatchReview(livePr, opts).catch(err => {
        log.warn('Reconcile PR review dispatch failed', { prId: pr?.id, error: err.message });
      }).finally(() => {
        reconcileActive--;
        pumpReconcileQueue();
      });
    }
  }

  function enqueueReconcileDispatch(pr, opts) {
    reconcileQueue.push({ pr, opts });
    pumpReconcileQueue();
  }

  function runEligibilityPass() {
    if (disposed) return;
    const all = pendingEligibility.all;
    const projects = new Set(pendingEligibility.projects);
    const agentIds = [...pendingEligibility.agentIds];
    const providers = [...pendingEligibility.providers];
    const bucketKeys = [...pendingEligibility.bucketKeys];
    const recoveredProviders = new Set(pendingEligibility.recoveredProviders);
    pendingEligibility.all = false;
    pendingEligibility.projects.clear();
    pendingEligibility.agentIds.clear();
    pendingEligibility.providers.clear();
    pendingEligibility.bucketKeys.clear();
    pendingEligibility.recoveredProviders.clear();

    let projectIds = [];
    if (all) {
      projectIds = listProjectIds();
    } else {
      const known = listProjectIds();
      for (const projectId of known) {
        if (projects.has(projectId)) continue;
        if (agentIds.some(agentId => projectAffectedByAgent(projectId, agentId))
          || providers.some(provider => projectAffectedByProvider(projectId, provider, { subBucketPrefix: true }))
          || bucketKeys.some(bucketKey => projectAffectedByProvider(projectId, bucketKey))) {
          projects.add(projectId);
        }
      }
      projectIds = [...projects];
    }

    for (const projectId of projectIds) {
      for (const entry of listReviewablePrEntries(projectId)) {
        let pr = null;
        try { pr = prStore.getPR(projectId, entry.id); } catch { pr = null; }
        const record = pr?.reviewDispatch;
        // Only an explicit request keeps an approved or changes-requested PR wakeable.
        if (!record || (pr.status !== 'open' && record.explicitReview !== true)) continue;
        if (record.state === 'waiting') {
          const isPrLevelBackoff = record.reason === 'restart_reclaimed'
            || PRE_REVIEW_FAILURE_REASONS.has(record.reason);
          const wakeAt = record.nextWakeAt ? Date.parse(record.nextWakeAt) : NaN;
          if (isPrLevelBackoff && Number.isFinite(wakeAt) && wakeAt > clock()) {
            if (!pendingRetryTimers.has(pr.id)) {
              scheduleRetry(pr, record.sourceSha || pr.headSha || '__no_sha__', {
                retryAt: wakeAt,
                trigger: 'eligibility',
                force: record.explicitReview === true,
              });
            }
            continue;
          }
          dispatchReview(pr, resumeOptions(record, { trigger: 'eligibility', recheck: true })).catch(err => {
            log.warn('Eligibility re-evaluation failed', { prId: pr.id, error: err.message });
          });
        } else if (record.state === 'impossible') {
          if (hasStructuralCandidate(pr)) {
            dispatchReview(pr, resumeOptions(record, { trigger: 'eligibility' })).catch(err => {
              log.warn('Impossible-roster re-evaluation failed', { prId: pr.id, error: err.message });
            });
          }
        } else if (record.state === 'exhausted') {
          const recovery = maybeRecoverExhausted(pr, record, { recoveredProviders });
          if (recovery) {
            dispatchReview(pr, resumeOptions(record, { trigger: 'recovery', recoveryRound: true })).catch(err => {
              log.warn('Exhausted PR review recovery failed', { prId: pr.id, error: err.message });
            });
          }
        }
      }
    }
  }

  function scheduleEligibilityPass(projectId = null, detail = {}) {
    if (disposed) return;
    if (projectId) pendingEligibility.projects.add(projectId);
    let hasAgent = false;
    if (typeof detail?.agentId === 'string' && detail.agentId) {
      pendingEligibility.agentIds.add(detail.agentId);
      hasAgent = true;
    }
    if (Array.isArray(detail?.agentIds)) {
      for (const id of detail.agentIds) {
        if (typeof id === 'string' && id) {
          pendingEligibility.agentIds.add(id);
          hasAgent = true;
        }
      }
    }
    if (detail?.provider) pendingEligibility.providers.add(detail.provider);
    if (detail?.bucketKey) pendingEligibility.bucketKeys.add(detail.bucketKey);
    if (typeof detail?.recoveredProvider === 'string' && detail.recoveredProvider) {
      pendingEligibility.recoveredProviders.add(detail.recoveredProvider);
      if (!detail?.provider) pendingEligibility.providers.add(detail.recoveredProvider);
    }
    if (!projectId && !hasAgent && !detail?.provider && !detail?.bucketKey && !detail?.recoveredProvider) {
      pendingEligibility.all = true;
    }
    if (eligibilityPassTimer) return;
    eligibilityPassTimer = scheduleTimer(() => {
      eligibilityPassTimer = null;
      runEligibilityPass();
    }, 0);
    if (typeof eligibilityPassTimer?.unref === 'function') eligibilityPassTimer.unref();
  }

  async function reconcilePendingReviews() {
    if (disposed) return { projects: 0, openPrs: 0, armed: 0, dispatched: 0, reclaimed: 0 };
    const summary = { projects: 0, openPrs: 0, armed: 0, dispatched: 0, reclaimed: 0 };
    const nowMs = clock();
    const draining = typeof drainController?.isDraining === 'function' && drainController.isDraining();
    for (const projectId of listProjectIds()) {
      summary.projects++;
      const projectDir = stateManager?.getProject?.(projectId)?.projectDir || PROJECT_DIR;
      for (const entry of listReviewablePrEntries(projectId)) {
        if (disposed) return summary;
        let pr = null;
        try { pr = prStore.getPR(projectId, entry.id); } catch { pr = null; }
        if (!pr) continue;
        const initialRecord = pr.reviewDispatch;
        // Only an explicit request keeps an approved or changes-requested PR wakeable, so a
        // PR without a record is always open here.
        if (pr.status !== 'open' && initialRecord?.explicitReview !== true) continue;
        let liveSourceSha = null;
        if (pr.sourceBranch) {
          try {
            liveSourceSha = await getSourceShaAsync(projectDir, pr.sourceBranch);
          } catch {
            liveSourceSha = null;
          }
        }
        if (disposed) return summary;
        if (inFlightPrs.has(pr.id)) continue;
        try { pr = prStore.getPR(projectId, entry.id); } catch { pr = null; }
        if (!pr || pr.status === 'merged' || pr.status === 'closed') continue;
        const record = pr.reviewDispatch;
        if (pr.status !== 'open' && record?.explicitReview !== true) continue;
        const nowDraining = draining || (typeof drainController?.isDraining === 'function' && drainController.isDraining());
        summary.openPrs++;
        if (!record) {
          const reviews = Array.isArray(pr.reviews) ? pr.reviews : [];
          const legacyReviewedOnly = reviews.length > 0 && reviews.every(r => r
            && !r.reviewedSourceSha
            && !r.approvedSourceSha
            && !r.dispatchOutcome);
          const effectiveSha = liveSourceSha || pr.headSha;
          const currentHeadReviewed = Boolean(effectiveSha && hasSubmittedVerdict(pr, effectiveSha));
          if (!nowDraining && !legacyReviewedOnly && !currentHeadReviewed) {
            enqueueReconcileDispatch(pr, { trigger: 'reconcile' });
            summary.dispatched++;
          }
          continue;
        }
        // Compare against live Git sourceBranch SHA when available so lagging pr.headSha metadata
        // never wipes persisted waiting/exhausted/impossible/dead-boot state, while an actual new
        // Git commit supersedes stale state even if pr.headSha has not been synced yet. When Git
        // lookup fails for a named sourceBranch, preserve persisted retry budgets conservatively.
        const deadBootClaim = record.state === 'claimed' && record.claim?.bootId !== bootId;
        const effectiveTipSha = pr.sourceBranch ? liveSourceSha : (pr.headSha || null);
        const staleSourceSha = Boolean(
          effectiveTipSha
          && record.sourceSha
          && record.sourceSha !== effectiveTipSha
          && (record.state === 'waiting' || record.state === 'exhausted' || record.state === 'impossible' || deadBootClaim)
        );
        if (staleSourceSha) {
          if (nowDraining) {
            if (record.state === 'waiting') {
              const wakeAt = record.nextWakeAt ? Date.parse(record.nextWakeAt) : NaN;
              if (Number.isFinite(wakeAt) && wakeAt > nowMs) {
                scheduleRetry(pr, record.sourceSha, { retryAt: wakeAt, trigger: 'reconcile' });
              }
              summary.armed++;
            }
            continue;
          }
          clearPrFailureState(pr.id);
          clearPersistedDispatch(projectId, pr.id);
          enqueueReconcileDispatch(pr, { trigger: 'reconcile' });
          summary.dispatched++;
          continue;
        }
        // An explicit request is precisely for a head that may already carry a verdict.
        if (record.sourceSha && record.explicitReview !== true && hasSubmittedVerdict(pr, record.sourceSha)) {
          clearPersistedDispatch(projectId, pr.id);
          continue;
        }
        if (record.state === 'waiting') {
          const wakeAt = record.nextWakeAt ? Date.parse(record.nextWakeAt) : NaN;
          // A drain, a busy reviewer, or a reviewers_backed_off wait with no persisted
          // per-reviewer attempts (process-local timeout cooldown wiped by restart) belongs
          // to the old process: re-evaluate those now instead of sleeping out their backoff.
          const hasPersistedAttempts = (record.attemptsByReviewer
            && typeof record.attemptsByReviewer === 'object'
            && Object.values(record.attemptsByReviewer).some(count => Number.isFinite(count) && count > 0))
            || (Number.isSafeInteger(record.shaAttempts) && record.shaAttempts > 0);
          const processScoped = record.reason === 'draining'
            || record.reason === 'reviewer_busy'
            || (record.reason === 'reviewers_backed_off' && !hasPersistedAttempts);
          if (draining) {
            if (Number.isFinite(wakeAt) && wakeAt > nowMs) {
              scheduleRetry(pr, record.sourceSha || pr.headSha || '__no_sha__', { retryAt: wakeAt, trigger: 'reconcile' });
            }
            summary.armed++;
          } else if (processScoped || !Number.isFinite(wakeAt) || wakeAt <= nowMs) {
            enqueueReconcileDispatch(pr, resumeOptions(record, { trigger: 'reconcile', recheck: true }));
            summary.dispatched++;
          } else {
            scheduleRetry(pr, record.sourceSha || pr.headSha || '__no_sha__', { retryAt: wakeAt, trigger: 'reconcile' });
            summary.armed++;
          }
        } else if (record.state === 'claimed') {
          if (record.claim && record.claim.bootId !== bootId) {
            const attemptsByReviewer = record.attemptsByReviewer || {};
            const shaAttempts = Number.isSafeInteger(record.shaAttempts) && record.shaAttempts > 0 ? record.shaAttempts : 0;
            const recoveryRounds = record.recoveryRounds || 0;
            if (draining) {
              const nextWaitCount = (record.waitCount || 0) + 1;
              const wakeAt = nowMs + waitBackoffMs(nextWaitCount);
              persistDispatch(projectId, pr.id, {
                sourceSha: record.sourceSha,
                state: 'waiting',
                reason: 'draining',
                nextWakeAt: new Date(wakeAt).toISOString(),
                waitCount: nextWaitCount,
                reclaimCount: record.reclaimCount || 0,
                attemptsByReviewer,
                ...(shaAttempts > 0 ? { shaAttempts } : {}),
                recoveryRounds,
                eligibilityFingerprint: record.eligibilityFingerprint || null,
                explicitReview: record.explicitReview === true,
              });
              scheduleRetry(pr, record.sourceSha || pr.headSha || '__no_sha__', { retryAt: wakeAt, trigger: 'reconcile' });
              summary.armed++;
            } else {
              const nextReclaimCount = (record.reclaimCount || 0) + 1;
              const waitCount = record.waitCount || 0;
              if (nextReclaimCount <= 2) {
                persistDispatch(projectId, pr.id, {
                  sourceSha: record.sourceSha,
                  state: 'waiting',
                  reason: 'restart_reclaimed',
                  nextWakeAt: new Date(nowMs).toISOString(),
                  waitCount,
                  reclaimCount: nextReclaimCount,
                  attemptsByReviewer,
                  ...(shaAttempts > 0 ? { shaAttempts } : {}),
                  recoveryRounds,
                  eligibilityFingerprint: record.eligibilityFingerprint || null,
                  explicitReview: record.explicitReview === true,
                });
                enqueueReconcileDispatch(pr, resumeOptions(record, { trigger: 'reconcile', reclaim: true }));
                summary.reclaimed++;
              } else {
                const wakeAt = nowMs + waitBackoffMs(nextReclaimCount);
                persistDispatch(projectId, pr.id, {
                  sourceSha: record.sourceSha,
                  state: 'waiting',
                  reason: 'restart_reclaimed',
                  nextWakeAt: new Date(wakeAt).toISOString(),
                  waitCount,
                  reclaimCount: nextReclaimCount,
                  attemptsByReviewer,
                  ...(shaAttempts > 0 ? { shaAttempts } : {}),
                  recoveryRounds,
                  eligibilityFingerprint: record.eligibilityFingerprint || null,
                  explicitReview: record.explicitReview === true,
                });
                scheduleRetry(pr, record.sourceSha || pr.headSha || '__no_sha__', { retryAt: wakeAt, trigger: 'reconcile' });
                summary.armed++;
              }
            }
          }
        } else if (record.state === 'impossible') {
          if (hasStructuralCandidate(pr) && !draining) {
            enqueueReconcileDispatch(pr, resumeOptions(record, { trigger: 'reconcile' }));
            summary.dispatched++;
          }
        } else if (record.state === 'exhausted') {
          const recovery = !draining ? maybeRecoverExhausted(pr, record) : null;
          if (recovery) {
            enqueueReconcileDispatch(pr, resumeOptions(record, { trigger: 'recovery', recoveryRound: true }));
            summary.dispatched++;
          } else {
            restoreFailureRecordFromPersisted(pr, record.sourceSha);
          }
        }
      }
    }
    return summary;
  }

  // Subscribe to pr:opened, pr:updated, pr:merged, pr:closed, and eligibility signals.
  let eventHandlers = null;
  if (events?.on) {
    const onPrOpened = (pr) => {
      if (disposed) return;
      dispatchReview(pr, { trigger: 'open' }).catch(err => {
        log.error('dispatchReview async error', { prId: pr?.id, error: err.message });
      });
    };
    const onPrUpdated = (pr) => {
      if (disposed) return;
      if (!pr || pr.status !== 'open' || pr.headChanged === false) return;
      const incomingSha = pr.newHeadSha || pr.headSha || null;
      if (incomingSha) {
        const existing = failuresByPr.get(pr.id);
        const existingTimer = pendingRetryTimers.get(pr.id);
        if ((existing && existing.sha !== incomingSha) || (existingTimer && existingTimer.shaKey !== incomingSha)) {
          clearPrFailureState(pr.id);
        }
        const active = inFlightControllers.get(pr.id);
        if (active && active.sha && active.sha !== incomingSha) {
          pendingRereviewPrs.set(pr.id, pr);
          try { active.abortExternal('sha_superseded'); } catch { /* ignore */ }
          return;
        }
      }
      dispatchReview(pr, { trigger: 'update' }).catch(err => {
        log.error('dispatchReview async update error', { prId: pr?.id, error: err.message });
      });
    };
    const onPrMerged = (pr) => {
      clearPrFailureState(pr?.id, { clearAll: true });
    };
    const onPrClosed = (pr) => {
      clearPrFailureState(pr?.id, { clearAll: true });
    };
    const onPrTerminalVerdict = (pr) => {
      if (disposed || !pr?.id) return;
      if (inFlightForcePrs.has(pr.id)) {
        clearRetryTimer(pr.id);
        return;
      }
      clearPrFailureState(pr.id, { clearAll: true });
    };
    const onAgentsUpdated = (data) => {
      if (disposed) return;
      scheduleEligibilityPass(null, { agentId: data?.agentId, agentIds: data?.agentIds });
    };
    const onCircuitBreakerRecovered = (data) => {
      if (disposed) return;
      const provider = typeof data?.provider === 'string' && data.provider ? data.provider : null;
      scheduleEligibilityPass(null, { provider });
    };
    const onCircuitBreakerClosed = (data) => {
      if (disposed) return;
      const provider = typeof data?.provider === 'string' && data.provider ? data.provider : null;
      const recoveredProvider = provider && data?.previousState !== 'closed' ? provider : null;
      scheduleEligibilityPass(null, { provider, recoveredProvider });
    };
    events.on('pr:opened', onPrOpened);
    events.on('pr:updated', onPrUpdated);
    events.on('pr:merged', onPrMerged);
    events.on('pr:closed', onPrClosed);
    events.on('pr:approved', onPrTerminalVerdict);
    events.on('pr:changes-requested', onPrTerminalVerdict);
    events.on('agents:updated', onAgentsUpdated);
    events.on('circuit_breaker:closed', onCircuitBreakerClosed);
    events.on('circuit_breaker:half_open', onCircuitBreakerRecovered);
    eventHandlers = {
      onPrOpened, onPrUpdated, onPrMerged, onPrClosed, onPrTerminalVerdict,
      onAgentsUpdated, onCircuitBreakerRecovered, onCircuitBreakerClosed,
    };
    log.info('PR review dispatcher subscribed to PR lifecycle and eligibility events');
  }

  function dispose() {
    disposed = true;
    clearRetryTimers();
    if (eligibilityPassTimer) {
      cancelTimer(eligibilityPassTimer);
      eligibilityPassTimer = null;
    }
    pendingEligibility.all = false;
    pendingEligibility.projects.clear();
    pendingEligibility.agentIds.clear();
    pendingEligibility.providers.clear();
    pendingEligibility.bucketKeys.clear();
    pendingEligibility.recoveredProviders.clear();
    reconcileQueue.length = 0;
    pendingRereviewPrs.clear();
    for (const active of inFlightControllers.values()) {
      try { active.abortExternal('disposed'); } catch { /* ignore */ }
    }
    inFlightControllers.clear();
    const off = typeof events?.off === 'function'
      ? events.off.bind(events)
      : (typeof events?.removeListener === 'function' ? events.removeListener.bind(events) : null);
    if (off && eventHandlers) {
      off('pr:opened', eventHandlers.onPrOpened);
      off('pr:updated', eventHandlers.onPrUpdated);
      off('pr:merged', eventHandlers.onPrMerged);
      off('pr:closed', eventHandlers.onPrClosed);
      off('pr:approved', eventHandlers.onPrTerminalVerdict);
      off('pr:changes-requested', eventHandlers.onPrTerminalVerdict);
      off('agents:updated', eventHandlers.onAgentsUpdated);
      off('circuit_breaker:closed', eventHandlers.onCircuitBreakerClosed);
      off('circuit_breaker:half_open', eventHandlers.onCircuitBreakerRecovered);
      eventHandlers = null;
    }
  }

  return { dispatchReview, clearRetryTimers, dispose, reconcilePendingReviews, wakeEligibility: scheduleEligibilityPass };
}
