// Harness registry — catalog of CLI agent harnesses Synapse knows how to
// detect and inject endpoint overrides for.
//
// Two axes represented here:
//   - harness  = the binary Synapse spawns (claudecode, codex, opencode, ...)
//   - provider = the routing/backend label already used across the codebase
//                (claude, codex, glm, ollama, llama, gemini).
// One harness can back multiple providers — opencode backs glm + ollama + llama.
//
// This module is pure data + detection. No spawn logic (lives in src/agents/*.js),
// no install/update/diagnostic behavior (explicitly out of scope — see
// docs/init-wizard-design.md decision #9), no auth handling.

import { execSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { validateNativeDelegation } from './descriptor-schema.js';
import { legacyStaticFor } from '../provider-inference.js';

// Legacy detection-catalog ID aliases (catalog id -> descriptor id).
// Preserves 'claudecode'/'gemini-cli' lookup compatibility while consolidating
// HARNESSES onto DESCRIPTORS (CORE-15).
export const HARNESS_CATALOG_ALIASES = Object.freeze({
  claude: 'claudecode',
  gemini: 'gemini-cli',
});
const CATALOG_TO_DESCRIPTOR_ID = Object.freeze(
  Object.fromEntries(Object.entries(HARNESS_CATALOG_ALIASES).map(([descId, catId]) => [catId, descId]))
);

// Non-descriptor detection stubs (no execution descriptor shipped yet).
const DETECTION_ONLY_HARNESSES = Object.freeze([
  {
    id: 'droid',
    managesOwnAuth: true,
    label: 'Droid',
    binaries: ['droid'],
    knownPaths: ['/opt/droid/bin/droid', '~/.droid/bin/droid'],
    baseUrlEnv: null, // Factory-managed, no documented override
    providers: ['droid'],
    defaultModels: [],
  },
  {
    id: 'goose',
    managesOwnAuth: true,
    label: 'Goose',
    binaries: ['goose'],
    knownPaths: ['~/.local/bin/goose', '/usr/local/bin/goose'],
    baseUrlEnv: null, // Goose uses provider config file
    providers: ['goose'],
    defaultModels: [],
  },
  {
    id: 'plandex',
    managesOwnAuth: false,
    label: 'Plandex',
    binaries: ['plandex'],
    knownPaths: ['~/.local/bin/plandex', '/usr/local/bin/plandex'],
    baseUrlEnv: null,
    providers: ['plandex'],
    defaultModels: [],
  },
  {
    id: 'amp',
    managesOwnAuth: false,
    label: 'Amp Code',
    binaries: ['amp'],
    knownPaths: ['~/.local/bin/amp', '/usr/local/bin/amp'],
    baseUrlEnv: null, // Sourcegraph-managed
    providers: ['amp'],
    defaultModels: [],
  },
]);

// ─── Harness descriptors (BYOH Phase 1+) ────────────────────────────────────
// The new descriptor-driven path. These are consumed by CliAgent in
// src/agents/cli-runner.js — no per-CLI JavaScript needed.
//
// Schema: see src/harnesses/descriptor-schema.js for full field reference.
//
// Phase 1: grok-cli only. Phase 2 will migrate claude/codex/gemini/opencode
// from their bespoke classes into descriptors here. Phase 3 exposes the UI
// dropdown sourced from this array.
//
// To add a new harness: drop a descriptor entry. No code changes elsewhere.
export const DESCRIPTORS = [

  // ─── Phase 2 — bespoke 4 migrated to descriptors ──────────────────────────
  // claude.js / codex.js / gemini.js / opencode.js still exist on disk for
  // back-compat. The PROVIDERS map in src/orchestrator/agents.js prefers the
  // descriptor-backed wrapper when present (see DESCRIPTOR_PROVIDERS spread).
  // Phase 4 will delete the bespoke .js files once parity has soaked.

  // CLAUDE — Anthropic's Claude Code CLI (mirrors src/agents/claude.js)
  {
    id: 'claude',
    label: 'Claude Code',
    managesOwnAuth: true,
    binaries: ['claudecode', 'claude'],
    knownPaths: ['~/.claude/local/claudecode', '~/.local/bin/claude', '/usr/local/bin/claude'],
    subcommand: null,
    promptMode: 'flag',
    promptFlag: '-p',
    modelFlag: '--model',
    outputFormatArgs: [],                    // Claude Code prints plain text by default
    bypassPermissionsFlag: '--dangerously-skip-permissions',
    maxTurnsFlag: '--max-turns',
    chromeFlag: '--chrome',
    optionalFlags: [],
    envDelete: ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'],
    responseSource: 'stdout-text',
    chatStreamingArgs: ['--output-format', 'stream-json', '--verbose', '--include-partial-messages'],
    chatResponseSource: 'stdout-claude-events',
    responseTextField: null,
    responseCleanLines: [],
    tokenSource: { type: 'estimate' },        // bespoke claude.js also estimates
    exitCodeBehavior: 'strict-fail',
    // Synapse MINTS the id rather than parsing one out. Verified from
    // `claude --help`: `--session-id <uuid>` ("Use a specific session ID for the
    // conversation (must be a valid UUID)") and `-r, --resume [value]`
    // ("Resume a conversation by session ID"). That is why claude needs no
    // sessionIdSource and no --output-format change: its stdout stays plain
    // text and the parse path is untouched.
    continuation: {
      strategy: 'session-id-provided',
      chat: true,
      sessionIdSource: null,
      idFlag: '--session-id',
      resumeFlag: '--resume',
    },
    capabilities: {
      execution: true, streaming: true, tokenReporting: 'estimated',
      synapseSandboxCompatible: true, supportsBypassPermissions: true,
      baseUrlOverride: 'ANTHROPIC_BASE_URL',
      locality: 'cloud', cost: 2, rateLimited: true, concurrency: null,
      maxComplexity: 'high', defaultTimeoutMs: 900000, opaqueModelId: false,
      readOnlyConsult: true, backingVendor: 'anthropic',
    },
    identity: { mode: 'routable', providers: ['claude'], promotionStatus: 'validated' },
    adapter: null,
    defaultModels: ['claude-fable-5', 'claude-opus-5', 'claude-opus-5-6', 'claude-sonnet-5', 'claude-sonnet-5-6', 'claude-haiku-4-5'],
    modelLabels: Object.freeze({
      'claude-fable-5': 'Fable 5',
      'claude-opus-5': 'Opus 5',
      'claude-opus-5-6': 'Opus 5.6',
      'claude-sonnet-5': 'Sonnet 5',
      'claude-sonnet-5-6': 'Sonnet 5.6',
      'claude-haiku-4-5': 'Haiku 4.5',
      'claude-opus-4-6': 'Opus 4.6',
      'claude-sonnet-4-6': 'Sonnet 4.6',
      'claude-sonnet-4-5': 'Sonnet 4.5',
      'claude-sonnet-4-5-20250929': 'Sonnet 4.5',
    }),
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
  },

  // CODEX — OpenAI Codex CLI (mirrors src/agents/codex.js)
  {
    id: 'codex',
    label: 'Codex CLI',
    managesOwnAuth: true,
    binaries: ['codex'],
    knownPaths: ['~/.codex/bin/codex', '~/.local/bin/codex', '/usr/local/bin/codex'],
    subcommand: 'exec',
    promptMode: 'positional-last',
    // Ordinary prompts stay a raw positional (codex resume already ends options
    // with `-- <sessionId>`). A dash-leading prompt still gets `--` from buildArgs.
    positionalSeparator: false,
    promptFlag: null,
    modelFlag: '-m',
    outputFormatArgs: ['--json'],
    bypassPermissionsFlag: '--dangerously-bypass-approvals-and-sandbox',
    maxTurnsFlag: null,                       // codex exec has no turn cap flag
    chromeFlag: null,
    optionalFlags: [],
    envDelete: [],
    // Codex emits NDJSON event stream — the existing 'stdout-ndjson' parser
    // walks each line, picks events of type=item.completed with item.type=agent_message,
    // extracts item.text. Defaults in response-parsers.js already match codex's shape.
    responseSource: 'stdout-ndjson',
    responseTextField: null,
    responseCleanLines: [],
    tokenSource: { type: 'estimate' },        // bespoke codex.js uses estimates too
    exitCodeBehavior: 'lenient-if-parsed',
    continuation: {
      strategy: 'none',
      chat: true,
      sessionIdSource: { type: 'stdout-ndjson', field: 'thread_id' },
      resumeSubcommand: 'resume',
    },
    capabilities: {
      execution: true, streaming: false, tokenReporting: 'estimated',
      synapseSandboxCompatible: true, supportsBypassPermissions: true,
      baseUrlOverride: 'OPENAI_BASE_URL',
      locality: 'cloud', cost: 1, rateLimited: true, concurrency: null,
      maxComplexity: 'high', defaultTimeoutMs: 360000, opaqueModelId: false,
      readOnlyConsult: true, backingVendor: 'openai',
    },
    identity: { mode: 'routable', providers: ['codex'], promotionStatus: 'validated' },
    adapter: null,
    defaultModels: ['gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.4-mini', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol'],
    modelLabels: Object.freeze({
      'gpt-5.4-codex': 'gpt-5.4c',
      'gpt-5.3-codex-spark': 'gpt-5.3-spark',
      'gpt-5.1-codex-max': 'gpt-5.1-max',
      'gpt-5.1-codex-mini': 'gpt-5.1m',
    }),
    baseUrlEnv: 'OPENAI_BASE_URL',
  },

  // GEMINI — Google Gemini CLI (mirrors src/agents/gemini.js)
  {
    id: 'gemini',
    label: 'Gemini CLI',
    managesOwnAuth: true,
    binaries: ['gemini'],
    knownPaths: ['~/.gemini/bin/gemini', '~/.local/bin/gemini', '/usr/local/bin/gemini'],
    subcommand: null,
    promptMode: 'flag',
    promptFlag: '-p',
    modelFlag: '-m',
    modelFlagOmitWhen: 'auto',                // bespoke gemini omits -m when model==='auto'
    outputFormatArgs: [],
    bypassPermissionsFlag: '--yolo',
    maxTurnsFlag: null,
    chromeFlag: null,
    optionalFlags: [],
    envDelete: [],
    responseSource: 'stdout-text-regex',
    responseTextField: null,
    // Match bespoke gemini.js's cleanLines filter
    responseCleanLines: ['Loaded cached credentials', '--prompt (-p) flag has been deprecated'],
    tokenSource: { type: 'estimate' },        // bespoke parses tokens via parseGeminiTokens
                                              // but estimate is safe fallback; refine in Phase 4
    exitCodeBehavior: 'lenient-if-parsed',
    continuation: { strategy: 'none', sessionIdSource: null, resumeFlag: null },
    capabilities: {
      execution: true, streaming: false, tokenReporting: 'estimated',
      synapseSandboxCompatible: true, supportsBypassPermissions: true,
      baseUrlOverride: null,                  // gemini CLI doesn't take OpenAI-compat baseUrl
      locality: 'cloud', cost: 1, rateLimited: true, concurrency: null,
      maxComplexity: 'high', defaultTimeoutMs: 270000, opaqueModelId: false,
      readOnlyConsult: false, backingVendor: 'google',
    },
    identity: { mode: 'routable', providers: ['gemini'], promotionStatus: 'validated' },
    adapter: null,
    defaultModels: ['Gemini 3.7 Flash (High)', 'Claude Opus 4.6 (Thinking)', 'Claude Sonnet 4.6 (Thinking)', 'Gemini 3.7 Flash (Medium)', 'Gemini 3.1 Pro (High)', 'GPT-OSS 120B (Medium)'],
    modelLabels: Object.freeze({
      auto: 'gem-3-auto',
      'gemini-3-auto': 'gem-3-auto',
      'gemini-3-flash-preview': 'gem-3-flash',
      'gemini-3-pro-preview': 'gem-3-pro',
      'gemini-2.5-flash': 'gem-2.5-f',
      'gemini-2.5-pro': 'gem-2.5-pro',
      'Gemini 3.7 Flash (High)': 'gem-3.7-f',
      'Gemini 3.7 Flash (Medium)': 'gem-3.7-f',
      'Gemini 3.1 Pro (High)': 'gem-3.1-p',
      'Claude Opus 4.6 (Thinking)': 'Opus 4.6',
      'Claude Sonnet 4.6 (Thinking)': 'Sonnet 4.6',
      'GPT-OSS 120B (Medium)': 'OSS 120B',
    }),
    baseUrlEnv: null,
  },

  // OPENCODE — Sourcegraph/Anysphere opencode (mirrors src/agents/opencode.js)
  // NOTE: bespoke opencode.js uses a heredoc-via-sh trampoline because of
  // bun-runtime EBADF stdin issues + multi-word positional argv failures.
  // CliAgent supports this via promptMode: 'stdin-heredoc' which produces
  // the same `sh -c "cat <<SENT | opencode run ... \n<message>\nSENT"` shape.
  {
    id: 'opencode',
    label: 'opencode',
    managesOwnAuth: true,
    binaries: ['opencode'],
    knownPaths: ['~/.opencode/bin/opencode', '~/.local/bin/opencode', '/usr/local/bin/opencode'],
    subcommand: 'run',
    promptMode: 'stdin-heredoc',
    promptFlag: null,
    modelFlag: '--model',
    outputFormatArgs: ['--format', 'json'],
    bypassPermissionsFlag: null,              // opencode has no bypass flag — auth lives in opencode.json
    maxTurnsFlag: null,
    chromeFlag: null,
    optionalFlags: [
      { flag: '--variant', sourceKey: 'variant' },
      { flag: '--continue', sourceKey: 'continue' },
      { flag: '--session', sourceKey: 'session' },
      { flag: '--thinking', sourceKey: 'thinking' },
    ],
    envDelete: [],
    responseSource: 'stdout-event-stream',    // opencode emits {type:'text',part:{text:...}} events
    responseTextField: null,
    responseCleanLines: [],
    tokenSource: { type: 'estimate' },
    exitCodeBehavior: 'lenient-if-parsed',
    continuation: { strategy: 'session-id-flag', sessionIdSource: { type: 'stdout-event-stream', field: 'sessionID' }, resumeFlag: '--continue' },
    capabilities: {
      execution: true, streaming: true, tokenReporting: 'estimated',
      synapseSandboxCompatible: true, supportsBypassPermissions: false,
      baseUrlOverride: null,
      locality: 'cloud', cost: 1, rateLimited: true, concurrency: null,
      maxComplexity: 'high', defaultTimeoutMs: 900000, opaqueModelId: false,
      readOnlyConsult: false, backingVendor: null,
    },
    providerCapabilities: Object.freeze({
      ollama: Object.freeze({ locality: 'local', cost: 0, rateLimited: false, concurrency: 2, opaqueModelId: true }),
      llama: Object.freeze({ locality: 'local', cost: 0, rateLimited: false, concurrency: 2, opaqueModelId: true }),
      llamacpp: Object.freeze({ locality: 'local', cost: 0, rateLimited: false, concurrency: 2, opaqueModelId: true }),
      'llama-cpp': Object.freeze({ locality: 'local', cost: 0, rateLimited: false, concurrency: 2, opaqueModelId: true }),
    }),
    // opencode backs MULTIPLE providers because its opencode.json defines them.
    // Synapse's existing config routes glm and local llama.cpp aliases via opencode.
    // The descriptor identity reflects that fan-out (CORE-09).
    identity: { mode: 'routable', providers: ['opencode', 'glm', 'ollama', 'llama', 'llamacpp', 'llama-cpp'], promotionStatus: 'validated' },
    adapter: null,
    defaultModels: [],
    modelLabels: Object.freeze({
      'llama-3.3-70b': 'Llama 3.3 70B',
      'qwen2.5-coder-32b': 'Qwen2.5 32B',
      'deepseek-r1:70b': 'DeepSeek R1 70B',
      'deepseek-r1:32b': 'DeepSeek R1 32B',
      'deepseek-r1:14b': 'DeepSeek R1 14B',
      'deepseek-r1:8b': 'DeepSeek R1 8B',
      'deepseek-r1:7b': 'DeepSeek R1 7B',
      'deepseek-r1:1.5b': 'DeepSeek R1 1.5B',
      'Qwen3.5-27B-UD-Q4_K_XL.gguf': 'Qwen 3.5 27B',
    }),
    baseUrlEnv: null,
  },

  // ─── Beyond-bespoke BYOH harnesses ────────────────────────────────────────

  // Hermes Agent (Nous Research) — Python harness with multi-provider OAuth
  // pooling. Validated 2026-06-01 against gpt-5.5 via OpenAI Codex OAuth.
  // Tests:
  //   - 'chat' subcommand (NOT positional; hermes 0.15+ deprecated -z at top
  //     level in favor of the chat subcommand with -q query)
  //   - venv-installed binary path
  //   - Programmatic-mode output via -Q quiet flag (clean stdout only)
  //   - Different vendor (Nous) reusing existing OAuth credentials
  // Smoke test: hermes chat -q "say only OK" --yolo -Q → stdout='OK', exit 0
  {
    id: 'hermes',
    label: 'Hermes Agent',
    managesOwnAuth: true,
    binaries: ['hermes'],
    knownPaths: ['~/.local/bin/hermes', '~/hermes-venv/bin/hermes', '/usr/local/bin/hermes'],
    subcommand: 'chat',
    promptMode: 'flag',
    promptFlag: '-q',
    modelFlag: '-m',
    // -Q (quiet) suppresses banner/spinner/tool-previews — outputs only the
    // final response on stdout. Without this Hermes emits boxed UI to stdout
    // which is hard to parse. -Q is the canonical 'programmatic use' flag.
    outputFormatArgs: ['-Q'],
    bypassPermissionsFlag: '--yolo',
    maxTurnsFlag: '--max-turns',
    chromeFlag: null,
    optionalFlags: [
      { flag: '-s', sourceKey: 'skills' },           // preload skills for the session
      { flag: '-t', sourceKey: 'toolsets' },         // comma-separated toolsets to enable
      { flag: '--accept-hooks', sourceKey: 'acceptHooks' }, // auto-approve shell hooks
    ],
    envDelete: [],
    // Hermes -Q outputs ONLY the final response on stdout — no banners,
    // no THINKING block, no token line. Plain text. (Tokens go to a request
    // dump in ~/.hermes/sessions/, not stdout.)
    responseSource: 'stdout-text',
    responseTextField: null,
    responseCleanLines: [],
    // Token info isn't on stdout; could read from session dump on disk
    // (~/.hermes/sessions/request_dump_*.json) — defer that to a follow-up
    // since estimate is good enough for cost tracking and the dump path
    // has a runtime-generated timestamp that complicates disk-file strategy.
    tokenSource: { type: 'estimate' },
    exitCodeBehavior: 'lenient-if-parsed',
    continuation: {
      // Hermes prints `session_id: <id>` to stderr at end; can resume with -r.
      // Defer continuation wiring to a follow-up (needs a new sessionIdSource
      // strategy 'stderr-regex' which doesn't exist yet — same pattern as
      // the token reader gap aider needed).
      strategy: 'none',
      sessionIdSource: null,
      resumeFlag: null,
    },
    capabilities: {
      execution: true,
      streaming: false,
      tokenReporting: 'estimated',
      synapseSandboxCompatible: true,
      supportsBypassPermissions: true,
      baseUrlOverride: null,   // Hermes manages providers internally via `hermes auth add`
      locality: 'cloud',
      cost: 1,
      rateLimited: true,
      concurrency: null,
      maxComplexity: 'high',
      defaultTimeoutMs: 900000,
      opaqueModelId: false,
      readOnlyConsult: false,
      backingVendor: null,
    },
    identity: {
      mode: 'routable',
      providers: ['hermes'],
      promotionStatus: 'validated',
    },
    adapter: null,
    defaultModels: ['gpt-5.5', 'claude-opus-4-8', 'claude-sonnet-4-6', 'nous/hermes-3-llama-3.1-405b'],
    modelLabels: Object.freeze({
      'claude-opus-4-8': 'Opus 4.8',
      'claude-sonnet-4-6': 'Sonnet 4.6',
      'nous/hermes-3-llama-3.1-405b': 'Hermes 405B',
    }),
    baseUrlEnv: null,
  },

  // Aider — Python CLI agent harness, openai-compatible. Tests:
  //   - Different output shape from grok (text not JSON, structured markers)
  //   - baseUrlEnv path (OPENAI_API_BASE → points at any openai-compat server)
  //   - venv-installed binary path resolution
  // Updated 2026-06-01 to use the two new schema strategies that this
  // harness motivated:
  //   - responseSource: 'stdout-text-marker'  (extract the ANSWER block)
  //   - tokenSource: 'stdout-text-regex'      (parse Tokens: line on stdout)
  // Replaces the prior cleanLines-everywhere + 'estimate' workaround. Exact
  // token counts now flow back to ProviderMetricsStore for accurate cost
  // tracking, and the response is just the answer (no THINKING/banner noise).
  {
    id: 'aider',
    label: 'Aider',
    managesOwnAuth: false,
    binaries: ['aider'],
    knownPaths: ['~/.local/bin/aider', '~/aider-venv/bin/aider', '/usr/local/bin/aider'],
    subcommand: null,
    promptMode: 'flag',
    promptFlag: '--message',
    modelFlag: '--model',
    outputFormatArgs: ['--no-stream', '--no-pretty', '--no-show-model-warnings', '--no-restore-chat-history', '--no-check-update', '--no-auto-commits'],
    bypassPermissionsFlag: '--yes-always',
    maxTurnsFlag: null,
    chromeFlag: null,
    optionalFlags: [],
    envDelete: [],
    // New schema strategy: extract text between aider's ► **ANSWER** marker
    // and the trailing Tokens: line. Falls back to whole-stdout if markers
    // aren't found (forward-compat with aider output changes).
    responseSource: 'stdout-text-marker',
    responseStartMarker: '► **ANSWER**',
    responseEndMarker: 'Tokens:',
    responseCleanLines: [],
    // New schema strategy: parse aider's "Tokens: N sent, M received" line
    // from stdout. K/M suffixes supported. Falls back to estimate if regex
    // doesn't match (forward-compat).
    tokenSource: {
      type: 'stdout-text-regex',
      inputRegex: 'Tokens:\\s+(\\d+(?:\\.\\d+)?[KkMm]?)\\s+sent',
      outputRegex: '(\\d+(?:\\.\\d+)?[KkMm]?)\\s+received',
    },
    exitCodeBehavior: 'lenient-if-parsed',
    continuation: {
      strategy: 'none',
      sessionIdSource: null,
      resumeFlag: null,
    },
    capabilities: {
      execution: true,
      streaming: false,
      tokenReporting: 'estimated',
      synapseSandboxCompatible: true,
      supportsBypassPermissions: true,
      baseUrlOverride: 'OPENAI_API_BASE',
      locality: 'cloud',
      cost: 1,
      rateLimited: true,
      concurrency: null,
      maxComplexity: 'high',
      defaultTimeoutMs: 900000,
      opaqueModelId: false,
      readOnlyConsult: false,
      backingVendor: null,
    },
    identity: {
      mode: 'routable',
      providers: ['aider'],
      promotionStatus: 'validated',
    },
    adapter: null,
    // BYOK across litellm's provider space — no meaningful global default.
    defaultModels: [],
    baseUrlEnv: 'OPENAI_API_BASE',
  },

  // PI — Mario Zechner's minimal BYOK coding-agent harness (pi.dev,
  // @earendil-works/pi-coding-agent). Four-tool core (Read/Write/Edit/Bash),
  // lazy-loading skills, 20+ providers via the unified pi-ai API.
  // Invocation contract from the package README: `pi -p "<prompt>"` prints
  // the response and exits; `--model provider/model` selects both provider
  // and model in one flag (e.g. anthropic/claude-sonnet-4-6, openai/gpt-5.4,
  // or model:high for thinking level).
  {
    id: 'pi',
    label: 'Pi',
    managesOwnAuth: false,
    binaries: ['pi'],
    knownPaths: ['/usr/local/bin/pi', '~/.local/bin/pi', '~/.npm-global/bin/pi'],

    // ── Invocation ──
    subcommand: null,
    promptMode: 'flag',
    promptFlag: '-p',
    modelFlag: '--model',
    // Plain text mode: pi's --mode json emits an event-stream protocol we
    // have not contract-tested; -p print mode is the stable documented path.
    // --offline prevents pi from fetching the models.dev catalog at startup.
    // Without it, dispatch can hang when outbound network access is blocked.
    // --no-session keeps dispatches ephemeral (continuation strategy 'none').
    outputFormatArgs: ['--offline', '--no-session'],
    bypassPermissionsFlag: null,
    maxTurnsFlag: null,
    chromeFlag: null,
    optionalFlags: [],
    envDelete: [],

    // ── Extraction ──
    responseSource: 'stdout-text',
    tokenSource: { type: 'estimate' },
    exitCodeBehavior: 'lenient-if-parsed',

    // ── Continuation ──
    // `pi -c` continues the most recent session in cwd — no session ID to
    // thread through, so model as one-shot until session-file support is
    // contract-tested.
    continuation: {
      strategy: 'none',
      sessionIdSource: null,
      resumeFlag: null,
    },

    // ── Capabilities ──
    capabilities: {
      execution: true,
      streaming: false,
      tokenReporting: 'estimated',
      synapseSandboxCompatible: true,
      supportsBypassPermissions: false,
      // pi ignores OPENAI_BASE_URL (verified 2026-08-01); custom endpoints
      // are configured in ~/.pi/agent/models.json, outside Synapse's reach.
      baseUrlOverride: null,
      locality: 'cloud',
      cost: 1,
      rateLimited: true,
      concurrency: null,
      maxComplexity: 'high',
      defaultTimeoutMs: 900000,
      opaqueModelId: false,
      readOnlyConsult: false,
      backingVendor: null,
    },

    // ── Governance ──
    identity: {
      mode: 'routable',
      providers: ['pi'],
      promotionStatus: 'validated',
    },

    adapter: null,

    // ── Metadata ──
    defaultModels: [],
    baseUrlEnv: null, // models.json, not env — see capabilities comment
  },

  // OH-MY-PI (omp v18+) — standalone multi-provider CLI binary (~/.local/bin/omp).
  // Speaks xai-oauth (Grok), google-antigravity (Argon / Opus 5.5 / 3.8 Flash),
  // openai-codex (GPT-6.1 Sol / Luna), and custom local endpoints in
  // ~/.omp/agent/models.yml (golden/Qwen3.8-Flash-Next).
  // Uses `-p --mode json --no-session --no-title` so stdout is structured NDJSON
  // with exact cumulative token counts and zero title-generation side calls.
  {
    id: 'omp',
    label: 'oh-my-pi (omp)',
    managesOwnAuth: false,
    binaries: ['omp'],
    knownPaths: ['~/.local/bin/omp', '/usr/local/bin/omp', '~/.bun/bin/omp'],

    // ── Invocation ──
    subcommand: null,
    promptMode: 'positional-last',
    // Measured omp argv is a raw positional. A leading '-' (checker persona
    // preamble) is still shielded with `--` so omp does not parse it as a flag.
    positionalSeparator: false,
    modelFlag: '--model',
    outputFormatArgs: ['-p', '--mode', 'json', '--no-session', '--no-title'],
    bypassPermissionsFlag: null,
    maxTurnsFlag: null,
    chromeFlag: null,
    optionalFlags: [
      { flag: '--thinking', sourceKey: 'thinking' },
      { flag: '--tools', sourceKey: 'tools' },
      { flag: '--no-tools', sourceKey: 'noTools' },
      { flag: '--max-time', sourceKey: 'maxTime' },
      { flag: '--wait-async', sourceKey: 'waitAsync' },
    ],
    envDelete: [],

    // ── Extraction ──
    responseSource: 'stdout-omp-json',
    tokenSource: { type: 'stdout-omp-json' },
    exitCodeBehavior: 'lenient-if-parsed',

    // ── Continuation ──
    continuation: {
      strategy: 'none',
      chat: true,
      sessionIdSource: { type: 'stdout-omp-json', field: 'id' },
      resumeFlag: '--resume',
      ephemeralFlag: '--no-session',
    },

    // ── Capabilities ──
    capabilities: {
      execution: true,
      streaming: true,
      tokenReporting: 'exact',
      synapseSandboxCompatible: true,
      supportsBypassPermissions: true,
      baseUrlOverride: null,
      locality: 'cloud',
      cost: 1,
      rateLimited: true,
      concurrency: null,
      maxComplexity: 'high',
      defaultTimeoutMs: 900000,
      opaqueModelId: false,
      readOnlyConsult: true,
      backingVendor: null,
    },

    // ── Governance ──
    identity: {
      mode: 'routable',
      providers: ['omp'],
      promotionStatus: 'validated',
    },

    adapter: null,

    // ── Metadata ──
    defaultModels: [
      'xai-oauth/grok-4.7',
      'xai-oauth/grok-composer-2.5-fast',
      'google-antigravity/gemini-4-neon-high',
      'google-antigravity/gemini-4-carbon-high',
      'google-antigravity/gemini-helium-high',
      'google-antigravity/gemini-4-hydrogen-high',
      'google-antigravity/claude-opus-5-5-high',
      'google-antigravity/claude-sonnet-5-5-high',
      'google-antigravity/claude-opus-5-6',
      'google-antigravity/claude-sonnet-5-6',
      'google-antigravity/gemini-pro-orchestrator-neon',
      'openai-codex/gpt-6.1-sol',
      'openai-codex/gpt-6.1-terra',
      'openai-codex/gpt-6-luna',
      'openai-codex/gpt-6.3-astra',
      'openai-codex/gpt-6.2-astra',
      'openai-codex/gpt-6.2-sol',
      'golden/Qwen3.8-Flash-Next',
    ],
    modelLabels: Object.freeze({
      'google-antigravity/gemini-4-neon-high': 'Neon 4 H',
      'google-antigravity/gemini-4-carbon-high': 'Carbon 4 H',
      'google-antigravity/gemini-helium-high': 'Helium H',
      'google-antigravity/gemini-4-hydrogen-high': 'Hydro 4 H',
      'google-antigravity/claude-opus-5-5-high': 'Opus 5.5',
      'google-antigravity/claude-sonnet-5-5-high': 'Sonnet 5.5',
      'google-antigravity/claude-opus-5-6': 'Opus 5.6',
      'google-antigravity/claude-sonnet-5-6': 'Sonnet 5.6',
      'google-antigravity/gemini-pro-orchestrator-neon': 'Orch Neon',
      'xai-oauth/grok-composer-2.5-fast': 'grok-2.5-f',
      'golden/Qwen3.8-Flash-Next': 'Qwen3.8-FN',
    }),
    baseUrlEnv: null,
  },

  {
    id: 'grok',
    label: 'Grok Build',
    managesOwnAuth: true,
    binaries: ['grok'],
    knownPaths: ['~/.grok/bin/grok', '/usr/local/bin/grok'],

    // ── Invocation ──
    subcommand: null,
    promptMode: 'flag',
    promptFlag: '-p',
    modelFlag: '--model',
    outputFormatArgs: ['--output-format', 'json'],
    bypassPermissionsFlag: '--always-approve',
    maxTurnsFlag: '--max-turns',
    chromeFlag: null,
    optionalFlags: [
      { flag: '--disable-web-search', sourceKey: 'disableWebSearch' },
      { flag: '--effort', sourceKey: 'effort' },
      { flag: '--reasoning-effort', sourceKey: 'reasoningEffort' },
    ],
    envDelete: [],

    // ── Extraction ──
    responseSource: 'stdout-json',
    responseTextField: 'text',
    // Chat mode streams NDJSON events (type:text data / type:end sessionId)
    // instead of the single trailing JSON object.
    chatStreamingArgs: ['--output-format', 'streaming-json'],
    chatResponseSource: 'stdout-grok-stream',

    // Grok writes a session-state directory after each dispatch with token info.
    // signals.json contains `contextTokensUsed` (combined). Path template uses
    // ${cwd} (URL-encoded by the runner) and ${sessionId} (from parsed JSON).
    tokenSource: {
      type: 'disk-file',
      path: '~/.grok/sessions/${cwd}/${sessionId}/signals.json',
      combinedField: 'contextTokensUsed',
    },

    // Grok-build occasionally cancels with non-zero on timeout but the
    // text is still in stdout — lenient parse wins.
    exitCodeBehavior: 'lenient-if-parsed',

    // ── Continuation ──
    continuation: {
      strategy: 'session-id-flag',
      chat: true,
      sessionIdSource: { type: 'stdout-json', field: 'sessionId' },
      resumeFlag: '-r',
    },

    // ── Capabilities ──
    capabilities: {
      execution: true,
      streaming: true,
      tokenReporting: 'exact', // signals.json gives exact counts
      synapseSandboxCompatible: true,
      supportsBypassPermissions: true,
      baseUrlOverride: null,
      locality: 'cloud',
      cost: 1,
      rateLimited: true,
      concurrency: null,
      maxComplexity: 'high',
      defaultTimeoutMs: 900000,
      opaqueModelId: false,
      readOnlyConsult: false,
      backingVendor: 'xai',
    },

    // ── Governance ──
    // Synapse-shipped descriptors are pre-validated against the spawn
    // protocol and can be 'routable' out of the box. User-added descriptors
    // (Phase 3 form) default to 'isolated'.
    identity: {
      mode: 'routable',
      providers: ['grok'],
      promotionStatus: 'validated',
    },

    adapter: null, // no escape hatch needed for grok-build

    // ── Metadata ──
    defaultModels: ['grok-build'],
    baseUrlEnv: null,
  },
  // ANTIGRAVITY — Google Antigravity CLI (agy)
  {
    id: 'antigravity',
    label: 'Antigravity CLI',
    managesOwnAuth: false,
    binaries: ['agy', 'antigravity'],
    knownPaths: ['~/.local/bin/agy', '~/.gemini/antigravity-cli/bin/agy', '/usr/local/bin/agy'],
    subcommand: null,
    promptMode: 'flag',
    promptFlag: '-p',
    modelFlag: '--model',
    outputFormatArgs: ['--output-format', 'text'],
    bypassPermissionsFlag: '--dangerously-skip-permissions',
    maxTurnsFlag: null,
    chromeFlag: null,
    optionalFlags: [
      { flag: '--effort', sourceKey: 'effort' },
      { flag: '--mode', sourceKey: 'mode' },
      { flag: '--print-timeout', sourceKey: 'timeout' },
    ],
    envDelete: [],
    responseSource: 'stdout-text',
    responseTextField: null,
    responseCleanLines: [],
    tokenSource: { type: 'estimate' },
    exitCodeBehavior: 'lenient-if-parsed',
    continuation: {
      strategy: 'none',
      sessionIdSource: null,
      resumeFlag: null,
    },
    capabilities: {
      execution: true,
      streaming: false,
      tokenReporting: 'estimated',
      synapseSandboxCompatible: true,
      supportsBypassPermissions: true,
      baseUrlOverride: null,
      locality: 'cloud',
      cost: 1,
      rateLimited: true,
      concurrency: null,
      maxComplexity: 'high',
      defaultTimeoutMs: 900000,
      opaqueModelId: false,
      readOnlyConsult: false,
      backingVendor: 'google',
    },
    identity: {
      mode: 'routable',
      providers: ['antigravity'],
      promotionStatus: 'validated',
    },
    adapter: null,
    defaultModels: ['gemini-4-neon-high', 'gemini-4-carbon-high', 'gemini-helium-high', 'gemini-4-hydrogen-high', 'claude-opus-5-5-high', 'claude-sonnet-5-5-high', 'gemini-pro-orchestrator-neon'],
    modelLabels: Object.freeze({
      'gemini-4-neon-high': 'Neon 4 H',
      'gemini-4-carbon-high': 'Carbon 4 H',
      'gemini-4-carbon': 'Carbon 4',
      'gemini-helium-high': 'Helium H',
      'gemini-4-hydrogen-high': 'Hydro 4 H',
      'claude-opus-5-5-high': 'Opus 5.5',
      'claude-sonnet-5-5-high': 'Sonnet 5.5',
      'gemini-pro-orchestrator-neon': 'Orch Neon',
    }),
    baseUrlEnv: null,
  },
];

// Derive supportsMaxTurns from Boolean(maxTurnsFlag) across all DESCRIPTORS
// so capability metadata can never drift from the invocation contract (ORCH-13).
for (const d of DESCRIPTORS) {
  if (!d.capabilities) d.capabilities = {};
  d.capabilities.supportsMaxTurns = Boolean(d.maxTurnsFlag);
}

// Catalog of recognized harnesses derived from DESCRIPTORS (CORE-15), preserving
// legacy detection IDs ('claudecode', 'gemini-cli') and detection-only stubs.
export const HARNESSES = [
  ...DESCRIPTORS.map(d => ({
    id: HARNESS_CATALOG_ALIASES[d.id] || d.id,
    managesOwnAuth: Boolean(d.managesOwnAuth),
    label: d.label,
    binaries: d.binaries,
    knownPaths: d.knownPaths || [],
    baseUrlEnv: d.baseUrlEnv ?? null,
    providers: d.identity?.providers?.length ? [...d.identity.providers] : [d.id],
    defaultModels: Array.isArray(d.defaultModels) ? [...d.defaultModels] : [],
  })),
  ...DETECTION_ONLY_HARNESSES.map(h => ({ ...h })),
];

// Convenience lookup by id (or one of its providers).
export function getDescriptor(idOrProvider) {
  if (!idOrProvider) return null;
  for (const d of DESCRIPTORS) {
    if (d.id === idOrProvider) return d;
    if (Array.isArray(d.identity?.providers) && d.identity.providers.includes(idOrProvider)) return d;
  }
  return null;
}


/**
 * Expand ~ to the user's home directory.
 */
function expandPath(p) {
  if (!p) return p;
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  if (p === '~') return homedir();
  return p;
}

/**
 * Look for a binary on PATH. Returns the resolved path or null.
 */
function whichBinary(name) {
  try {
    const out = execSync(`command -v ${name} 2>/dev/null`, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Detect a single harness. Returns:
 *   { id, label, found: true,  path: '...' }  on hit
 *   { id, label, found: false, path: null }   on miss
 *
 * Detection order: PATH lookup by each candidate binary name, then
 * fallback to knownPaths. No version parsing (per decision #9).
 */
export function detectHarness(harness) {
  for (const name of harness.binaries) {
    const path = whichBinary(name);
    if (path) return { id: harness.id, label: harness.label, found: true, path };
  }
  for (const rawPath of harness.knownPaths) {
    const path = expandPath(rawPath);
    if (existsSync(path)) return { id: harness.id, label: harness.label, found: true, path };
  }
  return { id: harness.id, label: harness.label, found: false, path: null };
}

/**
 * Detect every harness in the catalog. Pure function — no side effects
 * beyond reading the filesystem and spawning `command -v` synchronously.
 *
 * Returns an array of detection records in catalog order, each with
 * { id, label, found, path }.
 */
export function detectAllHarnesses() {
  return HARNESSES.map(detectHarness);
}

/**
 * Look up a harness by id (supports both catalog aliases like 'claudecode'/'gemini-cli'
 * and descriptor ids like 'claude'/'gemini'). Returns the catalog entry or null.
 */
export function getHarness(id) {
  if (!id) return null;
  const direct = HARNESSES.find((h) => h.id === id);
  if (direct) return direct;
  const aliasedId = HARNESS_CATALOG_ALIASES[id] || CATALOG_TO_DESCRIPTOR_ID[id];
  return aliasedId ? (HARNESSES.find((h) => h.id === aliasedId) || null) : null;
}

/**
 * Return the list of harness ids that can back a given provider.
 * Useful for: "if the user picks provider=ollama, which harnesses are candidates?"
 */
export function harnessesForProvider(providerId) {
  return HARNESSES.filter((h) => h.providers.includes(providerId)).map((h) => h.id);
}

/**
 * Get the env-var name Synapse should inject for a baseUrl override,
 * given a harness id. Returns null if the harness does not support
 * env-based endpoint override (e.g., opencode, gemini-cli).
 */
export function baseUrlEnvForHarness(harnessId) {
  const h = getHarness(harnessId);
  return h ? h.baseUrlEnv : null;
}

/**
 * All provider ids the descriptor registry knows (identity.providers union,
 * falling back to the harness id for identity-less descriptors). Pure data —
 * no detection, no I/O — safe to import from config.js at boot (this module
 * imports only node builtins; de-ollama Phase 3, #103). Consumers that need
 * the LEGACY minimum set should union this with their own floor.
 * @returns {string[]}
 */
export function knownProviderIds() {
  return [...new Set(DESCRIPTORS.flatMap(d =>
    (d.identity?.providers && d.identity.providers.length) ? d.identity.providers : [d.id]
  ))];
}


/**
 * Phase 1B.3: Capability descriptor for the Agent Card no-cosmetic-controls gate.
 * Pure data — drives UI field visibility and config validation without fake controls.
 */
export function getHarnessCapabilities(harnessId, provider = null, { sandboxSupported = false } = {}) {
  let h = harnessId ? getHarness(harnessId) : null;
  if (!h && provider) {
    h = HARNESSES.find(item => Array.isArray(item.providers) && item.providers.includes(provider)) || null;
  }
  const descId = CATALOG_TO_DESCRIPTOR_ID[h?.id] || h?.id || CATALOG_TO_DESCRIPTOR_ID[harnessId] || harnessId || provider;
  const desc = getDescriptor(descId);
  const baseUrlEnv = h
    ? h.baseUrlEnv
    : (desc?.baseUrlEnv ?? (provider && legacyStaticFor(provider).locality === 'local' ? 'OPENAI_BASE_URL' : null));
  const managesOwnAuth = h ? Boolean(h.managesOwnAuth) : Boolean(desc?.managesOwnAuth);
  const ndNorm = validateNativeDelegation(desc?.capabilities?.nativeDelegation);
  return {
    harnessId: h?.id || harnessId || null,
    supportsBaseUrl: Boolean(baseUrlEnv),
    baseUrlEnv: baseUrlEnv || null,
    managesOwnAuth,
    supportsApiKeyEnv: !managesOwnAuth,
    supportsSandboxLimits: Boolean(sandboxSupported),
    supportsTimeout: true,
    supportsMaxTurns: Boolean(desc?.capabilities?.supportsMaxTurns ?? desc?.maxTurnsFlag),
    nativeDelegation: ndNorm.ok ? ndNorm.nativeDelegation : { swarm: null, teamwork: null },
    deprecatedFields: ['endpoint'],
  };
}
