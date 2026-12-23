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

  const state = {
    open: false,
    projectId: null,
    preset: 'fill',
    autoRefresh: true,
    loadedUrl: '',
    statusText: '',
    statusError: false,
    savingUrl: false,
    channel: null,
    channelProjectId: null,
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

  function resolvePreviewTarget(project) {
    const preview = project && project.preview && typeof project.preview === 'object' ? project.preview : null;
    const entryFile = typeof preview?.entryFile === 'string' && preview.entryFile.trim()
      ? preview.entryFile.trim().replace(/^\/+/, '')
      : '';
    let url = isSafeHttpUrl(preview?.url);
    if (!url && Number.isInteger(preview?.port) && preview.port >= 1 && preview.port <= 65535) {
      const host = window.location.hostname || '127.0.0.1';
      const proto = window.location.protocol === 'https:' ? 'https:' : 'http:';
      const pathPart = entryFile ? '/' + encodeURI(entryFile) : '/';
      url = isSafeHttpUrl(`${proto}//${host}:${preview.port}${pathPart}`);
    }
    const presets = Array.isArray(preview?.viewportPresets) && preview.viewportPresets.length
      ? preview.viewportPresets.filter(p => DEFAULT_PRESETS.includes(p))
      : DEFAULT_PRESETS.slice();
    return {
      url,
      port: preview?.port ?? null,
      entryFile,
      autoOpen: Boolean(preview?.autoOpen),
      autoRefreshOnCommit: preview?.autoRefreshOnCommit !== false,
      allowPopout: preview?.allowPopout !== false,
      presets: presets.length ? presets : DEFAULT_PRESETS.slice(),
    };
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

  function ensurePaneDom() {
    if (state.dom) return state.dom;
    const pane = document.getElementById('project-viewer-pane');
    const resizer = document.getElementById('viewer-resizer');
    const split = document.getElementById('chat-viewer-split');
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
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin allow-popups');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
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
      render();
    });
    popoutBtn.addEventListener('click', () => void popOutPreview());
    closeBtn.addEventListener('click', () => close());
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

  function initResizer(split, resizer, pane) {
    let dragging = false;
    const applyWidth = clientX => {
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
      state.dom.status.textContent = state.statusText;
      state.dom.status.dataset.state = isError ? 'error' : 'info';
    }
  }

  function render() {
    ensureHeaderButton();
    const dom = state.dom;
    if (!dom) return;

    dom.pane.hidden = !state.open;
    dom.resizer.hidden = !state.open;
    const headerBtn = document.getElementById('btn-preview');
    if (headerBtn) {
      headerBtn.setAttribute('aria-expanded', String(state.open));
      headerBtn.setAttribute('aria-pressed', String(state.open));
    }
    if (!state.open) return;

    const projectId = state.projectId || activeProjectId();
    const project = findProject(projectId);
    const target = resolvePreviewTarget(project);
    const projName = project?.displayName || projectId || 'Project';
    dom.title.textContent = `Preview — ${projName}`;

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

    const viewerOnly = isViewerRole();
    dom.urlForm.hidden = viewerOnly;
    dom.urlSaveBtn.disabled = viewerOnly || state.savingUrl;
    if (document.activeElement !== dom.urlInput) {
      dom.urlInput.value = target.url || '';
    }

    dom.reloadBtn.disabled = !target.url;
    dom.popoutBtn.disabled = !target.url || !target.allowPopout;

    if (target.url) {
      dom.frameWrap.hidden = false;
      dom.empty.hidden = true;
      if (state.loadedUrl !== target.url) {
        state.loadedUrl = target.url;
        dom.iframe.src = target.url;
      }
      if (!state.statusText) setStatus(target.url, false);
    } else {
      dom.frameWrap.hidden = true;
      dom.empty.hidden = false;
      if (state.loadedUrl) {
        state.loadedUrl = '';
        dom.iframe.removeAttribute('src');
      }
      const msgTitle = el('strong', '', 'No preview URL configured');
      const hintText = target.entryFile
        ? `Entry file "${target.entryFile}" has no live preview URL yet. Enter an http(s) URL above or set preview.port on this project.`
        : 'Enter an http(s) preview URL above (for example http://127.0.0.1:4173/) to inspect this project live.';
      dom.empty.replaceChildren(msgTitle, el('span', '', hintText));
      if (!state.statusText) setStatus(target.entryFile ? `Entry: ${target.entryFile}` : 'No target URL', false);
    }
  }

  function ensureHeaderButton() {
    const actions = document.getElementById('project-header-actions');
    if (!actions) return;
    const project = findProject(activeProjectId());
    const existing = actions.querySelector('#btn-preview');
    if (!project || project.sealed) {
      if (existing) existing.remove();
      return;
    }
    if (existing) {
      existing.setAttribute('aria-expanded', String(state.open));
      existing.setAttribute('aria-pressed', String(state.open));
      return;
    }
    const btn = el('button', 'btn-icon-header', 'Preview');
    btn.type = 'button';
    btn.id = 'btn-preview';
    btn.setAttribute('data-close-popover', '');
    btn.setAttribute('aria-label', 'Toggle preview pane');
    btn.setAttribute('aria-controls', 'project-viewer-pane');
    btn.setAttribute('aria-expanded', String(state.open));
    btn.setAttribute('aria-pressed', String(state.open));
    const steerBtn = actions.querySelector('#btn-steer');
    if (steerBtn) actions.insertBefore(btn, steerBtn);
    else actions.append(btn);
  }

  function watchHeaderActions() {
    const actions = document.getElementById('project-header-actions');
    if (!actions || actions.dataset.viewerWatch === '1') return;
    actions.dataset.viewerWatch = '1';
    ensureHeaderButton();
    const observer = new MutationObserver(() => ensureHeaderButton());
    observer.observe(actions, { childList: true });
  }

  function open(projectId) {
    ensurePaneDom();
    const pid = projectId || activeProjectId();
    const project = findProject(pid);
    const target = resolvePreviewTarget(project);
    state.projectId = pid;
    state.autoRefresh = target.autoRefreshOnCommit;
    state.open = true;
    state.statusText = '';
    render();
    if (target.url) {
      postBroadcast(pid, { type: 'viewer:open', url: target.url, preset: state.preset });
    }
  }

  function close() {
    state.open = false;
    state.statusText = '';
    render();
    document.getElementById('btn-preview')?.focus();
  }

  function toggle() {
    if (state.open) close();
    else open(activeProjectId());
  }

  function reloadPreview() {
    const projectId = state.projectId || activeProjectId();
    const target = resolvePreviewTarget(findProject(projectId));
    if (!target.url || !state.dom?.iframe) return;
    state.loadedUrl = target.url;
    state.dom.iframe.src = 'about:blank';
    requestAnimationFrame(() => {
      if (state.dom?.iframe) state.dom.iframe.src = target.url;
    });
    setStatus('Reloaded ' + target.url, false);
    postBroadcast(projectId, { type: 'viewer:reload', url: target.url });
  }

  async function popOutPreview() {
    const projectId = state.projectId || activeProjectId();
    const project = findProject(projectId);
    const target = resolvePreviewTarget(project);
    if (!target.url) {
      setStatus('Configure a valid http(s) preview URL before popping out.', true);
      return;
    }
    if (!target.allowPopout) {
      setStatus('Pop-out is disabled for this project.', true);
      return;
    }
    const title = (project?.displayName || projectId || 'Preview') + ' Preview';
    if (window.synapseDesktop && typeof window.synapseDesktop.openViewer === 'function') {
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
    window.open(target.url, winName, 'noopener,noreferrer');
    postBroadcast(projectId, { type: 'viewer:popout', url: target.url, title, preset: state.preset });
    setStatus('Opened pop-out tab (' + winName + ').', false);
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
      if (!res.ok) {
        setStatus(body.error || ('Save failed (' + res.status + ').'), true);
        return;
      }
      if (Array.isArray(window.SynapseInput?.projects)) {
        window.SynapseInput.projects = window.SynapseInput.projects.map(p =>
          p && p.id === projectId ? { ...p, preview: body.preview ?? null } : p);
      }
      state.loadedUrl = '';
      setStatus(safeUrl ? 'Saved ' + safeUrl : 'Preview URL cleared.', false);
      if (safeUrl) postBroadcast(projectId, { type: 'viewer:open', url: safeUrl, preset: state.preset });
    } catch {
      setStatus('Failed to save preview URL.', true);
    } finally {
      state.savingUrl = false;
      render();
    }
  }

  function onProjectChanged(projectId) {
    const pid = projectId || activeProjectId();
    state.projectId = pid;
    state.loadedUrl = '';
    state.statusText = '';
    const project = findProject(pid);
    const target = resolvePreviewTarget(project);
    if (project && !project.sealed && target.autoOpen && target.url) {
      state.autoRefresh = target.autoRefreshOnCommit;
      state.open = true;
    } else if (project?.sealed) {
      state.open = false;
    }
    render();
  }

  function onProjectUpdated(detail) {
    if (!detail || !detail.projectId) return;
    const currentId = state.projectId || activeProjectId();
    if (detail.projectId !== currentId) return;
    state.statusText = '';
    if (state.open && detail.preview !== undefined) {
      state.loadedUrl = '';
      render();
    } else if (state.open && state.autoRefresh) {
      reloadPreview();
    } else {
      ensureHeaderButton();
    }
  }

  function init() {
    ensurePaneDom();
    watchHeaderActions();
    document.addEventListener('click', event => {
      if (event.target.closest && event.target.closest('#btn-preview')) {
        toggle();
      }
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
        reloadPreview();
      }
    });
  }

  window.SynapseViewer = {
    init,
    open,
    close,
    toggle,
    reload: reloadPreview,
    popOut: popOutPreview,
    resolvePreviewTarget,
    isSafeHttpUrl,
  };
})();
