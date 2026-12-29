// orchestrator/agents.js — Agent registry & lifecycle management
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, readdirSync, renameSync, unlinkSync, statSync } from 'fs';
import { join } from 'path';
import { registerPersonaHash } from './permissions.js';
export { registerPersonaHash };
import { commitPaths, withRepoIntegrationLock } from './git-branches.js';
import { withGovernanceWrite } from '../governance.js';
import { createLogger } from '../logger.js';
import { wrapAgentWithPoolArbiter } from './execution-contract.js';
import { breakerProviderForAgent } from './provider-route.js';
const log = createLogger('agents');
// First boot calls loadAgentsConfig from many request paths before agents.json
// exists. Warn once per missing path, not once per call.
const fallbackRosterWarned = new Set();

// mtime+size stat cache for loadAgentsConfig(), keyed by configPath.
// Each entry stores { configStat, personaStats, value }.
const _agentsConfigCache = new Map();

function statFileMeta(filePath) {
  try {
    const st = statSync(filePath);
    return { path: filePath, exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { path: filePath, exists: false, mtimeMs: -1, size: -1 };
    }
    return null;
  }
}

function statsMatch(a, b) {
  if (!a || !b) return false;
  return a.path === b.path && a.exists === b.exists && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function syncConfigGlobals(agentsCfg) {
  if (agentsCfg.roles) rolesConfig = { ...rolesConfig, ...structuredClone(agentsCfg.roles) };
  if (agentsCfg.onboarding) onboardingConfig = { ...onboardingConfig, ...structuredClone(agentsCfg.onboarding) };
  if (agentsCfg.onboarding) _onboardingSection = structuredClone(agentsCfg.onboarding);
}

/**
 * Drop the cached loadAgentsConfig() entry for the given config's projectDir
 * (or clear all cached entries if no projectDir can be resolved).
 */
export function invalidateAgentsConfigCache(config) {
  config = config || _cachedConfig;
  if (!config?.server?.projectDir) {
    _agentsConfigCache.clear();
    return;
  }
  const configPath = join(config.server.projectDir, '.synapse', 'agents.json');
  _agentsConfigCache.delete(configPath);
}

// Phase 4 — bespoke per-CLI classes (claude.js, codex.js, gemini.js, opencode.js)
// were deleted after Phase 2 migrated their behavior into descriptors in
// src/harnesses/registry.js. The PROVIDERS map below is now ENTIRELY built
// from DESCRIPTOR_PROVIDERS — there are no hardcoded class imports.
//
// glm.js and llama.js are kept because they back the wrapper-HTTP path that
// some legacy agents.json entries still target directly; the opencode
// descriptor also exposes 'glm' / 'ollama' / 'llama' provider ids and
// will overwrite these via the DESCRIPTOR_PROVIDERS spread when those
// agents are routed through opencode.json instead.
import { GlmAgent } from '../agents/glm.js';
import { LlamaAgent } from '../agents/llama.js';

// BYOH descriptor-driven CLI agent. All provider-classes for descriptor
// harnesses are synthesized at module load via descriptorBackedAgentClass().
import { CliAgent } from '../agents/cli-runner.js';
import { DESCRIPTORS, getDescriptor, getHarness, detectHarness } from '../harnesses/registry.js';
import { validateDescriptor } from '../harnesses/descriptor-schema.js';
import { localProviders, LOCAL_PROVIDER_ALIASES } from '../provider-inference.js';

// Exported agent registry and execution capability set
export const agents = {}; // populated on init
export const EXECUTION_CAPABLE = new Set();

/**
 * Build a constructor-shaped function that pre-binds a descriptor into the
 * CliAgent's config. Lets the existing PROVIDERS map mechanism (new ProviderClass(config))
 * work transparently for descriptor-backed providers — no change to addAgent's call site.
 */
function descriptorBackedAgentClass(descriptor) {
  const validation = validateDescriptor(descriptor);
  if (!validation.ok) {
    log.error('Invalid harness descriptor — refusing to register', {
      descriptorId: descriptor.id,
      errors: validation.errors,
    });
    // Fall through with a stub that errors on use — better than crashing the
    // whole orchestrator at module load.
    return class InvalidDescriptorAgent {
      constructor() { throw new Error(`Invalid descriptor "${descriptor.id}": ${validation.errors.join('; ')}`); }
    };
  }
  const normalized = validation.descriptor;
  // Return a wrapper class whose constructor calls CliAgent with the descriptor injected.
  return class DescriptorBackedAgent extends CliAgent {
    constructor(config = {}) {
      super({ ...config, descriptor: normalized });
    }
  };
}

// Build the descriptor-backed providers from the registry. Each descriptor's
// identity.providers entries become provider keys in PROVIDERS.
const DESCRIPTOR_PROVIDERS = {};
export const DESCRIPTOR_HARNESSES = {};
for (const desc of DESCRIPTORS) {
  const klass = descriptorBackedAgentClass(desc);
  DESCRIPTOR_HARNESSES[desc.id] = klass;
  for (const provId of (desc.identity?.providers || [desc.id])) {
    DESCRIPTOR_PROVIDERS[provId] = klass;
  }
}

// Phase 4 — PROVIDERS map is now built entirely from descriptor-backed entries
// (claude/codex/gemini/opencode descriptors landed in Phase 2, grok+aider since
// Phase 1). The bespoke .js files for those four have been deleted from the
// repo. glm/ollama/llama remain as wrapper-HTTP fallbacks for legacy
// agents.json entries that target them directly; the opencode descriptor
// claims those provider ids too and overrides via the spread when the
// agents.json entry routes via opencode.
export const PROVIDERS = {
  // Wrapper-HTTP fallbacks for direct-targeted legacy entries
  glm: GlmAgent,
  ollama: LlamaAgent,
  // de-ollama Phase 4 (#106): 'llamacpp' is the honest canonical id for the
  // local llama.cpp path; 'ollama' remains a PERMANENT alias so no existing
  // agents.json ever breaks. Capabilities/localProviders/governance already
  // treat both identically.
  llamacpp: LlamaAgent,
  // BYOH descriptor-backed entries — covers claude/codex/gemini/opencode/grok/aider
  // and (via opencode's identity.providers) glm/ollama/llama too.
  ...DESCRIPTOR_PROVIDERS,
};

/**
 * Resolve the executable Agent class for a (provider, harness) pair.
 * `provider` names the quota/billing/governance ecosystem (grok, antigravity,
 * codex, llama, ...); optional `harness` selects the CLI runner (e.g. 'omp')
 * without collapsing `agent.provider`. Both must be valid when provided.
 */
export function resolveAgentProviderClass(provider, harness = null) {
  if (!PROVIDERS[provider]) return null;
  if (harness) return DESCRIPTOR_HARNESSES[harness] || null;
  return PROVIDERS[provider];
}

// Provider names that participate in execution capability, derived purely from
// DESCRIPTORS (capabilities.execution !== false) plus local inference aliases
// for direct HTTP-wrapper entries (ORCH-17).
const _executionCapableFromDescriptors = DESCRIPTORS
  .filter(d => d.capabilities?.execution !== false)
  .flatMap(d => d.identity?.providers || [d.id]);
export const EXECUTION_CAPABLE_PROVIDERS = new Set([
  ..._executionCapableFromDescriptors,
  ...LOCAL_PROVIDER_ALIASES,
  ...localProviders,
]);

// Default role permissions — ensure execution-capable roles get code:execute
// so agents can bypass provider-level approval gates (--dangerously-skip-permissions,
// --sandbox danger-full-access, etc.) and actually write files during task execution.
// These defaults are overridden by explicit roles in agents.json.
let rolesConfig = {
  developer:  { permissions: ['code:execute', 'task:execute', 'task:plan'] },
  architect:  { permissions: ['code:execute', 'task:execute', 'task:plan'] },
  reviewer:   { permissions: ['code:execute', 'task:execute', 'task:plan'] },
  governor:   { permissions: ['code:execute', 'task:execute'] },
  // researcher: writes notes, reports, and findings docs the same as developers
  // do — needs code:execute so canBypassPermissions() returns true and the harness
  // gets --dangerously-skip-permissions / --always-approve / equivalent flag.
  // Without it, headless dispatch hangs on the harness's permission prompt and
  // cancels with no useful output (researcher-role agents on grok-like
  // harnesses cancelled where developer-role agents on the same harness
  // completed, until role:researcher gained code:execute parity).
  researcher: { permissions: ['code:execute', 'task:execute', 'task:plan'] },
};
// Effective role definitions: code defaults merged with any agents.json
// overrides (merge happens in loadAgentsConfig). The /api/roles endpoint
// must serve THIS, not the raw file section — a fresh install has no
// `roles` section on disk, and serving `{}` left the agent-settings Role
// dropdown with nothing but "No role" (settings-pass finding, 2026-08-02).
export function getEffectiveRoles() { return rolesConfig; }

let onboardingConfig = {
  probePrompt: 'Respond with exactly: SYNAPSE_PROBE_OK followed by your name and role.',
  probeTimeoutMs: 30000,
  probeMaxRetries: 2,
};
// Raw `onboarding` section of agents.json, captured at load and re-serialized
// verbatim on save. Memory-authoritative: saveAgentsConfig used to read this
// (and roles) BACK FROM DISK to preserve them — which let an agent-tampered
// file launder its roles/onboarding edits into the next legitimate save.
let _onboardingSection = null;
let _sharedPoolArbiter = null;
let _sharedExecutionContract = null;

export function setSharedPoolBoundary(poolArbiter, executionContract = null) {
  _sharedPoolArbiter = poolArbiter || null;
  _sharedExecutionContract = executionContract || null;
  if (_sharedPoolArbiter) {
    for (const agent of Object.values(agents)) {
      wrapAgentWithPoolArbiter(agent, _sharedPoolArbiter, { executionContract: _sharedExecutionContract });
    }
  }
}

// Optional callback for notifying orchestrator when agents change
let _onAgentsUpdated = null;
let _cachedConfig = null; // set by initAgents, used as fallback by loadAgentsConfig
let _agentState = null; // runtime state (paused flags) persisted to agents-state.json
export function setOnAgentsUpdated(fn) { _onAgentsUpdated = fn; }

// Optional callback invoked after a freshly-registered agent finishes its
// introduction probe. The orchestrator wires this to post the response into
// the System/#general channel so the user sees the new agent come to life.
// Signature: (agentId, agentName, response, error) — exactly one of
// response/error is populated.
let _onAgentIntroduced = null;
export function setOnAgentIntroduced(fn) { _onAgentIntroduced = fn; }

// Agent state persistence functions
function loadAgentState() {
  const synapseDir = join(_cachedConfig.server.projectDir, '.synapse');
  const statePath = join(synapseDir, 'agents-state.json');
  try {
    if (existsSync(statePath)) {
      const state = JSON.parse(readFileSync(statePath, 'utf-8'));
      _agentState = state || {};
      log.info('Loaded agent state', { pausedCount: Object.values(state).filter(s => s.paused).length });
    } else {
      _agentState = {};
      log.debug('No agent state file found, initialized empty state');
    }
  } catch (e) {
    log.warn('Failed to load agent state', { error: e.message });
    _agentState = {};
  }
}

function saveAgentState() {
  if (!_cachedConfig || !_agentState) return;
  const synapseDir = join(_cachedConfig.server.projectDir, '.synapse');
  const statePath = join(synapseDir, 'agents-state.json');
  try {
    // Ensure the directory exists before writing into it.
    //
    // Without this, a missing .synapse/ makes writeFileSync throw ENOENT — and
    // the catch below only log.error()s, so EVERY agent pause/resume was
    // persisted nowhere while the UI and in-memory state happily showed the
    // agent as paused. The pause then silently vanished on restart. Nothing
    // surfaced except one log line.
    //
    // "But .synapse always exists" was true right up until it did not: a test
    // was deleting the real .synapse on every full-suite run (fixed in
    // 259601c0), and a fresh install has no .synapse before init either.
    // recursive:true is idempotent, so this is a no-op in the normal case.
    mkdirSync(synapseDir, { recursive: true });
    const tmpPath = join(synapseDir, 'agents-state.json.tmp');
    writeFileSync(tmpPath, JSON.stringify(_agentState, null, 2) + '\n');
    renameSync(tmpPath, statePath);
    log.debug('Saved agent state', { pausedCount: Object.values(_agentState).filter(s => s.paused).length });
  } catch (e) {
    log.error('Failed to save agent state', { error: e.message });
  }
}

export function isAgentPaused(agentId) {
  return _agentState && _agentState[agentId] && _agentState[agentId].paused === true;
}

export function setAgentPaused(agentId, paused, reason = null) {
  if (!_agentState) _agentState = {};
  if (!_agentState[agentId]) _agentState[agentId] = {};
  _agentState[agentId].paused = paused;
  if (paused && reason) {
    _agentState[agentId].pauseReason = reason;
    _agentState[agentId].pausedAt = Date.now();
    log.info('Agent paused', { agentId, reason, pausedAt: new Date(_agentState[agentId].pausedAt).toISOString() });
  } else if (!paused) {
    _agentState[agentId].resumedAt = Date.now();
    delete _agentState[agentId].pauseReason;
    log.info('Agent resumed', { agentId, resumedAt: new Date(_agentState[agentId].resumedAt).toISOString() });
  } else {
    log.info('Agent pause state changed', { agentId, paused });
  }
  saveAgentState();
}

function notifyAgentsUpdated() {
  if (_onAgentsUpdated) _onAgentsUpdated(agents);
}

export function resolvePermissions(agentId) {
  const agent = agents[agentId];
  if (!agent) return [];
  const roleDef = rolesConfig[agent.role];
  const rolePerms = roleDef?.permissions || [];
  const agentPerms = agent._permissions || [];
  if (rolePerms.includes('*') || agentPerms.includes('*')) return ['*'];
  return [...new Set([...rolePerms, ...agentPerms])];
}

export function checkPermission(agentId, permission) {
  const perms = resolvePermissions(agentId);
  const has = perms.includes('*') || perms.includes(permission);
  if (!has) {
    log.warn('Permission denied', { agentId, permission, has: perms.join(', ') });
  }
  return has;
}

export async function probeAgent(agentId, projectDir) {
  const agent = agents[agentId];
  if (!agent) return { ok: false, response: 'Agent not found' };

  const prompt = onboardingConfig.probePrompt;
  // Cold-start grace (#110): on a fresh install the wizard probes seconds
  // after boot, when the harness CLI's first run is slowest (cold npx cache,
  // auth exchange) — 30s lost that race and Retry always succeeded on warm
  // caches. Double the budget while the server is freshly booted.
  const coldBoost = process.uptime() < 120 ? 2 : 1;
  const timeout = (onboardingConfig.probeTimeoutMs || 30000) * coldBoost;
  const deadline = Date.now() + timeout;

  try {
    let response;
    for (;;) {
      try {
        response = await Promise.race([
          agent.send(prompt, projectDir, { maxTurns: 1, probe: true }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Probe timed out')), Math.max(1000, deadline - Date.now()))),
        ]);
        break;
      } catch (err) {
        // Per-agent exclusivity contention (a startup introduction or a
        // real dispatch holds the agent's slot) is NOT a verdict on the
        // agent — it failed every wizard canary instantly whenever the
        // service had just restarted. Wait and retry within the probe
        // budget; anything else (or budget exhausted) propagates.
        if (/already has an active process/.test(err?.message || '') && Date.now() + 5000 < deadline) {
          log.info('Probe deferred: agent slot busy, retrying', { agentId, msLeft: deadline - Date.now() });
          await new Promise(r => setTimeout(r, 5000));
          continue;
        }
        throw err;
      }
    }

    // Harnesses return ResponseObject ({text, tokens…}), not bare strings.
    // The old `typeof === 'string'` gate marked every successful probe as
    // failed while displaying the correct text beside it (ResponseObject
    // delegates .substring/.includes, so the message rendered fine).
    const text = typeof response === 'string' ? response
      : (response?.text != null ? String(response.text) : String(response ?? ''));
    const ok = text.includes('SYNAPSE_PROBE_OK');
    return { ok, response: text.substring(0, 500) };
  } catch (err) {
    // A timed-out probe MUST NOT leave its CLI running: the abandoned
    // process holds the per-agent exclusivity slot and every subsequent
    // validation/dispatch fails "already has an active process".
    if (/Probe timed out/.test(err.message || '')) {
      try {
        const killed = agent.sandbox?.killByAgent?.(agent.name || agentId, 'probe_timeout') || 0;
        if (killed) log.warn('Probe timeout: killed abandoned probe process', { agentId, killed });
      } catch { /* best-effort cleanup */ }
    }
    return { ok: false, response: err.message };
  }
}

/**
 * Ask a freshly-registered agent to introduce itself in the Synapse #general
 * channel. Unlike probeAgent (which parses for a magic marker used by the
 * validation pipeline and /api/agents/:id/probe), this uses a chat-style
 * prompt and returns the raw response so the caller can post it into
 * System/#general. The agent's existing credentials/endpoint/harness all
 * resolve normally — Synapse never sees auth.
 *
 * Returns { ok: boolean, response: string } — same shape as probeAgent.
 * ok = non-empty response within timeout. No marker check.
 */
export async function introduceAgent(agentId, projectDir) {
  const agent = agents[agentId];
  if (!agent) return { ok: false, response: 'Agent not found' };

  const prompt =
    'Introduce yourself in one short sentence to the Synapse #general channel. ' +
    'Mention your model and your role. Keep it under 30 words. Do not use preamble like "Sure" or "Of course."';
  const timeout = onboardingConfig.probeTimeoutMs || 30000;

  // The introduction fires on registration, and on the wizard path a
  // validation probe spawns for the SAME agent seconds later — per-agent
  // exclusivity makes one of the two die ("exit 1" with nothing useful in
  // it; reproduced on two fresh installs). The probe already waits out
  // contention (probeAgent); the introduction gets the same courtesy.
  // Escalating pauses: a single 20s pause was not enough when the agent
  // was added while same-provider chat traffic (a draining council) held
  // the provider slot — both attempts failed and a healthy CLI got a
  // terminal red badge (settings-pass finding F4, 2026-08-02).
  const pauses = [20_000, 60_000];
  let lastErr = 'no attempts ran';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await Promise.race([
        agent.send(prompt, projectDir, { maxTurns: 1, probe: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Introduction timed out')), timeout)),
      ]);

      // Harnesses return ResponseObject ({text, tokens…}) — coerce before the
      // emptiness check (the typeof-string gate marked every successful
      // introduction as failed; same class as probeAgent/test-dispatch).
      const text = typeof response === 'string' ? response
        : (response?.text != null ? String(response.text) : String(response ?? ''));
      const trimmed = text.trim();
      if (trimmed.length > 0) return { ok: true, response: trimmed.substring(0, 2000) };
      lastErr = 'empty response';
    } catch (err) {
      lastErr = err.message;
    }
    if (attempt <= pauses.length) {
      log.info(`Introduction attempt ${attempt} failed — retrying after contention pause`, { agentId, error: lastErr, pauseMs: pauses[attempt - 1] });
      await new Promise(r => setTimeout(r, pauses[attempt - 1]));
    }
  }
  return { ok: false, response: lastErr };
}

export function loadAgentsConfig(config, { quarantineCorrupt = false } = {}) {
  config = config || _cachedConfig;
  const synapseDir = join(config.server.projectDir, '.synapse');
  const configPath = join(synapseDir, 'agents.json');
  const configStat = statFileMeta(configPath);

  const cached = _agentsConfigCache.get(configPath);
  if (cached && configStat && configStat.exists && statsMatch(cached.configStat, configStat)) {
    const personasMatch = cached.personaStats.every((entry) => statsMatch(entry, statFileMeta(entry.path)));
    if (personasMatch) {
      syncConfigGlobals(cached.value);
      return structuredClone(cached.value);
    }
  }
  if (cached) {
    _agentsConfigCache.delete(configPath);
  }

  let agentsCfg;
  let cacheable = Boolean(configStat && configStat.exists);
  const configExists = configStat ? configStat.exists : existsSync(configPath);

  if (configExists) {
    try {
      agentsCfg = JSON.parse(readFileSync(configPath, 'utf-8'));
      fallbackRosterWarned.delete(configPath);
    } catch (e) {
      // Quarantine (rename) is BOOT-ONLY. This function also runs inside
      // request handlers (GET /api/agents, WS init, broadcast) — a read
      // must never move the roster off the live path: an operator hand-edit
      // with a trailing comma would let the next dashboard poll rename
      // agents.json away and a later load silently seed defaults. Request
      // paths throw with the file left in place (surfaces as a 500; the
      // operator fixes the JSON).
      if (!quarantineCorrupt) {
        log.error('agents.json is corrupt; refusing to load (file left in place)', { error: e.message });
        throw new Error(`agents.json is corrupt: ${e.message}`, { cause: e });
      }
      const corruptPath = `${configPath}.corrupt-${Date.now()}`;
      try { renameSync(configPath, corruptPath); } catch (renameError) {
        throw new Error(`Failed to parse agents.json and preserve corrupt file: ${renameError.message}`, { cause: e });
      }
      log.error('Failed to parse agents.json; preserved corrupt roster and stopped startup', {
        error: e.message,
        corruptPath,
      });
      throw new Error(`agents.json is corrupt; preserved at ${corruptPath}`, { cause: e });
    }
  }

  if (!agentsCfg) {
    cacheable = false;
    // A missing agents.json is only a first boot if no quarantined roster
    // sits next to it. After a corrupt-file quarantine + crash, a restart
    // lands here — seeding defaults silently would REPLACE the operator's
    // roster. Scream about the quarantine file; the operator can repair and
    // rename it back. Seeding still proceeds so the process can come up.
    try {
      const leftovers = readdirSync(synapseDir).filter((f) => f.startsWith('agents.json.corrupt-'));
      if (leftovers.length > 0) {
        log.error('agents.json is missing but a quarantined roster exists — defaults will MASK the operator roster until it is restored', {
          quarantined: leftovers,
          restoreHint: `fix the JSON and rename it back to ${configPath}`,
        });
      }
    } catch { /* synapseDir may not exist yet — genuine first boot */ }
    // First boot (or corrupt file): seed only harnesses whose CLI is actually
    // present on this host. Seeding an undetected harness hands every new
    // user a guaranteed validation failure in the onboarding wizard. If
    // nothing is detected the roster stays empty, which is exactly the state
    // the wizard's first-agent builder is designed for.
    const defaults = config.agents?.defaults || {};
    const candidates = [
      { id: 'claude', name: 'Claude', provider: 'claude', color: defaults.claude?.color, harnessId: 'claudecode' },
      { id: 'codex', name: 'Codex', provider: 'codex', color: defaults.codex?.color, harnessId: 'codex' },
      { id: 'gemini', name: 'Gemini', provider: 'gemini', color: defaults.gemini?.color, harnessId: 'gemini-cli' },
    ];
    const seeded = candidates.filter((c) => {
      const harness = getHarness(c.harnessId);
      if (!harness) return false;
      try { return detectHarness(harness).found; } catch { return false; }
    });
    if (!fallbackRosterWarned.has(configPath)) {
      fallbackRosterWarned.add(configPath);
      log.warn('Using default agent configuration', {
        reason: 'agents.json missing',
        configPath,
        seeded: seeded.map((a) => a.id),
        skipped: candidates.filter((c) => !seeded.includes(c)).map((a) => a.id),
      });
    }
    agentsCfg = { agents: seeded.map(({ harnessId, ...agent }) => agent) };
  }

  // Resolve persona files into persona strings
  const personaStats = [];
  const seenPersonaPaths = new Set();
  for (const agent of agentsCfg.agents) {
    if (agent.personaFile) {
      const personaPath = join(synapseDir, agent.personaFile);
      const pStat = statFileMeta(personaPath);
      if (pStat && !seenPersonaPaths.has(personaPath)) {
        seenPersonaPaths.add(personaPath);
        personaStats.push(pStat);
      } else if (!pStat) {
        cacheable = false;
      }
      const personaExists = pStat ? pStat.exists : existsSync(personaPath);
      if (personaExists) {
        try {
          agent.persona = readFileSync(personaPath, 'utf-8').trim();
          registerPersonaHash(agent.id, agent.persona);
          log.info('Loaded persona', { agent: agent.name, path: personaPath });
        } catch (e) {
          cacheable = false;
          log.error('Failed to read persona', { agent: agent.name, error: e.message });
        }
      } else {
        log.warn('Persona file not found', { agent: agent.name, path: personaPath });
      }
    }
  }

  // Load roles and onboarding config
  syncConfigGlobals(agentsCfg);

  if (cacheable) {
    _agentsConfigCache.set(configPath, {
      configStat,
      personaStats,
      value: structuredClone(agentsCfg),
    });
  }

  return agentsCfg;
}

export function initAgents(config, operatorAuditStore = null, metricsStore = null) {
  _cachedConfig = config;
  loadAgentState();
  // Boot is the ONLY caller allowed to quarantine a corrupt roster —
  // request-path loads throw with the file left in place.
  const agentsCfg = loadAgentsConfig(config, { quarantineCorrupt: true });
  const enabled = process.env.AGENTS
    ? new Set(process.env.AGENTS.split(',').map(s => s.trim()))
    : null; // null = all

  for (const agentDef of agentsCfg.agents) {
    if (enabled && !enabled.has(agentDef.id)) continue;

    const ProviderClass = resolveAgentProviderClass(agentDef.provider, agentDef.harness || null);
    if (!ProviderClass) {
      log.error('Unknown provider or harness', { provider: agentDef.provider, harness: agentDef.harness || null, agentId: agentDef.id });
      continue;
    }

    const inst = new ProviderClass({
      name: agentDef.name,
      provider: agentDef.provider,
      model: agentDef.model,
      color: agentDef.color,
      persona: agentDef.persona,
      projectDir: config.server.projectDir,
      endpoint: agentDef.baseUrl || agentDef.endpoint,  // migrated legacy endpoint -> baseUrl
      opencodeProvider: agentDef.opencodeProvider,      // opencode provider prefix (ollama variants)
      // BYOH: operator-set fields from agents.json — were silently dropped here
      // before, which forced every descriptor-backed agent to rely on PATH/which
      // resolution and could not honor explicit cliPath overrides.
      cliPath: agentDef.cliPath,
      cliArgs: agentDef.cliArgs,
      harnessOptions: agentDef.harnessOptions,
      baseUrl: agentDef.baseUrl || agentDef.endpoint,
      apiKeyEnv: agentDef.apiKeyEnv,
      auditLogger: operatorAuditStore,               // AuditLogger for provider dispatch audit trail
      metricsStore: metricsStore,                     // ProviderMetricsStore for latency tracking
    });
    inst.skills = agentDef.skills || [];
    inst.provider = agentDef.provider;
    inst.harness = agentDef.harness || null;
    if (typeof agentDef.backend === 'string' && agentDef.backend.trim()) inst.backend = agentDef.backend.trim();
    inst.role = agentDef.role || null;
    inst._permissions = agentDef.permissions || [];
    inst._denyActions = agentDef.denyActions || [];
    inst._status = agentDef.status || 'active';
    inst._timeout = agentDef.timeout || null;
    inst._sandboxLimits = agentDef.sandboxLimits || null;
    const loadedBaseUrl = agentDef.baseUrl || agentDef.endpoint || inst.baseUrl || inst.endpoint || null;
    if (loadedBaseUrl) {
      inst.baseUrl = loadedBaseUrl;
      if (inst.endpoint !== undefined) inst.endpoint = loadedBaseUrl;
    } else {
      inst.baseUrl = null;
      inst.endpoint = null;
    }
    if (agentDef.displayModel) inst.displayModel = agentDef.displayModel;
    if (agentDef.personaFile) inst.personaFile = agentDef.personaFile;
    if (agentDef.bypassCodeExecutionCheck) inst.bypassCodeExecutionCheck = true;
    // Per-agent tool-level allowlists (optional — overrides role defaults at the tool level)
    // Format: { allow: ['read', 'grep'], deny: ['bash', 'write'] }
    // If tools.allow is present, ONLY listed tools are permitted.
    // If tools.deny is present, those tools are blocked regardless.
    inst._toolsConfig = agentDef.tools || null;
    if (_sharedPoolArbiter) {
      wrapAgentWithPoolArbiter(inst, _sharedPoolArbiter, { executionContract: _sharedExecutionContract });
    }
    agents[agentDef.id] = inst;

    // Build execution-capable set from provider
    if (EXECUTION_CAPABLE_PROVIDERS.has(agentDef.provider) || (agentDef.harness && DESCRIPTOR_HARNESSES[agentDef.harness])) {
      EXECUTION_CAPABLE.add(agentDef.id);
    }
  }

  log.info('Agents initialized', { agents: Object.keys(agents).join(', '), auditLoggerConfigured: !!operatorAuditStore });
}

/**
 * Build the canonical agents.json object from LIVE MEMORY only — agents
 * from the instance registry, roles from rolesConfig, onboarding from the
 * section captured at load. No disk read-back: reading the file to
 * "preserve" sections let an agent-tampered roles block ride through the
 * next legitimate save (laundering). Memory is the source of truth.
 */
export function buildAgentsConfigObject(config) {
  config = config || _cachedConfig;
  const synapseDir = join(config.server.projectDir, '.synapse');
  // Rebuild agents array from live state.
  // CRITICAL: every field that may live on the instance must be preserved here.
  // Earlier the rebuild silently dropped `endpoint`, `displayModel`, `baseUrl`,
  // `apiKeyEnv`, `persona`, and `bypassCodeExecutionCheck` — so any save through
  // /api/agents/:id/config destroyed those values, including the endpoint that
  // an ollama agent needs to even instantiate. Saving a setting on an Ollama
  // agent crashed synapse on the next restart.
  const agentsCfg = { agents: [] };
  for (const [id, agent] of Object.entries(agents)) {
    // Prefer the agent's STORED provider (set from config at load — `inst.provider =
    // agentDef.provider`, ~line 355; and in addAgent). Re-deriving via `instanceof` is
    // LOSSY: the opencode descriptor synthesizes the SAME class for the glm/ollama/llama
    // provider ids (PROVIDERS.glm === PROVIDERS.ollama === PROVIDERS.llama), so instanceof
    // matches whichever is FIRST in iteration order (glm) and silently rewrites
    // opencode-routed local agents (provider ollama) to glm. Before commit-on-save
    // that mis-write was reverted by the governance check every task; now it persists,
    // turning local agents into "glm" agents. Round-trip the known provider; fall back to
    // instanceof only if the instance somehow has no stored provider.
    let provider = agent.provider;
    if (!provider || provider === 'unknown') {
      for (const [prov, Cls] of Object.entries(PROVIDERS)) {
        if (agent instanceof Cls) { provider = prov; break; }
      }
    }
    const entry = { id, name: agent.name, provider: provider || 'unknown', model: agent.model, color: agent.color };
    if (agent.harness) entry.harness = agent.harness;
    if (agent.backend) entry.backend = agent.backend;
    if (agent.displayModel) entry.displayModel = agent.displayModel;
    if (agent.baseUrl) entry.baseUrl = agent.baseUrl;
    else if (agent.endpoint) entry.baseUrl = agent.endpoint;
    if (agent.apiKeyEnv) entry.apiKeyEnv = agent.apiKeyEnv;
    if (agent.role) entry.role = agent.role;
    entry.status = agent._status || 'active';
    entry.permissions = agent._permissions || [];
    if (agent.skills?.length > 0) entry.skills = agent.skills;
    if (agent._denyActions?.length > 0) entry.denyActions = agent._denyActions;
    if (agent._timeout) entry.timeout = agent._timeout;
    if (agent._sandboxLimits) entry.sandboxLimits = agent._sandboxLimits;
    if (agent._toolsConfig) entry.tools = agent._toolsConfig;
    if (agent.cliPath) entry.cliPath = agent.cliPath;
    if (agent.cliArgs?.length > 0) entry.cliArgs = agent.cliArgs;
    if (agent.harnessOptions && Object.keys(agent.harnessOptions).length > 0) entry.harnessOptions = agent.harnessOptions;
    if (agent.bypassCodeExecutionCheck) entry.bypassCodeExecutionCheck = true;
    // Inline persona text (separate from the on-disk persona.md path).
    if (agent.persona && typeof agent.persona === 'string') entry.persona = agent.persona;
    // Preserve persona file path: prefer explicit field, else infer from disk.
    if (agent.personaFile) {
      entry.personaFile = agent.personaFile;
    } else {
      const personaPath = join(synapseDir, 'agents', id, 'persona.md');
      if (existsSync(personaPath)) entry.personaFile = `agents/${id}/persona.md`;
    }
    agentsCfg.agents.push(entry);
  }
  // Roles + onboarding from MEMORY (see function doc — never from disk).
  if (Object.keys(rolesConfig).length > 0) agentsCfg.roles = rolesConfig;
  if (_onboardingSection) agentsCfg.onboarding = _onboardingSection;
  return agentsCfg;
}

/**
 * The exact byte content saveAgentsConfig writes. Exported so the
 * governance integrity check can recognize the orchestrator's own writes:
 * disk === serializeAgentsConfig() ⇒ legitimate self-write, not tampering.
 */
export function serializeAgentsConfig(config) {
  return JSON.stringify(buildAgentsConfigObject(config), null, 2) + '\n';
}

export function saveAgentsConfig(config, opts = {}) {
  config = config || _cachedConfig;
  const projectDir = config.server.projectDir;
  const synapseDir = join(projectDir, '.synapse');
  const cfgPath = join(synapseDir, 'agents.json');
  const serialized = serializeAgentsConfig(config);
  let commitPromise = null;
  try {
    mkdirSync(synapseDir, { recursive: true });
    // Create versioned backup before overwriting
    if (existsSync(cfgPath)) {
      const ts = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 18) + 'Z';
      const bakPath = join(synapseDir, `agents.json.bak.${ts}`);
      copyFileSync(cfgPath, bakPath);
      // Prune backups — keep only 5 most recent
      const baks = readdirSync(synapseDir)
        .filter(f => f.startsWith('agents.json.bak.'))
        .sort() // ISO timestamps sort lexicographically = chronologically
        .reverse(); // newest first
      for (const old of baks.slice(5)) {
        try { unlinkSync(join(synapseDir, old)); } catch {}
      }
    }
    // Atomic governance-aware write: unlock -> tmp+rename -> re-lock if refcount > 0.
    withGovernanceWrite(cfgPath, (tmpPath) => {
      writeFileSync(tmpPath, serialized, 'utf-8');
    });
    invalidateAgentsConfigCache(config);
    // Commit the change so it lands in HEAD under the per-repo integration lock.
    // NOTE (design updated post-2026-08-01): agents.json is MEMORY-AUTHORITATIVE —
    // the integrity check recognises orchestrator writes by disk === serializeAgentsConfig()
    // and restores from memory, never via git (see lifecycle.js integrity classification).
    // This commit is for history/audit and for the committed-operator-edit carve-out
    // that the OTHER governance files rely on (isPathCommittedClean; uncommitted UI edits
    // were the 2026-06-15 ship-blocker). Best-effort: a non-git projectDir just skips
    // this (commitPaths returns false) and the edit still persists on disk.
    const extraCommitPaths = Array.isArray(opts?.extraCommitPaths)
      ? opts.extraCommitPaths.filter(Boolean)
      : [];
    const rel = join('.synapse', 'agents.json');
    const pathsToCommit = [...new Set([rel, ...extraCommitPaths])];
    const commitMessage = opts?.commitMessage || 'synapse: operator agent-config update via UI';
    commitPromise = withRepoIntegrationLock(projectDir, () => {
      try {
        return commitPaths(projectDir, pathsToCommit, commitMessage);
      } catch (commitErr) {
        log.warn('saveAgentsConfig: wrote agents.json but commit failed (edit persists on disk)', { error: commitErr.message });
        return false;
      }
    }).catch(lockErr => {
      log.warn('saveAgentsConfig: repo integration lock failed (edit persists on disk)', { error: lockErr.message });
      return false;
    });
  } catch (e) {
    log.warn('saveAgentsConfig: could not write agents.json', { error: e.message });
  }
  return commitPromise;
}

export function addAgent(config, def) {
  if (def === undefined && typeof config === 'object' && !config.server) { def = config; config = undefined; }
  config = config || _cachedConfig;
  const {
    id, name, provider, harness, model, displayModel, color, skills, persona, personaFile, role,
    permissions, denyActions, timeout, sandboxLimits, cliPath, cliArgs, harnessOptions,
    endpoint, baseUrl, apiKeyEnv, bypassCodeExecutionCheck,
  } = def;
  if (!id || !provider) throw new Error('id and provider required');
  // Path-safe id only. persona.md and memory live under .synapse/agents/<id>/;
  // a free-form id with ".." or slashes would write outside that tree (same
  // discipline as state.js validateId for project/channel ids).
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id) || id.length > 100) {
    throw new Error(
      `Invalid agent id "${String(id).slice(0, 80)}" — must be alphanumeric/hyphens/underscores, max 100 chars`
    );
  }
  if (agents[id]) throw new Error(`Agent "${id}" already exists`);
  // Name length cap matches agent-config-schema.js. Cap = 12 (≤8 displays
  // without truncation; 9-12 truncates on standard badge but tooltip shows
  // full). Governors get 18 to fit "governor-<9-char>" convention.
  const displayName = name || id;
  const isGovernor = /^governor-/i.test(displayName);
  const maxNameLen = isGovernor ? 18 : 12;
  if (displayName.length > maxNameLen) {
    throw new Error(`Agent name must be ${maxNameLen} characters or fewer (got ${displayName.length}).`);
  }
  if (!PROVIDERS[provider]) throw new Error(`Unknown provider "${provider}". Available: ${Object.keys(PROVIDERS).join(', ')}`);
  const ProviderClass = resolveAgentProviderClass(provider, harness || null);
  if (!ProviderClass) throw new Error(`Unknown harness "${harness}". Available: ${Object.keys(DESCRIPTOR_HARNESSES).join(', ')}`);
  log.info('Agent starting registration', { agentId: id, provider, name: name || id });

  const agentRole = role || 'developer'; // default role
  if (rolesConfig && Object.keys(rolesConfig).length > 0 && !rolesConfig[agentRole]) {
    log.warn('Unknown role', { role: agentRole, agentId: id, available: Object.keys(rolesConfig).join(', ') });
  }

  const inst = new ProviderClass({
    name: name || id,
    provider,
    model: model || undefined,
    color,
    persona: persona || null,
    projectDir: config.server.projectDir,
    cliPath: cliPath || undefined,
    cliArgs: cliArgs || undefined,
    harnessOptions: harnessOptions || undefined,
    endpoint: endpoint || undefined,
    baseUrl: baseUrl || undefined,
    apiKeyEnv: apiKeyEnv || undefined,
  });
  inst.skills = skills || [];
  inst.provider = provider;
  inst.harness = harness || null;
  inst.role = agentRole;
  inst._permissions = permissions || [];
  inst._denyActions = denyActions || [];
  inst._status = 'registered'; // Start as registered, probe will activate
  inst._timeout = timeout || null;
  inst._sandboxLimits = sandboxLimits || null;
  if (displayModel) inst.displayModel = displayModel;
  if (personaFile) inst.personaFile = personaFile;
  if (bypassCodeExecutionCheck) inst.bypassCodeExecutionCheck = true;
  // Mirror onto inst directly so saveAgentsConfig's instance-field check sees them
  // Phase 1B.3: Migrate legacy `endpoint` into `baseUrl` on load/create
  const normalizedBaseUrl = baseUrl || endpoint || null;
  inst.baseUrl = normalizedBaseUrl;
  inst.endpoint = normalizedBaseUrl;
  if (apiKeyEnv) inst.apiKeyEnv = apiKeyEnv;
  agents[id] = inst;

  log.info('Agent instance created', { agentId: id, provider, role: agentRole, skills: inst.skills.length });

  // Build execution-capable set from provider
  if (EXECUTION_CAPABLE_PROVIDERS.has(provider) || (harness && DESCRIPTOR_HARNESSES[harness])) {
    EXECUTION_CAPABLE.add(id);
    log.debug('Agent added to execution-capable set', { agentId: id, provider, harness: harness || null });
  }

  // Initialize paused state for new agent
  if (!_agentState) _agentState = {};
  _agentState[id] = { paused: false };
  saveAgentState();

  // Create persona directory + scaffold if persona provided
  const synapseDir = join(config.server.projectDir, '.synapse');
  const personaDir = join(synapseDir, 'agents', id);
  mkdirSync(personaDir, { recursive: true });
  let personaRelPath = null;
  if (persona) {
    const personaPath = join(personaDir, 'persona.md');
    withGovernanceWrite(personaPath, (tmpPath) => {
      writeFileSync(tmpPath, persona, 'utf-8');
    });
    const trimmedPersona = typeof persona === 'string' ? persona.trim() : '';
    if (trimmedPersona) {
      registerPersonaHash(id, trimmedPersona);
    }
    invalidateAgentsConfigCache(config);
    personaRelPath = join('.synapse', 'agents', id, 'persona.md');
    log.debug('Agent persona written', { agentId: id, personaPath });
  }

  saveAgentsConfig(config, {
    extraCommitPaths: personaRelPath ? [personaRelPath] : [],
    commitMessage: `synapse: register agent ${id}`,
  });
  log.info('Agent registered', { agentId: id, provider, model: model || 'default', role: agentRole });

  // Fire-and-forget introduction — asks the agent to introduce itself in
  // System/#general. The response posts into chat via _onAgentIntroduced so
  // the user sees their new agent come to life (ok) or sees why it didn't
  // (failed). Status flips to 'active' on any non-empty response within the
  // probe timeout, 'failed' otherwise. See task 10d in init-wizard-design.md.
  log.info('Agent introduction initiated', { agentId: id, status: 'registered' });
  introduceAgent(id, config.server.projectDir).then(result => {
    if (result.ok) {
      inst._status = 'active';
      // Clear any prior validation error on success
      if (inst.lastValidationError) inst.lastValidationError = null;
      log.info('Agent introduced successfully', { agentId: id, status: 'active', provider });
      if (_onAgentIntroduced) {
        try { _onAgentIntroduced(id, inst.name || id, result.response, null); }
        catch (e) { log.warn('Failed to post agent intro to System/#general', { agentId: id, error: e.message }); }
      }
    } else {
      inst._status = 'failed';
      inst.lastValidationError = result.response || 'Introduction failed';
      log.error('Agent introduction failed', { agentId: id, response: result.response });
      if (_onAgentIntroduced) {
        try { _onAgentIntroduced(id, inst.name || id, null, result.response || 'Introduction failed'); }
        catch (e) { log.warn('Failed to post agent intro failure to System/#general', { agentId: id, error: e.message }); }
      }
    }
    saveAgentsConfig(config);
    notifyAgentsUpdated();
  }).catch(err => {
    inst._status = 'failed';
    inst.lastValidationError = err.message || 'Introduction threw';
    log.error('Agent introduction error', { agentId: id, error: err.message, stack: err.stack });
    if (_onAgentIntroduced) {
      try { _onAgentIntroduced(id, inst.name || id, null, err.message || 'Introduction threw'); }
      catch (e) { log.warn('Failed to post agent intro error to System/#general', { agentId: id, error: e.message }); }
    }
    saveAgentsConfig(config);
  });

  return { id, name: inst.name, color: inst.color, model: inst.model, provider, role: agentRole, status: 'registered' };
}

// Re-trigger the introduce-itself flow on an existing agent. Used after a
// failed agent's config is patched (e.g. the user fixed a bad cliPath via the
// settings modal) to give Synapse another shot at spawning the harness without
// requiring a delete + recreate cycle. Mirrors the post-addAgent introduce
// block above — same fire-and-forget pattern, same chat-side effects via
// _onAgentIntroduced, same persistence on resolution.
export function retryIntroduce(agentId, config) {
  config = config || _cachedConfig;
  const inst = agents[agentId];
  if (!inst) {
    log.warn('retryIntroduce: agent not found', { agentId });
    return;
  }
  inst._status = 'registered';
  inst.lastValidationError = null;
  log.info('Agent reintroduction initiated', { agentId, status: 'registered' });
  notifyAgentsUpdated();

  introduceAgent(agentId, config.server.projectDir).then(result => {
    if (result.ok) {
      inst._status = 'active';
      if (inst.lastValidationError) inst.lastValidationError = null;
      log.info('Agent reintroduced successfully', { agentId, status: 'active' });
      if (_onAgentIntroduced) {
        try { _onAgentIntroduced(agentId, inst.name || agentId, result.response, null); }
        catch (e) { log.warn('Failed to post agent reintro to System/#general', { agentId, error: e.message }); }
      }
    } else {
      inst._status = 'failed';
      inst.lastValidationError = result.response || 'Introduction failed';
      log.error('Agent reintroduction failed', { agentId, response: result.response });
      if (_onAgentIntroduced) {
        try { _onAgentIntroduced(agentId, inst.name || agentId, null, result.response || 'Introduction failed'); }
        catch (e) { log.warn('Failed to post agent reintro failure to System/#general', { agentId, error: e.message }); }
      }
    }
    saveAgentsConfig(config);
    notifyAgentsUpdated();
  }).catch(err => {
    inst._status = 'failed';
    inst.lastValidationError = err.message || 'Reintroduction threw';
    log.error('Agent reintroduction error', { agentId, error: err.message, stack: err.stack });
    if (_onAgentIntroduced) {
      try { _onAgentIntroduced(agentId, inst.name || agentId, null, err.message || 'Reintroduction threw'); }
      catch (e) { log.warn('Failed to post agent reintro error to System/#general', { agentId, error: e.message }); }
    }
    saveAgentsConfig(config);
  });
}

export function removeAgent(config, id) {
  if (id === undefined && typeof config === 'string') { id = config; config = undefined; }
  config = config || _cachedConfig;
  if (!agents[id]) throw new Error(`Agent "${id}" not found`);
  
  const agent = agents[id];
  log.info('Agent stopping', { agentId: id, provider: agent.provider, role: agent.role, status: agent._status });
  
  delete agents[id];
  
  EXECUTION_CAPABLE.delete(id);
  log.debug('Agent removed from execution-capable set', { agentId: id });
  
  if (_agentState && _agentState[id]) {
    delete _agentState[id];
    saveAgentState();
    log.debug('Agent state cleared', { agentId: id });
  }
  
  saveAgentsConfig(config);
  invalidateAgentsConfigCache(config);
  log.info('Agent stopped', { agentId: id, provider: agent.provider });
}

export function rollbackAgentConfig(config, agentId) {
  const synapseDir = join(config.server.projectDir, '.synapse');
  const bakFiles = readdirSync(synapseDir)
    .filter(f => f.startsWith('agents.json.bak.'))
    .sort()
    .reverse(); // newest first

  if (bakFiles.length === 0) {
    throw new Error(`no backup files found for agent "${agentId}"`);
  }

  const latestBackup = join(synapseDir, bakFiles[0]);
  let backupConfig;
  try {
    backupConfig = JSON.parse(readFileSync(latestBackup, 'utf-8'));
  } catch (e) {
    throw new Error(`Failed to parse backup file "${bakFiles[0]}": ${e.message}`);
  }

  const backupAgent = backupConfig.agents?.find(a => a.id === agentId);
  if (!backupAgent) {
    throw new Error(`Agent "${agentId}" not found in backup file "${bakFiles[0]}"`);
  }

  let agent = agents[agentId];
  if (!agent) {
    // Restore deleted agent
    const ProviderClass = resolveAgentProviderClass(backupAgent.provider, backupAgent.harness || null);
    if (!ProviderClass) throw new Error(`Unknown provider/harness "${backupAgent.provider}/${backupAgent.harness || ''}" for agent "${agentId}" in backup`);
    agent = new ProviderClass({
      name: backupAgent.name,
      provider: backupAgent.provider,
      model: backupAgent.model,
      color: backupAgent.color,
      projectDir: config.server.projectDir,
    });
    agent.provider = backupAgent.provider;
    agent.harness = backupAgent.harness || null;
    agents[agentId] = agent;
    if (EXECUTION_CAPABLE_PROVIDERS.has(agent.provider) || (agent.harness && DESCRIPTOR_HARNESSES[agent.harness])) {
      EXECUTION_CAPABLE.add(agentId);
    }
  }

  agent.name = backupAgent.name;
  agent.model = backupAgent.model;
  agent.harness = backupAgent.harness || null;
  agent.color = backupAgent.color;
  agent.role = backupAgent.role;
  agent._permissions = backupAgent.permissions || [];
  agent._denyActions = backupAgent.denyActions || [];
  agent._status = backupAgent.status || 'active';
  agent.skills = backupAgent.skills || [];
  agent._timeout = backupAgent.timeout || null;
  agent._sandboxLimits = backupAgent.sandboxLimits || null;

  // Preserve paused state during rollback
  if (_agentState && _agentState[agentId]) {
    // Don't change paused state during rollback
  } else if (_agentState && _agentState[agentId]) {
    _agentState[agentId] = { paused: false };
    saveAgentState();
  }

  saveAgentsConfig(config);
}

export function getConfigHistory(config, agentId, limit = 5) {
  const synapseDir = join(config.server.projectDir, '.synapse');
  const bakFiles = readdirSync(synapseDir)
    .filter(f => f.startsWith('agents.json.bak.'))
    .sort()
    .reverse(); // newest first

  const history = [];
  for (const bakFile of bakFiles) {
    if (history.length >= limit) break;

    const bakPath = join(synapseDir, bakFile);
    let backupConfig;
    try {
      backupConfig = JSON.parse(readFileSync(bakPath, 'utf-8'));
    } catch (e) {
      continue;
    }

    const agent = backupConfig.agents?.find(a => a.id === agentId);
    if (!agent) continue;

    const timestamp = bakFile.replace('agents.json.bak.', '');
    history.push({ timestamp, config: agent });
  }

  return history;
}


const _lastFailedAgentProbeAt = new Map();

/**
 * Bounded, opt-in recovery probe for stale-failed agents.
 *  - Runs only when enabled === true (disabled by default)
 *  - Strictly skips paused agents (status === 'paused' or isAgentPaused(id))
 *  - Skips agents whose provider circuit breaker is open or whose pace window is blocked
 *  - Enforces per-agent probe cooldown (minIntervalMs, default 30m)
 *  - Immediately aborts the sweep if any probe hits exit 143 (shared-pool session eviction)
 */
export async function recoverStaleFailedAgents({
  enabled = false,
  agentMap = agents,
  probeFn = probeAgent,
  checkPaused = isAgentPaused,
  circuitBreaker = null,
  isPaceAllowed = null,
  minIntervalMs = 30 * 60 * 1000,
  now = Date.now(),
  projectDir = undefined,
  onRecovered = null,
  probeHistory = _lastFailedAgentProbeAt,
} = {}) {
  if (enabled !== true) {
    return { probed: [], recovered: [], skipped: ['disabled'], haltedOnExit143: false };
  }
  const probed = [];
  const recovered = [];
  const skipped = [];
  let haltedOnExit143 = false;

  for (const [id, agent] of Object.entries(agentMap || {})) {
    if (!agent) continue;
    const isFailed = (agent._status || agent.registryStatus) === 'failed';
    if (!isFailed) continue;

    if (agent.status === 'paused' || (typeof checkPaused === 'function' && checkPaused(id))) {
      skipped.push({ id, reason: 'paused' });
      continue;
    }
    if (circuitBreaker && typeof circuitBreaker.canRequest === 'function' && !circuitBreaker.canRequest(breakerProviderForAgent(agent))) {
      skipped.push({ id, reason: 'circuit_open' });
      continue;
    }
    if (typeof isPaceAllowed === 'function') {
      const pace = isPaceAllowed(agent.provider, agent.model);
      if (pace && pace.allowed === false) {
        skipped.push({ id, reason: 'pace_blocked' });
        continue;
      }
    }
    const lastProbed = probeHistory.get(id) || 0;
    if (now - lastProbed < minIntervalMs) {
      skipped.push({ id, reason: 'cooldown' });
      continue;
    }

    probeHistory.set(id, now);
    probed.push(id);
    const res = await probeFn(id, projectDir);
    if (agent.status === 'paused' || (typeof checkPaused === 'function' && checkPaused(id))) {
      skipped.push({ id, reason: 'paused_during_probe' });
      continue;
    }
    if ((agent._status || agent.registryStatus) !== 'failed') {
      continue;
    }
    if (res?.ok) {
      agent._status = 'active';
      if ('registryStatus' in agent) agent.registryStatus = 'active';
      recovered.push(id);
      if (typeof onRecovered === 'function') {
        await onRecovered(id, agent);
      }
    } else if (/exit 143/i.test(String(res?.response || ''))) {
      haltedOnExit143 = true;
      break;
    }
  }

  return { probed, recovered, skipped, haltedOnExit143 };
}
