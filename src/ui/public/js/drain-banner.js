/**
 * Drain banner. Built with createElement / textContent only — never innerHTML —
 * so a drain reason cannot inject markup.
 */

function parseCount(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  return null;
}

function plural(n, singular, pluralWord) {
  return `${n} ${n === 1 ? singular : pluralWord}`;
}

export function bannerText(msg) {
  const base = 'Synapse is draining. Scheduled work, strategist ticks, and campaign or milestone decomposition are paused. Executions and loop runs already running will finish. Chat, API, and MCP can still start work.';
  const hasExecField = msg != null && Object.prototype.hasOwnProperty.call(msg, 'activeExecutions') && msg.activeExecutions !== undefined;
  const hasLoopField = msg != null && Object.prototype.hasOwnProperty.call(msg, 'activeLoopRuns') && msg.activeLoopRuns !== undefined;
  const execCount = parseCount(msg?.activeExecutions);
  const loopCount = parseCount(msg?.activeLoopRuns);
  const degraded = msg?.degraded === true;

  let statusText = '';
  if (degraded || (hasExecField && execCount === null) || (hasLoopField && loopCount === null)) {
    const known = [];
    if (execCount !== null) known.push(plural(execCount, 'execution', 'executions'));
    if (loopCount !== null) known.push(plural(loopCount, 'loop run', 'loop runs'));
    statusText = known.length > 0
      ? `In-flight status degraded (${known.join(', ')} reported).`
      : 'In-flight counts unavailable (degraded).';
  } else if (execCount !== null && loopCount !== null) {
    const total = execCount + loopCount;
    if (total === 0) {
      statusText = msg?.readyToRestart === true
        ? 'Ready to restart.'
        : '0 in flight (0 executions, 0 loop runs).';
    } else {
      statusText = `${total} in flight (${plural(execCount, 'execution', 'executions')}, ${plural(loopCount, 'loop run', 'loop runs')}).`;
    }
  }

  const reason = typeof msg?.reason === 'string'
    ? msg.reason.replace(/[\u0000-\u001f]+/g, ' ').trim()
    : '';
  return [base, statusText, reason ? `Reason: ${reason}` : ''].filter(Boolean).join(' ');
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
