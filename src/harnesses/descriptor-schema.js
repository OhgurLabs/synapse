// descriptor-schema.js — Harness Descriptor schema + validation for BYOH.
//
// This is the data contract that lets users (and Synapse's own registry)
// describe a CLI agent harness as configuration. The unified CliAgentRunner
// in src/agents/cli-runner.js consumes a descriptor + agent config and
// dispatches; no per-harness JavaScript is needed.
//
// Design principles (converged via 3-agent / 3-round deliberation on
// 2026-05-31, captured in noble-popping-metcalfe.md):
//
//   1. Descriptors hold STATIC VALUES + NAMED STRATEGY IDs only. No inline
//      code, no eval, no shell snippets.
//   2. Strategies are MAINTAINER-SHIPPED. The runner ships a closed library
//      of strategies (prompt modes, response sources, token sources). Adding
//      a new strategy is a code change in Synapse, reviewed normally.
//   3. The ESCAPE HATCH is a named adapter module loaded from a known path
//      with a typed interface — bounded extension, not arbitrary scripts.
//   4. Provider participation is OPT-IN. A descriptor starts isolated (runs
//      as an agent but doesn't join routing/failover/circuit-breakers).
//      Routable promotion requires capability declarations + smoke test.
//
// This module is pure data + validation. The runner imports it for schema
// checks; the registry uses it to declare known harnesses.

import { existsSync, statSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

// ─── Strategy catalogs ──────────────────────────────────────────────────────
// These are the values the runner KNOWS how to consume. Anything outside
// these enums must use a named adapter module instead.

export const PROMPT_MODES = Object.freeze([
  'flag',                  // claude/gemini/grok: `-p <msg>`
  'positional-last',       // codex/omp: args end with the message; `--` before a dash-leading message
  'stdin-heredoc',         // opencode: `sh -c 'cat <<X | binary args\n<msg>\nX\n'`
]);

export const RESPONSE_SOURCES = Object.freeze([
  'stdout-text',           // plain text on stdout (claude default)
  'stdout-json',           // single JSON object on stdout (grok)
  'stdout-ndjson',         // newline-delimited JSON events (codex)
  'stdout-event-stream',   // typed event stream with text/step_finish/error (opencode)
  'stdout-text-regex',     // plain text plus line-substring filtering (gemini)
  'stdout-text-marker',    // extract text BETWEEN start/end markers (aider's ► **ANSWER** ... Tokens:)
  'stdout-omp-json',       // omp -p --mode json NDJSON (turn_end / agent_end)
  'stdout-claude-events',  // Claude chat stream-json (partial events / result)
  'stdout-grok-stream',    // grok chat --output-format streaming-json NDJSON (text / end / error)
]);

export const TOKEN_SOURCES = Object.freeze([
  'stderr-regex',          // grep tokens out of stderr lines (claude)
  'stdout-text-regex',     // grep tokens out of stdout text via regex (aider's "Tokens: X sent, Y received")
  'stdout-json-field',     // pull tokens from a known JSON field path
  'stdout-ndjson-event',   // pull tokens from a typed event in NDJSON stream
  'stdout-event-stream',   // pull tokens from a typed event in the opencode-style stream
  'disk-file',             // read tokens from a session-state file on disk after dispatch (grok)
  'stdout-omp-json',       // sum usage across turn_end / agent_end in omp --mode json
  'estimate',              // fall back to chars/4 estimate from text length
]);

export const EXIT_CODE_BEHAVIORS = Object.freeze([
  'strict-fail',           // non-zero exit -> error
  'lenient-if-parsed',     // ignore non-zero if we already parsed a response
]);

export const CONTINUATION_STRATEGIES = Object.freeze([
  'none',                  // CLI is one-shot, no session state
  'session-file',          // CLI writes a session file at a known path
  'session-id-flag',       // CLI returns a session ID; pass back via flag
  // We GENERATE the id and hand it to the CLI, rather than discovering one it
  // emitted. Distinct from 'session-id-flag' in the direction of travel, which
  // is what makes it usable for harnesses that print nothing parseable: claude
  // takes `--session-id <uuid>` on the first call and `--resume <uuid>` after.
  // Requires continuation.idFlag and continuation.resumeFlag.
  'session-id-provided',
  'history-dir',           // CLI maintains a history directory we point at
]);

export const IDENTITY_MODES = Object.freeze([
  'isolated',              // default: runs as agent, NOT a routable provider
  'routable',              // opted-in: participates in failover/circuit-breakers/analytics
]);

export const TOKEN_REPORTING = Object.freeze(['exact', 'estimated', 'none']);

// ─── Strategy library reference ─────────────────────────────────────────────
// The runner attaches its actual implementations; this is just the names
// the validator accepts. Strategies live in src/agents/response-parsers.js
// and src/agents/token-readers.js.

/**
 * Expand `~` and basic `${...}` placeholders in a descriptor path.
 * Placeholders supported: `${cwd}`, `${sessionId}`, `${home}`.
 * Returns the literal path otherwise — placeholder substitution happens
 * at dispatch time by the runner, not here.
 */
export function expandHome(p) {
  if (!p || typeof p !== 'string') return p;
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  if (p === '~') return homedir();
  return p;
}

// ─── Schema field-by-field validation ───────────────────────────────────────

function isStr(v) { return typeof v === 'string'; }
function isBool(v) { return typeof v === 'boolean'; }
function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function isStrArr(v) { return Array.isArray(v) && v.every(isStr); }

/**
 * Validate a harness descriptor. Returns { ok: true, descriptor: normalized }
 * on success; { ok: false, errors: [string] } on failure. NEVER throws.
 *
 * Normalization applies defaults for fields the caller omitted so the runner
 * can rely on every field being present.
 */
export function validateDescriptor(input) {
  const errors = [];
  const push = (msg) => errors.push(msg);

  if (!isObj(input)) return { ok: false, errors: ['descriptor must be an object'] };

  const d = { ...input }; // shallow clone so we can fill defaults

  // ── Identity (required) ──
  if (!isStr(d.id) || d.id.length === 0) push('id: required string');
  if (!isStr(d.label) || d.label.length === 0) push('label: required string');

  // ── Binary discovery ──
  if (!isStrArr(d.binaries) || d.binaries.length === 0) {
    push('binaries: required non-empty string array');
  }
  if (d.knownPaths != null && !isStrArr(d.knownPaths)) {
    push('knownPaths: must be string array');
  }
  d.knownPaths = d.knownPaths || [];
  if (d.minVersion != null && !isStr(d.minVersion)) push('minVersion: must be string');
  if (d.maxVersion != null && !isStr(d.maxVersion)) push('maxVersion: must be string');

  // ── Invocation ──
  if (d.subcommand != null && !isStr(d.subcommand)) push('subcommand: must be string or null');
  if (!PROMPT_MODES.includes(d.promptMode)) {
    push(`promptMode: must be one of ${PROMPT_MODES.join(', ')}`);
  }
  if (d.promptMode === 'flag') {
    if (!isStr(d.promptFlag)) push('promptFlag: required when promptMode=flag');
  }
  // false: raw positional unless the message starts with '-'. Omitted or true:
  // always emit `--` before a positional-last message (buildArgs).
  if (d.positionalSeparator != null && !isBool(d.positionalSeparator)) {
    push('positionalSeparator: must be boolean');
  }
  if (d.modelFlag != null && !isStr(d.modelFlag)) push('modelFlag: must be string or null');
  if (d.outputFormatArgs != null && !isStrArr(d.outputFormatArgs)) {
    push('outputFormatArgs: must be string array');
  }
  d.outputFormatArgs = d.outputFormatArgs || [];

  // Optional flags + defaults
  if (d.bypassPermissionsFlag != null && !isStr(d.bypassPermissionsFlag)) {
    push('bypassPermissionsFlag: must be string or null');
  }
  if (d.maxTurnsFlag != null && !isStr(d.maxTurnsFlag)) {
    push('maxTurnsFlag: must be string or null');
  }
  if (d.chromeFlag != null && !isStr(d.chromeFlag)) {
    push('chromeFlag: must be string or null');
  }
  if (d.optionalFlags != null) {
    if (!Array.isArray(d.optionalFlags)) push('optionalFlags: must be array');
    else d.optionalFlags.forEach((f, i) => {
      if (!isObj(f)) push(`optionalFlags[${i}]: must be object`);
      else if (!isStr(f.flag) || !isStr(f.sourceKey)) {
        push(`optionalFlags[${i}]: must have { flag: string, sourceKey: string }`);
      }
    });
  }
  d.optionalFlags = d.optionalFlags || [];
  if (d.envDelete != null && !isStrArr(d.envDelete)) push('envDelete: must be string array');
  d.envDelete = d.envDelete || [];

  // ── Extraction ──
  if (!RESPONSE_SOURCES.includes(d.responseSource)) {
    push(`responseSource: must be one of ${RESPONSE_SOURCES.join(', ')}`);
  }
  if (d.chatResponseSource != null && !RESPONSE_SOURCES.includes(d.chatResponseSource)) {
    push(`chatResponseSource: must be one of ${RESPONSE_SOURCES.join(', ')}`);
  }
  if (d.chatStreamingArgs != null && !isStrArr(d.chatStreamingArgs)) {
    push('chatStreamingArgs: must be string array');
  }
  if (d.responseTextField != null && !isStr(d.responseTextField)) {
    push('responseTextField: must be string or null');
  }
  if (d.responseCleanLines != null && !isStrArr(d.responseCleanLines)) {
    push('responseCleanLines: must be string array');
  }
  d.responseCleanLines = d.responseCleanLines || [];
  // stdout-text-marker requires a start marker; end marker optional
  if (d.responseSource === 'stdout-text-marker') {
    if (!isStr(d.responseStartMarker) || !d.responseStartMarker) {
      push('responseStartMarker: required non-empty string when responseSource is stdout-text-marker');
    }
    if (d.responseEndMarker != null && !isStr(d.responseEndMarker)) {
      push('responseEndMarker: must be string or null');
    }
  }

  if (!isObj(d.tokenSource)) {
    push('tokenSource: required object');
  } else {
    if (!TOKEN_SOURCES.includes(d.tokenSource.type)) {
      push(`tokenSource.type: must be one of ${TOKEN_SOURCES.join(', ')}`);
    }
    // type-specific field checks
    if (d.tokenSource.type === 'stderr-regex') {
      if (d.tokenSource.patterns != null && !isObj(d.tokenSource.patterns)) {
        push('tokenSource.patterns: must be object with input/output regex arrays');
      }
    } else if (d.tokenSource.type === 'stdout-text-regex') {
      // Token reader expects inputRegex + outputRegex strings (not the
      // multi-pattern object stderr-regex accepts). Both required so we
      // know the descriptor isn't half-configured.
      if (!isStr(d.tokenSource.inputRegex) || !isStr(d.tokenSource.outputRegex)) {
        push('tokenSource: stdout-text-regex requires inputRegex + outputRegex strings');
      }
    } else if (d.tokenSource.type === 'stdout-json-field') {
      if (!isStr(d.tokenSource.inputField) && !isStr(d.tokenSource.outputField)) {
        push('tokenSource: stdout-json-field requires inputField and/or outputField');
      }
    } else if (d.tokenSource.type === 'disk-file') {
      if (!isStr(d.tokenSource.path)) push('tokenSource.path: required for disk-file');
      if (!isStr(d.tokenSource.inputField) && !isStr(d.tokenSource.combinedField)) {
        push('tokenSource: disk-file requires inputField or combinedField');
      }
    }
  }

  if (!EXIT_CODE_BEHAVIORS.includes(d.exitCodeBehavior)) {
    push(`exitCodeBehavior: must be one of ${EXIT_CODE_BEHAVIORS.join(', ')}`);
  }

  // ── Continuation (optional but recommended) ──
  if (d.continuation != null) {
    if (!isObj(d.continuation)) push('continuation: must be object');
    else if (!CONTINUATION_STRATEGIES.includes(d.continuation.strategy)) {
      push(`continuation.strategy: must be one of ${CONTINUATION_STRATEGIES.join(', ')}`);
    }
  }
  d.continuation = d.continuation || { strategy: 'none' };

  // ── Capabilities ──
  if (d.capabilities != null && !isObj(d.capabilities)) push('capabilities: must be object');
  d.capabilities = {
    execution: true,
    streaming: false,
    tokenReporting: 'estimated',
    synapseSandboxCompatible: true,
    supportsBypassPermissions: false,
    baseUrlOverride: null,
    ...(d.capabilities || {}),
    supportsMaxTurns: Boolean(d.maxTurnsFlag),
  };
  if (!TOKEN_REPORTING.includes(d.capabilities.tokenReporting)) {
    push(`capabilities.tokenReporting: must be one of ${TOKEN_REPORTING.join(', ')}`);
  }
  const ndRes = validateNativeDelegation(d.capabilities.nativeDelegation);
  if (!ndRes.ok) {
    for (const e of ndRes.errors) push(e);
  }
  d.capabilities.nativeDelegation = ndRes.nativeDelegation;

  // ── Identity / governance ──
  if (d.identity != null && !isObj(d.identity)) push('identity: must be object');
  d.identity = {
    mode: 'isolated',
    providers: [],
    promotionStatus: 'local-only',
    ...(d.identity || {}),
  };
  if (!IDENTITY_MODES.includes(d.identity.mode)) {
    push(`identity.mode: must be one of ${IDENTITY_MODES.join(', ')}`);
  }
  if (d.identity.mode === 'routable') {
    if (!Array.isArray(d.identity.providers) || d.identity.providers.length === 0) {
      push('identity.mode=routable requires at least one identity.providers entry');
    }
  }

  // ── Adapter (escape hatch — NAMED MODULE ONLY, never inline code) ──
  if (d.adapter != null) {
    if (!isObj(d.adapter)) push('adapter: must be object or null');
    else {
      if (!isStr(d.adapter.module)) push('adapter.module: required string (path or local:// URL)');
      if (!isStr(d.adapter.export)) push('adapter.export: required string (named export)');
      // hard rule: no inline code fields allowed
      for (const banned of ['script', 'code', 'eval', 'fn', 'callback']) {
        if (banned in d.adapter) {
          push(`adapter.${banned}: descriptors must NOT contain inline code; use adapter.module + adapter.export instead`);
        }
      }
    }
  }
  d.adapter = d.adapter || null;

  // ── Metadata ──
  if (d.defaultModels != null && !isStrArr(d.defaultModels)) {
    push('defaultModels: must be string array');
  }
  d.defaultModels = d.defaultModels || [];
  if (d.modelLabels != null) {
    if (!isObj(d.modelLabels) || !Object.values(d.modelLabels).every(isStr)) {
      push('modelLabels: must be an object mapping model IDs to strings');
    }
  }
  d.modelLabels = d.modelLabels || {};
  if (d.baseUrlEnv != null && !isStr(d.baseUrlEnv)) push('baseUrlEnv: must be string or null');
  d.baseUrlEnv = d.baseUrlEnv ?? null;

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, descriptor: d };
}

/**
 * Probe whether a descriptor's binary is reachable on the current host.
 * Returns { found, path, version? }. Used at registration time to refuse
 * routable promotion when the binary doesn't actually resolve.
 *
 * This is a thin wrapper around the existing resolveBinary in src/agents/resolve-bin.js
 * — we duplicate the path-walking here so descriptor-schema.js stays in the harnesses
 * tree (no circular deps with agents/).
 */
export function probeBinary(desc) {
  for (const name of desc.binaries) {
    // Try as absolute / relative path first
    if (name.includes('/')) {
      const abs = expandHome(name);
      if (existsSync(abs)) return { found: true, path: abs };
    }
  }
  for (const fallback of desc.knownPaths) {
    const abs = expandHome(fallback);
    try {
      if (existsSync(abs) && statSync(abs).isFile()) return { found: true, path: abs };
    } catch { /* swallow */ }
  }
  return { found: false, path: null };
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const NATIVE_DELEGATION_KEYS = new Set(['swarm', 'teamwork']);
const NATIVE_MODE_KEYS = new Set([
  'verifiedBuild', 'invocation', 'maxWorkers', 'leaderConsumesSlot',
  'canBoundInnerSessions', 'canPropagateCancel', 'canScopeCredentials',
  'workerLimit', 'cancellation', 'credentials', 'recursion', 'output',
]);
const VERIFIED_BUILD_KEYS = new Set(['version', 'executableSha256']);
const INVOCATION_KEYS = new Set(['argv', 'promptInput']);
const SHELL_TEMPLATE_RE = /[;|&`$<>]|\r|\n/;

/**
 * Validate a single closed NativeMode capability object (Phase 3 Pillar 2).
 * Returns { ok, errors, mode } — `null` is valid and represents unavailable/unverified.
 */
export function validateNativeDelegationMode(modeSpec, label = 'nativeDelegation') {
  if (modeSpec === null || modeSpec === undefined) {
    return { ok: true, errors: [], mode: null };
  }
  const errors = [];
  const push = (msg) => errors.push(`${label}: ${msg}`);
  if (typeof modeSpec !== 'object' || Array.isArray(modeSpec)) {
    push('must be an object or null');
    return { ok: false, errors, mode: null };
  }
  for (const k of Object.keys(modeSpec)) {
    if (!NATIVE_MODE_KEYS.has(k)) push(`unknown field "${k}"`);
  }

  // verifiedBuild
  const vb = modeSpec.verifiedBuild;
  if (!vb || typeof vb !== 'object' || Array.isArray(vb)) {
    push('verifiedBuild must be an object { version, executableSha256 }');
  } else {
    for (const k of Object.keys(vb)) {
      if (!VERIFIED_BUILD_KEYS.has(k)) push(`verifiedBuild: unknown field "${k}"`);
    }
    if (typeof vb.version !== 'string' || !vb.version.trim()) push('verifiedBuild.version must be a non-empty string');
    if (typeof vb.executableSha256 !== 'string' || !SHA256_HEX_RE.test(vb.executableSha256)) {
      push('verifiedBuild.executableSha256 must be a 64-char lowercase hex sha256');
    }
  }

  // invocation
  const inv = modeSpec.invocation;
  if (!inv || typeof inv !== 'object' || Array.isArray(inv)) {
    push('invocation must be an object { argv, promptInput }');
  } else {
    for (const k of Object.keys(inv)) {
      if (!INVOCATION_KEYS.has(k)) push(`invocation: unknown field "${k}"`);
    }
    if (!Array.isArray(inv.argv) || inv.argv.length === 0 || !inv.argv.every(a => typeof a === 'string' && a.length > 0)) {
      push('invocation.argv must be a non-empty array of non-empty literal strings');
    } else {
      let slotCount = 0;
      for (const a of inv.argv) {
        if (SHELL_TEMPLATE_RE.test(a)) push(`invocation.argv contains prohibited shell syntax: "${a}"`);
        const matches = a.match(/\{innerLimit\}/g);
        if (matches) slotCount += matches.length;
        // Reject any arbitrary template placeholders other than {innerLimit}
        const otherPlaceholders = a.replace(/\{innerLimit\}/g, '').match(/\{[^}]*\}/g);
        if (otherPlaceholders) push(`invocation.argv contains unsupported template placeholder: "${a}"`);
      }
      if (slotCount !== 1) push(`invocation.argv must contain exactly one {innerLimit} slot (found ${slotCount})`);
    }
    if (inv.promptInput !== 'stdin') push('invocation.promptInput must be "stdin"');
  }

  if (!Number.isInteger(modeSpec.maxWorkers) || modeSpec.maxWorkers < 1) {
    push('maxWorkers must be a positive integer >= 1');
  }
  if (typeof modeSpec.leaderConsumesSlot !== 'boolean') {
    push('leaderConsumesSlot must be a boolean');
  }
  if (modeSpec.canBoundInnerSessions !== true) push('canBoundInnerSessions must be literally true');
  if (modeSpec.canPropagateCancel !== true) push('canPropagateCancel must be literally true');
  if (modeSpec.canScopeCredentials !== true) push('canScopeCredentials must be literally true');
  if (modeSpec.workerLimit !== 'hard_concurrent_limit') push('workerLimit must be "hard_concurrent_limit"');
  if (modeSpec.cancellation !== 'owned_tree_with_exit_barrier') push('cancellation must be "owned_tree_with_exit_barrier"');
  if (modeSpec.credentials !== 'attempt_scoped_single_identity') push('credentials must be "attempt_scoped_single_identity"');
  if (modeSpec.recursion !== 'disabled') push('recursion must be "disabled"');
  if (modeSpec.output !== 'assigned_branch_committed') push('output must be "assigned_branch_committed"');

  if (errors.length > 0) return { ok: false, errors, mode: null };
  return { ok: true, errors: [], mode: structuredClone(modeSpec) };
}

export function validateNativeDelegation(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, errors: [], nativeDelegation: { swarm: null, teamwork: null } };
  }
  const errors = [];
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['capabilities.nativeDelegation: must be an object or null'], nativeDelegation: { swarm: null, teamwork: null } };
  }
  for (const k of Object.keys(raw)) {
    if (!NATIVE_DELEGATION_KEYS.has(k)) {
      errors.push(`capabilities.nativeDelegation: unknown key "${k}" (allowed: swarm, teamwork)`);
    }
  }
  const sw = validateNativeDelegationMode(raw.swarm ?? null, 'capabilities.nativeDelegation.swarm');
  const tw = validateNativeDelegationMode(raw.teamwork ?? null, 'capabilities.nativeDelegation.teamwork');
  errors.push(...sw.errors, ...tw.errors);
  if (errors.length > 0) return { ok: false, errors, nativeDelegation: { swarm: null, teamwork: null } };
  return { ok: true, errors: [], nativeDelegation: { swarm: sw.mode, teamwork: tw.mode } };
}
