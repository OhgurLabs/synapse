/**
 * @module budget.js
 * @domain Quota Health Display
 * @description Header quota widget sourced from /api/health.
 *
 * @namespace window.SynapseBudget
 * @exports {
 *   updateBudgetWidget(): void,
 *   renderBudgetPanel(): void
 * }
 * @depends window.SynapseWebSocket.authFetch
 * @init init() — call after DOMContentLoaded
 */
(function () {
  'use strict';

  // --- State ---
  let budgetWidget = null;

  // --- Utility Functions ---
  function authFetch(url, opts) {
    const fn = window.SynapseWebSocket?.authFetch;
    if (fn) return fn(url, opts);
    return fetch(url, opts);
  }

  // --- Core Functions ---

  async function fetchHealthData() {
    try {
      const res = await authFetch('/api/health');
      if (!res.ok) return null;
      return await res.json();
    } catch (err) {
      console.error('Quota health fetch error:', err);
      return null;
    }
  }

  function updateQuotaWidget(agents, quotas = {}) {
    if (!budgetWidget) return;

    let available = 0;
    let hasCooling = false;
    let hasPaused = false;
    for (const [, agent] of Object.entries(agents || {})) {
      if (agent.role === 'governor') continue;
      // Lifecycle states that are not dispatchable. Each has its own visual
      // signal on the badge (gray = inactive, amber = paused, red ring =
      // failed, blue pulse = registered) so the widget just needs to skip
      // them — the user already knows where each agent stands. Counting any
      // of these as "ready" misleads the user into expecting a response that
      // can't come.
      if (agent._status === 'inactive') continue;
      if (agent._status === 'failed') continue;
      if (agent._status === 'registered') continue;
      if (agent._status === 'paused') {
        hasPaused = true;
        continue;
      }
      if (!agent.status.startsWith('rate_limited') && !agent.status.startsWith('fallback')) {
        available++;
      } else {
        hasCooling = true;
      }
    }

    // The count is the truth: "X ready" works at any X including 0.
    // The agent strip immediately below shows WHY 0 — a paused badge,
    // an inactive badge, or rate-limited styling on individual agents.
    // We don't need the widget to repeat that context.
    //
    // CSS classes still differentiate visual states:
    //   .danger — agents exist but are cooling (transient warning)
    //   .empty  — nothing to show (no agents, or all inactive/paused)
    budgetWidget.className = 'budget-widget' +
      (available === 0 && hasCooling ? ' danger' : available === 0 ? ' empty' : '');
    const cloud = Object.values(quotas).filter(quota => quota.metering !== 'electricity');
    if (cloud.length) {
      const remaining = cloud.flatMap(quota => quota.windows || []).map(window => window.remainingPct).filter(Number.isFinite);
      budgetWidget.textContent = remaining.length ? Math.min(...remaining).toFixed(0) + '% quota' : '';
      budgetWidget.title = available + ' agents ready';
    } else if (Object.keys(quotas).length) {
      budgetWidget.textContent = 'Local';
      budgetWidget.title = available + ' agents ready';
    } else budgetWidget.textContent = '';
    // Readiness has one home, the roster summary. This chip only carries quota.
    budgetWidget.hidden = !budgetWidget.textContent;
  }

  /**
   * Update quota widget in header (convenience function)
   */
  function updateBudgetWidget() {
    fetchHealthData().then(data => {
      if (data) updateQuotaWidget(data.agents || {}, data.quotas);
    });
  }

  /**
   * Refresh quota widget from /api/health
   */
  function renderBudgetPanel() {
    fetchHealthData().then(data => {
      if (!data) return;
      updateQuotaWidget(data.agents || {}, data.quotas);
    }).catch(err => {
      console.error('Quota widget render error:', err);
    });
  }

  function init() {
    budgetWidget = document.getElementById('budget-widget');
    renderBudgetPanel();
  }

  // --- Public API ---
  window.SynapseBudget = {
    updateBudgetWidget,
    renderBudgetPanel,
    init,
  };
})();
