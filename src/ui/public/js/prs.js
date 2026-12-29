(function () {
  'use strict';

  const host = typeof window === 'undefined' ? globalThis : window;
  const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  const DIGEST = /^[a-f0-9]{64}$/;
  const PUBLIC_WEB = 'https://github.com';
  const REVIEW_STATES = new Map(Object.entries({
    waiting: { label: 'Waiting for a reviewer', tone: 'warning' },
    claimed: { label: 'Review in progress', tone: '' },
    exhausted: { label: 'Review paused after failures', tone: 'warning' },
    impossible: { label: 'No eligible reviewer', tone: 'warning' },
  }));
  // One label per REVIEW_DISPATCH_REASONS code in src/pr-store.js.
  const REVIEW_REASONS = new Map(Object.entries({
    project_held: 'The project is on hold',
    draining: 'Synapse is preparing to restart',
    no_reviewer: 'No reviewer is available right now',
    quota_exhausted: 'The reviewer has reached its usage limit',
    pace_limited: 'The reviewer is slowing down to stay within its usage limit',
    reviewer_busy: 'The reviewer is busy with other work',
    reviewer_cooldown: 'The reviewer is in a cooldown period',
    reviewer_paused: 'The reviewer is paused',
    breaker_open: 'The reviewer\'s provider is failing',
    reviewers_backed_off: 'Reviewers are backing off after recent failures',
    restart_reclaimed: 'The previous review was interrupted by a restart',
    timeout: 'The reviewer did not respond in time',
    send_failed: 'The review request could not be sent',
    parse_failed: 'The reviewer\'s answer could not be read',
    sha_resolution_failed: 'The source branch could not be read',
    diff_failed: 'The diff could not be read',
    reviewers_exhausted: 'Every available reviewer has failed',
    no_eligible_reviewer: 'No agent in this project\'s roster can review this pull request',
  }));
  const MAX_RISK_PATHS = 10;
  // Reason codes from classifyBlastRadius and computePrRisk. Unlisted codes are shown as sent.
  const RISK_REASONS = new Map(Object.entries({
    governance_control_test: 'Changes a test for a protected control',
    tier1_code: 'Changes ordinary code',
    tier1_ui: 'Changes the user interface',
    tier1_test: 'Changes tests',
    governance: 'Changes a governance file',
    governance_path: 'Changes a protected governance path',
    governance_glob: 'Changes a protected control file',
    governance_prefix: 'Changes a protected governance folder',
    governance_source_file: 'Changes a governance source file',
    protected_vault_path: 'Changes a protected vault path',
    auth: 'Changes authentication',
    rbac: 'Changes roles or permissions',
    sandbox_containment: 'Changes sandbox containment',
    config_secrets: 'Changes configuration or secrets',
    ambiguous_path: 'Contains a path that cannot be read unambiguously',
    unmapped_path: 'Changes a file that no Tier 1 rule covers',
    invalid_rules: 'The risk rules are invalid',
    project_dir_invalid: 'The project folder is not available',
    target_ref_invalid: 'The target branch name is invalid',
    target_ref_missing: 'The target branch does not exist',
    source_ref_invalid: 'The source branch name is invalid',
    source_ref_missing: 'The source branch does not exist',
    head_sha_invalid: 'The head SHA is invalid',
    head_commit_missing: 'The head commit is missing from the repository',
    no_merge_base: 'The branches share no history',
    ambiguous_merge_base: 'The branches have more than one merge base',
    empty_diff: 'The diff is empty',
    git_error: 'The diff could not be read',
    git_timeout: 'Reading the diff timed out',
    git_output_too_large: 'The diff is too large to read',
    target_rules_missing: 'The target branch has no risk rules file',
    target_rules_unreadable: 'The risk rules on the target branch cannot be read',
    target_rules_malformed: 'The risk rules on the target branch are malformed',
    risk_result_invalid: 'The risk check returned an invalid result',
    risk_computation_failed: 'The risk check failed',
  }));
  const config = {};
  let projectId = null;
  let selectedId = null;
  let items = [];
  let detail = null;
  let draftEditor = null;
  let listRequest = null;
  let detailRequest = null;
  let actionRequest = null;
  let downloadRequest = null;
  let pendingForce = null;
  let openView = false;
  let message = '';
  let listError = '';
  let navigationTab;
  let ownedView;

  function element(tag, value, className) {
    const item = (config.document || host.document).createElement(tag);
    if (value != null) item.textContent = String(value);
    if (className) item.className = className;
    return item;
  }

  function formatPublicSha(value, full = false) {
    return typeof value === 'string' && SHA.test(value) ? (full ? value : value.slice(0, 12)) : 'Unknown HEAD';
  }

  function isValidGitHubUrl(value, allowedOrigin = PUBLIC_WEB) {
    if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value)) return false;
    try {
      const origin = new URL(allowedOrigin);
      const url = new URL(value);
      return origin.protocol === 'https:' && origin.origin === allowedOrigin && !origin.username && !origin.password &&
        !/^\[|^[\d.]+$/.test(origin.hostname) && origin.hostname.includes('.') && !origin.hostname.endsWith('.') &&
        url.protocol === 'https:' && url.origin === origin.origin && !url.username && !url.password &&
        !url.search && !url.hash && value === url.href &&
        /^\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/pull\/[1-9][0-9]*\/?$/.test(url.pathname);
    } catch {
      return false;
    }
  }

  function authFetch(url, opts) {
    const request = config.authFetch || host.SynapseWebSocket?.authFetch ||
      ((url, opts) => fetch(url, { credentials: 'same-origin', ...opts }));
    return request.call(host.SynapseWebSocket, url, opts);
  }

  const collectionUrl = (id) => '/api/projects/' + encodeURIComponent(id) + '/prs';
  const detailUrl = (id, prId) => collectionUrl(id) + '/' + encodeURIComponent(prId);
  const selectionKey = (id) => 'synapse-selected-pr:' + id;
  function rememberPr(id) {
    try { host.sessionStorage?.setItem(selectionKey(projectId), id); } catch { /* Optional UI state. */ }
  }
  function rememberedPr(id) {
    try { return id && host.sessionStorage?.getItem(selectionKey(id)); } catch { return null; }
  }
  const idOf = (pr) => pr?.id ?? pr?.prId;
  // Live currentHeadSha wins when it is a real HEAD. Index listings only carry
  // headSha, so a valid stored head is used before falling through.
  const currentHead = (pr) => {
    const live = pr?.currentHeadSha;
    if (typeof live === 'string' && SHA.test(live)) return live;
    const stored = pr?.headSha;
    if (typeof stored === 'string' && SHA.test(stored)) return stored;
    return live ?? stored ?? null;
  };
  const approvedSha = (pr) => pr?.approvedSourceSha ?? pr?.lastApprovedSourceSha ?? pr?.evidence?.approvedSourceSha ??
    pr?.verificationProof?.approvedSourceSha ?? null;

  function cancel(slot) {
    slot?.controller.abort();
  }

  function cancelDetail() {
    cancel(detailRequest);
    cancel(actionRequest);
    cancel(downloadRequest);
    detailRequest = actionRequest = downloadRequest = pendingForce = null;
  }

  function startRequest() {
    return { controller: new AbortController(), projectId, selectedId };
  }

  function current(request) {
    return request.projectId === projectId && request.selectedId === selectedId && !request.controller.signal.aborted;
  }

  async function responseData(response) {
    if (response.status === 204) return {};
    try { return await response.json(); } catch { return {}; }
  }

  async function loadPrList() {
    if (!projectId) return;
    cancel(listRequest);
    const request = startRequest();
    listRequest = request;
    listError = '';
    render();
    try {
      const response = await authFetch(collectionUrl(request.projectId), { signal: request.controller.signal });
      const data = await responseData(response);
      if (listRequest !== request || request.projectId !== projectId) return;
      if (!response.ok) {
        const reason = response.status === 429
          ? 'Rate limit exceeded (HTTP 429). Try again in a moment.'
          : 'Request failed (HTTP ' + response.status + ').';
        throw new Error(reason);
      }
      items = (Array.isArray(data) ? data : Array.isArray(data.prs) ? data.prs : []).filter((pr) =>
        typeof idOf(pr) === 'string' && idOf(pr));
      listError = '';
      if (message === 'Unable to load pull requests.') message = '';
    } catch (err) {
      if (listRequest === request && !request.controller.signal.aborted) {
        listError = err?.message || 'Network or server error.';
        if (items.length > 0) message = 'Unable to load pull requests.';
      }
    } finally {
      if (listRequest === request) {
        listRequest = null;
        render();
      }
    }
    return items;
  }

  async function loadPrDetail() {
    if (!projectId || !selectedId) return;
    cancel(detailRequest);
    pendingForce = null;
    const request = startRequest();
    detailRequest = request;
    render();
    try {
      const url = detailUrl(request.projectId, request.selectedId);
      const options = { signal: request.controller.signal };
      const response = await authFetch(url, options);
      const data = await responseData(response);
      if (detailRequest !== request || !current(request)) return;
      if (!response.ok) throw new Error('Unable to load pull request details.');
      const pr = data.pr ?? data;
      if (!pr || typeof pr !== 'object' || Array.isArray(pr) || (idOf(pr) && idOf(pr) !== selectedId)) {
        throw new Error('Invalid pull request details.');
      }
      let saved = null;
      if (Object.hasOwn(data, 'draft')) saved = { draft: data.draft };
      else if (Object.hasOwn(pr, 'reviewDraft')) saved = { draft: pr.reviewDraft };
      detail = pr;
      if (saved && !draftEditor?.dirty && !draftEditor?.saving) {
        draftEditor = {
          url: url + '/draft',
          draft: saved.draft,
          body: saved.draft?.body ?? '',
          inlineComments: saved.draft?.inlineComments ?? [],
          dirty: false,
          status: '',
          timer: null,
          saving: null,
          busy: false,
        };
      } else if (!saved && !draftEditor?.dirty) {
        draftEditor = null;
      }
    } catch {
      if (detailRequest === request && current(request)) {
        detail = null;
        message = 'Unable to load pull request details.';
      }
    } finally {
      if (detailRequest === request) {
        detailRequest = null;
        render();
      }
    }
    return detail;
  }

  function selectPr(prId) {
    if (!projectId || typeof prId !== 'string' || !prId) return;
    if (draftEditor?.dirty) void saveReviewDraft(draftEditor);
    cancelDetail();
    selectedId = prId;
    rememberPr(prId);
    detail = draftEditor = null;
    message = '';
    return loadPrDetail();
  }

  function setProject(id) {
    const next = typeof id === 'string' && id ? id : null;
    if (next === projectId) return;
    cancel(listRequest);
    listRequest = null;
    if (draftEditor?.dirty) void saveReviewDraft(draftEditor);
    cancelDetail();
    projectId = next;
    selectedId = rememberedPr(next);
    detail = draftEditor = null;
    items = [];
    message = '';
    listError = '';
    render();
    if (openView && projectId) return Promise.all([loadPrList(), loadPrDetail()]);
  }

  function syncTab() {
    if (ownedView) ownedView.hidden = !openView;
    if (navigationTab) {
      navigationTab.setAttribute('aria-selected', String(openView));
      navigationTab.tabIndex = openView ? 0 : -1;
    }
  }

  function open(nextProjectId) {
    if (arguments.length > 0 && nextProjectId != null && nextProjectId !== '') {
      const normalized = typeof nextProjectId === 'string' ? nextProjectId : null;
      if (normalized && normalized !== projectId) {
        openView = true;
        syncTab();
        return setProject(normalized);
      }
    }
    if (openView) return;
    openView = true;
    syncTab();
    render();
    return Promise.all([loadPrList(), loadPrDetail()]);
  }

  function close() {
    openView = false;
    cancel(listRequest);
    listRequest = null;
    cancelDetail();
    syncTab();
  }

  function warnUnsavedDraft(event) {
    if (!draftEditor?.dirty && !draftEditor?.saving && !draftEditor?.busy) return;
    event.preventDefault();
    event.returnValue = '';
  }

  function onTabClick() {
    if (typeof config.activateTab === 'function') config.activateTab();
    else void open();
  }

  function init(options = {}) {
    Object.assign(config, options);
    host.addEventListener?.('beforeunload', warnUnsavedDraft);
    const document = config.document || host.document;
    ownedView = config.view || document?.getElementById('prs-view');
    const tab = config.navTab || document?.getElementById('nav-tab-prs');
    if (tab !== navigationTab) {
      navigationTab?.removeEventListener('click', onTabClick);
      navigationTab = tab;
      navigationTab?.addEventListener('click', onTabClick);
    }
    if (navigationTab && ownedView?.id) navigationTab.setAttribute('aria-controls', ownedView.id);
    syncTab();
    if (Object.hasOwn(options, 'projectId')) void setProject(options.projectId);
    render();
    return api;
  }

  function badge(label, tone = '') {
    return element('span', label, ['prs-badge', tone && 'prs-badge--' + tone].filter(Boolean).join(' '));
  }

  function button(label, callback, disabled = false) {
    const item = element('button', label, 'prs-button');
    item.type = 'button';
    item.disabled = disabled;
    item.addEventListener('click', callback);
    return item;
  }

  function line(label, value, monospace = false) {
    const row = element('div', null, 'prs-field');
    row.append(element('span', label, 'prs-label'), element(monospace ? 'code' : 'span', value));
    return row;
  }

  function freshness(pr) {
    const head = currentHead(pr);
    const approved = approvedSha(pr);
    if (formatPublicSha(head) === 'Unknown HEAD') return 'Unknown HEAD';
    if ((pr.state ?? pr.status) === 'changes-requested') return 'Changes requested';
    if (pr.approvalFreshness === 'stale' || pr.approvalStale === true || (approved && approved !== head)) return 'Stale approval';
    return approved ? 'Current approval' : 'Awaiting approval';
  }

  /** Automatic-review state to show, or null when there is nothing to say. */
  function reviewWait(pr) {
    const record = pr.reviewDispatch;
    const state = REVIEW_STATES.get(record?.state);
    if (!state || ['merged', 'closed'].includes(pr.state ?? pr.status)) return null;
    const reason = record.state === 'claimed' ? null : REVIEW_REASONS.get(record.reason) ?? 'Reason not recorded';
    return { ...state, reason, nextCheck: record.state === 'waiting' ? nextCheckLabel(record.nextWakeAt) : null };
  }

  function nextCheckLabel(value) {
    const when = new Date(value ?? NaN);
    if (Number.isNaN(when.getTime())) return 'Not scheduled';
    if (when.getTime() <= Date.now()) return 'Due now';
    return when.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  }

  function renderReviewWait(pr, panel) {
    const wait = reviewWait(pr);
    if (!wait) return;
    const section = element('section', null, 'prs-section prs-review-wait');
    section.append(element('h3', 'Automatic review'), line('Status', wait.label));
    if (wait.reason) section.append(line('Reason', wait.reason));
    if (wait.nextCheck) section.append(line('Next check', wait.nextCheck));
    panel.append(section);
  }

  /** `risk` is set only while the tier is valid and not known to cover another HEAD. */
  function riskState(pr) {
    const risk = pr.risk;
    const reasonsValid = Array.isArray(risk?.reasons) && risk.reasons.every((reason) => typeof reason === 'string');
    const hasHead = typeof risk?.headSha === 'string' && SHA.test(risk.headSha);
    // A failed check is Tier 2 without a head. It still needs an operator.
    const failed = risk?.tier === 2 && risk.headSha == null;
    if (!reasonsValid || ![1, 2].includes(risk.tier) || !(hasHead || failed)) {
      return { label: 'Not classified', tone: '', risk: null };
    }
    // An unknown HEAD is not a moved one: the index has none for a PR opened without a headSha.
    const head = currentHead(pr);
    if (hasHead && SHA.test(head ?? '') && risk.headSha !== head) {
      return { label: 'Not classified for current HEAD', tone: 'warning', risk: null, staleHead: risk.headSha };
    }
    return risk.tier === 1 ? { label: 'Tier 1', tone: '', risk } :
      { label: 'Tier 2 · operator approval', tone: 'warning', risk };
  }

  function riskBadge(pr) {
    const { label, tone } = riskState(pr);
    return badge(label, tone);
  }

  function proofRequired(pr) {
    return pr.requiresProof === true || pr.proofRequired === true || pr.evidenceRequired === true || pr.loopManaged === true ||
      Boolean(pr.loopRunId || pr.evidence?.runId || pr.verificationProof?.kind === 'loop-evidence-v1');
  }

  function proofHardBlocked(pr) {
    const proof = pr.evidence ?? pr.verificationProof;
    return pr.hardMergeBlocked === true || pr.proofTampered === true || pr.proofValid === false ||
      proof?.tampered === true || proof?.valid === false || proof?.verifyPass === false || proof?.overallPass === false ||
      ['tampered', 'invalid', 'stale', 'missing', 'unverified'].includes(proof?.integrity) ||
      (proofRequired(pr) && (freshness(pr) !== 'Current approval' ||
        !DIGEST.test(proof?.evidencePacketSha256 ?? '') || (proof?.approvedSourceSha && proof.approvedSourceSha !== currentHead(pr))));
  }

  function canMerge(pr) {
    return ['open', 'approved', 'ready', undefined].includes(pr.state ?? pr.status) &&
      SHA.test(currentHead(pr) ?? '') && freshness(pr) !== 'Stale approval' &&
      !proofHardBlocked(pr) && pr.actions?.mergeAllowed !== false && pr.mergeAllowed !== false;
  }

  function rejectedHard(data) {
    return data.hardBlocked === true || data.proofValid === false || data.stale === true || data.tampered === true ||
      /(?:STALE|SHA|HEAD|TAMPER|PROOF|ANCHOR|DIGEST|EVIDENCE|INTEGRITY)/i.test(String(data.code ?? ''));
  }

  async function performAction(action, path, payload, force = false) {
    if (!detail || detailRequest || actionRequest) return;
    const request = startRequest();
    actionRequest = request;
    const snapshot = detail;
    pendingForce = null;
    message = '';
    render();
    try {
      const response = await authFetch(path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), signal: request.controller.signal,
      });
      const data = await responseData(response);
      if (actionRequest !== request || !current(request) || detail !== snapshot) return;
      if (response.status === 403 && action === 'merge' && !force && data.forceAllowed === true &&
        !rejectedHard(data) && canMerge(snapshot)) {
        pendingForce = { snapshot, expectedHeadSha: payload.expectedHeadSha, code: data.code, reason: data.reason };
        return;
      }
      if (response.status === 409 || response.ok) {
        if (response.status === 409) message = data.error || data.reason || data.message || 'The pull request changed. Review the refreshed details.';
        else message = action === 'publish' ? 'Evidence publication requested.' : 'Pull request updated.';
        actionRequest = null;
        await loadPrDetail();
      } else {
        const code = data.code ? String(data.code) + ' · ' : '';
        message = code + String(data.error || data.reason || data.message || 'The requested action was blocked.');
      }
    } catch {
      if (current(request)) message = 'Unable to complete the requested action.';
    } finally {
      if (actionRequest === request) actionRequest = null;
      if (current(request)) render();
    }
  }

  function merge(force = false) {
    if (!canMerge(detail ?? {})) return;
    const expectedHeadSha = currentHead(detail);
    if (force && (pendingForce?.snapshot !== detail || pendingForce.expectedHeadSha !== expectedHeadSha)) return;
    return performAction('merge', detailUrl(projectId, selectedId) + '/merge',
      { expectedHeadSha, ...(force ? { force: true } : {}) }, force);
  }

  function approve(pr) {
    const candidate = pr.approvalCandidate ?? pr.proofCandidate;
    const authorized = pr.actions?.approveAllowed ?? pr.approveAllowed;
    if (authorized === false || !candidate || !candidate.loopId || !candidate.runId || !DIGEST.test(candidate.reviewSha256 ?? '') ||
      !DIGEST.test(candidate.anchorSetSha256 ?? '') || !SHA.test(candidate.approvedSourceSha ?? '') ||
      candidate.approvedSourceSha !== currentHead(pr) || candidate.valid === false || candidate.tampered === true) return null;
    const approveUrl = '/api/loops/' + encodeURIComponent(candidate.loopId) + '/runs/' + encodeURIComponent(candidate.runId) + '/approve';
    return () => performAction('approve', approveUrl, {
      approvedSourceSha: candidate.approvedSourceSha, reviewSha256: candidate.reviewSha256,
      anchorSetSha256: candidate.anchorSetSha256,
    });
  }

  async function downloadEvidence(event, path) {
    event.preventDefault();
    cancel(downloadRequest);
    const request = startRequest();
    downloadRequest = request;
    try {
      const response = await authFetch(path, { signal: request.controller.signal, redirect: 'error' });
      if (!response.ok) throw new Error('Download blocked');
      const packet = await response.blob();
      if (downloadRequest !== request || !current(request) || !openView) return;
      const objectUrl = host.URL.createObjectURL(packet);
      const link = element('a');
      link.href = objectUrl;
      link.download = 'synapse-evidence-packet';
      try { link.click(); } finally { setTimeout(() => host.URL.revokeObjectURL(objectUrl), 1000); }
    } catch {
      if (downloadRequest === request && current(request) && openView) {
        message = 'Unable to download the evidence packet.';
        render();
      }
    } finally {
      if (downloadRequest === request) downloadRequest = null;
    }
  }

  function renderRisk(pr, panel) {
    const { label, risk, staleHead } = riskState(pr);
    const section = element('section', null, 'prs-section prs-risk');
    section.append(element('h3', 'Risk'), line('Tier', label));
    panel.append(section);
    if (!risk) {
      if (staleHead) section.append(line('Classified HEAD', staleHead, true));
      section.append(element('p', staleHead ? 'The recorded tier covers a different commit.' :
        'No valid risk tier is recorded for this pull request.'));
      return;
    }
    section.append(line('Reasons', risk.reasons.map((reason) => RISK_REASONS.get(reason) ?? reason).join('; ') || 'None given'));
    const paths = Array.isArray(risk.tier2Paths) ? risk.tier2Paths : [];
    if (paths.length) {
      const list = element('ul', null, 'prs-risk-paths');
      for (const path of paths.slice(0, MAX_RISK_PATHS)) {
        const item = element('li');
        item.append(element('code', path));
        list.append(item);
      }
      if (paths.length > MAX_RISK_PATHS) list.append(element('li', `and ${paths.length - MAX_RISK_PATHS} more`));
      const row = element('div', null, 'prs-field');
      row.append(element('span', 'Protected paths', 'prs-label'), list);
      section.append(row);
    }
    const source = risk.rulesSource === 'target' ? 'Target branch' :
      risk.rulesSource === 'bundled' ? 'Built-in Synapse rules' : 'Not available';
    section.append(line('Classified HEAD', risk.headSha ?? 'Not verified', true), line('Rules source', source));
  }

  function renderEvidence(pr, panel) {
    const proof = pr.evidence ?? pr.verificationProof;
    if (!proof) return;
    const section = element('section', null, 'prs-section');
    section.append(element('h3', 'Evidence'));
    if (proof.verifyCommand) section.append(line('Verify command', proof.verifyCommand, true));
    if (proof.evidencePacketSha256) section.append(line('Evidence packet SHA-256', proof.evidencePacketSha256, true));
    if (proof.approvedSourceSha) section.append(line('Packet source SHA', formatPublicSha(proof.approvedSourceSha, true), true));
    if (proof.approvedSourceSha && proof.approvedSourceSha !== currentHead(pr)) {
      section.append(badge('Stale', 'warning'));
    }
    if (Array.isArray(proof.anchors) && proof.anchors.length) {
      const table = element('table', null, 'prs-table');
      const header = element('thead');
      const labels = element('tr');
      for (const label of ['Anchor', 'Assertion', 'Verdict']) {
        const th = element('th', label);
        th.scope = 'col';
        labels.append(th);
      }
      header.append(labels);
      const rows = element('tbody');
      for (const entry of proof.anchors) {
        if (!entry) continue;
        const assertions = entry.assertions ?? entry.proof?.assertions;
        const checks = Array.isArray(assertions) && assertions.length ? assertions : [null];
        for (const assertion of checks) {
          const row = element('tr');
          const verdict = assertion?.passed === true ? 'Passed' : assertion?.passed === false ? 'Failed' :
            assertion?.verdict ?? entry.outcome ?? 'Unknown';
          row.append(element('td', entry.anchorId ?? entry.id ?? 'Anchor'),
            element('td', assertion?.id ?? '—'), element('td', verdict));
          rows.append(row);
        }
      }
      table.append(header, rows);
      section.append(table);
    }
    if ((proof.evidencePacketSha256 || proof.downloadAvailable === true) && proof.downloadAllowed !== false) {
      const path = detailUrl(projectId, selectedId) + '/evidence/download';
      const link = element('a', 'Download Evidence Packet', 'prs-link');
      link.href = path;
      link.addEventListener('click', (event) => void downloadEvidence(event, path));
      section.append(link);
    }
    panel.append(section);
  }

  function renderReviews(pr, panel) {
    const reviews = Array.isArray(pr.reviews) ? [...pr.reviews] : [];
    const proofReview = pr.evidence?.review ?? pr.verificationProof?.review ?? pr.independentReview;
    if (proofReview && !reviews.includes(proofReview)) reviews.push({ kind: 'independent', ...proofReview });
    const author = pr.author ?? pr.evidence?.author;
    if (!reviews.length && !author) return;
    const section = element('section', null, 'prs-section');
    section.append(element('h3', 'Reviews'));
    if (author) section.append(line('Author', [author.login ?? author.name ?? author.agentId ?? author.id ??
      (typeof author === 'string' ? author : 'Unknown'), author.provider].filter(Boolean).join(' · ')));
    for (const review of reviews) {
      if (!review) continue;
      const group = element('div', null, 'prs-review');
      const role = review.independent === true || review.kind === 'independent' ? 'Independent reviewer' :
        review.kind === 'author' ? 'Author review' : 'Reviewer';
      group.append(line(role, [review.reviewer ?? review.login ?? review.agentId ?? review.name ?? 'Unknown',
        review.provider].filter(Boolean).join(' · ')));
      const sha = review.reviewedSourceSha ?? review.approvedSourceSha ?? review.sourceSha;
      if (!sha) group.append(badge('Unbound', 'warning'));
      else if (review.stale === true || (currentHead(pr) && sha !== currentHead(pr))) group.append(badge('Stale', 'warning'));
      group.append(line('Standards', review.standards?.verdict ?? review.standardsVerdict ??
        (typeof review.standards === 'string' ? review.standards : '—')),
      line('Specification', review.specification?.verdict ?? review.specificationVerdict ??
        (typeof review.specification === 'string' ? review.specification : '—')));
      if (review.status === 'commented' && review.summary) group.append(element('p', review.summary));
      for (const comment of Array.isArray(review.inlineComments) ? review.inlineComments : []) {
        group.append(line(`${comment.path}:${comment.line}`, comment.body));
      }
      section.append(group);
    }
    panel.append(section);
  }

  function draftRequest(url, method, payload) {
    return authFetch(url, {
      method,
      ...(payload ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}),
    }).then(async response => {
      const data = await responseData(response);
      if (!response.ok) throw Object.assign(new Error(data.error || 'Draft request failed.'), { status: response.status });
      return data;
    });
  }

  function setDraftStatus(editor, message) {
    editor.status = message;
    if (editor.statusNode?.isConnected) editor.statusNode.textContent = message;
  }

  async function saveReviewDraft(editor) {
    clearTimeout(editor.timer);
    if (editor.saving) await editor.saving;
    if (!editor.dirty) return true;
    const payload = { headSha: editor.editHead, body: editor.body, inlineComments: editor.inlineComments };
    editor.dirty = false;
    setDraftStatus(editor, 'Saving draft…');
    editor.saving = (async () => {
      try {
        const data = await draftRequest(editor.url, 'PUT', payload);
        editor.draft = data.draft;
        setDraftStatus(editor, 'Draft saved.');
        return true;
      } catch (err) {
        editor.dirty = true;
        setDraftStatus(editor, err.message);
        if (err.status === 409 && draftEditor === editor) {
          editor.headConflict = true;
          await loadPrDetail();
        }
        return false;
      }
    })();
    const saved = await editor.saving;
    editor.saving = null;
    return saved;
  }

  function queueDraftSave(editor, headSha) {
    editor.editHead = headSha;
    editor.dirty = true;
    clearTimeout(editor.timer);
    editor.timer = setTimeout(() => void saveReviewDraft(editor), 400);
  }

  async function applyDraftAction(editor, action, headSha) {
    if (draftEditor !== editor || editor.busy) return;
    editor.busy = true;
    render();
    try {
      if (action === 'reanchor') {
        if (editor.saving) await editor.saving;
        if (editor.draft) {
          const { draft } = await draftRequest(editor.url + '/reanchor', 'POST', { headSha });
          editor.draft = draft;
        }
        editor.editHead = headSha;
        editor.headConflict = false;
        if (editor.dirty && !await saveReviewDraft(editor)) return;
        setDraftStatus(editor, 'Draft re-anchored. Check the inline positions against this diff.');
      } else if (action === 'discard') {
        clearTimeout(editor.timer);
        if (editor.saving) await editor.saving;
        await draftRequest(editor.url, 'DELETE');
        editor.draft = null;
        editor.dirty = editor.headConflict = false;
        editor.inlineComments = [];
        editor.body = '';
        setDraftStatus(editor, 'Draft discarded.');
      } else if (action === 'publish') {
        if (!editor.body.trim() && editor.inlineComments.length === 0) {
          setDraftStatus(editor, 'Enter a review comment before posting.');
          return;
        }
        if (!await saveReviewDraft(editor)) return;
        await draftRequest(editor.url.slice(0, -'/draft'.length) + '/review', 'POST', { draftHeadSha: headSha });
        if (draftEditor !== editor) return;
        editor.draft = null;
        message = 'Review comment posted.';
        await loadPrDetail();
      }
    } catch (err) {
      setDraftStatus(editor, err.message);
      if (err.status === 409 && draftEditor === editor) await loadPrDetail();
    } finally {
      editor.busy = false;
      render();
    }
  }

  function renderDraft(pr, panel) {
    const editor = draftEditor;
    if (!editor || ['merged', 'closed'].includes(pr.status)) return;
    const headSha = currentHead(pr);
    const hasHead = SHA.test(headSha ?? '');
    const stale = (editor.draft && editor.draft.headSha !== headSha) ||
      (editor.dirty && editor.editHead !== headSha) || editor.headConflict === true;
    const disabled = editor.busy || !hasHead || stale;
    const section = element('section', null, 'prs-section');
    section.append(element('h3', 'Review Comment Draft'));
    if (stale) {
      const warning = element('p', 'Head moved — review the updated diff and explicitly re-anchor the draft.', 'prs-confirm');
      warning.setAttribute('role', 'alert');
      section.append(warning);
      section.append(button('Re-anchor to new HEAD', () => applyDraftAction(editor, 'reanchor', headSha), !hasHead || editor.busy));
    }

    const body = element('textarea');
    body.setAttribute('aria-label', 'Review comment');
    body.rows = 5;
    body.maxLength = 65536;
    body.value = editor.body;
    body.disabled = disabled;
    body.addEventListener('input', () => {
      editor.body = body.value;
      queueDraftSave(editor, headSha);
    });
    section.append(body);

    const list = element('ul');
    editor.inlineComments.forEach((comment, index) => {
      const item = element('li', `${comment.path}:${comment.line} — ${comment.body} `);
      item.append(button('Remove', () => {
        editor.inlineComments = editor.inlineComments.filter((_, i) => i !== index);
        queueDraftSave(editor, headSha);
        render();
      }, disabled));
      list.append(item);
    });
    if (editor.inlineComments.length) section.append(list);
    const actions = element('div', null, 'prs-actions');
    const path = element('input');
    path.type = 'text';
    path.placeholder = 'Relative file path';
    path.setAttribute('aria-label', 'Inline comment file');
    path.maxLength = 512;
    const lineNumber = element('input');
    lineNumber.type = 'number';
    lineNumber.min = '1';
    lineNumber.placeholder = 'Line';
    lineNumber.setAttribute('aria-label', 'Inline comment line');
    const inlineBody = element('input');
    inlineBody.type = 'text';
    inlineBody.placeholder = 'Inline comment';
    inlineBody.setAttribute('aria-label', 'Inline comment text');
    inlineBody.maxLength = 65536;
    path.disabled = lineNumber.disabled = inlineBody.disabled = disabled;
    const add = button('Add Inline Comment', () => {
      const number = Number(lineNumber.value);
      if (!path.value || !Number.isSafeInteger(number) || number < 1 || !inlineBody.value.trim()) {
        setDraftStatus(editor, 'Enter a file path, positive line number, and comment.');
        return;
      }
      editor.inlineComments = [...editor.inlineComments, { path: path.value, line: number, body: inlineBody.value }];
      queueDraftSave(editor, headSha);
      render();
    }, disabled || editor.inlineComments.length >= 100);
    actions.append(path, lineNumber, inlineBody, add);
    section.append(actions);

    editor.statusNode = element('p', editor.status, 'prs-status');
    editor.statusNode.setAttribute('role', 'status');
    const buttons = element('div', null, 'prs-actions');
    buttons.append(button('Save Draft', () => void saveReviewDraft(editor), disabled),
      button('Post Review Comment', () => applyDraftAction(editor, 'publish', headSha), disabled),
      button('Discard Draft', () => applyDraftAction(editor, 'discard', headSha), editor.busy));
    section.append(buttons, editor.statusNode);
    panel.append(section);
  }

  function renderActions(pr, panel) {
    const actions = element('div', null, 'prs-actions');
    const busy = Boolean(actionRequest || detailRequest);
    const approveAction = approve(pr);
    if (approveAction || pr.approvalCandidate || pr.proofCandidate) {
      actions.append(button('Operator Approve', () => approveAction?.(), busy || !approveAction));
    }
    actions.append(button('Merge', () => merge(), busy || !canMerge(pr) || Boolean(pendingForce)));

    const github = pr.github ?? pr.githubBinding;
    if (github) {
      const url = github.url ?? github.htmlUrl;
      if (isValidGitHubUrl(url, config.githubWebOrigin ?? PUBLIC_WEB)) {
        const link = element('a', 'GitHub pull request', 'prs-link');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        actions.append(link);
      }
      const allowed = (pr.actions?.postEvidenceAllowed ?? github.postEvidenceAllowed) !== false &&
        freshness(pr) === 'Current approval' && !proofHardBlocked(pr);
      actions.append(button('Post Evidence to GitHub', () => {
        if (!allowed || detail !== pr) return;
        return performAction('publish', detailUrl(projectId, selectedId) + '/github/evidence',
          { expectedHeadSha: currentHead(pr) });
      }, busy || !allowed));
      if (!allowed) panel.append(element('p', github.postEvidenceReason ||
        'Posting requires current approved proof and publication permission.'));
      const receipt = github.publication ?? pr.publication;
      if (receipt?.state) panel.append(line('GitHub publication', [receipt.state, receipt.code].filter(Boolean).join(' · ')));
    }
    if (pendingForce) {
      const prompt = element('div', null, 'prs-confirm');
      prompt.setAttribute('role', 'alert');
      prompt.append(element('strong', 'Confirm force merge'),
        line('Code', pendingForce.code ?? 'MERGE_BLOCKED'),
        line('Reason', pendingForce.reason ?? 'The server requires explicit confirmation.'),
        line('Force allowed', 'Yes'),
        button('Confirm force merge', () => merge(true), busy),
        button('Cancel', () => { pendingForce = null; render(); }));
      panel.append(prompt);
    }
    panel.append(actions);
    if (!canMerge(pr) && (pr.mergeBlockedReason || proofHardBlocked(pr) || freshness(pr) === 'Stale approval')) {
      panel.append(element('p', pr.mergeBlockedReason || 'Merge is blocked until current proof is verified.'));
    }
  }

  function render() {
    if (!ownedView) return;
    const layout = element('div', null, 'prs-layout');
    const list = element('section', null, 'prs-list');
    list.append(element('h2', 'Pull requests'));
    if (!projectId) list.append(element('p', 'Select a project.'));
    else if (listRequest) list.append(element('p', 'Loading pull requests…'));
    else if (!items.length && listError) {
      const errBox = element('div', null, 'prs-empty prs-error');
      errBox.setAttribute('role', 'alert');
      errBox.append(element('strong', 'Failed to load pull requests'), element('span', listError), button('Retry', () => { loadPrList(); }));
      list.append(errBox);
    } else if (!items.length) {
      const empty = element('p', null, 'prs-empty');
      empty.append(element('strong', 'No pull requests'), element('span', 'PRs appear here once a project has a Git remote and merged work.'));
      list.append(empty);
    }
    for (const pr of items) {
      const id = idOf(pr);
      const title = pr.title ? String(pr.title) : '(untitled PR)';
      const item = button(title, () => selectPr(id));
      item.className = 'prs-list-item';
      item.setAttribute('aria-pressed', String(id === selectedId));
      item.append(element('code', id, 'prs-id'),
        element('span', (pr.sourceRef ?? pr.sourceBranch ?? '—') + ' → ' + (pr.targetRef ?? pr.targetBranch ?? '—')),
        badge(pr.state ?? pr.status ?? 'Unknown'), badge(freshness(pr)), riskBadge(pr));
      const wait = reviewWait(pr);
      if (wait) {
        item.append(badge(wait.label, wait.tone));
        const why = [wait.reason, wait.nextCheck && 'Next check: ' + wait.nextCheck].filter(Boolean).join(' · ');
        if (why) item.append(element('span', why, 'prs-wait-reason'));
      }
      list.append(item);
    }
    const panel = element('section', null, 'prs-detail');
    let hasPanelContent = false;
    if (detailRequest && !detail) {
      panel.append(element('p', 'Loading pull request…'));
      hasPanelContent = true;
    } else if (detail) {
      panel.append(element('h2', detail.title || selectedId), badge(freshness(detail),
        freshness(detail) === 'Current approval' ? 'success' : 'warning'), riskBadge(detail));
      panel.append(line('Approved source SHA', approvedSha(detail) ? formatPublicSha(approvedSha(detail), true) : '—', true),
        line('Current HEAD', formatPublicSha(currentHead(detail), true), true));
      renderReviewWait(detail, panel);
      renderRisk(detail, panel);
      renderEvidence(detail, panel);
      renderReviews(detail, panel);
      renderDraft(detail, panel);
      renderActions(detail, panel);
      hasPanelContent = true;
    } else if (projectId && items.length > 0 && !selectedId) {
      const empty = element('div', 'Select a pull request.', 'prs-detail-empty');
      empty.setAttribute('role', 'status');
      panel.append(empty);
      hasPanelContent = true;
    }
    if (message) {
      const status = element('p', message, 'prs-status');
      status.setAttribute('role', 'status');
      panel.append(status);
      hasPanelContent = true;
    }
    layout.append(list);
    if (hasPanelContent) layout.append(panel);
    ownedView.replaceChildren(layout);
    return ownedView;
  }

  const api = { init, open, close, setProject, render, selectPr, loadPrList, loadPrDetail, formatPublicSha, isValidGitHubUrl };
  host.SynapsePrs = api;
}());
