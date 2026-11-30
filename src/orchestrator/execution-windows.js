import { join } from 'node:path';
import { AtomicJsonStore, controlPlaneError, own, requireRecord } from './atomic-json-store.js';

export const WINDOW_MODES = ['always', 'custom', 'provider_offpeak', 'both'];
const HOUR = 3_600_000;
const MINUTE = 60_000;
const TWO_HOURS = 2 * HOUR;
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const formatters = new Map();
const nextOpenings = new Map();
const timePattern = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
const invalid = message => controlPlaneError(400, 'INVALID_EXECUTION_WINDOW', message);
const projectDefault = { mode: 'always', timezone: 'UTC', windows: [], applyToChat: false, overrideUntil: null, sleepUntil: null };
const providerDefault = { enabled: false, timezone: 'UTC', windows: [], peakMultiplier: 0.5, overrideUntil: null };

function formatter(timezone) {
  if (typeof timezone !== 'string' || /^[+-]/.test(timezone)) throw invalid('An IANA timezone is required');
  if (!formatters.has(timezone)) {
    try {
      formatters.set(timezone, new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }));
    } catch { throw invalid('Invalid IANA timezone'); }
  }
  return formatters.get(timezone);
}

function wallClock(timezone, at) {
  const parts = formatter(timezone).formatToParts(at);
  const get = type => parts.find(part => part.type === type).value;
  return [weekdays.indexOf(get('weekday')), get('hour') + ':' + get('minute')];
}

export function inExecutionWindow({ timezone, windows }, at = Date.now()) {
  if (!windows.length) return false;
  const [day, time] = wallClock(timezone, at);
  return windows.some(({ days, start, end }) => start < end
    ? days.includes(day) && time >= start && time < end
    : (days.includes(day) && time >= start) || (days.includes((day + 6) % 7) && time < end));
}

// Iterate real instants so gaps and repeated civil times follow the timezone
// database. A weekly opening skipped by a DST jump can occur the following week.
function nextOpening(schedule, now) {
  const { timezone, windows } = schedule;
  if (!windows.length) return null;
  const first = Math.ceil(now / MINUTE) * MINUTE;
  const key = JSON.stringify([timezone, windows, first]);
  if (nextOpenings.has(key)) return nextOpenings.get(key);
  let result = null;
  for (let at = first; at <= first + 8 * 24 * HOUR; at += MINUTE) {
    if (inExecutionWindow(schedule, at)) {
      result = new Date(at).toISOString();
      break;
    }
  }
  if (nextOpenings.size >= 512) nextOpenings.delete(nextOpenings.keys().next().value);
  nextOpenings.set(key, result);
  return result;
}

function validateSchedule(value, defaults, previous) {
  const result = { ...previous };
  for (const key of Object.keys(defaults)) {
    if (Object.hasOwn(value, key)) result[key] = value[key];
  }
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(defaults, key)) throw invalid('Unknown schedule field: ' + key);
  }
  formatter(result.timezone);
  if (!Array.isArray(result.windows) || result.windows.length > 50) throw invalid('Provide up to 50 execution windows');
  result.windows = result.windows.map(window => {
    requireRecord(window);
    const { days, start, end } = window;
    if (!Array.isArray(days) || !days.length || days.some(day => !Number.isInteger(day) || day < 0 || day > 6) ||
        typeof start !== 'string' || typeof end !== 'string' ||
        !timePattern.test(start) || !timePattern.test(end) || start === end) {
      throw invalid('Each window requires days 0–6 and distinct HH:mm start and end times');
    }
    return { days: [...new Set(days)].sort(), start, end };
  });
  for (const field of ['overrideUntil', 'sleepUntil']) {
    if (dateIsInvalid(result[field])) throw invalid(field + ' must be an ISO timestamp or null');
    if (result[field]) result[field] = new Date(result[field]).toISOString();
  }
  return result;
}

function dateIsInvalid(value) {
  return value !== undefined && value !== null &&
    (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value)));
}

export function providerId(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._:/@+-]{0,127}$/.test(value)) {
    throw controlPlaneError(400, 'INVALID_PROVIDER', 'Invalid provider or quota bucket ID');
  }
  return value;
}

export class ExecutionWindows {
  constructor(baseDir) {
    this.store = new AtomicJsonStore(join(baseDir, 'execution-windows.json'), { projects: {}, providers: {} });
  }

  project(id) { return structuredClone(own(this.store.value.projects, id) || projectDefault); }
  provider(id) {
    return structuredClone(own(this.store.value.providers, id) ||
      own(this.store.value.providers, id?.split(':')[0]) || providerDefault);
  }
  providers() { return structuredClone(this.store.value.providers); }

  setProject(id, value) {
    const config = validateSchedule(requireRecord(value), projectDefault, this.project(id));
    if (!WINDOW_MODES.includes(config.mode) || typeof config.applyToChat !== 'boolean') throw invalid('Invalid project window mode or applyToChat flag');
    return this.store.transact(state => {
      Object.defineProperty(state.projects, id, { value: config, enumerable: true, configurable: true, writable: true });
      return config;
    });
  }

  setProviders(values) {
    requireRecord(values);
    return this.store.transact(state => {
      for (const [id, value] of Object.entries(values)) {
        providerId(id);
        const config = validateSchedule(requireRecord(value), providerDefault, this.provider(id));
        if (typeof config.enabled !== 'boolean' || !Number.isFinite(config.peakMultiplier) ||
            config.peakMultiplier < 0 || config.peakMultiplier > 1) throw invalid('Invalid provider enabled flag or peak multiplier');
        state.providers[id] = config;
      }
      return state.providers;
    });
  }

  overrideProject(id, action, now = Date.now()) {
    const config = this.project(id);
    if (action === 'clear') return this.setProject(id, { overrideUntil: null, sleepUntil: null });
    if (action === 'wake') return this.setProject(id, { overrideUntil: new Date(now + TWO_HOURS).toISOString(), sleepUntil: null });
    if (action === 'sleep') {
      const providerSchedules = Object.values(this.providers()).filter(window => window.enabled);
      const useProvider = ['provider_offpeak', 'both'].includes(config.mode) && providerSchedules.length > 0;
      const useProject = config.mode !== 'provider_offpeak';
      const open = at => (!useProject || inExecutionWindow(config, at)) &&
        (!useProvider || providerSchedules.some(window => inExecutionWindow(window, at)));
      let wasClosed = !open(now);
      if ((useProject && config.windows.length) || useProvider) {
        const first = Math.floor(now / MINUTE) * MINUTE + MINUTE;
        for (let at = first; at <= first + 8 * 24 * HOUR; at += MINUTE) {
          if (!open(at)) wasClosed = true;
          else if (wasClosed) return this.setProject(id, { overrideUntil: null, sleepUntil: new Date(at).toISOString() });
        }
      }
      throw invalid('Configure a future execution window first');
    }
    throw invalid('Expected wake, sleep, or clear');
  }

  overrideProvider(id, action, now = Date.now()) {
    if (action !== 'allow_peak' && action !== 'clear') throw invalid('Expected allow_peak or clear');
    return this.setProviders({ [providerId(id)]: { overrideUntil: action === 'clear' ? null : new Date(now + TWO_HOURS).toISOString() } })[id];
  }

  providerStatus(provider, now = Date.now(), includeNext = false) {
    const window = this.provider(provider);
    const offPeak = !window.enabled || Date.parse(window.overrideUntil) > now || inExecutionWindow(window, now);
    return { offPeak, multiplier: offPeak ? 1 : window.peakMultiplier,
      nextOffPeakAt: !offPeak && includeNext ? nextOpening(window, now) : null };
  }

  evaluate(projectId, { provider = null, intent = 'autonomous', now = Date.now(), includeNext = false } = {}) {
    const config = this.project(projectId);
    if (intent === 'interactive' && !config.applyToChat) return { allowed: true };
    if (Date.parse(config.overrideUntil) > now) return { allowed: true };
    if (Date.parse(config.sleepUntil) > now) {
      return { allowed: false, code: 'outside_execution_window', nextWakeAt: config.sleepUntil };
    }
    if (['custom', 'both'].includes(config.mode) && !inExecutionWindow(config, now)) {
      return { allowed: false, code: 'outside_execution_window', nextWakeAt: includeNext ? nextOpening(config, now) : null };
    }
    if (provider && ['provider_offpeak', 'both'].includes(config.mode)) {
      const { offPeak, nextOffPeakAt } = this.providerStatus(provider, now, includeNext);
      if (!offPeak) return { allowed: false, code: 'provider_peak_window', nextOffPeakAt };
    }
    return { allowed: true };
  }
}

