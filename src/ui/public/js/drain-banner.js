/**
 * Drain banner. Built with createElement / textContent only — never innerHTML —
 * so a drain reason cannot inject markup.
 */

function bannerText(msg) {
  const base = 'Synapse is draining. Scheduled work, strategist ticks, and campaign or milestone decomposition are paused. Executions and loop runs already running will finish. Chat, API, and MCP can still start work.';
  const reason = typeof msg?.reason === 'string'
    ? msg.reason.replace(/[\u0000-\u001f]+/g, ' ').trim()
    : '';
  return reason ? `${base} Reason: ${reason}` : base;
}

let offsetObserver = null;
let resizeBound = false;

function syncOffset(banner) {
  const height = Math.ceil(banner.getBoundingClientRect().height);
  document.documentElement.style.setProperty('--drain-banner-height', `${Math.max(height, 0)}px`);
}

function watchOffset(banner) {
  syncOffset(banner);
  if (typeof ResizeObserver === 'function') {
    if (!offsetObserver) {
      offsetObserver = new ResizeObserver(() => {
        const live = document.getElementById('drain-banner');
        if (live) syncOffset(live);
      });
    }
    offsetObserver.observe(banner);
    return;
  }
  if (!resizeBound) {
    resizeBound = true;
    window.addEventListener('resize', () => {
      const live = document.getElementById('drain-banner');
      if (live) syncOffset(live);
    });
  }
}

function clearOffset() {
  offsetObserver?.disconnect();
  document.documentElement.classList.remove('synapse-draining');
  document.documentElement.style.removeProperty('--drain-banner-height');
}

export function renderDrainBanner(msg) {
  const draining = msg?.draining === true;
  const existing = document.getElementById('drain-banner');
  if (!draining) {
    existing?.remove();
    clearOffset();
    return;
  }

  let banner = existing;
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'drain-banner';
    banner.className = 'drain-banner';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');

    const text = document.createElement('p');
    text.className = 'drain-banner-text';

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'drain-banner-dismiss';
    dismiss.textContent = 'Dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss drain notice');
    dismiss.addEventListener('click', () => {
      banner.remove();
      clearOffset();
    });

    banner.append(text, dismiss);
    (document.body || document.documentElement).prepend(banner);
  }

  const text = banner.querySelector('.drain-banner-text');
  if (text) text.textContent = bannerText(msg);
  document.documentElement.classList.add('synapse-draining');
  watchOffset(banner);
}
