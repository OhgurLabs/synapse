/**
 * viewer.js — In-app split Preview / Viewer pane + Desktop pop-out + browser BroadcastChannel sync.
 *
 * @namespace window.SynapseViewer
 */
(function () {
  'use strict';

  const WIDTH_KEY = 'synapse:ui:viewer-width';
  const PRESET_LABELS = { desktop: 'Desktop', mobile: 'Mobile', fill: 'Fill' };
  const DEFAULT_PRESETS = ['desktop', 'mobile', 'fill'];
  const TOKEN_REFRESH_MARGIN_MS = 30 * 1000;
  const TOKEN_REFRESH_RETRY_DELAYS_MS = [5000, 30000];
  const AUTO_REFRESH_DEBOUNCE_MS = 250;
  const FAILURE_REDISCOVER_COOLDOWN_MS = 5000;
  const MAX_TIMER_MS = 2147483647;
  const PREVIEW_TOKEN_PATH_RE = /^(\/preview\/[^/]+)\/t\/pt1\.[^/]+(?=\/|$)/;

  const state = {
    open: false,
    projectId: null,
    switchSeq: 0,
    preset: 'fill',
    autoRefresh: true,
    urlFormExpanded: null,
    loadedUrl: '',
    statusText: '',
    statusError: false,
    savingUrl: false,
    channel: null,
    channelProjectId: null,
    previewPort: null,
    previewOrigin: null,
    previewAuthRequired: false,
    previewTokens: new Map(),
    tokenRefreshTimer: null,
    tokenRefreshProjectId: null,
    tokenRefreshExpiresAtMs: 0,
    tokenRefreshSwitchSeq: -1,
    autoRefreshTimer: null,
    serverInfoPromise: null,
    lastFailureRediscoverAt: 0,
    dom: null,
  };

  function authFetch(url, opts) {
    const fn = window.SynapseWebSocket && window.SynapseWebSocket.authFetch;
    if (typeof fn === 'function') return fn(url, opts);
    return fetch(url, opts);
  }

  function isViewerRole() {
    return window.SynapseAuth?.userRole === 'viewer';
  }

  function activeProjectId() {
    return window.SynapseInput?.activeProject || null;
  }

  function findProject(projectId) {
    const list = window.SynapseInput?.projects;
    if (!Array.isArray(list) || !projectId) return null;
    return list.find(p => p && p.id === projectId) || null;
  }

  function isSafeHttpUrl(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 4096) return null;
    if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
    if (!/^https?:\/\//i.test(trimmed)) return null;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const authority = trimmed.slice(trimmed.indexOf('://') + 3).split(/[/?#]/, 1)[0];
    if (authority.includes('@') || parsed.username || parsed.password) return null;
    if (!parsed.hostname) return null;
    if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        && parsed.origin === window.location.origin) {
      return null;
    }
    return parsed.href;
  }

  function pageOrigin() {
    try {
      const origin = window.location?.origin;
      if (!origin || origin === 'null') return null;
      return origin;
    } catch {
      return null;
    }
  }

  // Relative workspace entry only. Reject schemes, traversal, and credentials
  // before they can be placed on a same-origin preview URL (A08/A09).
  function sanitizeEntryFile(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim().replace(/^\/+/, '');
    if (!trimmed || trimmed.length > 1024) return '';
    if (/[\u0000-\u001f\u007f\\?#]/.test(trimmed)) return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return '';
    let decoded;
    try { decoded = decodeURIComponent(trimmed); } catch { return ''; }
    if (/[\u0000-\u001f\u007f\\?#]/.test(decoded)) return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(decoded)) return '';
    if (decoded.includes('..')) return '';
    const segments = decoded.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) return '';
    return segments.join('/');
  }

  function isCrossOriginUrl(rawUrl) {
    const origin = pageOrigin();
    if (!origin || typeof rawUrl !== 'string' || !rawUrl) return false;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (parsed.username || parsed.password) return false;
      return parsed.origin !== origin;
    } catch {
      return false;
    }
  }

  function bracketHost(rawHost) {
    const h = rawHost || '127.0.0.1';
    return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
  }

  function normalizeHostname(rawHost) {
    return String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  }

  function isUnspecifiedHost(rawHost) {
    const h = normalizeHostname(rawHost);
    return h === '0.0.0.0' || h === '::';
  }

  function isLoopbackHost(rawHost) {
    const h = normalizeHostname(rawHost);
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
  }

  function isBrowserReachablePreviewOrigin(candidate, pageHostname) {
    // Unspecified bind addresses (0.0.0.0, ::) are never valid browser targets.
    if (isUnspecifiedHost(candidate.hostname)) return false;
    // Prefer explicit HTTPS origins (e.g., reverse-proxy preview origin).
    if (candidate.protocol === 'https:') return true;
    // /api/health.previewOrigin is bind-derived; skip loopback values for remote clients.
    if (isLoopbackHost(candidate.hostname) && !isLoopbackHost(pageHostname)) return false;
    return true;
  }

  function resolveSeparateOriginBase() {
    const origin = pageOrigin();
    if (!origin) return null;
    if (state.previewOrigin) {
      try {
        const candidate = new URL(state.previewOrigin);
        if ((candidate.protocol === 'http:' || candidate.protocol === 'https:')
            && !candidate.username && !candidate.password
            && isBrowserReachablePreviewOrigin(candidate, window.location?.hostname)) {
          if (candidate.origin === origin) return null;
          return candidate.origin;
        }
      } catch {
        // Fall through to port-based fallback below.
      }
    }
    const port = Number.isInteger(state.previewPort) && state.previewPort >= 1 && state.previewPort <= 65535
      ? state.previewPort
      : null;
    if (port) {
      const proto = window.location?.protocol === 'https:' ? 'https:' : 'http:';
      const host = bracketHost(window.location?.hostname);
      try {
        const candidate = new URL(`${proto}//${host}:${port}`);
        if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') return null;
        if (candidate.username || candidate.password) return null;
        if (candidate.origin === origin) return null;
        return candidate.origin;
      } catch {
        return null;
      }
    }
    return null;
  }

  function clearTokenRefreshTimer() {
    if (state.tokenRefreshTimer != null) {
      clearTimeout(state.tokenRefreshTimer);
      state.tokenRefreshTimer = null;
    }
    state.tokenRefreshProjectId = null;
    state.tokenRefreshExpiresAtMs = 0;
    state.tokenRefreshSwitchSeq = -1;
  }

  function runTokenRefreshAttempt(pid, reqSeq, nextRetryAttempt) {
    if (!state.open || !pid || reqSeq !== state.switchSeq || (state.projectId || activeProjectId()) !== pid) return;
    const proj = findProject(pid);
    const target = resolvePreviewTarget(proj);
    if (!target.url || !target.builtin || !target.separateOrigin || !state.previewAuthRequired) return;
    if (nextRetryAttempt > 0 && getLivePreviewToken(pid)) {
      scheduleTokenRefresh(pid, state.previewTokens.get(pid)?.expiresAtMs || 0);
      return;
    }
    void ensurePreviewToken(pid, { force: true }).then((token) => {
      if (!state.open || reqSeq !== state.switchSeq || (state.projectId || activeProjectId()) !== pid) return;
      if (token && getLivePreviewToken(pid)) {
        if (state.statusError) state.statusText = '';
        render();
        return;
      }
      if (!state.previewAuthRequired) {
        render();
        return;
      }
      setStatus('Preview authentication token unavailable.', true);
      scheduleTokenRefreshRetry(pid, reqSeq, nextRetryAttempt);
    });
  }

  function scheduleTokenRefreshRetry(projectId, reqSeq, attempt) {
    if (!state.open || !projectId || !state.previewAuthRequired) {
      clearTokenRefreshTimer();
      return;
    }
    if (reqSeq !== state.switchSeq || (state.projectId || activeProjectId()) !== projectId) return;
    if (getLivePreviewToken(projectId)) {
      scheduleTokenRefresh(projectId, state.previewTokens.get(projectId)?.expiresAtMs || 0);
      return;
    }
    if (!Number.isInteger(attempt) || attempt < 0 || attempt >= TOKEN_REFRESH_RETRY_DELAYS_MS.length) {
      clearTokenRefreshTimer();
      return;
    }
    clearTokenRefreshTimer();
    const delay = TOKEN_REFRESH_RETRY_DELAYS_MS[attempt];
    state.tokenRefreshProjectId = projectId;
    state.tokenRefreshExpiresAtMs = 0;
    state.tokenRefreshSwitchSeq = reqSeq;
    state.tokenRefreshTimer = setTimeout(() => {
      state.tokenRefreshTimer = null;
      const pid = state.tokenRefreshProjectId;
      state.tokenRefreshProjectId = null;
      state.tokenRefreshExpiresAtMs = 0;
      state.tokenRefreshSwitchSeq = -1;
      runTokenRefreshAttempt(pid, reqSeq, attempt + 1);
    }, delay);
  }

  function clearAutoRefreshTimer() {
    if (state.autoRefreshTimer != null) {
      clearTimeout(state.autoRefreshTimer);
      state.autoRefreshTimer = null;
    }
  }

  function scheduleTokenRefresh(projectId, expiresAtMs) {
    if (!state.open || !projectId || !state.previewAuthRequired) {
      clearTokenRefreshTimer();
      return;
    }
    if (projectId !== (state.projectId || activeProjectId())) {
      clearTokenRefreshTimer();
      return;
    }
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
      clearTokenRefreshTimer();
      return;
    }
    if (state.tokenRefreshTimer != null
        && state.tokenRefreshProjectId === projectId
        && state.tokenRefreshExpiresAtMs === expiresAtMs
        && state.tokenRefreshSwitchSeq === state.switchSeq) {
      return;
    }
    clearTokenRefreshTimer();
    const reqSeq = state.switchSeq;
    const rawDelay = (expiresAtMs - TOKEN_REFRESH_MARGIN_MS) - Date.now();
    // Fire right at expiresAtMs - TOKEN_REFRESH_MARGIN_MS when positive;
    // back off to 1s if the server issued a token already inside the margin.
    const delay = rawDelay > 0 ? Math.min(MAX_TIMER_MS, rawDelay) : 1000;
    state.tokenRefreshProjectId = projectId;
    state.tokenRefreshExpiresAtMs = expiresAtMs;
    state.tokenRefreshSwitchSeq = reqSeq;
    state.tokenRefreshTimer = setTimeout(() => {
      state.tokenRefreshTimer = null;
      const pid = state.tokenRefreshProjectId;
      state.tokenRefreshProjectId = null;
      state.tokenRefreshExpiresAtMs = 0;
      state.tokenRefreshSwitchSeq = -1;
      runTokenRefreshAttempt(pid, reqSeq, 0);
    }, delay);
  }

  function scheduleAutoRefresh(projectId) {
    clearAutoRefreshTimer();
    const pid = projectId || state.projectId || activeProjectId();
    if (!pid || !state.open || !state.autoRefresh) return;
    const reqSeq = state.switchSeq;
    state.autoRefreshTimer = setTimeout(() => {
      state.autoRefreshTimer = null;
      if (!state.open || !state.autoRefresh) return;
      if (reqSeq !== state.switchSeq) return;
      if ((state.projectId || activeProjectId()) !== pid) return;
      reloadPreview();
    }, AUTO_REFRESH_DEBOUNCE_MS);
  }

  function fetchPreviewServerInfo(opts) {
    const isFailure = opts?.reason === 'failure';
    if (state.serverInfoPromise) return state.serverInfoPromise;
    if (isFailure) {
      const now = Date.now();
      if (state.lastFailureRediscoverAt && now - state.lastFailureRediscoverAt < FAILURE_REDISCOVER_COOLDOWN_MS) {
        return Promise.resolve();
      }
      state.lastFailureRediscoverAt = now;
    }
    const promise = (async () => {
      try {
        const res = await authFetch('/api/health');
        if (!res || !res.ok) return;
        const data = await res.json().catch(() => null);
        if (!data || typeof data !== 'object') return;
        const nextPort = Number.isInteger(data.previewPort) && data.previewPort >= 1 && data.previewPort <= 65535
          ? data.previewPort
          : null;
        let nextOrigin = null;
        if (typeof data.previewOrigin === 'string' && data.previewOrigin.trim()) {
          try {
            const parsed = new URL(data.previewOrigin.trim());
            if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password) {
              nextOrigin = parsed.origin;
            }
          } catch {
            nextOrigin = null;
          }
        }
        const nextAuthRequired = data.previewAuthRequired === true;
        const originChanged = state.previewPort !== nextPort || state.previewOrigin !== nextOrigin;
        const changed = originChanged || state.previewAuthRequired !== nextAuthRequired;
        state.previewPort = nextPort;
        state.previewOrigin = nextOrigin;
        state.previewAuthRequired = nextAuthRequired;
        if (originChanged) {
          clearTokenRefreshTimer();
          state.previewTokens.clear();
          state.lastFailureRediscoverAt = 0;
        }
        if (changed && state.open) {
          state.loadedUrl = '';
          state.statusText = '';
          render();
        }
      } catch {
        // Keep same-origin fallback if /api/health is unavailable.
      } finally {
        if (state.serverInfoPromise === promise) state.serverInfoPromise = null;
      }
    })();
    state.serverInfoPromise = promise;
    return promise;
  }

  function getLivePreviewToken(projectId) {
    if (!projectId) return null;
    const entry = state.previewTokens.get(projectId);
    if (!entry || !entry.token) return null;
    if (entry.expiresAtMs - Date.now() <= TOKEN_REFRESH_MARGIN_MS) return null;
    return entry.token;
  }

  function stripTokenFromUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl || '';
    try {
      const parsed = new URL(rawUrl);
      parsed.pathname = parsed.pathname.replace(PREVIEW_TOKEN_PATH_RE, '$1');
      return parsed.href;
    } catch {
      return rawUrl;
    }
  }

  function ensurePreviewToken(projectId, opts) {
    const force = Boolean(opts?.force);
    if (!projectId) return Promise.resolve(null);
    const project = findProject(projectId);
    if (!project || project.sealed === true) return Promise.resolve(null);
    if (!resolveSeparateOriginBase()) return Promise.resolve(null);

    const existing = state.previewTokens.get(projectId);
    if (existing) {
      if (existing.promise) return existing.promise;
      if (!force && existing.authRequired === false && Date.now() < existing.expiresAtMs) {
        return Promise.resolve(null);
      }
      if (!force && existing.token && existing.expiresAtMs - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
        return Promise.resolve(existing.token);
      }
    }

    const promise = (async () => {
      const isActiveEntry = () => state.previewTokens.get(projectId)?.promise === promise;
      try {
        const res = await authFetch('/api/projects/' + encodeURIComponent(projectId) + '/preview-token');
        if (!res || !res.ok) {
          if (isActiveEntry()) state.previewTokens.delete(projectId);
          void fetchPreviewServerInfo({ reason: 'failure' });
          return null;
        }
        const data = await res.json().catch(() => null);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          if (isActiveEntry()) state.previewTokens.delete(projectId);
          void fetchPreviewServerInfo({ reason: 'failure' });
          return null;
        }
        if (data.authRequired === true && typeof data.token === 'string' && data.token) {
          const parsedExp = Date.parse(data.expiresAt);
          const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : (Date.now() + 10 * 60 * 1000);
          state.previewAuthRequired = true;
          state.lastFailureRediscoverAt = 0;
          if (isActiveEntry()) {
            state.previewTokens.set(projectId, {
              token: data.token,
              expiresAtMs,
              authRequired: true,
              promise: null,
            });
          }
          return data.token;
        }
        if (data.authRequired === false) {
          state.previewAuthRequired = false;
          state.lastFailureRediscoverAt = 0;
          if (isActiveEntry()) {
            state.previewTokens.set(projectId, {
              token: null,
              expiresAtMs: Date.now() + 60 * 1000,
              authRequired: false,
              promise: null,
            });
          }
          return null;
        }
        if (isActiveEntry()) state.previewTokens.delete(projectId);
        void fetchPreviewServerInfo({ reason: 'failure' });
        return null;
      } catch {
        if (isActiveEntry()) state.previewTokens.delete(projectId);
        void fetchPreviewServerInfo({ reason: 'failure' });
        return null;
      }
    })();

    state.previewTokens.set(projectId, {
      token: existing?.token || null,
      expiresAtMs: existing?.expiresAtMs || 0,
      authRequired: existing?.authRequired ?? state.previewAuthRequired,
      promise,
    });
    return promise;
  }

  function builtinPreviewUrl(project, entryFile) {
    if (!project || project.sealed === true) return null;
    if (typeof project.id !== 'string' || !project.id) return null;
    const origin = pageOrigin();
    if (!origin) return null;
    const separateBase = resolveSeparateOriginBase();
    const safe = sanitizeEntryFile(entryFile);
    const suffix = safe
      ? '/' + safe.split('/').map(seg => encodeURIComponent(seg)).join('/')
      : '';
    const baseOrigin = separateBase || origin;
    const token = separateBase ? getLivePreviewToken(project.id) : null;
    const tokenSeg = token ? `/t/${encodeURIComponent(token)}` : '';
    const path = separateBase
      ? `/preview/${encodeURIComponent(project.id)}${tokenSeg}${suffix}`
      : `/api/projects/${encodeURIComponent(project.id)}/preview${suffix}`;
    // No safe entryFile: the index route. The server redirects to index.html
    // when that file exists, otherwise it renders the visual-review gallery.
    // An unsafe entry is not echoed; the server rejects it on that route.
    try {
      const url = new URL(path, baseOrigin);
      if (url.origin !== baseOrigin || url.username || url.password) return null;
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return url.href;
    } catch {
      return null;
    }
  }

  function resolvePreviewTarget(project) {
    const preview = project && project.preview && typeof project.preview === 'object' ? project.preview : null;
    const entryFile = typeof preview?.entryFile === 'string' && preview.entryFile.trim()
      ? preview.entryFile.trim().replace(/^\/+/, '')
      : '';
    const presets = Array.isArray(preview?.viewportPresets) && preview.viewportPresets.length
      ? preview.viewportPresets.filter(p => DEFAULT_PRESETS.includes(p))
      : DEFAULT_PRESETS.slice();
    const hasPort = Number.isInteger(preview?.port) && preview.port >= 1 && preview.port <= 65535;
    const base = {
      url: null,
      builtin: false,
      separateOrigin: false,
      port: preview?.port ?? null,
      entryFile,
      autoOpen: Boolean(preview?.autoOpen),
      autoRefreshOnCommit: preview?.autoRefreshOnCommit !== false,
      allowPopout: preview?.allowPopout !== false,
      presets: presets.length ? presets : DEFAULT_PRESETS.slice(),
    };
    // U12: a sealed chat has no workspace preview, even if a URL was stored.
    if (project?.sealed === true) return base;
    let url = isSafeHttpUrl(preview?.url);
    if (!url && hasPort) {
      const host = bracketHost(window.location.hostname);
      const proto = window.location.protocol === 'https:' ? 'https:' : 'http:';
      const pathPart = entryFile ? '/' + encodeURI(entryFile) : '/';
      url = isSafeHttpUrl(`${proto}//${host}:${preview.port}${pathPart}`);
    }
    // Explicit url/port win. Otherwise load the built-in preview server
    // (separate-origin when active and distinct from the page origin, else
    // the same-origin fallback).
    if (!url && !hasPort) {
      url = builtinPreviewUrl(project, entryFile);
      if (url) {
        return { ...base, url, builtin: true, separateOrigin: isCrossOriginUrl(url) };
      }
    }
    return { ...base, url };
  }

  function statusLabel(target) {
    if (!target?.url) return '';
    if (!target.builtin || target.separateOrigin) return stripTokenFromUrl(target.url);
    try { return 'Built-in ' + new URL(target.url).pathname; } catch { return 'Built-in preview'; }
  }

  function popoutButtonState(target) {
    if (!target || !target.url) {
      return {
        disabled: true,
        title: 'Configure a preview URL to pop out.',
      };
    }
    if (!target.allowPopout) {
      return {
        disabled: true,
        title: 'Pop-out is disabled for this project.',
      };
    }
    // Same-origin built-in preview is agent-written HTML on the control-plane
    // origin; popping it out into a top-level window would run it with the
    // operator session. Cross-origin previews do not share :8080 cookies.
    const sameOriginBuiltin = Boolean(target.builtin) && !isCrossOriginUrl(target.url);
    if (sameOriginBuiltin) {
      return {
        disabled: true,
        title: 'Pop-out is disabled in same-origin preview mode. Configure SYNAPSE_PREVIEW_PORT for a separate-origin preview server.',
      };
    }
    return {
      disabled: false,
      title: 'Open preview in a new window',
    };
  }

  function frameSandbox(target) {
    // Only cross-origin preview URLs may run scripts and popups.
    // Forms stay disabled and same-origin workspace HTML stays strictly
    // script-free so it cannot access the control-plane origin or session cookies.
    if (target?.url && isCrossOriginUrl(target.url)) {
      return 'allow-scripts allow-same-origin allow-popups';
    }
    return 'allow-same-origin';
  }

  function ensureChannel(projectId) {
    if (typeof BroadcastChannel !== 'function' || !projectId) return null;
    if (state.channel && state.channelProjectId === projectId) return state.channel;
    if (state.channel) {
      try { state.channel.close(); } catch { /* ignore */ }
    }
    state.channel = new BroadcastChannel('synapse-viewer:' + projectId);
    state.channelProjectId = projectId;
    return state.channel;
  }

  function postBroadcast(projectId, message) {
    const ch = ensureChannel(projectId);
    if (!ch) return;
    try { ch.postMessage({ projectId, ...message, ts: Date.now() }); } catch { /* ignore */ }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function activeSplitContainer(view) {
    const current = view || document.body?.dataset?.view || window.SynapseShellNav?.current || 'projects';
    if (current === 'work') {
      return document.getElementById('work-viewer-split') || document.getElementById('chat-viewer-split');
    }
    return document.getElementById('chat-viewer-split');
  }

  function syncPaneDock(view) {
    if (!state.open) return;
    const dom = state.dom;
    if (!dom?.pane || !dom?.resizer) return;
    const target = activeSplitContainer(view);
    if (!target) return;
    if (dom.split !== target || dom.resizer.parentElement !== target || dom.pane.parentElement !== target) {
      try {
        const savedWidth = localStorage.getItem(WIDTH_KEY);
        if (savedWidth) target.style.setProperty('--viewer-pane-width', savedWidth);
      } catch { /* ignore */ }
      target.append(dom.resizer, dom.pane);
      dom.split = target;
    }
  }

  function ensurePaneDom() {
    if (state.dom) return state.dom;
    const pane = document.getElementById('project-viewer-pane');
    const resizer = document.getElementById('viewer-resizer');
    const split = activeSplitContainer();
    if (!pane || !resizer || !split) return null;

    const toolbar = el('div', 'viewer-toolbar');
    const topRow = el('div', 'viewer-toolbar-row');
    const title = el('h3', 'viewer-title', 'Preview');
    topRow.append(title);

    const presetsWrap = el('div', 'viewer-presets');
    presetsWrap.setAttribute('role', 'group');
    presetsWrap.setAttribute('aria-label', 'Viewport presets');
    DEFAULT_PRESETS.forEach(key => {
      const btn = el('button', 'viewer-btn', PRESET_LABELS[key]);
      btn.type = 'button';
      btn.dataset.viewerPreset = key;
      btn.setAttribute('aria-pressed', String(state.preset === key));
      presetsWrap.append(btn);
    });
    topRow.append(presetsWrap);

    const reloadBtn = el('button', 'viewer-btn', 'Reload');
    reloadBtn.type = 'button';
    reloadBtn.id = 'viewer-reload';
    reloadBtn.setAttribute('aria-label', 'Reload preview');

    const autoBtn = el('button', 'viewer-btn', 'Auto-refresh');
    autoBtn.type = 'button';
    autoBtn.id = 'viewer-auto-refresh';
    autoBtn.setAttribute('aria-pressed', String(state.autoRefresh));

    const popoutBtn = el('button', 'viewer-btn', 'Pop Out');
    popoutBtn.type = 'button';
    popoutBtn.id = 'viewer-popout';
    popoutBtn.setAttribute('aria-label', 'Pop out preview');

    const closeBtn = el('button', 'viewer-btn', 'Close');
    closeBtn.type = 'button';
    closeBtn.id = 'viewer-close';
    closeBtn.setAttribute('aria-label', 'Close preview');

    topRow.append(reloadBtn, autoBtn, popoutBtn, closeBtn);
    toolbar.append(topRow);

    const metaRow = el('div', 'viewer-meta-row');
    metaRow.id = 'viewer-meta-row';
    const modePill = el('span', 'viewer-mode-pill', 'Built-in preview');
    modePill.id = 'viewer-mode-pill';
    modePill.dataset.mode = 'none';
    modePill.hidden = true;

    const externalLink = el('a', 'viewer-external-link', 'Open ↗');
    externalLink.id = 'viewer-external-link';
    externalLink.target = '_blank';
    externalLink.rel = 'noopener noreferrer';
    externalLink.setAttribute('aria-label', 'Open preview in new tab');
    externalLink.hidden = true;

    const urlToggleBtn = el('button', 'viewer-btn viewer-url-toggle', 'Custom URL');
    urlToggleBtn.type = 'button';
    urlToggleBtn.id = 'viewer-url-toggle';
    urlToggleBtn.setAttribute('aria-controls', 'viewer-url-form');
    urlToggleBtn.setAttribute('aria-expanded', 'false');
    metaRow.append(modePill, externalLink, urlToggleBtn);
    toolbar.append(metaRow);

    const urlForm = el('form', 'viewer-url-form');
    urlForm.id = 'viewer-url-form';
    const urlInput = el('input', 'viewer-url-input');
    urlInput.id = 'viewer-url-input';
    urlInput.type = 'url';
    urlInput.placeholder = 'http://127.0.0.1:4173/ preview URL';
    urlInput.setAttribute('aria-label', 'Preview URL');
    const urlSaveBtn = el('button', 'viewer-btn', 'Save URL');
    urlSaveBtn.type = 'submit';
    urlSaveBtn.id = 'viewer-url-save';
    urlForm.append(urlInput, urlSaveBtn);
    toolbar.append(urlForm);

    const status = el('div', 'viewer-status');
    status.id = 'viewer-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    toolbar.append(status);

    const stage = el('div', 'viewer-stage');
    const frameWrap = el('div', 'viewer-frame-wrap');
    frameWrap.id = 'viewer-frame-wrap';
    frameWrap.dataset.preset = state.preset;
    const iframe = document.createElement('iframe');
    iframe.id = 'viewer-iframe';
    iframe.className = 'viewer-iframe';
    iframe.title = 'Project preview';
    iframe.setAttribute('sandbox', 'allow-same-origin');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.addEventListener('error', () => {
      if (state.open) void fetchPreviewServerInfo({ reason: 'failure' });
    });
    frameWrap.append(iframe);

    const empty = el('div', 'viewer-empty');
    empty.id = 'viewer-empty';
    stage.append(frameWrap, empty);
    pane.replaceChildren(toolbar, stage);

    try {
      const savedWidth = localStorage.getItem(WIDTH_KEY);
      if (savedWidth) split.style.setProperty('--viewer-pane-width', savedWidth);
    } catch { /* ignore */ }

    presetsWrap.addEventListener('click', event => {
      const btn = event.target.closest('[data-viewer-preset]');
      if (!btn) return;
      state.preset = btn.dataset.viewerPreset;
      render();
    });

    reloadBtn.addEventListener('click', () => reloadPreview());
    autoBtn.addEventListener('click', () => {
      state.autoRefresh = !state.autoRefresh;
      if (!state.autoRefresh) clearAutoRefreshTimer();
      render();
    });
    popoutBtn.addEventListener('click', () => void popOutPreview());
    closeBtn.addEventListener('click', () => close());
    urlToggleBtn.addEventListener('click', () => {
      const projectId = state.projectId || activeProjectId();
      const project = findProject(projectId);
      const target = resolvePreviewTarget(project);
      const currentlyExpanded = state.urlFormExpanded !== null
        ? Boolean(state.urlFormExpanded)
        : defaultUrlFormExpanded(project, target);
      state.urlFormExpanded = !currentlyExpanded;
      render();
      if (state.urlFormExpanded && !state.dom?.urlForm?.hidden) {
        state.dom?.urlInput?.focus();
      }
    });
    urlForm.addEventListener('submit', event => {
      event.preventDefault();
      void savePreviewUrl();
    });

    initResizer(split, resizer, pane);

    state.dom = {
      pane,
      resizer,
      split,
      title,
      presetsWrap,
      reloadBtn,
      autoBtn,
      popoutBtn,
      closeBtn,
      metaRow,
      modePill,
      externalLink,
      urlToggleBtn,
      urlForm,
      urlInput,
      urlSaveBtn,
      status,
      frameWrap,
      iframe,
      empty,
    };
    return state.dom;
  }

  function initResizer(initialSplit, resizer, pane) {
    let dragging = false;
    const currentSplit = () => state.dom?.split || initialSplit;
    const applyWidth = clientX => {
      const split = currentSplit();
      const rect = split.getBoundingClientRect();
      if (!rect.width) return;
      const px = Math.max(300, Math.min(Math.round(rect.width * 0.75), Math.round(rect.right - clientX)));
      const val = px + 'px';
      split.style.setProperty('--viewer-pane-width', val);
      try { localStorage.setItem(WIDTH_KEY, val); } catch { /* ignore */ }
    };
    resizer.addEventListener('pointerdown', event => {
      dragging = true;
      resizer.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    });
    window.addEventListener('pointermove', event => {
      if (dragging) applyWidth(event.clientX);
    });
    window.addEventListener('pointerup', () => { dragging = false; });
    resizer.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const split = currentSplit();
      const rect = split.getBoundingClientRect();
      const current = pane.getBoundingClientRect().width || Math.round(rect.width * 0.48);
      const delta = event.key === 'ArrowLeft' ? 32 : -32;
      const px = Math.max(300, Math.min(Math.round(rect.width * 0.75), Math.round(current + delta)));
      const val = px + 'px';
      split.style.setProperty('--viewer-pane-width', val);
      try { localStorage.setItem(WIDTH_KEY, val); } catch { /* ignore */ }
    });
  }

  function setStatus(text, isError = false) {
    state.statusText = text || '';
    state.statusError = Boolean(isError);
    if (state.dom?.status) {
      state.dom.status.replaceChildren();
      state.dom.status.textContent = state.statusText;
      state.dom.status.dataset.state = isError ? 'error' : 'info';
    }
  }

  function setBlockedPopupStatus(rawUrl) {
    const safeHref = isSafeHttpUrl(rawUrl);
    state.statusText = 'Pop-up blocked by browser.';
    state.statusError = true;
    const statusEl = state.dom?.status;
    if (!statusEl) return;
    statusEl.dataset.state = 'error';
    if (!safeHref) {
      statusEl.replaceChildren();
      statusEl.textContent = 'Pop-up blocked by browser. Allow pop-ups for this site and try again.';
      return;
    }
    const msg = el('span', 'viewer-status-msg', 'Pop-up blocked by browser. ');
    const link = el('a', 'viewer-status-link', 'Open in new tab');
    link.href = safeHref;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', 'Open preview in new tab');
    statusEl.replaceChildren(msg, link);
  }

  function defaultUrlFormExpanded(project, target) {
    if (!project || project.sealed === true) return false;
    if (isSafeHttpUrl(project?.preview?.url)) return true;
    if (!target?.url) return true;
    return false;
  }

  function clearIframe() {
    state.loadedUrl = '';
    const iframe = state.dom?.iframe;
    if (!iframe) return;
    const current = iframe.getAttribute('src');
    if (current && current !== 'about:blank') {
      iframe.src = 'about:blank';
    }
  }

  function render() {
    syncPreviewControls();
    const dom = state.dom;
    if (!dom) return;

    dom.pane.hidden = !state.open;
    dom.resizer.hidden = !state.open;
    if (!state.open) return;
    syncPaneDock();

    const projectId = state.projectId || activeProjectId();
    const project = findProject(projectId);
    const target = resolvePreviewTarget(project);
    const projName = project?.displayName || projectId || 'Project';
    const titleText = `Preview — ${projName}`;
    dom.title.textContent = titleText;
    dom.title.title = titleText;

    if (!target.presets.includes(state.preset)) {
      state.preset = target.presets[0] || 'fill';
    }
    dom.presetsWrap.querySelectorAll('[data-viewer-preset]').forEach(btn => {
      const key = btn.dataset.viewerPreset;
      btn.hidden = !target.presets.includes(key);
      btn.setAttribute('aria-pressed', String(state.preset === key));
    });
    dom.frameWrap.dataset.preset = state.preset;
    dom.autoBtn.setAttribute('aria-pressed', String(state.autoRefresh));

    const isSealed = Boolean(project?.sealed);
    const viewerOnly = isViewerRole();
    const formAvailable = !viewerOnly && !isSealed && Boolean(project);
    const formExpanded = formAvailable && (
      state.urlFormExpanded !== null
        ? Boolean(state.urlFormExpanded)
        : defaultUrlFormExpanded(project, target)
    );
    dom.urlToggleBtn.hidden = !formAvailable;
    dom.urlToggleBtn.setAttribute('aria-expanded', String(formExpanded));
    dom.urlForm.hidden = !formExpanded;
    dom.urlSaveBtn.disabled = !formAvailable || state.savingUrl;
    // Keep the typed override only. The built-in path is same-origin and
    // isSafeHttpUrl would reject it if the operator saved it back.
    const explicitUrl = isSafeHttpUrl(project?.preview?.url);
    if (document.activeElement !== dom.urlInput) {
      dom.urlInput.value = explicitUrl || '';
    }

    const needsToken = Boolean(
      target.url && target.builtin && target.separateOrigin && state.previewAuthRequired && !getLivePreviewToken(projectId)
    );

    if (target.url && target.builtin) {
      dom.modePill.hidden = false;
      dom.modePill.textContent = 'Built-in preview';
      dom.modePill.dataset.mode = target.separateOrigin ? 'builtin' : 'builtin-sandboxed';
      dom.modePill.title = target.separateOrigin
        ? 'Served from the isolated built-in preview server'
        : 'Served in a sandboxed same-origin built-in preview (scripts disabled)';
    } else if (target.url) {
      dom.modePill.hidden = false;
      dom.modePill.textContent = 'Custom preview';
      dom.modePill.dataset.mode = 'custom';
      dom.modePill.title = 'Custom external preview URL';
    } else {
      dom.modePill.hidden = true;
      dom.modePill.dataset.mode = 'none';
      dom.modePill.title = '';
    }

    // External link is shown ONLY for cross-origin/separate-origin safe URLs
    // (once a required token is live) so same-origin agent HTML never opens
    // top-level with operator cookies.
    const safeExternalHref = (!isSealed && target.url && target.allowPopout && !needsToken && isCrossOriginUrl(target.url))
      ? isSafeHttpUrl(target.url)
      : null;
    if (safeExternalHref) {
      dom.externalLink.hidden = false;
      dom.externalLink.href = safeExternalHref;
      dom.externalLink.title = 'Open ' + stripTokenFromUrl(safeExternalHref) + ' in a new tab';
    } else {
      dom.externalLink.hidden = true;
      dom.externalLink.removeAttribute('href');
      dom.externalLink.title = '';
    }

    dom.metaRow.hidden = dom.modePill.hidden && dom.externalLink.hidden && dom.urlToggleBtn.hidden;

    dom.reloadBtn.disabled = !target.url;
    const popoutState = popoutButtonState(target);
    dom.popoutBtn.disabled = popoutState.disabled;
    dom.popoutBtn.title = popoutState.title;

    const sandbox = frameSandbox(target);
    if (dom.iframe.getAttribute('sandbox') !== sandbox) {
      dom.iframe.setAttribute('sandbox', sandbox);
    }

    if (target.url) {
      dom.frameWrap.hidden = false;
      dom.empty.hidden = true;
      if (needsToken) {
        clearTokenRefreshTimer();
        // Clear any previous project's document immediately so Project A never
        // sticks or flashes while Project B fetches its preview token.
        clearIframe();
        if (!state.statusText) setStatus(statusLabel(target), false);
        const reqSeq = state.switchSeq;
        void ensurePreviewToken(projectId).then((token) => {
          if (!state.open || reqSeq !== state.switchSeq || (state.projectId || activeProjectId()) !== projectId) return;
          if ((token && getLivePreviewToken(projectId)) || !state.previewAuthRequired) {
            render();
            return;
          }
          setStatus('Preview authentication token unavailable.', true);
        });
      } else {
        if (target.builtin && target.separateOrigin && state.previewAuthRequired) {
          const entry = state.previewTokens.get(projectId);
          scheduleTokenRefresh(projectId, entry?.expiresAtMs || 0);
        } else {
          clearTokenRefreshTimer();
        }
        if (state.loadedUrl !== target.url) {
          state.loadedUrl = target.url;
          dom.iframe.src = target.url;
        }
        if (!state.statusText) setStatus(statusLabel(target), false);
      }
    } else {
      clearTokenRefreshTimer();
      dom.frameWrap.hidden = true;
      dom.empty.hidden = false;
      clearIframe();
      if (isSealed) {
        dom.empty.replaceChildren(
          el('strong', '', 'No preview for sealed chat'),
          el('span', '', 'This is a sealed conversation with no project workspace preview.'),
        );
        if (!state.statusText) setStatus('No workspace preview', false);
      } else if (!project) {
        dom.empty.replaceChildren(
          el('strong', '', 'No project selected'),
          el('span', '', 'Select a project to preview its live app or workspace output.'),
        );
        if (!state.statusText) setStatus('No project', false);
      } else {
        const msgTitle = el('strong', '', 'No web app preview available');
        const hintText = target.entryFile
          ? `Entry file "${target.entryFile}" has no live preview URL yet. Open Custom URL or set preview.port on this project.`
          : 'This project has no live web preview configured. If it is a web app, enter an http(s) preview URL above (for example http://127.0.0.1:4173/).';
        dom.empty.replaceChildren(msgTitle, el('span', '', hintText));
        if (!state.statusText) setStatus(target.entryFile ? `Entry: ${target.entryFile}` : 'No preview', false);
      }
    }
  }

  function ensurePreviewButton(id, className, label, parent, before) {
    let btn = document.getElementById(id);
    if (btn || !parent) return btn;
    btn = el('button', className, label);
    btn.type = 'button';
    btn.id = id;
    btn.setAttribute('data-preview-toggle', '');
    btn.setAttribute('aria-controls', 'project-viewer-pane');
    btn.setAttribute('aria-label', id === 'work-preview' ? 'Preview project' : 'Toggle preview pane');
    if (before && before.parentElement === parent) parent.insertBefore(btn, before);
    else parent.append(btn);
    return btn;
  }

  function workPreviewTarget() {
    const projectId = window.SynapseShellNav?.workFilter?.project || '';
    return { projectId, project: projectId ? findProject(projectId) : null };
  }

  function syncPreviewControls() {
    const header = document.querySelector('.project-header-actions');
    ensurePreviewButton(
      'btn-preview',
      'btn-icon-header',
      'Preview',
      header,
      header?.querySelector('#btn-project-menu'),
    );
    const toolbar = document.querySelector('#work-view .work-toolbar');
    const workBtn = ensurePreviewButton('work-preview', 'work-chip', 'Preview', toolbar, null);
    if (workBtn && toolbar && !workBtn.closest('.work-toolbar')) toolbar.append(workBtn);
    const project = findProject(activeProjectId());
    const hide = !project || project.sealed === true;
    const work = workPreviewTarget();
    const workHidden = Boolean(work.projectId) && (!work.project || work.project.sealed === true);
    for (const btn of document.querySelectorAll('[data-preview-toggle]')) {
      if (btn.id === 'work-preview') {
        // All projects has no single preview target; a selected project re-enables it.
        btn.hidden = workHidden;
        btn.disabled = !work.projectId || workHidden;
        btn.title = !work.projectId
          ? 'Select a project to preview'
          : (workHidden ? '' : `Preview ${work.project?.displayName || work.projectId}`);
        if (workHidden) btn.setAttribute('aria-hidden', 'true');
        else btn.removeAttribute('aria-hidden');
        const active = state.open && !workHidden && Boolean(work.projectId) && state.projectId === work.projectId;
        btn.setAttribute('aria-expanded', String(active));
        btn.setAttribute('aria-pressed', String(active));
        continue;
      }
      btn.hidden = hide;
      btn.disabled = false;
      if (hide) btn.setAttribute('aria-hidden', 'true');
      else btn.removeAttribute('aria-hidden');
      btn.setAttribute('aria-expanded', String(state.open && !hide));
      btn.setAttribute('aria-pressed', String(state.open && !hide));
    }
    for (const btn of document.querySelectorAll('[data-preview-project]')) {
      const pid = btn.dataset.previewProject || '';
      const proj = pid ? findProject(pid) : null;
      const hide = !proj || proj.sealed === true;
      const active = isPreviewing(pid) && !hide;
      btn.setAttribute('aria-pressed', String(active));
      btn.setAttribute('aria-expanded', String(active));
      btn.setAttribute('aria-controls', 'project-viewer-pane');
    }
  }

  function isPreviewing(projectId) {
    return Boolean(state.open && projectId && state.projectId === projectId);
  }

  function toggleProject(projectId) {
    if (!projectId) return;
    if (isPreviewing(projectId)) {
      close();
      return;
    }
    open(projectId);
  }

  function open(projectId) {
    ensurePaneDom();
    const pid = projectId || activeProjectId();
    const project = findProject(pid);
    const target = resolvePreviewTarget(project);
    if (state.projectId !== pid) {
      state.switchSeq += 1;
      clearTokenRefreshTimer();
      clearAutoRefreshTimer();
      clearIframe();
    }
    state.projectId = pid;
    state.autoRefresh = target.autoRefreshOnCommit;
    state.urlFormExpanded = null;
    state.open = true;
    state.statusText = '';
    syncPaneDock();
    render();
    if (target.url) {
      postBroadcast(pid, { type: 'viewer:open', url: target.url, preset: state.preset });
    }
  }

  function isDockedInWork() {
    return state.dom?.split?.id === 'work-viewer-split';
  }

  function isFocusableVisible(el) {
    if (!el || el.hidden || el.disabled) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    }
    return true;
  }

  function close(opts) {
    const restoreFocus = opts?.restoreFocus !== false;
    const closingProjectId = state.projectId;
    state.open = false;
    state.statusText = '';
    clearTokenRefreshTimer();
    clearAutoRefreshTimer();
    clearIframe();
    render();
    if (!restoreFocus) return;
    const view = document.body?.dataset?.view || window.SynapseShellNav?.current;
    if (view === 'work') {
      const workBtn = document.getElementById('work-preview');
      if (isFocusableVisible(workBtn)) {
        workBtn.focus();
        return;
      }
      if (closingProjectId) {
        const cardBtn = [...document.querySelectorAll('[data-preview-project]')]
          .find(el => el.dataset.previewProject === closingProjectId && isFocusableVisible(el));
        if (cardBtn) {
          cardBtn.focus();
          return;
        }
      }
      for (const fallbackId of ['work-project-filter', 'nav-tab-work']) {
        const fallback = document.getElementById(fallbackId);
        if (isFocusableVisible(fallback)) {
          fallback.focus();
          return;
        }
      }
      return;
    }
    const btn = document.getElementById('btn-preview');
    if (btn && !btn.hidden) btn.focus();
  }

  function toggle() {
    if (state.open) close();
    else open(activeProjectId());
  }

  function reloadPreview() {
    const projectId = state.projectId || activeProjectId();
    const project = findProject(projectId);
    const target = resolvePreviewTarget(project);
    if (!target.url || !state.dom?.iframe) return;
    const reqSeq = state.switchSeq;
    const wasOpen = state.open;
    if (target.builtin && target.separateOrigin && state.previewAuthRequired && !getLivePreviewToken(projectId)) {
      void ensurePreviewToken(projectId).then((token) => {
        if ((wasOpen && !state.open) || !state.dom?.iframe || reqSeq !== state.switchSeq || (state.projectId || activeProjectId()) !== projectId) return;
        if (state.previewAuthRequired && (!token || !getLivePreviewToken(projectId))) {
          setStatus('Preview authentication token unavailable.', true);
          return;
        }
        const freshTarget = resolvePreviewTarget(findProject(projectId));
        if (!freshTarget.url) return;
        state.loadedUrl = freshTarget.url;
        state.dom.iframe.src = 'about:blank';
        if (state.open && freshTarget.builtin && freshTarget.separateOrigin && state.previewAuthRequired) {
          scheduleTokenRefresh(projectId, state.previewTokens.get(projectId)?.expiresAtMs || 0);
        }
        requestAnimationFrame(() => {
          if (state.dom?.iframe && !(wasOpen && !state.open) && reqSeq === state.switchSeq && (state.projectId || activeProjectId()) === projectId) {
            state.dom.iframe.src = freshTarget.url;
          }
        });
        setStatus('Reloaded ' + statusLabel(freshTarget), false);
        postBroadcast(projectId, { type: 'viewer:reload', url: freshTarget.url });
      });
      return;
    }
    state.loadedUrl = target.url;
    state.dom.iframe.src = 'about:blank';
    requestAnimationFrame(() => {
      if (state.dom?.iframe && !(wasOpen && !state.open) && reqSeq === state.switchSeq && (state.projectId || activeProjectId()) === projectId) {
        state.dom.iframe.src = target.url;
      }
    });
    setStatus('Reloaded ' + statusLabel(target), false);
    postBroadcast(projectId, { type: 'viewer:reload', url: target.url });
  }

  async function popOutPreview() {
    const projectId = state.projectId || activeProjectId();
    const project = findProject(projectId);
    let target = resolvePreviewTarget(project);
    if (!target.url) {
      setStatus('Configure a valid http(s) preview URL before popping out.', true);
      return;
    }
    if (target.builtin && !isCrossOriginUrl(target.url)) {
      setStatus('Pop-out is unavailable for the same-origin built-in preview.', true);
      return;
    }
    if (!target.allowPopout) {
      setStatus('Pop-out is disabled for this project.', true);
      return;
    }

    const title = (project?.displayName || projectId || 'Preview') + ' Preview';
    const needsToken = Boolean(
      target.builtin && target.separateOrigin && state.previewAuthRequired && !getLivePreviewToken(projectId)
    );
    const hasDesktop = Boolean(window.synapseDesktop && typeof window.synapseDesktop.openViewer === 'function');

    if (hasDesktop) {
      if (needsToken) {
        const token = await ensurePreviewToken(projectId);
        if (state.previewAuthRequired && (!token || !getLivePreviewToken(projectId))) {
          setStatus('Preview authentication token unavailable.', true);
          return;
        }
        target = resolvePreviewTarget(findProject(projectId));
        if (!target.url) {
          setStatus('Preview authentication token unavailable.', true);
          return;
        }
      }
      try {
        const res = await window.synapseDesktop.openViewer({ projectId, url: target.url, title });
        if (!res || !res.ok) {
          setStatus('Desktop pop-out refused (' + (res?.error || 'denied') + ').', true);
          return;
        }
        setStatus('Opened desktop pop-out window.', false);
      } catch {
        setStatus('Desktop pop-out failed.', true);
      }
      return;
    }

    const winName = 'synapse-viewer-' + projectId;

    const navigatePopoutWindow = (win, rawUrl) => {
      const safeUrl = isSafeHttpUrl(rawUrl);
      if (!safeUrl) {
        try { win?.close?.(); } catch { /* ignore */ }
        setStatus('Preview authentication token unavailable.', true);
        return false;
      }
      if (!win || win.closed) {
        setBlockedPopupStatus(safeUrl);
        return false;
      }
      try { win.opener = null; } catch { /* ignore */ }
      try {
        if (win.location) win.location.href = safeUrl;
      } catch {
        try { win.close?.(); } catch { /* ignore */ }
        setBlockedPopupStatus(safeUrl);
        return false;
      }
      postBroadcast(projectId, { type: 'viewer:popout', url: safeUrl, title, preset: state.preset });
      setStatus('Opened pop-out tab (' + winName + ').', false);
      return true;
    };

    // Open a named blank tab synchronously inside the click gesture without
    // noopener/noreferrer (per WHATWG HTML 7.2.2 those features force window.open
    // to return null in Chromium), then sever win.opener before navigating.
    const win = window.open('', winName);

    // When a separate-origin auth token must be fetched asynchronously, finish
    // minting /preview-token before navigating the pre-opened blank tab.
    if (needsToken) {
      const token = await ensurePreviewToken(projectId);
      if (state.previewAuthRequired && (!token || !getLivePreviewToken(projectId))) {
        try { win?.close?.(); } catch { /* ignore */ }
        setStatus('Preview authentication token unavailable.', true);
        return;
      }
      const freshTarget = resolvePreviewTarget(findProject(projectId));
      if (!freshTarget.url || !isSafeHttpUrl(freshTarget.url)) {
        try { win?.close?.(); } catch { /* ignore */ }
        setStatus('Preview authentication token unavailable.', true);
        return;
      }
      navigatePopoutWindow(win, freshTarget.url);
      return;
    }

    // URL is already ready (external URL, no-auth separate-origin, or live cached token):
    // navigate the synchronously opened blank tab before any await.
    navigatePopoutWindow(win, target.url);
  }

  async function savePreviewUrl() {
    if (isViewerRole() || state.savingUrl) return;
    const projectId = state.projectId || activeProjectId();
    const raw = state.dom?.urlInput?.value ?? '';
    const trimmed = raw.trim();
    const safeUrl = trimmed === '' ? null : isSafeHttpUrl(trimmed);
    if (trimmed !== '' && !safeUrl) {
      setStatus('Preview URL must be http(s) without credentials.', true);
      return;
    }
    const existing = findProject(projectId)?.preview || {};
    const reqSeq = state.switchSeq;
    state.savingUrl = true;
    render();
    try {
      const res = await authFetch('/api/projects/' + encodeURIComponent(projectId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preview: {
            url: safeUrl,
            port: existing.port ?? null,
            entryFile: existing.entryFile ?? null,
            autoOpen: Boolean(existing.autoOpen),
            autoRefreshOnCommit: existing.autoRefreshOnCommit !== false,
            allowPopout: existing.allowPopout !== false,
            viewportPresets: Array.isArray(existing.viewportPresets) ? existing.viewportPresets : DEFAULT_PRESETS,
          },
        }),
      });
      const body = await res.json().catch(() => ({}));
      const isCurrent = reqSeq === state.switchSeq && (state.projectId || activeProjectId()) === projectId;
      if (!res.ok) {
        if (isCurrent) setStatus(body.error || ('Save failed (' + res.status + ').'), true);
        return;
      }
      if (Array.isArray(window.SynapseInput?.projects)) {
        window.SynapseInput.projects = window.SynapseInput.projects.map(p =>
          p && p.id === projectId ? { ...p, preview: body.preview ?? null } : p);
      }
      if (safeUrl && typeof window.synapseDesktop?.refreshPreviewOrigins === 'function') {
        try {
          await window.synapseDesktop.refreshPreviewOrigins();
        } catch {
          // Keep UI responsive; Electron main guard continues to fail closed.
        }
      }
      const isCurrentAfterRefresh = reqSeq === state.switchSeq && (state.projectId || activeProjectId()) === projectId;
      if (isCurrentAfterRefresh) {
        state.loadedUrl = '';
        state.urlFormExpanded = safeUrl ? true : null;
        setStatus(safeUrl ? 'Saved ' + safeUrl : 'Preview URL cleared.', false);
      }
      if (safeUrl) postBroadcast(projectId, { type: 'viewer:open', url: safeUrl, preset: state.preset });
    } catch {
      if (reqSeq === state.switchSeq && (state.projectId || activeProjectId()) === projectId) {
        setStatus('Failed to save preview URL.', true);
      }
    } finally {
      state.savingUrl = false;
      render();
    }
  }

  function onProjectChanged(projectId) {
    const pid = projectId || activeProjectId();
    if (isDockedInWork()) {
      const workProject = window.SynapseShellNav?.workFilter?.project || '';
      if (pid !== workProject) {
        syncPreviewControls();
        return;
      }
    }
    const switchingProject = pid !== state.projectId;
    state.projectId = pid;
    const project = findProject(pid);
    const target = resolvePreviewTarget(project);
    if (switchingProject) {
      state.switchSeq += 1;
      clearTokenRefreshTimer();
      clearAutoRefreshTimer();
      clearIframe();
      state.urlFormExpanded = null;
      state.autoRefresh = target.autoRefreshOnCommit;
    } else {
      state.loadedUrl = '';
    }
    state.statusText = '';
    if (project && !project.sealed && target.autoOpen && target.url) {
      state.open = true;
    } else if (project?.sealed) {
      state.open = false;
      clearTokenRefreshTimer();
      clearAutoRefreshTimer();
    }
    render();
  }

  function onProjectUpdated(detail) {
    if (!detail || !detail.projectId) return;
    const currentId = state.projectId || activeProjectId();
    if (detail.projectId !== currentId) return;
    state.statusText = '';
    if (state.open && detail.preview !== undefined) {
      clearAutoRefreshTimer();
      const hasNewPreview = Boolean(
        isSafeHttpUrl(detail.preview?.url)
        || (Number.isInteger(detail.preview?.port) && detail.preview.port >= 1 && detail.preview.port <= 65535),
      );
      if (hasNewPreview && typeof window.synapseDesktop?.refreshPreviewOrigins === 'function') {
        if (state.savingUrl) return;
        const reqSeq = state.switchSeq;
        const pid = detail.projectId;
        void Promise.resolve(window.synapseDesktop.refreshPreviewOrigins()).catch(() => {}).then(() => {
          if (!state.open || reqSeq !== state.switchSeq || (state.projectId || activeProjectId()) !== pid) return;
          state.loadedUrl = '';
          render();
        });
        return;
      }
      state.loadedUrl = '';
      render();
    } else if (state.open && state.autoRefresh) {
      scheduleAutoRefresh(detail.projectId);
    } else {
      syncPreviewControls();
    }
  }

  function onWorkScopeChanged() {
    if (state.open && isDockedInWork()) {
      const workProject = window.SynapseShellNav?.workFilter?.project || '';
      if (workProject) {
        if (state.projectId !== workProject) onProjectChanged(workProject);
        else syncPreviewControls();
      } else {
        close({ restoreFocus: false });
      }
      return;
    }
    syncPreviewControls();
  }

  function onViewChanged(view) {
    // Never show Project A's chat beside Project B's preview when leaving Work.
    // Clear the iframe BEFORE reparenting so moving it into #chat-viewer-split
    // does not trigger a wasted/aborted reload of Project B's preview.
    if (view === 'projects' && state.open) {
      const activeId = activeProjectId();
      if (activeId && state.projectId && state.projectId !== activeId) {
        clearIframe();
        syncPaneDock(view);
        onProjectChanged(activeId);
        return;
      }
    }
    syncPaneDock(view);
    syncPreviewControls();
  }

  function init() {
    clearTokenRefreshTimer();
    clearAutoRefreshTimer();
    state.previewTokens.clear();
    state.serverInfoPromise = null;
    state.lastFailureRediscoverAt = 0;
    ensurePaneDom();
    syncPaneDock();
    syncPreviewControls();
    void fetchPreviewServerInfo();
    document.addEventListener('click', event => {
      const btn = event.target.closest && event.target.closest('[data-preview-toggle]');
      if (!btn || btn.hidden || btn.disabled) return;
      if (btn.closest('#work-view') || btn.id === 'work-preview') {
        const pid = window.SynapseShellNav?.workFilter?.project || '';
        if (!pid) return;
        toggleProject(pid);
        return;
      }
      toggle();
    });
    window.addEventListener('synapse:work-scope-changed', () => onWorkScopeChanged());
    window.addEventListener('synapse:view-changed', event => {
      onViewChanged(event?.detail?.view || null);
    });
    window.addEventListener('synapse:project-changed', event => {
      onProjectChanged(event?.detail?.projectId || null);
    });
    window.addEventListener('synapse:project-updated', event => {
      onProjectUpdated(event?.detail || null);
    });
    window.addEventListener('synapse:task-completed-preview', event => {
      const pid = event?.detail?.projectId;
      if (state.open && state.autoRefresh && pid && pid === (state.projectId || activeProjectId())) {
        scheduleAutoRefresh(pid);
      }
    });
  }

  window.SynapseViewer = {
    init,
    open,
    close,
    toggle,
    toggleProject,
    isPreviewing,
    syncControls: syncPreviewControls,
    reload: reloadPreview,
    popOut: popOutPreview,
    resolvePreviewTarget,
    popoutButtonState,
    isSafeHttpUrl,
  };
})();
