# Accepted decisions

Each record has a scope, status, rationale, observable proof, owner, and revision.
Statuses are `proposed`, `active`, `disputed`, or `superseded`. Only `active`
records gate work. A replacement cites the operator decision, names the old ID,
and preserves its reason. Separate a temporary exception from the default and
record its expiry. Keep unverified summaries out of the active set.

## Product invariants summary

- **U01–U13** — Preserve drill-down, grouping, individual agent badges, system-only Activity, persistent splitters, and usable phone layouts. Exercise both UI and API. Compare before and after in dark and light themes. Inspect every capture and interaction.
- **U14–U16** — Test dispatch before project creation. Exercise the actual first build end to end.
- **D01–D09** — Prove pickup, dependencies, checks, repair, and terminal state. Keep roster eligibility separate from project-over-global work priority.
- **D10–D26** — Preserve reviewer independence, scoped rosters, repeatable loops, explicit pass checks, reversible retirement, visible budget controls, and separate local task time limits.
- **A01–A13** — Preserve harness choice, credential-derived authority, role limits, workspace isolation, reviewed promotion, and graceful drain.
- **A14–A18** — Test clean installation from the actual release artifact and state which installer it requires. Keep private state outside exports and enforce pre-push E2E validation.

---

## Synapse UI & Visual Craft

### U01 · active · baseline comparison before UI cuts
Read the earlier design and its rationale, exercise the existing UI, and compare the proposed change before cutting any working interaction.
- **Why** — A clean diff cannot show which useful behavior disappeared across a redesign.
- **Proof** — Matched reference and candidate captures plus verified preserved interactions.
- **Owner** — product maintainer.

### U02 · active · project navigation and tree hierarchy
Keep projects and channels above separate scrollable campaigns and tasks, or in a unified expandable tree that groups campaigns by project and tasks by campaign, retaining Standalone and remembered collapse state. Operators must be able to scan status, expand, drill into detail, and return in place.
- **Why** — Flat lists and cramped fixed-height panes hid hierarchy even when APIs worked.
- **Proof** — Long multi-project fixture round-trip: expand a group, open detail, and return without losing place or collapse state.
- **Owner** — product maintainer.

### U03 · active · individual agent badges
Preserve individual agent badges showing recognizable agent identity, state bar, model label, counts, controls, and detail access.
- **Why** — Summary pills alone lose at-a-glance status scanning and direct control access.
- **Proof** — Header strip renders individual clickable agent buttons with legible name, state indicator, and unclipped short model across themes and viewports.
- **Owner** — product maintainer.

### U04 · active · sortable draggable project tree and archival
Support a sortable, draggable project tree with folders (such as one-shots) and keep reusable archived work accessible without cluttering active lists.
- **Why** — Flat project lists scale poorly and archiving must leave a reversible path back.
- **Proof** — Folder creation, drag/move layout revision persistence across reload, and reversible archival state transitions.
- **Owner** — product maintainer.

### U05 · active · campaign pause, resume, retirement, and revival
Provide pause/resume in campaign detail and expose retirement and revival with required reasons, visible consequences, and a quiet collapsed retired/history group.
- **Why** — Hiding pause state or displaying deliberate abandonment as an error misstates campaign outcome.
- **Proof** — Pause/resume toggle and retire -> revive cycle returning the campaign to paused while keeping retired items grouped under History.
- **Owner** — product maintainer.

### U06 · active · isolated system Activity column
Route System messages to the separate right column only, preserving toggle, resize, unread counter, channel isolation, visual clear, and bottom composer.
- **Why** — High-volume telemetry buried agent replies when mixed into the main conversation stream.
- **Proof** — System events render solely in the Activity column with working toggle, clear, and channel isolation.
- **Owner** — product maintainer.

### U07 · active · fluid layout width and persisted splitters
Use available viewport width, eliminate dead gutters, and persist drag changes for sidebar, vertical splits, Activity column, and composer across page reload.
- **Why** — Narrow fixed reading lanes and unpersisted splitters wasted wide screens.
- **Proof** — Measured container bounds open/closed and persisted splitter widths after hard reload.
- **Owner** — product maintainer.

### U08 · active · mobile viewport usability
Exercise chat, sidebar drawer, agent roster, Activity, full-screen settings, PRs, and loops at mobile phone size (390x844) with zero horizontal overflow, no clipped headers, inputs >= 16px, and primary targets >= 40px.
- **Why** — Desktop-only checks miss mobile zoom, clipped controls, and unreachable actions.
- **Proof** — Live headless browser sweep at 390x844 confirming `scrollWidth <= innerWidth + 1` and accessible navigation/settings subviews.
- **Owner** — product maintainer.

### U09 · active · independent rendered Chromium review
Inspect live rendered Chromium views before approval at desktop wide, desktop compact (dark and light themes), and mobile viewports with zero uncaught page errors, zero console errors, zero failed requests, and zero unexpected HTTP >= 400 responses.
- **Why** — Static code review and mocked 405 servers miss runtime and visual regressions.
- **Proof** — Passing live-server Playwright E2E suite across dark/light themes and desktop/mobile viewports.
- **Owner** — product maintainer.

### U10 · active · full-surface interactive UI verification
Exercise agent badges, project tree, transcript, Work queue, PRs, Loops, Fleet, and Settings (including Projects, Providers & Quotas, Escalation, Access Control, and Chat & Performance) against a connected live server.
- **Why** — A page can return HTTP 200 while WebSocket routing or interactive mutations fail.
- **Proof** — Live-server E2E assertions covering every primary nav view, mutation persistence, and reload readback.
- **Owner** — product maintainer.

### U11 · active · settings parity with authorized API control
Put configurable features in intuitive Settings tabs and expose equivalent authorized API endpoints. Verify save, reload persistence, and actual runtime effect; fix or omit unsupported fields.
- **Why** — Inert or API-only settings mislead operators.
- **Proof** — Save via Settings UI, reload page, and assert persisted values via both UI and API.
- **Owner** — product maintainer.

### U12 · active · sealed default chat surface
Preserve the sealed default chat surface, exclude it from managed project settings, and keep custom workspace paths optional.
- **Why** — Fake paused states or prefilled machine paths confuse first-run operators.
- **Proof** — Default chat surface renders cleanly without lifecycle controls or leaked paths.
- **Owner** — product maintainer.

### U13 · active · scoped palette vs structural changes
Keep palette-only changes scoped to visual polish, verifying contrast, focus, and disabled states in both light and dark themes; structural interaction changes require explicit authorization.
- **Why** — Styling polish must not silently drop working interaction patterns.
- **Proof** — Theme contrast checks in dark and light modes with zero diff to unrelated interaction structures.
- **Owner** — product maintainer.

### U14 · active · accessible first-run projects
Design first-run onboarding projects for immediate visual success, faithful reproduction, and a short build-exercise-polish cycle without unnecessary build steps, accurately crediting prompt origins.
- **Why** — Overly complex first projects defeat first-run delight.
- **Proof** — Onboarding project template selection and creation succeed on cold boot.
- **Owner** — product maintainer.

### U15 · active · pre-project harness detection and dispatch validation
Detect viable harnesses, validate and test dispatch before first project creation, require agent selection, and support role-less wizard generalists.
- **Why** — Dead seeded cards or broken initial dispatch stall onboarding.
- **Proof** — Onboarding harness detection and test-dispatch API and UI checks pass on cold boot.
- **Owner** — product maintainer.

### U16 · active · reproducible showcase verification
Compare showcase execution cleanly with matched agents, recorded DONE criteria, exercised inputs, state assertions, cancellation, and dead-process safeguards.
- **Why** — Launch-only checks miss broken runtime behavior and timeout handling.
- **Proof** — Deterministic execution assertions including cancellation and process cleanup.
- **Owner** — product maintainer.

### U17 · active · prominent header wordmark and calibrated quota display
Restore a prominent desktop Synapse h1.wordmark (26px, font-weight 700, letter-spacing -0.03em, line-height 1.05) inside .header-left (width <= 168px) above Connected and the X/13 ready pill within the 68px header, and have #budget-widget emit "" when remaining.length === 0 while still showing "% quota" when calibrated.
- **Why** — A tiny wordmark and an uncalibrated "Quota unknown" label undermine header clarity and trust.
- **Proof** — Playwright s03/s04 run with stripOverflowX === 0 at 1440x900 for 13 badges, plus 0 diff on src/ui/public/css/theme.css.
- **Owner** — product maintainer.
- **Revision** — 2c4100643

---

## Synapse Orchestration, Dogfood & Gates

### D01 · active · cross-ecosystem collaboration and Council separation
Support cross-ecosystem collaboration, debate, and local participation on real projects while keeping on-demand Council distinct from automatic execution and constitutional governance.
- **Why** — Single-harness runners already exist; debate demos alone do not validate governance.
- **Proof** — Council and constitutional checks remain separate from ordinary task routing.
- **Owner** — product maintainer.

### D02 · active · native API and MCP execution fidelity
Drive real projects through Synapse API or configured MCP wherever possible and accurately distinguish native execution from external or manual steps.
- **Why** — Reporting completion from external builds or template dry-runs misrepresents native orchestration health.
- **Proof** — Native execution records project, campaign, task, run ID, and persisted state transitions.
- **Owner** — product maintainer.

### D03 · active · end-to-end state and pickup reconciliation
Prove project, campaign, milestone, task, and subtask state, allocation, pause overlay, eligible roster, pickup, output, and terminal reconciliation.
- **Why** — An unpaused worker with no eligible project or idle heartbeats can otherwise look like progress.
- **Proof** — API state readback across lifecycle, allocation, campaign, task, and terminal transitions.
- **Owner** — product maintainer.

### D04 · active · reproduce, fix, and re-exercise failed paths
When assigned bug fixes, reproduce the failure first, fix the root cause, and re-run the exact failing path to verify green recovery.
- **Why** — Diagnosing without re-exercising leaves the native path broken.
- **Proof** — Red-to-green regression test covering the reproduced failure path.
- **Owner** — product maintainer.

### D05 · active · explicit dependency graph and independent verification
Deliver work through explicit dependency graphs (`blockedBy` / `dependsOn`) with independent checks, audit, repair, and re-review before release.
- **Why** — Text-only dependencies or skipped verification allow dependent stages to run out of order.
- **Proof** — Dependency and cycle validation plus rejection/repair re-review gate tests.
- **Owner** — product maintainer.

### D06 · active · bounded automation and protected controls
Automate routine reviews only within granted authority with rollback protection; never bypass protected release gates or access controls.
- **Why** — Convenience shortcuts must not weaken release or authorization policy.
- **Proof** — Protected routes and hooks fail closed without valid authorization and gate receipts.
- **Owner** — product maintainer.

### D07 · active · hierarchical decomposition and ranked atomic claim
Let the orchestrator initiate decomposition, architects break campaigns into milestones, tasks, and subtasks, and eligible workers claim atomically while honoring rank at pickup.
- **Why** — First-to-poll workers previously bypassed operator priority preferences.
- **Proof** — Atomic claim and rank-aware pickup tests pass.
- **Owner** — product maintainer.

### D08 · active · project priority over global default
Apply project agent priority overrides over global defaults and legacy ordering within eligible roles, without substituting opaque price tables or uncalibrated quality scores for operator judgment.
- **Why** — Operators need predictable global defaults and per-project overrides.
- **Proof** — Settings and API tests verify project priority override persistence and resolution.
- **Owner** — product maintainer.

### D09 · active · rank grace, strict deferral, and local fallback
Allow fallback after the rank grace period, defer under strict mode, require explicit applicable rank plus availability for local inference fallback, and preserve agent identity at handoff.
- **Why** — Silent model swaps and unrequested local GPU contention break attribution and isolation.
- **Proof** — Routing and cooldown tests preserve agent identity and deferral semantics.
- **Owner** — product maintainer.

### D10 · active · independent reviewer selection
Select eligible reviewers independently, preferring dedicated reviewers then qualified architects, and keep governors outside ordinary execution, planning, and Council.
- **Why** — Self-review and role conflation strand work or collapse verification independence.
- **Proof** — Self-approval rejection and role separation checks pass.
- **Owner** — product maintainer.

### D11 · active · scoped roster expressions and display union
Support named agents, classes, multiple classes, roles, or all; surface empty resolutions clearly; show child assignments on parents with origin while keeping execution eligibility scoped.
- **Why** — Parent display unions must not grant child-only agents parent execution rights.
- **Proof** — Roster resolution and loop scope eligibility tests pass.
- **Owner** — product maintainer.

### D12 · active · reusable subprojects and workspace collision checks
Preserve reusable processes with parameterized subprojects, supporting shared subdirectories or separate sibling workspaces with collision checks.
- **Why** — Concurrent standalone builds otherwise overwrite shared state.
- **Proof** — Subproject creation and workspace isolation checks pass.
- **Owner** — product maintainer.

### D13 · active · static versioned loops vs dynamic campaigns
Distinguish saved versioned static loop graphs and triggers from dynamic campaigns, supporting bounded inputs/outputs, verbatim parameters, deterministic reduction, fan-in checks, and independent verification.
- **Why** — Replanning or mutating retry prompts destroys comparability across loop iterations.
- **Proof** — Loop create, run, cancel, and reload persistence tests pass.
- **Owner** — product maintainer.

### D14 · active · reusable project templates with safe dry-run and import
Provide reusable project templates with build, save, export, and import, validating dependencies, scanning for secrets, and keeping imported execution inert until authorized.
- **Why** — Templates drift by hand and unvalidated imports risk leaking credentials or triggering unintended runs.
- **Proof** — Template save, dry-run instantiation (zero side effects), real instantiation, and secret-scan 400/422 rejection pass.
- **Owner** — product maintainer.

### D15 · active · campaign retirement vs failure and milestone terminalization
Distinguish deliberate retirement from failure, pause, or completion; require reasons; quiesce and archive cleanly; terminalize non-terminal milestones (including clearing `waiting_approval` milestones on `failed`); revive retired campaigns as `paused`; and restore saved project settings.
- **Why** — Stranded `waiting_approval` milestones or mislabeled retirements corrupt queues and metrics.
- **Proof** — Failing a campaign with a `waiting_approval` milestone clears it cleanly; retire -> revive restores `paused` state.
- **Owner** — product maintainer.

### D16 · active · reversible one-shot archival
Archive one-shots reversibly for reuse, start separate continuous projects for ongoing evolution, and reassess stale projects after external edits.
- **Why** — Reusing one-shots for continuous work destroys comparison history.
- **Proof** — Lifecycle archival and completion transitions persist and verify without HTTP 500 on large projects.
- **Owner** — product maintainer.

### D17 · active · execution windows and provider quota pacing
Support project execution windows and provider off-peak windows with wake/sleep, tracking remaining quota, reset events, banked resets, and configurable pacing.
- **Why** — Request ceilings alone do not prevent rapid multi-day budget exhaustion.
- **Proof** — Window and pacing settings persist across API and UI reload.
- **Owner** — product maintainer.

### D18 · active · conditional reset claiming and post-reset resumption
Make reset claiming conditional on configured remaining time, budgets, and available resets, and verify work resumes after reset.
- **Why** — Unconditional reset claims waste banked resets.
- **Proof** — Reset claim and resumption tests pass.
- **Owner** — product maintainer.

### D19 · active · chat latency visibility and bounded escalation
Expose chat latency metrics, discoverable cross-agent coordination, and bounded escalation to stronger eligible agents when stuck.
- **Why** — Unbounded stalls waste time without clear handoff evidence.
- **Proof** — Chat latency metrics endpoint and Settings panel render cleanly; escalation policy saves and reloads.
- **Owner** — product maintainer.

### D20 · active · harness update maintenance and roadmap discipline
Keep harness updates, skill learning, and audit follow-through scoped and maintainable, comparing existing harness capabilities before duplicating them.
- **Why** — Unmaintained scripts and stale harnesses cause drift across environments.
- **Proof** — Admin harness status check and dry-run preview execute safely behind admin RBAC.
- **Owner** — product maintainer.

### D21 · active · staged capability rollout
Sequence platform capabilities cleanly from reliable native orchestration and UI usability to optional external bridges under permitted provider routes.
- **Why** — Wrapping an unverified workflow obscures underlying runtime gaps.
- **Proof** — Core API and live UI suites pass before packaging.
- **Owner** — product maintainer.

### D22 · active · schedule presets, single identical retry, and bounded fan-out
Expose schedule presets and cron; retry transient loop nodes once with identical prompt before flagging missing; require complete fan-in, fresh independent checkers, explicit pass anchors, and visible spend/time/fan-out limits.
- **Why** — Unbounded retries or partial synthesis conceal failures.
- **Proof** — Loop schedule and verification gate checks pass.
- **Owner** — product maintainer.

### D23 · active · model-family classification and quant metadata
Classify local agents at model-family granularity and record quantization metadata on agent and run records.
- **Why** — Quantization affects result interpretation without fragmenting family eligibility.
- **Proof** — Model class and run metadata preserve family and quant fields.
- **Owner** — product maintainer.

### D24 · active · audience selection vs speaking protocols
Keep audience selection distinct from speaking rules, preserving free discussion, ordered roundtable, and independent debate openings with explicit missing-seat handling.
- **Why** — Debate loses independence when later openers observe earlier replies.
- **Proof** — Conversation protocol tests preserve speaking order and broadcast updates.
- **Owner** — product maintainer.

### D25 · active · rank grace measurement and rescue flag
Measure rank grace from creation or last retry, respect explicit assignment, and preserve explicit circuit-breaker rescue exceptions without inferring them from absence alone.
- **Why** — Mutation-reset timers and inferred rescue flags distort pickup fairness.
- **Proof** — Rank grace and pickup tests pass.
- **Owner** — product maintainer.

### D26 · active · local task time limits
Give local inference its own configurable task time limit, separate from cloud limits. Name its settings for locality, not for one serving product, and select the limit by inference backend so a local model behind a generic harness receives it.
- **Why** — Local models can be slow but productive, so a limit sized for cloud agents stops useful work. The serving engine can change without changing the rule.
- **Proof** — Execution and stuck-task limits follow `SYNAPSE_TASK_TIMEOUT_LOCAL_MS` for a local endpoint on any harness. A cloud endpoint on the same harness keeps its own limit, a per-agent limit takes precedence, and the local inactivity stop still applies.
- **Owner** — product maintainer.

---

## Architecture, Packaging, Deployment & Security

### A01 · active · local-first single-instance SQLite WAL architecture
Keep the local-first, single-instance architecture with per-project SQLite WAL and JSON files, avoiding mandatory external databases, fleet managers, or low-code canvases.
- **Why** — Keeps local multi-agent orchestration self-contained and simple to operate.
- **Proof** — Cold server boots cleanly from local SQLite WAL and file directory without external DB dependencies.
- **Owner** — product maintainer.

### A02 · active · declarative harness descriptors
Launch user-selected harnesses through declarative descriptors supporting native and local paths without hardcoding provider-specific exceptions across core orchestration.
- **Why** — Enables bring-your-own-harness extensibility across ecosystems.
- **Proof** — Descriptor validation and CLI runner tests pass for configured harnesses.
- **Owner** — product maintainer.

### A03 · active · portable product config vs instance policies
Keep configurable product support in code separate from instance-specific provider terms, credentials, and environment restrictions.
- **Why** — Instance-specific account constraints must not be baked into portable product code.
- **Proof** — Curated release scan finds zero private instance config or account details.
- **Owner** — product maintainer.

### A04 · active · composable external MCP servers
Support zero, one, or many user MCP servers alongside built-in access, keeping outbound connections in harness configuration without phantom prompt catalogs.
- **Why** — Agents must not assume unconnected tools are active.
- **Proof** — Built-in MCP server operates cleanly in isolation without external MCP dependencies.
- **Owner** — product maintainer.

### A05 · active · credential-derived MCP identity and create-only task scope
Derive inbound MCP identity strictly from credentials, keep agent task creation create-only, and never allow payloads to assert identity or certify/verdict their own tasks.
- **Why** — Prevents privilege escalation and self-certification.
- **Proof** — `mcp-task-create.test.js` scope-pin and attribution assertions pass.
- **Owner** — product maintainer.

### A06 · active · persistent tool approval and operator separation
Preserve tool approval and denial by name and source across reconnects, keeping operator-only capabilities separate.
- **Why** — Reconnecting tools must not reset denied tools back to pending.
- **Proof** — Tool approval state persists by name and source.
- **Owner** — product maintainer.

### A07 · active · multi-user RBAC and scoped keys
Support distinct users and multiple scoped keys with granular roles in Settings and API, enforcing permitted and denied actions server-side including viewer escalation denial.
- **Why** — UI button hiding cannot enforce security boundaries.
- **Proof** — Viewer 403 denials, scoped project isolation, tokenVersion invalidation on scope narrowing, and admin-only route enforcement pass in live API tests.
- **Owner** — product maintainer.

### A08 · active · zero secrets in argv, chat, logs, or UI typing
Keep credentials out of CLI argv, chat transcripts, logs, and browser logs; allow operators to configure secure credentials cleanly.
- **Why** — Process lists and logs are easily exposed.
- **Proof** — Static credential scans and auth tests confirm zero secret leakage.
- **Owner** — product maintainer.

### A09 · active · explicit network exposure boundaries
Honor configured bind hosts and network boundaries without assuming public exposure is authorized.
- **Why** — Local-first servers must bind and validate origin boundaries explicitly.
- **Proof** — Ephemeral tests bind loopback cleanly without unintended external exposure.
- **Owner** — product maintainer.

### A10 · active · project-scoped Git destinations and pinned PR approvals
Support generic SSH or HTTPS Git destinations scoped per project with explicit repository, branch, and merge policies, pinning PR approvals to reviewed source commits.
- **Why** — Ambient working directories or unpinned SHAs risk merging unreviewed code.
- **Proof** — PR review and merge gate tests enforce exact SHA pinning and invalid-remote rejection.
- **Owner** — product maintainer.

### A11 · active · separation of serving runtime and agent worktrees
Keep serving main checkouts separate from agent feature branches/worktrees; sync bases, review, smoke-test, and promote only through authorized paths.
- **Why** — Direct edits on serving runtime checkouts risk instability and uncommitted drift.
- **Proof** — Runtime guardrail checks verify clean branch isolation and merge-tree safety.
- **Owner** — product maintainer.

### A12 · active · graceful drain and shutdown
Support graceful drain and shutdown around authorized updates to protect in-flight work, without autonomous self-restart or stopping services to edit governed files.
- **Why** — Abrupt stops corrupt in-flight runs.
- **Proof** — Admin drain -> drain-status -> health reflection -> cancel round-trip passes and rejects non-admins.
- **Owner** — product maintainer.

### A13 · active · independent governance and promotion authority
Separate ordinary reviewer approval from operator authority to merge, promote, or manage admin maintenance routes.
- **Why** — Workers must not promote themselves or bypass operator controls.
- **Proof** — Role checks enforce admin/operator boundaries across protected mutations.
- **Owner** — product maintainer.

### A14 · active · documented package and installer dependencies
Document exact package installation and runtime requirements clearly across README, deployment guides, and container artifacts without drifting from verified tested installers.
- **Why** — Stale install docs break fresh user deployments.
- **Proof** — Clean package installation from packed tarball boots cleanly and passes endpoint checks.
- **Owner** — product maintainer.

### A15 · active · clean staging and tested package verification
Curate, validate, and clean-install packed release artifacts in an isolated directory before tagging or public release; never force-push public history or bundle runtime state.
- **Why** — Passing tests in a dirty dev checkout do not prove a fresh package works.
- **Proof** — Packed `.tgz` extracts into a clean directory, installs production dependencies, and boots cold OOBE cleanly.
- **Owner** — product maintainer.

### A16 · active · pre-push E2E feature validation and leak scanning
Verify every push through automated API write+reload contracts, live headless browser E2E checks, and (for main/releases) curated tree leak scanning, release-gate checks, and cold `.tgz` OOBE boot verification, bound to a content-addressed git tree receipt.
- **Why** — Static checks and mocked unit tests allowed broken UI and 500-level API bugs to ship unnoticed.
- **Proof** — `scripts/pre-push-feature-gate.mjs` and `scripts/hooks/pre-push` fail closed unless a valid `.git/synapse-gate-receipt.json` matches `HEAD^{tree}`.
- **Owner** — product maintainer.

### A17 · active · scoped agent context and reviewed memory updates
Push only small stable identity and decision rules at boot, resume only attributable sessions, expose project knowledge on demand, and review proposed durable updates.
- **Why** — Unreviewed global memory injection spreads stale or cross-project assumptions.
- **Proof** — Context injection respects project boundaries and size limits.
- **Owner** — product maintainer.

### A18 · active · quiet-window awareness and daemon preservation
Respect quiet windows and stop signals (`SIGTERM`/143), and keep long-running daemon work distinct from stalled or abandoned campaigns.
- **Why** — Reaping active daemons or ignoring stop signals disrupts scheduled maintenance.
- **Proof** — Orphan reconciliation preserves daemon tasks while reaping stale abandoned runs.
- **Owner** — product maintainer.
