/**
 * @module agents.js
 * @domain Agent Badge Management & Status
 * @description Agent badge rendering, status updates, agent health monitoring,
 *   and the agent settings modal (open/edit/save/revert).
 *
 * @namespace window.SynapseAgents
 * @exports {
 *   initAgentBadges(agentList: Object[]): void,
 *   refreshAgentHealth(): void,
 *   updateAgentStatus(speaker: string, status: string, taskLabels?: object): void,
 *   TASK_PILL_MS: 3750,
 *   updateBadgeModel(agentName: string, newModel: string): void,
 *   shortModel(model: string, displayModel?: string): string,
 *   openAgentSettings(agent: Object): void,
 *   closeAgentSettings(): void,
 *   saveAgentSettings(): void
 * }
 * @depends window.SynapseWebSocket.authFetch
 *          window.SynapseModals.openModal, closeModal
 *          window.SynapseHealth.escapeHtml
 *          window.SynapseProviderMeta
 *          window.SynapseMessages.appendSystem, showToast
 * @init init() — call after DOMContentLoaded
 */
(function () {
  'use strict';

  // --- Dependencies (imported from other modules) ---
  const getAuthFetch = () => window.SynapseWebSocket?.authFetch;
  const getOpenModal = () => window.SynapseModals?.openModal;
  const getCloseModal = () => window.SynapseModals?.closeModal;
  const getEscapeHtml = () => window.SynapseHealth?.escapeHtml;
  const getProviderMetaApi = () => window.SynapseProviderMeta || null;
  const getAppendSystem = () => window.SynapseMessages?.appendSystem;
  const getDismissSystem = () => window.SynapseMessages?.dismissSystem;
  const getShowToast = () => window.SynapseMessages?.showToast;

  function formatShortModel(model, displayModel, provider) {
    const pm = getProviderMetaApi();
    if (pm && typeof pm.shortModel === 'function') return pm.shortModel(model, displayModel, provider);
    if (displayModel != null) {
      const dm = String(displayModel).trim();
      if (dm) return dm;
    }
    return model ? String(model).trim() : '';
  }

  function setCssVar(el, name, value) {
    if (!el || !el.style) return;
    if (typeof el.style.setProperty === 'function') el.style.setProperty(name, value);
    else el.style[name] = value;
  }

  function resolveProviderColor(agentColor, provider) {
    if (agentColor != null && String(agentColor).trim()) return String(agentColor).trim();
    const meta = getProviderMetaApi()?.getProviderMeta?.(provider);
    if (meta?.defaultColor) return meta.defaultColor;
    return 'var(--outline)';
  }

  function toColorInputValue(color, fallback = '#888888') {
    const pm = getProviderMetaApi();
    let normalized = null;
    if (pm && typeof pm.normalizeHexColor === 'function') {
      normalized = pm.normalizeHexColor(color);
    } else if (typeof color === 'string') {
      const trimmed = color.trim();
      const shortHex = trimmed.match(/^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/);
      normalized = shortHex
        ? `#${shortHex[1]}${shortHex[1]}${shortHex[2]}${shortHex[2]}${shortHex[3]}${shortHex[3]}`.toLowerCase()
        : trimmed;
    }
    if (normalized && /^#[0-9a-fA-F]{6}$/.test(normalized)) {
      return normalized.toLowerCase();
    }
    return fallback;
  }

  // Single transport for agent lifecycle actions (pause/resume/activate/
  // deactivate). Three surfaces used to each hand-roll this fetch with three
  // different error behaviors (P3) — every caller now shares one path that
  // checks res.ok and toasts failures. Returns true on success.
  async function requestAgentAction(agentId, action, body = null) {
    const af = getAuthFetch();
    if (!af) return false;
    try {
      const res = await af(`/api/agents/${encodeURIComponent(agentId)}/${encodeURIComponent(action)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'HTTP ' + res.status);
      }
      return true;
    } catch (err) {
      console.warn(`Agent ${action} failed:`, err);
      getShowToast()?.(`${action} failed for ${agentId}: ${err.message}`, 'error');
      return false;
    }
  }

  // --- State ---
  let agentColors = {};
  let agentColorsById = {};
  let agentBadges = {};
  let agentModels = {};
  let agentDisplayModels = {};
  let agentProviders = {};
  let badgesEl = null;
  let contextLabel = null;
  let agentsList = [];
  // Busy pills alternate short model ↔ task shortname on one shared interval.
  const TASK_PILL_MS = 3750;
  let pillTimer = null;
  const taskLabels = new WeakMap();
  let motionList = null;
  let motionBound = false;

  // Agent settings modal state
  let currentAgentId = null;
  let originalAgentConfig = null;
  let availableRoles = [];

  // --- Constants ---
  // Only actions with real enforcement behind them. conversation:respond
  // (mapped to "any agent"), research:web, and research:codebase had zero
  // enforcement sites — checkboxes for them were decorative and were removed
  // rather than shipped as placebo controls.
  const KNOWN_ACTIONS = [
    'code:execute',   // bypass flags + execution filtering
    'task:plan',      // planner eligibility
    'task:execute',   // subtask pickup eligibility
    'code:review',    // reviewer selection (grant = preferred, deny = excluded)
  ];

  // --- Badge Management Functions ---

  function initAgentBadges(agentList) {
    // No-arg call = re-render from the cached list. The delete handler used
    // to call this bare, and `[...undefined]` below threw "agentList is not
    // iterable" — making every successful delete report as a failure.
    if (!Array.isArray(agentList)) agentList = agentsList || [];
    agentsList = agentList || [];
    const currentListRef = agentsList;
    const pm = getProviderMetaApi();
    const snapshot = pm?.getProvidersSnapshot?.() || { map: {}, order: [], loaded: false };
    const providerMap = snapshot.map || {};
    const providerOrder = Array.isArray(snapshot.order) ? snapshot.order : [];

    // Warm the /api/providers cache once so ordering and defaultColor fallbacks
    // stay synchronized with the backend registry without blocking first paint.
    if (pm && !snapshot.loaded && typeof pm.loadProviders === 'function' && getAuthFetch()) {
      pm.loadProviders({ authFetch: getAuthFetch() }).then((next) => {
        if (next?.loaded && next.order?.length > 0 && agentsList === currentListRef && agentsList.length > 0) {
          initAgentBadges(agentsList);
        }
      }).catch(() => {});
    }

    const badgeProvider = a => String(a.provider || '').trim().toLowerCase();
    const badgeHarness = a => String(a.harness || '').trim().toLowerCase();
    const cmpStr = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

    const badgeSortMeta = (a, index) => {
      const provider = badgeProvider(a);
      const harness = badgeHarness(a);
      const meta = providerMap[provider] || null;
      const isLocal = a.isLocal === true || meta?.locality === 'local';
      const preferredIdx = providerOrder.indexOf(provider);
      return {
        agent: a,
        index,
        provider,
        harness,
        bucket: isLocal ? 0 : 1,
        preferredRank: isLocal ? 0 : (preferredIdx === -1 ? providerOrder.length : preferredIdx),
      };
    };

    agentList = [...agentList]
      .filter(a => a.role !== 'governor')
      .map(badgeSortMeta)
      .sort((a, b) => (
        a.bucket - b.bucket
        || a.preferredRank - b.preferredRank
        || cmpStr(a.provider, b.provider)
        || cmpStr(a.harness, b.harness)
        || a.index - b.index
      ))
      .map(entry => entry.agent);

    // Strip scaling tiers (Block #17). The strip stays a constant header
    // height; layout adapts to count via these classes (see layout.css):
    //   ≤20    → no extra class (1-row, full badge)
    //   21-40  → .compact (2-row stack, model hidden)
    //   41-66  → .compact.triple (3-row stack, 11px name)
    //   67-72  → + .dense (65px badge width)
    //   73+    → + .very-dense (55px badge width)
    const n = agentList.length;
    badgesEl.classList.toggle('compact', n > 20);
    badgesEl.classList.toggle('triple', n > 40);
    badgesEl.classList.toggle('dense', n > 66);
    badgesEl.classList.toggle('very-dense', n > 72);

    const focusedId = document.activeElement?.closest?.('.agent-badge')?.dataset.agentId ?? null;
    // Drop transient UI before the nodes it belongs to are replaced.
    hideBadgeTooltip();
    badgeWithSuspendedFocus = null;
    stopPillTimer();
    badgesEl.replaceChildren();

    for (const a of agentList) {
      const provider = badgeProvider(a);
      const badge = document.createElement('button');
      badge.type = 'button';
      badge.className = 'agent-badge';
      badge.id = `badge-${a.id}`;
      badge.dataset.agentId = a.id;
      badge.dataset.provider = provider;
      setCssVar(badge, '--provider', resolveProviderColor(a.color, provider));
      badge.setAttribute('aria-haspopup', 'menu');
      const text = badgePart('badge-text');
      text.append(badgePart('badge-name', a.name), badgePart('status-bar'),
        badgePart('badge-model', formatShortModel(a.model, a.displayModel, provider)));
      badge.append(text);
      writeTaskLabels(badge, a);
      bindPillHold(badge);
      bindBadgeTooltip(badge);
      // First paint: /api/agents.status is the lifecycle _status.
      // paintBadgeState() is the only classifier, so the next health tick agrees.
      paintBadgeState(badge, a, { _status: a.paused === true ? 'paused' : a.status, status: 'idle', model: a.model, lastValidationError: a.lastValidationError });

      badge.addEventListener('click', () => openAgentSettings(a));
      badge.addEventListener('contextmenu', (e) => { e.preventDefault(); showBadgeMenu(e, a); });
      badge.addEventListener('keydown', (e) => {
        if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
        e.preventDefault();
        showBadgeMenu(e, a);
      });

      badgesEl.appendChild(badge);
      agentBadges[a.name.toLowerCase()] = badge;
      agentBadges[a.name] = badge;
      agentModels[a.name.toLowerCase()] = a.model;
      agentModels[a.name] = a.model;
      agentDisplayModels[a.name.toLowerCase()] = a.displayModel || null;
      agentDisplayModels[a.name] = a.displayModel || null;
      agentDisplayModels[a.id] = a.displayModel || null;  // routing event uses id
      agentProviders[a.name.toLowerCase()] = a.provider || null;
      agentProviders[a.name] = a.provider || null;
      agentProviders[a.id] = a.provider || null;
      agentColors[a.name] = a.color;
      agentColors[a.name.toLowerCase()] = a.color;
      agentColorsById[a.id] = a.color || null;
    }
    // A roster refresh must not drop the operator's place in the strip.
    if (focusedId) {
      document.getElementById(`badge-${focusedId}`)?.focus({ preventScroll: true });
      // Restoring the operator's place is not a fresh tooltip interaction.
      hideBadgeTooltip();
    }
    ensurePillTimer();
    updateStripOverflow();
    updateAgentsSummaryPill(agentList);
    refreshAgentHealth();
  }

  function badgePart(className, text = '') {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    return span;
  }

  /**
   * Classify one agent. Lifecycle (`_status`) wins over the runtime status: a
   * failed agent is failed whatever its routine last did.
   * bar = status-bar class, label = cue between the split bar halves (text, so
   * state never depends on colour alone), card = card modifier, spoken = words.
   */
  function describeAgentState(info) {
    const runtime = typeof info.status === 'string' ? info.status : 'idle';
    switch (info._status) {
      case 'inactive': return { bar: 'unavailable', card: 'unavailable', spoken: 'inactive' };
      case 'failed': return { bar: 'failed', label: '✕', card: 'failed', spoken: info.lastValidationError ? `failed: ${info.lastValidationError}` : 'failed' };
      case 'paused': return { bar: 'paused', label: '❚❚', card: 'paused', spoken: 'paused' };
      case 'registered': return { bar: 'registered', card: 'registered', spoken: 'starting' };
      default:
    }
    if (runtime === 'thinking') return { bar: 'thinking', card: 'thinking', spoken: 'thinking' };
    if (runtime === 'executing') return { bar: 'executing', label: '▶', card: 'executing', spoken: 'executing' };
    if (runtime.startsWith('rate_limited')) {
      const soft = runtime.includes('(est.)');
      const time = soft ? runtime.match(/~[^\s()]+/)?.[0] ?? '~?' : runtime.match(/\(([^)]+)\)/)?.[1] ?? 'RL';
      return { bar: soft ? 'rate_limited_soft' : 'rate_limited', label: time, card: soft ? 'rate-limited-soft' : 'rate-limited', spoken: `rate limited (${time})${soft ? ', estimated' : ''}` };
    }
    if (runtime.startsWith('fallback')) {
      const time = runtime.match(/\d+[mhds]/)?.[0] ?? '';
      return { bar: 'fallback', label: time, card: 'rate-limited', spoken: time ? `on fallback (${time})` : 'on fallback' };
    }
    if (runtime === 'timeout') return { bar: 'failed', label: '!', card: 'timed-out', spoken: 'timed out' };
    return { bar: 'idle', card: '', spoken: 'idle' };
  }

  const CARD_STATES = ['unavailable', 'failed', 'paused', 'registered', 'thinking', 'executing', 'active', 'rate-limited', 'rate-limited-soft', 'fallback', 'timed-out'];

  function paintBadgeState(badge, agent, info) {
    const state = describeAgentState(info);
    badge.classList.remove(...CARD_STATES);
    if (state.card) badge.classList.add(state.card);
    badge.dataset.lifecycle = info._status || 'active';
    const bar = badge.querySelector('.status-bar');
    bar.className = `status-bar ${state.bar}${state.label ? ' has-label' : ''}`;
    if (state.label) bar.replaceChildren(badgePart('bar-half'), badgePart('bar-label', state.label), badgePart('bar-half'));
    else bar.replaceChildren();
    badge.dataset.spoken = state.spoken;
    badge.dataset.model = info.model ?? agent.model ?? '';
    describeBadge(badge, agent.name || agent.id);
  }

  function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function normalizeTaskLabel(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length ? trimmed : null;
  }

  function readTaskLabels(badge) {
    return taskLabels.get(badge) || { shortname: null, title: null };
  }

  // Present keys update storage; null/blank clears. Absent keys keep the stored pair.
  function writeTaskLabels(badge, patch) {
    if (!badge || !patch) return;
    const hasShort = hasOwn(patch, 'activeTaskShortname');
    const hasTitle = hasOwn(patch, 'activeTaskTitle');
    if (!hasShort && !hasTitle) return;
    const prev = readTaskLabels(badge);
    taskLabels.set(badge, {
      shortname: hasShort ? normalizeTaskLabel(patch.activeTaskShortname) : prev.shortname,
      title: hasTitle ? normalizeTaskLabel(patch.activeTaskTitle) : prev.title,
    });
  }

  function modelLabelFor(badge, name) {
    const model = badge.dataset.model || '';
    const provider = badge.dataset.provider || '';
    const id = badge.dataset.agentId || '';
    const who = name || badge.querySelector('.badge-name')?.textContent || '';
    const displayModel = agentDisplayModels[id]
      || agentDisplayModels[who]
      || agentDisplayModels[String(who).toLowerCase()]
      || null;
    return formatShortModel(model, displayModel, provider);
  }

  function isBusyRuntime(badge) {
    const life = badge.dataset.lifecycle;
    if (life === 'inactive' || life === 'failed' || life === 'paused' || life === 'registered') return false;
    const bar = badge.querySelector('.status-bar');
    if (!bar) return false;
    return bar.classList.contains('thinking') || bar.classList.contains('executing');
  }

  function badgeQualifies(badge) {
    if (!isBusyRuntime(badge)) return false;
    const short = readTaskLabels(badge).shortname;
    return typeof short === 'string' && short.length > 0;
  }

  function pillHeld(badge) {
    const hold = badge._pillHold;
    if (hold && (hold.hover || hold.focus)) return true;
    if (typeof badge.matches !== 'function') return false;
    try {
      return badge.matches(':hover') || badge.matches(':focus') || badge.matches(':focus-within');
    } catch {
      return false;
    }
  }

  function bindPillHold(badge) {
    const hold = { hover: false, focus: false };
    badge._pillHold = hold;
    badge.addEventListener('mouseenter', () => { hold.hover = true; });
    badge.addEventListener('mouseleave', () => { hold.hover = false; });
    badge.addEventListener('focusin', () => { hold.focus = true; });
    badge.addEventListener('focusout', () => { hold.focus = false; });
  }

  function liveBadges() {
    if (!badgesEl || !badgesEl.children) return [];
    const out = [];
    for (const el of badgesEl.children) {
      if (el && el.classList && el.classList.contains('agent-badge')) out.push(el);
    }
    return out;
  }

  function setTextIfChanged(el, text) {
    if (!el || el.textContent === text) return;
    el.textContent = text;
  }

  function paintPill(badge) {
    const span = badge.querySelector('.badge-model');
    if (!span) return;
    const modelText = modelLabelFor(badge);
    const qualify = badgeQualifies(badge) && !prefersReducedMotion();
    if (!qualify) {
      badge._pillShowTask = false;
      setTextIfChanged(span, modelText);
      return;
    }
    // Phase flips only on an unheld tick, so hover/focus keeps this side.
    const labels = readTaskLabels(badge);
    setTextIfChanged(span, badge._pillShowTask ? labels.shortname : modelText);
  }

  const badgeDetails = new WeakMap();
  let badgeTooltip = null;
  let tooltipBadge = null;
  let tooltipRemovalObserver = null;
  let badgeWithSuspendedFocus = null;
  let restingPointer = null; // where the pointer last was, and on which agent

  // aria-label always names the model (U03), even while the pill shows a task.
  function describeBadge(badge, name) {
    const { model = '', provider = '', spoken = '', lifecycle = 'active' } = badge.dataset;
    const who = name || badge.querySelector('.badge-name')?.textContent || badge.dataset.agentId || '';
    const modelText = modelLabelFor(badge, who);
    const labels = readTaskLabels(badge);
    const detail = isBusyRuntime(badge) && labels.title
      ? `${modelText} - ${labels.title}`
      : `${who} — ${model} — ${spoken}`;
    badgeDetails.set(badge, detail);
    badge.removeAttribute('title');
    if (badge === tooltipBadge && badgeTooltip.textContent !== detail) {
      badgeTooltip.textContent = detail;
      positionBadgeTooltip();
    }
    const ariaModel = modelText && modelText !== model ? `${modelText} (${model})` : model;
    badge.setAttribute('aria-label', [who, provider, ariaModel, spoken, `lifecycle ${lifecycle}`].filter(Boolean).join(', '));
  }

  function positionBadgeTooltip() {
    const anchor = tooltipBadge.getBoundingClientRect();
    const { width, height } = badgeTooltip.getBoundingClientRect();
    const inset = 8;
    const below = anchor.bottom + 4;
    const above = anchor.top - height - 4;
    const top = below + height > window.innerHeight - inset && above >= inset ? above : below;
    badgeTooltip.style.top = `${Math.max(inset, Math.min(top, window.innerHeight - height - inset))}px`;
    badgeTooltip.style.left = `${Math.max(inset, Math.min(anchor.left, window.innerWidth - width - inset))}px`;
  }

  // The strip, the phone roster panel and the window can all move the anchor.
  function followTooltipBadge() {
    if (tooltipBadge) positionBadgeTooltip();
  }

  function hideBadgeTooltip() {
    if (!tooltipBadge) return;
    tooltipBadge.removeAttribute('aria-describedby');
    tooltipBadge = null;
    badgeTooltip.hidden = true;
    tooltipRemovalObserver.disconnect();
  }

  function showBadgeTooltip(badge) {
    if (isDocHidden() || activeMenu || badge === tooltipBadge) return;
    hideBadgeTooltip();
    if (!badgeTooltip) {
      badgeTooltip = document.createElement('div');
      badgeTooltip.id = 'agent-badge-tooltip';
      badgeTooltip.className = 'agent-badge-tooltip';
      badgeTooltip.setAttribute('role', 'tooltip');
      document.body.appendChild(badgeTooltip);
      tooltipRemovalObserver = new MutationObserver(() => {
        if (tooltipBadge && tooltipBadge.parentElement !== badgesEl) hideBadgeTooltip();
      });
    }
    tooltipBadge = badge;
    badgeTooltip.textContent = badgeDetails.get(badge);
    badgeTooltip.hidden = false;
    positionBadgeTooltip();
    badge.setAttribute('aria-describedby', badgeTooltip.id);
    tooltipRemovalObserver.observe(badgesEl, { childList: true });
  }

  function onBadgeWindowBlur() {
    const focused = document.activeElement;
    badgeWithSuspendedFocus = badgeDetails.has(focused) ? focused : null;
    hideBadgeTooltip();
  }

  function bindBadgeTooltip(badge) {
    const dismiss = () => { if (badge === tooltipBadge) hideBadgeTooltip(); };
    const trackPointer = e => { restingPointer = { agentId: badge.dataset.agentId, x: e.clientX, y: e.clientY }; };
    badge.addEventListener('pointerenter', e => {
      // A roster re-render puts a new node under a pointer that never moved, and
      // Chromium enters it with no leave. That must not undo an Escape.
      const unmoved = restingPointer?.agentId === badge.dataset.agentId
        && restingPointer.x === e.clientX && restingPointer.y === e.clientY;
      trackPointer(e);
      if (!unmoved && e.pointerType !== 'touch') showBadgeTooltip(badge);
    });
    badge.addEventListener('pointermove', trackPointer);
    badge.addEventListener('pointerleave', () => { restingPointer = null; dismiss(); });
    badge.addEventListener('focusin', () => {
      // Chromium re-emits focusin for the retained element on tab/window return.
      const restoringFocus = badge === badgeWithSuspendedFocus;
      badgeWithSuspendedFocus = null;
      // Closing a dialog by pointer also returns focus here; only visible focus
      // is a request for details, otherwise the tooltip opens with no hover.
      if (!restoringFocus && badge.matches(':focus-visible')) showBadgeTooltip(badge);
    });
    badge.addEventListener('focusout', dismiss);
  }

  document.addEventListener('keydown', e => { if (e.key === 'Escape') hideBadgeTooltip(); }, true);
  // A badge rebuilt just before the pointer left it never saw an enter or leave.
  document.addEventListener('pointerover', e => {
    if (e.target.closest?.('.agent-badge')?.dataset.agentId !== restingPointer?.agentId) restingPointer = null;
  }, true);

  function motionQuery() {
    if (motionList) return motionList;
    if (typeof window.matchMedia !== 'function') return null;
    try {
      motionList = window.matchMedia('(prefers-reduced-motion: reduce)');
    } catch {
      motionList = null;
    }
    if (motionList && !motionBound) {
      motionBound = true;
      const onChange = () => {
        if (prefersReducedMotion()) {
          stopPillTimer();
          for (const badge of liveBadges()) paintPill(badge);
          return;
        }
        ensurePillTimer();
      };
      if (typeof motionList.addEventListener === 'function') motionList.addEventListener('change', onChange);
      else if (typeof motionList.addListener === 'function') motionList.addListener(onChange);
    }
    return motionList;
  }

  function prefersReducedMotion() {
    const mq = motionQuery();
    return !!(mq && mq.matches);
  }

  function stopPillTimer() {
    if (pillTimer != null) {
      clearInterval(pillTimer);
      pillTimer = null;
    }
    for (const badge of liveBadges()) badge._pillShowTask = false;
  }

  function isDocHidden() {
    return typeof document !== 'undefined' && (document.hidden === true || document.visibilityState === 'hidden');
  }

  function onPillTick() {
    if (isDocHidden()) return;
    if (prefersReducedMotion()) {
      stopPillTimer();
      for (const badge of liveBadges()) paintPill(badge);
      return;
    }
    for (const badge of liveBadges()) {
      if (badgeQualifies(badge) && !pillHeld(badge)) badge._pillShowTask = !badge._pillShowTask;
      paintPill(badge);
    }
    if (!liveBadges().some(badgeQualifies)) stopPillTimer();
  }

  function ensurePillTimer() {
    motionQuery();
    const want = !prefersReducedMotion() && liveBadges().some(badgeQualifies);
    if (!want) {
      stopPillTimer();
      return;
    }
    if (pillTimer != null) return;
    pillTimer = setInterval(onPillTick, TASK_PILL_MS);
  }

  // ── Strip overflow: visible controls and a count, never a silent clip ──
  function updateStripOverflow() {
    const host = document.querySelector('.header-agents');
    const left = document.getElementById('agent-scroll-left');
    const right = document.getElementById('agent-scroll-right');
    const count = document.getElementById('agent-overflow-count');
    if (!host || !left || !right || !count || !badgesEl || badgesEl.parentElement !== host) return;
    // Compare with the host, not the strip: the controls take width from the
    // strip, so they could otherwise be what causes the overflow.
    const overflowing = badgesEl.childElementCount > 0 && badgesEl.scrollWidth > host.clientWidth + 1;
    host.classList.toggle('is-overflowing', overflowing);
    if (!overflowing) return;
    const box = badgesEl.getBoundingClientRect();
    let hidden = 0;
    for (const badge of badgesEl.children) {
      const r = badge.getBoundingClientRect();
      if (r.left < box.left - 0.5 || r.right > box.right + 0.5) hidden++;
    }
    count.textContent = `+${hidden}`;
    count.title = `${hidden} of ${badgesEl.children.length} agents out of view`;
    left.disabled = badgesEl.scrollLeft <= 1;
    right.disabled = badgesEl.scrollLeft >= badgesEl.scrollWidth - badgesEl.clientWidth - 1;
  }

  function initStripOverflow() {
    for (const [id, direction] of [['agent-scroll-left', -1], ['agent-scroll-right', 1]]) {
      document.getElementById(id)?.addEventListener('click', () => {
        badgesEl.scrollBy({ left: direction * badgesEl.clientWidth * 0.8, behavior: 'auto' });
      });
    }
    badgesEl?.addEventListener('scroll', updateStripOverflow, { passive: true });
    window.addEventListener('resize', updateStripOverflow);
  }

  let lastPillList = null;
  let lastPillBreaker = null;

  const isGovernor = (_id, a) => a?.role === 'governor';

  function updateAgentsSummaryPill(entriesOrList, circuitBreaker) {
    lastPillList = entriesOrList;
    lastPillBreaker = circuitBreaker;
    const pillBtn = document.getElementById('agents-status-pill');
    const pill = document.getElementById('agents-pill-count');
    if (!pill) return;
    const list = Array.isArray(entriesOrList) ? entriesOrList : Object.values(entriesOrList || {});
    if (!list.length) {
      pill.textContent = 'Agents';
      if (pillBtn) {
        pillBtn.classList.remove('has-warning', 'has-danger');
        pillBtn.title = 'No agents registered';
      }
      return;
    }
    // One denominator: the cards in the strip. Ready = active lifecycle and not
    // waiting out a limit; every other state is named in the title.
    const lifecycle = a => (a.paused === true ? 'paused' : (a._status || (['inactive', 'failed', 'paused', 'registered'].includes(a.status) ? a.status : 'active')));
    const count = state => list.filter(a => lifecycle(a) === state).length;
    const paused = count('paused');
    const inactive = count('inactive');
    const failed = count('failed');
    const starting = count('registered');
    const limited = list.filter(a => lifecycle(a) === 'active' && /^(rate_limited|fallback)/.test(a.status || '')).length;
    const busy = list.filter(a => lifecycle(a) === 'active' && (a.status === 'thinking' || a.status === 'executing')).length;
    const cbOpen = circuitBreaker ? Object.values(circuitBreaker).filter(cb => cb?.state === 'OPEN').length : 0;
    const ready = list.length - paused - inactive - failed - starting - limited;
    pill.textContent = window.innerWidth <= 768 ? `${ready}/${list.length}` : `${ready}/${list.length} ready`;
    if (pillBtn) {
      pillBtn.classList.toggle('has-danger', failed > 0 || cbOpen > 0);
      pillBtn.classList.toggle('has-warning', !failed && !cbOpen && (limited > 0 || ready === 0));
      pillBtn.title = [`${ready} ready`, busy && `${busy} busy`, limited && `${limited} rate limited`, paused && `${paused} paused`,
        inactive && `${inactive} inactive`, failed && `${failed} failed`, starting && `${starting} starting`,
        cbOpen && `${cbOpen} circuit breaker${cbOpen === 1 ? '' : 's'} open`].filter(Boolean).join(', ');
    }
  }

  let activeMenu = null;
  function closeBadgeMenu(returnFocus = false) {
    if (!activeMenu) return;
    const { agentId } = activeMenu.dataset;
    activeMenu.remove();
    activeMenu = null;
    if (returnFocus) document.getElementById(`badge-${agentId}`)?.focus();
  }
  document.addEventListener('click', () => closeBadgeMenu());

  function showBadgeMenu(e, agent) {
    hideBadgeTooltip();
    closeBadgeMenu();
    const af = getAuthFetch();
    if (!af) return;
    const menu = document.createElement('div');
    menu.className = 'badge-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', `${agent.name || agent.id} actions`);
    const agentId = agent.id;
    menu.dataset.agentId = agentId;
    const badge = document.getElementById(`badge-${agentId}`);
    const bar = badge?.querySelector('.status-bar');
    const status = bar ? (bar.classList.contains('thinking') ? 'thinking' : bar.classList.contains('unavailable') ? 'inactive' : 'idle') : 'idle';
    const isPaused = badge?.classList.contains('paused');
    const isFailed = badge?.classList.contains('failed');
    const isInactive = status === 'inactive';

    // Menu shape follows the agent's lifecycle state. Failed agents have
    // a different action vocabulary than running ones — Pause/Deactivate
    // are nonsense for an agent that isn't running, and the user's actual
    // path is fix-via-Settings (Block #14's settings-save retry) or give
    // up via Delete (Block #19).
    const items = [];
    if (isFailed) {
      items.push({ label: 'Settings', action: 'settings' });
      items.push({ label: 'Delete', action: 'delete', cls: 'danger' });
    } else {
      if (isPaused) {
        items.push({ label: 'Resume', action: 'resume' });
      } else if (status !== 'inactive') {
        items.push({ label: 'Pause', action: 'pause' });
      }
      if (isInactive) {
        items.push({ label: 'Activate', action: 'activate' });
      } else {
        items.push({ label: 'Deactivate', action: 'deactivate', cls: 'danger' });
      }
      items.push({ label: 'Settings', action: 'settings' });
    }

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.tabIndex = -1;
      btn.className = `badge-menu-item ${item.cls || ''}`;
      btn.textContent = item.label;
      btn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        closeBadgeMenu(true);
        if (item.action === 'settings') { openAgentSettings(agent); return; }
        if (item.action === 'delete') {
          if (!confirm(`Delete agent "${agent.name || agent.id}"? This cannot be undone.`)) return;
          try {
            const res = await af(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            // agents_updated WS broadcast handles strip refresh.
          } catch (err) {
            console.warn('Agent delete failed:', err);
            getShowToast()?.(`Failed to delete ${agent.name || agentId}: ${err.message}`, 'error');
          }
          return;
        }
        if (await requestAgentAction(agentId, item.action)) refreshAgentHealth();
      });
      menu.appendChild(btn);
    }

    document.body.appendChild(menu);
    activeMenu = menu;
    const rect = badge?.getBoundingClientRect();
    if (rect) {
      menu.style.top = (rect.bottom + 4) + 'px';
      menu.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 170)) + 'px';
    }
    menu.addEventListener('keydown', (ev) => {
      const entries = [...menu.children];
      const at = entries.indexOf(document.activeElement);
      const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: entries.length - 1 }[ev.key];
      if (next !== undefined) entries[(next + entries.length) % entries.length].focus();
      else if (ev.key === 'Escape' || ev.key === 'Tab') closeBadgeMenu(true);
      else return;
      ev.preventDefault();
      ev.stopPropagation();
    });
    menu.firstElementChild?.focus();
  }

  async function refreshAgentHealth(force) {
    let health = null;
    try {
      if (window.SynapseHealth?.fetchHealth) {
        const isDraining = Boolean(
          document.getElementById('drain-banner') ||
          document.documentElement?.classList?.contains?.('synapse-draining')
        );
        health = await window.SynapseHealth.fetchHealth(Boolean(force || isDraining));
      } else {
        const authFetch = getAuthFetch();
        if (!authFetch) return;
        const res = await authFetch('/api/health');
        if (!res.ok) return;
        health = await res.json();
        window.SynapseUiUpdateBanner?.checkUiBundleHash?.(health?.build?.uiBundleHash);
      }
      if (!health) return;
      window.SynapseWebSocket?.renderDrainBanner?.(health.drain || { draining: false });
      if (!health.agents) return;

      // Sync the header Pause All / Resume All toggle with reality — it
      // previously only tracked its own clicks, so a page load into an
      // all-paused system showed "Pause All" and the first click no-opped.
      const agentEntries = Object.entries(health.agents).filter(([id, a]) => !isGovernor(id, a)).map(([, a]) => a);
      if (agentEntries.length > 0 && window.SynapseSettings?.updateAllPauseButton) {
        window.SynapseSettings.updateAllPauseButton(agentEntries.every(a => a.status === 'paused'));
      }
      updateAgentsSummaryPill(agentEntries, health.circuitBreaker);

      for (const [id, info] of Object.entries(health.agents)) {
        const badge = document.getElementById(`badge-${id}`);
        if (!badge) continue;
        // Keys absent on a health tick keep stored labels; null clears them.
        writeTaskLabels(badge, info);
        // The display name, not the lowercased route id (Block #18).
        paintBadgeState(badge, agentsList.find(a => a.id === id) || { id }, info);
        paintPill(badge);
      }
      ensurePillTimer();

      // Sandbox info
      if (health.sandbox && health.sandbox.enabled) {
        const procs = health.sandbox.activeProcesses || 0;
        const max = health.sandbox.maxConcurrent || 0;
        if (contextLabel && procs > 0) {
          contextLabel.textContent = `${procs}/${max} processes`;
        } else if (contextLabel && contextLabel.textContent.includes('processes')) {
          contextLabel.textContent = '';
        }
      }
    } catch (e) {
      // Silently ignore health check errors
    }
  }

  function updateBadgeModel(agentName, newModel, newProvider, newDisplayModel) {
    const badge = agentBadges[agentName] || agentBadges[agentName.toLowerCase()];
    if (!badge) return;
    // Routing events pass (agentName, model) only. Leave a cached displayModel
    // override ("MyLocal-27B") in place unless the caller sent a new one —
    // otherwise the raw-model fallback clobbers the pill on every routing tick.
    const provider = newProvider ?? agentProviders[agentName] ?? agentProviders[agentName.toLowerCase()] ?? null;
    if (newDisplayModel !== undefined) {
      const shown = newDisplayModel || null;
      agentDisplayModels[agentName] = shown;
      agentDisplayModels[agentName.toLowerCase()] = shown;
      if (badge.dataset.agentId) agentDisplayModels[badge.dataset.agentId] = shown;
    }
    if (provider) {
      const normProvider = String(provider).trim().toLowerCase();
      badge.dataset.provider = normProvider;
      const customColor = agentColorsById[badge.dataset.agentId]
        ?? agentColors[agentName]
        ?? agentColors[agentName.toLowerCase()]
        ?? null;
      setCssVar(badge, '--provider', resolveProviderColor(customColor, normProvider));
    }
    badge.dataset.model = newModel || '';
    agentModels[agentName] = newModel;
    agentModels[agentName.toLowerCase()] = newModel;
    // Same visible label must not assign textContent again (health and routing ticks).
    paintPill(badge);
    describeBadge(badge, badge.querySelector('.badge-name')?.textContent || agentName);
  }

  function updateAgentStatus(speaker, status, taskLabels) {
    const appendSystem = getAppendSystem();
    const dismissSystem = getDismissSystem();
    const badge = agentBadges[speaker] || agentBadges[speaker.toLowerCase()];
    if (!badge) return;
    const transientKey = `agent-status:${speaker.toLowerCase()}`;
    writeTaskLabels(badge, taskLabels);

    // Live events repaint the same bar the health poll does. A paused or failed
    // agent keeps saying so.
    const lifecycle = badge.dataset.lifecycle || 'active';
    if (!['inactive', 'failed', 'paused'].includes(lifecycle)) {
      paintBadgeState(badge, { name: badge.querySelector('.badge-name')?.textContent || speaker }, { _status: lifecycle, status, model: badge.dataset.model });
    } else {
      describeBadge(badge, badge.querySelector('.badge-name')?.textContent || speaker);
    }
    paintPill(badge);
    ensurePillTimer();

    if (status === 'thinking') {
      if (appendSystem) appendSystem(`${speaker} is thinking...`, null, { transientKey });
    } else if (status === 'executing') {
      if (appendSystem) appendSystem(`${speaker} is executing...`, null, { transientKey });
    } else if (status === 'passed') {
      if (dismissSystem) dismissSystem(transientKey);
    } else if (status === 'fallback') {
      if (dismissSystem) dismissSystem(transientKey);
    } else if (status === 'rate_limited') {
      if (dismissSystem) dismissSystem(transientKey);
    } else if (status === 'timeout') {
      if (dismissSystem) dismissSystem(transientKey);
      if (appendSystem) appendSystem(`${speaker} timed out`);
    } else if (status === 'error') {
      if (dismissSystem) dismissSystem(transientKey);
      if (appendSystem) appendSystem(`${speaker} encountered an error`);
    } else {
      if (dismissSystem) dismissSystem(transientKey);
    }
  }

  // --- Agent Settings Modal Functions ---

  async function openAgentSettings(agent) {
    hideBadgeTooltip();
    const authFetch = getAuthFetch();
    const openModal = getOpenModal();
    const showToast = getShowToast();

    if (!authFetch || !openModal) {
      console.error('Dependencies not loaded');
      return;
    }

    const isCreateMode = !agent;
    currentAgentId = agent?.id || null;

    const tplSection = document.getElementById('agent-template-section');
    const tplSelect = document.getElementById('agent-template-select');
    const deleteBtn = document.getElementById('agent-settings-delete-btn');
    const templateBtn = document.getElementById('agent-settings-template-btn');
    const statusSection = document.getElementById('agent-status-section');
    const toggleBtn = document.getElementById('agent-header-toggle');
    const pauseBtn = document.getElementById('agent-header-pause');

    if (deleteBtn) deleteBtn.style.display = isCreateMode ? 'none' : '';
    if (templateBtn) templateBtn.style.display = isCreateMode ? 'none' : '';
    // Status section (Pause/Deactivate) is hidden in create mode AND for
    // failed agents — same vocabulary rule as the right-click menu (Block
    // #19): a failed agent's path is fix-via-Settings (save retries) or
    // Delete (bottom bar), not Pause/Deactivate. Real visibility is set
    // below once we know the agent's status.
    if (statusSection) statusSection.style.display = isCreateMode ? 'none' : '';

    // Update Save button label so create mode reads as "Create Agent" not
    // "Save Changes" (the latter implies an existing agent is being edited).
    const saveBtn = document.getElementById('agent-settings-save-btn');
    if (saveBtn) saveBtn.textContent = isCreateMode ? 'Create Agent' : 'Save Changes';

    if (!isCreateMode && agent) {
      const af = getAuthFetch();
      let agentStatus = 'idle';
      if (af) {
        try {
          const hRes = await af('/api/health');
          if (hRes.ok) {
            const hData = await hRes.json();
            const aInfo = hData.agents?.[agent.id];
            if (aInfo) agentStatus = aInfo._status || aInfo.status || 'idle';
          }
        } catch {}
      }
      const isInactive = agentStatus === 'inactive';
      const isPaused = agentStatus === 'paused';
      const isFailed = agentStatus === 'failed';
      // Hide Pause/Deactivate row entirely for failed agents — Delete button
      // at the bottom of the modal handles their action vocabulary.
      if (statusSection) statusSection.style.display = isFailed ? 'none' : '';
      if (toggleBtn) {
        toggleBtn.textContent = isInactive ? 'Activate' : 'Deactivate';
        toggleBtn.className = `badge-menu-item ${isInactive ? '' : 'danger'}`;
        toggleBtn.onclick = async () => {
          const endpoint = isInactive ? 'activate' : 'deactivate';
          // keep the modal open on failure — the state didn't change
          if (!(await requestAgentAction(agent.id, endpoint))) return;
          closeAgentSettings();
          setTimeout(() => { if (window.SynapseAgents?.refreshAgentHealth) window.SynapseAgents.refreshAgentHealth(); }, 500);
        };
      }
      if (pauseBtn) {
        pauseBtn.textContent = isPaused ? 'Resume' : 'Pause';
        pauseBtn.onclick = async () => {
          const endpoint = isPaused ? 'resume' : 'pause';
          if (!(await requestAgentAction(agent.id, endpoint))) return;
          closeAgentSettings();
          setTimeout(() => { if (window.SynapseAgents?.refreshAgentHealth) window.SynapseAgents.refreshAgentHealth(); }, 500);
        };
      }
    }

    if (isCreateMode && tplSection && tplSelect) {
      tplSection.style.display = '';
      tplSelect.innerHTML = '<option value="">-- Select a template --</option>';
      try {
        const af = getAuthFetch();
        const res = await af('/api/agent-templates');
        if (res.ok) {
          const templates = await res.json();
          for (const t of templates) {
            const opt = document.createElement('option');
            opt.value = JSON.stringify(t);
            opt.textContent = `${t.name} (${t.provider}${t.model ? ', ' + t.model : ''})`;
            tplSelect.appendChild(opt);
          }
        }
      } catch {}
      // Template delete (P5): the DELETE route existed with no UI — templates
      // could only accumulate. Button acts on the currently selected template.
      let tplDeleteBtn = document.getElementById('agent-template-delete-btn');
      if (!tplDeleteBtn) {
        tplDeleteBtn = document.createElement('button');
        tplDeleteBtn.id = 'agent-template-delete-btn';
        tplDeleteBtn.type = 'button';
        tplDeleteBtn.className = 'badge-menu-item danger';
        tplDeleteBtn.textContent = 'Delete template';
        tplDeleteBtn.style.cssText = 'margin-top:4px;display:none';
        tplSelect.insertAdjacentElement('afterend', tplDeleteBtn);
      }
      tplDeleteBtn.style.display = 'none';
      tplDeleteBtn.onclick = async () => {
        const val = tplSelect.value;
        if (!val) return;
        const t = JSON.parse(val);
        if (!t.id) { getShowToast()?.('Template has no id — cannot delete', 'error'); return; }
        if (!confirm(`Delete template "${t.name}"?`)) return;
        const af2 = getAuthFetch();
        try {
          const dres = await af2(`/api/agent-templates/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
          if (!dres.ok) throw new Error('HTTP ' + dres.status);
          tplSelect.querySelector(`option[value=${CSS.escape(val)}]`)?.remove();
          tplSelect.value = '';
          tplDeleteBtn.style.display = 'none';
          getShowToast()?.(`Template "${t.name}" deleted`, 'success');
        } catch (e) { getShowToast()?.(`Template delete failed: ${e.message}`, 'error'); }
      };
      tplSelect.onchange = () => {
        const val = tplSelect.value;
        tplDeleteBtn.style.display = val ? '' : 'none';
        if (!val) return;
        const t = JSON.parse(val);
        const nameField = document.getElementById('agent-field-name');
        const modelField = document.getElementById('agent-field-model');
        const providerField = document.getElementById('agent-field-provider');
        const roleField = document.getElementById('agent-field-role');
        const cliPathField = document.getElementById('agent-field-clipath');
        const cliArgsField = document.getElementById('agent-field-cliargs');
        const harnessOptionsField = document.getElementById('agent-field-harnessoptions');
        if (nameField) nameField.value = t.name || '';
        if (modelField) modelField.value = t.model || '';
        if (providerField) providerField.value = t.provider || '';
        if (roleField) roleField.value = t.role || '';
        if (cliPathField) cliPathField.value = t.cliPath || '';
        if (cliArgsField) cliArgsField.value = Array.isArray(t.cliArgs) ? t.cliArgs.join(', ') : (t.cliArgs || '');
        if (harnessOptionsField) harnessOptionsField.value = t.harnessOptions ? JSON.stringify(t.harnessOptions, null, 2) : '';
        updateSaveButtonState();
      };
    } else if (tplSection) {
      tplSection.style.display = 'none';
    }

    // Set header info
    const header = document.getElementById('agent-settings-header');
    const nameEl = document.getElementById('agent-settings-name');
    const providerEl = document.getElementById('agent-settings-provider');
    const modelEl = document.getElementById('agent-settings-model');

    if (header) {
      if (isCreateMode) {
        header.className = 'agent-settings-header provider-new';
        setCssVar(header, '--provider', 'var(--outline)');
      } else {
        header.className = 'agent-settings-header';
        setCssVar(header, '--provider', resolveProviderColor(agent.color, agent.provider));
      }
    }

    if (nameEl) nameEl.textContent = isCreateMode ? 'Create New Agent' : agent.name;
    if (providerEl) {
      if (isCreateMode) {
        providerEl.textContent = 'New Agent';
        providerEl.className = 'provider-badge provider-new';
        setCssVar(providerEl, '--provider', 'var(--outline)');
      } else {
        providerEl.textContent = agent.provider;
        providerEl.className = 'provider-badge';
        setCssVar(providerEl, '--provider', resolveProviderColor(agent.color, agent.provider));
      }
    }
    if (modelEl) modelEl.textContent = isCreateMode ? 'Select Model' : (agent.model || 'Default');

    // Fetch providers (cached via SynapseProviderMeta when available) and roles
    try {
      const pm = getProviderMetaApi();
      const providersPromise = (pm && typeof pm.loadProviders === 'function')
        ? pm.loadProviders({ authFetch }).then((snap) => snap.list)
        : authFetch('/api/providers').then((r) => {
            if (!r.ok) throw new Error('Failed to fetch providers');
            return r.json();
          });

      const [providers, rolesRes] = await Promise.all([
        providersPromise,
        authFetch('/api/roles'),
      ]);

      if (!rolesRes.ok) throw new Error('Failed to fetch roles');
      const roles = await rolesRes.json();

      // Re-apply modal header/badge --provider now that /api/providers is loaded
      // so cold-cache edit opens still receive descriptor defaultColor.
      if (!isCreateMode && agent) {
        const resolvedColor = resolveProviderColor(agent.color, agent.provider);
        setCssVar(header, '--provider', resolvedColor);
        setCssVar(providerEl, '--provider', resolvedColor);
      }

      // Populate provider dropdown
      const providerField = document.getElementById('agent-field-provider');
      if (providerField) {
        if (isCreateMode) {
          providerField.disabled = false;
          providerField.value = providers[0]?.id || '';
        } else {
          providerField.disabled = true;
          providerField.value = agent.provider;
        }
      }

      // For create mode, use empty config
      if (isCreateMode) {
        originalAgentConfig = null;
        populateAgentSettingsPanel({}, roles, providers);
      } else {
        // Fetch full config
        const configRes = await authFetch(`/api/agents/${currentAgentId}/config`);
        if (!configRes.ok) throw new Error('Failed to fetch agent config');
        const config = await configRes.json();
        originalAgentConfig = config;
        populateAgentSettingsPanel(config, roles, providers);
      }
    } catch (err) {
      console.error('Error loading agent settings:', err);
      if (showToast) showToast('Error loading agent settings: ' + err.message, 'error');
      return;
    }

    openModal('modal-agent-settings');
  }

  function populateAgentSettingsPanel(config, roles, providers = []) {
    const escapeHtml = getEscapeHtml();

    // Clear validation errors from previous modal opens
    clearAllFieldErrors();

    // Store available roles for validation
    availableRoles = roles && Object.keys(roles).length > 0 ? Object.keys(roles) : [];

    // Validation banner — shows the last probe/smoke-test failure reason
    const banner = document.getElementById('agent-validation-banner');
    const bannerText = document.getElementById('agent-validation-banner-text');
    if (banner && bannerText) {
      if (config.lastValidationError) {
        bannerText.textContent = ' ' + config.lastValidationError;
        banner.style.display = 'block';
      } else {
        banner.style.display = 'none';
        bannerText.textContent = '';
      }
    }

    // Basic Info
    const nameField = document.getElementById('agent-field-name');
    const modelField = document.getElementById('agent-field-model');
    const displayModelField = document.getElementById('agent-field-displaymodel');
    const providerField = document.getElementById('agent-field-provider');
    const colorField = document.getElementById('agent-field-color');

    if (nameField) nameField.value = config.name || '';
    if (modelField) modelField.value = config.model || '';
    if (displayModelField) displayModelField.value = config.displayModel || '';
    if (providerField) {
      // Populate provider dropdown in create mode. /api/providers already
      // returns descriptor-backed BYOH harnesses (alongside the bespoke 4)
      // because of CREATABLE in api.js — so adding a new harness via
      // descriptor automatically lights up this dropdown without code changes.
      // Populate options in BOTH modes — edit mode previously assigned
      // providerField.value against an empty <select> (index.html ships no
      // <option>s), so opening an existing agent showed a blank Harness.
      if (providers && providers.length > 0) {
        providerField.innerHTML = '';
        for (const p of providers) {
          const option = document.createElement('option');
          option.value = p.id;
          // Prefer descriptor label when present (e.g. "Aider", "Grok Build") —
          // falls back to provider id for the bespoke 4 (claude/codex/gemini/opencode).
          option.textContent = p.label && p.label !== p.id ? `${p.label} (${p.id})` : p.id;
          providerField.appendChild(option);
        }
      }
      if (providers && providers.length > 0 && !config.provider) {
        providerField.disabled = false;

        // Auto-fill model + color when the user changes harness selection.
        // Lets descriptor defaults surface without operator typing the model name.
        // Bound once; the inline-handler avoids leaking listeners across modal opens
        // because populateAgentSettingsPanel runs each time.
        const onHarnessChange = () => {
          const selected = providers.find(p => p.id === providerField.value);
          const modelField = document.getElementById('agent-field-model');
          const colorField = document.getElementById('agent-field-color');
          if (selected?.defaultModel && modelField && !modelField.value.trim()) {
            modelField.value = selected.defaultModel;
          }
          if (selected?.defaultColor && colorField) {
            colorField.value = toColorInputValue(selected.defaultColor);
          }
        };
        providerField.onchange = onHarnessChange;
        // Trigger once so the initial selection prefills (model field is empty in create mode).
        onHarnessChange();
      } else {
        // Ensure the agent's provider is selectable even if it's not in the
        // current /api/providers list (legacy or removed harness).
        if (config.provider && ![...providerField.options].some(o => o.value === config.provider)) {
          const opt = document.createElement('option');
          opt.value = config.provider;
          opt.textContent = config.provider;
          providerField.appendChild(opt);
        }
        providerField.value = config.provider || '';
        providerField.disabled = true;
        providerField.onchange = null;
      }
    }
    const selectedProviderMeta = providers.find((p) => p.id === (config.provider || providerField?.value)) || null;
    if (colorField) {
      colorField.defaultValue = toColorInputValue(config.color || selectedProviderMeta?.defaultColor);
      colorField.value = colorField.defaultValue;
    }

    // Role
    const roleSelect = document.getElementById('agent-field-role');
    if (roleSelect) {
      roleSelect.innerHTML = '<option value="">No role</option>';
      if (roles && Object.keys(roles).length > 0) {
        for (const roleName of Object.keys(roles)) {
          const option = document.createElement('option');
          option.value = roleName;
          option.textContent = roleName;
          if (config.role === roleName) option.selected = true;
          roleSelect.appendChild(option);
        }
      }
    }

    const tierSelect = document.getElementById('agent-field-escalation-tier');
    if (tierSelect) tierSelect.value = config.escalationTier || '';
    const canConsult = document.getElementById('agent-field-can-consult');
    if (canConsult) canConsult.checked = config.canConsult !== false;

    // Permissions checkboxes
    const permissionsGroup = document.getElementById('agent-permissions-group');
    if (permissionsGroup) {
      permissionsGroup.innerHTML = '<span class="field-hint" style="grid-column: 1/-1; margin-top: 4px;">Grant actions beyond the role’s defaults. Leaving all unchecked inherits the role’s permissions.</span>';
      // Always render — the old `if (config.permissions)` guard hid the
      // checkboxes entirely for agents inheriting from their role (the
      // common case), making customization unreachable.
      {
        const currentPerms = Array.isArray(config.permissions) ? config.permissions : [];
        for (const action of KNOWN_ACTIONS) {
          const item = document.createElement('div');
          item.className = 'agent-settings-checkbox-item';
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.id = `perm-${action}`;
          checkbox.value = action;
          checkbox.checked = currentPerms.includes(action);
          checkbox.addEventListener('change', () => {
            validateField('permissions');
            updateSaveButtonState();
          });
          const label = document.createElement('label');
          label.htmlFor = `perm-${action}`;
          label.className = 'checkbox-label';
          label.textContent = action.replace(':', ' ').replace(/([A-Z])/g, ' $1').trim();
          item.appendChild(checkbox);
          item.appendChild(label);
          permissionsGroup.appendChild(item);
        }
      }
    }

    // Deny Actions checkboxes
    const denyActionsGroup = document.getElementById('agent-denyactions-group');
    if (denyActionsGroup) {
      denyActionsGroup.innerHTML = '<span class="field-hint" style="grid-column: 1/-1; margin-top: 4px;">Select actions to explicitly block (overrides role permissions)</span>';
      {
        const currentDeny = Array.isArray(config.denyActions) ? config.denyActions : [];
        for (const action of KNOWN_ACTIONS) {
          const item = document.createElement('div');
          item.className = 'agent-settings-checkbox-item';
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.id = `deny-${action}`;
          checkbox.value = action;
          checkbox.checked = currentDeny.includes(action);
          checkbox.addEventListener('change', () => {
            validateField('denyactions');
            updateSaveButtonState();
          });
          const label = document.createElement('label');
          label.htmlFor = `deny-${action}`;
          label.className = 'checkbox-label';
          label.textContent = action.replace(':', ' ').replace(/([A-Z])/g, ' $1').trim();
          item.appendChild(checkbox);
          item.appendChild(label);
          denyActionsGroup.appendChild(item);
        }
      }
    }

    // Skills. Clearing and input wiring run UNCONDITIONALLY — the old
    // `config.skills` guard (a) left the previous agent's tags in the DOM
    // (which were then submitted onto the next agent saved) and (b) never
    // bound the Enter/comma handler in create mode, so new agents could not
    // be given skills at all. onkeydown assignment (not addEventListener)
    // keeps re-opens idempotent.
    const skillsContainer = document.getElementById('agent-skills-container');
    const skillsInput = document.getElementById('agent-skills-input');
    if (skillsContainer && skillsInput) {
      skillsContainer.querySelectorAll('.agent-settings-tag').forEach(tag => tag.remove());
      skillsInput.value = '';

      for (const skill of (Array.isArray(config.skills) ? config.skills : [])) {
        addSkillTag(skill);
      }

      skillsInput.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ',') {
          e.preventDefault();
          const skill = skillsInput.value.trim();
          if (skill) {
            addSkillTag(skill);
            skillsInput.value = '';
            updateSaveButtonState();
          }
        }
      };
    }

    // Persona
    const personaField = document.getElementById('agent-field-persona');
    const personaFileField = document.getElementById('agent-field-personafile');
    if (personaField) personaField.value = config.persona || '';
    if (personaFileField) personaFileField.value = config.personaFile || '';

    // Timeouts & Limits
    const timeoutField = document.getElementById('agent-field-timeout');
    const sandboxLimitsField = document.getElementById('agent-field-sandboxlimits');
    if (timeoutField) timeoutField.value = config.timeout != null ? config.timeout : '';
    if (sandboxLimitsField) {
      sandboxLimitsField.value = config.sandboxLimits ? JSON.stringify(config.sandboxLimits, null, 2) : '';
    }

    // Harness & CLI
    const cliPathField = document.getElementById('agent-field-clipath');
    const baseUrlField = document.getElementById('agent-field-baseurl');
    const apiKeyEnvField = document.getElementById('agent-field-apikeyenv');
    const cliArgsField = document.getElementById('agent-field-cliargs');
    const harnessOptionsField = document.getElementById('agent-field-harnessoptions');
    const caps = config.capabilities || {};
    const setFieldVisible = (el, visible) => {
      if (!el) return;
      const container = el.closest('.form-group, .field-group, .setting-row, label') || el.parentElement;
      if (container) container.style.display = visible ? '' : 'none';
      el.disabled = !visible;
    };
    if (cliPathField) cliPathField.value = config.cliPath || '';
    if (baseUrlField) {
      baseUrlField.value = config.baseUrl || '';
      setFieldVisible(baseUrlField, caps.supportsBaseUrl !== false);
    }
    if (apiKeyEnvField) {
      apiKeyEnvField.value = config.apiKeyEnv || '';
      setFieldVisible(apiKeyEnvField, caps.supportsApiKeyEnv !== false);
    }
    if (sandboxLimitsField) {
      setFieldVisible(sandboxLimitsField, caps.supportsSandboxLimits !== false);
    }
    if (cliArgsField) cliArgsField.value = Array.isArray(config.cliArgs) ? config.cliArgs.join(', ') : '';
    if (harnessOptionsField) harnessOptionsField.value = (config.harnessOptions && Object.keys(config.harnessOptions).length > 0) ? JSON.stringify(config.harnessOptions, null, 2) : '';

    // Bypass toggle. All handlers below use onX property assignment, not
    // addEventListener — populateAgentSettingsPanel runs on EVERY modal open
    // and addEventListener on these persistent nodes accumulated duplicates
    // (N opens → N handlers per keystroke, duplicate skill tags per Enter).
    const bypassCheckbox = document.getElementById('agent-bypass-checkbox');
    if (bypassCheckbox) {
      bypassCheckbox.checked = config.bypassCodeExecutionCheck || false;
      bypassCheckbox.onchange = updateSaveButtonState;
    }

    // Wire up field change handlers
    ['agent-field-name', 'agent-field-model', 'agent-field-displaymodel', 'agent-field-color',
     'agent-field-provider',
     'agent-field-persona', 'agent-field-personafile',
     'agent-field-timeout', 'agent-field-sandboxlimits',
     'agent-field-clipath', 'agent-field-baseurl', 'agent-field-apikeyenv',
     'agent-field-cliargs', 'agent-field-harnessoptions'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.oninput = updateSaveButtonState;
    });

    const roleField = document.getElementById('agent-field-role');
    if (roleField) {
      roleField.onchange = updateSaveButtonState;
      roleField.onblur = () => validateField('role');
    }

    // Wire up validation on blur
    if (nameField) nameField.onblur = () => validateField('name');
    if (modelField) modelField.onblur = () => validateField('model');
    if (timeoutField) timeoutField.onblur = () => validateField('timeout');
    if (colorField) colorField.onblur = () => validateField('color');

    updateSaveButtonState();
  }

  function addSkillTag(skill) {
    const container = document.getElementById('agent-skills-container');
    const input = document.getElementById('agent-skills-input');
    if (!container || !input) return;

    const tag = document.createElement('span');
    tag.className = 'agent-settings-tag';
    tag.textContent = skill;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'agent-settings-tag-remove';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => {
      tag.remove();
      updateSaveButtonState();
    });

    tag.appendChild(removeBtn);
    container.insertBefore(tag, input);
  }

  function updateSkillsFromTags() {
    const container = document.getElementById('agent-skills-container');
    if (!container) return [];
    const tags = container.querySelectorAll('.agent-settings-tag');
    return Array.from(tags).map(tag => tag.textContent.replace('×', '').trim());
  }

  function snapshotAgentForm() {
    // Not needed in current implementation - form data is read on-demand
  }

  function isAgentColorChanged(color) {
    return color !== document.getElementById('agent-field-color')?.defaultValue;
  }

  function getChangedFields() {
    if (!originalAgentConfig) return {};
    const formData = getAgentSettingsFormData();
    const changes = {};

    for (const key in formData) {
      // The color input displays the inherited swatch even without an override.
      const changed = key === 'color'
        ? isAgentColorChanged(formData.color)
        : JSON.stringify(formData[key]) !== JSON.stringify(originalAgentConfig[key]);
      if (changed) {
        changes[key] = formData[key];
      }
    }

    return changes;
  }

  function updateSaveButtonState() {
    const saveBtn = document.getElementById('agent-settings-save-btn');
    if (!saveBtn) return;

    // Create mode: enable as soon as the minimum required fields are filled.
    // getChangedFields() compares against originalAgentConfig which is null
    // during create — without this branch the button stays permanently
    // disabled and no agent can ever be created via the UI.
    if (!currentAgentId) {
      const formData = getAgentSettingsFormData();
      const providerVal = document.getElementById('agent-field-provider')?.value;
      const minimumFilled = !!(formData.name && formData.model && providerVal);
      saveBtn.disabled = !minimumFilled;
      return;
    }

    const changes = getChangedFields();
    const hasChanges = Object.keys(changes).length > 0;
    saveBtn.disabled = !hasChanges;
  }

  function getAgentSettingsFormData() {
    const sandboxValue = document.getElementById('agent-field-sandboxlimits')?.value.trim();
    let sandboxLimits = null;
    if (sandboxValue) {
      try {
        sandboxLimits = JSON.parse(sandboxValue);
      } catch (e) {
        sandboxLimits = null;
      }
    }

    const permissions = [];
    KNOWN_ACTIONS.forEach(action => {
      const checkbox = document.getElementById(`perm-${action}`);
      if (checkbox && checkbox.checked) permissions.push(action);
    });

    const denyActions = [];
    KNOWN_ACTIONS.forEach(action => {
      const checkbox = document.getElementById(`deny-${action}`);
      if (checkbox && checkbox.checked) denyActions.push(action);
    });

    return {
      name: document.getElementById('agent-field-name')?.value.trim(),
      model: document.getElementById('agent-field-model')?.value.trim(),
      displayModel: document.getElementById('agent-field-displaymodel')?.value.trim() || null,
      color: document.getElementById('agent-field-color')?.value,
      role: document.getElementById('agent-field-role')?.value || null,
      escalationTier: document.getElementById('agent-field-escalation-tier')?.value || null,
      canConsult: document.getElementById('agent-field-can-consult') ? document.getElementById('agent-field-can-consult').checked : true,
      permissions: permissions.length > 0 ? permissions : null,
      denyActions: denyActions.length > 0 ? denyActions : null,
      skills: updateSkillsFromTags(),
      persona: document.getElementById('agent-field-persona')?.value.trim() || null,
      personaFile: document.getElementById('agent-field-personafile')?.value.trim() || null,
      timeout: (() => {
        const raw = document.getElementById('agent-field-timeout')?.value;
        const trimmed = raw == null ? '' : String(raw).trim();
        if (trimmed === '') return null;
        return parseInt(trimmed, 10);
      })(),
      sandboxLimits,
      bypassCodeExecutionCheck: document.getElementById('agent-bypass-checkbox')?.checked || false,
      cliPath: document.getElementById('agent-field-clipath')?.value.trim() || null,
      baseUrl: document.getElementById('agent-field-baseurl')?.value.trim() || null,
      apiKeyEnv: document.getElementById('agent-field-apikeyenv')?.value.trim() || null,
      cliArgs: (document.getElementById('agent-field-cliargs')?.value.trim() || '').split(',').map(s => s.trim()).filter(Boolean),
      harnessOptions: (() => { try { return JSON.parse(document.getElementById('agent-field-harnessoptions')?.value.trim() || 'null'); } catch { return null; } })(),
    };
  }

  async function saveAgentSettings() {
    const authFetch = getAuthFetch();
    const closeModal = getCloseModal();
    const showToast = getShowToast();

    // Validate all fields
    if (!validateAllFields()) {
      if (showToast) showToast('Please fix validation errors before saving', 'error');
      return;
    }

    // JSON fields fail loudly here — getAgentSettingsFormData() coerces a
    // malformed value to null, which would silently WIPE the stored config
    // instead of erroring.
    for (const [fieldId, label] of [['agent-field-sandboxlimits', 'Sandbox Limits'], ['agent-field-harnessoptions', 'Harness Options']]) {
      const raw = document.getElementById(fieldId)?.value.trim();
      if (raw) {
        try { JSON.parse(raw); } catch {
          if (showToast) showToast(`${label} is not valid JSON — fix it or clear the field`, 'error');
          return;
        }
      }
    }

    const formData = getAgentSettingsFormData();

    // Refresh the badge strip from /api/agents and close the modal. Used for
    // both happy and post-create-failure paths so modal/server state can't
    // diverge: if the agent exists server-side, the user must see it.
    async function refreshAndClose() {
      try {
        const agentsResp = await authFetch('/api/agents');
        if (agentsResp.ok) {
          const agentList = await agentsResp.json();
          initAgentBadges(agentList);
        }
      } catch (e) {
        console.warn('Failed to refresh agents after save:', e);
      }
      if (closeModal) closeModal('modal-agent-settings');
    }

    // Format a validator error response into a single human-readable line.
    function formatErrorDetail(error) {
      if (!error) return '';
      const head = error.error || '';
      if (Array.isArray(error.details) && error.details.length > 0) {
        return head ? `${head}: ${error.details[0]}` : error.details[0];
      }
      return head;
    }

    try {
      // Determine if this is create or edit mode
      const isCreateMode = !currentAgentId;

      if (isCreateMode) {
        // Beta: every agent dispatches through a CLI harness. Synapse spawns
        // the harness binary; the harness owns its own provider connection
        // (auth, endpoint, API key) outside Synapse's config. So Synapse only
        // needs harness + model. The wrapper-HTTP path (LlamaAgent/GlmAgent)
        // is deferred past first beta — those fields stay in the data model
        // for back-compat but aren't surfaced via the create flow.
        const providerVal = document.getElementById('agent-field-provider')?.value;
        if (!formData.name || !providerVal || !formData.model) {
          showToast('Name, harness, and model are required', 'error');
          return;
        }
        const createResp = await authFetch('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...formData,
            id: formData.name.toLowerCase().replace(/\s+/g, '-'),
            provider: providerVal,
          }),
        });

        if (!createResp.ok) {
          const error = await createResp.json().catch(() => ({}));
          showToast(formatErrorDetail(error) || 'Failed to create agent', 'error');
          return;
        }

        const createdAgent = await createResp.json();
        currentAgentId = createdAgent.id;

        // Save config for new agent. The agent now EXISTS server-side, so any
        // failure from here must still leave the UI honest: show the badge,
        // close the modal, and tell the user the config patch didn't stick.
        const configResp = await authFetch(`/api/agents/${currentAgentId}/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(formData),
        });

        if (!configResp.ok) {
          const error = await configResp.json().catch(() => ({}));
          const detail = formatErrorDetail(error) || 'unknown error';
          showToast(`Agent ${createdAgent.id} created, but config patch failed (${detail}). Edit the agent to retry.`, 'error');
          await refreshAndClose();
          return;
        }
      } else {
        // Keep inherited colors out of unrelated edits.
        if (!isAgentColorChanged(formData.color)) delete formData.color;
        const resp = await authFetch(`/api/agents/${currentAgentId}/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(formData),
        });

        if (!resp.ok) {
          const error = await resp.json().catch(() => ({}));
          showToast(formatErrorDetail(error) || 'Failed to save agent settings', 'error');
          return;
        }
      }

      if (showToast) showToast('Agent settings saved successfully', 'success');
      await refreshAndClose();
    } catch (err) {
      console.error('Error saving agent settings:', err);
      if (showToast) showToast('Error saving agent settings: ' + err.message, 'error');
      // If we crashed mid-create (agent exists but PUT threw), still reconcile
      // the UI with reality — better to show the badge with a warning than
      // leave a phantom modal hiding a real agent.
      if (currentAgentId) {
        await refreshAndClose();
      }
    }
  }

  function closeAgentSettings() {
    const closeModal = getCloseModal();
    if (closeModal) closeModal('modal-agent-settings');
    resetAgentModalState();
  }

  // Called by modals.js closeModal() so Esc/backdrop closes reset the modal
  // state too — previously only the explicit Close button did, leaving
  // currentAgentId/originalAgentConfig/field errors to leak into the next open.
  function resetAgentModalState() {
    currentAgentId = null;
    originalAgentConfig = null;
    clearAllFieldErrors();
  }

  // --- Validation Functions ---

  function showFieldError(fieldName, errorMessage) {
    const errorEl = document.getElementById(`error-${fieldName}`);
    if (errorEl) {
      errorEl.textContent = errorMessage;
      errorEl.style.display = 'block';
    }
  }

  function clearFieldError(fieldName) {
    const errorEl = document.getElementById(`error-${fieldName}`);
    if (errorEl) {
      errorEl.textContent = '';
      errorEl.style.display = 'none';
    }
  }

  function clearAllFieldErrors() {
    document.querySelectorAll('.field-error').forEach(el => {
      el.textContent = '';
      el.style.display = 'none';
    });
  }

  function validateName(name) {
    if (!name || name.trim() === '') {
      return 'Agent name is required';
    }
    // Mirrors agent-config-schema.js. 12 is the hard cap (≤8 displays cleanly
    // on the standard badge; 9-12 truncates with ellipsis + full name in
    // tooltip). Governors get 18 to fit "governor-<9-char>" convention.
    const trimmed = name.trim();
    const isGovernor = /^governor-/i.test(trimmed);
    const max = isGovernor ? 18 : 12;
    if (trimmed.length > max) {
      return `Agent name must be ${max} characters or fewer`;
    }
    return null;
  }

  function validateModel(model) {
    if (!model || model.trim() === '') {
      return 'Model is required';
    }
    return null;
  }

  function validateTimeout(timeout) {
    if (timeout === null || timeout === undefined || String(timeout).trim() === '') {
      return null;
    }
    const num = parseInt(timeout, 10);
    if (isNaN(num) || num < 1000) {
      return 'Timeout must be at least 1000ms';
    }
    return null;
  }

  function validateColor(color) {
    if (!color || !/^#[0-9A-Fa-f]{6}$/.test(color)) {
      return 'Color must be a valid hex code (e.g., #888888)';
    }
    return null;
  }

  function validateRole(role) {
    if (role && !availableRoles.includes(role)) {
      return `Invalid role. Available roles: ${availableRoles.join(', ')}`;
    }
    return null;
  }

  function validatePermissionsAndDenyActions(permissions, denyActions) {
    if (!permissions || !denyActions) return null;

    const overlap = permissions.filter(p => denyActions.includes(p));
    if (overlap.length > 0) {
      return `Cannot have same action in both permissions and deny actions: ${overlap.join(', ')}`;
    }
    return null;
  }

  function validateField(fieldName) {
    clearFieldError(fieldName);

    let error = null;

    if (fieldName === 'name') {
      const value = document.getElementById('agent-field-name')?.value;
      error = validateName(value);
    } else if (fieldName === 'model') {
      const value = document.getElementById('agent-field-model')?.value;
      error = validateModel(value);
    } else if (fieldName === 'timeout') {
      const value = document.getElementById('agent-field-timeout')?.value;
      error = validateTimeout(value);
    } else if (fieldName === 'color') {
      const value = document.getElementById('agent-field-color')?.value;
      error = validateColor(value);
    } else if (fieldName === 'role') {
      const value = document.getElementById('agent-field-role')?.value;
      error = validateRole(value);
    } else if (fieldName === 'permissions' || fieldName === 'denyactions') {
      const formData = getAgentSettingsFormData();
      error = validatePermissionsAndDenyActions(formData.permissions, formData.denyActions);
      if (error) {
        showFieldError('permissions', error);
        showFieldError('denyactions', error);
      }
      return error;
    }

    if (error) {
      showFieldError(fieldName, error);
    }

    return error;
  }

  function validateAllFields() {
    clearAllFieldErrors();

    const formData = getAgentSettingsFormData();
    let isValid = true;

    // Validate name
    const nameError = validateName(formData.name);
    if (nameError) {
      showFieldError('name', nameError);
      isValid = false;
    }

    // Validate model
    const modelError = validateModel(formData.model);
    if (modelError) {
      showFieldError('model', modelError);
      isValid = false;
    }

    // Validate timeout
    const timeoutError = validateTimeout(formData.timeout);
    if (timeoutError) {
      showFieldError('timeout', timeoutError);
      isValid = false;
    }

    // Validate color
    const colorError = validateColor(formData.color);
    if (colorError) {
      showFieldError('color', colorError);
      isValid = false;
    }

    // Validate role
    const roleError = validateRole(formData.role);
    if (roleError) {
      showFieldError('role', roleError);
      isValid = false;
    }

    // Validate permissions/denyActions overlap
    const overlapError = validatePermissionsAndDenyActions(formData.permissions, formData.denyActions);
    if (overlapError) {
      showFieldError('permissions', overlapError);
      showFieldError('denyactions', overlapError);
      isValid = false;
    }

    return isValid;
  }

  // --- Initialization ---

  const rosterMarkers = new Map();

  function moveIntoRoster(el, slot) {
    if (!el || !slot || el.parentElement === slot) return;
    if (!rosterMarkers.has(el)) {
      const marker = document.createElement('span');
      marker.hidden = true;
      marker.className = 'roster-origin';
      el.parentElement.insertBefore(marker, el);
      rosterMarkers.set(el, marker);
    }
    slot.appendChild(el);
  }

  function closeMobileRoster() {
    const roster = document.getElementById('mobile-agent-roster');
    for (const [el, marker] of rosterMarkers) {
      if (marker.parentElement) marker.parentElement.insertBefore(el, marker);
      marker.remove();
    }
    rosterMarkers.clear();
    if (roster) roster.hidden = true;
    document.body.classList.remove('mobile-roster-open');
    updateStripOverflow();
    const pill = document.getElementById('agents-status-pill');
    if (pill) pill.setAttribute('aria-expanded', 'false');
  }

  function openMobileRoster() {
    if (window.innerWidth > 768) return;
    const roster = document.getElementById('mobile-agent-roster');
    const badgesSlot = document.getElementById('mobile-roster-badges');
    const actions = document.getElementById('mobile-roster-actions');
    if (!roster || !badgesSlot || !actions) return;
    moveIntoRoster(document.getElementById('agent-badges'), badgesSlot);
    for (const id of ['btn-all-pause', 'btn-add-agent', 'theme-toggle']) {
      moveIntoRoster(document.getElementById(id), actions);
    }
    roster.hidden = false;
    document.body.classList.add('mobile-roster-open');
    const pill = document.getElementById('agents-status-pill');
    if (pill) pill.setAttribute('aria-expanded', 'true');
  }

  function toggleMobileRoster() {
    const roster = document.getElementById('mobile-agent-roster');
    if (!roster) return;
    if (window.innerWidth > 768) {
      closeMobileRoster();
      return;
    }
    if (roster.hidden) openMobileRoster();
    else closeMobileRoster();
  }

  function syncPillForViewport() {
    const pill = document.getElementById('agents-status-pill');
    if (!pill) return;
    const phone = window.innerWidth <= 768;
    if (phone) {
      pill.setAttribute('role', 'button');
      pill.tabIndex = 0;
      pill.setAttribute('aria-controls', 'mobile-agent-roster');
      if (!pill.hasAttribute('aria-expanded')) pill.setAttribute('aria-expanded', 'false');
    } else {
      closeMobileRoster();
      pill.removeAttribute('role');
      pill.removeAttribute('tabindex');
      pill.removeAttribute('aria-controls');
      pill.removeAttribute('aria-expanded');
    }
    if (lastPillList) updateAgentsSummaryPill(lastPillList, lastPillBreaker);
  }

  function initMobileRoster() {
    const pill = document.getElementById('agents-status-pill');
    const roster = document.getElementById('mobile-agent-roster');
    syncPillForViewport();
    if (pill) {
      pill.addEventListener('click', () => {
        if (window.innerWidth <= 768) toggleMobileRoster();
      });
      pill.addEventListener('keydown', (e) => {
        if (window.innerWidth > 768) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleMobileRoster();
        }
      });
    }
    if (roster) {
      roster.addEventListener('click', (e) => {
        if (e.target === roster) {
          closeMobileRoster();
          return;
        }
        if (e.target.closest('#btn-all-pause, #btn-add-agent, #theme-toggle, .agent-badge')) {
          closeMobileRoster();
        }
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('dialog[open], .modal-overlay.visible, .modal-base-overlay.visible')) return;
      const open = document.getElementById('mobile-agent-roster');
      if (open && !open.hidden) {
        e.preventDefault();
        closeMobileRoster();
      }
    });
    window.addEventListener('resize', syncPillForViewport);
  }

  // Add agent and theme: labelled entries behind one header button, so the
  // strip keeps the width. The phone roster borrows the same two nodes.
  function initHeaderMenu() {
    const toggle = document.getElementById('btn-header-menu');
    const menu = document.getElementById('header-menu');
    if (!toggle || !menu) return;
    const set = (open, returnFocus = false) => {
      menu.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      if (open) menu.querySelector('button')?.focus();
      else if (returnFocus) toggle.focus();
    };
    toggle.addEventListener('click', () => set(menu.hidden));
    document.addEventListener('click', (e) => { if (!menu.hidden && !e.target.closest('#header-menu, #btn-header-menu')) set(false); });
    menu.addEventListener('click', (e) => { if (e.target.closest('#btn-add-agent')) set(false); });
    for (const el of [toggle, menu]) {
      el.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || menu.hidden) return;
        e.preventDefault();
        e.stopPropagation();
        set(false, true);
      });
    }
  }

  function init() {
    badgesEl = document.getElementById('agent-badges');
    contextLabel = document.getElementById('context-label');
    window.addEventListener('blur', onBadgeWindowBlur);
    window.addEventListener('resize', followTooltipBadge);
    document.addEventListener('scroll', followTooltipBadge, { capture: true, passive: true });
    initMobileRoster();
    initStripOverflow();
    initHeaderMenu();

    // Start health polling
    setInterval(() => {
      if (isDocHidden()) return;
      refreshAgentHealth();
    }, 15000);

    // Wire up agent settings panel buttons
    const closeBtn = document.getElementById('agent-settings-close-btn');
    const cancelBtn = document.getElementById('agent-settings-cancel-btn');
    const saveBtn = document.getElementById('agent-settings-save-btn');

    if (closeBtn) closeBtn.addEventListener('click', closeAgentSettings);
    if (cancelBtn) cancelBtn.addEventListener('click', closeAgentSettings);
    if (saveBtn) saveBtn.addEventListener('click', saveAgentSettings);

    const deleteBtn = document.getElementById('agent-settings-delete-btn');
    if (deleteBtn) deleteBtn.addEventListener('click', async () => {
      const af = getAuthFetch();
      if (!af || !currentAgentId) return;
      if (!confirm(`Delete agent "${currentAgentId}"? This cannot be undone.`)) return;
      try {
        const res = await af(`/api/agents/${encodeURIComponent(currentAgentId)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        closeAgentSettings();
        // Refetch so the deleted badge disappears — the old bare
        // initAgentBadges() call threw "agentList is not iterable" and made
        // every successful delete alert as a failure.
        try {
          const listRes = await af('/api/agents');
          if (listRes.ok) initAgentBadges(await listRes.json());
        } catch { /* agents_updated WS broadcast will repaint */ }
      } catch (e) { alert('Failed to delete: ' + e.message); }
    });

    const templateBtn = document.getElementById('agent-settings-template-btn');
    if (templateBtn) templateBtn.addEventListener('click', async () => {
      const af = getAuthFetch();
      if (!af || !currentAgentId) return;
      const agent = agentsList.find(a => a.id === currentAgentId);
      if (!agent) return;
      const tpl = { name: agent.name, provider: agent.provider, model: agent.model, color: agent.color, role: agent.role, skills: agent.skills || [], persona: agent.persona || null, cliPath: agent.cliPath || null, cliArgs: agent.cliArgs || null, harnessOptions: agent.harnessOptions || null };
      try {
        const res = await af('/api/agent-templates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(tpl) });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        alert('Template saved: ' + agent.name);
      } catch (e) { alert('Failed to save template: ' + e.message); }
    });
  }

  // --- Public API ---
  window.SynapseAgents = {
    get agentColors() { return agentColors; },
    get agentBadges() { return agentBadges; },
    get agentModels() { return agentModels; },
    get agentProviders() { return agentProviders; },
    initAgentBadges,
    hideBadgeTooltip,
    refreshAgentHealth,
    requestAgentAction,
    resetAgentModalState,
    shortModel: (model, displayModel, provider) => formatShortModel(model, displayModel, provider),
    updateBadgeModel,
    updateAgentStatus,
    TASK_PILL_MS,
    openAgentSettings,
    populateAgentSettingsPanel,
    addSkillTag,
    updateSkillsFromTags,
    snapshotAgentForm,
    getChangedFields,
    updateSaveButtonState,
    getAgentSettingsFormData,
    saveAgentSettings,
    closeAgentSettings,
    closeMobileRoster,
    showFieldError,
    clearFieldError,
    clearAllFieldErrors,
    validateName,
    validateModel,
    validateTimeout,
    validateColor,
    validateRole,
    validatePermissionsAndDenyActions,
    validateField,
    validateAllFields,
    init,
  };
})();
