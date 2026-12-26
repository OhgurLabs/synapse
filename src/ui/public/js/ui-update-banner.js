/**
 * @module ui-update-banner.js
 * @domain Stale-UI Detection & Reload Banner
 * @description Compares the serve-time <meta name="synapse-ui-hash"> anchor
 *   against uiBundleHash values received on WebSocket init and /api/health
 *   responses. Never auto-reloads; displays a compact dismissible floating
 *   banner outside #system-column Activity with per-hash in-memory dismissal
 *   and a 30-second sessionStorage reload-loop breaker.
 *
 * Built strictly with createElement / textContent so server-supplied values
 * can never inject markup.
 *
 * @namespace window.SynapseUiUpdateBanner
 * @exports {
 *   init(): void,
 *   checkUiBundleHash(incomingHash: string | null | undefined): boolean
 * }
 * @init init() — call in Phase 1 of main.js after DOMContentLoaded
 */
(function () {
  'use strict';

  const BANNER_ID = 'ui-update-banner';
  const STORAGE_KEY = 'synapse_ui_reload_guard';
  const RELOAD_LOOP_WINDOW_MS = 30_000;
  const UPDATE_MESSAGE = 'Synapse UI updated';
  const HARD_REFRESH_HINT = 'Cached bundle mismatch — hard refresh (Ctrl+Shift+R)';

  let loadedHash = '';
  let dismissedHash = null;
  let renderedHash = null;
  let renderedLoopBlocked = false;

  function normalizeHash(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function readMetaHash() {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
      return '';
    }
    const meta = document.querySelector('meta[name="synapse-ui-hash"]');
    const content = meta && typeof meta.getAttribute === 'function' ? meta.getAttribute('content') : '';
    return normalizeHash(content);
  }

  function readReloadGuard() {
    try {
      if (typeof sessionStorage === 'undefined' || typeof sessionStorage.getItem !== 'function') {
        return null;
      }
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.targetHash !== 'string' ||
        typeof parsed.ts !== 'number' ||
        !Number.isFinite(parsed.ts)
      ) {
        return null;
      }
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function writeReloadGuard(targetHash) {
    try {
      if (typeof sessionStorage === 'undefined' || typeof sessionStorage.setItem !== 'function') {
        return;
      }
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
        targetHash,
        ts: Date.now(),
      }));
    } catch (_) {
      // sessionStorage unavailable (private browsing / quota / sandbox) — fail soft
    }
  }

  function clearReloadGuardIfMatches(hash) {
    if (!hash) return;
    const guard = readReloadGuard();
    if (!guard || guard.targetHash !== hash) return;
    try {
      if (typeof sessionStorage !== 'undefined' && typeof sessionStorage.removeItem === 'function') {
        sessionStorage.removeItem(STORAGE_KEY);
      }
    } catch (_) {
      // Ignore storage cleanup errors
    }
  }

  function isReloadLoop(targetHash) {
    const guard = readReloadGuard();
    if (!guard || guard.targetHash !== targetHash) return false;
    const elapsed = Date.now() - guard.ts;
    return elapsed >= 0 && elapsed < RELOAD_LOOP_WINDOW_MS;
  }

  function removeBanner() {
    if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      const existing = document.getElementById(BANNER_ID);
      if (existing && typeof existing.remove === 'function') existing.remove();
    }
    renderedHash = null;
    renderedLoopBlocked = false;
  }

  function renderBanner(targetHash, loopBlocked) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return;
    }
    const existing = typeof document.getElementById === 'function'
      ? document.getElementById(BANNER_ID)
      : null;

    if (existing && renderedHash === targetHash && renderedLoopBlocked === loopBlocked) {
      return;
    }

    let banner = existing;
    if (!banner) {
      banner = document.createElement('div');
      banner.id = BANNER_ID;
      banner.className = 'ui-update-banner';
      banner.setAttribute('role', 'status');
      banner.setAttribute('aria-live', 'polite');
      const host = document.body || document.documentElement;
      if (host && typeof host.appendChild === 'function') {
        host.appendChild(banner);
      }
    }

    banner.setAttribute('data-target-hash', targetHash);
    banner.setAttribute('data-loop-blocked', loopBlocked ? 'true' : 'false');

    const textEl = document.createElement('span');
    textEl.className = 'ui-update-banner-text';
    textEl.textContent = UPDATE_MESSAGE;

    const actionsEl = document.createElement('div');
    actionsEl.className = 'ui-update-banner-actions';

    if (loopBlocked) {
      const hintEl = document.createElement('span');
      hintEl.className = 'ui-update-banner-hint';
      hintEl.setAttribute('role', 'alert');
      hintEl.textContent = HARD_REFRESH_HINT;
      actionsEl.appendChild(hintEl);
    } else {
      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.className = 'ui-update-banner-reload';
      reloadBtn.textContent = 'Reload';
      reloadBtn.setAttribute('aria-label', 'Reload to apply updated Synapse UI');
      reloadBtn.addEventListener('click', function () {
        writeReloadGuard(targetHash);
        if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
          window.location.reload();
        }
      });
      actionsEl.appendChild(reloadBtn);
    }

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'ui-update-banner-dismiss';
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.setAttribute('aria-label', 'Dismiss UI update notice');
    dismissBtn.addEventListener('click', function () {
      dismissedHash = targetHash;
      removeBanner();
    });
    actionsEl.appendChild(dismissBtn);

    if (typeof banner.replaceChildren === 'function') {
      banner.replaceChildren(textEl, actionsEl);
    } else {
      while (banner.firstChild) banner.removeChild(banner.firstChild);
      banner.appendChild(textEl);
      banner.appendChild(actionsEl);
    }

    renderedHash = targetHash;
    renderedLoopBlocked = loopBlocked;
  }

  function init() {
    loadedHash = readMetaHash();
    dismissedHash = null;
    renderedHash = null;
    renderedLoopBlocked = false;
    if (loadedHash) {
      clearReloadGuardIfMatches(loadedHash);
    }
  }

  function checkUiBundleHash(incomingHash) {
    const incoming = normalizeHash(incomingHash);
    if (!incoming || !loadedHash || incoming === loadedHash) {
      if (incoming && loadedHash && incoming === loadedHash) {
        clearReloadGuardIfMatches(loadedHash);
      }
      removeBanner();
      return false;
    }

    if (dismissedHash === incoming) {
      removeBanner();
      return false;
    }

    const loopBlocked = isReloadLoop(incoming);
    renderBanner(incoming, loopBlocked);
    return true;
  }

  if (typeof window !== 'undefined') {
    window.SynapseUiUpdateBanner = {
      init,
      checkUiBundleHash,
    };
  }
})();
