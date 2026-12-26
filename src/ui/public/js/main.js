/**
 * main.js — ES Module Entry Point
 *
 * Orchestrates initialization of all Synapse UI modules in correct dependency
 * order. Contains NO business logic — only initialization sequencing.
 *
 * Load order (IIFE scripts must be loaded before this module via <script> tags
 * in index.html, or imported here as side-effect imports):
 *
 *   Phase 1 — Standalone UI (no deps):
 *     theme.js      → window.SynapseTheme
 *     sidebar.js    → window.SynapseSidebar
 *
 *   Phase 2 — Core Infrastructure:
 *     health.js     → window.SynapseHealth   (provides escapeHtml, formatters)
 *     agents.js     → window.SynapseAgents   (needs health utilities)
 *     budget.js     → window.SynapseBudget   (needs health.escapeHtml)
 *     guardrails.js → window.SynapseGuardrails (needs health utilities)
 *     checkpoints.js → window.SynapseCheckpoints (needs guardrails)
 *     (routing-storage/timeline/routing-outcomes/routing-audit/
 *      routing-analytics were removed in the dead-UI cleanup — their panels'
 *      markup was stripped from index.html in the dashboard consolidation)
 *     analytics-dashboard.js → window.SynapseAnalyticsDashboard (needs health utilities)
 *
 *   Phase 3 — Message & Task Systems:
 *     messages.js   → window.SynapseMessages (needs agents.agentColors)
 *     workspace-model.js → window.SynapseWorkspaceModel (pure read model; needs nothing)
 *     tasks.js      → window.SynapseTasks    (needs health utilities)
 *     campaigns.js  → window.SynapseCampaigns (needs tasks + health)
 *     shell-nav.js  → window.SynapseShellNav (views, Work scope and counters)
 *
 *   Phase 4 — Input & Modals:
 *     input.js      → window.SynapseInput    (needs messages + agents)
 *     modal-base.js → window.SynapseModalBase (standalone reusable component)
 *     modals.js     → window.SynapseModals   (needs input + health + modal-base)
 *     onboarding.js → window.SynapseOnboarding (needs modals + websocket)
 *
 *   Phase 5 — WebSocket (last — connects and triggers all modules):
 *     websocket.js  → window.SynapseWebSocket
 *
 * Because these are IIFEs (not ES modules), they attach to window.* on load.
 * main.js coordinates init() calls after DOMContentLoaded.
 */

// Side-effect imports: each IIFE attaches to window.SynapseXxx
import './theme.js';
import './sidebar.js';
import './ui-update-banner.js';
import './auth.js';
import './health.js';
import './agents.js';
import './budget.js';
import './guardrails.js';
import './checkpoints.js';
import './tracing-utils.js';
import './reviewer-metrics.js';
import './workspace-model.js';
import './messages.js';
import './tasks.js';
import './conversation.js';
import './campaigns.js';
import './shell-nav.js';
import './loops.js';
import './prs.js';
import './fleet-context.js';
import './input.js';
import './modal-base.js';
import './modals.js';
import './onboarding.js';
import './steering.js';
import './viewer.js';
import './websocket.js';

document.addEventListener('DOMContentLoaded', function () {
  // Phase 1: Standalone UI — apply theme and restore sidebar width immediately
  if (window.SynapseTheme) window.SynapseTheme.init();
  if (window.SynapseSidebar) window.SynapseSidebar.init();
  if (window.SynapseUiUpdateBanner) window.SynapseUiUpdateBanner.init();

  // Phase 2: Core Infrastructure
  if (window.SynapseHealth) window.SynapseHealth.init();
  if (window.SynapseAgents) window.SynapseAgents.init();
  if (window.SynapseBudget) window.SynapseBudget.init();
  if (window.SynapseGuardrails) window.SynapseGuardrails.configure({ enabled: true });
  if (window.SynapseCheckpoints) window.SynapseCheckpoints.configure({ enabled: true });
  // Removed inits (dashboard-consolidation cleanup): routing-storage prefetch
  // (its event had zero listeners), timeline / routing-outcomes /
  // routing-audit / routing-analytics / dispatch-detail (their panels'
  // markup was stripped from index.html and the modules were DOM-dead), and
  // SynapseOperatorAudit / SynapseAnalyticsDashboard / SynapseDashboard /
  // SynapseKeyboardShortcuts (globals that no file ever defined).
  if (window.SynapseReviewerMetrics) window.SynapseReviewerMetrics.init();

  // Shell navigation owns tab/panel switching; init it before any view is shown.
  if (window.SynapseShellNav) window.SynapseShellNav.init();

  // Phase 3: Message & Task Systems
  if (window.SynapseMessages) window.SynapseMessages.init();
  if (window.SynapseTasks) window.SynapseTasks.init();
  if (window.SynapseConversation) window.SynapseConversation.init();
  if (window.SynapseCampaigns) window.SynapseCampaigns.init();
  if (window.SynapseLoops) window.SynapseLoops.init();
  if (window.SynapsePrs) {
    const tabPrs = document.getElementById('nav-tab-prs');
    const prsView = document.getElementById('prs-view');
    const prsAuthFetch = (url, opts = {}) => (
      window.SynapseWebSocket && typeof window.SynapseWebSocket.authFetch === 'function'
        ? window.SynapseWebSocket.authFetch(url, opts)
        : fetch(url, { credentials: 'same-origin', ...opts })
    );
    const openPrsView = () => {
      window.SynapseShellNav.show('prs');
      const activeProj = window.SynapseInput?.activeProject || null;
      window.SynapsePrs.open(activeProj);
    };
    window.SynapsePrs.init({
      view: prsView,
      navTab: tabPrs,
      authFetch: prsAuthFetch,
      projectId: window.SynapseInput?.activeProject || null,
      activateTab: openPrsView,
    });
    window.addEventListener('synapse:project-changed', (ev) => {
      if (ev?.detail?.projectId) window.SynapsePrs.setProject(ev.detail.projectId);
    });
  }

  // Phase 4: Input & Modals
  if (window.SynapseInput) window.SynapseInput.init();
  if (window.SynapseModalBase) window.SynapseModalBase.init();
  if (window.SynapseModals) window.SynapseModals.init();
  if (window.SynapseOnboarding) window.SynapseOnboarding.init();
  if (window.SynapseViewer) window.SynapseViewer.init();

  // Phase 5: WebSocket — connect last, after all handlers are registered
  // (guardrails/checkpoints configured in Phase 2, WebSocket triggers real-time updates)
  if (window.SynapseWebSocket) window.SynapseWebSocket.init();
});
