# Changelog

All notable changes to Synapse are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
(pre-release identifiers during beta).

## [0.1.0-beta.30] — 2026-12-28

### Added

- **Declarative provider, capability, and harness registries** (`src/provider-capabilities.js`, `src/router.js`, `src/config.js`, `src/cli/`) —
  unified local aliases, Phase 1 descriptor capabilities, harness catalogs, single local cap, declarative fallback waterfalls replacing hardcoded allowlists, and registry-sourced CLI provider tables/prompts.
- **Persistent SHA-pinned finding ledger & `exclusiveBranch` barrier** (`src/orchestrator/lifecycle.js`, `src/campaigns.js`, `src/orchestrator/api.js`, `src/orchestrator/git-worktrees.js`) —
  tracks review findings across replans with recurrence/reopen state, verification-guarded approval reconciliation (independent reviewer, exact candidate SHA match, zero active implementation work), separate `baseBranch`/`baseSha` worktree pinning, and milestone-level `exclusiveBranch` serialization.
- **Cross-family pre-beta audit regression coverage** (`src/orchestrator/wave2-engine-guardrails.test.js`, `src/orchestrator/challenge-pass-fixes.test.js`, and merge-safety regression suites) —
  dedicated tests for review-loop livelock prevention, non-destructive target worktree merges, `sha_superseded` teardown handoff, operator requeue resets, and proof-digest grant binding.

### Changed

- **Desktop app & portable ops scripts** (`desktop/`, `scripts/`) —
  removed legacy hardcoded remote-host desktop slot in favor of generic remote HTTPS + WS/health/theme parity, fixed ESM launchers, made operational scripts env/API-driven, and removed 12 orphaned legacy scripts.
- **Autonomous retry and review budgets** (`src/tasks.js`, `src/orchestrator/lifecycle.js`) —
  raised autonomous `maxRequeues`/`maxFixCycles` defaults to 3, added `validationBudgetEpoch` and candidate/snapshot SHA resets on operator requeue and daemon cycle rollovers, and pruned heavy `reviewFeedbackHistory` / nested `findingLedger` payloads from task summary responses.

### Fixed

- **PR review dispatcher concurrency, backoff & streaming stability** (`src/orchestrator/pr-review-dispatcher.js`, `src/agents/omp-rpc-pool.js`) —
  resolved atomic reviewer checkout (`tryCheckout`), live git SHA reconciliation, durable `failureBackoffUntil`/`shaAttempts` across restarts, `explicitReview` preservation, `pr_close_abort` cleanup, `sha_superseded` deferred cookie release with immediate `scheduleEligibilityPass` wake-up, and false-positive `stall_loop` aborts on streaming `tool_execution_update` frames.
- **Merge safety, proof-digest binding & no-PR quorum gates** (`src/orchestrator/pr-merge-dispatcher.js`, `src/orchestrator/api.js`, `src/orchestrator/mcp-server.js`) —
  moved tracked-modification and colliding-untracked worktree checks before `beforeRefUpdate`, replaced `git reset --hard` target sync with non-destructive `git read-tree -m -u`, bound `computeProofDigest` and rejected stale/mismatched proofs on `isProofRequired` merges, and enforced fail-closed quorum/risk checks on no-PR REST and MCP `campaign.merge`.
- **Review-loop livelock & escalation deadlock fixes** (`src/orchestrator/lifecycle.js`) —
  preserved cycle-tagged review fix subtasks across replans (`selectPlanDelta`), covered `major` findings with replan-unique IDs, fixed `meetsTierFloor` + L1-ceiling clamping to prevent single-tier roster deadlocks, guarded `candidateHeadSha` against reviewer commits, and ordered task-scoped diffs newest-first.
- **Curated release tooling & package hygiene** (`release-tooling/`, `package.json`, `.npmignore`) —
  fixed `validate-curated-tree.sh` step 4 env handoff (zero stderr), stripped `__pycache__`/`*.pyc` and dev-only causal smoke scripts from curated builds and npm packs, and resolved curated test parity (`33/33`).

## [0.1.0-beta.29] — 2026-12-26

### Added

- **Self-Heal findings pipeline, operator Approve & Close, and `self-audit-bug-hunt` loop template** (`src/orchestrator/api.js`, `src/orchestrator/self-heal-*.js`, `src/ui/public/`) —
  SQLite WAL `self_heal_findings` store with SHA-256 deduplication, bounded blast-radius classifier, fail-closed two-tier promotion gate with review receipt/SHA pinning, 5-minute health canary with rollback, independent triage writeback, RBAC-gated findings/config/run-now/dismiss/heal/resume-target API routes, operator `Approve & Close` endpoint with SHA-pinned UI and copyable server HEAD SHA, Settings Self-Heal tab and Loops remediation view, and the `self-audit-bug-hunt` loop template with `self-audit-snapshot@1` and `verify-bug-findings@1` anchors.
- **Parallel / multi-active milestones** (`src/campaigns.js`, `src/orchestrator/strategist.js`, `src/ui/public/`) —
  bounded parallel milestone activation, decomposition, config, and pause/resume with multi-active milestone rendering across context, CLI, and All Projects UI views.
- **Validated `verifiedOperations` project field and OpenAPI 3.1.0 coverage** (`src/orchestrator/api.js`, `docs/openapi.json`) —
  added validated `verifiedOperations` support on `PATCH /api/projects/:id`, and documented new beta.29 endpoints in `docs/openapi.json` (self-heal config/approve/heal/resume, pools, project mode, preview-token, and subtask retry).
- **Agent locality/harness and provider locality API fields** (`src/orchestrator/api.js`) —
  agent payloads on `GET /api/agents`, WebSocket `init`, and `agents_updated` broadcasts now expose `isLocal` and `harness`, and `GET /api/providers` exposes `locality` on each provider entry.
- **Stale-UI reload detection** (`src/orchestrator/api.js`, `src/ui/public/`) —
  content-hashed `uiBundleHash` tracking with no-cache headers and a non-destructive stale-UI update banner prompting reload when assets change on disk.
- **3-tier process containment and graceful shutdown/drain** (`src/containment/`, `src/sandbox.js`, `src/orchestrator/drain.js`, `src/orchestrator/api.js`) —
  3-tier containment module with Python 3 subreaper shim, escaped-process reaper, graceful `<=22s` drain with eviction exemption, restart-handoff persistence, admin drain-to-restart endpoint, and drain in-flight count badges.
- **Separate-origin live preview server** (`src/orchestrator/project-preview.js`, `src/orchestrator/api.js`, `src/ui/public/`) —
  configurable `SYNAPSE_PREVIEW_PORT` separate-origin preview server with HMAC token authentication, hardened CSP, Work-docked split view, card/group Preview buttons, and Pop Out gesture handling.
- **Shared pools, escalation policy controls, and operator retry** (`src/orchestrator/api.js`, `src/tasks.js`, `src/ui/public/`) —
  `SharedPoolArbiter` controls with persisted overrides and RBAC routes, escalation policy Settings card with subtask-growth signals, bounded same-provider retry rotation, and operator single-subtask retry API/UI.

### Fixed

- **P0-1 through P0-14 durability, recovery, worktree, campaign, PR review, Self-Heal, ReDoS, and scheduler hardening** —
  - *P0-1*: reapply recovery mutations on fresh CAS state and reject stale snapshots.
  - *P0-2*: namespace salvage refs by `taskId` and scope cleanup to the owning task.
  - *P0-3A / P0-3B*: require positive disposability before pruning orphan worktrees, and salvage or retain interrupted worktrees before crash requeue.
  - *P0-4*: guard Case A reset with an ancestry check and persist immutable `resumeOrigBaseSha`.
  - *P0-5*: discard leaked worktrees, bound backoff/park, and clear unresolvable salvage markers on resume throw.
  - *P0-6*: preserve commits or retain worktrees on failed commit or integration.
  - *P0-7*: serialize lifecycle worktree create/discard and git checkouts under the repo lock, verify branch containment before delete, and validate campaign transitions inside CAS.
  - *P0-8*: unwrap cooldown objects and guard timestamps in `deferTaskForCooldown`.
  - *P0-9 / P0-10*: pin PR review source SHA fail-closed, anchor `parseVerdict` to the final line, and reject conflicts.
  - *P0-11 / P0-12*: pin Self-Heal Tier-1 merge to exact `sourceHeadSha`, wrap checkout errors, fail closed on rollback checkout, bound pause lookups, and fix retry accounting.
  - *P0-13*: remove ReDoS backtracking in self-audit checks and strip stray `TREE_LEAKS` comments.
  - *P0-14*: fail closed on schedule read/parse errors, serialize scheduler CAS with a lockfile, and extend `nextCronFire` lookahead to 5 years.
- **Self-Heal E2E hardening** —
  reuse heal-provisioned worktrees during implementer dispatch, fail closed on orphan prune when target collection fails, verify merge ancestry and reconcile linked tasks on `Approve & Close`, require re-verification evidence for resolved regressions, exit healing cleanly on done/archived tasks, release promoting CAS on pre-merge rejections, SSRF-guard canary `healthUrl`, and replace `/bin/sh -c` repro execution with a strict argv-only allowlist plus tmpdir module-hijack protection in `loadTrustedOrchestratorModule`.
- **UI, WebSocket, and mobile drain fixes** —
  prevent multi-tab `localStorage` channel hijacking by preserving each tab's active channel on WS reconnect, tag server `channel_history` frames with `project`/`channel`/`projectId`/`channelId`, resume suspended WS reconnects on brief (`<10s`) visibility returns after hitting max background retries, sort agent header badges locality-first grouped contiguously by `(provider, harness)`, watermark Activity Clear and isolate historical replay badges, escape HTML message sinks and settings selectors/URLs, fix conversation polling leaks, lower `.ui-update-banner` z-index, fix mobile drain offsets, bypass stale health/drain-banner cache while draining, settle aborted `workspace-model` / `ensureCampaigns` loads, surface `awaiting_operator` tasks, guard campaign async races, and derive off-screen nav counts from memoized workspace rollups.
- **Preview proxy, token, and IPv6 fixes** —
  auto-refresh preview tokens and retry proactive refreshes with bounded backoff (`5s`/`30s`), guard `requestAnimationFrame` races, debounce reloads, skip unreachable loopback and unspecified (`0.0.0.0`, `::`) `previewOrigin` values for remote clients, pipeline preview streams and cancel redirect bodies, handle HTTPS proxy origins, derive LAN/DNS and IPv6 `frame-ancestors` safely, keep Work-docked preview scoped to Work, wrap mobile preview toolbars, and default `previewPort` dynamically with `EXPOSE 8081`.
- **Electron desktop quit, drain, preview, and notification fixes** (`desktop/`) —
  allow subframe preview origins and fix `controlPlaneOrigin`, refresh the preview-origin allowlist via the `synapse-desktop:refresh-preview-origins` IPC bridge without requiring a page reload, extract `msg.content` in `ws-notify` notifications, raise `stopTimeoutMs` to 25s and reset `drainRequested` on stop-failed, and reset quit state on blocked drain with recovery on daemon failure.
- **Containment, sandbox, shutdown, loops, scheduler, and storage P1 fixes** —
  drain subreaper shim before `cgroup.kill`, preserve UTF-8 boundaries in `CappedBuffer`, replace argv heredocs with mode-`0600` stdin temp files, catch synchronous `sandbox.spawn` throws, require positive teardown settlement before salvage, add MCP/shutdown `beginShutdown` latch and generation guards, protect finalizing/promotion loop runs with `BEGIN IMMEDIATE` and bounded outputs, isolate corrupt `schedules.json` per project, avoid duplicate `addMessage` on prompt schedule dispatch, close SQLite handles on init/migration errors and stop idle DB pinning, unify `resolveProjectStateDbPath`, and bound snapshot capture size and retention.
- **Campaigns, strategist, PR review, alerts, and portability** —
  enforce single-owner multi-project authority and replica reconciliation, serialize strategist evaluations, bound PR review retries and guard in-flight dispatch against terminal events, fix alert scanner `awaiting_approval`/retention behavior, and harden curated-tree packaging (`release-tooling/build-curated-tree.sh`, `scripts/release-gate.mjs`) with exact loopback/cgroup allowlists, stray-test stripping, script pruning, and `__pycache__` ignoring.

### Security

- **RBAC, CSRF, SSRF, MCP, and sandbox env hardening** —
  global CSRF `Origin`/`Sec-Fetch-Site` guards on cookie mutations and logout, strict MCP CSRF/Origin/`Content-Type`/scope/`denyActions` checks, `guardedFetch` with 4MB cap and timeouts for workflow HTTP nodes, hardened inbound webhook and telemetry stream RBAC, webhook approval HMAC skew/replay validation, trigger credential-interpolation and recursion blocking, secret env-var stripping in sandboxes, refcounted governance file locks, and query-param project RBAC enforcement with fail-closed `413` body limits.

## [0.1.0-beta.28] — 2026-12-23

### Added

- **Live Preview / Viewer pane and desktop multi-monitor pop-out** (`src/ui/public/`, `src/orchestrator/project-preview.js`, `src/orchestrator/api.js`, `desktop/`) —
  split-pane live project preview (`project.preview` persistence, `PATCH` API, showcase auto-binding) paired with a hardened Electron desktop wrapper supporting saved display pop-out windows, custom/remote profile slots, Wayland Ozone switching, and sanitized `synapse://` deep links.
- **In-flight project steering** (`src/orchestrator/commands.js`, `src/orchestrator/steering-store.js`, `src/orchestrator/steering-delivery.js`, `src/orchestrator/lifecycle.js`, `src/ui/public/`) —
  RBAC-gated `/steer [soft|interrupt]` chat command, CRUD REST/WS API, and compact UI Steer panel that injects operator directives into planning, execution, and review (or interrupts cleanly after child exit and hands off worktrees).
- **Campaign milestone-boundary gates and external reconciliation** (`src/campaigns.js`, `src/orchestrator/strategist.js`, `src/orchestrator/mcp-server.js`, `src/orchestrator/api.js`) —
  milestone-boundary hold/release gates with automatic post-gate completion and sanctioned REST/MCP/UI reconciliation for external task and milestone updates.
- **Live task completion visuals and agent badge active task ticker** (`src/ui/public/`, `src/orchestrator/agent-task-label.js`, `src/orchestrator/api.js`) —
  live `Completed (N)` counts, `.task-complete-card` verdict cards, completion toasts with reload persistence, WebSocket paused-state preservation, and agent header pills alternating with active task shortnames.

### Fixed

- **Campaign modal status icons, deadlock recovery, and stale drain-banner cleanup** (`src/ui/public/`, `src/campaigns.js`, `src/orchestrator/strategist.js`) —
  accurate per-task status icons and click-through in campaign views, cancelled-milestone deadlock recovery, and automatic stale drain-banner clearing.
- **Activity-resetting stall watchdog, salvage reuse, and `429` reload-storm mitigation** (`src/orchestrator/activity-watchdog.js`, `src/orchestrator/lifecycle.js`, `src/orchestrator/slot-fairness.js`, `src/ui/public/`) —
  non-blocking async worktree/filesystem activity polling that resets stall timers on real progress, worktree salvage reuse across retries, equal-allocation local slot sharing, and eliminating multi-project `429` hydration storms on load.
- **Public CI curated-tree fixture parity** (`release-tooling/build-curated-tree.sh`) —
  included `fixtures/templates/lauren-tan-gated-delivery.synapse-template.json` in the curated tree build so `test/unit/gated-template-dag.test.js` passes cleanly inside public CI.

## [0.1.0-beta.27] — 2026-12-22

### Added

- **UI and usability overhaul** (`src/ui/public/`) —
  prominent `Synapse` brand header with hybrid agent status pills, unified expandable workspace tree with reload-persistent disclosure state and empty-folder cleanup, instant-paint `Loops` view, collapsed `Work` and `Fleet` history disclosures, newest-first flush `Activity` drawer, responsive mobile `Settings` and `PRs` polish, and accessible light/dark contrast across viewports.
- **Updated harness model defaults** (`src/harnesses/registry.js`) —
  added `Claude Opus/Sonnet 5.6` and `GPT-6.3 Astra` model defaults across harness descriptors with reviewed harness-pin update safety.

### Fixed

- **Multi-agent engine and lifecycle hardening** (`src/orchestrator/lifecycle.js`, `src/orchestrator/git-worktrees.js`, `src/orchestrator/project-lifecycle.js`, `src/snapshot-manager.js`, `src/tasks.js`) —
  isolated per-task git worktree execution with durable timeout worktree salvage, bounded timeout escalation/failover, phase-aware review cookie protection, Graceful Drain pickup freeze, deferred non-empty PR auto-open with SHA-pinned re-reviews and 3-dot merge-base bounded diffs, non-blocking async `git bundle` project-lifecycle snapshots with same-key retry locking, and read-only reviewer shell/no-fix verification guards.
- **Self-contained release tarball packaging** (`package.json`) —
  included `pnpm-lock.yaml` and `pnpm-workspace.yaml` in `package.json` `files` so cold `tar` extracts install cleanly with `pnpm install --prod --frozen-lockfile`.

## [0.1.0-beta.26] — 2026-12-20

### Added

- **Graph-Engineered Swarm DAG primitives** (`src/orchestrator/swarm-service.js`, `src/orchestrator/swarm-mcp.js`, `src/orchestrator/api.js`, `docs/openapi.json`) —
  optional slice `dependsOn` with fail-closed cycle detection, claim-time dependency gates, blind write-only board visibility, immutable completion verdicts, deterministic quorum gates, 16384-character board posts, reusable `diagnostic-dag` and `build-verify-dag` templates, and authenticated `GET /api/swarm-templates`. Existing CAS fencing, hop budgets, RBAC, opLog idempotency, and fsync persistence are unchanged.
- **Multi-user RBAC and access-control UI** (`src/orchestrator/access-routes.js`, `src/orchestrator/user-store.js`, `src/ui/public/js/access-control.js`) —
  admin-only user and API-key management. Project scope, deny-lists, and expiry fail closed. Narrowing a principal's project scope bumps the token version so a previously issued credential cannot keep the wider scope.
- **Generic git remotes** (`src/orchestrator/git-remotes.js`) —
  fail-closed validation for git URLs, scp-style remotes, and allowlisted local paths. Rejected values are never echoed. `ext`, `fd`, and `http` transport helpers, and any other non-allowlisted scheme, are refused.
- **Secret-safe project templates v1** (`src/project-templates.js`) —
  template material is scanned for credential shapes, private keys, home paths, and local addresses before it can be applied. Findings are bounded and fail closed.
- **Graceful shutdown and admin drain mode** (`src/orchestrator/drain.js`, `src/ui/public/js/drain-banner.js`) —
  shutdown checkpoints SQLite. Drain mode requires an unscoped admin, honors action deny-lists, and fails closed when active-run counts are unknown.
- **Fleet context DAG and compaction lifecycle** (`src/fleet-context.js`, `src/ui/public/js/fleet-context.js`) —
  occupancy is a heuristic projection, not a billing total and not a loop gate. The durable log is append-only; resume reads the head and index only. Compaction start, summary, and end are explicit events, and the context DAG plus resume heads stay scoped across restart.
- **Native zero-dependency vault filesystem MCP server** (`src/mcp/native-vault-fs.mjs`) —
  replaces the previous filesystem bridge with a stdio JSON-RPC server that imports only Node built-ins. Roots are the realpath of startup arguments. Writes are denied. A path is accepted only when realpath stays inside a root, which blocks prefix siblings, `..`, and symlinks that leave the jail.
- **Loop engine Step 2A, allowlisted effect executor, exact-call frozen consent, and policy auto-approval**
  (`src/effect-executor.js`, `src/verified-exec.js`, `src/repo-precondition.js`, `src/exact-call-consent.js`, `src/auto-approval-policy.js`) —
  a Loop may run only registered operations from pinned file bytes, with fixed arguments and a fixed environment. Mutating effects require an observation-bound repo precondition and an expected-old-value ref update. A dangerous call is approved for one exact descriptor, by one operator, until one expiry, and may be consumed once; drift under review fails closed, including on retry. Auto-approval stays off unless a gate opts in, and only low-blast evidence that passes every check can skip the operator.
- **Standalone non-root harness updater** —
  check or apply pinned CLI harness updates into `~/.local/bin` without root and without a global package install. The default mode is read-only. Apply is explicit, refuses unknown tool names, records a SHA-256 before replacing bytes, and restores the previous binary if the post-update version check fails.

### Fixed

- **Live dogfood gaps** — chat and dispatch turns record fleet-context messages and tokens (including prebuilt roundtable prompts), clean embedding aborts log below ERROR, routine heartbeat and pickup lines stay at debug, new projects default to allocation 0 while still honoring an explicit value, and `POST /api/projects/:id/chat` queues a turn through the existing chat handler and project RBAC.

- **First-run experience** — Pacing and Settings persist in the configured state directory, Alerts align with the workspace, Loops show version details and preserve edits during live polling on smaller screens, and Onboarding reports actual connection status.

- **`cli-runner` dash-prompt** (`src/agents/cli-runner.js`) —
  a positional prompt that starts with `-` is passed after `--`, so the harness does not parse it as a flag.
- **Loop checker contract and hygiene reports** —
  checker prose fails closed, timestamp-free hygiene reports are stable, and the hygiene audit script is executable.
- **Logger file-transport shutdown** —
  file-transport writes are serialized so shutdown drains in-flight log records.
- **MCP discovery leaks** —
  tool-list discovery no longer returns peer text or response bodies on failure. Failure classes are allowlisted.

### Security

- **CVE, auth, and crypto hardening** —
  dependency CVE floors, auth expiry and entropy checks, lock tokens, and shell-free git. Environment tokens with surrounding whitespace are rejected, the WebSocket protocol floor is enforced, and password login still works after a bearer token expires.

### Changed

- **pnpm 10.34.10, approved-build allowlist, and Node.js 24 LTS** —
  source installs use `pnpm-lock.yaml` with pnpm 10.34.10 and an approved-build allowlist. **Breaking for source checkouts:** `package-lock.json` is no longer shipped, so `npm ci` fails. Use `corepack enable && pnpm install --frozen-lockfile`. Installing a published tarball with `npm install -g` is unchanged. Node.js 22+ is recommended; Node.js 24 LTS is tested.

## [0.1.0-beta.25] — 2026-12-02

### Added

- **Configurable Cross-Ecosystem Swarm API & dedicated `/mcp/swarm` Streamable HTTP MCP server**
  (`src/orchestrator/swarm-service.js`, `src/orchestrator/swarm-mcp.js`, `docs/openapi.json`) —
  lets heterogeneous agent harnesses (Antigravity, Codex, Grok, OpenCode, Claude, local models,
  and external MCP peers) coordinate through one serialized board with monotonic CAS fencing
  generations, lease TTLs, atomic shared hop budgets, argument-fingerprinted `opLog` idempotency,
  fail-closed per-swarm ACLs, project-scoped `reviewer` RBAC, and an acknowledged transactional
  wakeup outbox drained on startup.
- **Reproducible Cross-Ecosystem Swarm Showcase Demo (`examples/swarm-demo/`)** — zero-dependency
  Node 20 demo (`run-demo.mjs`) exercising `/mcp/swarm`, CAS slice ownership, stale-generation
  fencing, hop-budget exhaustion, and deterministic verification against any live Synapse instance.

### Fixed & Hardened

- **Graph & Loops Engine PR 1 + PR 2 (`src/loops.js`, `src/loop-store.js`, `src/loop-service.js`,
  `src/loop-evidence.js`, `src/scheduler.js`, `src/orchestrator/git-worktrees.js`)** —
  - Enforced `workspace === 'read-only'` on `check`/`verify` nodes and hoisted checker `reject`
    enforcement; rejected duplicate `anchorId` wiring at publish and enforced final-SHA proof
    binding across canonical selected-anchor digests (`computeRunAnchorSetSha256`).
  - Switched RMW SQLite transactions in `loop-store.js` to `tx.immediate()`; added post-claim
    setup-error terminalization and owner-fenced `sweepStrandedRunningRuns` recovery in
    `scheduler.js`; aligned missed-run schedule policies (`run-once-if-missed` ↔ `catch-up-one`)
    and arm-time `resolveLoopParams` validation; fixed `lastRun` ordering (`visibleRuns.at(-1)`).
  - Hardened cancellation & Git promotion: `phase !== 'running'` fences, split `cancelSignal` vs
    `batchFailSignal`, cancel-raced `timeoutMs` wrapper, POSIX detached process-group
    `SIGTERM` → `SIGKILL` anchor termination, atomic `cancelRun`/`_promotionClaimed`/`finalizing`
    fences, and pinned `baseSha` worktree HEAD assertion.
- **Causal Graph Traversal Isolation & Safety (`src/orchestrator/causal-graph-traversal.js`,
  `src/orchestrator/api.js`)** — table-qualified `event_type:id` node keys with O(1) indexed
  lookups, iterative `buildCausalTree` with cycle markers and `maxTreeDepth` continuation refs
  (safe `JSON.stringify` even on 5,000-node chains), fail-closed project/campaign scoping, exact
  JSON-tuple cache keys with `structuredClone` isolation, and root-first tiered queries.
- **Containerized Synapse (`Dockerfile`, `docker-compose.yml`, `.dockerignore`)** — fixed `node:20-slim`
  UID 1000 collision, added native build tools in builder stage (`better-sqlite3`) and `git`/`tini`
  in runtime, kept auth enabled by default, aligned `/data` persistent volume and `/api/health`
  healthcheck, and bundled `docs/openapi.json`.

## [0.1.0-beta.24] — 2026-12-01

### Security & Policy

- **Opt-in `antigravity-only` routing policy hardening (`src/agents/routing-policy.js`)** —
  when an instance opts into `.synapse/routing-policy.json` (`"geminiTransport": "antigravity-only"`),
  Google/Antigravity routes are strictly locked to the native unmodified Antigravity CLI (`agy`)
  without transport overrides, explicitly blocking third-party OAuth wrappers such as `omp` with
  `google-antigravity/*`. Default public Synapse behavior remains BYOH unless opted in.

### Fixed

- **Pause All aborts in-flight execution, audit, and summary dispatches** — wired
  `registerActiveTurn` + `AbortController` into `src/orchestrator/execution.js` with `SIGTERM` →
  `1500ms` → `SIGKILL` process-group escalation in `src/agents/cli-runner.js`; Audit and Summary
  phases now skip when no executor succeeded and enforce `!isAgentPaused` + project roster checks.
- **Explicit `harnessOptions.bypassPermissions: false` veto & `antigravity` chat flags** —
  prevented caller `bypassPermissions: true` from silently overriding an agent's explicit `false`
  setting, and added `antigravity` to `CHAT_CONFLICTING_FLAGS` for read-only `chatOnly` turns.
- **Antigravity `429` cooldown & model-not-found classification (`src/utils/provider-error.js`)** —
  parses `AGY_ERROR` `"error_code": 429` / `quota reached` / `Resets in XhYmZs` into exact
  `retryAfter` seconds to prevent retry storms on depleted quota buckets, and classifies `agy`
  `invalid model selection` as non-transient `MODEL_NOT_FOUND`.
- **API & prompt hygiene** — guarded `POST /api/projects/:id/snapshots` with `404` on unknown
  project IDs, documented required `agents` on `ProjectCreate` in `docs/openapi.json`, and
  removed double-UTF8 mojibake in `src/orchestrator/execution.js`.

## [0.1.0-beta.23] — 2026-11-30

### Added

- **Live chat streaming and warm resident RPC chat pool** — token-by-token
  streaming deltas, non-blocking echo, Solo chat fast-path, per-turn chat
  latency telemetry (`GET /api/metrics/chat-latency`), resident `omp --mode rpc`
  chat worker pool with virtual sandbox slots and generation-token session
  binding, real-time `grok` streaming-json output, and 64 KB channel tail-read
  with cached thread metadata.
- **Per-provider and per-project execution windows & quota pacing** — schedule
  quiet/active windows (with `peakMultiplier` deferral), project tree
  hierarchy and lifecycle state machine, burn-rate quota pacing, and opt-in
  banked reset tracking.
- **Tiered L1/L2/L3 escalation and consult protocol** — bounded cross-provider
  consultation without forfeiting task ownership, atomic compare-and-swap on
  packet hash, ownership epoch, and pending recipient, plus REST API and
  Settings UI controls.
- **Fluid desktop and mobile workspace UI** — full-width responsive workspace,
  persistent drag-resizable panels, fenced Markdown rendering with one-click
  copy, PRs tab, and dedicated mobile navigation sheets.

### Fixed

- Preserved public Recovery Guards CI verification and `docs/openapi.json`
  packaging (`GET /api/openapi.json`), fixed `cli-runner` thinking-level
  precedence in chat mode, bounded campaign checkpoint backfill to avoid
  rate-limit bursts on project switch, and resolved cross-provider audit
  findings across escalation replay CAS, scoped-key isolation, Loops worktree
  handling, and graceful Pause All abort.

## [0.1.0-beta.22] — 2026-11-25

### Added

- Channel conversations offer Discussion for open participation, Roundtable
  for a configured speaking order, and Debate for opening arguments followed
  by rebuttals.
- Conversation turns have configurable deadlines, including a separate
  setting for local models.

### Fixed

- The curated release and npm package include the OpenAPI specification
  served by `GET /api/openapi.json`.

## [0.1.0-beta.20] — 2026-08-15

### Added

- **Self-hosting loop** — for projects whose workspace is a clone with an
  `origin`, campaign branches now fork from a fast-forwarded base
  (`repoConfig.syncFromOrigin`, default on; clean tree and fast-forward only,
  never merged or forced). Projects marked `selfModifying` gain an
  operator-only `POST /api/projects/:id/promote` that fast-forward-pushes the
  workspace's protected branch to origin (the live tree, via
  `receive.denyCurrentBranch=updateInstead`) and can schedule a service
  restart. Refuses when the workspace is behind or has diverged, and reports
  a dirty live checkout instead of forcing.

### Fixed

- **Reviews are never assigned to unavailable agents.** Review candidates pass
  the same eligibility rule as work pickup (paused, busy, cooling-down and
  circuit-open agents excluded); previously a review could be assigned to a
  paused agent and sit idle until another agent picked it up.
- **`promote` distinguishes "behind origin" from "diverged"** so the operator
  knows whether to sync-in or reconcile.
- Removed `scripts/git-daily-maintenance.sh` from the published package and
  repository. It is operator tooling for a self-hosting deployment, is invoked
  by nothing in the product, and its auto-commit behavior predates the
  branch/PR model.

## [0.1.0-beta.19] — 2026-08-15

### Added

- **Review routing follows the role model** — architects design *and* review;
  a reviewer is an architect restricted to review only; developers are
  workers and never review. Review selection now goes reviewer-role →
  architect (dedicated reviewers first) and never falls to the cheapest
  worker; reviewers and architects are no longer implementation fallbacks.
  A new per-project setting, **Review Policy → "Allow developers to review
  when no reviewer/architect is available"** (`reviewDeveloperFallback`,
  default off), restores the old fallback where an operator wants it.
- **Durable tool approvals** — MCP tool approve/deny decisions now survive
  restarts and server reconnects (a per-tool decision ledger keyed by tool
  name and source; a same-named tool from a different server still starts
  pending).
- **Antigravity harness** — Google Antigravity CLI (`agy`) is a supported
  harness, bringing Gemini 3.7 Flash and Claude Opus 4.6 (Thinking) into
  the roster.
- **Model catalog refresh** — Claude Fable 5, GPT-5.6 Sol / Luna / Terra,
  GLM-5.3, Grok 4.6; provider badge and theme tokens for local `llama`
  fleets.

- **Execution-starvation alerts** — the architect-starvation detector's
  sibling for execution work: alerts when queued subtasks have no eligible
  agent for their role (structural, immediate) or have waited past a
  threshold with all agents busy (transient, sustained-only). Judged per
  waiting role, so a project with developers but no reviewer still surfaces
  starved review work.
- **Three-zone commit budget** — the agent commit guard now distinguishes
  source files (file-count cap, unchanged), artifact paths such as
  `evidence/` (exempt from the count cap, bounded by bytes with a warning
  tier), and runtime-state artifacts like SQLite files (rejected outright).
  Evidence bundles land atomically instead of being forced into ritual
  splits.
- **Complexity-scaled execution timeouts** — per-provider execution windows
  scale with subtask complexity, and escalation raises complexity, so
  retries of timed-out work automatically earn longer windows.

### Fixed

- **Signal-killed agent processes no longer poison provider health.** A
  locally killed process (shutdown, reaper, out-of-memory) recorded a
  provider failure it did not cause; such runs now requeue cleanly without
  touching the circuit breaker.
- **Transient planner failures no longer fail tasks.** An empty planner
  response (usually momentary contention) burned the whole fallback ladder
  in milliseconds and marked the task failed; planning now defers and
  retries before the terminal failure, which remains for persistent
  breakage.
- **Onboarding cold-start races.** Agent probes and the wizard's test
  dispatch double their time budget while the server is freshly booted —
  the window where first runs are slowest and Retry always succeeded.
- **Planner output is path-anchored.** Planning-prompt examples now name
  concrete file paths, and campaign creation warns (without blocking) when
  a brief references files but names no path — both ends of the "agents
  hunting for unstated targets" failure observed in soak.
- Boot diagnostics write to stderr instead of stdout, so scripts importing
  the configuration get clean program output.
- Sandbox kill logging: routine housekeeping reaps log at warning severity
  instead of error, and the kill event reports its actual running time.

## [0.1.0-beta.18] — 2026-08-12

### Added

- **Agent priority ranks** — replace the static cost-tier assumptions with a
  user-configurable priority system. Set a one-time default rank order in
  Settings, or override it per project for fine-grained control (cheapest-first
  on one project, a single pinned specialist on another). Rank is the primary
  ordering inside every role-eligible selection; an optional **strict mode**
  collapses selection to the highest-ranked available agent. Reviewer
  independence survives strict mode by design — priority never forces an agent
  to review its own work.
- **Rank-walk failover** — provider failover now walks the configured priority
  ranking instead of a hardcoded fallback chain. The project roster is a hard
  boundary: agents are never used as fallback on a project they aren't
  configured for, and a single-agent project simply has no fallback. Local
  (self-hosted) agents participate in failover only when explicitly ranked —
  GPU capacity is opt-in, never an accidental catch-all.
- **Architect starvation alerts** — when a project has work queued but no
  agent able to plan it, Synapse raises a targeted notification naming the
  project instead of stalling silently. Dismissible without nagging;
  structural gaps alert immediately, transient ones only after a grace
  window.
- **Provider capability layer** — provider metadata (locality, backend,
  concurrency class) is now derived from a single registry instead of
  scattered heuristics, with per-backend concurrency caps for local GPU
  serving and a `llamacpp` provider alias.
- **Schema self-reconciliation** — SQLite-backed stores now reconcile
  missing columns at startup, so databases created by earlier releases
  upgrade in place instead of failing to boot.
- This changelog.

### Fixed

- **Project snapshots silently excluded campaign and task state.** After the
  storage layer moved to SQLite, snapshots still captured the legacy JSON
  files — which no longer existed — so the automatic pre-change safety
  snapshots protected nothing and restore was a no-op for the very state it
  existed to revert. Snapshots now capture and restore through the live
  storage layer, and older snapshot archives restore through the same path.
- **SLA breach/resolution events were never persisted.** The monitor called a
  store method that was never implemented, behind an optional call that
  swallowed the absence. The table, indexes, and append path now exist.
- **Hourly-cost SLA breaches could never resolve once spending stopped.** An
  empty cost window was treated as "no data" rather than a true $0
  measurement, so the most common way a cost overrun ends — pausing the
  agents — left the alert stuck until restart.
- **Local-provider agents could silently stop picking up work** when the
  configuration had no sandbox section: an unguarded property access threw
  inside the work-seek loop's error handling, disabling local pickup with
  nothing logged.
- **Timeline pagination returned an empty second page.** Pagination was
  applied both inside each per-type query and again on the merged result,
  double-offsetting every page after the first. The paginated window is also
  now bounded; deep pagination should use cursor mode.
- **Anomaly history double-counted every alert.** The history endpoint
  returned raw fired + resolved ledger rows instead of one entry per alert
  lifecycle, diverging from its own filtered variant.
- **Planner-path circuit breaker failures were recorded under phantom
  provider keys** (the agent's id treated as a provider name), so planner
  rate-limit and auth failures neither tripped any breaker nor gated
  dispatch, and polluted the health status map. They now record under the
  real provider, matching the execution path.
- **A failed audit-log write could crash the orchestrator** when a
  fire-and-forget review chain raced project deletion. Event-log appends are
  best-effort; state transitions no longer abort on audit write failure.
- **A superseded run's late outcome could clobber its successor's claim.**
  When a stuck run was reclaimed by another agent, the dead run's failure
  handler could still escalate or retry the subtask, destroying the live
  claim — a self-sustaining loop that burned a dispatch per cycle and fed
  misattributed failures into the circuit breaker. Failure outcomes now
  carry the originating run's claim identity and are discarded once the
  claim has changed hands, including same-agent reclaims.
- **Claims could land on tasks in terminal states.** The claim path never
  checked task status, so a cancel racing an in-flight work scan could be
  silently resurrected. Claims on cancelled, done, or failed tasks are now
  rejected atomically inside the claim write.
- **Claim-timeout and escalation handling were not atomic.** A subtask that
  finished between the expiry scan and the requeue write could be yanked
  back from done; both paths now re-validate under compare-and-swap, and
  completed subtasks can no longer be resurrected by any writer.
- Test-suite overhaul: roughly two dozen suites brought from failing to
  green while surfacing the fixes above; suites now exercise live contracts
  instead of phantom APIs.

### Known issues

- On a fresh install, the onboarding wizard's first agent probe and first
  test dispatch can lose the race against server cold start and report
  failure or sit pending; **Retry** succeeds. A proper first-boot grace
  window is planned.

## [0.1.0-beta.17] — 2026-08-03

### Added

- Audited build: full codebase audit pass across all three release tiers,
  with fixes applied prior to the version bump.

[0.1.0-beta.24]: https://github.com/OhgurLabs/synapse/compare/v0.1.0-beta.23...v0.1.0-beta.24
[0.1.0-beta.23]: https://github.com/ohgurlabs/synapse/releases/tag/v0.1.0-beta.23
[0.1.0-beta.22]: https://github.com/ohgurlabs/synapse/releases/tag/v0.1.0-beta.22
[0.1.0-beta.20]: https://github.com/ohgurlabs/synapse/releases/tag/v0.1.0-beta.20
[0.1.0-beta.19]: https://github.com/ohgurlabs/synapse/releases/tag/v0.1.0-beta.19
[0.1.0-beta.18]: https://github.com/ohgurlabs/synapse/releases/tag/v0.1.0-beta.18
[0.1.0-beta.17]: https://github.com/ohgurlabs/synapse/releases/tag/v0.1.0-beta.17
