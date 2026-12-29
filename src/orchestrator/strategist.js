/**
 * Campaign Strategist System — evaluates milestones, decomposes campaigns, injects ideas.
 * Drives campaigns through: active → milestone decomposition → task creation → milestone completion.
 */
import { createLogger } from '../logger.js';
import { gateWaitsAfterWork, isBoundaryHeld, resolvePrimaryProjectId } from '../campaigns.js';
import { filterEligibleAgentEntries, isAgentEligibleNow } from './agent-availability.js';
import { parseStructuredJson } from './structured-json.js';
import { ingestCampaignPerformance } from '../closeout-pipeline.js';
import { isWithinTimeWindow } from '../utils/time.js';
import { rosterAllowsAgent } from '../roster.js';
import { isModelNotFoundResponse, isRateLimitResponse, breakerKeyForAgent, quotaKeyForAgent, recordProviderTurn } from './agent-interaction.js';
import { concurrencyLimitsFor, isLocalInference } from '../provider-capabilities.js';
import { rankIndexOf } from '../agent-priority.js';
import { classifyError, ERROR_CATEGORIES } from './error-classifier.js';
import {
  checkProofIntegrity,
  computeMergeTreeShaAsync,
  computePolicyDigest,
  evaluateMergePolicy,
  gitRevParse,
  isProofRequired,
  latestApprovedSourceSha,
  resolveAutoMergeBlock,
  verifyAuthorizationWithService,
} from './pr-merge-dispatcher.js';
import { createPrRiskResolver } from './pr-risk.js';
import { runValidationPipeline } from './code-validation.js';
import { assertNotRuntimeTree } from './git-branches.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { join } from 'path';

const execFileAsync = promisify(execFile);

const log = createLogger('strategist');

function isCampaignOwnerProject(campaign, projectId) {
  return resolvePrimaryProjectId(campaign, projectId) === projectId;
}

/**
 * Persist a confirmed strategist rate-limit cooldown without preventing the
 * caller from continuing to circuit-breaker and fallback handling.
 */
export function persistStrategistCooldown(agentId, reason, phaseLabel, setAgentCooldown, logger = log) {
  if (!agentId || typeof setAgentCooldown !== 'function') return false;
  try {
    setAgentCooldown(agentId, reason);
    return true;
  } catch (err) {
    logger.error('Failed to persist strategist agent cooldown', {
      agentId,
      phaseLabel,
      error: err?.message || String(err),
    });
    return false;
  }
}

const NON_CAPABILITY_INFRA_RE = /\b(?:ENOENT|EACCES|EPERM|permission denied|command not found|not executable|malformed|invalid json|unexpected token|syntaxerror|model.*not found|unknown provider|missing binary|no such file or directory)\b|\bspawn\s/i;
const CAPABILITY_SHORTFALL_RE = /\b(?:max.?turns|turn limit|incomplete|could not solve|failed to (?:fix|implement|pass|satisfy|complete|verify)|tests? fail(?:ed|ing)?|assertion(?:error)?|type(?:error)?|build fail(?:ed|ing)?|lint fail(?:ed|ing)?|compil(?:e|ation) (?:error|fail)|context.?limit|output truncated|stuck|looping|exceeded complexity|requires? higher tier|verification fail(?:ed)?|acceptance criteria)\b/i;

/**
 * Decide whether a failed non-verbatim subtask should escalate to
 * complexity='high' on retry (ORCH-21).
 *
 * Unknown infra/binary/permission/malformed errors must NOT escalate to 'high'.
 * Only classified capability/complexity shortfalls trigger escalation.
 */
export function shouldEscalateComplexityOnRetry({
  error = '',
  retryCount = 0,
  minRetryCount = 1,
  verbatim = false,
  isTransient = () => false,
} = {}) {
  if (verbatim === true) return false;
  if (retryCount < minRetryCount) return false;
  const text = String(error || '').trim();
  if (!text) return false;
  if (isTransient(text)) return false;
  const classified = classifyError(text);
  if (
    classified.category === ERROR_CATEGORIES.PERMISSION_DENIED ||
    classified.category === ERROR_CATEGORIES.SPAWN_FAILURE ||
    classified.category === ERROR_CATEGORIES.CIRCUIT_BREAKER_OPEN ||
    classified.category === ERROR_CATEGORIES.PERSONA_INVALID ||
    classified.category === ERROR_CATEGORIES.CLI_NOT_FOUND ||
    classified.category === ERROR_CATEGORIES.AUTH_EXPIRED
  ) {
    return false;
  }
  if (NON_CAPABILITY_INFRA_RE.test(text)) return false;
  return CAPABILITY_SHORTFALL_RE.test(text);
}

/**
 * Select a closeout researcher by role='researcher' first, then active
 * project/global priority rank (excluding governors), then non-local (ORCH-11).
 */
export function selectCloseoutResearcher(agents, priority = null) {
  const rankIdx = rankIndexOf(priority);
  const entries = Object.entries(agents || {}).filter(([, a]) => {
    if (!a) return false;
    if (a.role === 'governor') return false;
    if (a._status && a._status !== 'active') return false;
    if (a.status === 'inactive') return false;
    return true;
  });
  if (entries.length === 0) return null;
  const rankOf = ([id]) => (rankIdx && rankIdx.has(id) ? rankIdx.get(id) : Number.POSITIVE_INFINITY);
  const sorted = entries.slice().sort((x, y) => {
    const rx = x[1].role === 'researcher' ? 0 : 1;
    const ry = y[1].role === 'researcher' ? 0 : 1;
    if (rx !== ry) return rx - ry;
    if (rankIdx) {
      const rDiff = rankOf(x) - rankOf(y);
      if (rDiff !== 0) return rDiff;
    }
    const lx = isLocalInference(x[1]) ? 1 : 0;
    const ly = isLocalInference(y[1]) ? 1 : 0;
    return lx - ly;
  });
  return sorted[0][1] || null;
}

/** Brain-tier planners outrank grok so Codex decomposes before a grok architect. */
function strategistProvider(agent) {
  return String(agent?.provider || '').toLowerCase();
}

/**
 * Order strategist planner candidates. Architects first, and among them
 * brain-tier providers (codex, claude/anthropic, glm, antigravity) before grok.
 * Every architect of a tier is ranked before the next tier — not only the
 * first match per provider — so a later Codex still precedes Grok after the
 * first Codex is filtered off-roster. Role + provider only — never agent id.
 * Pure and exported for direct testing.
 */
export function orderStrategistArchitects(entries, { isLocal = isLocalInference } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const nonGov = list.filter(([, agent]) => agent?.role !== 'governor');
  const pool = nonGov.length > 0 ? nonGov : list.slice();
  const out = [];
  const seen = new Set();
  const pushFrom = (pred) => {
    for (const entry of pool) {
      const [id, agent] = entry;
      if (seen.has(id) || !pred(id, agent)) continue;
      seen.add(id);
      out.push(entry);
    }
  };
  const architectProvider = (provider) => (_id, agent) => agent?.role === 'architect' && strategistProvider(agent) === provider;
  pushFrom(architectProvider('codex'));
  pushFrom((_id, agent) => agent?.role === 'architect' && (strategistProvider(agent) === 'claude' || strategistProvider(agent) === 'anthropic'));
  pushFrom(architectProvider('glm'));
  pushFrom(architectProvider('antigravity'));
  pushFrom(architectProvider('grok'));
  pushFrom(architectProvider('gemini'));
  pushFrom((_id, agent) => agent?.role === 'architect' && isLocal(agent));
  pushFrom((_id, agent) => agent?.role === 'architect');
  pushFrom((_id, agent) => strategistProvider(agent) === 'codex');
  pushFrom((_id, agent) => strategistProvider(agent) === 'claude' || strategistProvider(agent) === 'anthropic');
  pushFrom((_id, agent) => strategistProvider(agent) === 'glm');
  pushFrom((_id, agent) => strategistProvider(agent) === 'antigravity');
  pushFrom((_id, agent) => strategistProvider(agent) === 'gemini');
  pushFrom((_id, agent) => strategistProvider(agent) === 'grok');
  pushFrom(() => true);
  for (const entry of pool) {
    const [id] = entry;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(entry);
  }
  return out;
}

/**
 * A missing key is the legacy no-key task. An explicit null, or any other
 * supplied non-string, is malformed and rejected — not treated as omitted.
 */
function milestoneTaskKey(def) {
  if (!def || typeof def !== 'object' || !Object.prototype.hasOwnProperty.call(def, 'key')) {
    return { key: null, invalid: false };
  }
  if (def.key == null || typeof def.key !== 'string' || !def.key.trim()) return { key: null, invalid: true };
  return { key: def.key.trim(), invalid: false };
}

/**
 * Validate sibling keys and dependsOn edges before any task is created.
 * Self-references are stripped. Duplicate keys, unknown refs, a supplied
 * non-string key, a supplied dependsOn that is not an array of non-empty
 * strings, and cycles fail cleanly with no partial graph. Omitted key and
 * omitted dependsOn stay the legacy no-edge case. Explicit null is malformed.
 */
export function validateMilestoneTaskGraph(taskDefs) {
  const defs = (Array.isArray(taskDefs) ? taskDefs : []).map((def, index) => {
    if (typeof def === 'string') {
      return { title: def, description: def, key: null, dependsOn: [], index, strippedSelf: [], keyInvalid: false, depsSupplied: false };
    }
    const parsedKey = milestoneTaskKey(def);
    const depsSupplied = Boolean(def && typeof def === 'object' && Object.prototype.hasOwnProperty.call(def, 'dependsOn'));
    return {
      ...(def && typeof def === 'object' ? def : {}),
      title: def?.title,
      description: def?.description || def?.title,
      doneCriteria: def?.doneCriteria || null,
      requireApproval: def?.requireApproval === true,
      key: parsedKey.key,
      keyInvalid: parsedKey.invalid,
      dependsOn: depsSupplied ? def.dependsOn : [],
      depsSupplied,
      index,
      strippedSelf: [],
    };
  });
  const errors = [];
  for (const def of defs) {
    if (def.keyInvalid) {
      errors.push({ type: 'invalid_key', key: def.key, index: def.index });
    }
    if (!def.depsSupplied) {
      def.dependsOn = [];
      continue;
    }
    if (!Array.isArray(def.dependsOn)) {
      errors.push({ type: 'invalid_depends_on', key: def.key, index: def.index });
      def.dependsOn = [];
      continue;
    }
    const cleaned = [];
    for (const dep of def.dependsOn) {
      if (typeof dep !== 'string' || !dep.trim()) {
        errors.push({ type: 'invalid_depends_on', key: def.key, index: def.index, ref: dep });
        continue;
      }
      const ref = dep.trim();
      if (def.key && ref === def.key) {
        def.strippedSelf.push(ref);
        continue;
      }
      if (!cleaned.includes(ref)) cleaned.push(ref);
    }
    def.dependsOn = cleaned;
  }
  const seen = new Map();
  for (const def of defs) {
    if (!def.key) continue;
    if (seen.has(def.key)) errors.push({ type: 'duplicate_key', key: def.key, index: def.index });
    else seen.set(def.key, def);
  }
  const keys = new Set(seen.keys());
  for (const def of defs) {
    for (const ref of def.dependsOn) {
      if (!keys.has(ref)) errors.push({ type: 'unknown_ref', key: def.key, ref, index: def.index });
    }
  }
  const hard = errors.filter(err => err.type !== 'self_ref');
  if (hard.length > 0) return { ok: false, errors: hard, defs, order: [] };

  const color = new Map();
  let cyclePath = null;
  const visit = (key, stack) => {
    if (!key || !seen.has(key)) return;
    const state = color.get(key) || 0;
    if (state === 1) {
      cyclePath = [...stack, key];
      return;
    }
    if (state === 2) return;
    color.set(key, 1);
    for (const dep of seen.get(key).dependsOn) {
      visit(dep, [...stack, key]);
      if (cyclePath) return;
    }
    color.set(key, 2);
  };
  for (const key of keys) {
    visit(key, []);
    if (cyclePath) break;
  }
  if (cyclePath) {
    return { ok: false, errors: [{ type: 'cycle', path: cyclePath }], defs, order: [] };
  }

  const indeg = new Map();
  const dependents = new Map();
  for (const def of defs) {
    const id = def.key || `__anon_${def.index}`;
    indeg.set(id, def.dependsOn.length);
    for (const dep of def.dependsOn) {
      if (!dependents.has(dep)) dependents.set(dep, []);
      dependents.get(dep).push(id);
    }
  }
  const byId = new Map(defs.map(def => [def.key || `__anon_${def.index}`, def]));
  const ready = defs.filter(def => def.dependsOn.length === 0);
  const order = [];
  const queued = new Set(ready.map(def => def.key || `__anon_${def.index}`));
  while (ready.length > 0) {
    const def = ready.shift();
    order.push(def);
    const id = def.key || `__anon_${def.index}`;
    for (const childId of dependents.get(id) || []) {
      indeg.set(childId, indeg.get(childId) - 1);
      if (indeg.get(childId) === 0 && !queued.has(childId)) {
        queued.add(childId);
        ready.push(byId.get(childId));
      }
    }
  }
  if (order.length !== defs.length) {
    return { ok: false, errors: [{ type: 'cycle', path: [] }], defs, order: [] };
  }
  return {
    ok: true,
    errors: [],
    defs,
    order,
    strippedSelf: defs.flatMap(def => def.strippedSelf.map(ref => ({ key: def.key, ref }))),
  };
}

/**
 * Cancel one planner request. Never calls agent.stop(): that SIGTERMs every
 * active child and SIGKILLs the live set after grace, including siblings and
 * children started during the grace window.
 */
export function abortPlannerRequest(controller, pending, reason, agent = null) {
  try {
    if (controller && !controller.signal.aborted) controller.abort(reason);
  } catch (err) {
    log.warn('Could not abort planner signal', { agent: agent?.name, error: err.message });
  }
  try { pending?.abort?.(); }
  catch (err) {
    log.warn('Could not abort planner promise', { agent: agent?.name, error: err.message });
  }
}

export function createStrategistSystem(deps) {
  const {
    campaignManager, taskManager, stateManager, agents,
    addMessage, broadcastToChannel, withTimeout, config, PROJECT_DIR,
    getVectorStore, ragSearch, learningsManager, performanceStore,
    isAgentCoolingDown, circuitBreaker, setAgentCooldown,
    thinkingAgents,
  } = deps;
  const vaultWriter = deps.vaultWriter || null;
  const councilService = deps.councilService || null;
  const MODEL_NOT_FOUND_RE = deps.MODEL_NOT_FOUND_RE || /ModelNotFoundError|model.?not.?found|Requested entity was not found/i;
  const RATE_LIMIT_RE = deps.RATE_LIMIT_RE || /you've hit your(?: usage)? limit|rate limit exceeded|too many requests.*retry|HTTP 429.*retry|status 429|429.*resource_exhausted|exceeded.*quota|quota exceeded|terminal.?quota.?error|exhausted your capacity on this model|try again at \d{1,2}:\d{2}|resets \d{1,2}(?:am|pm)|reset(?:s)? after \d+[hms]/i;
  // NOTE: This regex intentionally excludes patterns that appear in status/usage output
  // to avoid false positives from Codex showing "weekly limit: 70% left" or "resets 16:22"
  // as rate limit errors. Only match actual error messages, not informational status.

  let strategistRunning = false;
  const decomposingMilestones = new Set();
  const decomposingCampaigns = new Set();
  const activatingMilestones = new Set();
  const evaluatingCampaigns = new Map(); // `${projectId}:${campaignId}` -> in-flight promise chain
  const providerInFlight = new Map(); // provider -> count for strategist planner/research calls
  const thinkingRequests = new Map(); // overlapping planner calls sharing one thinking key
  // Track milestone retry counts for auto-escalation (milestoneId → count)
  const milestoneRetryCounts = new Map();
  const backlogRetryCounts = new Map();    // taskId -> count (persisted mirror: task.backlogRetryCount)
  const MAX_BACKLOG_RETRIES = 3;           // idle-time salvage budget per task, then permanent
  const lastBacklogSweepAt = new Map();    // projectId -> timestamp
  let strategistInterval = null;
  let strategistStopped = false;
  const STRATEGIST_INTERVAL_MS = config.campaigns.strategistIntervalMs;
  const FAILED_BACKLOG_SWEEP_COOLDOWN_MS = 60_000;

  function isShuttingDown() {
    return strategistStopped
      || deps.isShuttingDown?.() === true
      || deps.lifecycle?.isShuttingDown?.() === true
      || deps.poolArbiter?.isShuttingDown === true
      || deps.executionContract?.poolArbiter?.isShuttingDown === true;
  }

  // Allocation zero is a project hold, including planning and branch-changing
  // campaign promotion. Always consult current state at async entry points:
  // a closeout callback or an architect response can outlive a project pause.
  function isProjectHeld(project) {
    return !!project && ((project.allocation ?? 100) === 0
      || project.sealed === true || Boolean(project.retired)
      || stateManager.isProjectAdmittedForAutonomousWork?.(project.id ?? project.name) === false);
  }

  function providerConcurrencyCap(providerOrAgent) {
    const limits = concurrencyLimitsFor(providerOrAgent, config);
    const cap = limits.providerCap ?? limits.backendCap;
    return Number.isFinite(cap) && cap > 0 ? cap : Number.POSITIVE_INFINITY;
  }

  function tryAcquireProviderSlot(provider, agent = null) {
    const cap = providerConcurrencyCap(agent || provider);
    if (!Number.isFinite(cap)) return true;
    const current = providerInFlight.get(provider) || 0;
    if (current >= cap) return false;
    providerInFlight.set(provider, current + 1);
    return true;
  }

  function releaseProviderSlot(provider, agent = null) {
    const cap = providerConcurrencyCap(agent || provider);
    if (!Number.isFinite(cap)) return;
    const current = providerInFlight.get(provider) || 0;
    if (current <= 1) providerInFlight.delete(provider);
    else providerInFlight.set(provider, current - 1);
  }

  let _paceGate = deps.isPaceAllowed && deps.recordPaceDispatch
    ? { isPaceAllowed: deps.isPaceAllowed, recordPaceDispatch: deps.recordPaceDispatch }
    : null;
  function setPaceGate(gate) {
    _paceGate = gate && typeof gate.isPaceAllowed === 'function' ? gate : null;
  }

  let _wakeHooks = (typeof deps.wakeIdleAgents === 'function' || typeof deps.triggerPlanningPass === 'function')
    ? {
        wakeIdleAgents: typeof deps.wakeIdleAgents === 'function' ? deps.wakeIdleAgents : null,
        triggerPlanningPass: typeof deps.triggerPlanningPass === 'function' ? deps.triggerPlanningPass : null,
      }
    : null;
  function setWakeHooks(hooks) {
    _wakeHooks = hooks && (typeof hooks.wakeIdleAgents === 'function' || typeof hooks.triggerPlanningPass === 'function')
      ? {
          wakeIdleAgents: typeof hooks.wakeIdleAgents === 'function' ? hooks.wakeIdleAgents : null,
          triggerPlanningPass: typeof hooks.triggerPlanningPass === 'function' ? hooks.triggerPlanningPass : null,
        }
      : null;
  }

  let _prStore = deps.prStore || null;
  let _dispatchReview = deps.dispatchReview || null;
  let _authorizationService = deps.authorizationService || null;
  function setPrSupport({ prStore = null, dispatchReview = null, authorizationService = null } = {}) {
    if (prStore) _prStore = prStore;
    if (dispatchReview) _dispatchReview = dispatchReview;
    if (authorizationService) _authorizationService = authorizationService;
  }

  /** Detect transient/rate-limit/transport errors that must NOT trigger high-complexity escalation. */
  function isTransientOrRateLimitError(msg) {
    const text = String(msg || '');
    if (!text) return false;
    if (RATE_LIMIT_RE && isRateLimitResponse(text, { isError: true, rateLimitRe: RATE_LIMIT_RE })) return true;
    return /rate.?limit|too many requests|\b(?:HTTP\s*)?(?:429|503)\b|service unavailable|overloaded|upstream request timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|circuit.?open|pace.?limit/i.test(text);
  }

  /** Check if at least one non-local (cloud) agent is available for work. */
  function isAnyCloudAgentAvailable() {
    return Object.entries(agents).some(([id, a]) =>
      !isLocalInference(a) &&
      isAgentEligibleNow(agents, id, { isAgentCoolingDown, circuitBreaker })
    );
  }

  function isAnyAgentAvailable() {
    const eligible = Object.entries(agents).filter(([id, a]) =>
      isAgentEligibleNow(agents, id, { isAgentCoolingDown, circuitBreaker })
    );
    log.info('isAnyAgentAvailable check', {
      totalAgents: Object.keys(agents).length,
      eligibleAgents: eligible.map(([id, a]) => id),
      eligibleCount: eligible.length
    });
    return eligible.length > 0;
  }

  /** Check if a campaign is within its time_window constraint. */
  function isCampaignWithinTimeWindow(campaign) {
    const constraints = campaign?.constraints || [];
    const timeWindowConstraint = constraints.find(
      c => c.active === true && c.type === 'time_window' && c.value
    );
    if (!timeWindowConstraint || !timeWindowConstraint.value) return true;
    return isWithinTimeWindow(timeWindowConstraint.value);
  }

  /** Get skip reason for time_window constraint. */
  function getTimeWindowSkipReason(campaign) {
    const constraints = campaign?.constraints || [];
    const timeWindowConstraint = constraints.find(
      c => c.active === true && c.type === 'time_window' && c.value
    );
    if (!timeWindowConstraint) return null;
    const value = timeWindowConstraint.value;
    if (value.after) {
      return `Campaign is scheduled to start after ${new Date(value.after).toISOString()}`;
    }
    if (value.before) {
      return `Campaign time window ended at ${new Date(value.before).toISOString()}`;
    }
    if (value.days) {
      return `Campaign is only active on ${value.days.join(', ')}`;
    }
    if (value.startHour !== undefined || value.endHour !== undefined) {
      const parts = [];
      if (value.startHour !== undefined) parts.push(`starting at ${value.startHour}:00`);
      if (value.endHour !== undefined) parts.push(`ending at ${value.endHour}:00`);
      return `Campaign is only active ${parts.join(' ')}`;
    }
    return 'Campaign is outside its configured time window';
  }

  /** Ordered architect/planner candidates for strategist work. */
  function orderedArchitectEntries() {
    const entries = filterEligibleAgentEntries(agents, { isAgentCoolingDown, circuitBreaker });
    return orderStrategistArchitects(entries);
  }

  /**
   * Abort only the timed-out planner request. agent.stop() signals every
   * live child and, after grace, the live set again — concurrent calls and
   * a child started during grace must survive. The request AbortSignal and
   * that promise's own abort handle are the only killers.
   */
  function abortPlannerChild(controller, pending, agent, reason) {
    abortPlannerRequest(controller, pending, reason, agent);
  }

  function sendPlanner(agent, prompt, projectId) {
    const controller = new AbortController();
    const pending = agent.send(prompt, workingDir(projectId), {
      maxTurns: config.campaigns.decomposeMaxTurns,
      signal: controller.signal,
    });
    return withTimeout(
      pending,
      config.campaigns.decomposeTimeoutMs,
      agent.name,
      (error) => abortPlannerChild(controller, pending, agent, error),
    );
  }

  /** Pick the current best architect (single-choice helper used by legacy call sites). */
  function pickArchitect() {
    return orderedArchitectEntries()[0]?.[1];
  }

  function getAgentId(agentRef) {
    return Object.entries(agents).find(([, a]) => a === agentRef)?.[0] || null;
  }

  function handleStrategistRateLimit(agentRef, responseOrError, projectId, channelId, phaseLabel, opts = {}) {
    const { announce = true } = opts;
    const text = String(responseOrError || '');
    const isErr = responseOrError instanceof Error;
    // Model-not-found is a config error, not a rate limit — don't cooldown, just fail through
    if (isModelNotFoundResponse(text, { isError: isErr, modelNotFoundRe: MODEL_NOT_FOUND_RE })) {
      log.error('Strategist planner model not found — config error', { agent: agentRef?.name, phaseLabel });
      return true; // signal to try fallback, but don't set cooldown
    }
    if (!isRateLimitResponse(text, { isError: isErr, rateLimitRe: RATE_LIMIT_RE })) return false;
    const id = getAgentId(agentRef);
    persistStrategistCooldown(id, text, phaseLabel, setAgentCooldown);
    if (circuitBreaker && id) {
      const agentProvider = agentRef?.provider || id;
      // This site only fires on a confirmed rate-limit text match (see the
      // RATE_LIMIT_RE check in the caller), so the CB reason is 'rate_limit'.
      circuitBreaker.recordFailure(breakerKeyForAgent(agentRef, agentProvider), null, 'rate_limit');
    }
    if (announce) {
      addMessage(projectId, channelId, 'System',
        `${agentRef?.name || 'Planner'} hit a rate limit during ${phaseLabel}. Deferring until fallback agents are available.`,
        'system');
    }
    return true;
  }

  /**
   * Normalize an architect response to its text. Agent .send() returns a
   * ResponseObject (string-like: .text, toString, .match) on the happy path,
   * but rare fallback/error paths can yield a bare string, null, or an error
   * object. Extract the text so downstream .match()/.JSON.parse work.
   * NOTE: must NOT coerce non-strings to '' — a ResponseObject is an object;
   * doing so silently empties every successful response (caused a 100%
   * campaign-generation stall in Iter5).
   */
  function responseText(r) {
    if (typeof r === 'string') return r;
    if (r == null) return '';
    if (typeof r.text === 'string') return r.text;
    try { return String(r); } catch { return ''; }
  }

  /**
   * Send a strategist/planner request through the architect fallback chain.
   * Returns { architect, response } on success, or null if all fallbacks failed/blocked.
   */
  async function sendWithArchitectFallback({
    projectId,
    channelId,
    phaseLabel,
    prompt,
    noArchitectMessage,
    responseValidator = null,
    onValidationExhausted = null,
  }) {
    if (isProjectHeld(stateManager.getProject?.(projectId))) return null;
    let candidates = orderedArchitectEntries();
    // Per-project agent roster (RosterSpec — ids, model-tier classes, role
    // matrix): planning/decomposition is architect-role work and must stay
    // on-roster (model-vs-model showdowns must not leak planning to
    // off-roster models).
    const projRoster = stateManager.getProject(projectId)?.agents;
    if (projRoster) {
      candidates = candidates.filter(([id, a]) => rosterAllowsAgent(projRoster, id, a, 'architect'));
    }
    if (candidates.length === 0) {
      if (noArchitectMessage) addMessage(projectId, channelId, 'System', noArchitectMessage, 'system');
      return null;
    }

    let sawRateLimit = false;
    let lastError = null;
    let lastErrorAgent = null;
    let lastValidationFailure = null;

    for (let i = 0; i < candidates.length; i++) {
      if (isProjectHeld(stateManager.getProject?.(projectId))) return null;
      const [, architect] = candidates[i];
      const provider = architect.provider || getAgentId(architect) || 'unknown';
      if (stateManager.isProjectAdmittedForAutonomousWork?.(projectId, Date.now(), quotaKeyForAgent(architect)) === false) continue;
      if (_paceGate) {
        const paceCheck = _paceGate.isPaceAllowed(provider, architect.model, { agent: architect,
          inFlight: providerInFlight.get(provider) ?? 0, concurrencyCap: providerConcurrencyCap(architect) });
        if (!paceCheck.allowed) {
          log.info('Strategist architect pace cap reached; trying fallback', {
            projectId, phaseLabel, architect: architect.name, provider, model: architect.model,
            used: paceCheck.used, max: paceCheck.max, window: paceCheck.blockedWindow,
            nextFreeSec: paceCheck.nextFreeSec, attempt: i + 1,
          });
          continue;
        }
      }
      let acquiredSlot = false;
      if (!tryAcquireProviderSlot(provider, architect)) {
        log.info('Strategist provider concurrency cap reached; trying fallback', {
          projectId, phaseLabel, architect: architect.name, provider, attempt: i + 1,
        });
        continue;
      }
      acquiredSlot = true;
      if (_paceGate) _paceGate.recordPaceDispatch(provider, architect.model, architect);
      // Mark agent as thinking so cookie reconciler doesn't kill it as orphan
      const thinkingKey = thinkingAgents ? `strategist:${projectId}#${(architect.id || architect.name).toLowerCase()}` : null;
      if (thinkingKey) {
        thinkingRequests.set(thinkingKey, (thinkingRequests.get(thinkingKey) || 0) + 1);
        thinkingAgents.add(thinkingKey);
      }
      try {
        const rawResponse = await sendPlanner(architect, prompt, projectId);
        if (isProjectHeld(stateManager.getProject?.(projectId))) return null;
        // Normalize ResponseObject → string. handleStrategistRateLimit +
        // responseValidator below both expect string content; passing an
        // object causes silent rate-limit-detection misses and validator
        // false-negatives for descriptor-backed agents. Same pattern as
        // execution.js + orchestrator.js + session.js + lifecycle.js.
        const response = typeof rawResponse === 'string' ? rawResponse
          : (rawResponse?.text != null ? String(rawResponse.text) : String(rawResponse ?? ''));
        if (handleStrategistRateLimit(architect, response, projectId, channelId, phaseLabel, { announce: false })) {
          sawRateLimit = true;
          log.warn('Strategist planner rate limited; trying fallback', { projectId, phaseLabel, architect: architect.name, attempt: i + 1 });
          continue;
        }
        recordProviderTurn(stateManager, architect, rawResponse);
        if (typeof responseValidator === 'function') {
          let validation;
          try {
            validation = await responseValidator(response, { architect, projectId, channelId, phaseLabel });
          } catch (err) {
            validation = { ok: false, reason: 'validator_error', error: err };
          }
          if (isProjectHeld(stateManager.getProject?.(projectId))) return null;
          if (!validation?.ok) {
            lastValidationFailure = { architect, response, validation };
            log.warn('Strategist planner produced unusable response; trying fallback', {
              projectId,
              phaseLabel,
              architect: architect.name,
              attempt: i + 1,
              reason: validation?.reason || 'validation_failed',
              error: validation?.error?.message,
            });
            continue;
          }
          return { architect, response, validated: validation };
        }
        return { architect, response };
      } catch (err) {
        if (handleStrategistRateLimit(architect, err.message, projectId, channelId, phaseLabel, { announce: false })) {
          sawRateLimit = true;
          log.warn('Strategist planner error matched rate limit; trying fallback', { projectId, phaseLabel, architect: architect.name, attempt: i + 1 });
          continue;
        }
        lastError = err;
        lastErrorAgent = architect;
        log.warn('Strategist planner failed; trying fallback', {
          projectId, phaseLabel, architect: architect.name, error: err.message, attempt: i + 1,
        });
      } finally {
        if (acquiredSlot) releaseProviderSlot(provider, architect);
        if (thinkingKey) {
          const remaining = thinkingRequests.get(thinkingKey) - 1;
          if (remaining > 0) thinkingRequests.set(thinkingKey, remaining);
          else {
            thinkingRequests.delete(thinkingKey);
            thinkingAgents.delete(thinkingKey);
          }
        }
      }
    }

    if (sawRateLimit) {
      addMessage(projectId, channelId, 'System',
        `Planner rate limits during ${phaseLabel} exhausted the planner fallback chain across all providers. Will retry later.`,
        'system');
      return null;
    }

    if (lastValidationFailure) {
      if (typeof onValidationExhausted === 'function') {
        try {
          onValidationExhausted(lastValidationFailure);
        } catch (hookErr) {
          log.warn('Strategist validation exhaustion hook failed', { phaseLabel, error: hookErr.message });
        }
      }
      return null;
    }

    if (lastError) {
      addMessage(projectId, channelId, 'System',
        `${lastErrorAgent?.name || 'Planner'} failed during ${phaseLabel}: ${lastError.message}`,
        'system');
    } else if (noArchitectMessage) {
      addMessage(projectId, channelId, 'System', noArchitectMessage, 'system');
    }

    return null;
  }

  /** Resolve working directory for a project. */
  function workingDir(projectId) {
    return stateManager.getProject(projectId)?.projectDir || PROJECT_DIR;
  }

  /**
   * Build a campaignId -> status map from a healthy campaign snapshot.
   * Returns null when campaign state cannot be read so callers can fail closed.
   */
  function buildCampaignStatusMap(projectId) {
    if (typeof campaignManager?.load === 'function') {
      const data = campaignManager.load(projectId);
      if (!data || data._loadFailed === true || !Array.isArray(data.campaigns)) return null;
      const map = new Map();
      for (const c of data.campaigns) map.set(c.id, c.status);
      return { data, map };
    }
    if (typeof campaignManager?.listCampaigns === 'function') {
      const list = campaignManager.listCampaigns(projectId);
      if (!Array.isArray(list)) return null;
      const map = new Map();
      for (const c of list) map.set(c.id, c.status);
      return { data: { campaigns: list }, map };
    }
    return null;
  }

  function isRunnableWorkTask(task, runnableStatuses, campaignStatuses) {
    if (!runnableStatuses.has(task.status)) return false;
    if (!task.campaignId) return true;
    // Fail closed when campaign state cannot be read so runnable work is not starved.
    if (!campaignStatuses) return true;
    return campaignStatuses.get(task.campaignId) === 'active';
  }

  /** Retry a historical failed task (outside the active milestone path) when capacity permits. */
  function maybeSweepFailedBacklog(projectId) {
    const now = Date.now();
    const last = lastBacklogSweepAt.get(projectId) || 0;
    if ((now - last) < FAILED_BACKLOG_SWEEP_COOLDOWN_MS) return;

    const allTasks = taskManager.listTasks(projectId);
    // A failed task is salvageable only while its campaign is running. Parked
    // campaigns (paused, awaiting_approval, completed, ...) hold their work on
    // purpose; requeueing it produced zombie `executing` rows after a restart.
    // Fail closed: if campaign state could not be read, every owner would look
    // missing and parked work would be swept. Skip the sweep entirely.
    const campaignData = campaignManager.load(projectId);
    if (!campaignData || campaignData._loadFailed === true || !Array.isArray(campaignData.campaigns)) {
      log.warn('Backlog sweep skipped: campaign state could not be read', { projectId });
      return;
    }
    const campaignStatuses = new Map();
    const activeMilestoneTaskIds = new Set();
    for (const c of campaignData.campaigns) {
      campaignStatuses.set(c.id, c.status);
      if (c.status !== 'active') continue;
      const activeMs = (c.milestones || []).filter(m => m.status === 'active');
      for (const ms of activeMs) {
        for (const taskId of (ms.tasks || [])) activeMilestoneTaskIds.add(taskId);
      }
    }

    // Exclude sleeping daemons and tasks owned by paused/non-active campaigns
    // so idle maintenance or parked campaigns do not starve backlog salvage.
    const runnableStatuses = new Set(['queued', 'planning', 'reviewing']);
    const inFlightStatuses = new Set(['executing']);
    const queuePressure = allTasks.some(t => isRunnableWorkTask(t, runnableStatuses, campaignStatuses));
    if (queuePressure) return;

    const inFlightCount = allTasks.filter(t => inFlightStatuses.has(t.status)).length;
    const maxConcurrent = config.tasks?.maxConcurrentTasks || 3;
    // Keep this back-of-line: only sweep when at least one task slot is free.
    if (inFlightCount >= maxConcurrent) return;

    const deferredDueSoon = allTasks.some(t => {
      if (t.status !== 'deferred' || !t.nextAttemptAt) return false;
      const ts = Date.parse(t.nextAttemptAt);
      return Number.isFinite(ts) && ts <= (now + 30_000);
    });
    if (deferredDueSoon) return;

    // A task with a campaignId is campaignless-orphan work only when the
    // owner is absent from a healthy read. A present owner is swept only on
    // an explicit `active` status; undefined/unknown status parks the task.
    const ownedByParkedCampaign = t =>
      Boolean(t.campaignId) && campaignStatuses.has(t.campaignId) && campaignStatuses.get(t.campaignId) !== 'active';

    // Hard stop: a backlog task gets at most MAX_BACKLOG_RETRIES idle-time
    // salvage attempts. The counter persists on the task (backlogRetryCount)
    // so restarts don't reset the budget — the in-memory map alone let a
    // permanently-broken task burn escalated dispatches forever.
    const failedBacklog = allTasks.filter(t =>
      t.status === 'failed' &&
      !activeMilestoneTaskIds.has(t.id) &&
      !ownedByParkedCampaign(t) &&
      !t.subtasks?.some(st => st.meta?.verbatim === true) &&
      t.requeueExhausted !== true &&
      t.metadata?.reviewBudgetExhausted !== true &&
      t.metadata?.retryDisposition !== 'operator_only' &&
      t.meta?.haltedByNoFixRejection !== true &&
      (t.backlogRetryCount || backlogRetryCounts.get(t.id) || 0) < MAX_BACKLOG_RETRIES
    );
    if (failedBacklog.length === 0) return;

    const scoreTask = (t) => {
      const subtasks = Array.isArray(t.subtasks) ? t.subtasks : [];
      const total = subtasks.length;
      const done = subtasks.filter(s => s.status === 'done').length;
      const failed = subtasks.filter(s => s.status === 'failed').length;
      const partial = done > 0 ? 1 : 0;
      const ratio = total > 0 ? done / total : 0;
      const updated = Date.parse(t.updatedAt || t.completedAt || t.createdAt || 0) || 0;
      return { partial, ratio, done, failed, updated, total };
    };

    failedBacklog.sort((a, b) => {
      const sa = scoreTask(a);
      const sb = scoreTask(b);
      if (sb.partial !== sa.partial) return sb.partial - sa.partial;
      if (sb.ratio !== sa.ratio) return sb.ratio - sa.ratio;
      if (sb.done !== sa.done) return sb.done - sa.done;
      if (sb.failed !== sa.failed) return sb.failed - sa.failed;
      return sa.updated - sb.updated; // older first
    });

    const task = failedBacklog[0];
    const retryCount = Math.max(task.backlogRetryCount || 0, backlogRetryCounts.get(task.id) || 0) + 1;
    const willEscalateAny = Array.isArray(task.subtasks) && task.subtasks.some(st =>
      st.status === 'failed' && shouldEscalateComplexityOnRetry({
        error: st.error || task.lastError,
        retryCount,
        minRetryCount: 2,
        verbatim: st.meta?.verbatim === true,
        isTransient: isTransientOrRateLimitError,
      })
    );
    let failedSubtasksReset = 0;
    let escalatedAny = false;
    let committedAtomic = false;
    const retryReason = `Backlog auto-retry #${retryCount}${willEscalateAny ? ' (escalated)' : ''}`;
    try {
      if (typeof taskManager._saveWithRetry === 'function') {
        const isoNow = new Date().toISOString();
        taskManager._saveWithRetry(projectId, (d) => {
          const t = d.tasks.find(x => x.id === task.id);
          if (!t || t.status !== 'failed') return d;
          if (t.requeueExhausted === true || t.metadata?.reviewBudgetExhausted === true
              || t.metadata?.retryDisposition === 'operator_only' || t.meta?.haltedByNoFixRejection === true) {
            return d;
          }
          t.status = 'queued';
          t.updatedAt = isoNow;
          t.backlogRetryCount = retryCount;
          if (!Array.isArray(t.history)) t.history = [];
          t.history.push({ from: 'failed', to: 'queued', by: 'strategist', reason: retryReason, timestamp: isoNow });
          for (const st of (Array.isArray(t.subtasks) ? t.subtasks : [])) {
            if (st.status !== 'failed') continue;
            const shouldEscalate = shouldEscalateComplexityOnRetry({
              error: st.error || t.lastError,
              retryCount,
              minRetryCount: 2,
              verbatim: st.meta?.verbatim === true,
              isTransient: isTransientOrRateLimitError,
            });
            st.status = 'queued';
            st.error = `Backlog auto-retry #${retryCount}`;
            st.assignee = null;
            st.claimedUntil = null;
            st.retryCount = 0;
            st.updatedAt = isoNow;
            if (shouldEscalate) {
              st.complexity = 'high';
              escalatedAny = true;
            }
            failedSubtasksReset++;
          }
          committedAtomic = true;
          return d;
        });
      } else {
        // Fallback for unit-test stubs without _saveWithRetry
        taskManager.updateTaskStatus(projectId, task.id, 'queued', 'strategist', retryReason);
        for (const st of (Array.isArray(task.subtasks) ? task.subtasks : [])) {
          if (st.status !== 'failed') continue;
          const shouldEscalate = shouldEscalateComplexityOnRetry({
            error: st.error || task.lastError,
            retryCount,
            minRetryCount: 2,
            verbatim: st.meta?.verbatim === true,
            isTransient: isTransientOrRateLimitError,
          });
          const updates = { status: 'queued', error: `Backlog auto-retry #${retryCount}`, assignee: null, claimedUntil: null, retryCount: 0 };
          if (shouldEscalate) { updates.complexity = 'high'; escalatedAny = true; }
          taskManager.updateSubtask(projectId, task.id, st.id, updates, 'strategist');
          failedSubtasksReset++;
        }
        committedAtomic = true;
      }
      if (!committedAtomic) return;
      backlogRetryCounts.set(task.id, retryCount);
      lastBacklogSweepAt.set(projectId, now);
      addMessage(projectId, 'general', 'System',
        `Backlog auto-retry: queued failed task **${task.title}** (#${retryCount})${failedSubtasksReset ? ` and reset ${failedSubtasksReset} failed subtask(s)` : ''}${escalatedAny ? ' with escalated complexity' : ''}.`,
        'system');
      log.info('Backlog failed-task auto-retry queued', {
        projectId,
        taskId: task.id,
        retryCount,
        failedSubtasksReset,
        inFlightCount,
      });
    } catch (err) {
      log.warn('Backlog failed-task auto-retry skipped', {
        projectId,
        taskId: task.id,
        error: err.message,
      });
    }
  }

  /** Query RAG for relevant project history. Non-fatal — returns empty string on failure. */
  async function queryRAG(projectId, queryText, topK = 5) {
    try {
      const store = getVectorStore?.(projectId);
      if (!store || !ragSearch || store.count() === 0) return '';
      const results = await ragSearch(queryText, store, { topK });
      if (!results.length) return '';
      return results.map(r =>
        `[${r.meta?.speaker || 'unknown'} ${r.meta?.timestamp || ''}] ${r.meta?.snippet || r.msgId || ''}`
      ).join('\n');
    } catch (err) {
      log.debug('RAG query failed (non-fatal)', { projectId, error: err.message });
      return '';
    }
  }

  function clampParallelMilestones(value) {
    if (value === null || value === undefined || typeof value === 'boolean') return null;
    if (typeof value === 'string' && value.trim() === '') return null;
    const n = Number(value);
    if (!Number.isInteger(n)) return null;
    return Math.min(5, Math.max(1, n));
  }

  function resolveMaxParallelMilestones(campaign) {
    const override = clampParallelMilestones(campaign?.maxParallelMilestones);
    if (override !== null) return override;
    const configured = clampParallelMilestones(config?.campaigns?.maxParallelMilestones);
    return configured !== null ? configured : 2;
  }

  function getUnblockedPendingMilestones(projectId, campaignId, campaign) {
    if (typeof campaignManager.getUnblockedMilestones === 'function') {
      const list = campaignManager.getUnblockedMilestones(projectId, campaignId);
      if (Array.isArray(list)) return list;
    }
    const milestones = Array.isArray(campaign?.milestones) ? campaign.milestones : [];
    const completedOrSkipped = new Set(
      milestones
        .filter(m => m.status === 'completed' || m.status === 'skipped')
        .map(m => m.id)
    );
    return milestones
      .filter(m => m.status === 'pending' && m.approvalState !== 'rejected' && !m.metadata?.boundaryGate?.held)
      .sort((a, b) => (a.order - b.order) || (new Date(a.createdAt) - new Date(b.createdAt)))
      .filter(m => {
        const blockedBy = Array.isArray(m.blockedBy) ? m.blockedBy : [];
        return !blockedBy.some(depId => !completedOrSkipped.has(depId));
      });
  }

  /**
   * Fill open milestone slots up to maxParallelMilestones while honoring time windows,
   * blockedBy dependencies (D05), and before-work approval gates (D06).
   * Newly activated milestones are decomposed concurrently via Promise.allSettled.
   */
  async function activateUnblockedMilestones(projectId, campaignId, {
    channelId = 'general',
    reason = 'Activated by strategist',
    context = 'evaluate',
    announcePrefix = null,
    deferMessage = null,
  } = {}) {
    const empty = { activated: [], heldForApproval: [], outsideTimeWindow: false, skipReason: null, allDone: false, activeCount: 0 };
    if (isProjectHeld(stateManager.getProject?.(projectId))) return empty;
    const currentCampaign = campaignManager.getCampaign(projectId, campaignId);
    if (!currentCampaign || currentCampaign.status !== 'active') return empty;
    const milestones = Array.isArray(currentCampaign.milestones) ? currentCampaign.milestones : [];
    if (milestones.length === 0) return empty;

    const activeCount = milestones.filter(m => m.status === 'active').length;
    const maxParallel = resolveMaxParallelMilestones(currentCampaign);
    const slots = Math.max(0, maxParallel - activeCount);
    const unblocked = getUnblockedPendingMilestones(projectId, campaignId, currentCampaign);

    if (slots === 0 || unblocked.length === 0) {
      const allDone = activeCount === 0 && milestones.every(m =>
        m.status === 'completed' || m.status === 'skipped'
      );
      return { ...empty, activeCount, allDone };
    }

    if (!isCampaignWithinTimeWindow(currentCampaign)) {
      const skipReason = getTimeWindowSkipReason(currentCampaign);
      const nextMs = unblocked[0];
      log.info('Campaign outside time window — deferring milestone activation', {
        projectId, campaignId, context, nextMilestoneId: nextMs.id, skipReason,
      });
      const msg = deferMessage
        ? deferMessage(currentCampaign, nextMs, skipReason)
        : `Campaign "${currentCampaign.title}" is outside its configured time window. Deferring milestone "**${nextMs.title}**". Reason: ${skipReason}`;
      addMessage(projectId, channelId, 'System', msg, 'system');
      return { ...empty, outsideTimeWindow: true, skipReason, activeCount };
    }

    const hasActiveExclusive = milestones.some(m => m.status === 'active' && m.exclusiveBranch === true);
    if (hasActiveExclusive) {
      return { ...empty, activeCount };
    }
    const eligibleUnblocked = unblocked.filter(ms =>
      !activatingMilestones.has(ms.id) && (activeCount === 0 || ms.exclusiveBranch !== true)
    );
    let candidates;
    if (eligibleUnblocked.length === 0) {
      candidates = [];
    } else if (activeCount === 0 && eligibleUnblocked[0].exclusiveBranch === true) {
      // Exclusive-branch milestones must run completely solo (1 slot only).
      candidates = [eligibleUnblocked[0]];
    } else {
      // Exclude any trailing exclusiveBranch milestones from a parallel normal batch.
      candidates = eligibleUnblocked.filter(ms => ms.exclusiveBranch !== true).slice(0, slots);
    }
    if (candidates.length === 0) {
      return { ...empty, activeCount };
    }
    // Match campaigns.js updateCampaignStatus and updateMilestoneStatus auto-pause interception:
    // if ANY candidate in the batch is a before-work approval gate, hold only the gate(s) so
    // transitioning the campaign to awaiting_approval never leaves a sibling milestone active.
    const isBeforeWorkGate = (m) => m?.requireApproval === true && m.approvalPoint !== 'after_work';
    const gateCandidates = candidates.filter(isBeforeWorkGate);
    const targets = gateCandidates.length > 0 ? gateCandidates : candidates;
    const activated = [];
    const heldForApproval = [];

    for (const ms of targets) {
      if (isProjectHeld(stateManager.getProject?.(projectId))) break;
      const latestCampaign = campaignManager.getCampaign(projectId, campaignId);
      const allowAwaitingHold = gateCandidates.length > 0 && heldForApproval.length > 0 && latestCampaign?.status === 'awaiting_approval';
      if (!latestCampaign || (latestCampaign.status !== 'active' && !allowAwaitingHold)) break;
      const latestMs = latestCampaign.milestones?.find(m => m.id === ms.id);
      if (!latestMs || latestMs.status !== 'pending' || latestMs.approvalState === 'rejected') continue;
      if (gateCandidates.length === 0 && isBeforeWorkGate(latestMs)) break;
      if (activatingMilestones.has(ms.id)) continue;

      activatingMilestones.add(ms.id);
      try {
        // Let updateMilestoneStatus intercept unapproved before-work requireApproval: true
        // milestones into waiting_approval (D06). Never bypass an existing waiting_approval.
        const updated = campaignManager.updateMilestoneStatus(projectId, campaignId, ms.id, 'active', reason);
        const reloaded = campaignManager.getCampaign(projectId, campaignId)?.milestones?.find(m => m.id === ms.id);
        const resultingStatus = updated?.status || reloaded?.status;
        if (resultingStatus === 'waiting_approval') {
          heldForApproval.push(reloaded || updated || ms);
          log.info('Milestone activation intercepted by approval gate', {
            projectId, campaignId, milestoneId: ms.id, title: ms.title, context,
          });
        } else if (resultingStatus === 'active') {
          activated.push(reloaded || updated || ms);
        }
      } finally {
        activatingMilestones.delete(ms.id);
      }
    }

    if (activated.length > 0 && announcePrefix !== false) {
      const prefix = announcePrefix || `Campaign "${currentCampaign.title}": activating`;
      const labels = activated.map(m => `**${m.title}**`).join(', ');
      addMessage(projectId, channelId, 'System',
        `${prefix} milestone${activated.length > 1 ? 's' : ''} ${labels}`, 'system');
    }

    if (activated.length > 0) {
      const results = await Promise.allSettled(
        activated.map(ms => strategistDecompose(projectId, campaignId, ms.id))
      );
      for (let i = 0; i < results.length; i++) {
        if (results[i].status === 'rejected') {
          log.error('Parallel milestone decomposition failed', {
            projectId, campaignId, milestoneId: activated[i].id, error: results[i].reason?.message || String(results[i].reason),
          });
        }
      }
    }

    const postCampaign = campaignManager.getCampaign(projectId, campaignId);
    const postMilestones = Array.isArray(postCampaign?.milestones) ? postCampaign.milestones : milestones;
    const postActiveCount = postMilestones.filter(m => m.status === 'active').length;
    const allDone = postActiveCount === 0 && postMilestones.length > 0 && postMilestones.every(m =>
      m.status === 'completed' || m.status === 'skipped'
    );
    return { activated, heldForApproval, outsideTimeWindow: false, skipReason: null, allDone, activeCount: postActiveCount };
  }

  /** Evaluate campaign progress and advance milestones (serialized per projectId+campaignId). */
  function strategistEvaluate(projectId, campaignId) {
    const key = `${projectId}:${campaignId}`;
    const prev = evaluatingCampaigns.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => _strategistEvaluateImpl(projectId, campaignId));
    evaluatingCampaigns.set(key, run);
    const cleanup = () => {
      if (evaluatingCampaigns.get(key) === run) evaluatingCampaigns.delete(key);
    };
    run.then(cleanup, cleanup);
    return run;
  }

  async function _strategistEvaluateImpl(projectId, campaignId) {
    if (isProjectHeld(stateManager.getProject?.(projectId))) return;
    const campaign = campaignManager.getCampaign(projectId, campaignId);
    if (!campaign || campaign.status !== 'active') return;
    if (!isCampaignOwnerProject(campaign, projectId)) {
      log.debug('Skipping strategist evaluation on secondary multi-project replica', {
        projectId, ownerProjectId: resolvePrimaryProjectId(campaign, projectId), campaignId,
      });
      return;
    }
    const channelId = 'general';
    const activeMilestones = campaign.milestones.filter(m => m.status === 'active');
    const completedMilestones = [];

    for (const activeMilestone of activeMilestones) {
      const allProjectTasks = typeof taskManager?.listTasks === 'function'
        ? taskManager.listTasks(projectId)
        : null;
      const taskById = Array.isArray(allProjectTasks)
        ? new Map(allProjectTasks.map(t => [t.id, t]))
        : null;
      const getLoadedTask = (taskId) => taskById
        ? (taskById.get(taskId) || null)
        : taskManager.getTask(projectId, taskId);

      const progress = campaignManager.checkMilestoneProgress(
        projectId, campaignId, activeMilestone.id, taskManager, taskById
      );
      if (!progress) continue;
      const milestoneTasks = activeMilestone.tasks
        .map(getLoadedTask)
        .filter(Boolean);
      const milestoneStatuses = milestoneTasks.map(t => t.status);
      const milestoneHasDeferred = milestoneStatuses.includes('deferred');
      const milestoneHasFailed = milestoneStatuses.includes('failed');
      const milestoneHasRunnable = milestoneStatuses.some(s =>
        s === 'queued' || s === 'planning' || s === 'executing' || s === 'reviewing' || s === 'sleeping'
      );
      if (milestoneHasRunnable && activeMilestone.cancelledStallWarnedAt) {
        campaignManager.setMilestoneRecoveryFlags?.(projectId, campaignId, activeMilestone.id, { cancelledStallWarnedAt: null });
      }
      const milestoneFailedDeferredIdle = milestoneHasFailed && milestoneHasDeferred && !milestoneHasRunnable;

      // Active milestone with zero tasks — needs decomposition
      if (progress.total === 0) {
        log.info('Active milestone has no tasks — triggering decomposition', {
          projectId, campaignId, milestoneId: activeMilestone.id, title: activeMilestone.title,
        });
        await strategistDecompose(projectId, campaignId, activeMilestone.id);
        continue;
      }

      // A boundary-held milestone keeps its status: skip its completion and
      // after-work approval transitions, but keep evaluating siblings.
      if (isBoundaryHeld(activeMilestone)) continue;

      if (campaignManager.isMilestoneComplete(projectId, campaignId, activeMilestone.id, taskManager, taskById)) {
        // An after-work gate is decided once its work is complete, not before it starts: it waits
        // here for the operator (or the evidence policy) instead of completing the milestone.
        if (gateWaitsAfterWork(activeMilestone, milestoneTasks)) {
          const reapproval = activeMilestone.approvalState === 'approved';
          const reason = reapproval
            ? `Work changed after approval: "${activeMilestone.title}" awaits a fresh decision`
            : `Work complete: "${activeMilestone.title}" awaits approval`;
          campaignManager.requestApproval(projectId, campaignId, activeMilestone.id, reason, 'system');
          addMessage(projectId, channelId, 'System', reason, 'system');
          broadcastToChannel(projectId, channelId, { type: 'campaign_milestone_awaiting_approval', campaignId, milestoneId: activeMilestone.id });
          continue;
        }
        const doneSummary = progress.cancelled > 0
          ? `${progress.done}/${progress.total} tasks completed (${progress.cancelled} cancelled)`
          : `All ${progress.total} tasks completed`;
        campaignManager.updateMilestoneStatus(projectId, campaignId, activeMilestone.id, 'completed', doneSummary);
        addMessage(projectId, channelId, 'System',
          `Campaign milestone completed: **${activeMilestone.title}** (${doneSummary})`, 'system');
        // Vault: record milestone completion
        if (vaultWriter) {
          try {
            vaultWriter.onMilestoneComplete({
              projectId, campaignId, milestoneId: activeMilestone.id, milestoneTitle: activeMilestone.title,
              projectIds: campaign.projectIds,
            });
          } catch (vErr) { log.warn('Vault milestone write failed', { error: vErr.message }); }
        }
        broadcastToChannel(projectId, channelId, {
          type: 'campaign_milestone_completed', campaignId, milestoneId: activeMilestone.id,
        });
        completedMilestones.push(activeMilestone);

      } else if (
        campaignManager.isMilestoneFailed(projectId, campaignId, activeMilestone.id, taskManager, taskById) ||
        milestoneFailedDeferredIdle
      ) {
        const retryConfig = config.campaigns.autoRetryFailedTasks;
        const maxRetries = config.campaigns.maxAutoRetries;
        const retryCount = milestoneRetryCounts.get(activeMilestone.id) || 0;
        const hasVerbatimFailedSubtask = milestoneTasks.some(
          t => t.status === 'failed' && t.subtasks?.some(st => st.meta?.verbatim === true)
        );
        if (retryConfig && campaign.type !== 'verbatim' && !hasVerbatimFailedSubtask && retryCount < maxRetries) {
          // Keep failed-task retries at the back of the line for runnable work.
          // If the only remaining work is deferred far in the future (cooldowns),
          // allow failed-task retries to avoid the system sitting idle.
          const failedTaskIds = new Set(
            milestoneTasks.filter(t => t.status === 'failed').map(t => t.id)
          );
          const allTasks = Array.isArray(allProjectTasks)
            ? allProjectTasks
            : taskManager.listTasks(projectId);
          const runnableStatuses = new Set(['queued', 'planning', 'executing', 'reviewing']);
          const campaignStatuses = buildCampaignStatusMap(projectId)?.map || null;
          const otherRunnableWork = allTasks.filter(t =>
            !failedTaskIds.has(t.id) && isRunnableWorkTask(t, runnableStatuses, campaignStatuses)
          );
          if (otherRunnableWork.length > 0) {
            log.info('Milestone failed but deferring auto-retry until other work completes', {
              projectId,
              campaignId,
              milestoneId: activeMilestone.id,
              retryCount,
              blockingCount: otherRunnableWork.length,
              blockingSample: otherRunnableWork.slice(0, 5).map(t => ({ id: t.id, status: t.status })),
            });
            continue;
          }
          const now = Date.now();
          const deferredTasks = allTasks.filter(t => !failedTaskIds.has(t.id) && t.status === 'deferred');
          const deferredDueSoon = deferredTasks.filter(t => {
            const ts = Date.parse(t.nextAttemptAt || '');
            return Number.isFinite(ts) && ts <= (now + 30000); // heartbeat-scale grace window
          });
          if (deferredDueSoon.length > 0) {
            log.info('Milestone failed but waiting for deferred task(s) due soon before auto-retry', {
              projectId,
              campaignId,
              milestoneId: activeMilestone.id,
              retryCount,
              deferredDueSoon: deferredDueSoon.slice(0, 5).map(t => ({ id: t.id, nextAttemptAt: t.nextAttemptAt })),
            });
            continue;
          }
          if (deferredTasks.length > 0) {
            log.info('Milestone failed and only deferred future work remains — proceeding with failed-task auto-retry to avoid idle', {
              projectId,
              campaignId,
              milestoneId: activeMilestone.id,
              retryCount,
              deferredCount: deferredTasks.length,
              earliestDeferredAt: deferredTasks
                .map(t => Date.parse(t.nextAttemptAt || ''))
                .filter(Number.isFinite)
                .sort((a, b) => a - b)[0]
                ? new Date(
                    deferredTasks
                      .map(t => Date.parse(t.nextAttemptAt || ''))
                      .filter(Number.isFinite)
                      .sort((a, b) => a - b)[0]
                  ).toISOString()
                : null,
            });
          }
          // Don't burn retries when no cloud agents can do work
          if (!isAnyAgentAvailable()) {
            log.info('Milestone has failures but no agents available — deferring retry', {
              projectId, campaignId, milestoneId: activeMilestone.id, retryCount,
            });
            continue;
          }
          let requeuedCount = 0;
          let escalatedAny = false;
          for (const taskId of activeMilestone.tasks) {
            const task = getLoadedTask(taskId);
            if (!task || task.status !== 'failed') continue;
            try {
              // Un-terminalize parent task BEFORE resetting subtasks because
              // TaskManager.updateSubtask rejects terminal tasks.
              taskManager.updateTaskStatus(projectId, taskId, 'queued', 'strategist',
                `Auto-retry #${retryCount + 1} from campaign strategist`);
              requeuedCount++;
            } catch (err) {
              log.warn('Campaign auto-retry failed to requeue task', {
                projectId, campaignId, milestoneId: activeMilestone.id, taskId, error: err.message,
              });
              continue;
            }
            if (Array.isArray(task.subtasks)) {
              for (const st of task.subtasks) {
                if (st.status !== 'failed') continue;
                try {
                  const shouldEscalate = shouldEscalateComplexityOnRetry({
                    error: st.error || task.lastError,
                    retryCount,
                    minRetryCount: 1,
                    verbatim: st.meta?.verbatim === true,
                    isTransient: isTransientOrRateLimitError,
                  });
                  const updates = { status: 'queued', error: `Campaign auto-retry #${retryCount + 1}` };
                  if (shouldEscalate) {
                    updates.complexity = 'high';
                    escalatedAny = true;
                  }
                  taskManager.updateSubtask(projectId, taskId, st.id, updates, 'strategist');
                } catch (err) {
                  log.warn('Campaign auto-retry failed to reset subtask', {
                    projectId, campaignId, milestoneId: activeMilestone.id, taskId, subtaskId: st.id, error: err.message,
                  });
                }
              }
            }
          }
          if (requeuedCount > 0) {
            _wakeHooks?.triggerPlanningPass?.(projectId);
            milestoneRetryCounts.set(activeMilestone.id, retryCount + 1);
            addMessage(projectId, channelId, 'System',
              `Campaign milestone "${activeMilestone.title}" has ${progress.failed} failed task(s). Auto-retrying (#${retryCount + 1}/${maxRetries})${escalatedAny ? ' with escalated complexity' : ''}...`, 'system');
          }
        } else {
          const contingencyMsg = activeMilestone.contingency
            ? `\nContingency plan: ${activeMilestone.contingency}`
            : '\nNo contingency plan defined.';
          addMessage(projectId, channelId, 'System',
            `Campaign milestone **${activeMilestone.title}** failed (${progress.failed}/${progress.total} tasks failed).${contingencyMsg}\n\nUse \`/campaign inject ${campaignId} <your idea>\` to adapt, or \`/task retry <task_id>\` to retry specific tasks.`, 'system');
          campaignManager.updateCampaignReview(projectId, campaignId, {
            lastReviewSummary: `Milestone "${activeMilestone.title}" has failures: ${progress.failed}/${progress.total} tasks failed.`,
            nextAction: `User intervention needed. ${activeMilestone.contingency || 'Define contingency plan.'}`,
          });
        }
      } else if (!milestoneHasRunnable && !milestoneHasDeferred && progress.total > 0 && progress.cancelled === progress.total) {
        if (!activeMilestone.autoRedecomposeAttemptedAt && activeMilestone.tasksDeclared !== true) {
          log.warn('Active milestone has only cancelled tasks and no runnable work — triggering recovery re-decomposition', {
            projectId, campaignId, milestoneId: activeMilestone.id, title: activeMilestone.title,
            cancelled: progress.cancelled, total: progress.total,
          });
          addMessage(projectId, channelId, 'System',
            `Campaign milestone **${activeMilestone.title}** stalled with ${progress.cancelled}/${progress.total} cancelled task(s) and no active work — re-decomposing milestone tasks...`, 'system');
          campaignManager.updateCampaignReview(projectId, campaignId, {
            lastReviewSummary: `Milestone "${activeMilestone.title}" stalled (${progress.cancelled}/${progress.total} cancelled) — auto-redecomposing.`,
            nextAction: `Re-decomposing milestone: ${activeMilestone.title}`,
          });
          const createdCount = await strategistDecompose(projectId, campaignId, activeMilestone.id);
          if (createdCount > 0) {
            campaignManager.setMilestoneRecoveryFlags?.(projectId, campaignId, activeMilestone.id, {
              autoRedecomposeAttemptedAt: new Date().toISOString(),
              cancelledStallWarnedAt: null,
            });
          }
        } else if (!activeMilestone.cancelledStallWarnedAt) {
          campaignManager.setMilestoneRecoveryFlags?.(projectId, campaignId, activeMilestone.id, {
            cancelledStallWarnedAt: new Date().toISOString(),
          });
          log.warn('Active milestone stalled with all tasks cancelled — awaiting re-decomposition or intervention', {
            projectId, campaignId, milestoneId: activeMilestone.id, title: activeMilestone.title,
            cancelled: progress.cancelled, total: progress.total,
          });
          addMessage(projectId, channelId, 'System',
            `Campaign milestone **${activeMilestone.title}** is stalled: all ${progress.cancelled}/${progress.total} task(s) were cancelled and no active work remains. Use **Re-decompose** in Campaign Detail or \`/campaign inject ${campaignId} <guidance>\` to continue.`, 'system');
          campaignManager.updateCampaignReview(projectId, campaignId, {
            lastReviewSummary: `Milestone "${activeMilestone.title}" stalled: ${progress.cancelled}/${progress.total} task(s) cancelled.`,
            nextAction: `Re-decompose milestone "${activeMilestone.title}" or inject guidance.`,
          });
        }
      }
    }
    const currentCampaign = campaignManager.getCampaign(projectId, campaignId);
    if (!currentCampaign || currentCampaign.status !== 'active') return;

    // No milestones at all — campaign needs initial decomposition
    if (currentCampaign.milestones.length === 0) {
      log.info('Active campaign has no milestones — triggering decomposition', { projectId, campaignId });
      await strategistDecomposeCampaign(projectId, campaignId);
      return;
    }

    // Fill open parallel slots (both idle/startup ticks and post-completion refills)
    const activationReason = completedMilestones.length > 0
      ? 'Unblocked — previous milestone completed'
      : 'Activated by strategist — open parallel milestone slot';
    const announcePrefix = completedMilestones.length > 0
      ? 'Campaign advancing: activating'
      : `Campaign "${currentCampaign.title}": activating`;
    const completedNames = completedMilestones.map(m => `"${m.title}"`).join(', ');
    const activation = await activateUnblockedMilestones(projectId, campaignId, {
      channelId,
      reason: activationReason,
      context: completedMilestones.length > 0 ? 'post-completion' : 'evaluate',
      announcePrefix,
      deferMessage: completedMilestones.length > 0
        ? (c, nextMs, skipReason) => `Campaign "${c.title}" is outside its configured time window. Deferring next milestone "**${nextMs.title}**". Reason: ${skipReason}`
        : undefined,
    });

    if (activation.outsideTimeWindow) {
      campaignManager.updateCampaignReview?.(projectId, campaignId, {
        lastReviewSummary: completedMilestones.length > 0
          ? `Milestone ${completedNames} completed but outside time window`
          : 'Outside time window — deferring activation',
        nextAction: 'Waiting for time window to open',
      });
      return;
    }

    const activatedNames = activation.activated.map(m => `"${m.title}"`).join(', ');
    const heldNames = activation.heldForApproval.map(m => `"${m.title}"`).join(', ');

    if (activation.allDone) {
      if (completedMilestones.length === 0) {
        log.info('All milestones completed (no active milestone) — triggering closeout', { projectId, campaignId });
      }
      await handleCampaignAllDone(projectId, campaignId, channelId);
      if (completedMilestones.length > 0) {
        campaignManager.updateCampaignReview?.(projectId, campaignId, {
          lastReviewSummary: `Milestone ${completedNames} completed. All milestones done.`,
          nextAction: null,
        });
      }
      return;
    }

    if (completedMilestones.length > 0 || activation.activated.length > 0) {
      const outcomeParts = [];
      if (activation.activated.length > 0) outcomeParts.push(`Activated: ${activatedNames}`);
      if (activation.heldForApproval.length > 0) outcomeParts.push(`Awaiting approval: ${heldNames}`);
      if (outcomeParts.length === 0 && activation.activeCount > 0) {
        outcomeParts.push(`${activation.activeCount} active milestone(s) in progress.`);
      }
      const nextAction = activation.activated.length > 0
        ? `Executing milestone${activation.activated.length > 1 ? 's' : ''}: ${activation.activated.map(m => m.title).join(', ')}`
        : activation.heldForApproval.length > 0
          ? `Awaiting approval for: ${activation.heldForApproval.map(m => m.title).join(', ')}`
          : null;
      campaignManager.updateCampaignReview?.(projectId, campaignId, {
        lastReviewSummary: completedMilestones.length > 0
          ? `Milestone ${completedNames} completed.${outcomeParts.length > 0 ? ` ${outcomeParts.join(' ')}` : ''}`
          : outcomeParts.join(' '),
        nextAction,
      });
    }
  }

  /**
   * Handle campaign completion — fork between standard (closeout) and evergreen (cycle).
   * Extracted from two duplicated allDone blocks in strategistEvaluate.
   */
  async function handleCampaignAllDone(projectId, campaignId, channelId) {
    const campaign = campaignManager.getCampaign(projectId, campaignId);
    if (!campaign || campaign.status !== 'active') return;
    if (!isCampaignOwnerProject(campaign, projectId)) {
      log.debug('Skipping campaign closeout/cycle on secondary multi-project replica', {
        projectId, ownerProjectId: resolvePrimaryProjectId(campaign, projectId), campaignId,
      });
      return;
    }

    const campaignType = campaign.type || 'standard';

    if (campaignType === 'evergreen') {
      // Evergreen: lightweight cycle closeout, then park in 'cycling' status
      let summaryText = `Cycle ${(campaign.cycleCount || 0) + 1}: ${campaign.milestones.length} milestones`;
      try {
        const closeoutSummary = campaignManager.generateCloseoutSummary(projectId, campaignId, taskManager, learningsManager);
        if (closeoutSummary) {
          const completed = closeoutSummary.milestoneOutcomes?.filter(m => m.status === 'completed').length || 0;
          const total = closeoutSummary.milestoneOutcomes?.length || 0;
          summaryText = `Cycle ${(campaign.cycleCount || 0) + 1}: ${completed}/${total} milestones completed, ${closeoutSummary.taskStats?.totalTasks || 0} tasks`;
        }
      } catch (err) {
        log.warn('Failed to generate cycle closeout summary', { projectId, campaignId, error: err.message });
      }

      campaignManager.cycleCampaign(projectId, campaignId, summaryText);
      performanceStore?.markCampaignCompleted(campaignId);
      broadcastToChannel(projectId, channelId, { type: 'campaign_cycling', campaignId, cycleCount: (campaign.cycleCount || 0) + 1 });
      addMessage(projectId, channelId, 'System',
        `Evergreen campaign **${campaign.title}** completed cycle ${(campaign.cycleCount || 0) + 1}. Awaiting operator approval for next cycle.\nUse \`POST /api/projects/${projectId}/campaigns/${campaignId}/approve-cycle\` to continue.`, 'system');
      return;
    }

    // Shared merge-gate policy check (used by both verbatim and non-verbatim completion paths).
    const projCfgForGate = stateManager.getProject(projectId);
    const projDirForGate = projCfgForGate?.projectDir || null;
    const repoCfgForGate = stateManager?.getProjectRepoConfig?.(projectId) || projCfgForGate?.repoConfig || {};
    const autoMergeBlock = resolveAutoMergeBlock(repoCfgForGate, projDirForGate);
    const explicitPolicy = repoCfgForGate.autoMergePolicy || null;
    const gatePolicyApplies = Boolean(
      autoMergeBlock.blocked ||
      repoCfgForGate.selfModifying === true ||
      repoCfgForGate.requireOperatorApprovalAlways === true ||
      repoCfgForGate.enforcePRForAllWrites === true ||
      explicitPolicy === 'never' ||
      explicitPolicy === 'operator' ||
      explicitPolicy === 'external'
    );

    // Verbatim one-shot: when not operator-gated, check tracked PR, merge policy,
    // live risk, proof, and exact SHAs BEFORE calling mergeCampaignBranch, and mark
    // completed only after the merge succeeds (or is skipped). If gatePolicyApplies
    // is true, fall through into the gate PR / needs_review path below without
    // auto-merging or marking completed. No LLM closeout, no follow-on generation (A/B parity).
    if (campaignType === 'verbatim' && !gatePolicyApplies) {
      let mergedPr = null;
      let mergedPrBinding = null;
      let mergedSourceSha = null;
      if (projDirForGate) {
        const targetBranch = repoCfgForGate.defaultBranch || repoCfgForGate.branch || 'main';
        const openPr = (campaign.branch && _prStore?.findOpenPRForBranch)
          ? _prStore.findOpenPRForBranch(projectId, campaign.branch)
          : null;
        const resolveRisk = createPrRiskResolver({ stateManager });
        const safeRisk = (rec) => {
          try { return resolveRisk(rec); } catch { return { tier: 2, reasons: ['risk_computation_failed'] }; }
        };
        const safeSha = (ref) => {
          try { return gitRevParse(projDirForGate, ref); } catch { return null; }
        };
        const liveSourceSha = campaign.branch ? safeSha(`refs/heads/${campaign.branch}`) : null;
        const liveTargetSha = safeSha(`refs/heads/${targetBranch}`);

        const blockVerbatim = (reasonCode) => {
          log.warn('Verbatim campaign merge blocked by gate', {
            projectId, campaignId, reason: reasonCode, prId: openPr?.id || null,
          });
          addMessage(projectId, channelId, 'System',
            `Note: verbatim build finished but auto-merge was blocked (${reasonCode}). ` +
            `Campaign was NOT marked completed; the result remains on the campaign branch.`, 'system');
        };

        if (openPr) {
          if (openPr.status !== 'approved') {
            blockVerbatim('not_approved');
            return;
          }
          if (openPr.mergeDispatch && ['waiting', 'claimed', 'stale', 'blocked'].includes(openPr.mergeDispatch.state)) {
            blockVerbatim(openPr.mergeDispatch.reason || 'merge_waiting');
            return;
          }
          const approvedSha = latestApprovedSourceSha(openPr);
          if (!approvedSha || !liveSourceSha || approvedSha !== liveSourceSha) {
            blockVerbatim('stale_approval');
            return;
          }
          if (openPr.mergeDispatch?.targetSha && liveTargetSha && openPr.mergeDispatch.targetSha !== liveTargetSha) {
            blockVerbatim('target_moved');
            return;
          }
          const liveRisk = safeRisk({ ...openPr, headSha: liveSourceSha });
          const decision = evaluateMergePolicy({ ...openPr, risk: liveRisk }, repoCfgForGate, projDirForGate);
          if (decision.action !== 'merge') {
            blockVerbatim(decision.reason);
            return;
          }
          let proofDigest = null;
          if (isProofRequired(openPr) || openPr.verificationProof || openPr.mergeDispatch?.proofDigest) {
            const proofCheck = checkProofIntegrity(openPr, approvedSha, openPr.mergeDispatch);
            if (!proofCheck.ok) {
              blockVerbatim(proofCheck.reason);
              return;
            }
            proofDigest = proofCheck.proofDigest;
          }
          const selfModifying = Boolean(repoCfgForGate.selfModifying === true || projCfgForGate?.selfModifying === true);
          const policyDigest = computePolicyDigest({ repoConfig: repoCfgForGate, risk: liveRisk, selfModifying });
          let mergeTreeSha = null;
          if (openPr.mergeDispatch?.grantId || openPr.authorizationRequirement) {
            if (!liveSourceSha || !liveTargetSha) {
              blockVerbatim('merge_failed');
              return;
            }
            const treeRes = await computeMergeTreeShaAsync(projDirForGate, { targetSha: liveTargetSha, sourceSha: liveSourceSha });
            if (!treeRes.ok) {
              blockVerbatim(treeRes.reason);
              return;
            }
            mergeTreeSha = treeRes.mergeTreeSha;
            const authCheck = await verifyAuthorizationWithService(_authorizationService, {
              projectId,
              pr: openPr,
              action: 'merge',
              approvedSourceSha: approvedSha,
              targetBranch: openPr.targetBranch || targetBranch,
              targetSha: liveTargetSha,
              mergeTreeSha,
              policyDigest,
              proofDigest,
              expectedGrantId: openPr.mergeDispatch?.grantId || null,
            });
            if (!authCheck.ok) {
              blockVerbatim(authCheck.reason);
              return;
            }
          }
          mergedPr = openPr;
          mergedSourceSha = liveSourceSha;
          mergedPrBinding = {
            expectedTargetSha: liveTargetSha,
            ...(mergeTreeSha ? { mergeTreeSha } : {}),
            policyDigest,
          };
        } else if (liveSourceSha) {
          // A no-PR verbatim branch has 0 PR approvals: any explicit approval-quorum or
          // non-automatic merge policy must block rather than silently auto-merging.
          if (typeof explicitPolicy === 'string' && explicitPolicy.trim() && explicitPolicy !== 'auto') {
            const noPrReason = /^n-approvals:/i.test(explicitPolicy) ? 'needs_more_approvals' : 'requires_operator_approval';
            blockVerbatim(noPrReason);
            return;
          }
          const liveRisk = safeRisk({
            projectId,
            sourceBranch: campaign.branch,
            targetBranch,
            headSha: liveSourceSha,
          });
          // For greenfield non-PR verbatim one-shots without project-owned blast-radius rules,
          // bundled Synapse path rules report 'unmapped_path' for arbitrary deliverables (e.g. deliverable.txt).
          // Enforce live risk whenever the target repo defines rules or the project is self-modifying.
          const projectRulesActive = liveRisk?.rulesSource === 'target' || repoCfgForGate.selfModifying === true || projCfgForGate?.selfModifying === true;
          if (projectRulesActive && (!liveRisk || liveRisk.tier !== 1)) {
            blockVerbatim('requires_operator_approval');
            return;
          }
          mergedSourceSha = liveSourceSha;
        }

        let mergeError = null;
        let mergeResult = null;
        try {
          const { mergeCampaignBranch } = await import('./git-branches.js');
          // The campaign renderer regenerates CAMPAIGNS.md/TASKS.md as
          // UNTRACKED files on main while the branch tracks them — git's
          // ort strategy refuses to overwrite untracked files, failing the
          // merge every time (reproduced on the first live merge). They are
          // renderer-owned and regenerated on every change: safe to drop.
          try {
            const { execFileSync } = await import('child_process');
            for (const f of ['CAMPAIGNS.md', 'TASKS.md']) {
              const tracked = execFileSync('git', ['ls-files', '--', f], { cwd: projDirForGate }).toString().trim();
              if (!tracked) execFileSync('rm', ['-f', f], { cwd: projDirForGate });
            }
          } catch { /* best-effort pre-clean */ }
          mergeResult = await mergeCampaignBranch(
            projDirForGate,
            campaignId,
            campaign.title,
            repoCfgForGate,
            {
              ...(mergedSourceSha ? { expectedSourceSha: mergedSourceSha } : {}),
              ...(liveTargetSha ? { expectedTargetSha: liveTargetSha } : {}),
            },
          );
          if (!mergeResult?.success && !mergeResult?.skipped) {
            mergeError = mergeResult?.error || 'unknown';
          }
        } catch (err) {
          mergeError = err?.message || 'unknown';
          log.warn('Verbatim campaign branch merge threw', { projectId, campaignId, error: mergeError });
        }
        if (mergeError !== null) {
          log.warn('Verbatim campaign branch merge failed — not marking completed; result stays on branch', {
            projectId, campaignId, error: mergeError,
          });
          addMessage(projectId, channelId, 'System',
            `Note: the build finished but its branch could not be merged automatically (${mergeError}). ` +
            `Campaign was NOT marked completed; the result is on the campaign branch.`, 'system');
          return;
        }
        if (mergedPr && mergeResult?.success && !mergeResult?.skipped && _prStore?.markMerged) {
          _prStore.markMerged(projectId, mergedPr.id, {
            mergeCommit: mergeResult.mergeCommit || null,
            currentSourceSha: mergeResult.currentSourceSha || mergedSourceSha || null,
            ...(mergedPrBinding || {}),
          });
        }
      }
      campaignManager.updateCampaignStatus(projectId, campaignId, 'completed', 'Verbatim one-shot build completed');
      performanceStore?.markCampaignCompleted(campaignId);
      broadcastToChannel(projectId, channelId, { type: 'campaign_completed', campaignId });
      addMessage(projectId, channelId, 'System',
        `One-shot build complete: **${campaign.title}**. ` +
        `Review the result in ${projDirForGate || 'the project workspace'} — the deliverables the vision describes should be there. ` +
        `No closeout or follow-on campaigns will be generated (A/B parity mode).`, 'system');
      log.info('Verbatim one-shot campaign completed', { projectId, campaignId });
      return;
    }

    // Shared final completion + closeout + vault + firstBuildHold + promoteAndDecompose chain.
    // Called directly for non-gated projects and from pr:merged / campaign-merge once operator merges.
    if (gatePolicyApplies) {
      // Fail-closed: if the project requires operator merge approval, NEVER silently complete
      // when campaign.branch or _prStore is missing — park in needs_review with explicit operator alert.
      if (!campaign.branch || !_prStore) {
        const missingReason = !campaign.branch
          ? 'Operator merge gate active but campaign has no isolated branch — manual review required'
          : 'Operator merge gate active but PrStore is not wired — manual review required';
        campaignManager.updateCampaignStatus(projectId, campaignId, 'needs_review', missingReason);
        broadcastToChannel(projectId, channelId, { type: 'campaign_needs_review', campaignId, prId: null });
        addMessage(projectId, channelId, 'System',
          `Campaign **"${campaign.title}"** parked in **needs_review** (fail-closed): ${missingReason}.`, 'system');
        log.error('Campaign merge gate precondition missing — parked in needs_review', {
          projectId, campaignId, hasBranch: Boolean(campaign.branch), hasPrStore: Boolean(_prStore),
        });
        return;
      }

      const targetBranch = repoCfgForGate.defaultBranch || repoCfgForGate.branch || 'main';
      // Default overallPass=false until deterministic checks actually execute and pass
      let headSha = null;
      let proof = {
        overallPass: false,
        headSha: null,
        sourceBranch: campaign.branch,
        targetBranch,
        filesChanged: 0,
        ran: { syntax: false, security: false, scope: false, verify: false, smokeImport: false },
        verifyPass: null,
        verifyCommand: null,
        verifyOutput: '',
        smokeImportPass: undefined,
      };

      if (projDirForGate) {
        try {
          const { stdout: shaOut } = await execFileAsync('git', ['rev-parse', campaign.branch], { cwd: projDirForGate, timeout: 10_000 });
          headSha = String(shaOut || '').trim() || null;
          proof.headSha = headSha;
          const val = await runValidationPipeline(projDirForGate, {
            targetBranch,
            branch: campaign.branch,
            verifyCmd: projCfgForGate?.verifyCmd || null,
            runTests: false,
            runLint: false,
          });
          proof = {
            ...proof,
            overallPass: Boolean(val.overallPass),
            filesChanged: val.filesChanged ?? 0,
            changedFiles: (val.changedFiles || []).slice(0, 50),
            stats: val.stats || null,
            syntaxPass: val.syntax?.pass ?? true,
            securityPass: val.security?.pass ?? true,
            scopePass: val.scope?.pass ?? true,
            verifyCommand: val.verify?.command || null,
            verifyPass: val.verify?.pass ?? null,
            verifyOutput: val.verify?.output || '',
            ran: { ...(val.ran || {}), smokeImport: false },
          };
          if (repoCfgForGate.selfModifying || autoMergeBlock.detail === 'self_modifying_inferred') {
            // Never run smoke-import inside runtime tree, and verify campaign.branch is checked out before running
            assertNotRuntimeTree(projDirForGate);
            const { stdout: curBrOut } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projDirForGate, timeout: 10_000 });
            const curBr = String(curBrOut || '').trim();
            if (curBr === campaign.branch) {
              proof.ran.smokeImport = true;
              try {
                await execFileAsync(process.execPath, ['src/orchestrator.js'], {
                  cwd: projDirForGate,
                  env: {
                    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
                    HOME: process.env.HOME || '/tmp',
                    NODE_ENV: 'test',
                    SYNAPSE_SMOKE_IMPORT: '1',
                  },
                  timeout: 30_000,
                  maxBuffer: 2 * 1024 * 1024,
                  killSignal: 'SIGKILL',
                });
                proof.smokeImportPass = true;
              } catch (smokeErr) {
                proof.smokeImportPass = false;
                proof.overallPass = false;
                proof.smokeImportError = String(smokeErr.stderr || smokeErr.message || '').slice(0, 400);
              }
            } else {
              proof.smokeImportPass = false;
              proof.overallPass = false;
              proof.smokeImportError = `Skipped smoke import: working tree is on '${curBr}', expected '${campaign.branch}'`;
            }
          }
        } catch (valErr) {
          log.warn('Campaign PR verification proof failed', { projectId, campaignId, error: valErr.message });
          proof.overallPass = false;
          proof.error = valErr.message;
        }
      }

      let pr = _prStore.findOpenPRForBranch(projectId, campaign.branch);
      const postValidationCampaign = campaignManager.getCampaign(projectId, campaignId);
      if (!postValidationCampaign || postValidationCampaign.status !== 'active' || isProjectHeld(stateManager.getProject?.(projectId))) {
        log.info('Skipping campaign gate PR / needs_review update — campaign is no longer active after validation await', {
          projectId, campaignId, status: postValidationCampaign?.status || 'missing',
        });
        return;
      }
      if (pr && pr.campaignId && pr.campaignId !== campaignId) {
        log.warn('Existing open PR on branch belongs to a different campaign — refusing to bind', {
          projectId, campaignId, prId: pr.id, prCampaignId: pr.campaignId,
        });
        pr = null;
      }
      const createdNewPr = !pr;
      if (!pr) {
        try {
          // Pass verificationProof into openPR so pr:opened carries fresh proof immediately (zero race!)
          pr = _prStore.openPR({
            projectId,
            sourceBranch: campaign.branch,
            targetBranch,
            author: 'strategist',
            authorRole: 'architect',
            campaignId,
            title: campaign.title || `Campaign ${campaignId}`,
            description: campaign.description || `All milestones complete for campaign ${campaignId}.`,
            repoConfig: repoCfgForGate,
            operatorPinned: repoCfgForGate.requireOperatorApprovalAlways === true,
            verificationProof: proof,
          });
        } catch (prErr) {
          log.error('Failed to open PR for completed campaign branch', { projectId, campaignId, branch: campaign.branch, error: prErr.message });
          campaignManager.updateCampaignStatus(projectId, campaignId, 'needs_review',
            `PR creation failed (${prErr.message}) — manual merge/review required`);
          addMessage(projectId, channelId, 'System',
            `Campaign **"${campaign.title}"** parked in **needs_review**: failed to open PR for \`${campaign.branch}\` (${prErr.message}).`, 'system');
          return;
        }
      } else {
        // Existing PR (e.g. auto-opened on subtask claim): invalidate stale approval if new commits landed,
        // attach fresh verification proof, and dispatch review if current headSha has no approval yet.
        try {
          if (headSha && !(pr.commits || []).includes(headSha)) {
            pr = _prStore.recordCommit(projectId, pr.id, headSha);
          }
          pr = _prStore.attachVerificationProof(projectId, pr.id, proof);
        } catch (proofErr) {
          log.warn('Failed to update existing PR proof/commit', { projectId, prId: pr.id, error: proofErr.message });
        }
        const hasCurrentApproval = (pr.reviews || []).some(
          r => r.status === 'approved' && (!headSha || r.approvedSourceSha === headSha)
        );
        if (!hasCurrentApproval && typeof _dispatchReview === 'function') {
          _dispatchReview(pr).catch(err => log.warn('Campaign PR review dispatch failed', { prId: pr.id, error: err.message }));
        }
      }

      const preGateUpdate = campaignManager.getCampaign(projectId, campaignId);
      if (!preGateUpdate || preGateUpdate.status !== 'active' || isProjectHeld(stateManager.getProject?.(projectId))) {
        log.info('Skipping campaign gatePrId/needs_review update — campaign is no longer active', {
          projectId, campaignId, prId: pr.id, status: preGateUpdate?.status || 'missing',
        });
        return;
      }

      // Bind the designated gate PR ID onto the campaign so pr:merged only completes on THIS PR
      try {
        campaignManager._saveWithRetry?.(projectId, (d) => {
          const c = d.campaigns?.find(x => x.id === campaignId);
          if (c && c.status === 'active') {
            c.gatePrId = pr.id;
            c.updatedAt = new Date().toISOString();
          }
          return d;
        });
      } catch { /* non-fatal */ }

      campaignManager.updateCampaignStatus(
        projectId,
        campaignId,
        'needs_review',
        `All milestones done — PR ${pr.id} (${campaign.branch} -> ${targetBranch}) awaiting review & operator merge approval`
      );
      broadcastToChannel(projectId, channelId, { type: 'campaign_needs_review', campaignId, prId: pr.id });
      addMessage(projectId, channelId, 'System', [
        `Campaign **"${campaign.title}"** finished all milestones and is parked in **needs_review** (not marked completed while unmerged).`,
        `- **PR:** \`${pr.id}\` (\`${campaign.branch}\` → \`${targetBranch}\`, HEAD \`${headSha ? headSha.slice(0, 9) : 'unknown'}\`)`,
        `- **Verification Proof:** overall=${proof.overallPass ? 'PASS' : 'FAIL'}, filesChanged=${proof.filesChanged}` +
          (proof.smokeImportPass !== undefined ? `, smokeImport=${proof.smokeImportPass ? 'PASS' : 'FAIL'}` : ''),
        `- **Next step:** Approve & merge PR \`${pr.id}\` into \`${targetBranch}\` to complete the campaign.`,
      ].join('\n'), 'system');
      log.info('Campaign parked in needs_review awaiting PR approval/merge', {
        projectId, campaignId, branch: campaign.branch, prId: pr.id, headSha, overallPass: proof.overallPass,
      });
      return;
    }

    // Non-gated project: finalize directly
    return finalizeCampaignCompletion(projectId, campaignId, channelId, { reason: 'All milestones completed' });
  }

  /**
   * Run the full campaign completion + closeout + vault + firstBuildHold + promoteAndDecompose
   * chain. Shared by both direct completion and operator PR-merge completion.
   */
  async function finalizeCampaignCompletion(projectId, campaignId, channelId, { reason = 'All milestones completed', prId = null } = {}) {
    const camp = campaignManager.getCampaign(projectId, campaignId);
    if (!camp || camp.status === 'completed') return false;
    campaignManager.updateCampaignStatus(projectId, campaignId, 'completed', reason);
    try { campaignManager.setRecoveryStatus?.(projectId, campaignId, null); } catch { /* non-fatal */ }
    performanceStore?.markCampaignCompleted(campaignId);
    broadcastToChannel(projectId, channelId, { type: 'campaign_completed', campaignId, ...(prId ? { prId } : {}) });
    try {
      const closeoutSummary = campaignManager.generateCloseoutSummary(projectId, campaignId, taskManager, learningsManager);
      if (closeoutSummary) {
        campaignManager.updateCampaignCloseout(projectId, campaignId, closeoutSummary);
        log.info('Structured closeout summary generated', { projectId, campaignId });
        if (performanceStore) {
          const freshCampaign = campaignManager.getCampaign(projectId, campaignId);
          if (freshCampaign) {
            ingestCampaignPerformance(performanceStore, freshCampaign);
            performanceStore.flush();
          }
        }
      }
    } catch (err) {
      log.warn('Failed to generate structured closeout summary', { projectId, campaignId, error: err.message });
    }
    if (vaultWriter) {
      try {
        const freshCamp = campaignManager.getCampaign(projectId, campaignId);
        const outcomes = freshCamp?.closeout?.summary || 'Campaign completed — all milestones done.';
        vaultWriter.onCampaignComplete({ projectId, campaignId, outcomes });
      } catch (vErr) { log.warn('Vault campaign archive failed', { error: vErr.message }); }
    }
    let projectMode = stateManager.getProject(projectId)?.mode || 'static';
    const projCfg = stateManager.getProject(projectId);
    if (projCfg?.firstBuildHold && projectMode === 'continuous') {
      try {
        stateManager.setProjectFirstBuildHold(projectId, false);
        stateManager.setProjectMode(projectId, 'static');
        projectMode = 'static';
        const freshCamp = campaignManager.getCampaign(projectId, campaignId);
        addMessage(projectId, channelId, 'System',
          `First build complete: "${freshCamp?.title || campaignId}". ` +
          `Review the result in ${projCfg.projectDir || 'the project workspace'} — the deliverables the vision describes should be there. ` +
          `Continuous improvement is paused for this project; set the project mode back to "continuous" when you want the agents to keep iterating.`, 'system');
        log.info('First-build hold: campaign complete, project flipped to static pending operator review', { projectId, campaignId });
      } catch (err) {
        log.warn('First-build hold handling failed', { projectId, error: err.message });
      }
    }
    strategistCloseout(projectId, campaignId)
      .then(() => {
        if (projectMode === 'continuous') {
          return promoteAndDecompose(projectId, channelId);
        } else {
          log.info('Campaign completed — static mode, skipping auto-generation', { projectId, campaignId, mode: projectMode });
        }
      })
      .catch(err => {
        log.error('Closeout failed', { projectId, campaignId, error: err.message });
        if (projectMode === 'continuous') {
          promoteAndDecompose(projectId, channelId).catch(e => log.error('promoteAndDecompose failed after closeout error', { projectId, channelId, error: e.message }));
        }
      });
    return true;
  }

  /** Architect decomposes a milestone into concrete tasks. Returns created task count. */
  async function strategistDecompose(projectId, campaignId, milestoneId) {
    if (isProjectHeld(stateManager.getProject?.(projectId))) return 0;
    if (decomposingMilestones.has(milestoneId)) {
      log.debug('Milestone decomposition already in progress, skipping', { milestoneId });
      return 0;
    }
    const campaign = campaignManager.getCampaign(projectId, campaignId);
    if (!campaign || campaign.status !== 'active') return 0;
    if (!isCampaignOwnerProject(campaign, projectId)) {
      log.debug('Skipping milestone decomposition on secondary multi-project replica', {
        projectId, ownerProjectId: resolvePrimaryProjectId(campaign, projectId), campaignId, milestoneId,
      });
      return 0;
    }
    const milestone = campaign.milestones.find(m => m.id === milestoneId);
    if (!milestone || milestone.status !== 'active') return 0;
    // A milestone that ships with its tasks (a project template) is never decomposed.
    if (milestone.tasksDeclared === true) return 0;
    const existingProgress = campaignManager.checkMilestoneProgress(projectId, campaignId, milestoneId, taskManager);
    if (existingProgress && existingProgress.total > 0 && existingProgress.cancelled !== existingProgress.total) {
      log.warn('Skipping milestone decomposition — milestone already has non-cancelled tasks', {
        projectId, campaignId, milestoneId, progress: existingProgress,
      });
      return 0;
    }
    decomposingMilestones.add(milestoneId);
    try {

    const channelId = 'general';
    const completedMs = campaign.milestones.filter(m => m.status === 'completed');
    const vision = stateManager.getProjectVision(projectId);
    const ragContext = await queryRAG(projectId, `${milestone.title} ${milestone.description || ''}`);
    if (isProjectHeld(stateManager.getProject?.(projectId))) return 0;
    const postRagCampaign = campaignManager.getCampaign(projectId, campaignId);
    const postRagMilestone = postRagCampaign?.milestones?.find(m => m.id === milestoneId);
    if (!postRagCampaign || postRagCampaign.status !== 'active' || !postRagMilestone || postRagMilestone.status !== 'active') {
      log.info('Skipping milestone decomposition — campaign or milestone no longer active after RAG await', {
        projectId, campaignId, milestoneId,
        campaignStatus: postRagCampaign?.status || 'missing',
        milestoneStatus: postRagMilestone?.status || 'missing',
      });
      return 0;
    }
    addMessage(projectId, channelId, 'System',
      `Decomposing milestone **${milestone.title}** into tasks...`, 'system');

    const learningsCtx = learningsManager ? learningsManager.buildDecompositionContext(projectId) : '';

    const msOutputMode = campaign.outputMode || 'implementation';
    const researchInstructions = msOutputMode === 'research'
      ? [
          '',
          'RESEARCH MODE: All subtasks must have suggestedRole: "researcher".',
          'Each task is a specific research question. Output format:',
          '  ## Question',
          '  ### Evidence (cite specific sources)',
          '  ### Confidence (low/medium/high with justification)',
          'A finding without cited sources is NOT complete.',
        ]
      : [];

    const bigPictureCheck = [
      '',
      'SCOPE CHECK: Before generating tasks, re-read the FULL campaign goal above.',
      'Ensure your tasks address THIS milestone\'s scope in context of the broader campaign —',
      'do not tunnel-vision on one sub-area when the campaign spans multiple.',
      'RIGHT-SIZING: match task ceremony to the vision\'s scale — small/playful projects get',
      'build-first tasks that produce the working software the vision describes; add',
      'specification/contract tasks only when the vision itself demands them.',
    ];

    const prompt = [
      'You are the project architect. A milestone in an active campaign needs to be',
      'decomposed into concrete tasks.',
      '',
      vision ? `=== PROJECT VISION ===\n${vision}\n` : '',
      ragContext ? `=== RELEVANT PROJECT HISTORY ===\n${ragContext}\n` : '',
      learningsCtx || '',
      '=== CAMPAIGN ===',
      `Title: ${campaign.title}`,
      `Goal: ${campaign.doneCriteria || campaign.description}`,
      campaign.contingency ? `Campaign contingency: ${campaign.contingency}` : '',
      `Progress: ${completedMs.length}/${campaign.milestones.length} milestones done`,
      '',
      completedMs.length > 0 ? 'Completed milestones:' : '',
      ...completedMs.map(m => `- ${m.title}: ${m.doneCriteria || 'done'} [DONE]`),
      '',
      '=== CURRENT MILESTONE ===',
      `Title: ${milestone.title}`,
      `Description: ${milestone.description}`,
      milestone.doneCriteria ? `Done criteria: ${milestone.doneCriteria}` : '',
      milestone.contingency ? `If this fails: ${milestone.contingency}` : '',
      '',
      'Decompose this milestone into 2-6 concrete tasks. Each task should be',
      'completable by the task system (an agent decomposes it into subtasks and',
      'executes them). Include clear success criteria for each task.',
      ...researchInstructions,
      ...bigPictureCheck,
      '',
      'Return a JSON array. Optional "key" is a short sibling id unique within this array.',
      'Optional "dependsOn" is an array of sibling keys that must complete before this task starts.',
      '[{ "key": "a", "title": "...", "description": "...", "doneCriteria": "...", "requireApproval": false, "dependsOn": [] }]',
      '',
      'Keys must be unique. dependsOn may only name sibling keys in this same array. Do not self-reference.',
      'Note: Set requireApproval: true for tasks involving production changes, data migrations, or security-critical operations.',
      'JSON array only, no other text.',
    ].filter(Boolean).join('\n');

    const sendResult = await sendWithArchitectFallback({
      projectId,
      channelId,
      phaseLabel: 'milestone decomposition',
      prompt,
      noArchitectMessage: `Cannot decompose milestone — no architect agent available.`,
      responseValidator: (response) => {
        const parsed = parseStructuredJson(response, 'array');
        if (!parsed.ok) return { ok: false, reason: parsed.reason || 'invalid_json', parsed };
        if (!Array.isArray(parsed.value) || parsed.value.length === 0) return { ok: false, reason: 'empty_array', parsed };
        return { ok: true, parsed };
      },
      onValidationExhausted: ({ response, validation }) => {
        const parsed = validation?.parsed;
        if (parsed && !parsed.ok && parsed.reason === 'not_found') {
          addMessage(projectId, channelId, 'System',
            `Milestone decomposition failed — no structured output.\nResponse: ${String(response).substring(0, 300)}`, 'system');
          return;
        }
        if (validation?.reason === 'empty_array') {
          addMessage(projectId, channelId, 'System', `Milestone decomposition failed — empty task list.`, 'system');
          return;
        }
        addMessage(projectId, channelId, 'System', `Milestone decomposition failed — invalid JSON.`, 'system');
      },
    });
    if (!sendResult || isProjectHeld(stateManager.getProject?.(projectId))) return 0;
    const postSendCampaign = campaignManager.getCampaign(projectId, campaignId);
    if (!postSendCampaign || postSendCampaign.status !== 'active') {
      log.info('Skipping task creation — campaign is no longer active after decomposition await', {
        projectId, campaignId, milestoneId, status: postSendCampaign?.status || 'missing',
      });
      return 0;
    }
    const postSendMilestone = postSendCampaign.milestones?.find(m => m.id === milestoneId);
    if (!postSendMilestone || postSendMilestone.status !== 'active') {
      log.info('Skipping task creation — milestone is no longer active after decomposition await', {
        projectId, campaignId, milestoneId, status: postSendMilestone?.status || 'missing',
      });
      return 0;
    }
    const { response } = sendResult;

    try {
      let taskDefs = sendResult.validated.parsed.value;
      const maxTasks = config.campaigns.maxTasksPerMilestone;
      if (taskDefs.length > maxTasks) taskDefs.length = maxTasks;
      const graph = validateMilestoneTaskGraph(taskDefs);
      if (!graph.ok) {
        const detail = graph.errors.map(err => err.type === 'cycle'
          ? `cycle ${err.path?.join('→') || ''}`.trim()
          : err.type === 'unknown_ref'
            ? `unknown reference ${err.ref}`
            : err.type === 'duplicate_key'
              ? `duplicate key ${err.key}`
              : err.type === 'invalid_key'
                ? `invalid key at index ${err.index}`
                : err.type === 'invalid_depends_on'
                  ? `invalid dependsOn at index ${err.index}`
                  : err.type).join('; ');
        addMessage(projectId, channelId, 'System',
          `Milestone decomposition failed — invalid task dependencies (${detail}). No tasks created.`, 'system');
        log.warn('Milestone task graph rejected before create', { projectId, campaignId, milestoneId, errors: graph.errors });
        return;
      }
      if (graph.strippedSelf?.length) {
        log.warn('Stripped invalid self-references from milestone task dependencies', {
          projectId, milestoneId, strippedSelf: graph.strippedSelf,
        });
      }

      const createdTasks = [];
      const keyToId = new Map();
       for (const def of graph.order) {
         const title = def.title;
         const description = def.description || title;
         const doneCriteria = def.doneCriteria || null;
         const requireApproval = def.requireApproval === true;
         const dependencies = (def.dependsOn || []).map(key => keyToId.get(key)).filter(Boolean);
         const task = taskManager.createTask(projectId, channelId, {
           title, description, doneCriteria, campaignId, milestoneId, requireApproval, dependencies,
         });
         if (def.key) keyToId.set(def.key, task.id);
         campaignManager.linkTaskToMilestone(projectId, campaignId, milestoneId, task.id);
         createdTasks.push(task);
         if (councilService?.maybeEnqueueResearchAuto) {
           try {
             councilService.maybeEnqueueResearchAuto({ projectId, task, revision: task.revision || 1 });
           } catch (cErr) {
             log.warn('Research-auto Council enqueue skipped', { projectId, taskId: task.id, error: cErr.message });
           }
         }
       }
      if (createdTasks.length > 0) _wakeHooks?.triggerPlanningPass?.(projectId);
      const taskList = createdTasks.map((t, i) => `${i + 1}. ${t.title}`).join('\n');
      addMessage(projectId, channelId, 'System',
        `Milestone **${milestone.title}** decomposed into ${createdTasks.length} tasks:\n${taskList}\n\nTasks entering heartbeat pipeline.`, 'system');
      broadcastToChannel(projectId, channelId, {
        type: 'campaign_milestone_decomposed', campaignId, milestoneId, taskCount: createdTasks.length,
      });
      return createdTasks.length;
    } catch (err) {
      addMessage(projectId, channelId, 'System', `Milestone decomposition error: ${err.message}`, 'system');
      return 0;
    }

    } finally {
      decomposingMilestones.delete(milestoneId);
    }
  }

  /**
   * Verbatim one-shot campaign (A/B parity mode). No LLM is involved in
   * setup: the campaign, its single milestone, and its single task/subtask
   * are created programmatically, and the subtask TEXT IS THE VISION,
   * character-for-character. The dispatch path sends that text to the agent
   * with no wrapping, no turn cap, and an effectively-uncapped timeout —
   * the same method as an outside `claude -p < vision.txt` run. Planning,
   * decomposition, review, and closeout are all skipped: the one-shot IS
   * the campaign.
   */
  async function createVerbatimCampaign(proj, channelId) {
    const projectId = proj.id;
    const vision = stateManager.getProjectVision(projectId);
    if (!vision || !vision.trim()) {
      log.warn('One-shot project has no vision — nothing to dispatch', { projectId });
      return;
    }
    try {
      const campaign = campaignManager.createCampaign(projectId, {
        title: `${proj.name || projectId} — one-shot build`,
        description: 'Verbatim one-shot (A/B parity mode): the project vision is dispatched to a single agent exactly as written. No decomposition, no review, no closeout.',
        doneCriteria: 'The verbatim build subtask completes.',
        contingency: 'If the build fails, the campaign fails. Do not decompose or retry with a different prompt — a one-shot is only meaningful unmodified.',
        type: 'verbatim',
      });
      if (campaign.status === 'queued') {
        campaignManager.updateCampaignStatus(projectId, campaign.id, 'active', 'Verbatim one-shot activates immediately');
      }
      const milestone = campaignManager.addMilestone(projectId, campaign.id, {
        title: 'One-shot build',
        description: 'Single verbatim dispatch of the full project vision.',
        doneCriteria: 'The build subtask completes.',
        order: 1,
      });
      campaignManager.updateMilestoneStatus(projectId, campaign.id, milestone.id, 'active', 'Only milestone');
      const task = taskManager.createTask(projectId, channelId, {
        title: `${proj.name || projectId}: verbatim build`,
        description: 'One-shot dispatch of the project vision, verbatim. The subtask text is the exact prompt the agent receives.',
        doneCriteria: 'Agent reports the build complete.',
        campaignId: campaign.id,
        milestoneId: milestone.id,
      });
      campaignManager.linkTaskToMilestone(projectId, campaign.id, milestone.id, task.id);
      taskManager.addSubtasks(projectId, task.id, [{
        text: vision,
        role: 'developer',
        complexity: 'high',
        meta: { verbatim: true },
      }], 'system');
      // Straight to executing: the subtask is pre-planned by definition.
      taskManager.updateTaskStatus(projectId, task.id, 'executing', 'system', 'Verbatim one-shot: single pre-planned subtask');
      _wakeHooks?.wakeIdleAgents?.({ projectId, roles: ['developer'] });
      addMessage(projectId, channelId, 'System',
        `One-shot campaign created: **${campaign.title}**. The vision will be dispatched verbatim to one agent — no decomposition, no review. Wall-clock is recorded as a result.`, 'system');
      broadcastToChannel(projectId, channelId, { type: 'campaign_created', campaignId: campaign.id });
      log.info('Verbatim one-shot campaign created', { projectId, campaignId: campaign.id, taskId: task.id, visionChars: vision.length });
    } catch (err) {
      log.error('Failed to create verbatim one-shot campaign', { projectId, error: err.message });
    }
  }

  /** Periodic tick — catches edge cases the event-driven triggers miss. */
  async function strategistTick() {
    if (isShuttingDown()) {
      log.debug('Shutdown in progress: skipping strategist tick');
      return;
    }
    if (deps.drainController?.isDraining?.()) {
      log.info('Drain mode: skipping strategist tick — no new tasks or campaigns');
      return;
    }
    if (strategistRunning) return;
    strategistRunning = true;
    try {
      const projects = stateManager.listProjects();
      for (const proj of projects) {
        if (isShuttingDown() || deps.drainController?.isDraining?.()) break;
        if (isProjectHeld(stateManager.getProject?.(proj.id) ?? proj)) continue;
        const maxActive = config.campaigns.maxActiveCampaigns;
        const ownedCampaigns = (list) => list.filter(c => isCampaignOwnerProject(c, proj.id));
        const campaigns = ownedCampaigns(campaignManager.listCampaigns(proj.id, 'active'));
        const channelId = proj.defaultChannel || 'general';

        // Promote queued campaigns up to the per-project cap.
        // Do NOT auto-generate a second campaign from vision — only promote already-queued ones.
        // The second slot absorbs agent capacity during Campaign 1 time-gates (48h/72h shadow runs etc.)
        const awaitingReviewOrApproval = [
          ...ownedCampaigns(campaignManager.listCampaigns(proj.id, 'needs_review')),
          ...ownedCampaigns(campaignManager.listCampaigns(proj.id, 'awaiting_approval')),
        ];
        if (awaitingReviewOrApproval.length > 0) {
          log.info('Project has campaign(s) awaiting operator review/merge — holding new campaign promotion/generation', {
            projectId: proj.id, count: awaitingReviewOrApproval.length,
          });
        } else if (campaigns.length < maxActive) {
          const queued = ownedCampaigns(campaignManager.listCampaigns(proj.id, 'queued'));
          if (queued.length > 0) {
            log.info('Project below active campaign cap — promoting queued campaign', {
              projectId: proj.id, active: campaigns.length, maxActive, queuedCount: queued.length,
            });
            await promoteAndDecompose(proj.id, channelId);
          } else if (campaigns.length === 0 && proj.mode === 'continuous') {
            // A PAUSED campaign blocks generation: the operator parked this
            // project's work deliberately. Without this check, pausing a
            // campaign in a continuous project made the strategist see an
            // empty queue and spawn a fresh replacement campaign — the pause
            // lever was generating MORE work (found live, 2026-08-01).
            const paused = ownedCampaigns(campaignManager.listCampaigns(proj.id, 'paused'));
            if (paused.length > 0) {
              log.info('No active campaigns but a paused campaign exists — honoring operator pause, not generating', { projectId: proj.id, paused: paused.length });
            } else {
              log.info('No active or queued campaigns — generating from vision (continuous mode)', { projectId: proj.id });
              await promoteAndDecompose(proj.id, channelId);
            }
          } else if (campaigns.length === 0 && proj.mode === 'oneshot') {
            // Verbatim one-shot (A/B parity mode): runs exactly ONCE. Any
            // existing campaign — completed, paused, failed — means the shot
            // was fired; never regenerate.
            const anyCampaign = ownedCampaigns(campaignManager.listCampaigns(proj.id));
            if (anyCampaign.length === 0) {
              log.info('One-shot project with no campaign — creating verbatim campaign', { projectId: proj.id });
              await createVerbatimCampaign(proj, channelId);
            }
          } else if (campaigns.length === 0) {
            log.info('No active or queued campaigns — static mode, waiting for manual campaign creation', { projectId: proj.id, mode: proj.mode });
          }
          // If 1 active + 0 queued: don't auto-generate a second — let Campaign 1 finish first.
        }

        // Evaluate all active campaigns owned by this project (skip secondary multi-project replicas).
        // Isolate failures per campaign so one broken campaign cannot skip siblings or later projects.
        for (const campaign of ownedCampaigns(campaignManager.listCampaigns(proj.id, 'active'))) {
          if (isShuttingDown() || deps.drainController?.isDraining?.()) break;
          try {
            await strategistEvaluate(proj.id, campaign.id);
          } catch (err) {
            if (isShuttingDown()) {
              log.info('Suppressing campaign evaluation error during shutdown', {
                projectId: proj.id, campaignId: campaign.id, error: err.message,
              });
              break;
            }
            log.error('Campaign evaluation error', {
              projectId: proj.id, campaignId: campaign.id, error: err.message,
            });
          }
        }

        // Resume approved cycling (evergreen) campaigns owned by this project
        const allCampaigns = ownedCampaigns(campaignManager.listCampaigns(proj.id));
        const cyclingCampaigns = allCampaigns.filter(c => c.status === 'cycling');
        for (const campaign of cyclingCampaigns) {
          if (!campaign.cycleApproved) continue;

          // Busywork detection: if 2+ consecutive cycles produced zero learnings, auto-pause
          const cycleHistory = campaign.cycleHistory || [];
          if (cycleHistory.length >= 2) {
            const lastTwoCycles = cycleHistory.slice(-2);
            const hasLearnings = lastTwoCycles.some(cycle => {
              const since = new Date(cycle.completedAt);
              since.setTime(since.getTime() - 7 * 24 * 60 * 60 * 1000); // look back 1 week from cycle end
              const entries = learningsManager?.query(proj.id, { campaignId: campaign.id }) || [];
              const recentEntries = entries.filter(e => new Date(e.timestamp) >= since);
              return recentEntries.length > 0;
            });
            if (!hasLearnings) {
              log.warn('Evergreen campaign staleness detected — auto-pausing', {
                projectId: proj.id, campaignId: campaign.id, cycleCount: campaign.cycleCount,
              });
              campaignManager.updateCampaignStatus(proj.id, campaign.id, 'paused',
                'Auto-paused: 2 consecutive cycles with zero learnings (busywork prevention)');
              addMessage(proj.id, channelId, 'System',
                `Evergreen campaign **${campaign.title}** auto-paused after ${campaign.cycleCount} cycles: no learnings in last 2 cycles. Resume manually if needed.`, 'system');
              continue;
            }
          }

          // Check active slot availability (cycling does NOT count as active)
          const activeCampaigns = ownedCampaigns(campaignManager.listCampaigns(proj.id, 'active'));
          if (activeCampaigns.length >= maxActive) {
            log.debug('Cycling campaign approved but active cap reached — deferring', {
              projectId: proj.id, campaignId: campaign.id, active: activeCampaigns.length, maxActive,
            });
            continue;
          }

          log.info('Resuming approved evergreen campaign', {
            projectId: proj.id, campaignId: campaign.id, cycleCount: campaign.cycleCount,
          });
          campaignManager.updateCampaignStatus(proj.id, campaign.id, 'active',
            `Cycle ${campaign.cycleCount + 1} approved by operator`);
          addMessage(proj.id, channelId, 'System',
            `Evergreen campaign **${campaign.title}** starting cycle ${(campaign.cycleCount || 0) + 1}...`, 'system');
          await strategistDecomposeCampaign(proj.id, campaign.id);
        }

        maybeSweepFailedBacklog(proj.id);
      }

      // Retry count decay: when agents recover, give exhausted milestones another chance
      if (milestoneRetryCounts.size > 0 && isAnyAgentAvailable()) {
        const maxRetries = config.campaigns.maxAutoRetries;
        for (const [msId, count] of milestoneRetryCounts) {
          if (count >= maxRetries) {
            milestoneRetryCounts.set(msId, Math.max(0, count - 1));
            log.info('Retry count decayed (agents recovered)', { milestoneId: msId, newCount: count - 1 });
          }
        }
      }
    } catch (err) {
      if (isShuttingDown()) {
        log.info('Suppressing strategist tick error during shutdown', { error: err.message });
      } else {
        log.error('Periodic tick error', { error: err.message });
      }
    } finally {
      strategistRunning = false;
    }
  }

  /** Generate an initial project vision when none exists. */
  async function generateProjectVision(projectId) {
    const channelId = 'general';
    const project = stateManager.getProject(projectId);
    const prompt = [
      'You are the project architect. This project has no vision statement yet.',
      'A vision guides all campaigns, task decomposition, and strategic reviews.',
      '',
      `Project: ${project?.displayName || projectId}`,
      `Working directory: ${project?.projectDir || 'unknown'}`,
      '',
      'Examine the project — read the codebase, docs, README, config — and write',
      'a vision statement (2-5 sentences) that captures:',
      '- What this project actually IS today',
      '- What it\'s becoming / where it\'s heading',
      '- The core principle or philosophy driving it',
      '',
      'Be grounded in reality, not aspirational fluff. Reference actual capabilities.',
      '',
      'Return the vision inside a code block exactly like this:',
      '',
      '```vision',
      '<your vision statement>',
      '```',
    ].join('\n');

    const sendResult = await sendWithArchitectFallback({
      projectId,
      channelId,
      phaseLabel: 'vision generation',
      prompt,
      noArchitectMessage: `Cannot generate vision — no architect agent available.`,
    });
    if (!sendResult || isProjectHeld(stateManager.getProject?.(projectId))) {
      log.warn('Cannot generate vision — no architect available or fallback chain exhausted', { projectId });
      return null;
    }
    const { architect, response: _resp } = sendResult;
    // Architect fallback (e.g. rate-limit path) can yield a non-string
    // response; coerce so downstream .match() degrades gracefully instead
    // of crashing campaign/vision generation.
    const response = responseText(_resp);
    addMessage(projectId, channelId, 'System',
      `No project vision set. ${architect.name} is generating one from the codebase...`, 'system');

    try {
      const visionMatch = response.match(/```vision\s*\n([\s\S]*?)```/);
      if (visionMatch) {
        const vision = visionMatch[1].trim();
        stateManager.setProjectVision(projectId, vision, { source: 'generated' });
        addMessage(projectId, channelId, 'System',
          `**Project vision established** (generated by ${architect.name}):\n\n> ${vision}`, 'system');
        broadcastToChannel(projectId, channelId, {
          type: 'vision_updated', projectId, vision, source: 'generated',
        });
        log.info('Project vision generated', { projectId, architect: architect.name });
        return vision;
      }
      log.warn('Vision generation returned no structured output', { projectId });
      return null;
    } catch (err) {
      log.warn('Vision generation failed', { projectId, error: err.message });
      addMessage(projectId, channelId, 'System',
        `Vision generation failed: ${err.message}. Set one manually with \`/project vision <text>\`.`, 'system');
      return null;
    }
  }

  /** Decompose a new campaign into milestones via the architect agent. */
  async function strategistDecomposeCampaign(projectId, campaignId) {
    if (isProjectHeld(stateManager.getProject?.(projectId))) return;
    if (decomposingCampaigns.has(campaignId)) {
      log.debug('Campaign decomposition already in progress, skipping', { campaignId });
      return;
    }
    const campaign = campaignManager.getCampaign(projectId, campaignId);
    if (!campaign || campaign.status !== 'active') return;
    if (!isCampaignOwnerProject(campaign, projectId)) {
      log.debug('Skipping campaign decomposition on secondary multi-project replica', {
        projectId, ownerProjectId: resolvePrimaryProjectId(campaign, projectId), campaignId,
      });
      return;
    }
    decomposingCampaigns.add(campaignId);
    try {
    const channelId = 'general';

    // Ensure project has a vision — generate one if missing
    let vision = stateManager.getProjectVision(projectId);
    if (!vision) {
      vision = await generateProjectVision(projectId);
    }

    const ragContext = await queryRAG(projectId, `${campaign.title} ${campaign.description || ''}`);
    if (isProjectHeld(stateManager.getProject?.(projectId))) return;
    const postRagCampaign = campaignManager.getCampaign(projectId, campaignId);
    if (!postRagCampaign || postRagCampaign.status !== 'active') {
      log.info('Skipping campaign decomposition — campaign is no longer active after RAG await', {
        projectId, campaignId, status: postRagCampaign?.status || 'missing',
      });
      return;
    }
    const learningsCtx = learningsManager ? learningsManager.buildDecompositionContext(projectId) : '';

    // Cycle context for evergreen campaigns
    const campaignType = campaign.type || 'standard';
    const outputMode = campaign.outputMode || 'implementation';
    const cycleCtx = campaignType === 'evergreen' && campaign.cycleHistory?.length > 0
      ? '=== PREVIOUS CYCLES ===\n' + campaign.cycleHistory.map(c =>
          `Cycle ${c.cycle} (${c.completedAt}): ${c.summary}`
        ).join('\n') + '\n'
      : '';

    // Branch opening instructions based on outputMode
    const openingInstructions = outputMode === 'research'
      ? [
          'You are the project architect. Decompose this research campaign into investigation milestones.',
          'Output is analysis and findings, NOT code. Each milestone investigates a specific angle.',
          'Subtask roles should be "researcher". Each subtask is a specific research question.',
          'Findings must include cited evidence and confidence levels.',
        ]
      : [
          'You are the project architect. Decompose this campaign goal into milestones.',
          'Each milestone is a major deliverable that contains multiple tasks.',
          'Include clear success criteria and contingency plans for each milestone.',
        ];

    // Evergreen-specific guidelines
    const evergreenGuidelines = campaignType === 'evergreen'
      ? [
          '',
          'EVERGREEN CAMPAIGN GUIDELINES:',
          '- Focus on what is NEW this cycle — do not repeat milestones from previous cycles',
          '- If previous cycles found nothing novel, reduce milestone count (minimum 1)',
          '- Build on findings from previous cycles rather than starting fresh',
          '- Each cycle should deepen understanding or explore new angles',
        ]
      : [];

    // Pre-campaign alignment gate for projects opting into strictEngineering
    const strictProjCfg = stateManager.getProject(projectId);
    if (strictProjCfg?.strictEngineering === true) {
      const missing = [];
      if (!campaign.doneCriteria || !String(campaign.doneCriteria).trim()) missing.push('campaign.doneCriteria');
      if (!strictProjCfg.verifyCmd || !String(strictProjCfg.verifyCmd).trim()) missing.push('project.verifyCmd');
      if (missing.length > 0) {
        log.warn('strictEngineering campaign blocked — missing alignment prerequisites', { projectId, campaignId, missing });
        campaignManager.updateCampaignStatus(projectId, campaignId, 'needs_review',
          `strictEngineering gate: missing ${missing.join(', ')}`);
        addMessage(projectId, channelId, 'System',
          `[strictEngineering] Blocked decomposition of "${campaign.title}" (parked in needs_review) — missing: ${missing.join(', ')}.`,
          'system');
        return;
      }
    }

    // Big-picture alignment instruction
    const bigPictureInstruction = [
      '',
      'CRITICAL — BIG-PICTURE ALIGNMENT:',
      '- Before decomposing, step back and consider the FULL campaign scope.',
      '- Each milestone must serve the campaign\'s overall goal, not just one sub-domain.',
      '- If the campaign covers multiple areas (e.g. "strategy overhaul" covering signals, risk, execution),',
      '  ensure milestones span ALL areas — do not tunnel-vision on one area.',
      '- Ask yourself: "Does this set of milestones cover the full breadth of the campaign goal?"',
      '',
      'RIGHT-SIZING — match engineering ceremony to the VISION\'s own scale and tone:',
      '- A small or playful project (a single-file game, a static site, a one-page dashboard)',
      '  gets BUILD-FIRST milestones: working software early, polish after.',
      '- Do NOT create specification/contract/schema/versioning milestones unless the vision',
      '  itself calls for them. Specs are a means, not a deliverable, for small projects.',
      '  (A retro homepage does not need "Durable and Concurrent Storage" — the vision said',
      '  a JSON file and a tiny file-server.)',
      '- Enterprise ceremony (observability, audit, recovery, RFC-grade contracts) belongs',
      '  ONLY in projects whose vision asks for production-grade software.',
    ];

    const prompt = [
      ...openingInstructions,
      '',
      vision ? `=== PROJECT VISION ===\n${vision}\n` : '',
      ragContext ? `=== RELEVANT PROJECT HISTORY ===\n${ragContext}\n` : '',
      learningsCtx || '',
      cycleCtx || '',
      `Campaign: ${campaign.title}`,
      campaign.description !== campaign.title ? `Description: ${campaign.description}` : '',
      campaign.doneCriteria ? `Success criteria: ${campaign.doneCriteria}` : '',
      campaign.contingency ? `Campaign contingency: ${campaign.contingency}` : '',
      campaignType !== 'standard' ? `Type: ${campaignType}` : '',
      outputMode !== 'implementation' ? `Output mode: ${outputMode}` : '',
      '',
      'Return a JSON array of milestones with ordering and dependencies:',
      '[{ "title": "...", "description": "...", "doneCriteria": "...", "contingency": "...", "blockedBy": [], "order": 1, "requireApproval": false }]',
      '',
      'Guidelines:',
      '- Milestone COUNT scales with the vision: 3-7 for substantial multi-part visions;',
      '  a small single-deliverable vision (a game, a page, a script — something the',
      '  community one-shots) gets 2-3 AT MOST: build it, exercise/verify it, polish.',
      '  Do not stretch a one-sitting build into a week of milestones — these prompts',
      '  are meant to be REPRODUCED, and reproduction includes the pace.',
      '- Order them logically (order field = execution priority)',
      '- DO NOT default to a linear waterfall chain (never chain 1 -> 2 -> 3 just because of order); leave independent milestones unblocked with blockedBy: []',
      '- Only emit blockedBy edges for genuine code, file, or data dependencies where a milestone literally cannot begin without the artifact, data, or live system produced by a prior milestone',
      '  Examples that REQUIRE blockedBy: "Deploy service" needs "Build service"; "Run live validation" needs "Deploy to staging"; a UI wiring task editing the same new API contract file',
      '  Examples that do NOT need blockedBy: "Write tests" alongside "Write feature"; dashboard work alongside background validation; independent modules or strategy tracks',
      '- A time-gated milestone (e.g. "run shadow validation for Xh") should NEVER block unrelated work — run it in parallel',
      '- Use blockedBy to express dependencies (reference titles of earlier milestones)',
      '- Include a contingency plan for each: what to do if it fails or gets blocked',
      '- Keep milestones concrete and measurable',
      '- APPROVAL GATES: Default to requireApproval: false. Only set true when',
      '  the milestone matches ONE of these specific patterns:',
      '  * Production deployments to live infrastructure',
      '  * Data migrations that mutate existing operator data',
      '  * Schema changes or breaking API modifications',
      '  * Security-critical changes (auth, permissions, encryption)',
      '  * High-risk operations that could cause data loss or service disruption',
      '',
      '  Design, specification, documentation, evaluation, and discovery',
      '  milestones do NOT need approval gates — agents can produce output',
      '  for the operator to review post-hoc. The operator already reviews',
      '  the full campaign closeout. Per-milestone gates are for halting',
      '  WHEN A WRONG STEP WOULD BE DESTRUCTIVE, not for routine sign-off.',
      '',
      '  If unsure, prefer false. The operator can pause the campaign',
      '  manually if they want to intervene.',
      ...evergreenGuidelines,
      ...bigPictureInstruction,
      '',
      'JSON array only, no other text.',
    ].filter(Boolean).join('\n');

    const sendResult = await sendWithArchitectFallback({
      projectId,
      channelId,
      phaseLabel: 'campaign decomposition',
      prompt,
      noArchitectMessage: `Cannot decompose campaign — no architect agent available.`,
      responseValidator: (response) => {
        const parsed = parseStructuredJson(response, 'array');
        if (!parsed.ok) return { ok: false, reason: parsed.reason || 'invalid_json', parsed };
        if (!Array.isArray(parsed.value) || parsed.value.length === 0) return { ok: false, reason: 'empty_array', parsed };
        return { ok: true, parsed };
      },
      onValidationExhausted: ({ response, validation }) => {
        const parsed = validation?.parsed;
        if (parsed && !parsed.ok && parsed.reason === 'not_found') {
          addMessage(projectId, channelId, 'System',
            `Campaign decomposition failed — no structured output.\nResponse: ${String(response).substring(0, 300)}`, 'system');
          return;
        }
        if (validation?.reason === 'empty_array') {
          addMessage(projectId, channelId, 'System', `Campaign decomposition failed — empty milestone list.`, 'system');
          return;
        }
        addMessage(projectId, channelId, 'System', `Campaign decomposition failed — invalid JSON.`, 'system');
      },
    });
    if (!sendResult || isProjectHeld(stateManager.getProject?.(projectId))) return;
    const postSendCampaign = campaignManager.getCampaign(projectId, campaignId);
    if (!postSendCampaign || postSendCampaign.status !== 'active') {
      log.info('Skipping milestone creation — campaign is no longer active after decomposition await', {
        projectId, campaignId, status: postSendCampaign?.status || 'missing',
      });
      return;
    }
    const { architect } = sendResult;

      let msDefs = sendResult.validated.parsed.value;
      // Deduplicate by title (LLMs sometimes return duplicate sets)
      const seenTitles = new Set();
      msDefs = msDefs.filter(def => {
        const t = (typeof def === 'string' ? def : def.title)?.toLowerCase();
        if (!t || seenTitles.has(t)) return false;
        seenTitles.add(t);
        return true;
      });

      const maxMs = config.campaigns.maxMilestonesPerCampaign;
      if (msDefs.length > maxMs) msDefs.length = maxMs;

      // Skip if campaign is no longer active or already has milestones (prevents duplicate creation on re-run)
      const existing = campaignManager.getCampaign(projectId, campaignId);
      if (!existing || existing.status !== 'active') {
        log.info('Skipping milestone creation — campaign is no longer active', { projectId, campaignId, status: existing?.status || 'missing' });
        return;
      }
      if (existing?.milestones?.length > 0) {
        log.info('Campaign already has milestones, skipping creation', { projectId, campaignId, count: existing.milestones.length });
        return;
      }

      // Create milestones — resolve blockedBy from titles to IDs
       const titleToId = new Map();
       const createdMs = [];
       for (let i = 0; i < msDefs.length; i++) {
         const def = msDefs[i];
         const title = typeof def === 'string' ? def : def.title;
         const description = typeof def === 'string' ? def : (def.description || def.title);
         const doneCriteria = typeof def === 'string' ? null : (def.doneCriteria || null);
         const contingency = typeof def === 'string' ? null : (def.contingency || null);
         const rawBlockedBy = (typeof def === 'object' && Array.isArray(def.blockedBy)) ? def.blockedBy : [];
         const blockedBy = rawBlockedBy
           .map(ref => titleToId.get(ref) || titleToId.get(ref.toLowerCase()))
           .filter(Boolean);
         const requireApproval = typeof def === 'object' && def.requireApproval === true;
         const ms = campaignManager.addMilestone(projectId, campaignId, {
           title, description, doneCriteria, contingency, blockedBy,
           order: typeof def === 'object' && def.order != null ? def.order : i + 1,
           requireApproval,
         });
         titleToId.set(title, ms.id);
         titleToId.set(title.toLowerCase(), ms.id);
         createdMs.push(ms);
       }

      const msDisplay = createdMs.map((m, i) => {
         let line = `${i + 1}. ${m.title}`;
         if (m.doneCriteria) line += `\n   Done when: ${m.doneCriteria}`;
         if (m.contingency) line += `\n   If blocked: ${m.contingency}`;
         if (m.requireApproval) line += `\n   ⚠️ Requires operator approval before execution`;
         return line;
       }).join('\n');
      addMessage(projectId, channelId, 'System',
        `Campaign **${campaign.title}** decomposed into ${createdMs.length} milestones:\n${msDisplay}`, 'system');

      // Re-check campaign status before activating newly created milestones
      const preActivate = campaignManager.getCampaign(projectId, campaignId);
      if (!preActivate || preActivate.status !== 'active' || isProjectHeld(stateManager.getProject?.(projectId))) {
        log.info('Skipping milestone activation — campaign is no longer active after milestone creation', {
          projectId, campaignId, status: preActivate?.status || 'missing',
        });
        return;
      }

      // Activate unblocked milestones up to maxParallelMilestones and decompose them concurrently
      await activateUnblockedMilestones(projectId, campaignId, {
        channelId,
        reason: 'Unblocked milestone after campaign decomposition',
        context: 'post-decomposition',
        announcePrefix: false,
        deferMessage: (c, nextMs, skipReason) =>
          `Campaign **${campaign.title}** decomposed but is outside its configured time window. Deferring first milestone "**${nextMs.title}**". Reason: ${skipReason}`,
      });
    } catch (err) {
      addMessage(projectId, channelId, 'System', `Campaign decomposition error: ${err.message}`, 'system');
      log.error('Campaign decomposition failed', { projectId, campaignId, error: err.message });
    } finally {
      decomposingCampaigns.delete(campaignId);
    }
  }

  /** Strategic closeout — two-step pipeline: research → synthesis on campaign completion. */
  async function strategistCloseout(projectId, campaignId) {
    const campaign = campaignManager.getCampaign(projectId, campaignId);
    if (!campaign) return;
    if (!isCampaignOwnerProject(campaign, projectId)) {
      log.debug('Skipping campaign closeout on secondary multi-project replica', {
        projectId, ownerProjectId: resolvePrimaryProjectId(campaign, projectId), campaignId,
      });
      return;
    }
    const channelId = 'general';
    const vision = stateManager.getProjectVision(projectId);

    // Compile campaign stats
    const totalMilestones = campaign.milestones.length;
    const completedMs = campaign.milestones.filter(m => m.status === 'completed');
    const failedMs = campaign.milestones.filter(m => m.status === 'failed');
    const skippedMs = campaign.milestones.filter(m => m.status === 'skipped');
    const allTaskIds = campaign.milestones.flatMap(m => m.tasks);
    let totalTasks = 0, doneTasks = 0, failedTasks = 0;
    for (const taskId of allTaskIds) {
      const task = taskManager.getTask(projectId, taskId);
      if (!task) continue;
      totalTasks++;
      if (task.status === 'done') doneTasks++;
      else if (task.status === 'failed') failedTasks++;
    }
    const startDate = campaign.createdAt?.split('T')[0] || 'unknown';
    const endDate = campaign.completedAt?.split('T')[0] || new Date().toISOString().split('T')[0];

    const milestoneReport = campaign.milestones
      .sort((a, b) => a.order - b.order)
      .map(m => `- ${m.title} [${m.status}]: ${m.doneCriteria || m.description || 'no criteria'}`)
      .join('\n');

    const campaignContext = [
      '=== COMPLETED CAMPAIGN ===',
      `Title: ${campaign.title}`,
      `Goal: ${campaign.doneCriteria || campaign.description}`,
      `Duration: ${startDate} → ${endDate}`,
      `Milestones: ${completedMs.length} completed, ${failedMs.length} failed, ${skippedMs.length} skipped (${totalMilestones} total)`,
      `Tasks: ${doneTasks} done, ${failedTasks} failed (${totalTasks} total)`,
      '',
      'Milestones:',
      milestoneReport,
    ].join('\n');

    addMessage(projectId, channelId, 'System',
      `Campaign **${campaign.title}** completed (${completedMs.length}/${totalMilestones} milestones, ${doneTasks}/${totalTasks} tasks). Starting strategic review...`, 'system');

    // ─── Step 1: Research (researcher role, then active rank excluding governor) ───
    const researcher = selectCloseoutResearcher(
      agents,
      stateManager.getEffectiveAgentPriority?.(projectId) ?? null,
    );

    let researchReport = '';
    if (researcher) {
      const researchPrompt = [
        'A campaign has just been completed. Your job is to research and report facts',
        'that will inform a strategic review. Do NOT make recommendations — just gather information.',
        '',
        campaignContext,
        '',
        vision ? `=== PROJECT VISION ===\n${vision}\n` : '',
        'Research and report on:',
        '',
        '1. **Current product state** — What does this project actually do right now?',
        '   Read the codebase, docs, and config to describe the product as it exists today.',
        '',
        '2. **What shipped vs what was planned** — Compare what the campaign set out to do',
        '   against what actually got built. Note any gaps, partial implementations, or scope changes.',
        '',
        '3. **Landscape context** — What do comparable tools or projects in THIS product\'s',
        '   domain offer that it does or doesn\'t? Name real comparables based on what the',
        '   product actually is (read the vision and codebase first). Note emerging patterns',
        '   in that domain and gaps relative to them.',
        '',
        '4. **What changed during the campaign** — Did any assumptions shift? Did',
        '   dependencies or external constraints change?',
        '',
        '5. **Readiness gaps** — What stands between the product as it exists and the',
        '   quality bar its own vision sets? Scale this to the vision: a playful',
        '   single-file project is judged on fun and correctness, not enterprise ops.',
        '',
        '6. **Scope blind spots** — Look at the project vision and what has actually been built.',
        '   Are there major areas the vision calls for that the project has NOT explored at all?',
        '   List any significant opportunities, integrations, or market/use-case categories that:',
        '   - Exist in the codebase as dead code, skeletons, or research docs but were never activated',
        '   - Are called out in the vision or strategy docs but have zero active implementation',
        '   - Have been repeatedly deferred across multiple campaigns in favor of deepening existing work',
        '   Be specific: name the files, docs, or features. This is a tunnel-vision check, not a wishlist.',
        '',
        'Be factual and specific. Reference actual files, features, and capabilities.',
        'This research will feed into the architect\'s strategic synthesis.',
      ].filter(Boolean).join('\n');

      try {
        const researcherProvider = researcher.provider || getAgentId(researcher) || 'unknown';
        const researcherPace = _paceGate ? _paceGate.isPaceAllowed(researcherProvider, researcher.model, { agent: researcher }) : { allowed: true };
        if (stateManager.isProjectAdmittedForAutonomousWork?.(projectId, Date.now(), quotaKeyForAgent(researcher)) === false) researcherPace.allowed = false;
        if (!researcherPace.allowed) {
          log.info('Closeout research skipped due to pace cap', {
            projectId, campaignId, researcher: researcher.name, provider: researcherProvider,
            used: researcherPace.used, max: researcherPace.max, window: researcherPace.blockedWindow,
          });
          researchReport = '';
        } else if (!tryAcquireProviderSlot(researcherProvider, researcher)) {
          log.info('Closeout research skipped due provider concurrency cap', {
            projectId, campaignId, researcher: researcher.name, provider: researcherProvider,
          });
          addMessage(projectId, channelId, 'System',
            `Research phase delayed/skipped — ${researcher.name} provider is busy. Proceeding with architect synthesis.`,
            'system');
          researchReport = '';
        } else {
        if (_paceGate) _paceGate.recordPaceDispatch(researcherProvider, researcher.model, researcher);
        addMessage(projectId, channelId, 'System',
          `Research phase: ${researcher.name} analyzing product state and landscape...`, 'system');
        const rawResearchReport = await sendPlanner(researcher, researchPrompt, projectId);
        if (!isRateLimitResponse(String(rawResearchReport?.text ?? rawResearchReport), { rateLimitRe: RATE_LIMIT_RE })) recordProviderTurn(stateManager, researcher, rawResearchReport);
        // Normalize ResponseObject → string before researchReport feeds the
        // subsequent architect prompt (it gets concatenated into the next
        // dispatch's context). [object Object] in the architect's prompt
        // would silently degrade campaign decomposition for descriptor-backed
        // researchers.
        researchReport = typeof rawResearchReport === 'string' ? rawResearchReport
          : (rawResearchReport?.text != null ? String(rawResearchReport.text) : String(rawResearchReport ?? ''));
        if (handleStrategistRateLimit(researcher, researchReport, projectId, channelId, 'closeout research')) {
          researchReport = '';
        }
        log.info('Closeout research completed', { projectId, campaignId, researcher: researcher.name });
          releaseProviderSlot(researcherProvider, researcher);
        }
      } catch (err) {
        try {
          const researcherProvider = researcher.provider || getAgentId(researcher) || 'unknown';
          releaseProviderSlot(researcherProvider, researcher);
        } catch {}
        if (handleStrategistRateLimit(researcher, err.message, projectId, channelId, 'closeout research')) {
          researchReport = '';
          // Continue without research; synthesis can still proceed with fallback architect.
        } else {
          log.warn('Closeout research failed, continuing without', { error: err.message });
          addMessage(projectId, channelId, 'System',
            `Research phase skipped (${researcher.name}: ${err.message}). Proceeding with architect synthesis.`, 'system');
        }
      }
    }

    // ─── Step 2: Strategic synthesis (best available architect) ───
    const ragContext = await queryRAG(projectId, `${campaign.title} closeout strategic review`);

    const synthesisPrompt = [
      'You are the project architect. A campaign has just been completed.',
      'Based on the campaign results' + (researchReport ? ' and the research report below' : '') + ',',
      'provide a strategic review that captures what was learned.',
      '',
      'This is NOT a feature wishlist. Focus on what the campaign taught us',
      'and where the product naturally needs to go next. Continuous improvement',
      'should emerge from iteration, not from adding things just to add them.',
      '',
      campaignContext,
      '',
      vision ? `=== PROJECT VISION ===\n${vision}\n` : '',
      researchReport ? `=== RESEARCH REPORT ===\n${researchReport}\n` : '',
      ragContext ? `=== RELEVANT PROJECT HISTORY ===\n${ragContext}\n` : '',
      'Answer these four questions (2-4 sentences each, grounded in specifics):',
      '',
      '1. **What\'s next?** — Based on what we learned, what is the natural next step?',
      '   What emerged from this campaign that needs attention?',
      '',
      '2. **What is our product missing?** — Not a wishlist, but genuine gaps that',
      '   became apparent through building and using the product.',
      '',
      '3. **Have we met our vision?** — ' + (vision
        ? 'How far did this campaign move us toward the vision? What\'s real vs aspirational?'
        : 'What did this campaign actually achieve? Where does the product stand now?'),
      '',
      '4. **What do we need for our vision?** — ' + (vision
        ? 'What\'s the honest gap between where we are and the vision? What\'s blocking it?'
        : 'What would it take to make this product genuinely useful and complete?'),
      '',
      '4a. **Vision drift check** — Compare what the project actually does today to what the vision says it should do.',
      '    Has the project narrowed its scope relative to the vision? Are there areas the vision explicitly covers',
      '    that have received zero attention? Name them. If the project has drifted into a narrow sub-problem',
      '    while the vision calls for something broader, say so plainly. This is the tunnel-vision check.',
      '    IMPORTANT: The updated vision in step 5 must reflect the FULL intended scope, not just what has been built.',
      '',
      'Be honest, not optimistic. If something shipped but isn\'t battle-tested, say so.',
      'If something is genuinely done, acknowledge it. Reference concrete capabilities.',
      '',
      '5. **Vision refinement** — Based on everything above, write an updated project vision.',
      '   This replaces the current vision. It should be 2-5 sentences that capture where this',
      '   project is now and where it\'s heading. Sharpen what\'s real, drop what\'s aspirational',
      '   but unearned, add what emerged from this campaign. If there\'s no existing vision,',
      '   write one from scratch based on what the project actually is today.',
      '',
      'Format the first four answers as markdown with the numbered headers above.',
      'Then add a final section exactly like this:',
      '',
      '```vision',
      '<the updated project vision text, 2-5 sentences>',
      '```',
      '',
      '6. **Next campaign** — You MUST define the next campaign. Continuous improvement never stops.',
      '   The product is always evolving. Consider ALL of the following, not just what emerged from this campaign:',
      '   - What emerged from this campaign that needs follow-up?',
      '   - What does the VISION call for that has NOT been built yet? (scope blind spots from 4a)',
      '   - Has the project been deepening a narrow area for multiple campaigns? If so, the next campaign',
      '     should BROADEN scope — explore an untouched area rather than adding more depth to what exists.',
      '   - Dead code, research docs, and skeleton implementations that were never activated — are any worth pursuing?',
      '   - What do competing tools (n8n, CrewAI, AutoGen, LangGraph, OpenClaw) do that we don\'t?',
      '   - UX polish, reliability hardening, developer experience improvements',
      '   - Our unique advantages: subscription-based CLI auth (flat rate), cross-terminal agent communication,',
      '     multi-ecosystem orchestration (Claude + Codex + Gemini + local inference). How do we push these further?',
      '   - Operator experience: can the operator see what\'s happening? Can they steer effectively?',
      '',
      '   This is REQUIRED. Output exactly this format:',
      '',
      '```campaign',
      '{ "title": "...", "description": "...", "doneCriteria": "...", "priority": "medium" }',
      '```',
    ].filter(Boolean).join('\n');

    const synthesisResult = await sendWithArchitectFallback({
      projectId,
      channelId,
      phaseLabel: 'campaign closeout synthesis',
      prompt: synthesisPrompt,
      noArchitectMessage: `Campaign completed but no architect available for strategic review.`,
    });
    if (!synthesisResult) return;
    const { architect, response: _resp } = synthesisResult;
    // Coerce: fallback paths may return a non-string response.
    const response = responseText(_resp);

    try {
      addMessage(projectId, channelId, 'System',
        `Synthesis phase: ${architect.name} generating strategic review...`, 'system');

      // Store the LLM-generated markdown in closeoutMarkdown (separate from structured closeoutSummary)
      const campaign = campaignManager.getCampaign(projectId, campaignId);
      campaignManager._saveWithRetry(projectId, (d) => {
        const c = d.campaigns.find(x => x.id === campaignId);
        if (c) {
          c.closeoutMarkdown = response;
          c.updatedAt = new Date().toISOString();
        }
        return d;
      });
      addMessage(projectId, channelId, 'System',
        `**Strategic Review — ${campaign.title}**\n\n${response}`, 'system');
      broadcastToChannel(projectId, channelId, {
        type: 'campaign_closeout', campaignId, summary: response,
      });

      // ─── Step 3: Vision refinement — extract and apply ───
      const visionMatch = response.match(/```vision\s*\n([\s\S]*?)```/);
      if (visionMatch) {
        const newVision = visionMatch[1].trim();
        const previousVision = stateManager.getProjectVision(projectId);
        if (newVision && newVision !== previousVision) {
          stateManager.setProjectVision(projectId, newVision, { source: 'closeout', campaignId });
          addMessage(projectId, channelId, 'System',
            `**Project vision updated** (refined by ${architect.name} after campaign closeout):\n\n> ${newVision}`, 'system');
          broadcastToChannel(projectId, channelId, {
            type: 'vision_updated', projectId, vision: newVision, source: 'closeout', campaignId,
          });
          log.info('Vision refined by closeout', { projectId, campaignId, architect: architect.name });
        }
      }

      // ─── Step 4: Auto-generate next campaign ───
      try {
        const campaignMatch = response.match(/```campaign\s*\n([\s\S]*?)```/);
        if (campaignMatch) {
          const def = JSON.parse(campaignMatch[1].trim());
          if (def.title) {
            const newCampaign = campaignManager.createCampaign(projectId, {
              title: def.title,
              description: def.description || def.title,
              doneCriteria: def.doneCriteria || undefined,
              priority: def.priority || 'medium',
            });
            addMessage(projectId, channelId, 'System',
              `Auto-generated next campaign: **${def.title}**`, 'system');
            log.info('Next campaign auto-generated from closeout', { projectId, campaignId: newCampaign.id, title: def.title });
          }
        } else {
          log.warn('Closeout did not produce a campaign block', { projectId, campaignId });
        }
      } catch (campErr) {
        log.warn('Auto-campaign generation failed (non-fatal)', { projectId, campaignId, error: campErr.message });
      }

      log.info('Campaign closeout completed', { projectId, campaignId, title: campaign.title });
    } catch (err) {
      if (isShuttingDown()) {
        log.info('Suppressing campaign closeout error during shutdown', { projectId, campaignId, error: err.message });
        return;
      }
      log.error('Campaign closeout failed', { projectId, campaignId, error: err.message });
      addMessage(projectId, channelId, 'System',
        `Campaign completed but strategic review failed: ${err.message}\n\nUse \`/campaign show ${campaignId}\` to see final state.`, 'system');
    }
  }

  /** Inject a new idea into a campaign — architect evaluates impact. */
  async function strategistInject(projectId, campaignId, idea) {
    const campaign = campaignManager.getCampaign(projectId, campaignId);
    if (!campaign) return;
    const channelId = 'general';
    const msDescriptions = campaign.milestones.map(m =>
      `- ${m.title} [${m.status}]${m.doneCriteria ? `: ${m.doneCriteria}` : ''}`
    ).join('\n');

    const prompt = [
      'You are the project architect. A new requirement has been injected into an active campaign.',
      'Evaluate the impact and recommend changes.',
      '',
      `Campaign: ${campaign.title}`,
      `Goal: ${campaign.doneCriteria || campaign.description}`,
      '',
      'Current milestones:',
      msDescriptions,
      '',
      `NEW REQUIREMENT: ${idea}`,
      '',
      'Evaluate:',
      '1. Does this require a NEW milestone? If so, provide its definition.',
      '2. Does this MODIFY an existing milestone? If so, which one and how?',
      '3. Does this change priority/ordering?',
      '',
      'Respond with a JSON object:',
      '{ "action": "add_milestone" | "modify_existing" | "reprioritize" | "no_change",',
      '  "milestone": { "title": "...", "description": "...", "doneCriteria": "...", "contingency": "...", "order": N } | null,',
      '  "modifyMilestoneTitle": "..." | null,',
      '  "summary": "brief explanation" }',
      '',
      'JSON only, no other text.',
    ].join('\n');

    const sendResult = await sendWithArchitectFallback({
      projectId,
      channelId,
      phaseLabel: 'idea evaluation',
      prompt,
      noArchitectMessage: `Cannot evaluate idea — no architect agent available.`,
    });
    if (!sendResult || isProjectHeld(stateManager.getProject?.(projectId))) return;
    const { architect, response: _resp } = sendResult;
    // Coerce: fallback paths may return a non-string response.
    const response = responseText(_resp);

    try {
      const parsed = parseStructuredJson(response, 'object');
      if (!parsed.ok && parsed.reason === 'not_found') {
        addMessage(projectId, channelId, 'System',
          `Idea evaluation — architect response (non-structured):\n${response.substring(0, 500)}`, 'system');
        return;
      }
      if (!parsed.ok) {
        addMessage(projectId, channelId, 'System',
          `Idea evaluation — could not parse structured response. Raw:\n${response.substring(0, 500)}`, 'system');
        return;
      }
      let result = parsed.value;

      if (result.action === 'add_milestone' && result.milestone) {
         const existingMs = campaign.milestones;
         const order = result.milestone.order || (existingMs.length > 0 ? Math.max(...existingMs.map(m => m.order)) + 1 : 1);
         const ms = campaignManager.addMilestone(projectId, campaignId, {
           title: result.milestone.title,
           description: result.milestone.description || result.milestone.title,
           doneCriteria: result.milestone.doneCriteria || null,
           contingency: result.milestone.contingency || null,
           blockedBy: [],
           order,
           requireApproval: result.milestone.requireApproval || false,
         });
         addMessage(projectId, channelId, 'System',
           `Idea evaluated — new milestone added: **${ms.title}**\n${result.summary || ''}`, 'system');
       }
      campaignManager.updateCampaignReview(projectId, campaignId, {
        lastReviewSummary: `Idea injection: "${idea}" → ${result.action || 'no_change'}`,
        nextAction: result.summary || null,
      });
    } catch (err) {
      addMessage(projectId, channelId, 'System', `Idea evaluation error: ${err.message}`, 'system');
    }
  }

  /** Promote next queued campaign and kick off decomposition. */
  async function promoteAndDecompose(projectId, channelId) {
    if (isProjectHeld(stateManager.getProject?.(projectId))) return;
    const promoted = campaignManager.promoteNextCampaign(projectId);
    if (promoted) {
      addMessage(projectId, channelId, 'System',
        `Campaign **${promoted.title}** [${promoted.priority}] promoted from queue. Starting decomposition...`, 'system');
      broadcastToChannel(projectId, channelId, { type: 'campaign_promoted', campaignId: promoted.id });
      await strategistDecomposeCampaign(projectId, promoted.id);
      return;
    }

    // No queued campaigns — generate one from the vision. Continuous improvement never stops.
    log.info('No queued campaigns, generating next campaign from vision', { projectId });
    const vision = stateManager.getProjectVision(projectId);
    const completedCampaigns = campaignManager.listCampaigns(projectId, 'completed');
    const recentCampaigns = completedCampaigns.slice(-3).map(c =>
      `- ${c.title} [${c.completedAt?.split('T')[0] || 'unknown'}]`
    ).join('\n');
    const ragContext = await queryRAG(projectId, 'next campaign continuous improvement');

    // Stage-aware, vision-first. The previous prompt was written for the
    // lab's synapse-improving-synapse loop and shipped to EVERY project: it
    // told the architect "all campaigns are completed... continuous
    // improvement" (false for greenfield projects) and hardcoded Synapse's
    // own product landscape (n8n/CrewAI comparisons, subscription CLI auth,
    // enterprise gaps like audit trails and error recovery). Result, live:
    // a fresh retro-homepage project got "Build an Auditable Agent
    // Operations Control Plane", and two greenfield projects in a row got
    // "Reliability and Recovery Hardening" campaigns for software that did
    // not exist yet — all straight off the leaked checklist.
    const isGreenfield = completedCampaigns.length === 0;
    const prompt = [
      isGreenfield
        ? 'You are the project architect. This is a NEW project — no campaign has run yet.'
        : 'You are the project architect. All campaigns are completed and the queue is empty.',
      isGreenfield
        ? 'Define the FIRST campaign: it must deliver the project vision\'s core deliverables end to end.'
        : 'The project runs on continuous improvement — there is always more to do.',
      '',
      vision ? `=== PROJECT VISION ===\n${vision}\n` : '',
      recentCampaigns ? `=== RECENTLY COMPLETED CAMPAIGNS ===\n${recentCampaigns}\n` : '',
      ragContext ? `=== RELEVANT PROJECT HISTORY ===\n${ragContext}\n` : '',
      'Ground the campaign in the PROJECT VISION above: its deliverables and done',
      'criteria come from the vision, not from generic engineering best practices.',
      isGreenfield
        ? 'Do NOT propose hardening, monitoring, observability, or recovery work — none of the software exists yet. Build the thing the vision describes.'
        : 'Consider: vision items not yet delivered, quality gaps in shipped work, reliability of what exists, and the user experience of the product this project builds.',
      '',
      'Define the SINGLE most important next campaign. Output exactly:',
      '',
      '```campaign',
      '{ "title": "...", "description": "...", "doneCriteria": "...", "priority": "medium" }',
      '```',
    ].filter(Boolean).join('\n');

    const sendResult = await sendWithArchitectFallback({
      projectId,
      channelId,
      phaseLabel: 'next campaign generation',
      prompt,
      noArchitectMessage: `All campaigns completed and queue is empty. No architect available to generate next campaign.`,
    });
    if (!sendResult || isProjectHeld(stateManager.getProject?.(projectId))) return;
    const { architect, response: _resp } = sendResult;
    // Coerce: fallback paths may return a non-string response.
    const response = responseText(_resp);

    try {
      addMessage(projectId, channelId, 'System',
        `Queue empty — ${architect.name} generating next campaign from vision...`, 'system');

      const campaignMatch = response.match(/```campaign\s*\n([\s\S]*?)```/);
      if (campaignMatch) {
        const def = JSON.parse(campaignMatch[1].trim());
        if (def.title) {
          const newCampaign = campaignManager.createCampaign(projectId, {
            title: def.title,
            description: def.description || def.title,
            doneCriteria: def.doneCriteria || undefined,
            priority: def.priority || 'medium',
          });
          addMessage(projectId, channelId, 'System',
            `Auto-generated next campaign: **${def.title}**`, 'system');
          log.info('Campaign generated from vision (queue was empty)', { projectId, campaignId: newCampaign.id, title: def.title });
          // Promote and decompose the newly created campaign
          const freshPromoted = campaignManager.promoteNextCampaign(projectId);
          if (freshPromoted) {
            broadcastToChannel(projectId, channelId, { type: 'campaign_promoted', campaignId: freshPromoted.id });
            await strategistDecomposeCampaign(projectId, freshPromoted.id);
          }
        }
      } else {
        log.error('Vision-based campaign generation produced no campaign block', { projectId });
        addMessage(projectId, channelId, 'System',
          `Campaign generation failed — architect did not produce a campaign definition. ` +
          `Create one manually with \`/campaign create <title>\`.`, 'system');
      }
    } catch (err) {
      if (isShuttingDown()) {
        log.info('Suppressing vision-based campaign generation error during shutdown', { projectId, error: err.message });
        return;
      }
      log.error('Vision-based campaign generation failed', { projectId, error: err.message });
      addMessage(projectId, channelId, 'System',
        `Campaign generation failed: ${err.message}. Create one manually with \`/campaign create <title>\`.`, 'system');
    }
  }

  /** Start the strategist periodic interval. Idempotent. */
  let strategistStartupTimer = null;
  function startStrategist() {
    if (strategistInterval) return;
    strategistStopped = false;
    strategistInterval = setInterval(strategistTick, STRATEGIST_INTERVAL_MS);
    log.info('Campaign strategist started', { intervalSec: STRATEGIST_INTERVAL_MS / 1000 });
    // Startup scan: catch active campaigns/milestones that need work.
    // Tracked so stopStrategist can cancel it — an untracked timer here fires a
    // tick after shutdown/restart, overlapping the new instance's chain.
    strategistStartupTimer = setTimeout(strategistTick, 5_000);
  }

  /** Stop the strategist interval (graceful shutdown / testing). */
  function stopStrategist() {
    strategistStopped = true;
    if (strategistInterval) { clearInterval(strategistInterval); strategistInterval = null; }
    if (strategistStartupTimer) { clearTimeout(strategistStartupTimer); strategistStartupTimer = null; }
  }

  return {
    strategistEvaluate, strategistDecompose, strategistTick,
    strategistDecomposeCampaign, strategistInject, strategistCloseout,
    generateProjectVision, promoteAndDecompose, startStrategist, stopStrategist,
    setPaceGate,
    setWakeHooks,
    setPrSupport,
    finalizeCampaignCompletion,
  };
}
