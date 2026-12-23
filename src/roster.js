// Per-project agent roster resolution: specific agents, model-tier classes,
// role-scoped constraints, or ALL. One predicate used by every enforcement
// site (task pickup, planning/decomposition, review) so a roster can never
// mean different things in different places.
//
// RosterSpec shape (all fields optional; absent/null field = no constraint):
//   {
//     agents:  ['alice', 'bob'],            // explicit agent ids
//     classes: ['opus-5', 'gpt-5.6-sol'],   // model-tier classes (see modelClass)
//     roles:   { reviewer: { classes: ['opus-5'] },
//                developer: { agents: ['local-agent'] } }
//   }
// Semantics:
//   - agents + classes are a UNION: an agent is on-roster if its id is listed
//     OR its model class is listed. Both absent = every agent is on-roster.
//   - roles[role], when present for the role being filled, REPLACES the
//     top-level spec for that decision ("only opus-5 reviews" means exactly
//     that, even if the top-level roster is wider).
//   - Legacy: a bare array of ids (the original project.agents feature) is
//     normalized to { agents: [...] }.

/**
 * Derive the model-tier class from an agent's model identifier.
 * GGUF files reduce to family grain (quant level is NOT part of class
 * identity — operator ruling 2026-08-01; it is recorded elsewhere for
 * result interpretation). Provider prefixes and vendor paths are stripped.
 *
 *   'claude-opus-5'                → 'opus-5'
 *   'claude-fable-5'               → 'fable-5'
 *   'gpt-5.6-sol'                  → 'gpt-5.6-sol'
 *   'zai-coding-plan/glm-5.2'      → 'glm-5.2'
 *   'Qwen3.5-27B-UD-Q4_K_XL.gguf'  → 'qwen3.5-27b'
 */
export function modelClass(model) {
  let m = String(model || '').trim();
  if (!m) return null;
  if (/\.gguf$/i.test(m)) {
    m = m.replace(/\.gguf$/i, '');
    // Cut at the first quant/precision token — everything before it is family
    const cut = m.search(/[-_.](UD[-_.])?(I?Q\d|F16|BF16|FP16|F32)/i);
    if (cut > 0) m = m.slice(0, cut);
  } else {
    if (m.includes('/')) m = m.split('/').pop();
    m = m.replace(/^claude-/i, '');
  }
  return m.toLowerCase();
}

const VALID_ROLE_KEYS = new Set(['architect', 'developer', 'reviewer', 'researcher', 'governor']);

function normalizeIdList(value, label) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const out = value.map(v => {
    if (typeof v !== 'string' || !v.trim()) throw new Error(`${label} entries must be non-empty strings`);
    return v.trim();
  });
  return out.length > 0 ? out : null;
}

/**
 * Normalize any accepted roster input to a canonical spec or null (= ALL).
 * Accepts: null | string[] (legacy) | { agents?, classes?, roles? }.
 * Throws on malformed input — callers surface this as a 400.
 */
export function normalizeRosterSpec(input) {
  if (input === undefined || input === null) return null;
  if (Array.isArray(input)) {
    const agents = normalizeIdList(input, 'agents');
    return agents ? { agents, classes: null, roles: null } : null;
  }
  if (typeof input !== 'object') throw new Error('roster must be null, an array of agent ids, or a spec object');
  const agents = normalizeIdList(input.agents, 'roster.agents');
  const classes = normalizeIdList(input.classes, 'roster.classes')?.map(c => c.toLowerCase()) ?? null;
  let roles = null;
  if (input.roles !== undefined && input.roles !== null) {
    if (typeof input.roles !== 'object' || Array.isArray(input.roles)) {
      throw new Error('roster.roles must be an object of { role: { agents?, classes? } }');
    }
    roles = {};
    for (const [role, sub] of Object.entries(input.roles)) {
      if (!VALID_ROLE_KEYS.has(role)) throw new Error(`roster.roles has unknown role "${role}"`);
      if (typeof sub !== 'object' || sub === null || Array.isArray(sub)) {
        throw new Error(`roster.roles.${role} must be an object with agents/classes`);
      }
      const rAgents = normalizeIdList(sub.agents, `roster.roles.${role}.agents`);
      const rClasses = normalizeIdList(sub.classes, `roster.roles.${role}.classes`)?.map(c => c.toLowerCase()) ?? null;
      if (rAgents || rClasses) roles[role] = { agents: rAgents, classes: rClasses };
    }
    if (Object.keys(roles).length === 0) roles = null;
  }
  if (!agents && !classes && !roles) return null;
  return { agents, classes, roles };
}

function matchesFlat(flat, agentId, agentDef) {
  const byId = flat.agents?.includes(agentId) || false;
  const byClass = flat.classes ? flat.classes.includes(modelClass(agentDef?.model)) : false;
  // A flat spec with neither agents nor classes constrains nothing.
  if (!flat.agents && !flat.classes) return true;
  return byId || byClass;
}

/**
 * The single roster predicate. `role` is the role being filled for THIS
 * decision (subtask.suggestedRole, 'architect' for planning, 'reviewer' for
 * review selection); pass null when no role applies.
 */
const ROSTER_ROLE_ALIASES = Object.freeze({
  implementer: 'developer',
  executor: 'developer',
  strategist: 'architect',
});

export function toRosterRoleKey(role) {
  if (typeof role !== 'string' || !role.trim()) return null;
  const norm = role.trim().toLowerCase();
  return ROSTER_ROLE_ALIASES[norm] || norm;
}

export function rosterAllowsAgent(spec, agentId, agentDef, role = null) {
  // Tolerate un-migrated legacy arrays reaching the predicate directly.
  if (Array.isArray(spec)) spec = spec.length ? { agents: spec, classes: null, roles: null } : null;
  if (!spec) return true; // null spec = ALL agents
  const roleKey = toRosterRoleKey(role);
  if (roleKey && spec.roles && spec.roles[roleKey]) {
    return matchesFlat(spec.roles[roleKey], agentId, agentDef);
  }
  return matchesFlat(spec, agentId, agentDef);
}

/** Resolve a spec to the concrete agent ids allowed (for a role, if given). */
export function resolveRosterAgentIds(spec, agentsMap, role = null) {
  const ids = Object.keys(agentsMap || {});
  if (!spec || (Array.isArray(spec) && spec.length === 0)) return ids;
  return ids.filter(id => rosterAllowsAgent(spec, id, agentsMap[id], role));
}

/**
 * Project-level pre-filter: is this agent allowed under ANY role of the spec?
 * (A role entry can widen beyond the top-level spec — "opus only reviews" on
 * a sol-only project — so a top-level-only check would wrongly exclude the
 * reviewer at project granularity.)
 */
export function rosterAllowsAgentAnyRole(spec, agentId, agentDef) {
  if (Array.isArray(spec)) spec = spec.length ? { agents: spec, classes: null, roles: null } : null;
  if (!spec) return true;
  if (rosterAllowsAgent(spec, agentId, agentDef, null)) return true;
  for (const role of Object.keys(spec.roles || {})) {
    if (rosterAllowsAgent(spec, agentId, agentDef, role)) return true;
  }
  return false;
}

/** Distinct classes present in an agents map — for the UI class picker. */
export function availableClasses(agentsMap) {
  const seen = new Map(); // class → [agentIds]
  for (const [id, def] of Object.entries(agentsMap || {})) {
    const cls = modelClass(def?.model);
    if (!cls) continue;
    if (!seen.has(cls)) seen.set(cls, []);
    seen.get(cls).push(id);
  }
  return [...seen.entries()].map(([cls, agentIds]) => ({ class: cls, agentIds })).sort((a, b) => a.class.localeCompare(b.class));
}

/**
 * Extract all explicitly referenced agent IDs from a raw or normalized RosterSpec.
 */
export function collectRosterAgentIds(rosterInput) {
  if (!rosterInput) return [];
  if (Array.isArray(rosterInput)) return rosterInput.filter(v => typeof v === 'string');
  if (typeof rosterInput !== 'object') return [];
  const ids = new Set();
  if (Array.isArray(rosterInput.agents)) {
    for (const a of rosterInput.agents) if (typeof a === 'string') ids.add(a);
  }
  if (rosterInput.roles && typeof rosterInput.roles === 'object') {
    for (const sub of Object.values(rosterInput.roles)) {
      if (sub && Array.isArray(sub.agents)) {
        for (const a of sub.agents) if (typeof a === 'string') ids.add(a);
      }
    }
  }
  return [...ids];
}

/**
 * Execution chains DOWN (spec §4):
 * Start at `projectId`, walk up `parentProjectId` ancestors until a project
 * defines an explicit roster (including explicit `null` = ALL, distinguished
 * from omitted/inherited via `rosterInherited === true`), or fall back to ALL (`null`).
 * Detects ancestry cycles and throws rather than looping infinitely.
 */
export function resolveEffectiveRosterChain(projectId, getProjectFn) {
  const visited = new Set();
  let curId = projectId;
  let inheritingFromChild = false;
  while (curId) {
    if (visited.has(curId)) {
      throw new Error(`Project ancestry cycle detected at "${curId}"`);
    }
    visited.add(curId);
    const proj = typeof getProjectFn === 'function' ? getProjectFn(curId) : null;
    if (!proj) {
      if (inheritingFromChild) {
        throw new Error(`Broken project ancestry: missing parent "${curId}" while resolving inherited roster for "${projectId}"`);
      }
      throw new Error(`Project not found while resolving roster: "${curId}"`);
    }
    if (proj.rosterInherited === true) {
      if (!proj.parentProjectId) {
        throw new Error(`Broken project ancestry: project "${curId}" has rosterInherited=true without parentProjectId`);
      }
      inheritingFromChild = true;
      curId = proj.parentProjectId;
      continue;
    }
    return {
      roster: proj.agents ?? null,
      sourceProjectId: curId,
      inherited: curId !== projectId,
    };
  }
  throw new Error(`Unresolved inherited roster chain for project "${projectId}"`);
}

/**
 * Resolve parameter defaults along the ancestor chain from root -> ... -> parent
 * plus the selected project's own params, matching `resolveLoopParams` precedence:
 * manifest defaults < root ancestor < ... < parent < selected project < run params.
 */
export function resolveAncestorParams(projectId, getProjectFn) {
  const chain = [];
  const visited = new Set();
  let curId = projectId;
  while (curId) {
    if (visited.has(curId)) {
      throw new Error(`Project ancestry cycle detected at "${curId}"`);
    }
    visited.add(curId);
    const proj = typeof getProjectFn === 'function' ? getProjectFn(curId) : null;
    if (!proj) break;
    chain.push({ id: curId, params: (proj.params && typeof proj.params === 'object' && !Array.isArray(proj.params)) ? proj.params : {} });
    curId = proj.parentProjectId || null;
  }
  if (chain.length === 0) return { ancestorDefaults: [], projectDefaults: {} };
  const ordered = chain.reverse(); // root -> ... -> target
  const projectDefaults = ordered[ordered.length - 1].params;
  const ancestorDefaults = ordered.slice(0, -1).map(c => c.params);
  return { ancestorDefaults, projectDefaults };
}

/**
 * Visibility chains UP (spec §4):
 * Summarizes authorized descendants' effective agents and Loop counts labeled
 * by scope for display on a parent project page. Purely read-only — NEVER
 * expands the parent's own execution roster or grants child access.
 */
export function resolveDescendantVisibility(parentId, projectsList, agentsMap, { loopCountsByProject = {}, authorizedProjectIds = null } = {}) {
  const byId = new Map();
  for (const p of (projectsList || [])) {
    const id = p.id || p.name;
    if (id) byId.set(id, p);
  }
  const getProj = (id) => byId.get(id) || null;

  // Collect all descendants of parentId safely (cycle-guarded)
  const descendants = [];
  for (const [id, proj] of byId.entries()) {
    if (id === parentId) continue;
    const seen = new Set([id]);
    let cur = proj.parentProjectId || null;
    let isDescendant = false;
    while (cur) {
      if (cur === parentId) { isDescendant = true; break; }
      if (seen.has(cur)) break;
      seen.add(cur);
      cur = byId.get(cur)?.parentProjectId || null;
    }
    if (!isDescendant) continue;
    if (authorizedProjectIds && !authorizedProjectIds.has(id)) continue;

    const eff = resolveEffectiveRosterChain(id, getProj);
    const effectiveAgentIds = Object.keys(agentsMap || {}).filter(aid =>
      rosterAllowsAgentAnyRole(eff.roster, aid, agentsMap[aid])
    );
    const loopCount = Number(loopCountsByProject[id] || 0);
    descendants.push({
      id,
      slug: proj.slug || null,
      displayName: proj.displayName || id,
      parentProjectId: proj.parentProjectId,
      workspaceMode: proj.workspaceMode || null,
      projectDir: proj.projectDir || null,
      params: proj.params || {},
      rosterInherited: proj.rosterInherited === true,
      roster: proj.agents ?? null,
      effectiveRoster: eff.roster,
      effectiveRosterSource: eff.sourceProjectId,
      effectiveAgentIds,
      loopCount,
    });
  }
  descendants.sort((a, b) => a.id.localeCompare(b.id));
  const totalDescendantLoops = descendants.reduce((sum, d) => sum + d.loopCount, 0);
  const effectiveAgentsByScope = descendants.map(d => ({
    scopeProjectId: d.id,
    displayName: d.displayName,
    agentIds: d.effectiveAgentIds,
    rosterSource: d.effectiveRosterSource,
  }));
  return {
    parentId,
    descendants,
    totalDescendantLoops,
    effectiveAgentsByScope,
  };
}
