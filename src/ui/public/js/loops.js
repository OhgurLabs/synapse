/**
 * @module loops.js
 * @domain Top-Level Loops & Sub-Projects Surface (Phase 2B — Stage 4)
 * @description Renders the top-level Loops sidebar peer view:
 *   - Loops list (scope, frozen loopVersion, next fire + timezone, last verdict)
 *   - Loop detail (versioned DAG nodes & Anchors table — no visual canvas builder)
 *   - Manual "Run now" with resolved scope, version, and typed parameter inputs
 *   - Preset schedule selector (hourly | daily-at | weekly-at | weekdays-at + raw cron)
 *     with overlap/missedRun controls and server-computed next 3 fire slots
 *   - Run history table with verdict badges, Anchor assertion summary, operator
 *     Approve/Cancel actions, and Evidence Packet SHA256 inspector
 *
 * @namespace window.SynapseLoops
 */
(function () {
  'use strict';

  let activeView = 'projects'; // 'projects' | 'loops'
  let scopeFilter = '';        // '' = all, '__global__' = global, else projectId
  let loopsList = [];
  let loopsLoading = false;
  let loopsError = null;
  let projectsList = [];
  let selectedLoopId = null;
  let selectedLoopDetail = null;
  let inspectedEvidence = null;
  let selectedRunId = null;
  let selectedRun = null;
  let proofSummary = null;
  let runRequest = 0;
  let refreshSeq = 0;
  let statusNotice = '';
  let stickyNotice = '';
  let scheduleDraft = null;
  // A failed save/arm stays in render state until the next successful save or
  // an edit — a list refresh must never wipe it (audit P1-07).
  let pendingNotice = null;
  let runsPollTimer = null;
  const RUN_POLL_MS = 3000;

  // ── Self-Heal Remediation Section State ───────────────────
  let selfHealFindings = [];
  let selfHealLoading = false;
  let selfHealError = null;
  let selfHealBudgets = null;
  let selfHealBudget = null;
  let selfHealCampaignsByProject = {};
  let selfHealCampaignsLoading = {};
  let selfHealCampaignsError = {};
  let selfHealSelectedProjectId = '';
  let selfHealSelectedCampaignId = '';
  let selfHealSelectedMilestoneId = '';
  let selfHealDismissReasons = {};
  let selfHealApproveShas = {};
  let selfHealApproveReasons = {};
  let selfHealExpandedIds = new Set();
  let selfHealActionBusy = false;
  let selfHealSeq = 0;

  const READ_ONLY_SELF_HEAL_ROLES = new Set(['viewer', 'support']);
  const UNUSABLE_CAMPAIGN_STATUSES = new Set(['retired', 'completed', 'failed']);
  const KNOWN_SELF_HEAL_STATUSES = new Set([
    'open',
    'verified',
    'unverified',
    'repro_timeout',
    'repro_unsafe',
    'awaiting_independent_triage',
    'triaged',
    'resolved',
  ]);
  const KNOWN_REMEDIATION_STATES = new Set([
    'queued',
    'healing',
    'dismissed',
    'needs_operator_attention',
    'awaiting_operator_approval',
    'resolved',
    'halted',
  ]);

  function sessionIsNonOperatorForSelfHeal() {
    const auth = window.SynapseAuth;
    if (!auth) return false;
    const role = typeof auth.userRole === 'string' ? auth.userRole.toLowerCase() : '';
    if (READ_ONLY_SELF_HEAL_ROLES.has(role)) return true;
    return !!auth.userId && auth.userId !== 'default' && role !== 'admin' && role !== 'operator';
  }

  function isLivePhase(phase) {
    return typeof phase === 'string' && phase.length > 0 && phase !== 'terminal';
  }

  function setStickyNotice(message) {
    stickyNotice = message || '';
    statusNotice = stickyNotice;
  }

  function clearStickyNotice() {
    stickyNotice = '';
    statusNotice = '';
    scheduleDraft = null;
  }

  async function readApiError(res) {
    if (!res) return 'network error';
    const text = await res.text();
    try {
      const body = JSON.parse(text);
      const code = body.code || '';
      const message = body.error || body.message || '';
      const head = [res.status, code].filter(Boolean).join(' ');
      if (message && message !== code) return `${head}: ${message}`.trim();
      return head || text || `HTTP ${res.status}`;
    } catch {
      return text || `HTTP ${res.status}`;
    }
  }

  function hasLiveRuns() {
    const runs = selectedLoopDetail?.runs || [];
    if (selectedRun && isLivePhase(selectedRun.phase)) return true;
    return runs.some(run => isLivePhase(run.phase));
  }

  function loopsViewVisible() {
    const el = document.getElementById('loops-view');
    if (!el || !el.isConnected || el.hidden || el.offsetParent === null) return false;
    return getComputedStyle(el).display !== 'none';
  }

  function shouldPollRuns() {
    return activeView === 'loops' && !document.hidden && loopsViewVisible() && !!selectedLoopId && hasLiveRuns();
  }

  function stopRunsPoll() {
    if (runsPollTimer) {
      clearTimeout(runsPollTimer);
      runsPollTimer = null;
    }
  }

  function armRunsPoll() {
    stopRunsPoll();
    if (!shouldPollRuns()) return;
    runsPollTimer = setTimeout(() => { pollDisplayedRuns(); }, RUN_POLL_MS);
  }

  function controlSnapshotKey(el) {
    return el.getAttribute('data-param-key') || el.getAttribute('name') || el.id || '';
  }

  function snapshotLoopsForm() {
    const container = document.getElementById('loops-view');
    if (!container) return null;
    const data = {};
    container.querySelectorAll('input, select, textarea').forEach(el => {
      if (el.getAttribute('data-selfheal-managed') === '1') return;
      const key = controlSnapshotKey(el);
      if (!key) return;
      data[key] = (el.type === 'checkbox' || el.type === 'radio') ? el.checked : el.value;
    });
    return data;
  }

  function restoreLoopsForm(data) {
    const container = document.getElementById('loops-view');
    if (!container || !data) return;
    container.querySelectorAll('input, select, textarea').forEach(el => {
      if (el.getAttribute('data-selfheal-managed') === '1') return;
      const key = controlSnapshotKey(el);
      if (!key || !Object.prototype.hasOwnProperty.call(data, key)) return;
      if (el.type === 'checkbox' || el.type === 'radio') el.checked = Boolean(data[key]);
      else el.value = data[key];
    });
  }

  async function pollDisplayedRuns() {
    runsPollTimer = null;
    if (!shouldPollRuns()) {
      stopRunsPoll();
      return;
    }
    const loopId = selectedLoopId;
    try {
      const res = await apiFetch(`/api/loops/${encodeURIComponent(loopId)}/runs`);
      if (!shouldPollRuns() || !res?.ok || loopId !== selectedLoopId) {
        if (!shouldPollRuns()) stopRunsPoll();
        else armRunsPoll();
        return;
      }
      const data = await res.json();
      const runs = (Array.isArray(data?.runs) ? data.runs : []).slice(0, 25);
      if (!shouldPollRuns() || loopId !== selectedLoopId || !selectedLoopDetail) {
        if (!shouldPollRuns()) stopRunsPoll();
        else armRunsPoll();
        return;
      }
      const prev = new Map((selectedLoopDetail.runs || []).map(run => [run.runId, `${run.phase}|${run.verdict || ''}`]));
      const changed = runs.length !== (selectedLoopDetail.runs || []).length
        || runs.some(run => prev.get(run.runId) !== `${run.phase}|${run.verdict || ''}`);
      selectedLoopDetail.runs = runs;
      const listItem = loopsList.find(loop => loop.loopId === loopId);
      if (listItem) {
        listItem.lastRun = runs.find(run => isLivePhase(run.phase)) || runs[0] || listItem.lastRun;
      }
      if (changed) {
        // Do not snapshot here. loadRunDetail awaits evidence and renders
        // again; a pre-await snapshot would clobber edits made during that gap.
        // render() snapshots the live form immediately before every redraw.
        const updatedSelected = runs.find(run => run.runId === selectedRunId);
        const selectedChanged = updatedSelected && selectedRun && (
          updatedSelected.phase !== selectedRun.phase || updatedSelected.verdict !== selectedRun.verdict
        );
        if (selectedChanged) await loadRunDetail(selectedRunId);
        else render();
      }
    } catch {
      // A transient poll failure must not wipe the operator's notice.
    }
    if (!shouldPollRuns()) {
      stopRunsPoll();
      return;
    }
    armRunsPoll();
  }

  function esc(str) {
    if (window.SynapseHealth && typeof window.SynapseHealth.escapeHtml === 'function') {
      return window.SynapseHealth.escapeHtml(String(str ?? ''));
    }
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function apiFetch(url, opts = {}) {
    if (window.SynapseWebSocket && typeof window.SynapseWebSocket.authFetch === 'function') {
      return window.SynapseWebSocket.authFetch(url, opts);
    }
    return fetch(url, { credentials: 'same-origin', ...opts });
  }

  function verdictBadge(verdict, phase) {
    const label = verdict || phase || 'unknown';
    const cls = verdict ? `verdict-${verdict}` : (phase === 'awaiting_approval' ? 'verdict-awaiting_approval' : '');
    return `<span class="loop-badge ${esc(cls)}">${esc(label)}</span>`;
  }

  function shortSha(sha) {
    if (!sha || typeof sha !== 'string') return '—';
    return sha.slice(0, 10);
  }

  function formatAnchorSummary(anchors) {
    if (!Array.isArray(anchors) || anchors.length === 0) return 'No anchors';
    const passed = anchors.filter(a => a.outcome === 'passed').length;
    const failed = anchors.filter(a => a.outcome === 'failed').length;
    const indet = anchors.filter(a => a.outcome === 'indeterminate').length;
    return `${passed}/${anchors.length} passed${failed ? `, ${failed} failed` : ''}${indet ? `, ${indet} indet` : ''}`;
  }

  // Tab/panel switching is owned by shell-nav; this module only reacts.
  function setActiveView(view) {
    window.SynapseShellNav?.show(view === 'loops' ? 'loops' : 'projects');
  }

  function onViewChanged(ev) {
    activeView = ev?.detail?.view === 'loops' ? 'loops' : 'projects';
    if (activeView === 'loops') refreshAll();
    else stopRunsPoll();
  }

  async function refreshAll(opts = {}) {
    if (opts.clearNotice) clearStickyNotice();
    const preserved = stickyNotice;
    if (preserved) statusNotice = preserved;
    // Paint the toolbar + loading shell synchronously before the first await
    // so #loops-view never sits blank while the fetches are in flight.
    const seq = ++refreshSeq;
    const shSeq = ++selfHealSeq;
    loopsLoading = true;
    loopsError = null;
    selfHealLoading = true;
    selfHealError = null;
    render();
    try {
      const [projRes, loopsRes, selfHealRes] = await Promise.all([
        apiFetch('/api/projects').catch(() => null),
        apiFetch(buildLoopsQueryUrl()),
        apiFetch(buildSelfHealFindingsUrl()).catch(() => null),
      ]);
      // A scope change or Refresh during loading starts a newer request; the
      // older response must not clear the shell or overwrite newer state.
      if (seq !== refreshSeq) return;
      if (projRes && projRes.ok) {
        try {
          const pData = await projRes.json();
          if (seq !== refreshSeq) return;
          projectsList = Array.isArray(pData) ? pData : (pData.projects || []);
        } catch { /* non-fatal: scope filter still works without project list */ }
      }
      if (shSeq === selfHealSeq) {
        await applySelfHealFetchResult(selfHealRes, shSeq);
        if (seq !== refreshSeq) return;
        selfHealCampaignsError = {};
        syncSelfHealSelection();
        if (selfHealSelectedProjectId) {
          await loadSelfHealCampaigns(selfHealSelectedProjectId, { force: true });
          if (seq !== refreshSeq) return;
          syncSelfHealSelection();
        }
        prefetchFindingProjectCampaigns();
      }
      if (loopsRes && loopsRes.ok) {
        const lData = await loopsRes.json();
        if (seq !== refreshSeq) return;
        loopsList = Array.isArray(lData?.loops) ? lData.loops : [];
        if (selectedLoopId && !loopsList.some(l => l.loopId === selectedLoopId)) {
          selectedLoopId = loopsList[0]?.loopId || null;
          selectedLoopDetail = null;
        } else if (!selectedLoopId && loopsList.length > 0) {
          selectedLoopId = loopsList[0].loopId;
        }
        loopsLoading = false;
        render();
        if (selectedLoopId) {
          await loadLoopDetail(selectedLoopId);
          if (seq !== refreshSeq) return;
        } else {
          selectedLoopDetail = null;
        }
      } else {
        loopsList = [];
        selectedLoopId = null;
        selectedLoopDetail = null;
        const errText = loopsRes ? await readApiError(loopsRes) : 'request failed';
        if (seq !== refreshSeq) return;
        loopsError = `Failed to load loops: ${errText}`;
      }
    } catch (err) {
      if (seq !== refreshSeq) return;
      loopsList = [];
      selectedLoopId = null;
      selectedLoopDetail = null;
      loopsError = `Error loading loops: ${err.message}`;
    } finally {
      if (seq === refreshSeq) {
        loopsLoading = false;
        if (shSeq === selfHealSeq) selfHealLoading = false;
        if (preserved) statusNotice = preserved;
        render();
      }
    }
  }

  function buildLoopsQueryUrl() {
    if (scopeFilter === '__global__') return '/api/loops?scope=global';
    if (scopeFilter) return `/api/loops?projectId=${encodeURIComponent(scopeFilter)}`;
    return '/api/loops';
  }

  function buildSelfHealFindingsUrl() {
    if (scopeFilter && scopeFilter !== '__global__') {
      return `/api/self-heal/findings?projectId=${encodeURIComponent(scopeFilter)}`;
    }
    return '/api/self-heal/findings';
  }

  async function applySelfHealFetchResult(res, seq) {
    if (!res || !res.ok) {
      selfHealFindings = [];
      selfHealBudget = null;
      selfHealBudgets = null;
      const errText = res ? await readApiError(res) : 'request failed';
      if (seq !== selfHealSeq) return;
      selfHealError = `Failed to load self-heal findings: ${errText}`;
      selfHealLoading = false;
      return;
    }
    try {
      const data = await res.json();
      if (seq !== selfHealSeq) return;
      selfHealFindings = Array.isArray(data?.findings) ? data.findings : [];
      selfHealBudget = (data && data.budget && typeof data.budget === 'object') ? data.budget : null;
      selfHealBudgets = (data && data.budgets && typeof data.budgets === 'object' && !Array.isArray(data.budgets))
        ? data.budgets
        : null;
      selfHealError = null;
    } catch (err) {
      if (seq !== selfHealSeq) return;
      selfHealFindings = [];
      selfHealBudget = null;
      selfHealBudgets = null;
      selfHealError = `Error parsing self-heal findings: ${err?.message || 'invalid JSON'}`;
    } finally {
      if (seq === selfHealSeq) selfHealLoading = false;
    }
  }

  async function refreshSelfHeal() {
    const seq = ++selfHealSeq;
    selfHealLoading = true;
    selfHealError = null;
    render();
    try {
      const res = await apiFetch(buildSelfHealFindingsUrl()).catch(() => null);
      if (seq !== selfHealSeq) return;
      await applySelfHealFetchResult(res, seq);
      if (seq !== selfHealSeq) return;
      syncSelfHealSelection();
      if (selfHealSelectedProjectId) {
        await loadSelfHealCampaigns(selfHealSelectedProjectId);
        if (seq !== selfHealSeq) return;
        syncSelfHealSelection();
      }
      prefetchFindingProjectCampaigns();
    } finally {
      if (seq === selfHealSeq) {
        selfHealLoading = false;
        render();
      }
    }
  }

  function getAvailableSelfHealProjects() {
    const map = new Map();
    for (const p of projectsList) {
      if (!p || p.sealed || !p.id) continue;
      map.set(p.id, p.displayName || p.id);
    }
    for (const f of selfHealFindings) {
      if (f?.projectId && !map.has(f.projectId)) {
        map.set(f.projectId, f.projectId);
      }
    }
    return [...map.entries()].map(([id, label]) => ({ id, label }));
  }

  function getUsableCampaigns(projectId) {
    const list = selfHealCampaignsByProject[projectId];
    if (!Array.isArray(list)) return [];
    return list.filter(c => c && c.id && !UNUSABLE_CAMPAIGN_STATUSES.has(String(c.status || '').toLowerCase()));
  }

  function syncSelfHealSelection() {
    const available = getAvailableSelfHealProjects();
    if (scopeFilter && scopeFilter !== '__global__') {
      selfHealSelectedProjectId = scopeFilter;
    } else if (!selfHealSelectedProjectId || !available.some(p => p.id === selfHealSelectedProjectId)) {
      selfHealSelectedProjectId = available[0]?.id || '';
    }

    const campaigns = getUsableCampaigns(selfHealSelectedProjectId);
    if (!campaigns.some(c => c.id === selfHealSelectedCampaignId)) {
      const preferred = campaigns.find(c => Array.isArray(c.milestones) && c.milestones.length > 0) || campaigns[0] || null;
      selfHealSelectedCampaignId = preferred?.id || '';
    }

    const activeCampaign = campaigns.find(c => c.id === selfHealSelectedCampaignId) || null;
    const milestones = Array.isArray(activeCampaign?.milestones) ? activeCampaign.milestones.filter(m => m && m.id) : [];
    if (!milestones.some(m => m.id === selfHealSelectedMilestoneId)) {
      selfHealSelectedMilestoneId = milestones[0]?.id || '';
    }
  }

  async function loadSelfHealCampaigns(projectId, opts = {}) {
    if (!projectId) return;
    if (!opts.force && (selfHealCampaignsByProject[projectId] || selfHealCampaignsLoading[projectId])) return;
    selfHealCampaignsLoading[projectId] = true;
    delete selfHealCampaignsError[projectId];
    try {
      const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/campaigns`);
      if (!res || !res.ok) {
        selfHealCampaignsByProject[projectId] = [];
        selfHealCampaignsError[projectId] = res ? await readApiError(res) : 'request failed';
        return;
      }
      const data = await res.json();
      selfHealCampaignsByProject[projectId] = Array.isArray(data)
        ? data
        : (Array.isArray(data?.campaigns) ? data.campaigns : []);
    } catch (err) {
      selfHealCampaignsByProject[projectId] = [];
      selfHealCampaignsError[projectId] = err?.message || 'campaign fetch failed';
    } finally {
      delete selfHealCampaignsLoading[projectId];
    }
  }

  function prefetchFindingProjectCampaigns() {
    const projectIds = new Set();
    for (const f of selfHealFindings) {
      if (f?.projectId && f.projectId !== selfHealSelectedProjectId) {
        projectIds.add(f.projectId);
      }
    }
    for (const pid of projectIds) {
      if (!selfHealCampaignsByProject[pid] && !selfHealCampaignsLoading[pid] && !selfHealCampaignsError[pid]) {
        loadSelfHealCampaigns(pid).then(() => render());
      }
    }
  }

  function resolveHealTarget(finding) {
    const projectId = String(finding?.projectId || selfHealSelectedProjectId || '').trim();
    if (!projectId) return { projectId: '', campaignId: '', milestoneId: '' };

    if (projectId === selfHealSelectedProjectId && selfHealSelectedCampaignId && selfHealSelectedMilestoneId) {
      return {
        projectId,
        campaignId: selfHealSelectedCampaignId,
        milestoneId: selfHealSelectedMilestoneId,
      };
    }

    const rem = finding?.remediation;
    if (rem?.campaignId && rem?.milestoneId) {
      return {
        projectId,
        campaignId: String(rem.campaignId).trim(),
        milestoneId: String(rem.milestoneId).trim(),
      };
    }

    const campaigns = getUsableCampaigns(projectId);
    const withMilestone = campaigns.find(c => Array.isArray(c.milestones) && c.milestones.some(m => m && m.id));
    if (withMilestone) {
      const ms = withMilestone.milestones.find(m => m && m.id);
      return {
        projectId,
        campaignId: String(withMilestone.id),
        milestoneId: String(ms.id),
      };
    }
    return { projectId, campaignId: '', milestoneId: '' };
  }

  const runUrl = id => `/api/loops/runs/${encodeURIComponent(id)}`;

  async function loadRunDetail(runId) {
    const request = ++runRequest;
    selectedRunId = runId;
    selectedRun = proofSummary = inspectedEvidence = null;
    if (!runId) return;
    try {
      const response = await apiFetch(runUrl(runId));
      if (!response?.ok) throw new Error('Run detail unavailable');
      const run = await response.json();
      if (request !== runRequest) return;
      selectedRun = run;
      render();
      if (!run.proofAvailable) return;
      const proof = await apiFetch(runUrl(runId) + '/evidence');
      if (request !== runRequest || !proof?.ok) return;
      const data = await proof.json();
      if (request === runRequest && data.verified &&
          (!run._evidence?.evidencePacketSha256 || data.evidencePacketSha256 === run._evidence.evidencePacketSha256)) {
        proofSummary = data.proofSummary;
        render();
      }
    } catch {
      if (request === runRequest && !selectedRun) statusNotice = 'Run detail unavailable.';
    }
  }

  async function loadLoopDetail(loopId) {
    selectedLoopId = loopId;
    const request = ++runRequest;
    selectedRun = proofSummary = inspectedEvidence = null;
    try {
      const res = await apiFetch(`/api/loops/${encodeURIComponent(loopId)}`);
      if (!res?.ok) throw new Error('Loop detail unavailable');
      const detail = await res.json();
      if (request !== runRequest) return;
      selectedLoopDetail = detail;
      const runs = detail.runs || [];
      await loadRunDetail(runs.find(r => r.runId === selectedRunId)?.runId ?? runs[0]?.runId);
    } catch {
      if (request === runRequest) selectedLoopDetail = null;
    }
  }

  function renderRunDetail() {
    const run = selectedRun;
    if (!run) return '';
    const wait = run.waitReason;
    const checker = run.attemptLineage?.checker;
    const proof = proofSummary;
    const rows = (run.attemptLineage?.nodes || []).flatMap(node => node.attempts.map(attempt => `<tr>
      <td><code>${esc(node.nodeId)}</code></td>
      <td><code>${esc(attempt.attemptId)}</code>${node.selectedAttemptId === attempt.attemptId ? ' · Selected' : ''}</td>
      <td>${esc([attempt.agentId, attempt.harness].filter(Boolean).join(' · ') || '—')}</td>
      <td><code>${esc(attempt.worktree ?? '—')}</code></td>
      <td>${esc(attempt.status)}${attempt.evictionReason ? ' · ' + esc(attempt.evictionReason) : ''}</td>
      <td>${esc(attempt.fenceToken ?? '—')}</td>
    </tr>`)).join('');
    return `<div class="loops-card">
      <h3>Run <code>${esc(run.runId)}</code> ${verdictBadge(run.verdict, run.phase)}</h3>
      ${wait ? `<p class="loop-list-meta" role="status"><strong>Why It’s Waiting</strong> ${esc(wait.message)}
        ${wait.resetAt ? `<time datetime="${esc(wait.resetAt)}">Cooldown until ${esc(new Date(wait.resetAt).toLocaleString())}</time>` : ''}</p>` : ''}
      ${proof ? `<h4>Verified Proof</h4><div class="loop-list-meta">
        <span>Anchor verdict <strong>${esc(proof.anchorVerdict)}</strong> (${esc(proof.anchorsVerified)})</span>
        ${proof.checker ? `<span>Checker <strong>${esc(proof.checker.agentId ?? '—')}</strong>
          <code title="${esc(proof.checker.sha256)}">${esc(shortSha(proof.checker.sha256))}</code></span>` : ''}
        ${proof.approvedSourceSha ? `<span>Approved source <code>${esc(proof.approvedSourceSha)}</code></span>` : ''}
      </div>` : ''}
      ${run.proofAvailable ? `<button class="loops-btn" data-download-proof="${esc(run.runId)}">Download Proof Bundle</button>` : ''}
      <h4>Attempt Lineage</h4>
      ${checker ? `<p class="loop-list-meta">Independent checker ${esc([checker.agentId, checker.provider, checker.verdict].filter(Boolean).join(' · '))}</p>` : ''}
      ${rows ? `<div class="loops-table-scroll"><table class="loops-table"><thead><tr><th>Node</th><th>Attempt</th><th>Agent / harness</th>
        <th>Worktree</th><th>Status</th><th>Fence</th></tr></thead><tbody>${rows}</tbody></table></div>` :
        '<p class="loop-list-meta">No attempts recorded.</p>'}
    </div>`;
  }

  function comparisonElement(tag, text) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = String(text);
    return element;
  }

  function comparisonTable(heading, rows, { digestCells = false } = {}) {
    const table = comparisonElement('table');
    table.className = 'loops-table';
    const header = comparisonElement('tr');
    for (const text of [heading, 'Run A', 'Run B']) {
      const cell = comparisonElement('th', text);
      cell.scope = 'col';
      header.append(cell);
    }
    const head = comparisonElement('thead');
    head.append(header);
    const body = comparisonElement('tbody');
    for (const [label, a, b] of rows) {
      const row = comparisonElement('tr');
      const cell = comparisonElement('th', label);
      cell.scope = 'row';
      row.append(cell);
      for (const value of [a, b]) {
        const data = comparisonElement('td', (digestCells && value ? shortSha(value) : value) ?? '—');
        if (digestCells && value) data.title = value;
        row.append(data);
      }
      body.append(row);
    }
    table.append(head, body);
    return table;
  }

  function renderRunComparison(panel, { sharedContext, runA, runB, anchorDeltas, wallClockDeltaMs, outputDiffs }) {
    const context = comparisonElement('p', [
      sharedContext.projectId || 'Global', `Loop v${sharedContext.loopVersion}`, `Base ${shortSha(sharedContext.baseSha)}`,
      `Inputs ${shortSha(sharedContext.inputsDigest)}`,
    ].join(' · '));
    context.className = 'loop-list-meta';
    const checker = run => run.checker && [run.checker.agentId, run.checker.provider, run.checker.verdict].filter(Boolean).join(' · ');
    const workers = run => run.selectedWorkers.map(worker =>
      [worker.nodeId, worker.selectedAttemptId, worker.agentId, worker.harness].filter(Boolean).join(' · ')).join(', ');
    const delta = comparisonElement('p', `Wall-clock change (B − A) ${wallClockDeltaMs > 0 ? '+' : ''}${wallClockDeltaMs} ms · ${anchorDeltas.length} Anchor changes`);
    const summary = comparisonTable('Run summary', [
      ['ID', runA.runId, runB.runId],
      ['Verdict', runA.verdict ?? runA.phase, runB.verdict ?? runB.phase],
      ['Selected attempts', workers(runA) || null, workers(runB) || null],
      ['Wall clock', `${runA.wallClockMs} ms`, `${runB.wallClockMs} ms`],
      ['Checker', checker(runA), checker(runB)],
      ...runA.anchorOutcomes.map((anchor, index) => [
        `Anchor ${anchor.anchorId} · ${anchor.nodeId}`, anchor.outcome, runB.anchorOutcomes[index]?.outcome,
      ]),
    ]);
    const diffRows = [
      ...outputDiffs.added.map(file => [`Added · ${file.nodeId}/${file.path}`, null, file.sha256]),
      ...outputDiffs.removed.map(file => [`Removed · ${file.nodeId}/${file.path}`, file.sha256, null]),
      ...outputDiffs.changed.map(file => [`Changed · ${file.nodeId}/${file.path}`, file.sha256A, file.sha256B]),
    ];
    const diffTable = diffRows.length ? comparisonTable('Output digest changes', diffRows, { digestCells: true })
      : comparisonElement('p', 'No output digest changes.');
    const summaryScroll = document.createElement('div');
    summaryScroll.className = 'loops-table-scroll';
    summaryScroll.append(summary);
    const diffNode = diffTable.tagName === 'TABLE'
      ? Object.assign(document.createElement('div'), { className: 'loops-table-scroll' })
      : null;
    if (diffNode) diffNode.append(diffTable);
    panel.replaceChildren(context, summaryScroll, delta, diffNode || diffTable);
  }

  function mountRunComparison(parent, runs) {
    const candidates = runs.filter(run => ['terminal', 'awaiting_approval'].includes(run.phase));
    if (candidates.length < 2) return;
    const section = comparisonElement('section');
    section.className = 'loops-card';
    const fields = comparisonElement('div');
    fields.className = 'loops-form-grid';
    const selects = ['Run A', 'Run B'].map((name, index) => {
      const label = comparisonElement('label', name);
      const select = comparisonElement('select');
      for (const run of candidates) {
        const option = comparisonElement('option', `${run.runId} · ${run.verdict ?? run.phase}`);
        option.value = run.runId;
        select.append(option);
      }
      select.selectedIndex = index;
      label.append(select);
      fields.append(label);
      return select;
    });
    const button = comparisonElement('button', 'Compare Runs');
    button.className = 'loops-btn';
    button.type = 'button';
    const status = comparisonElement('p');
    status.setAttribute('role', 'status');
    const panel = comparisonElement('div');
    const [a, b] = selects;
    const updateButton = () => { button.disabled = a.value === b.value; };
    for (const select of selects) select.addEventListener('change', () => {
      panel.replaceChildren();
      status.textContent = '';
      updateButton();
    });
    button.addEventListener('click', async () => {
      button.disabled = a.disabled = b.disabled = true;
      panel.replaceChildren();
      status.textContent = 'Comparing runs…';
      try {
        const query = new URLSearchParams({ runA: a.value, runB: b.value });
        const response = await apiFetch(`/api/loops/compare?${query}`);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Comparison unavailable');
        renderRunComparison(panel, result);
        status.textContent = '';
      } catch (err) {
        status.textContent = err.message;
      } finally {
        a.disabled = b.disabled = false;
        updateButton();
      }
    });
    updateButton();
    section.append(fields, button, status, panel);
    parent.append(section);
  }

  function renderScopeOptions() {
    const opts = [
      `<option value="" ${scopeFilter === '' ? 'selected' : ''}>All scopes</option>`,
      `<option value="__global__" ${scopeFilter === '__global__' ? 'selected' : ''}>Global (Standalone)</option>`,
    ];
    for (const p of projectsList) {
      if (p.sealed) continue;
      const prefix = p.parentProjectId ? '↳ ' : '';
      const label = `${prefix}${p.displayName || p.id}${p.parentProjectId ? ` (${p.parentProjectId})` : ''}`;
      opts.push(`<option value="${esc(p.id)}" ${scopeFilter === p.id ? 'selected' : ''}>${esc(label)}</option>`);
    }
    return opts.join('');
  }

  function renderDetailPane() {
    const d = selectedLoopDetail;
    if (!d) {
      if (loopsLoading) {
        return `<div class="loops-card loops-loading" aria-busy="true">
          <span class="loops-skeleton-line loops-skeleton-line--title"></span>
          <span class="loops-skeleton-line"></span>
          <span class="loops-skeleton-line"></span>
          <span class="loops-skeleton-line loops-skeleton-line--short"></span>
        </div>`;
      }
      return `<div class="loops-card"><p style="margin:0;color:var(--text-muted)">Select a Loop to inspect its frozen DAG, schedule, runs, and evidence packets.</p></div>`;
    }

    const manifest = d.manifest || {};
    const nodes = Array.isArray(manifest.nodes) ? manifest.nodes : [];
    const anchors = Array.isArray(manifest.anchors) ? manifest.anchors : [];
    const paramsSpec = manifest.paramsSchema?.properties || manifest.params || {};
    const requiredParams = new Set(Array.isArray(manifest.paramsSchema?.required) ? manifest.paramsSchema.required : []);
    const runs = Array.isArray(d.runs) ? d.runs : [];
    const sched = d.schedule || {};
    const schedCadence = manifest.schedule?.cadence || {};
    const currentPreset = schedCadence.cron ? 'cron' : (schedCadence.preset || 'hourly');
    const nextFires = Array.isArray(sched.nextFires) ? sched.nextFires : [];

    // Build typed parameter form inputs
    const paramInputsHtml = Object.entries(paramsSpec).length === 0
      ? '<div style="font-size:12px;color:var(--text-muted);margin-bottom:8px">No typed parameters declared on this Loop.</div>'
      : `<div class="loops-form-grid">${Object.entries(paramsSpec).map(([k, spec]) => {
          const rawDef = manifest.defaults?.[k] !== undefined ? manifest.defaults[k] : spec?.default;
          const defHint = rawDef !== undefined ? `default: ${String(rawDef)}` : (spec?.description || 'override');
          const typeLabel = spec?.type || 'string';
          return `<label>${esc(k)} (${esc(typeLabel)}${(spec?.required || requiredParams.has(k)) ? ', required' : ''})
            <input type="text" data-param-key="${esc(k)}" name="${esc(k)}" data-loop-param="${esc(k)}" data-loop-param-type="${esc(typeLabel)}" value="" placeholder="${esc(defHint)}">
          </label>`;
        }).join('')}</div>`;

    // Target sub-project selector (only shows descendants if bound to a parent, or all workable projects if global)
    const eligibleTargets = projectsList.filter(p => !p.sealed && (!d.projectId || p.id === d.projectId || p.parentProjectId === d.projectId));
    const targetSelectHtml = eligibleTargets.length > 0
      ? `<label>Target scope (optional sub-project)
          <select id="loop-run-target">
            <option value="${esc(d.projectId || '')}">Default (${esc(d.scopeLabel || 'Global')})</option>
            ${eligibleTargets.filter(p => p.id !== d.projectId).map(p =>
              `<option value="${esc(p.id)}">${esc(p.parentProjectId ? '↳ ' : '')}${esc(p.displayName || p.id)}</option>`
            ).join('')}
          </select>
        </label>`
      : '';

    const nodesRows = nodes.map(n => `<tr>
      <td><code>${esc(n.nodeId)}</code></td>
      <td><span class="loop-badge">${esc(n.kind)}</span></td>
      <td>${esc(n.workspace || '—')}</td>
      <td>${esc((n.dependsOn || []).join(', ') || '—')}</td>
      <td>${esc((n.outputs || []).map(o => `${o.path} (${o.storage})`).join(', ') || '—')}</td>
    </tr>`).join('');

    const anchorRows = anchors.length === 0
      ? '<tr><td colspan="4" style="color:var(--text-muted)">No Anchors declared (clean runs conclude as <code>completed_unverified</code>).</td></tr>'
      : anchors.map(a => `<tr>
          <td><code>${esc(a.anchorId)}</code></td>
          <td><code>${esc(a.runnerId)}</code></td>
          <td>${esc((a.requiredAssertions || []).join(', '))}</td>
          <td><code>${esc(shortSha(a.implementationDigest))}</code></td>
        </tr>`).join('');

    const runRows = runs.length === 0
      ? '<tr><td colspan="7" style="color:var(--text-muted)">No runs recorded yet.</td></tr>'
      : runs.map(r => {
          const srcSha = r.provenance?.source?.postIntegrationHeadSha || r.provenance?.source?.baseSha || null;
          const evSha = r._evidence?.evidencePacketSha256 || null;
          const canApprove = r.phase === 'awaiting_approval';
          const canCancel = r.phase === 'queued' || r.phase === 'running';
          return `<tr>
            <td><button class="loops-btn" aria-pressed="${r.runId === selectedRunId}" data-select-run="${esc(r.runId)}"><code>${esc(r.runId)}</code></button></td>
            <td>v${esc(r.pin?.loopVersion ?? '?')}</td>
            <td>${verdictBadge(r.verdict, r.phase)}${r.reasonCode ? `<div class="loop-reason">${esc(r.reasonCode)}</div>` : ''}</td>
            <td>${esc(formatAnchorSummary(r.anchors))}</td>
            <td><code>${esc(shortSha(srcSha))}</code></td>
            <td>${r.verdict === 'passed' ? `${evSha ? `<code>${esc(shortSha(evSha))}</code> ` : ''}<button class="loops-btn" data-inspect-evidence="${esc(r.runId)}">Inspect</button>` : '—'}</td>
            <td>
              ${canApprove ? `<button class="loops-btn loops-btn-primary" data-approve-run="${esc(r.runId)}">Approve</button>` : ''}
              ${canCancel ? `<button class="loops-btn" data-cancel-run="${esc(r.runId)}">Cancel</button>` : ''}
            </td>
          </tr>`;
        }).join('');

    const evidencePanel = inspectedEvidence ? `
      <div class="loops-card" style="border-color:var(--accent,#58a6ff)">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <h3>Evidence Packet — <code>${esc(inspectedEvidence.runId)}</code></h3>
          <button class="loops-btn" id="btn-close-evidence">Close</button>
        </div>
        <div class="loop-list-meta" style="margin-bottom:8px">
          <span>Verified: <strong class="${inspectedEvidence.verified ? 'loop-verified-yes' : 'loop-verified-no'}">${inspectedEvidence.verified ? 'YES' : 'NO'}</strong></span>
          <span>Packet SHA-256: <code>${esc(inspectedEvidence.evidencePacketSha256)}</code></span>
          <span>SHA256SUMS: <code>${esc(inspectedEvidence.checksumManifestSha256)}</code></span>
        </div>
        <pre class="loops-pre">${esc(inspectedEvidence.checksumManifest || '')}</pre>
        <pre class="loops-pre">${esc(JSON.stringify(inspectedEvidence.evidencePacket || {}, null, 2))}</pre>
      </div>` : '';

    // A rejected Save & Arm keeps the submitted schedule on screen (400s are
    // usually one bad field); the draft is dropped once the operator edits.
    const draft = scheduleDraft && scheduleDraft.loopId === d.loopId ? scheduleDraft.values : null;
    const field = (draftKey, fallback) => (draft && draft[draftKey] != null ? draft[draftKey] : fallback);
    const presetShown = draft ? draft.preset : currentPreset;
    const tzShown = field('timezone', sched.timezone || manifest.schedule?.timezone || 'UTC');
    const notice = pendingNotice && pendingNotice.loopId === d.loopId
      ? `<p id="loop-notice" class="loop-notice loop-notice--error" role="alert">${esc(pendingNotice.text)}</p>`
      : '';

    return `
      <div class="loops-detail">
        <div class="loops-card">
          ${notice}
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
            <div>
              <h3 style="margin:0">${esc(d.title || d.loopId)} <span class="loop-badge">v${esc(d.currentVersion)}</span></h3>
              <div class="loop-list-meta">
                <span>ID: <code>${esc(d.loopId)}</code></span>
                <span>Scope: <strong>${esc(d.scopeLabel)}</strong></span>
                <span>Evidence: <code>${esc(d.evidenceMode)}</code></span>
                <span>Hash: <code>${esc(shortSha(d.manifestHash))}</code></span>
              </div>
            </div>
          </div>
          ${d.description ? `<p style="margin:8px 0 0;font-size:12px;color:var(--text-muted)">${esc(d.description)}</p>` : ''}
        </div>

        <div class="loops-card">
          <h3>Run Now (Resolved: ${esc(d.scopeLabel)} @ v${esc(d.currentVersion)})</h3>
          ${targetSelectHtml ? `<div class="loops-form-grid">${targetSelectHtml}</div>` : ''}
          ${paramInputsHtml}
          <button class="loops-btn loops-btn-primary" id="btn-loop-run-now">▶ Run now</button>
        </div>

        <div class="loops-card">
          <h3>Schedule ${sched.enabled ? '<span class="loop-badge verdict-passed">ARMED</span>' : '<span class="loop-badge">DISARMED</span>'}</h3>
          <div class="loops-form-grid">
            <label>Cadence preset
              <select id="sched-preset">
                <option value="hourly" ${presetShown === 'hourly' ? 'selected' : ''}>Hourly</option>
                <option value="daily-at" ${presetShown === 'daily-at' ? 'selected' : ''}>Daily at</option>
                <option value="weekdays-at" ${presetShown === 'weekdays-at' ? 'selected' : ''}>Weekdays at</option>
                <option value="weekly-at" ${presetShown === 'weekly-at' ? 'selected' : ''}>Weekly at</option>
                <option value="cron" ${presetShown === 'cron' ? 'selected' : ''}>Raw cron</option>
              </select>
            </label>
            <label>Minute (hourly)
              <input id="sched-minute" type="number" min="0" max="59" value="${esc(field('minute', schedCadence.minute ?? 0))}">
            </label>
            <label>Time HH:MM (daily/weekly)
              <input id="sched-time" type="text" value="${esc(field('time', schedCadence.time || '09:00'))}" placeholder="09:00">
            </label>
            <label>Day 0-6 Sun-Sat (weekly)
              <input id="sched-day" type="number" min="0" max="6" value="${esc(field('day', schedCadence.day ?? 1))}">
            </label>
            <label>Raw cron (5 fields)
              <input id="sched-cron" type="text" value="${esc(field('cron', schedCadence.cron || sched.cron || ''))}" placeholder="0 9 * * 1-5">
            </label>
            <label>Timezone (IANA)
              <input id="sched-tz" type="text" value="${esc(tzShown)}">
            </label>
            <label>Overlap policy
              <select id="sched-overlap">
                <option value="skip" ${(manifest.schedule?.overlap || 'skip') === 'skip' ? 'selected' : ''}>skip</option>
                <option value="queue" ${manifest.schedule?.overlap === 'queue' ? 'selected' : ''}>queue</option>
                <option value="cancel-prior" ${manifest.schedule?.overlap === 'cancel-prior' ? 'selected' : ''}>cancel-prior</option>
              </select>
            </label>
            <label>Missed-run policy
              <select id="sched-missed">
                <option value="skip" ${(manifest.schedule?.missedRun || 'skip') === 'skip' ? 'selected' : ''}>skip</option>
                <option value="run-once-if-missed" ${manifest.schedule?.missedRun === 'run-once-if-missed' ? 'selected' : ''}>run-once-if-missed</option>
              </select>
            </label>
          </div>
          <div class="loops-actions">
            <button class="loops-btn loops-btn-primary" id="btn-sched-save">Save &amp; Arm Schedule</button>
            <button class="loops-btn" id="btn-loops-tz" type="button" title="Open the instance time zone setting">Time zone…</button>
            ${sched.enabled ? `<button class="loops-btn" id="btn-sched-disarm">Disarm</button>` : ''}
            ${sched.cron ? `<span style="font-size:11px;color:var(--text-muted)">Compiled cron: <code>${esc(sched.cron)}</code> (${esc(sched.timezone || 'UTC')})</span>` : ''}
          </div>
          ${nextFires.length > 0 ? `<div style="margin-top:8px;font-size:11px;color:var(--text-muted)">
            <strong>Next 3 fire slots (UTC):</strong> ${nextFires.map(s => `<code>${esc(s)}</code>`).join(' · ')}
          </div>` : ''}
        </div>

        <div class="loops-card">
          <h3>Frozen DAG — Nodes (${nodes.length}) &amp; Anchors (${anchors.length})</h3>
          <div class="loops-table-scroll">
          <table class="loops-table">
            <thead><tr><th>Node</th><th>Kind</th><th>Workspace</th><th>Depends On</th><th>Outputs</th></tr></thead>
            <tbody>${nodesRows}</tbody>
          </table>
          </div>
          <div class="loops-table-scroll">
          <table class="loops-table" style="margin-top:10px">
            <thead><tr><th>Anchor</th><th>Runner</th><th>Required Assertions</th><th>Digest</th></tr></thead>
            <tbody>${anchorRows}</tbody>
          </table>
          </div>
        </div>

        ${renderRunDetail()}
        ${evidencePanel}

        <div class="loops-card">
          <h3>Recent LoopRuns (${runs.length})</h3>
          <div class="loops-table-scroll">
          <table class="loops-table">
            <thead><tr><th>Run ID</th><th>Ver</th><th>Verdict</th><th>Anchors</th><th>Source SHA</th><th>Evidence</th><th>Actions</th></tr></thead>
            <tbody>${runRows}</tbody>
          </table>
          </div>
        </div>
      </div>
    `;
  }

  function renderSelfHealBudgetHtml() {
    const formatChip = (label, b) => {
      if (!b || typeof b !== 'object') return '';
      const used = Number.isFinite(Number(b.used)) ? Number(b.used) : 0;
      const limit = Number.isFinite(Number(b.limit)) ? Number(b.limit) : 0;
      const remaining = Number.isFinite(Number(b.remaining)) ? Number(b.remaining) : Math.max(0, limit - used);
      const exhausted = b.exhausted === true || (limit >= 0 && used >= limit);
      const dayText = b.utcDay ? ` · ${esc(b.utcDay)}` : '';
      return `<span class="selfheal-budget-chip${exhausted ? ' is-exhausted' : ''}">`
        + `${label ? `<strong>${esc(label)}:</strong> ` : ''}${used}/${limit} used · ${remaining} left`
        + `${exhausted ? ' (exhausted)' : ''}${dayText}</span>`;
    };

    if (selfHealBudget) {
      return `<div class="selfheal-budgets" id="selfheal-budgets" aria-label="Daily self-heal budget">${formatChip('Daily budget', selfHealBudget)}</div>`;
    }
    if (selfHealBudgets && Object.keys(selfHealBudgets).length > 0) {
      const chips = Object.entries(selfHealBudgets)
        .map(([pid, b]) => formatChip(pid, b))
        .filter(Boolean)
        .join('');
      if (chips) {
        return `<div class="selfheal-budgets" id="selfheal-budgets" aria-label="Daily self-heal budgets">${chips}</div>`;
      }
    }
    return '';
  }

  function renderSelfHealFindingRow(finding, idx, readOnly) {
    const f = finding || {};
    const rem = (f.remediation && typeof f.remediation === 'object') ? f.remediation : null;
    const rawTier = rem?.blastRadiusTier;
    // Fail closed to Tier 2 whenever blastRadiusTier is absent or ambiguous (D06/A13).
    const tier = rawTier === 1 ? 1 : 2;
    const tierLabel = tier === 1 ? 'Tier 1' : 'Tier 2';
    const tierTitle = tier === 1
      ? 'Tier 1 — Eligible for opt-in canary-guarded auto-merge'
      : 'Tier 2 — Operator Approve & Close required (D06/A13)';
    const tierClass = tier === 1 ? 'selfheal-tier-1' : 'selfheal-tier-2';

    const severity = (f.severity === 'P0' || f.severity === 'P1' || f.severity === 'P2') ? f.severity : 'P2';
    const findingStatus = typeof f.status === 'string' && f.status ? f.status : 'unknown';
    const statusClass = KNOWN_SELF_HEAL_STATUSES.has(findingStatus) ? `selfheal-status-${findingStatus}` : 'selfheal-status-other';
    const remState = (rem && typeof rem.state === 'string' && rem.state) ? rem.state : null;
    const remStateClass = remState && KNOWN_REMEDIATION_STATES.has(remState) ? `selfheal-state-${remState}` : 'selfheal-state-other';

    const occurrenceCount = Number.isFinite(Number(f.occurrenceCount)) ? Number(f.occurrenceCount) : 1;
    const occLabel = `${occurrenceCount} ${occurrenceCount === 1 ? 'occurrence' : 'occurrences'}`;
    const findingId = typeof f.findingId === 'string' ? f.findingId : '';
    const isExpanded = findingId ? selfHealExpandedIds.has(findingId) : false;
    const HEAD_SOURCE_LABELS = {
      worktree: 'worktree HEAD',
      subtask_branch: 'subtask branch',
      project_head: 'project HEAD',
      project_branch: 'project branch',
    };
    const reasonDraft = findingId && Object.prototype.hasOwnProperty.call(selfHealDismissReasons, findingId)
      ? selfHealDismissReasons[findingId]
      : '';
    const approveShaDraft = findingId && Object.prototype.hasOwnProperty.call(selfHealApproveShas, findingId)
      ? selfHealApproveShas[findingId]
      : '';
    const approveReasonDraft = findingId && Object.prototype.hasOwnProperty.call(selfHealApproveReasons, findingId)
      ? selfHealApproveReasons[findingId]
      : '';
    const isAwaitingApproval = remState === 'awaiting_operator_approval';
    const serverHeadSha = typeof rem?.headSha === 'string' && /^[a-f0-9]{40}$/i.test(rem.headSha)
      ? rem.headSha.toLowerCase()
      : null;
    const serverHeadSource = typeof rem?.headSource === 'string' && rem.headSource
      ? rem.headSource
      : null;
    const headSourceLabel = serverHeadSource ? (HEAD_SOURCE_LABELS[serverHeadSource] || serverHeadSource) : null;
    const mergeStatus = remState === 'resolved' && (rem?.mergeStatus === 'merged' || rem?.mergeStatus === 'unmerged' || rem?.mergeStatus === 'unknown')
      ? rem.mergeStatus
      : null;
    const mergeBadgeHtml = mergeStatus === 'unmerged'
      ? `<span class="loop-badge selfheal-merge-unmerged" title="${esc(`Approved commit is not merged into ${rem?.targetBranch || 'target branch'} yet`)}">unmerged</span>`
      : (mergeStatus === 'unknown'
        ? `<span class="loop-badge selfheal-merge-unknown" title="${esc(`Could not verify whether approved commit is merged into ${rem?.targetBranch || 'target branch'}`)}">merge unknown</span>`
        : '');
    const mergeStatusText = mergeStatus
      ? (rem?.targetBranch ? `${mergeStatus} (target: ${rem.targetBranch})` : mergeStatus)
      : '—';
    const approvedShaText = typeof rem?.approvedSha === 'string' && rem.approvedSha ? rem.approvedSha : null;

    const disabledAttr = (readOnly || selfHealActionBusy) ? ' disabled' : '';
    const blastReasons = Array.isArray(rem?.blastRadiusReasons)
      ? rem.blastRadiusReasons.filter(r => r !== null && r !== undefined && String(r).trim() !== '').map(String)
      : [];
    const locationText = `${f.filePath || '—'}:${Number.isFinite(Number(f.line)) ? Number(f.line) : 0}`;
    const huntTriageText = `${f.huntProvider || '—'} / ${f.triageProvider || 'pending'}`;
    const repairReviewText = `${rem?.repairProvider || '—'} / ${rem?.reviewProvider || '—'}`;
    const cooldownText = rem?.cooldownUntil || '—';

    return `
      <article class="selfheal-finding" data-selfheal-finding-index="${idx}">
        <div class="selfheal-finding-header">
          <div class="selfheal-finding-badges">
            <span class="loop-badge selfheal-severity-${esc(severity)}">${esc(severity)}</span>
            <span class="loop-badge ${esc(statusClass)}">${esc(findingStatus)}</span>
            ${remState ? `<span class="loop-badge ${esc(remStateClass)}">${esc(remState)}</span>` : ''}
            ${mergeBadgeHtml}
            <span class="loop-badge ${esc(tierClass)}" title="${esc(tierTitle)}">${esc(tierLabel)}</span>
            <span class="selfheal-occurrences">${esc(occLabel)}</span>
            ${f.projectId ? `<span class="selfheal-project-tag">${esc(f.projectId)}</span>` : ''}
          </div>
          <div class="selfheal-finding-title">
            <code>${esc(locationText)}</code>
            <span class="selfheal-finding-id">ID: <code>${esc(findingId || '—')}</code></span>
          </div>
        </div>
        <div class="selfheal-linkage">
          <span>Campaign: ${rem?.campaignId ? `<code>${esc(rem.campaignId)}</code>` : '—'}</span>
          <span>Milestone: ${rem?.milestoneId ? `<code>${esc(rem.milestoneId)}</code>` : '—'}</span>
          <span>Task: ${rem?.taskId ? `<code>${esc(rem.taskId)}</code>` : '—'}</span>
        </div>
        <details class="selfheal-details" data-selfheal-details-idx="${idx}"${isExpanded ? ' open' : ''}>
          <summary>Details &amp; evidence metadata</summary>
          <dl class="selfheal-meta-grid">
            <div><dt>File / Line</dt><dd><code>${esc(locationText)}</code></dd></div>
            <div><dt>Root cause</dt><dd>${esc(f.rootCause || '—')}</dd></div>
            <div><dt>Repro command</dt><dd>${f.reproCmd ? `<code>${esc(f.reproCmd)}</code>` : '—'}</dd></div>
            <div><dt>Blast-radius reasons</dt><dd>${blastReasons.length > 0 ? esc(blastReasons.join(', ')) : '—'}</dd></div>
            <div><dt>Hunt / Triage providers</dt><dd>${esc(huntTriageText)}</dd></div>
            <div><dt>Repair / Review providers</dt><dd>${esc(repairReviewText)}</dd></div>
            <div><dt>Last error</dt><dd>${esc(rem?.lastError || '—')}</dd></div>
            <div><dt>Dismiss reason</dt><dd>${esc(rem?.dismissReason || '—')}</dd></div>
            <div><dt>Cooldown until</dt><dd>${esc(cooldownText)}</dd></div>
            ${mergeStatus ? `<div><dt>Merge status</dt><dd>${esc(mergeStatusText)}</dd></div>` : ''}
            ${approvedShaText ? `<div><dt>Approved SHA</dt><dd><code>${esc(approvedShaText.slice(0, 12))}</code></dd></div>` : ''}
          </dl>
        </details>
        ${isAwaitingApproval ? `
        <div class="selfheal-approve-row">
          <p class="selfheal-approve-note">Records operator approval and closes the finding; does not auto-merge into the target branch.</p>
          <div class="selfheal-approve-head">
            <span class="selfheal-approve-head-label">Current HEAD${headSourceLabel ? ` (${esc(headSourceLabel)})` : ''}:</span>
            ${serverHeadSha
              ? `<code class="selfheal-approve-head-sha" data-selfheal-head-sha-idx="${idx}" title="${esc(serverHeadSha)}">${esc(serverHeadSha)}</code>
                 <button type="button" class="loops-btn selfheal-btn selfheal-copy-sha-btn" data-selfheal-copy-sha-idx="${idx}" aria-label="Copy HEAD SHA for ${esc(findingId || `finding ${idx + 1}`)}">Copy</button>`
              : `<span class="selfheal-approve-head-missing" data-selfheal-head-sha-idx="${idx}">Unavailable — resolve repository/worktree HEAD before approving</span>`}
          </div>
          <div class="selfheal-approve-fields">
            <label class="selfheal-approve-label">
              <span>Operator SHA pin (40-hex commit SHA)</span>
              <input type="text" class="selfheal-approve-sha-input" data-selfheal-managed="1" data-selfheal-approve-sha-idx="${idx}" value="${esc(approveShaDraft)}" placeholder="Exact 40-hex HEAD commit SHA" maxlength="40" aria-label="Approved commit SHA for ${esc(findingId || `finding ${idx + 1}`)}" autocomplete="off" spellcheck="false"${disabledAttr}>
            </label>
            <label class="selfheal-approve-label selfheal-approve-reason-label">
              <span>Approval reason (optional)</span>
              <input type="text" class="selfheal-approve-reason-input" data-selfheal-managed="1" data-selfheal-approve-reason-idx="${idx}" value="${esc(approveReasonDraft)}" placeholder="Optional approval reason" aria-label="Approval reason for ${esc(findingId || `finding ${idx + 1}`)}" autocomplete="off"${disabledAttr}>
            </label>
            <button type="button" class="loops-btn loops-btn-primary selfheal-btn selfheal-approve-btn" data-selfheal-approve-idx="${idx}"${disabledAttr}>Approve &amp; Close</button>
          </div>
        </div>` : ''}
        <div class="selfheal-finding-actions">
          <input type="text" class="selfheal-dismiss-input" data-selfheal-managed="1" data-selfheal-reason-idx="${idx}" value="${esc(reasonDraft)}" placeholder="Optional dismiss reason" aria-label="Dismiss reason for ${esc(findingId || `finding ${idx + 1}`)}" autocomplete="off"${disabledAttr}>
          <div class="selfheal-action-buttons">
            <button type="button" class="loops-btn selfheal-btn" data-selfheal-dismiss-idx="${idx}"${disabledAttr}>Dismiss</button>
            <button type="button" class="loops-btn loops-btn-primary selfheal-btn" data-selfheal-heal-idx="${idx}"${disabledAttr}>Heal</button>
          </div>
        </div>
      </article>
    `;
  }

  function renderSelfHealSection() {
    const readOnly = sessionIsNonOperatorForSelfHeal();
    const availableProjects = getAvailableSelfHealProjects();
    const campaigns = getUsableCampaigns(selfHealSelectedProjectId);
    const activeCampaign = campaigns.find(c => c.id === selfHealSelectedCampaignId) || null;
    const milestones = Array.isArray(activeCampaign?.milestones)
      ? activeCampaign.milestones.filter(m => m && m.id)
      : [];
    const campaignsBusy = Boolean(selfHealCampaignsLoading[selfHealSelectedProjectId]);
    const campaignsErr = selfHealCampaignsError[selfHealSelectedProjectId] || null;
    const canRunNow = !readOnly && !selfHealActionBusy && Boolean(selfHealSelectedProjectId && selfHealSelectedCampaignId && selfHealSelectedMilestoneId);

    const isProjectScoped = Boolean(scopeFilter && scopeFilter !== '__global__');
    const projectOptionsHtml = isProjectScoped
      ? `<option value="${esc(selfHealSelectedProjectId)}" selected>${esc(availableProjects.find(p => p.id === selfHealSelectedProjectId)?.label || selfHealSelectedProjectId)}</option>`
      : (availableProjects.length === 0
        ? '<option value="">No projects</option>'
        : availableProjects.map(p => `<option value="${esc(p.id)}"${p.id === selfHealSelectedProjectId ? ' selected' : ''}>${esc(p.label)}</option>`).join(''));

    const campaignOptionsHtml = campaigns.length === 0
      ? `<option value="">${campaignsBusy ? 'Loading campaigns…' : 'No active campaigns'}</option>`
      : campaigns.map(c => `<option value="${esc(c.id)}"${c.id === selfHealSelectedCampaignId ? ' selected' : ''}>${esc(c.title || c.id)} (${esc(c.status || 'active')})</option>`).join('');

    const milestoneOptionsHtml = milestones.length === 0
      ? '<option value="">No milestones</option>'
      : milestones.map(m => `<option value="${esc(m.id)}"${m.id === selfHealSelectedMilestoneId ? ' selected' : ''}>${esc(m.title || m.id)}</option>`).join('');

    let bodyHtml;
    if (selfHealLoading && selfHealFindings.length === 0) {
      bodyHtml = `<div class="selfheal-loading" aria-busy="true">
        <span class="loops-skeleton-line loops-skeleton-line--title"></span>
        <span class="loops-skeleton-line"></span>
      </div>`;
    } else if (selfHealError) {
      bodyHtml = `<div class="selfheal-error" role="alert">
        <strong>Self-Heal findings unavailable</strong>
        <p>${esc(selfHealError)}</p>
        <button type="button" class="loops-btn selfheal-btn" id="btn-selfheal-retry">Retry</button>
      </div>`;
    } else if (selfHealFindings.length === 0) {
      bodyHtml = `<div class="selfheal-empty">
        <strong>No self-heal findings in this scope</strong>
        <p>Findings reported by self-audit runs appear here with blast-radius tier and campaign linkage.</p>
      </div>`;
    } else {
      bodyHtml = `<div class="selfheal-findings-list">${selfHealFindings.map((f, idx) => renderSelfHealFindingRow(f, idx, readOnly)).join('')}</div>`;
    }

    const linkageWarning = (!campaignsBusy && selfHealSelectedProjectId && (campaignsErr || campaigns.length === 0 || milestones.length === 0))
      ? `<p class="selfheal-linkage-hint" role="note">${esc(campaignsErr
          ? `Could not load campaigns for ${selfHealSelectedProjectId}: ${campaignsErr}`
          : 'Select an active campaign and milestone to dispatch linked repair tasks (unlinked standalone tasks are forbidden).')}</p>`
      : '';

    return `
      <section id="selfheal-section" class="loops-card selfheal-section" aria-labelledby="selfheal-section-title">
        <div class="selfheal-header">
          <div>
            <h3 id="selfheal-section-title">Self-Heal Remediation</h3>
            <p class="selfheal-subtitle">Project-scoped audit findings, blast-radius tiers (fail-closed to Tier 2), and campaign-linked repair actions.</p>
          </div>
          ${renderSelfHealBudgetHtml()}
        </div>
        ${readOnly ? '<div class="selfheal-readonly" role="status"><strong>Read-only access</strong><span>Your role cannot trigger self-heal cycles, dismiss findings, or dispatch repairs. Server access control enforces permissions.</span></div>' : ''}
        <div class="selfheal-controls">
          <label>Target project
            <select id="selfheal-project-select" data-selfheal-managed="1"${(readOnly || selfHealActionBusy || isProjectScoped || availableProjects.length === 0) ? ' disabled' : ''}>${projectOptionsHtml}</select>
          </label>
          <label>Campaign
            <select id="selfheal-campaign-select" data-selfheal-managed="1"${(readOnly || selfHealActionBusy || campaigns.length === 0) ? ' disabled' : ''}>${campaignOptionsHtml}</select>
          </label>
          <label>Milestone
            <select id="selfheal-milestone-select" data-selfheal-managed="1"${(readOnly || selfHealActionBusy || milestones.length === 0) ? ' disabled' : ''}>${milestoneOptionsHtml}</select>
          </label>
          <div class="selfheal-run-wrap">
            <button type="button" class="loops-btn loops-btn-primary selfheal-btn" id="btn-selfheal-run-now"${canRunNow ? '' : ' disabled'}>Run Now</button>
          </div>
        </div>
        ${linkageWarning}
        ${bodyHtml}
      </section>
    `;
  }

  function render() {
    const container = document.getElementById('loops-view');
    if (!container) return;

    // Snapshot the latest DOM inputs immediately before this redraw, including
    // the async proof-settled one. Only restore onto the same loop — a loop
    // switch must not smear the previous form onto the new detail.
    const formLoop = container.dataset.formLoop || '';
    const form = snapshotLoopsForm();
    const sameLoop = formLoop === (selectedLoopId || '');

    const loadingHtml = `<div class="loops-card loops-loading" data-loops-loading aria-busy="true">
      <span class="loops-skeleton-line loops-skeleton-line--title"></span>
      <span class="loops-skeleton-line"></span>
      <span class="loops-skeleton-line loops-skeleton-line--short"></span>
    </div>`;
    const errorHtml = `<div class="loops-card loops-card--error" role="alert">
      <strong>Failed to load loops</strong>
      <p>${esc(loopsError || 'Loops could not be loaded.')}</p>
      <button type="button" class="loops-btn" id="btn-loops-retry">Retry</button>
    </div>`;
    // The publish recipe stays available, just not in the default read.
    const listHtml = (loopsLoading && loopsList.length === 0)
      ? loadingHtml
      : loopsError
        ? errorHtml
        : loopsList.length === 0
          ? `<div class="loops-card loops-card--empty">
              <strong>No loops in this scope yet</strong>
              <p>Loops are published from the API or MCP.</p>
              <details class="loops-card-help"><summary>How do I publish a loop?</summary>
                <p>Publish via <code>POST /api/loops</code> or MCP <code>loop.publish</code>.</p>
              </details>
            </div>`
          : loopsList.map(lp => `
          <div class="loop-list-item ${lp.loopId === selectedLoopId ? 'selected' : ''}" data-select-loop="${esc(lp.loopId)}">
            <div class="loop-list-head">
              <strong>${esc(lp.title || lp.loopId)}</strong>
              <span class="loop-badge">v${esc(lp.currentVersion)}</span>
            </div>
            <div class="loop-list-meta">
              <span>Scope: ${esc(lp.scopeLabel)}</span>
              <span>${lp.schedule?.enabled && lp.schedule?.nextFireUtc ? `Next: ${esc(lp.schedule.nextFireUtc)} (${esc(lp.schedule.timezone || 'UTC')})` : 'Manual'}</span>
              <span>${lp.lastRun ? verdictBadge(lp.lastRun.verdict, lp.lastRun.phase) : '<span class="loop-badge">never run</span>'}</span>
            </div>
          </div>
        `).join('');

    container.innerHTML = `
      <div class="loops-toolbar">
        <h2>Loops</h2>
        <div class="loops-controls">
          <select id="loops-scope-filter" aria-label="Filter Loops by scope">${renderScopeOptions()}</select>
          <button class="loops-btn" id="btn-loops-refresh">↻ Refresh</button>
        </div>
      </div>
      ${statusNotice ? `<div class="loops-card loops-notice" role="alert"><p>${esc(statusNotice)}</p><button type="button" class="loops-btn" id="btn-dismiss-notice">Dismiss</button></div>` : ''}
      <div class="loops-layout">
        <div>${listHtml}</div>
        <div>${renderDetailPane()}</div>
      </div>
      ${renderSelfHealSection()}
    `;

    container.dataset.formLoop = selectedLoopId || '';
    if (sameLoop) restoreLoopsForm(form);

    const detail = container.querySelector('.loops-layout > div:last-child > div');
    if (detail && selectedLoopDetail) mountRunComparison(detail, selectedLoopDetail.runs || []);
    bindEvents(container);
    armRunsPoll();
  }

  function bindEvents(container) {
    const scopeSel = container.querySelector('#loops-scope-filter');
    if (scopeSel) {
      scopeSel.addEventListener('change', () => {
        scopeFilter = scopeSel.value;
        loopsList = [];
        selectedLoopId = null;
        selectedLoopDetail = null;
        refreshAll({ clearNotice: true });
      });
    }
    const refBtn = container.querySelector('#btn-loops-refresh');
    if (refBtn) refBtn.addEventListener('click', () => refreshAll({ clearNotice: true }));
    const retryBtn = container.querySelector('#btn-loops-retry');
    if (retryBtn) retryBtn.addEventListener('click', () => refreshAll({ clearNotice: true }));
    const dismissNotice = container.querySelector('#btn-dismiss-notice');
    if (dismissNotice) {
      dismissNotice.addEventListener('click', () => {
        clearPendingNotice();
        stickyNotice = '';
        statusNotice = '';
        render();
      });
    }
    // Editing the form retires a rejected save's notice and draft together.
    container.addEventListener('input', clearPendingNotice);
    container.addEventListener('change', clearPendingNotice);

    container.querySelectorAll('[data-select-loop]').forEach(el => {
      el.addEventListener('click', async () => {
        await loadLoopDetail(el.getAttribute('data-select-loop'));
        render();
      });
    });

    const runBtn = container.querySelector('#btn-loop-run-now');
    if (runBtn && selectedLoopDetail) {
      runBtn.addEventListener('click', async () => {
        const params = {};
        container.querySelectorAll('[data-loop-param]').forEach(inp => {
          const k = inp.getAttribute('data-loop-param');
          const t = inp.getAttribute('data-loop-param-type');
          const raw = inp.value;
          if (raw === '') return;
          if (t === 'number' || t === 'integer') params[k] = Number(raw);
          else if (t === 'boolean') params[k] = raw === 'true';
          else params[k] = raw;
        });
        const targetSel = container.querySelector('#loop-run-target');
        const targetId = targetSel && targetSel.value ? targetSel.value : null;
        const body = { loopVersion: selectedLoopDetail.currentVersion, params };
        if (targetId) body.subProjectId = targetId;
        const res = await apiFetch(`/api/loops/${encodeURIComponent(selectedLoopDetail.loopId)}/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (res && res.ok) {
          const out = await res.json();
          setStickyNotice(`Queued run ${out.runId} at v${out.resolvedVersion}`);
        } else {
          setStickyNotice(`Run failed: ${await readApiError(res)}`);
        }
        await refreshAll();
      });
    }

    const saveSchedBtn = container.querySelector('#btn-sched-save');
    if (saveSchedBtn && selectedLoopDetail) {
      saveSchedBtn.addEventListener('click', async () => {
        const preset = container.querySelector('#sched-preset')?.value || 'hourly';
        let cadence;
        if (preset === 'cron') {
          cadence = { cron: (container.querySelector('#sched-cron')?.value || '').trim() };
        } else if (preset === 'hourly') {
          cadence = { preset: 'hourly', minute: Number(container.querySelector('#sched-minute')?.value || 0) };
        } else if (preset === 'weekly-at') {
          cadence = {
            preset: 'weekly-at',
            day: Number(container.querySelector('#sched-day')?.value || 1),
            time: (container.querySelector('#sched-time')?.value || '09:00').trim(),
          };
        } else {
          cadence = { preset, time: (container.querySelector('#sched-time')?.value || '09:00').trim() };
        }
        const draftValues = {
          preset,
          minute: container.querySelector('#sched-minute')?.value,
          time: container.querySelector('#sched-time')?.value,
          day: container.querySelector('#sched-day')?.value,
          cron: container.querySelector('#sched-cron')?.value,
          timezone: (container.querySelector('#sched-tz')?.value || 'UTC').trim(),
          overlap: container.querySelector('#sched-overlap')?.value || 'skip',
          missedRun: container.querySelector('#sched-missed')?.value || 'skip',
        };
        const payload = { cadence, timezone: draftValues.timezone, overlap: draftValues.overlap, missedRun: draftValues.missedRun };
        const res = await apiFetch(`/api/loops/${encodeURIComponent(selectedLoopDetail.loopId)}/schedules`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (res && res.ok) {
          const out = await res.json();
          clearPendingNotice();
          setStickyNotice(`Armed schedule v${out.loopVersion} (${out.cron} ${out.timezone})`);
        } else {
          // Same path for every rejection, including the 409 LOOP_ALREADY_ACTIVE.
          scheduleDraft = { loopId: selectedLoopDetail.loopId, values: draftValues };
          stickyNotice = statusNotice = '';
          pendingNotice = {
            loopId: selectedLoopDetail.loopId,
            text: `Schedule update failed: ${await readApiError(res)} · time zone ${draftValues.timezone}`,
          };
        }
        await refreshAll();
      });
    }

    const disarmBtn = container.querySelector('#btn-sched-disarm');
    if (disarmBtn && selectedLoopDetail?.schedule?.scheduleId) {
      disarmBtn.addEventListener('click', async () => {
        const res = await apiFetch(`/api/loops/schedules/${encodeURIComponent(selectedLoopDetail.schedule.scheduleId)}`, {
          method: 'DELETE',
        });
        setStickyNotice(res && res.ok ? 'Schedule disarmed.' : `Disarm failed: ${await readApiError(res)}`);
        await refreshAll();
      });
    }

    container.querySelectorAll('[data-select-run]').forEach(btn => {
      btn.addEventListener('click', async () => {
        await loadRunDetail(btn.dataset.selectRun);
        render();
      });
    });

    container.querySelectorAll('[data-download-proof]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const runId = btn.dataset.downloadProof;
        btn.disabled = true;
        try {
          const response = await apiFetch(runUrl(runId) + '/evidence/download');
          if (!response?.ok) throw new Error(`Proof download failed (HTTP ${response?.status ?? 'error'}).`);
          const url = URL.createObjectURL(await response.blob());
          const link = document.createElement('a');
          link.href = url;
          link.download = `synapse-evidence-${runId}.json`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (err) {
          setStickyNotice(err.message);
          render();
        } finally {
          btn.disabled = false;
        }
      });
    });

    container.querySelectorAll('[data-inspect-evidence]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const runId = btn.getAttribute('data-inspect-evidence');
        if (runId !== selectedRunId) await loadRunDetail(runId);
        const request = runRequest;
        const res = await apiFetch(runUrl(runId) + '/evidence');
        if (request !== runRequest || runId !== selectedRunId) return;
        if (res && res.ok) {
          inspectedEvidence = await res.json();
        } else {
          setStickyNotice(`Evidence unavailable: ${await readApiError(res)}`);
        }
        render();
      });
    });

    // The instance time zone lives in Settings; link there instead of repeating it.
    container.querySelector('#btn-loops-tz')?.addEventListener('click', () => window.SynapseSettings?.openTo('timezone'));
    const closeEv = container.querySelector('#btn-close-evidence');
    if (closeEv) {
      closeEv.addEventListener('click', () => {
        inspectedEvidence = null;
        render();
      });
    }

    container.querySelectorAll('[data-cancel-run]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const runId = btn.getAttribute('data-cancel-run');
        const res = await apiFetch(`/api/loops/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
        setStickyNotice(res && res.ok ? `Cancellation requested for ${runId}` : `Cancel failed: ${await readApiError(res)}`);
        await refreshAll();
      });
    });

    container.querySelectorAll('[data-approve-run]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const runId = btn.getAttribute('data-approve-run');
        const run = (selectedLoopDetail?.runs || []).find(r => r.runId === runId);
        const summary = run?.approvalSummary || {};
        const sha = summary.approvedSourceSha || run?.provenance?.source?.postIntegrationHeadSha || '';
        const revSha = summary.reviewSha256 || run?._checkerReview?.report?.sha256 || '';
        const defaultAnchorSha = summary.anchorSetSha256 || '';
        const userAnchorSha = window.prompt(`Approve run ${runId} at SHA ${sha}\nReview SHA-256: ${revSha}\nConfirm anchorSetSha256:`, defaultAnchorSha);
        if (!userAnchorSha) return;
        const payload = buildApprovePayload(run, userAnchorSha);
        const res = await apiFetch(`/api/loops/runs/${encodeURIComponent(runId)}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        setStickyNotice(res && res.ok ? `Approved ${runId}` : `Approval failed: ${await readApiError(res)}`);
        await refreshAll();
      });
    });

    // ── Self-Heal Remediation Events ────────────────────────
    const shRetryBtn = container.querySelector('#btn-selfheal-retry');
    if (shRetryBtn) shRetryBtn.addEventListener('click', () => refreshSelfHeal());

    const shProjectSel = container.querySelector('#selfheal-project-select');
    if (shProjectSel) {
      shProjectSel.addEventListener('change', async () => {
        selfHealSelectedProjectId = shProjectSel.value;
        selfHealSelectedCampaignId = '';
        selfHealSelectedMilestoneId = '';
        if (selfHealSelectedProjectId) {
          await loadSelfHealCampaigns(selfHealSelectedProjectId, { force: true });
        }
        syncSelfHealSelection();
        render();
      });
    }

    const shCampaignSel = container.querySelector('#selfheal-campaign-select');
    if (shCampaignSel) {
      shCampaignSel.addEventListener('change', () => {
        selfHealSelectedCampaignId = shCampaignSel.value;
        selfHealSelectedMilestoneId = '';
        syncSelfHealSelection();
        render();
      });
    }

    const shMilestoneSel = container.querySelector('#selfheal-milestone-select');
    if (shMilestoneSel) {
      shMilestoneSel.addEventListener('change', () => {
        selfHealSelectedMilestoneId = shMilestoneSel.value;
        render();
      });
    }

    container.querySelectorAll('[data-selfheal-details-idx]').forEach(det => {
      det.addEventListener('toggle', () => {
        const idx = Number(det.getAttribute('data-selfheal-details-idx'));
        const finding = selfHealFindings[idx];
        if (!finding?.findingId) return;
        if (det.open) selfHealExpandedIds.add(finding.findingId);
        else selfHealExpandedIds.delete(finding.findingId);
      });
    });

    container.querySelectorAll('[data-selfheal-reason-idx]').forEach(inp => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.getAttribute('data-selfheal-reason-idx'));
        const finding = selfHealFindings[idx];
        if (!finding?.findingId) return;
        selfHealDismissReasons[finding.findingId] = inp.value;
      });
    });

    container.querySelectorAll('[data-selfheal-approve-sha-idx]').forEach(inp => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.getAttribute('data-selfheal-approve-sha-idx'));
        const finding = selfHealFindings[idx];
        if (!finding?.findingId) return;
        selfHealApproveShas[finding.findingId] = inp.value;
      });
    });

    container.querySelectorAll('[data-selfheal-approve-reason-idx]').forEach(inp => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.getAttribute('data-selfheal-approve-reason-idx'));
        const finding = selfHealFindings[idx];
        if (!finding?.findingId) return;
        selfHealApproveReasons[finding.findingId] = inp.value;
      });
    });

    container.querySelectorAll('[data-selfheal-copy-sha-idx]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.getAttribute('data-selfheal-copy-sha-idx'));
        const finding = selfHealFindings[idx];
        const sha = typeof finding?.remediation?.headSha === 'string' && /^[a-f0-9]{40}$/i.test(finding.remediation.headSha)
          ? finding.remediation.headSha.toLowerCase()
          : '';
        if (!sha) return;
        let copied = false;
        if (navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(sha);
            copied = true;
          } catch {
            copied = false;
          }
        }
        if (!copied) {
          const ta = document.createElement('textarea');
          ta.value = sha;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          try {
            copied = document.execCommand('copy');
          } catch {
            copied = false;
          } finally {
            ta.remove();
          }
        }
        if (copied) {
          const prevLabel = btn.textContent;
          btn.textContent = 'Copied';
          setTimeout(() => {
            if (btn.isConnected && btn.textContent === 'Copied') btn.textContent = prevLabel || 'Copy';
          }, 1500);
        } else {
          setStickyNotice(`Could not copy HEAD SHA automatically. Select and copy: ${sha}`);
          render();
        }
      });
    });

    const shRunBtn = container.querySelector('#btn-selfheal-run-now');
    if (shRunBtn) {
      shRunBtn.addEventListener('click', async () => {
        if (sessionIsNonOperatorForSelfHeal() || selfHealActionBusy) return;
        const projectId = selfHealSelectedProjectId.trim();
        const campaignId = selfHealSelectedCampaignId.trim();
        const milestoneId = selfHealSelectedMilestoneId.trim();
        if (!projectId || !campaignId || !milestoneId) {
          setStickyNotice('Self-heal Run Now requires projectId, campaignId, and milestoneId (no unlinked standalone tasks).');
          render();
          return;
        }
        selfHealActionBusy = true;
        render();
        try {
          const res = await apiFetch('/api/self-heal/run-now', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId, campaignId, milestoneId }),
          });
          if (res && res.ok) {
            let out = {};
            try { out = await res.json(); } catch { /* ignore empty body */ }
            const dispatched = Array.isArray(out.dispatched) ? out.dispatched.length : 0;
            const skipped = Array.isArray(out.skipped) ? out.skipped.length : 0;
            const errors = Array.isArray(out.errors) ? out.errors.length : 0;
            setStickyNotice(`Self-heal cycle complete for ${projectId}: ${dispatched} dispatched, ${skipped} skipped, ${errors} error(s).`);
          } else {
            setStickyNotice(`Self-heal run failed: ${await readApiError(res)}`);
          }
        } catch (err) {
          setStickyNotice(`Self-heal run failed: ${err?.message || 'network error'}`);
        } finally {
          selfHealActionBusy = false;
        }
        await refreshSelfHeal();
      });
    }

    container.querySelectorAll('[data-selfheal-approve-idx]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (sessionIsNonOperatorForSelfHeal() || selfHealActionBusy) return;
        const idx = Number(btn.getAttribute('data-selfheal-approve-idx'));
        const finding = selfHealFindings[idx];
        if (!finding?.findingId || !finding?.projectId) return;
        const approvedSha = String(selfHealApproveShas[finding.findingId] || '').trim().toLowerCase();
        if (!/^[a-f0-9]{40}$/.test(approvedSha)) {
          setStickyNotice(`Approve & Close for ${finding.findingId} requires an exact 40-hex commit SHA pin.`);
          render();
          container.querySelector(`[data-selfheal-approve-sha-idx="${idx}"]`)?.focus();
          return;
        }
        const reason = String(selfHealApproveReasons[finding.findingId] || '').trim();
        const payload = {
          projectId: finding.projectId,
          approvedSha,
          ...(reason ? { reason } : {}),
        };
        selfHealActionBusy = true;
        render();
        try {
          const res = await apiFetch(`/api/self-heal/findings/${encodeURIComponent(finding.findingId)}/approve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          if (res && res.ok) {
            let out = {};
            try { out = await res.json(); } catch { /* ignore empty body */ }
            delete selfHealApproveShas[finding.findingId];
            delete selfHealApproveReasons[finding.findingId];
            const shortSha = approvedSha.slice(0, 12);
            const targetBranch = out?.mergeCheck?.targetBranch || out?.remediation?.targetBranch || 'target branch';
            const mergeMsg = out?.mergeStatus === 'merged'
              ? ` (merged into ${targetBranch}).`
              : (out?.mergeStatus === 'unmerged'
                ? ` — UNMERGED: commit is not on ${targetBranch} yet. Merge manually to land the fix.`
                : ` (merge status unknown for ${targetBranch}; approval does not auto-merge).`);
            const taskMsg = out?.taskAction === 'reconciled_done' && out?.reconciledTaskId
              ? ` Reconciled task ${out.reconciledTaskId} to done.`
              : (out?.taskAction === 'preserved_daemon' && out?.preservedDaemonTaskId
                ? ` Preserved daemon task ${out.preservedDaemonTaskId}.`
                : '');
            setStickyNotice(`Approved and closed finding ${finding.findingId} at ${shortSha}${mergeMsg}${taskMsg}`);
          } else {
            setStickyNotice(`Self-heal approve failed: ${await readApiError(res)}`);
          }
        } catch (err) {
          setStickyNotice(`Self-heal approve failed: ${err?.message || 'network error'}`);
        } finally {
          selfHealActionBusy = false;
        }
        await refreshSelfHeal();
      });
    });

    container.querySelectorAll('[data-selfheal-dismiss-idx]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (sessionIsNonOperatorForSelfHeal() || selfHealActionBusy) return;
        const idx = Number(btn.getAttribute('data-selfheal-dismiss-idx'));
        const finding = selfHealFindings[idx];
        if (!finding?.findingId || !finding?.projectId) return;
        const reason = String(selfHealDismissReasons[finding.findingId] || '').trim();
        const payload = { projectId: finding.projectId };
        if (reason) payload.reason = reason;
        selfHealActionBusy = true;
        render();
        try {
          const res = await apiFetch(`/api/self-heal/findings/${encodeURIComponent(finding.findingId)}/dismiss`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          if (res && res.ok) {
            try { await res.json(); } catch { /* ignore empty body */ }
            delete selfHealDismissReasons[finding.findingId];
            setStickyNotice(`Dismissed finding ${finding.findingId}.`);
          } else {
            setStickyNotice(`Self-heal dismiss failed: ${await readApiError(res)}`);
          }
        } catch (err) {
          setStickyNotice(`Self-heal dismiss failed: ${err?.message || 'network error'}`);
        } finally {
          selfHealActionBusy = false;
        }
        await refreshSelfHeal();
      });
    });

    container.querySelectorAll('[data-selfheal-heal-idx]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (sessionIsNonOperatorForSelfHeal() || selfHealActionBusy) return;
        const idx = Number(btn.getAttribute('data-selfheal-heal-idx'));
        const finding = selfHealFindings[idx];
        if (!finding?.findingId) return;
        let target = resolveHealTarget(finding);
        if (target.projectId && (!target.campaignId || !target.milestoneId) && !selfHealCampaignsByProject[target.projectId]) {
          await loadSelfHealCampaigns(target.projectId);
          target = resolveHealTarget(finding);
        }
        if (!target.projectId || !target.campaignId || !target.milestoneId) {
          setStickyNotice(`Self-heal requires a target campaign and milestone for ${finding.projectId || 'this project'} (no unlinked standalone tasks).`);
          render();
          return;
        }
        selfHealActionBusy = true;
        render();
        try {
          const res = await apiFetch(`/api/self-heal/findings/${encodeURIComponent(finding.findingId)}/heal`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(target),
          });
          if (res && res.ok) {
            let out = {};
            try { out = await res.json(); } catch { /* ignore empty body */ }
            const taskId = out?.task?.id || out?.remediation?.taskId || 'queued';
            setStickyNotice(`Queued self-heal task ${taskId} for ${finding.findingId} (${target.campaignId} / ${target.milestoneId}).`);
          } else {
            setStickyNotice(`Self-heal heal failed: ${await readApiError(res)}`);
          }
        } catch (err) {
          setStickyNotice(`Self-heal heal failed: ${err?.message || 'network error'}`);
        } finally {
          selfHealActionBusy = false;
        }
        await refreshSelfHeal();
      });
    });
  }

  function openLoopsForScope(projectId = '') {
    scopeFilter = projectId || '';
    setActiveView('loops');
  }

  function clearPendingNotice() {
    if (!pendingNotice && !scheduleDraft) return;
    pendingNotice = null;
    scheduleDraft = null;
    document.getElementById('loop-notice')?.remove();
  }

  function init() {
    // Tab clicks are bound by shell-nav; this module follows the view event.
    window.addEventListener('synapse:view-changed', onViewChanged);

    window.addEventListener('synapse:open-loops', (ev) => {
      openLoopsForScope(ev?.detail?.projectId || '');
    });
    window.addEventListener('synapse:open-projects', () => {
      setActiveView('projects');
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopRunsPoll();
      else pollDisplayedRuns();
    });
  }

  function buildApprovePayload(run, confirmedAnchorSha) {
    const summary = run?.approvalSummary || {};
    return {
      approvedSourceSha: summary.approvedSourceSha || run?.provenance?.source?.postIntegrationHeadSha || '',
      reviewSha256: summary.reviewSha256 || run?._checkerReview?.report?.sha256 || '',
      anchorSetSha256: String(confirmedAnchorSha || '').trim(),
    };
  }

  window.SynapseLoops = {
    init,
    openLoopsForScope,
    setActiveView,
    refreshAll,
    refreshSelfHeal,
    buildApprovePayload,
  };
})();
