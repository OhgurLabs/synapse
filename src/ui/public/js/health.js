/**
 * @module health.js
 * @domain Health Panel & Monitoring
 * @description System health metrics, agent health cards, circuit breaker state,
 *   alerts, routing weights, error history, SSE error stream. Also hosts shared
 *   formatting utilities (escapeHtml, formatDuration, formatTimestamp) used by
 *   tasks.js, campaigns.js, and modals.js.
 *
 * @namespace window.SynapseHealth
 * @exports {
 *   renderHealthPanel(force?: boolean): void,
 *   refreshAlerts(): void,
 *   renderAlerts(): void,
 *   fetchRoutingWeights(): void,
 *   renderRoutingWeightsTable(): void,
 *   startRoutingWeightsPolling(): void,
 *   stopRoutingWeightsPolling(): void,
 *   connectErrorStream(): void,
 *   escapeHtml(text: string): string,
 *   formatDuration(ms: number): string,
 *   formatTimestamp(ts: string|number): string,
 *   formatTimeUntil(targetDate: string|Date): string,
 *   formatTimeSince(targetDate: string|Date): string
 * }
 * @depends window.SynapseWebSocket.authFetch
 *          window.SynapseAgents.openAgentSettings
 * @init init() — call after DOMContentLoaded
 */
(function () {
  'use strict';

  // --- State ---
  let healthPanel = null;
  let alertsPanel = null;
  let routingWeightsData = null;
  let routingWeightsSortCol = 'computed_weight';
  let routingWeightsSortDir = 'desc';
  let routingWeightsPollTimer = null;
  let errorStreamSource = null;

  // --- Utility Functions (shared across modules) ---
  function escapeHtml(str) {
    if (!str && str !== 0) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDuration(ms) {
    if (!ms || ms < 0) return '0s';
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm ' + sec + 's';
    return sec + 's';
  }

  function formatTimestamp(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleString();
    } catch (_) { return String(ts); }
  }

  function formatTimeUntil(targetDate) {
    if (!targetDate) return '';
    const diff = new Date(targetDate) - Date.now();
    if (diff <= 0) return 'now';
    return 'in ' + formatDuration(diff);
  }

  function formatTimeSince(targetDate) {
    if (!targetDate) return '';
    const diff = Date.now() - new Date(targetDate);
    if (diff <= 0) return 'just now';
    return formatDuration(diff) + ' ago';
  }

  // --- Health Panel ---
  const HEALTH_TTL_MS = 2000;
  let _healthCacheData = null;
  let _healthCacheAt = 0;
  let _healthInflight = null;

  function isDocHidden() {
    return typeof document !== 'undefined' && (document.hidden === true || document.visibilityState === 'hidden');
  }

  function fetchHealth(force) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return Promise.resolve(null);
    const now = Date.now();
    const bypassCache = Boolean(force || _healthCacheData?.drain?.draining === true);
    if (!bypassCache && _healthCacheData !== null && (now - _healthCacheAt) < HEALTH_TTL_MS) {
      return Promise.resolve(_healthCacheData);
    }
    if (!bypassCache && _healthInflight) {
      return _healthInflight;
    }
    const promise = Promise.resolve()
      .then(function () { return authFetch('/api/health'); })
      .then(function (res) {
        if (!res || !res.ok) throw new Error(res ? ('HTTP ' + res.status) : 'Health fetch failed');
        return res.json();
      })
      .then(function (data) {
        _healthCacheData = data;
        _healthCacheAt = Date.now();
        window.SynapseUiUpdateBanner?.checkUiBundleHash?.(data?.build?.uiBundleHash);
        return data;
      })
      .finally(function () {
        if (_healthInflight === promise) _healthInflight = null;
      });
    _healthInflight = promise;
    return promise;
  }

  function renderHealthPanel(force) {
    const panel = healthPanel || document.getElementById('health-panel');
    if (!panel) return;

    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;

    fetchHealth(force).then(function (data) {
      if (!data) return;
      const agents = data.agents || {};
      const cb = data.circuitBreaker || {};
      const mem = data.memory || {};
      const metrics = data.metrics || {};
      const uptime = (data.uptime && data.uptime.human) || '';

      // Group agents by provider
      const byProvider = {};
      const agentNames = Object.keys(agents);
      for (let i = 0; i < agentNames.length; i++) {
        const name = agentNames[i];
        const agent = agents[name];
        const prov = agent.provider || 'unknown';
        if (!byProvider[prov]) byProvider[prov] = [];
        if (name.toLowerCase().startsWith('governor') || agent.role === 'governor') continue;
        byProvider[prov].push({ name: name, status: agent.status, model: agent.model, _status: agent._status, provider: prov });
      }

      let html = '<div class="health-panel-header">\u26A1 Health';
      if (uptime) html += ' <span style="font-weight:400;opacity:0.5">' + escapeHtml(uptime) + '</span>';
      html += '</div>';

      // Metrics grid
      const memVal = mem.heapUsed || 0;
      const taskVal = (metrics.activeTasks != null) ? metrics.activeTasks : 0;
      const queueVal = (metrics.queueDepth != null) ? metrics.queueDepth : 0;
      const agentCount = data.agentCount || agentNames.length;
      html += '<div class="metrics-grid">';
      html += metricCardHtml('Tasks', taskVal, taskVal > 20 ? 'danger' : taskVal > 10 ? 'warning' : 'good');
      html += metricCardHtml('Queue', queueVal, queueVal > 50 ? 'danger' : queueVal > 20 ? 'warning' : '');
      html += metricCardHtml('Mem MB', memVal, memVal > 400 ? 'danger' : memVal > 200 ? 'warning' : '');
      html += metricCardHtml('Agents', agentCount, '');
      html += '</div>';

      // Agent cards grouped by provider
      const providerNames = Object.keys(byProvider);
      if (providerNames.length > 0) {
        html += '<div class="health-section">';
        html += '<div class="health-section-title"><span class="section-icon">\uD83E\uDD16</span>Agents</div>';
        for (let pi = 0; pi < providerNames.length; pi++) {
          const prov = providerNames[pi];
          const provAgents = byProvider[prov];
          const cbState = (cb[prov] && cb[prov].state) ? cb[prov].state : 'closed';
          html += '<div class="provider-group">';
          html += '<div class="provider-header">';
          html += '<span class="provider-name">' + escapeHtml(prov) + ' <span class="provider-agent-count">(' + provAgents.length + ')</span></span>';
          html += '<span class="circuit-breaker-badge ' + escapeHtml(cbState) + '">' + escapeHtml(cbState) + '</span>';
          html += '</div>';
          html += '<div class="agent-grid">';
          for (let ai = 0; ai < provAgents.length; ai++) {
            const a = provAgents[ai];
            const rawStatus = a.status || 'idle';
            const statusKey = rawStatus.split(' ')[0];
            const isUnavailable = a._status === 'inactive' || a._status === 'disabled';
            html += '<div class="agent-card provider-' + escapeHtml(prov) + (isUnavailable ? ' unavailable' : '') + '">';
            html += '<div class="agent-card-name">' + escapeHtml(a.name) + '</div>';
            html += '<div class="agent-card-model">' + escapeHtml(a.model || '') + '</div>';
            html += '<div class="agent-card-status">';
            html += '<span class="agent-status-dot ' + escapeHtml(statusKey) + '"></span>';
            html += '<span class="agent-status-label">' + escapeHtml(rawStatus) + '</span>';
            html += '</div></div>';
          }
          html += '</div></div>';
        }
        html += '</div>';
      }

      // Shared Pools section (rendered when backend includes sharedPools snapshot)
      if (data.sharedPools && typeof data.sharedPools === 'object') {
        html += buildSharedPoolsSectionHtml(data.sharedPools);
      }

      // Routing weights section (rendered inline when data is available)
      if (routingWeightsData && routingWeightsData.length > 0) {
        html += '<div class="health-section" id="routing-weights-section">';
        html += '<div class="health-section-title"><span class="section-icon">\u2696\uFE0F</span>Routing Weights</div>';
        html += buildRoutingWeightsTableHtml();
        html += '</div>';
      }

      panel.innerHTML = html;
      wireSharedPoolActions(panel);
      wireRoutingWeightsSorting(panel);
    }).catch(function (e) {
      console.warn('[health] renderHealthPanel failed:', e.message);
      if (!panel.hasChildNodes()) {
        panel.innerHTML = '<div class="health-empty">Health unavailable</div>';
      }
    });
  }

  function metricCardHtml(label, value, cls) {
    return '<div class="metric-card">' +
      '<div class="metric-label">' + escapeHtml(label) + '</div>' +
      '<div class="metric-value' + (cls ? ' ' + cls : '') + '">' + escapeHtml(String(value)) + '</div>' +
      '</div>';
  }

  // --- Shared Pools ---
  const UNSAFE_POOL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  function normalizeSharedPoolEntries(sharedPools) {
    const out = [];
    if (!sharedPools || typeof sharedPools !== 'object') return out;
    const raw = sharedPools.pools;
    const fallbackLimit = Number.isFinite(Number(sharedPools.defaultLimit)) ? Number(sharedPools.defaultLimit) : 0;
    const pushEntry = function (key, info) {
      const poolKey = String(key || '');
      if (!poolKey || UNSAFE_POOL_KEYS.has(poolKey)) return;
      const obj = info && typeof info === 'object' ? info : {};
      const used = Number.isFinite(Number(obj.used)) ? Number(obj.used) : 0;
      const limit = Number.isFinite(Number(obj.limit)) ? Number(obj.limit) : fallbackLimit;
      const drainingToLimit = Boolean(obj.drainingToLimit) || (limit > 0 && used > limit);
      const evicted = Boolean(obj.evicted);
      const cooldownUntil = obj.cooldownUntil != null ? obj.cooldownUntil : null;
      const reason = obj.reason != null ? String(obj.reason) : '';
      out.push({ poolKey: poolKey, used: used, limit: limit, drainingToLimit: drainingToLimit, evicted: evicted, cooldownUntil: cooldownUntil, reason: reason });
    };
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (!item || typeof item !== 'object') continue;
        pushEntry(item.poolKey || item.key || '', item);
      }
    } else if (raw && typeof raw === 'object') {
      const keys = Object.keys(raw);
      for (let i = 0; i < keys.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(raw, keys[i])) continue;
        pushEntry(keys[i], raw[keys[i]]);
      }
    }
    return out;
  }

  function buildSharedPoolsSectionHtml(sharedPools) {
    const entries = normalizeSharedPoolEntries(sharedPools);
    const defaultLimit = Number.isFinite(Number(sharedPools.defaultLimit)) ? Number(sharedPools.defaultLimit) : null;
    let html = '<div class="health-section" id="shared-pools-section">';
    html += '<div class="health-section-title"><span class="section-icon">\u2699\uFE0F</span>Shared Pools';
    if (defaultLimit !== null) {
      html += ' <span class="provider-agent-count">(default ' + escapeHtml(String(defaultLimit)) + ')</span>';
    }
    html += '</div>';
    html += '<div class="shared-pools-list">';
    if (entries.length === 0) {
      html += '<div class="health-empty">No active pools</div>';
    } else {
      for (let i = 0; i < entries.length; i++) {
        const p = entries[i];
        const safeKey = escapeHtml(p.poolKey);
        const untilLabel = (p.evicted && p.cooldownUntil) ? formatTimeUntil(p.cooldownUntil) : '';
        html += '<div class="shared-pool-row' + (p.evicted ? ' is-evicted' : '') + (p.drainingToLimit ? ' is-draining' : '') + '" data-pool-key="' + safeKey + '">';
        html += '<div class="shared-pool-main">';
        html += '<span class="shared-pool-key" title="' + safeKey + '">' + safeKey + '</span>';
        html += '<span class="shared-pool-usage">' + escapeHtml(String(p.used)) + '/' + escapeHtml(String(p.limit)) + '</span>';
        if (p.drainingToLimit) {
          html += '<span class="shared-pool-badge draining" data-draining-to-limit="true" title="Active sessions exceed the configured limit">draining to limit</span>';
        }
        if (p.evicted) {
          html += '<span class="shared-pool-badge evicted">Cooldown' + (untilLabel ? ' ' + escapeHtml(untilLabel) : '') + '</span>';
        } else {
          html += '<span class="shared-pool-badge ok">OK</span>';
        }
        html += '</div>';
        if (p.evicted) {
          html += '<div class="shared-pool-actions">';
          if (p.reason) {
            html += '<span class="shared-pool-reason" title="' + escapeHtml(p.reason) + '">' + escapeHtml(p.reason) + '</span>';
          }
          html += '<button type="button" class="shared-pool-clear-btn" data-pool-key="' + safeKey + '" aria-label="Clear cooldown for ' + safeKey + '">Clear Cooldown</button>';
          html += '</div>';
        }
        html += '</div>';
      }
    }
    html += '<div class="shared-pool-error" role="alert" hidden></div>';
    html += '</div></div>';
    return html;
  }

  function showSharedPoolError(panel, message) {
    const errEl = panel && typeof panel.querySelector === 'function' ? panel.querySelector('.shared-pool-error') : null;
    if (errEl) {
      errEl.textContent = message;
      errEl.hidden = false;
    }
    if (window.SynapseMessages && window.SynapseMessages.showToast) {
      window.SynapseMessages.showToast(message, 'error');
    }
  }

  function wireSharedPoolActions(panel, onCleared) {
    if (!panel || typeof panel.querySelectorAll !== 'function') return;
    const buttons = panel.querySelectorAll('.shared-pool-clear-btn');
    for (let i = 0; i < buttons.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function (e) {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          const poolKey = (btn.dataset && btn.dataset.poolKey) || (typeof btn.getAttribute === 'function' ? btn.getAttribute('data-pool-key') : '');
          if (!poolKey || UNSAFE_POOL_KEYS.has(poolKey)) return;
          const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
          if (!authFetch) return;
          const errEl = typeof panel.querySelector === 'function' ? panel.querySelector('.shared-pool-error') : null;
          if (errEl) {
            errEl.textContent = '';
            errEl.hidden = true;
          }
          btn.disabled = true;
          Promise.resolve()
            .then(function () {
              return authFetch('/api/pools/' + encodeURIComponent(poolKey) + '/clear-eviction', { method: 'POST' });
            })
            .then(function (res) {
              if (!res || !res.ok) {
                const statusLabel = res ? ('HTTP ' + res.status) : 'Request failed';
                const parseErr = res && typeof res.json === 'function'
                  ? res.json().catch(function () { return {}; })
                  : Promise.resolve({});
                return parseErr.then(function (body) {
                  const detail = (body && (body.error || body.message)) || statusLabel;
                  throw new Error(detail);
                });
              }
              if (window.SynapseMessages && window.SynapseMessages.showToast) {
                window.SynapseMessages.showToast('Cleared cooldown for ' + poolKey, 'success');
              }
              if (typeof onCleared === 'function') {
                onCleared(poolKey);
              } else {
                renderHealthPanel(true);
              }
            })
            .catch(function (err) {
              btn.disabled = false;
              showSharedPoolError(panel, 'Failed to clear cooldown: ' + (err && err.message ? err.message : 'Unknown error'));
            });
        });
      })(buttons[i]);
    }
  }

  // --- Routing Weights ---
  function fetchRoutingWeights() {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;
    authFetch('/api/routing-weights').then(function (r) { return r.json(); }).then(function (data) {
      routingWeightsData = data.stats || [];
      renderRoutingWeightsTable();
    }).catch(function (e) {
      console.warn('[health] fetchRoutingWeights failed:', e.message);
    });
  }

  function buildRoutingWeightsTableHtml() {
    if (!routingWeightsData || routingWeightsData.length === 0) {
      return '<div class="health-empty">No routing data yet</div>';
    }

    const sorted = routingWeightsData.slice().sort(function (a, b) {
      let va = a[routingWeightsSortCol] != null ? a[routingWeightsSortCol] : 0;
      let vb = b[routingWeightsSortCol] != null ? b[routingWeightsSortCol] : 0;
      if (typeof va === 'string') va = va.toLowerCase();
      if (typeof vb === 'string') vb = vb.toLowerCase();
      const cmp = va < vb ? -1 : va > vb ? 1 : 0;
      return routingWeightsSortDir === 'asc' ? cmp : -cmp;
    });

    const maxWeight = routingWeightsData.reduce(function (m, r) {
      return Math.max(m, r.computed_weight || 0);
    }, 1);

    const cols = [
      { key: 'agent_id', label: 'Agent' },
      { key: 'task_category', label: 'Category' },
      { key: 'success_rate', label: 'Success' },
      { key: 'total_dispatches', label: 'Runs' },
      { key: 'computed_weight', label: 'Weight' },
    ];

    let html = '<div style="padding:0 8px 8px"><table class="routing-weights-table"><thead><tr>';
    for (let ci = 0; ci < cols.length; ci++) {
      const col = cols[ci];
      const isActive = routingWeightsSortCol === col.key;
      const arrow = isActive ? (routingWeightsSortDir === 'asc' ? '\u25B2' : '\u25BC') : '\u25BE';
      html += '<th data-col="' + escapeHtml(col.key) + '">' + escapeHtml(col.label) +
        ' <span class="sort-arrow' + (isActive ? ' active' : '') + '">' + arrow + '</span></th>';
    }
    html += '</tr></thead><tbody>';

    for (let ri = 0; ri < sorted.length; ri++) {
      const row = sorted[ri];
      const barW = Math.round(((row.computed_weight || 0) / maxWeight) * 60);
      const srStr = row.success_rate != null ? (row.success_rate * 100).toFixed(0) + '%' : '\u2013';
      const isInsufficient = row.weight_reason === 'insufficient_data_fallback';
      const wt = row.computed_weight != null ? (typeof row.computed_weight.toFixed === 'function' ? row.computed_weight.toFixed(2) : String(row.computed_weight)) : '0';
      html += '<tr>';
      html += '<td>' + escapeHtml(row.agent_id) + '</td>';
      html += '<td>' + escapeHtml(row.task_category) + '</td>';
      html += '<td class="' + (isInsufficient ? 'rw-insufficient' : '') + '">' + escapeHtml(srStr) + '</td>';
      html += '<td>' + escapeHtml(String(row.total_dispatches || 0)) + '</td>';
      html += '<td><span class="rw-weight-bar" style="width:' + barW + 'px"></span>' + escapeHtml(wt) + '</td>';
      html += '</tr>';
    }
    html += '</tbody></table></div>';
    return html;
  }

  function renderRoutingWeightsTable() {
    const section = document.getElementById('routing-weights-section');
    if (!section) {
      // Section doesn't exist yet — trigger a full panel re-render which will include it
      renderHealthPanel();
      return;
    }
    // Preserve the section title, replace only the table content
    const title = section.querySelector('.health-section-title');
    section.innerHTML = '';
    if (title) section.appendChild(title);
    const tmp = document.createElement('div');
    tmp.innerHTML = buildRoutingWeightsTableHtml();
    while (tmp.firstChild) section.appendChild(tmp.firstChild);
    wireRoutingWeightsSorting(section);
  }

  function wireRoutingWeightsSorting(root) {
    const table = (root || document).querySelector('.routing-weights-table');
    if (!table) return;
    const headers = table.querySelectorAll('th[data-col]');
    for (let i = 0; i < headers.length; i++) {
      (function (th) {
        th.addEventListener('click', function () {
          const col = th.dataset.col;
          if (routingWeightsSortCol === col) {
            routingWeightsSortDir = routingWeightsSortDir === 'asc' ? 'desc' : 'asc';
          } else {
            routingWeightsSortCol = col;
            routingWeightsSortDir = 'desc';
          }
          renderRoutingWeightsTable();
        });
      })(headers[i]);
    }
  }

  function startRoutingWeightsPolling() {
    if (routingWeightsPollTimer) return;
    fetchRoutingWeights();
    routingWeightsPollTimer = setInterval(function () {
      if (isDocHidden()) return;
      fetchRoutingWeights();
    }, 10000);
  }

  function stopRoutingWeightsPolling() {
    if (routingWeightsPollTimer) {
      clearInterval(routingWeightsPollTimer);
      routingWeightsPollTimer = null;
    }
  }

  // --- Error Stream (SSE) ---
  function connectErrorStream() {
    if (errorStreamSource) return;
    try {
      const meta = document.querySelector('meta[name="synapse-token"]');
      const token = meta ? meta.getAttribute('content') : '';
      const url = token
        ? '/api/errors/stream?token=' + encodeURIComponent(token)
        : '/api/errors/stream';
      const src = new EventSource(url);
      src.addEventListener('error', function (e) {
        // Network/connection error — EventSource will auto-reconnect; don't crash
        if (src.readyState === EventSource.CLOSED) {
          errorStreamSource = null;
        }
      });
      src.addEventListener('error', function (e) {
        try {
          const err = JSON.parse(e.data);
          console.debug('[health] error-stream event:', err.category, err.agentId, err.message);
        } catch (_) { /* non-data error event */ }
      });
      errorStreamSource = src;
    } catch (e) {
      console.warn('[health] connectErrorStream failed:', e.message);
    }
  }

  // --- Alerts ---
  function refreshAlerts() {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;
    authFetch('/api/alerts').then(function (r) { return r.json(); }).then(function (data) {
      if (Array.isArray(data)) {
        window._synapseAlerts = data;
        renderAlerts();
      }
    }).catch(function (e) {
      console.warn('[health] refreshAlerts failed:', e.message);
    });
  }

  // Dismiss one alert (identity key survives pattern-scan refires)
  function ackAlert(key) {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch || !key) return;
    authFetch('/api/alerts/' + encodeURIComponent(key) + '/dismiss', { method: 'POST' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      window._synapseAlerts = (window._synapseAlerts || []).filter(function (a) { return a._key !== key; });
      renderAlerts();
    }).catch(function (e) {
      if (window.SynapseMessages && window.SynapseMessages.showToast) {
        window.SynapseMessages.showToast('Failed to dismiss alert: ' + e.message, 'error');
      }
    });
  }

  // Dismiss everything currently visible
  function ackAllAlerts() {
    const authFetch = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (!authFetch) return;
    const alertsBefore = (window._synapseAlerts || []).length;
    authFetch('/api/alerts/clear', { method: 'POST' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      window._synapseAlerts = [];
      renderAlerts();
      if (window.SynapseMessages && window.SynapseMessages.showToast) {
        window.SynapseMessages.showToast(alertsBefore ? 'Alerts cleared' : 'All alerts marked read', 'success');
      }
    }).catch(function (e) {
      if (window.SynapseMessages && window.SynapseMessages.showToast) {
        window.SynapseMessages.showToast('Failed: ' + e.message, 'error');
      }
    });
  }

  var ALERTS_RENDER_CAP = 200;

  function renderAlerts() {
    const panel = alertsPanel || document.getElementById('alerts-panel');
    if (!panel) return;
    const alerts = window._synapseAlerts || [];
    // The section only exists while there is something to read; the Activity tab counts it too.
    const section = document.getElementById('activity-alerts');
    if (section) section.hidden = alerts.length === 0;
    const count = document.getElementById('activity-alerts-count');
    if (count) count.textContent = alerts.length;
    window.SynapseMessages?.updateSystemToggleBadge?.();
    if (alerts.length === 0) {
      panel.innerHTML = '';
      return;
    }

    let html = '<div class="alerts-header">\u26A0 Alerts <span style="font-weight:400;opacity:0.6">(' + alerts.length + ')</span>' +
      '<button type="button" id="alerts-clear-btn" class="alerts-clear-btn" title="Dismiss every alert shown here">Clear alerts</button></div>';
    html += '<div class="alerts-grid">';
    const renderCount = Math.min(alerts.length, ALERTS_RENDER_CAP);
    for (let i = 0; i < renderCount; i++) {
      const alert = alerts[i];
      const sev = alert.severity || 'warning';
      const title = alert.name || alert.title || alert.condition || 'Alert';
      const detail = alert.description || alert.message || alert.detail || '';
      html += '<div class="alert-row severity-' + escapeHtml(sev) + '" data-key="' + escapeHtml(alert._key || '') + '">';
      html += '<span class="alert-severity-icon ' + escapeHtml(sev) + '">' + (sev === 'critical' ? '\uD83D\uDD34' : '\u26A0') + '</span>';
      html += '<span class="alert-title">' + escapeHtml(title) + '</span>';
      html += '<button type="button" class="alert-ack-btn" title="Dismiss alert" aria-label="Dismiss alert: ' + escapeHtml(title) + '">\u2715<span class="alert-ack-label">Dismiss</span></button>';
      html += '<span class="alert-expand-chevron">\u25B6</span>';
      html += '</div>';
      if (detail) {
        html += '<div class="alert-expanded-detail">';
        html += '<div class="alert-expanded-detail-inner"><div class="alert-full-detail">' + escapeHtml(detail) + '</div></div>';
        html += '</div>';
      }
    }
    if (alerts.length > renderCount) {
      html += '<div style="opacity:.6;font-size:10px;padding:4px 8px">+' + (alerts.length - renderCount) + ' more \u2014 use clear all to reset</div>';
    }
    html += '</div>';
    panel.innerHTML = html;

    const ackAllBtn = panel.querySelector('#alerts-clear-btn');
    if (ackAllBtn) ackAllBtn.addEventListener('click', function (e) { e.stopPropagation(); ackAllAlerts(); });

    // Wire expand/collapse on each alert row; the ✕ button dismisses
    const rows = panel.querySelectorAll('.alert-row');
    for (let i = 0; i < rows.length; i++) {
      (function (row) {
        const ackBtn = row.querySelector('.alert-ack-btn');
        if (ackBtn) ackBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          ackAlert(row.getAttribute('data-key'));
        });
        row.addEventListener('click', function () {
          const detailEl = row.nextElementSibling;
          if (detailEl && detailEl.classList.contains('alert-expanded-detail')) {
            const isOpen = detailEl.classList.contains('open');
            detailEl.classList.toggle('open', !isOpen);
            row.classList.toggle('expanded', !isOpen);
          }
        });
      })(rows[i]);
    }
  }

  function init() {
    healthPanel = document.getElementById('health-panel');
    alertsPanel = document.getElementById('alerts-panel');
  }

  // --- Public API ---
  window.SynapseHealth = {
    fetchHealth,
    renderHealthPanel,
    buildSharedPoolsSectionHtml,
    wireSharedPoolActions,
    refreshAlerts,
    renderAlerts,
    fetchRoutingWeights,
    renderRoutingWeightsTable,
    startRoutingWeightsPolling,
    stopRoutingWeightsPolling,
    connectErrorStream,
    escapeHtml,
    formatDuration,
    formatTimestamp,
    formatTimeUntil,
    formatTimeSince,
    init,
  };
})();
