/**
 * Risk tier of a pull request, from its real diff (D06/A10/A13).
 *
 * The tier is judged by the rules on the target branch, so a branch cannot
 * loosen the rules that judge it. Anything that cannot be read is Tier 2.
 * The tier can only add a requirement: Tier 1 grants nothing.
 */
import { execFileSync } from 'child_process';
import { createLogger } from '../logger.js';
import { isValidFullRef } from '../repo-precondition.js';
import { classifyBlastRadius, parseBlastRadiusRules } from './self-heal-engine.js';

const log = createLogger('pr-risk');

const RULES_PATH = 'src/orchestrator/blast-radius-rules.json';
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// One budget for all git calls together: PR creation waits for this.
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

/** Carries a reason code only, so no git output can reach a log or response (A08). */
class RiskFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** Without inherited GIT_* variables, which could point git at another repository. */
function gitEnv() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  return {
    ...env,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  };
}

/**
 * Returns `git(args, { emptyOnExit1 })`. Some commands exit 1 for "no result";
 * those return '' instead of failing.
 */
function gitRunner(cwd, { timeoutMs = DEFAULT_TIMEOUT_MS, maxBuffer = DEFAULT_MAX_BUFFER } = {}) {
  const deadline = Date.now() + timeoutMs;
  const env = gitEnv();
  return (args, { emptyOnExit1 = false } = {}) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new RiskFailure('git_timeout');
    try {
      return execFileSync('git', args, {
        cwd, env, timeout, maxBuffer, killSignal: 'SIGKILL', encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (err) {
      if (err?.code === 'ETIMEDOUT') throw new RiskFailure('git_timeout');
      if (err?.code === 'ENOBUFS') throw new RiskFailure('git_output_too_large');
      if (emptyOnExit1 && err?.status === 1) return '';
      throw new RiskFailure('git_error');
    }
  };
}

/** Exact branch lookup. `rev-parse` would also accept a tag named refs/heads/x. */
function resolveBranch(git, branch, side) {
  const ref = `refs/heads/${branch}`;
  if (typeof branch !== 'string' || branch.startsWith('-') || !isValidFullRef(ref)) {
    throw new RiskFailure(`${side}_ref_invalid`);
  }
  const line = git(['for-each-ref', '--format=%(refname) %(objectname)', ref])
    .split('\n')
    .find((entry) => entry.startsWith(`${ref} `));
  if (!line) throw new RiskFailure(`${side}_ref_missing`);
  const sha = line.slice(ref.length + 1);
  if (!FULL_SHA_RE.test(sha)) throw new RiskFailure('git_error');
  return sha;
}

function verifyHeadSha(git, headSha) {
  if (typeof headSha !== 'string' || !FULL_SHA_RE.test(headSha)) {
    throw new RiskFailure('head_sha_invalid');
  }
  const commit = git(['rev-parse', '--verify', '--quiet', `${headSha}^{commit}`], { emptyOnExit1: true }).trim();
  if (!commit) throw new RiskFailure('head_commit_missing');
  // Differs for a tag object, which is not the commit that would be merged.
  if (commit !== headSha) throw new RiskFailure('head_sha_invalid');
  return headSha;
}

/** The rules file's tree entry at a commit, or null when the path is absent. */
function rulesEntry(git, sha) {
  const entry = git(['ls-tree', '-z', '--full-tree', sha, '--', RULES_PATH]);
  if (!entry) return null;
  const match = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry);
  return { blobSha: match ? match[1] : null };
}

/** `{ source, sha, rules }`; `rules` undefined selects the bundled file. */
function loadRules(git, { targetSha, headSha, selfModifying }) {
  const entry = rulesEntry(git, targetSha);
  if (!entry) {
    // Unrelated projects have no rules file. Only an explicit `false` counts,
    // and a branch that adds the file must not choose its own rules.
    if (selfModifying === false && !rulesEntry(git, headSha)) {
      return { source: 'bundled', sha: null, rules: undefined };
    }
    throw new RiskFailure('target_rules_missing');
  }
  if (!entry.blobSha) throw new RiskFailure('target_rules_unreadable');
  const text = git(['show', `${targetSha}:${RULES_PATH}`]);
  try {
    return { source: 'target', sha: entry.blobSha, rules: parseBlastRadiusRules(text) };
  } catch {
    throw new RiskFailure('target_rules_malformed');
  }
}

/** Fills `risk` as facts are established, so a failure still reports what was pinned. */
function classifyInto(risk, input, limits) {
  const { projectDir, sourceBranch, targetBranch, headSha, selfModifying } = input ?? {};
  if (typeof projectDir !== 'string' || !projectDir) throw new RiskFailure('project_dir_invalid');
  const git = gitRunner(projectDir, limits);

  risk.targetSha = resolveBranch(git, targetBranch, 'target');
  risk.headSha = verifyHeadSha(git, headSha ?? resolveBranch(git, sourceBranch, 'source'));

  const bases = git(['merge-base', '--all', risk.targetSha, risk.headSha], { emptyOnExit1: true })
    .split('\n').filter(Boolean);
  if (bases.length === 0) throw new RiskFailure('no_merge_base');
  // The three-dot diff would pick one base and could hide a change seen from another.
  if (bases.length > 1) throw new RiskFailure('ambiguous_merge_base');
  [risk.mergeBaseSha] = bases;

  // --no-renames lists both sides of a rename. The last two options override
  // repository config that could hide paths.
  const paths = git([
    'diff', '--name-only', '--no-renames', '-z', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', '--no-relative',
    `${risk.targetSha}...${risk.headSha}`, '--',
  ]).split('\0').filter(Boolean);
  risk.changedPathCount = paths.length;
  if (paths.length === 0) throw new RiskFailure('empty_diff');

  const { source, sha, rules } = loadRules(git, { ...risk, selfModifying });
  risk.rulesSource = source;
  risk.rulesSha = sha;

  const result = classifyBlastRadius(paths, { baseDir: projectDir, rules });
  risk.reasons = result.reasons;
  risk.tier2Paths = result.tier2Paths;
  risk.tier = result.tier === 1 ? 1 : 2;
}

/**
 * Compute a PR's risk tier. Synchronous, and never throws: any failure returns
 * Tier 2 with a single reason code.
 *
 * `headSha`, `targetSha` and `mergeBaseSha` are null until verified in the
 * repository, and `changedPathCount` is null if the diff was not read.
 * `rulesSha` is the blob id of the target's rules file, null for bundled rules.
 *
 * @param {{ projectDir: string, sourceBranch?: string, targetBranch: string,
 *   headSha?: string|null, selfModifying: boolean }} input `selfModifying` must
 *   be exactly `false` for the bundled rules to be allowed.
 * @param {{ timeoutMs?: number, maxBuffer?: number }} [limits] Total time for
 *   all git calls, and output size per call.
 * @returns {{ tier: 1|2, reasons: string[], tier2Paths: string[],
 *   changedPathCount: number|null, headSha: string|null, targetSha: string|null,
 *   mergeBaseSha: string|null, rulesSource: 'target'|'bundled'|null,
 *   rulesSha: string|null, computedAt: string }}
 */
export function computePrRisk(input, limits) {
  const risk = {
    tier: 2,
    reasons: [],
    tier2Paths: [],
    changedPathCount: null,
    headSha: null,
    targetSha: null,
    mergeBaseSha: null,
    rulesSource: null,
    rulesSha: null,
    computedAt: new Date().toISOString(),
  };
  try {
    classifyInto(risk, input, limits);
  } catch (err) {
    const reason = err instanceof RiskFailure ? err.code : 'risk_computation_failed';
    Object.assign(risk, { tier: 2, reasons: [reason], tier2Paths: [] });
    log.warn('PR risk could not be computed; using Tier 2', { reason, headSha: risk.headSha });
  }
  return risk;
}

/**
 * `computeRisk(pr)` for the PR store. The project is looked up on every call,
 * so configuration changes apply without a restart. A project whose
 * configuration cannot be read counts as self-modifying.
 */
export function createPrRiskResolver({ stateManager }) {
  return (pr) => {
    const project = stateManager.getProject(pr.projectId);
    const repoConfig = stateManager.getProjectRepoConfig(pr.projectId);
    return computePrRisk({
      projectDir: project?.projectDir,
      sourceBranch: pr.sourceBranch,
      targetBranch: pr.targetBranch,
      headSha: pr.headSha,
      selfModifying: !repoConfig || repoConfig.selfModifying === true || project?.selfModifying === true,
    });
  };
}
