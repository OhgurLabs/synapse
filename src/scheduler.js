// Scheduled tasks — cron expressions, intervals, one-shot delayed execution.
// CAS-protected JSON + append-only JSONL events (same pattern as tasks.js, campaigns.js).
// Zero npm dependencies — cron parsing is hand-rolled (standard 5-field subset).

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, renameSync, openSync, closeSync, unlinkSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { randomBytes } from 'crypto';
import { createLogger } from './logger.js';
import config from './config.js';
import { assertSafeProjectId } from './safe-id.js';

const log = createLogger('scheduler');

// The zone every schedule is evaluated and displayed in, unless a schedule
// pins its own. Read at call time (not captured at import) so a settings
// change takes effect without a restart.
export function instanceTimezone() {
  return config.time?.timezone || null;  // null = host zone
}

const MAX_CAS_RETRIES = 3;
const SCHEMA_VERSION = '1';
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_AGE_MS = 30_000;
const LOCK_DEAD_PID_AGE_MS = 2_000;
const LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

const SCHEDULE_STATUSES = ['active', 'paused', 'completed', 'failed'];

// ─── Cron Parser (5-field: min hour dom month dow) ────────────────────
// Supports: *, N, N-M, */N, N/N, comma-separated lists
// Does NOT support: @yearly, @monthly, etc. (use explicit cron instead)

const MAX_DAYS_BY_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function parseCronField(field, min, max) {
  if (typeof field !== 'string' || field.length === 0) return null;
  const parts = field.split(',');
  const values = new Set();

  for (const part of parts) {
    if (part.length === 0) return null;
    if (part === '*') {
      for (let i = min; i <= max; i++) values.add(i);
      continue;
    }

    const stepMatch = part.match(/^(\*|(\d+)-(\d+))\/(\d+)$/);
    if (stepMatch) {
      const step = Number(stepMatch[4]);
      if (!Number.isSafeInteger(step) || step <= 0) return null;
      let start = min, end = max;
      if (stepMatch[2] !== undefined) {
        start = Number(stepMatch[2]);
        end = Number(stepMatch[3]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
        if (start < min || end > max || start > end) return null;
      }
      for (let i = start; i <= end; i += step) values.add(i);
      continue;
    }

    const rangeMatch = part.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]), b = Number(rangeMatch[2]);
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
      if (a < min || b > max || a > b) return null;
      for (let i = a; i <= b; i++) values.add(i);
      continue;
    }

    if (/^\d+$/.test(part)) {
      const num = Number(part);
      if (!Number.isSafeInteger(num) || num < min || num > max) return null;
      values.add(num);
      continue;
    }

    return null;
  }

  return values.size > 0 ? values : null;
}

export function parseCron(expr) {
  if (typeof expr !== 'string') return null;
  const trimmed = expr.trim();
  if (!trimmed) return null;
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return null;

  const minutes  = parseCronField(fields[0], 0, 59);
  const hours    = parseCronField(fields[1], 0, 23);
  const doms     = parseCronField(fields[2], 1, 31);
  const months   = parseCronField(fields[3], 1, 12);
  const dows     = parseCronField(fields[4], 0, 6); // 0 = Sunday

  if (!minutes || !hours || !doms || !months || !dows) {
    return null;
  }

  // Reject impossible calendar dates (e.g. Feb 30/31, Apr/Jun/Sep/Nov 31) while keeping Feb 29 valid.
  let hasValidCalendarDate = false;
  for (const m of months) {
    const maxDom = MAX_DAYS_BY_MONTH[m];
    for (const d of doms) {
      if (d <= maxDom) {
        hasValidCalendarDate = true;
        break;
      }
    }
    if (hasValidCalendarDate) break;
  }
  if (!hasValidCalendarDate) return null;

  return { minutes, hours, doms, months, dows };
}

// Wall-clock fields for `date` in `tz`. With no timezone specified, use
// the server's local zone. Pass a timezone for schedules tied to local time.
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const UTC_ZONES = new Set(['UTC', 'Etc/UTC', 'GMT']);
const _wallClockPartsFmtCache = new Map();
function wallClockParts(date, tz) {
  if (!tz) {
    return {
      minute: date.getMinutes(), hour: date.getHours(), day: date.getDate(),
      month: date.getMonth() + 1, dow: date.getDay(),
    };
  }
  if (UTC_ZONES.has(tz)) {
    return {
      minute: date.getUTCMinutes(), hour: date.getUTCHours(), day: date.getUTCDate(),
      month: date.getUTCMonth() + 1, dow: date.getUTCDay(),
    };
  }
  let fmt = _wallClockPartsFmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false,
      minute: 'numeric', hour: 'numeric', day: 'numeric', month: 'numeric', weekday: 'short',
    });
    _wallClockPartsFmtCache.set(tz, fmt);
  }
  const parts = fmt.formatToParts(date);
  let minute, hour, day, month, dow;
  for (const p of parts) {
    if (p.type === 'minute') minute = Number(p.value);
    // hour can come back as "24" at midnight in some ICU versions
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'weekday') dow = DOW[p.value];
  }
  return { minute, hour, day, month, dow };
}

function effectiveOffsetMinutes(date, tz) {
  if (!tz) return -date.getTimezoneOffset();
  if (UTC_ZONES.has(tz)) return 0;
  return tzUtcOffsetMinutes(date, tz);
}

// Advance safely across non-matching month/day/hour without ever skipping a
// DST transition or valid wall-clock minute.
function nextCandidateStepMinutes(parsed, candidate, tz, w) {
  const monthMismatch = !parsed.months.has(w.month);
  const needsDaySkip = monthMismatch
    || !parsed.doms.has(w.day)
    || !parsed.dows.has(w.dow);
  const curOffset = needsDaySkip || !parsed.hours.has(w.hour)
    ? effectiveOffsetMinutes(candidate, tz)
    : 0;
  const baseMs = candidate.getTime();

  if (monthMismatch && w.day < 27) {
    const jumpMin = (27 - w.day) * 1440;
    const probe = new Date(baseMs + jumpMin * 60_000);
    if (effectiveOffsetMinutes(probe, tz) === curOffset) {
      const pw = wallClockParts(probe, tz);
      if (pw.month === w.month && pw.day > w.day && pw.day <= 27) {
        return jumpMin;
      }
    }
  }
  if (needsDaySkip) {
    const remDay = (23 - w.hour) * 60 + (60 - w.minute);
    if (remDay > 1) {
      const probe = new Date(baseMs + remDay * 60_000);
      if (effectiveOffsetMinutes(probe, tz) === curOffset) {
        const pw = wallClockParts(probe, tz);
        if (pw.hour === 0 && pw.minute === 0 && (pw.day !== w.day || pw.month !== w.month)) {
          return remDay;
        }
      }
    }
  }
  if (needsDaySkip || !parsed.hours.has(w.hour)) {
    const remHour = 60 - w.minute;
    if (remHour > 1) {
      const probe = new Date(baseMs + remHour * 60_000);
      if (effectiveOffsetMinutes(probe, tz) === curOffset) {
        const pw = wallClockParts(probe, tz);
        if (pw.minute === 0 && pw.hour !== w.hour) {
          return remHour;
        }
      }
    }
  }
  return 1;
}

export function isValidTimezone(tz) {
  if (!tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; }
  catch { return false; }
}

export function cronMatches(parsed, date, tz = null) {
  const w = wallClockParts(date, tz);
  return parsed.minutes.has(w.minute)
    && parsed.hours.has(w.hour)
    && parsed.doms.has(w.day)
    && parsed.months.has(w.month)
    && parsed.dows.has(w.dow);
}

// Calculate the next fire time from `after` date for a parsed cron.
// Skips non-matching days/hours safely (DST-aware) and scans up to 5 years
// so leap-day schedules (e.g. 0 0 29 2 *) resolve their next fire date.
export function nextCronFire(parsed, after, tz = null) {
  if (!parsed || !parsed.minutes?.size || !parsed.hours?.size || !parsed.doms?.size
    || !parsed.months?.size || !parsed.dows?.size) {
    return null;
  }
  const candidate = new Date(after);
  if (Number.isNaN(candidate.getTime())) return null;
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1); // at least 1 minute from now

  const maxIterations = 5 * 366 * 1440; // ~5 years in minutes
  const maxTime = candidate.getTime() + maxIterations * 60_000;
  for (let i = 0; i < maxIterations && candidate.getTime() < maxTime; i++) {
    const w = wallClockParts(candidate, tz);
    if (
      parsed.minutes.has(w.minute)
      && parsed.hours.has(w.hour)
      && parsed.doms.has(w.day)
      && parsed.months.has(w.month)
      && parsed.dows.has(w.dow)
    ) {
      return candidate;
    }
    const step = nextCandidateStepMinutes(parsed, candidate, tz, w);
    candidate.setTime(candidate.getTime() + step * 60_000);
  }
  // Reachable for schedules with no match inside the 5-year horizon (for
  // example Feb 29 crossing a skipped century leap year, or a cron pinned to
  // a date and DST-deleted wall-clock hour).
  return null;
}

// ─── Schedule Command Parser ──────────────────────────────────────────

export function parseScheduleCommand(text) {
  const trimmed = text.trim();
  if (trimmed === '/schedule' || trimmed === '/schedule list') {
    return { command: 'list', args: null };
  }

  const match = trimmed.match(/^\/schedule\s+([\w-]+)(?:\s+(.+))?$/s);
  if (!match) return null;

  const command = match[1].toLowerCase();
  const args = match[2]?.trim() || null;
  const valid = ['create', 'list', 'show', 'pause', 'resume', 'delete', 'trigger'];
  if (!valid.includes(command)) return null;

  return { command, args };
}

// ─── ScheduleManager ──────────────────────────────────────────────────

export class ScheduleManager {
  constructor(stateManager) {
    this.stateManager = stateManager;
  }

  _schedulesPath(projectId) {
    assertSafeProjectId(projectId);
    return join(this.stateManager.projectsDir, projectId, 'schedules.json');
  }

  _eventsPath(projectId) {
    assertSafeProjectId(projectId);
    return join(this.stateManager.projectsDir, projectId, 'schedule-events.jsonl');
  }

  // --- Persistence (CAS-protected) ---

  load(projectId) {
    const path = this._schedulesPath(projectId);
    let raw;
    try {
      raw = readFileSync(path, 'utf-8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { schemaVersion: SCHEMA_VERSION, version: 0, schedules: [] };
      }
      throw err;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.schedules)) {
      throw new Error(`Invalid schedules file format at ${path}`);
    }
    return parsed;
  }

  _save(projectId, data) {
    const path = this._schedulesPath(projectId);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
      renameSync(tmp, path);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* ignore cleanup errors */ }
      throw err;
    }
  }

  _withProjectLock(projectId, fn) {
    const path = this._schedulesPath(projectId);
    const lockPath = `${path}.lock`;
    mkdirSync(dirname(path), { recursive: true });
    const ownerToken = `${process.pid}:${Date.now()}:${randomBytes(8).toString('hex')}`;
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    let fd = null;
    while (fd === null) {
      try {
        fd = openSync(lockPath, 'wx', 0o600);
        try {
          writeFileSync(fd, ownerToken, 'utf8');
        } catch (writeErr) {
          try { closeSync(fd); } catch {}
          fd = null;
          try { unlinkSync(lockPath); } catch {}
          throw writeErr;
        }
      } catch (err) {
        if (err?.code === 'ENOENT') {
          if (Date.now() >= deadline) throw err;
          mkdirSync(dirname(path), { recursive: true });
          continue;
        }
        if (err?.code !== 'EEXIST') throw err;
        try {
          const ageMs = Date.now() - statSync(lockPath).mtimeMs;
          const holderRaw = readFileSync(lockPath, 'utf8').trim();
          const holderPid = Number(holderRaw.split(':')[0]);
          let holderAlive = false;
          if (Number.isInteger(holderPid) && holderPid > 1) {
            try { process.kill(holderPid, 0); holderAlive = true; } catch (e) { holderAlive = e?.code === 'EPERM'; }
          }
          const isStale = !holderAlive && (
            (holderRaw.length > 0 && ageMs > LOCK_DEAD_PID_AGE_MS)
            || ageMs > LOCK_STALE_AGE_MS
          );
          if (isStale) {
            try {
              if (readFileSync(lockPath, 'utf8').trim() === holderRaw) unlinkSync(lockPath);
            } catch {}
            continue;
          }
        } catch {}
        if (Date.now() >= deadline) {
          throw new Error(`Timed out locking schedules for project "${projectId}" (${lockPath})`);
        }
        try {
          Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, 5);
        } catch {
          const waitUntil = Date.now() + 5;
          while (Date.now() < waitUntil) { /* spin fallback */ }
        }
      }
    }
    try {
      return fn();
    } finally {
      try { closeSync(fd); } catch {}
      try {
        if (readFileSync(lockPath, 'utf8') === ownerToken) unlinkSync(lockPath);
      } catch {}
    }
  }

  _withCAS(projectId, mutator) {
    this.stateManager.assertProjectCommittedWritable?.(projectId);
    return this._withProjectLock(projectId, () => {
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        const data = this.load(projectId);
        const oldVersion = Number.isInteger(data.version) ? data.version : 0;
        const result = mutator(data);
        if (result === null) return null; // mutator signaled abort
        data.version = oldVersion + 1;

        // Re-check version inside lock to guard against external non-locking writers.
        const current = this.load(projectId);
        const currentVersion = Number.isInteger(current.version) ? current.version : 0;
        if (currentVersion !== oldVersion) {
          log.warn('CAS conflict, retrying', { projectId, attempt, expected: oldVersion, actual: currentVersion });
          continue;
        }

        this._save(projectId, data);
        return result;
      }
      throw new Error('CAS conflict after max retries');
    });
  }

  _logEvent(projectId, event) {
    const path = this._eventsPath(projectId);
    mkdirSync(join(this.stateManager.projectsDir, projectId), { recursive: true });
    appendFileSync(path, JSON.stringify({ ...event, timestamp: new Date().toISOString() }) + '\n');
  }

  // --- CRUD ---

  createSchedule(projectId, opts) {
    const { title, description, type, cron, intervalMs, delayMs, action, channel, timezone } = opts;

    if (!title) throw new Error('title required');
    if (!type || !['cron', 'interval', 'once'].includes(type)) {
      throw new Error('type must be "cron", "interval", or "once"');
    }
    if (!action) throw new Error('action required');

    // Validate type-specific fields
    if (type === 'cron') {
      if (!cron) throw new Error('cron expression required for type "cron"');
      const parsed = parseCron(cron);
      if (!parsed) throw new Error(`Invalid cron expression: ${cron}`);
      // Reject a bad zone at creation — otherwise every fire silently falls
      // back to server time and the schedule runs at the wrong hour forever.
      if (timezone && !isValidTimezone(timezone)) {
        throw new Error(`Invalid timezone: ${timezone} (expected an IANA name like America/Los_Angeles)`);
      }
    }
    if (type === 'interval') {
      if (!intervalMs || intervalMs < 60000) throw new Error('intervalMs required (minimum 60000ms = 1 min)');
    }
    if (type === 'once') {
      if (!delayMs || delayMs < 1000) throw new Error('delayMs required (minimum 1000ms)');
    }

    const id = 'sched_' + Date.now() + '_' + randomBytes(4).toString('hex');
    const now = new Date().toISOString();

    const schedule = {
      id,
      title,
      description: description || null,
      type,
      status: 'active',
      channel: channel || 'general',
      // Type-specific config
      cron: type === 'cron' ? cron : null,
      // IANA zone the cron is evaluated in. null = server local time, which is
      // the historical behaviour and stays the default so existing schedules
      // are untouched. Setting it is how an operator in a different zone from
      // the server gets the hour they actually meant.
      timezone: type === 'cron' ? (timezone || instanceTimezone()) : null,
      intervalMs: type === 'interval' ? intervalMs : null,
      delayMs: type === 'once' ? delayMs : null,
      // Action: what to do when triggered
      action, // { type: 'message'|'task'|'prompt'|'workflow', content: '...', workflowId? }
      // Execution state
      nextFireAt: null,
      lastFiredAt: null,
      fireCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    // Calculate initial next fire time
    if (type === 'cron') {
      const parsed = parseCron(cron);
      const next = nextCronFire(parsed, new Date(), schedule.timezone);
      schedule.nextFireAt = next ? next.toISOString() : null;
    } else if (type === 'interval') {
      schedule.nextFireAt = new Date(Date.now() + intervalMs).toISOString();
    } else if (type === 'once') {
      schedule.nextFireAt = new Date(Date.now() + delayMs).toISOString();
    }

    const result = this._withCAS(projectId, (data) => {
      data.schedules.push(schedule);
      return schedule;
    });

    this._logEvent(projectId, { event: 'schedule_created', scheduleId: id, type, title });
    log.info('Schedule created', { projectId, scheduleId: id, type, title, nextFireAt: schedule.nextFireAt });
    return result;
  }

  listSchedules(projectId, status = null) {
    const data = this.load(projectId);
    if (status) return data.schedules.filter(s => s.status === status);
    return data.schedules;
  }

  getSchedule(projectId, scheduleId) {
    const data = this.load(projectId);
    return data.schedules.find(s => s.id === scheduleId) || null;
  }

  updateScheduleStatus(projectId, scheduleId, newStatus, reason = null) {
    if (!SCHEDULE_STATUSES.includes(newStatus)) {
      throw new Error(`Invalid status: ${newStatus}`);
    }

    return this._withCAS(projectId, (data) => {
      const schedule = data.schedules.find(s => s.id === scheduleId);
      if (!schedule) throw new Error(`Schedule "${scheduleId}" not found`);

      const old = schedule.status;
      schedule.status = newStatus;
      schedule.updatedAt = new Date().toISOString();

      this._logEvent(projectId, { event: 'status_changed', scheduleId, from: old, to: newStatus, reason });
      return schedule;
    });
  }

  deleteSchedule(projectId, scheduleId) {
    return this._withCAS(projectId, (data) => {
      const idx = data.schedules.findIndex(s => s.id === scheduleId);
      if (idx === -1) return null;
      const removed = data.schedules.splice(idx, 1)[0];
      this._logEvent(projectId, { event: 'schedule_deleted', scheduleId, title: removed.title });
      return removed;
    });
  }

  // Record that a schedule just fired and compute the next fire time
  recordFire(projectId, scheduleId) {
    return this._withCAS(projectId, (data) => {
      const schedule = data.schedules.find(s => s.id === scheduleId);
      if (!schedule) return null;

      const now = new Date();
      schedule.lastFiredAt = now.toISOString();
      schedule.fireCount++;
      schedule.updatedAt = now.toISOString();

      // Calculate next fire time
      if (schedule.type === 'cron') {
        const parsed = parseCron(schedule.cron);
        const next = parsed ? nextCronFire(parsed, now, schedule.timezone || null) : null;
        schedule.nextFireAt = next ? next.toISOString() : null;
      } else if (schedule.type === 'interval') {
        schedule.nextFireAt = new Date(now.getTime() + schedule.intervalMs).toISOString();
      } else if (schedule.type === 'once') {
        schedule.status = 'completed';
        schedule.nextFireAt = null;
      }

      this._logEvent(projectId, { event: 'schedule_fired', scheduleId, fireCount: schedule.fireCount });
      return schedule;
    });
  }

  skipMissed(projectId, now = new Date()) {
    this._withCAS(projectId, data => {
      const missed = data.schedules.filter(schedule => schedule.status === 'active' &&
        schedule.nextFireAt && Date.parse(schedule.nextFireAt) <= now.getTime());
      if (!missed.length) return null;
      for (const schedule of missed) {
        if (schedule.type === 'once') {
          schedule.status = 'completed';
          schedule.nextFireAt = null;
        } else if (schedule.type === 'interval') {
          schedule.nextFireAt = new Date(now.getTime() + schedule.intervalMs).toISOString();
        } else {
          const cron = parseCron(schedule.cron);
          schedule.nextFireAt = (cron && nextCronFire(cron, now, schedule.timezone || null)?.toISOString()) || null;
        }
        schedule.updatedAt = now.toISOString();
        this._logEvent(projectId, { event: 'schedule_missed_while_held', scheduleId: schedule.id });
      }
      return missed.length;
    });
  }

  // Get all schedules across all projects that are due to fire
  getDueSchedules() {
    const now = Date.now();
    const due = [];
    const projects = this.stateManager.listProjects();

    for (const proj of projects) {
      if (this.stateManager.isProjectAdmittedForAutonomousWork?.(proj.id, now) === false) continue;
      let data;
      try {
        data = this.load(proj.id);
      } catch (err) {
        log.error('Failed to load schedules for project; skipping', {
          projectId: proj.id,
          error: err?.message || String(err),
        });
        continue;
      }
      for (const schedule of data.schedules) {
        if (schedule.status !== 'active') continue;
        if (!schedule.nextFireAt) continue;
        if (new Date(schedule.nextFireAt).getTime() <= now) {
          due.push({ projectId: proj.id, schedule });
        }
      }
    }

    return due;
  }
}

// ─── Scheduler Loop ───────────────────────────────────────────────────
// Checks for due schedules on a regular interval and fires them.
// Depends on injected services for message dispatch and task creation.

export function createSchedulerLoop(deps) {
  const { scheduleManager, addMessage, broadcastToChannel, taskManager, events, config } = deps;

  const CHECK_INTERVAL_MS = config.scheduler?.checkIntervalMs || 30000; // 30s default
  let intervalHandle = null;
  let running = false;
  let stopped = false;
  let lastTickAt = null;

  function isShuttingDown() {
    return stopped
      || deps.isShuttingDown?.() === true
      || deps.lifecycle?.isShuttingDown?.() === true
      || deps.poolArbiter?.isShuttingDown === true
      || deps.executionContract?.poolArbiter?.isShuttingDown === true;
  }

  async function tick() {
    lastTickAt = Date.now();
    if (isShuttingDown()) {
      log.debug('Shutdown in progress: skipping scheduler tick');
      return;
    }
    if (running) return; // single-flight
    running = true;

    try {
      const stateManager = scheduleManager.stateManager;
      await stateManager?.projectLifecycle?.advancePending?.();
      if (isShuttingDown()) return;
      stateManager?.providerQuotas?.tickAutoClaims?.();
      const isAdmitted = (id, now) => stateManager?.isProjectAdmittedForAutonomousWork?.(id, now) !== false;
      const due = scheduleManager.getDueSchedules();
      const draining = deps.drainController?.isDraining?.() === true || isShuttingDown();
      if (draining) {
        log.info('Drain mode: skipping new scheduled tasks, campaigns, and loop occurrences', {
          dueSchedules: due.length,
        });
      } else {
        for (const { projectId, schedule } of due) {
          if (isShuttingDown() || deps.drainController?.isDraining?.() === true) break;
          try {
            if (isAdmitted(projectId)) await fireSchedule(projectId, schedule);
          } catch (err) {
            if (isShuttingDown()) {
              log.info('Suppressing schedule fire error during shutdown', { projectId, scheduleId: schedule.id, error: err.message });
              break;
            }
            log.error('Schedule fire error', { projectId, scheduleId: schedule.id, error: err.message });
          }
        }
      }

      // Phase 2A (Sol P1 #12): Drain cancel-prior targets, claim occurrences, and dispatch FIFO queued runs.
      // While draining, already-running loop runs finish on their own; do not claim new occurrences.
      if (deps.loopStore && !draining && !isShuttingDown()) {
        try {
          sweepStrandedRunningRuns({
            loopStore: deps.loopStore,
            loopEngine: deps.loopEngine || null,
            isAdmitted,
            isShuttingDown,
          });
        } catch (sweepErr) {
          if (isShuttingDown()) {
            log.info('Suppressing stranded loop sweep error during shutdown', { error: sweepErr.message });
          } else {
            log.error('Stranded Loop run sweep error', { error: sweepErr.message });
          }
        }
        const armedLoops = deps.loopStore.listArmedLoopSchedules();
        for (const armed of armedLoops) {
          if (isShuttingDown() || deps.drainController?.isDraining?.() === true) break;
          try {
            await tickArmedLoopSchedule({
              loopStore: deps.loopStore,
              loopEngine: deps.loopEngine || null,
              loopId: armed.loopId,
              nowDate: new Date(),
              awaitExecution: false,
              isAdmitted,
              isShuttingDown,
            });
          } catch (loopSchedErr) {
            if (isShuttingDown()) {
              log.info('Suppressing loop schedule tick error during shutdown', { loopId: armed.loopId, error: loopSchedErr.message });
              break;
            }
            log.error('Loop schedule tick error', { loopId: armed.loopId, error: loopSchedErr.message });
          }
        }
        if (deps.loopEngine?.isRunAdmitted && !isShuttingDown() && deps.drainController?.isDraining?.() !== true) {
          const armedIds = new Set(armedLoops.map(({ loopId }) => loopId));
          const pending = new Map();
          const busy = new Set();
          const runs = deps.loopStore.listRuns();
          for (let i = runs.length - 1; i >= 0; i--) {
            const run = runs[i];
            const loopId = run.pin?.loopId;
            if (!loopId || armedIds.has(loopId) || run.phase === 'terminal') continue;
            if (run.phase !== 'queued') busy.add(loopId);
            else if (!pending.has(loopId)) pending.set(loopId, run);
          }
          for (const [loopId, run] of pending) {
            if (isShuttingDown() || deps.drainController?.isDraining?.() === true) break;
            if (busy.has(loopId) || deps.loopStore.findUnresolvedEffectForLoop(loopId) || !deps.loopEngine.isRunAdmitted(run)) continue;
            deps.loopEngine.executeRun(run.runId).catch(error => {
              if (isShuttingDown()) {
                log.info('Suppressing queued loop execution error during shutdown', { loopId, runId: run.runId, error: error.message });
                return;
              }
              log.error('Queued Loop execution error', { loopId, runId: run.runId, error: error.message });
            });
          }
        }
      }
    } catch (err) {
      if (isShuttingDown()) {
        log.info('Suppressing scheduler tick error during shutdown', { error: err.message });
      } else {
        log.error('Scheduler tick error', { error: err.message });
      }
    } finally {
      running = false;
    }
  }

  async function fireSchedule(projectId, schedule) {
    log.info('Firing schedule', { projectId, scheduleId: schedule.id, type: schedule.type, title: schedule.title });

    try {
    const action = schedule.action;
    const channel = schedule.channel || 'general';

    if (action.type === 'message') {
      // Inject a user-like message into the channel
      addMessage(projectId, channel, 'Scheduler', `[Scheduled] ${action.content}`, 'system', {
        scheduleId: schedule.id,
        scheduledAction: true,
      });
      broadcastToChannel(projectId, channel, {
        type: 'schedule_fired', scheduleId: schedule.id, title: schedule.title,
      });

      events.emit('schedule:fired', { projectId, scheduleId: schedule.id, actionType: 'message' }).catch(() => {});

    } else if (action.type === 'task') {
      // Create a new task
      const task = taskManager.createTask(projectId, channel, {
        title: action.title || schedule.title,
        description: action.description || action.content,
        context: `Created by scheduled trigger: ${schedule.title} (${schedule.id})`,
      });

      addMessage(projectId, channel, 'Scheduler',
        `[Scheduled] Task created: \`${task.id}\` — "${task.title}"`, 'system', {
          scheduleId: schedule.id, taskId: task.id, scheduledAction: true,
        });
      broadcastToChannel(projectId, channel, {
        type: 'schedule_fired', scheduleId: schedule.id, title: schedule.title, taskId: task.id,
      });

      events.emit('schedule:fired', { projectId, scheduleId: schedule.id, actionType: 'task', taskId: task.id }).catch(() => {});

    } else if (action.type === 'prompt') {
      // Send a prompt that triggers agent dispatch.
      // handleUserMessage() records the incoming message itself, so only post
      // directly when handleUserMessage is unavailable to avoid duplicate entries.
      broadcastToChannel(projectId, channel, {
        type: 'schedule_fired', scheduleId: schedule.id, title: schedule.title,
      });

      const content = typeof action.content === 'string' ? action.content : '';
      const { queueTurn, handleUserMessage } = deps;
      if (!content.trim()) {
        log.warn('Prompt schedule missing content; skipping agent dispatch', {
          projectId,
          scheduleId: schedule.id,
        });
      } else if (typeof queueTurn === 'function' && typeof handleUserMessage === 'function') {
        const turnPromise = queueTurn(projectId, channel, () =>
          handleUserMessage(
            content,
            projectId,
            channel,
            { intent: 'autonomous', scheduleId: schedule.id, scheduledAction: true },
            action.speaker || 'Scheduler',
          )
        );
        if (turnPromise && typeof turnPromise.catch === 'function') {
          turnPromise.catch((err) => {
            log.error('Scheduled prompt dispatch failed', { projectId, scheduleId: schedule.id, error: err.message });
          });
        }
      } else if (typeof handleUserMessage === 'function') {
        Promise.resolve(
          handleUserMessage(
            content,
            projectId,
            channel,
            { intent: 'autonomous', scheduleId: schedule.id, scheduledAction: true },
            action.speaker || 'Scheduler',
          )
        ).catch((err) => {
          log.error('Scheduled prompt dispatch failed', { projectId, scheduleId: schedule.id, error: err.message });
        });
      } else {
        addMessage(projectId, channel, 'Scheduler', action.content, 'message', {
          scheduleId: schedule.id,
          scheduledAction: true,
        });
        log.warn('Prompt schedule missing queueTurn/handleUserMessage dispatch deps', {
          projectId,
          scheduleId: schedule.id,
        });
      }

      events.emit('schedule:fired', { projectId, scheduleId: schedule.id, actionType: 'prompt' }).catch(() => {});

    } else if (action.type === 'workflow') {
      // Start a workflow run
      const { workflowManager } = deps;
      if (workflowManager && action.workflowId) {
        const run = workflowManager.startRun(projectId, action.workflowId, {
          type: 'schedule', scheduleId: schedule.id,
        });
        addMessage(projectId, channel, 'Scheduler',
          `[Scheduled] Workflow run started: \`${run.id}\``, 'system', {
            scheduleId: schedule.id, runId: run.id, scheduledAction: true,
          });
        broadcastToChannel(projectId, channel, {
          type: 'schedule_fired', scheduleId: schedule.id, title: schedule.title, runId: run.id,
        });
        events.emit('schedule:fired', { projectId, scheduleId: schedule.id, actionType: 'workflow', runId: run.id }).catch(() => {});
      }
    }

    } finally {
      // Record the fire even when dispatch throws, so the same slot is not
      // retried on the next 30s tick. A recordFire failure must not hide the
      // original dispatch error.
      try {
        scheduleManager.recordFire(projectId, schedule.id);
      } catch (err) {
        log.error('Failed to record schedule fire', { projectId, scheduleId: schedule.id, error: err.message });
      }
    }
  }

  function start() {
    if (intervalHandle) return;
    stopped = false;
    intervalHandle = setInterval(tick, CHECK_INTERVAL_MS);
    log.info('Scheduler loop started', { intervalSec: CHECK_INTERVAL_MS / 1000 });
    // Run immediately on start
    tick();
  }

  function stop() {
    stopped = true;
    if (intervalHandle) {
      clearInterval(intervalHandle);
      intervalHandle = null;
      log.info('Scheduler loop stopped');
    }
  }

  return {
    start,
    stop,
    tick,
    fireSchedule,
    get lastTickAt() { return lastTickAt; },
    checkIntervalMs: CHECK_INTERVAL_MS,
  };
}


// ─── Phase 2A: Hardened Loop Schedule Occurrence Admission & Strict IANA DST ───

export const LOOP_MISSED_RUN_POLICIES = Object.freeze(['skip', 'run-once-if-missed', 'catch-up-one']);
export const LOOP_MISSED_RUN_ALIASES = Object.freeze({ 'catch-up-one': 'run-once-if-missed' });
export const LOOP_OVERLAP_POLICIES = Object.freeze(['skip', 'queue', 'cancel-prior']);

export function normalizeMissedRunPolicy(raw, fallback = 'skip') {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const str = String(raw);
  if (!LOOP_MISSED_RUN_POLICIES.includes(str)) return null;
  return LOOP_MISSED_RUN_ALIASES[str] || str;
}

export function normalizeOverlapPolicy(raw, fallback = 'skip') {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const str = String(raw);
  return LOOP_OVERLAP_POLICIES.includes(str) ? str : null;
}

export function isCatchUpMissedRunPolicy(raw) {
  return normalizeMissedRunPolicy(raw) === 'run-once-if-missed';
}

/**
 * Convert a Loop schedule cadence object into a standard 5-field cron expression.
 * Supports:
 *   - { preset: 'hourly', minute }
 *   - { preset: 'daily-at', time: 'HH:MM' }
 *   - { preset: 'weekdays-at', time: 'HH:MM' }
 *   - { preset: 'weekly-at', day: 0..6, time: 'HH:MM' }
 *   - { cron: 'm h dom mon dow' }
 */
export function cadenceToCron(cadence) {
  if (!cadence || typeof cadence !== 'object') {
    throw new Error('Loop schedule cadence is required');
  }
  if (typeof cadence.cron === 'string' && cadence.cron.trim()) {
    return cadence.cron.trim();
  }
  const parseHHMM = (t) => {
    const m = /^(\d{2}):(\d{2})$/.exec(String(t || ''));
    if (!m) throw new Error(`Invalid schedule time "${t}" (expected HH:MM)`);
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) throw new Error(`Out-of-range time "${t}"`);
    return { hh, mm };
  };
  if (cadence.preset === 'hourly') {
    const min = Number(cadence.minute ?? 0);
    if (!Number.isInteger(min) || min < 0 || min > 59) throw new Error(`Invalid hourly minute: ${cadence.minute}`);
    return `${min} * * * *`;
  }
  if (cadence.preset === 'daily-at') {
    const { hh, mm } = parseHHMM(cadence.time);
    return `${mm} ${hh} * * *`;
  }
  if (cadence.preset === 'weekdays-at') {
    const { hh, mm } = parseHHMM(cadence.time);
    return `${mm} ${hh} * * 1-5`;
  }
  if (cadence.preset === 'weekly-at') {
    const day = Number(cadence.day);
    if (!Number.isInteger(day) || day < 0 || day > 6) throw new Error(`Invalid weekly day: ${cadence.day}`);
    const { hh, mm } = parseHHMM(cadence.time);
    return `${mm} ${hh} * * ${day}`;
  }
  throw new Error(`Unsupported Loop schedule cadence preset: ${cadence.preset}`);
}

/**
 * Strict IANA DST fold check:
 * Returns true iff `date` is the EARLIEST UTC instant producing its local wall-clock
 * (year, month, day, hour, minute) in `tz`.
 *
 * - Spring-forward nonexistent local minute: no UTC instant ever maps to it (0 occurrences).
 * - Fall-back repeated local minute (e.g. America/New_York 2026-11-01 01:30):
 *   05:30Z -> local 01:30 EDT (first fold -> true)
 *   06:30Z -> local 01:30 EST (second fold; 05:30Z already had identical local wall-clock -> false!).
 */
const _wallClockFmtCache = new Map();
function wallClockFullParts(date, tz) {
  if (!tz) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
    };
  }
  let fmt = _wallClockFmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    });
    _wallClockFmtCache.set(tz, fmt);
  }
  const parts = fmt.formatToParts(date);
  const get = (t) => Number(parts.find(p => p.type === t)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
  };
}

function tzUtcOffsetMinutes(date, tz) {
  const parts = wallClockFullParts(date, tz);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
  const floored = Math.floor(date.getTime() / 60_000) * 60_000;
  return Math.round((asUtc - floored) / 60_000);
}

/**
 * Generalized strict IANA DST fold check (P2 #7):
 * Dynamically computes the local UTC offset shift across the preceding 24h AND probes
 * standard offsets so ANY rollback length (15m, 20m, 30m, 45m, 60m, 90m, 120m, or custom)
 * emits ONLY the earlier UTC instant.
 */
export function isEarlierFoldOccurrence(date, tz) {
  if (!tz) return true;
  const curr = wallClockFullParts(date, tz);
  const probes = new Set([15, 20, 30, 45, 60, 90, 120]);
  const offNow = tzUtcOffsetMinutes(date, tz);
  for (const lookbackH of [3, 12, 24]) {
    const offPrev = tzUtcOffsetMinutes(new Date(date.getTime() - lookbackH * 3600_000), tz);
    const delta = offPrev - offNow;
    if (delta > 0 && delta <= 720) probes.add(delta);
  }
  for (const offsetMin of probes) {
    const earlier = new Date(date.getTime() - offsetMin * 60_000);
    const prev = wallClockFullParts(earlier, tz);
    if (
      prev.year === curr.year
      && prev.month === curr.month
      && prev.day === curr.day
      && prev.hour === curr.hour
      && prev.minute === curr.minute
    ) {
      return false;
    }
  }
  return true;
}

export function cronMatchesStrictDst(parsed, date, tz = null) {
  if (!cronMatches(parsed, date, tz)) return false;
  return isEarlierFoldOccurrence(date, tz);
}

export function nextLoopFires(cadence, afterDate, tz = null, count = 1) {
  const expr = cadenceToCron(cadence);
  const parsed = parseCron(expr);
  if (!parsed) throw new Error(`Invalid Loop cron expression: "${expr}"`);
  if (tz && !isValidTimezone(tz)) throw new Error(`Invalid IANA timezone: "${tz}"`);

  const out = [];
  if (!Number.isFinite(count) || count <= 0) return out;
  const candidate = new Date(afterDate);
  if (Number.isNaN(candidate.getTime())) return out;
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);

  // Scan up to 5 years for sparse expressions (e.g. Feb 29 leap year)
  const maxIterations = 5 * 366 * 1440;
  const maxTime = candidate.getTime() + maxIterations * 60_000;
  for (let i = 0; i < maxIterations && candidate.getTime() < maxTime && out.length < count; i++) {
    const w = wallClockParts(candidate, tz);
    if (
      parsed.minutes.has(w.minute)
      && parsed.hours.has(w.hour)
      && parsed.doms.has(w.day)
      && parsed.months.has(w.month)
      && parsed.dows.has(w.dow)
    ) {
      if (isEarlierFoldOccurrence(candidate, tz)) {
        out.push(new Date(candidate.getTime()).toISOString());
      }
      candidate.setTime(candidate.getTime() + 60_000);
      continue;
    }
    const step = nextCandidateStepMinutes(parsed, candidate, tz, w);
    candidate.setTime(candidate.getTime() + step * 60_000);
  }
  return out;
}

export function floorToUtcMinute(date) {
  const d = new Date(date);
  d.setUTCSeconds(0, 0);
  return d;
}

export function claimLoopOccurrence({
  loopStore,
  loopId,
  nowDate = new Date(),
  createRunFn = null,
  maxScanMinutes = 60 * 24 * 31,
  isAdmitted = () => true,
} = {}) {
  if (!loopStore || !loopId) throw new Error('claimLoopOccurrence requires loopStore and loopId');

  const nowFloor = floorToUtcMinute(nowDate);
  const nowFloorMs = nowFloor.getTime();
  const nowIso = nowFloor.toISOString();

  const tx = loopStore.db.transaction(() => {
    const armed = loopStore.getLoopSchedule(loopId);
    if (!armed || !armed.enabled) {
      return { claimed: false, reason: 'not_armed', occurrences: [] };
    }

    const published = loopStore.getLoopVersion(loopId, armed.loopVersion);
    const schedDef = published?.manifest?.schedule;
    if (!published || !schedDef) {
      return { claimed: false, reason: 'no_schedule_in_manifest', occurrences: [] };
    }

    const projectId = published.manifest.scope?.projectId ?? null;
    if (!isAdmitted(projectId, nowFloorMs)) return { claimed: false, reason: 'project_held', occurrences: [] };

    const tz = schedDef.timezone || instanceTimezone() || 'UTC';
    if (!isValidTimezone(tz)) {
      throw new Error(`Invalid persisted timezone "${tz}" on loop "${loopId}"`);
    }
    const cronExpr = cadenceToCron(schedDef.cadence);
    const parsed = parseCron(cronExpr);
    if (!parsed) throw new Error(`Invalid cron expression "${cronExpr}" on loop "${loopId}"`);

    const rawCursorMs = new Date(armed.cursorUtc).getTime();
    // P2 #6: Ceil sub-minute effectiveFrom to the NEXT whole UTC minute so a slot BEFORE effectiveFrom never fires!
    const rawEffMs = new Date(armed.effectiveFrom || armed.cursorUtc).getTime();
    const effectiveFromMs = Math.ceil(rawEffMs / 60_000) * 60_000;
    if (nowFloorMs < effectiveFromMs) {
      return { claimed: false, reason: 'already_up_to_date', occurrences: [], cursorUtc: armed.cursorUtc };
    }

    const cursorMs = Number.isNaN(rawCursorMs)
      ? NaN
      : floorToUtcMinute(new Date(rawCursorMs)).getTime();
    // Recover cleanly when cursor_utc is invalid or strictly ahead of nowFloorMs while effectiveFrom is active.
    const isStaleFutureCursor = Number.isNaN(cursorMs) || cursorMs > nowFloorMs;
    if (isStaleFutureCursor) {
      log.warn('Recovering loop schedule from stale-future/invalid cursor_utc', {
        loopId,
        scheduleId: armed.scheduleId,
        cursorUtc: armed.cursorUtc,
        nowIso,
      });
    }
    const isExactEffectiveMinuteCursor = !isStaleFutureCursor && cursorMs === effectiveFromMs && rawEffMs === effectiveFromMs;
    const includeExactEffectiveSlot = isExactEffectiveMinuteCursor && !loopStore.db.prepare(
      'SELECT 1 FROM schedule_occurrences WHERE schedule_id = ? AND scheduled_slot_iso = ?'
    ).get(armed.scheduleId, new Date(effectiveFromMs).toISOString());

    if (!isStaleFutureCursor && nowFloorMs <= cursorMs && !(nowFloorMs === effectiveFromMs && includeExactEffectiveSlot)) {
      return { claimed: false, reason: 'already_up_to_date', occurrences: [], cursorUtc: armed.cursorUtc };
    }

    const lowerBoundMs = isStaleFutureCursor
      ? Math.max(effectiveFromMs, nowFloorMs)
      : (includeExactEffectiveSlot
          ? effectiveFromMs
          : Math.max(cursorMs + 60_000, effectiveFromMs));
    const scanWindowStartMs = nowFloorMs - maxScanMinutes * 60_000;
    const effectiveStartMs = Math.max(lowerBoundMs, scanWindowStartMs);

    // P2 #6: Preserve truncated pre-window outage history counting matching cron slots (not raw elapsed minutes!)
    if (effectiveStartMs > lowerBoundMs) {
      const truncatedEndMs = effectiveStartMs - 60_000;
      const truncSpanMinutes = Math.floor((truncatedEndMs - lowerBoundMs) / 60_000) + 1;
      let truncatedMatches = 0;
      if (truncSpanMinutes <= 527_040) {
        for (let t = lowerBoundMs; t <= truncatedEndMs; t += 60_000) {
          if (cronMatchesStrictDst(parsed, new Date(t), tz)) truncatedMatches++;
        }
      } else {
        // Estimate via 7-day representative sample * weeks for multi-year outages
        const sampleLen = 7 * 1440;
        let sampleMatches = 0;
        for (let i = 0; i < sampleLen; i++) {
          if (cronMatchesStrictDst(parsed, new Date(lowerBoundMs + i * 60_000), tz)) sampleMatches++;
        }
        truncatedMatches = Math.round((sampleMatches / sampleLen) * truncSpanMinutes);
      }
      if (truncatedMatches > 0) {
        loopStore.db.prepare(`
          INSERT INTO schedule_skipped_ranges (schedule_id, from_utc, to_utc, skipped_count, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(
          armed.scheduleId,
          new Date(lowerBoundMs).toISOString(),
          new Date(truncatedEndMs).toISOString(),
          truncatedMatches,
          new Date().toISOString()
        );
      }
    }

    const matchingSlots = [];
    for (let t = effectiveStartMs; t <= nowFloorMs; t += 60_000) {
      const d = new Date(t);
      if (cronMatchesStrictDst(parsed, d, tz)) {
        matchingSlots.push(d.toISOString());
      }
    }

    const advanceCursor = () => {
      loopStore.db.prepare(
        'UPDATE loop_schedules SET cursor_utc = ?, updated_at = ? WHERE schedule_id = ?'
      ).run(nowIso, new Date().toISOString(), armed.scheduleId);
    };

    if (matchingSlots.length === 0) {
      advanceCursor();
      return { claimed: false, reason: 'no_due_slots', occurrences: [], cursorUtc: nowIso };
    }

    const onTimeSlot = matchingSlots[matchingSlots.length - 1] === nowIso ? nowIso : null;
    const missedSlots = onTimeSlot ? matchingSlots.slice(0, -1) : matchingSlots;
    const missedPolicy = normalizeMissedRunPolicy(schedDef.missedRun);
    const overlapPolicy = normalizeOverlapPolicy(schedDef.overlap);

    let targetSlot = null;
    const coalescedSkipped = [];

    if (onTimeSlot) {
      targetSlot = onTimeSlot;
      if (missedSlots.length > 0) coalescedSkipped.push(...missedSlots);
    } else if (missedSlots.length > 0) {
      if (isCatchUpMissedRunPolicy(missedPolicy)) {
        targetSlot = missedSlots[missedSlots.length - 1];
        if (missedSlots.length > 1) coalescedSkipped.push(...missedSlots.slice(0, -1));
      } else {
        coalescedSkipped.push(...missedSlots);
      }
    }

    if (coalescedSkipped.length > 0) {
      loopStore.db.prepare(`
        INSERT INTO schedule_skipped_ranges (schedule_id, from_utc, to_utc, skipped_count, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        armed.scheduleId,
        coalescedSkipped[0],
        coalescedSkipped[coalescedSkipped.length - 1],
        coalescedSkipped.length,
        new Date().toISOString()
      );
    }

    if (!targetSlot) {
      advanceCursor();
      return {
        claimed: false,
        reason: 'missed_slots_skipped',
        skippedCount: coalescedSkipped.length,
        occurrences: [],
        cursorUtc: nowIso,
      };
    }

    const occurrenceKey = `${armed.scheduleId}:${targetSlot}`;
    const existingOcc = loopStore.db.prepare(
      'SELECT * FROM schedule_occurrences WHERE schedule_id = ? AND scheduled_slot_iso = ?'
    ).get(armed.scheduleId, targetSlot);
    if (existingOcc) {
      advanceCursor();
      return {
        claimed: false,
        deduplicated: true,
        reason: 'already_claimed',
        occurrence: existingOcc,
        cursorUtc: nowIso,
      };
    }

    const activeRuns = loopStore.listActiveRuns(loopId);
    const runningRuns = activeRuns.filter(
      r => r.phase === 'running' || r.phase === 'cancelling' || r.phase === 'awaiting_approval' || r.phase === 'finalizing' || Boolean(r._promotionClaimed)
    );

    // P1 #12: Check unresolved external effects across ALL phases (including terminal flagged runs!)
    const unresolvedEffect = loopStore.findUnresolvedEffectForLoop(loopId);

    let disposition = 'admitted';
    let reason = null;
    let runId = null;
    let cancelTargetRunIds = [];
    let blockedByUnresolvedEffect = false;

    if (unresolvedEffect && overlapPolicy === 'cancel-prior') {
      disposition = 'skipped_overlap';
      reason = `UNRESOLVED_EFFECT_BLOCKED:${unresolvedEffect.runId}:${unresolvedEffect.sideEffectKey}`;
      blockedByUnresolvedEffect = true;
    } else if (runningRuns.length > 0 || activeRuns.length > 0) {
      if (overlapPolicy === 'skip') {
        disposition = 'skipped_overlap';
        reason = `Active run exists (${activeRuns[0].runId})`;
      } else if (overlapPolicy === 'queue') {
        disposition = 'queued';
        reason = `Queued behind active run (${activeRuns[0].runId})`;
      } else if (overlapPolicy === 'cancel-prior') {
        cancelTargetRunIds = [];
        const protectedRunIds = [];
        let sawActiveInTx = false;
        for (const prevRun of activeRuns) {
          // Finalizing and promotion-claimed runs are non-cancellable active runs.
          if (prevRun.phase === 'finalizing' || prevRun._promotionClaimed) {
            protectedRunIds.push(prevRun.runId);
            continue;
          }
          if (prevRun.phase === 'queued') {
            let superseded = false;
            let protectedInTx = false;
            let markedCancelling = false;
            loopStore.updateRunAtomic(prevRun.runId, (r) => {
              if (r.phase === 'finalizing' || r._promotionClaimed) {
                protectedInTx = true;
                return r;
              }
              if (r.phase === 'queued') {
                r.phase = 'terminal';
                r.verdict = 'cancelled';
                r.reasonCode = 'SUPERSEDED';
                r.provenance.endedAt = new Date().toISOString();
                superseded = true;
                return r;
              }
              if (r.phase !== 'terminal') {
                r.phase = 'cancelling';
                markedCancelling = true;
                sawActiveInTx = true;
              }
              return r;
            });
            if (protectedInTx) {
              protectedRunIds.push(prevRun.runId);
            } else if (superseded) {
              cancelTargetRunIds.push(prevRun.runId);
              if (prevRun.provenance?.trigger?.occurrenceKey) {
                loopStore.db.prepare(
                  `UPDATE schedule_occurrences SET disposition = 'superseded', reason = ? WHERE occurrence_key = ?`
                ).run(`Superseded by ${occurrenceKey}`, prevRun.provenance.trigger.occurrenceKey);
              }
            } else if (markedCancelling) {
              cancelTargetRunIds.push(prevRun.runId);
            }
          } else if (prevRun.phase !== 'terminal') {
            let protectedInTx = false;
            let markedCancelling = false;
            loopStore.updateRunAtomic(prevRun.runId, (r) => {
              if (r.phase === 'terminal') return r;
              if (r.phase === 'finalizing' || r._promotionClaimed) {
                protectedInTx = true;
                return r;
              }
              r.phase = 'cancelling';
              markedCancelling = true;
              return r;
            });
            if (protectedInTx) {
              protectedRunIds.push(prevRun.runId);
            } else if (markedCancelling) {
              cancelTargetRunIds.push(prevRun.runId);
            }
          }
        }
        const hasBlockingRun = runningRuns.length > 0 || protectedRunIds.length > 0 || sawActiveInTx;
        disposition = hasBlockingRun ? 'queued' : 'admitted';
        if (hasBlockingRun) {
          const blockerId = protectedRunIds[0] || runningRuns[0]?.runId;
          reason = protectedRunIds.length > 0
            ? `Waiting for finalization/promotion of ${blockerId}`
            : `Waiting for quiescence of ${blockerId}`;
        } else {
          reason = null;
        }
      }
    }

    if ((disposition === 'admitted' || disposition === 'queued') && typeof createRunFn === 'function') {
      const admitted = createRunFn({
        loopId,
        loopVersion: armed.loopVersion,
        params: schedDef.params || {},
        trigger: {
          kind: 'schedule',
          occurrenceKey,
          scheduledSlotIso: targetSlot,
        },
        allowQueuedOverlap: true,
      });
      runId = admitted?.run?.runId || admitted?.runId || null;
    }

    loopStore.db.prepare(`
      INSERT INTO schedule_occurrences (schedule_id, scheduled_slot_iso, occurrence_key, disposition, run_id, loop_version, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      armed.scheduleId,
      targetSlot,
      occurrenceKey,
      disposition,
      runId,
      armed.loopVersion,
      reason,
      new Date().toISOString()
    );

    advanceCursor();

    return {
      claimed: disposition === 'admitted' || disposition === 'queued',
      disposition,
      occurrenceKey,
      scheduledSlotIso: targetSlot,
      loopVersion: armed.loopVersion,
      runId,
      reason,
      blockedByUnresolvedEffect,
      cancelTargetRunIds,
      skippedCount: coalescedSkipped.length,
      cursorUtc: nowIso,
    };
  });

  return typeof tx.immediate === 'function' ? tx.immediate() : tx();
}

/**
 * P1 #12: Complete live scheduler tick driver for a Loop:
 *  1. Claims any due slot via claimLoopOccurrence
 *  2. Drives cancellation to quiescence on any `cancelling` runs (including awaiting_approval/orphaned!)
 *  3. Drains the oldest FIFO `queued` run once no active non-queued run or unresolved effect blocks it!
 */
export async function tickArmedLoopSchedule({
  loopStore,
  loopEngine = null,
  loopId,
  nowDate = new Date(),
  executeOptions = {},
  awaitExecution = false,
  isAdmitted = () => true,
  isShuttingDown = () => false,
} = {}) {
  if (isShuttingDown?.() === true) {
    return { claim: null, cancelledIds: [], dispatchedRunId: null, executionPromise: null };
  }
  const claim = claimLoopOccurrence({
    loopStore,
    loopId,
    nowDate,
    isAdmitted,
    createRunFn: loopEngine ? (a) => loopEngine.startRun(a) : null,
  });

  // Complete cancellation quiescence for any cancelling runs (newly flagged or stranded across restart)
  const cancelling = loopStore.listCancellingRuns(loopId);
  const cancelledIds = [];
  if (loopEngine && isShuttingDown?.() !== true) {
    for (const cRun of cancelling) {
      if (isShuttingDown?.() === true) break;
      if (cRun.phase === 'finalizing' || cRun._promotionClaimed) {
        log.warn('Skipping cancellation for non-cancellable run during schedule tick', {
          loopId,
          runId: cRun.runId,
          phase: cRun.phase,
          promotionClaimed: Boolean(cRun._promotionClaimed),
        });
        continue;
      }
      try {
        await loopEngine.cancelRun(cRun.runId);
        cancelledIds.push(cRun.runId);
      } catch (err) {
        if (
          err?.code === 'PROMOTION_IN_PROGRESS'
          || err?.code === 'FINALIZATION_IN_PROGRESS'
          || err?.code === 'RUN_CANCELLED'
        ) {
          log.warn('Cancellation deferred for protected run during schedule tick', {
            loopId,
            runId: cRun.runId,
            code: err.code,
            error: err.message,
          });
          continue;
        }
        throw err;
      }
    }
  }

  // Drain FIFO queued runs once slot is quiescent and no unresolved effect blocks execution.
  // P1 #12: By default (awaitExecution=false) dispatch asynchronously so a slow Loop run NEVER blocks
  // other armed loops or a subsequent cancel-prior tick!
  let dispatchedRunId = null;
  let executionPromise = null;
  if (loopEngine && isShuttingDown?.() !== true && !loopStore.findUnresolvedEffectForLoop(loopId)) {
    const active = loopStore.listActiveRuns(loopId);
    const busy = active.filter(r => r.phase !== 'queued');
    if (busy.length === 0) {
      const queued = loopStore.listQueuedRuns(loopId);
      if (queued.length > 0 && isAdmitted(queued[0].provenance?.scope?.projectId ?? null, nowDate.getTime()) &&
          loopEngine.isRunAdmitted?.(queued[0]) !== false) {
        dispatchedRunId = queued[0].runId;
        executionPromise = Promise.resolve()
          .then(() => loopEngine.executeRun(dispatchedRunId, executeOptions))
          .catch(err => {
            if (isShuttingDown?.() === true) {
              log.info('Suppressing scheduled loop execution error during shutdown', { loopId, runId: dispatchedRunId, error: err.message });
              return;
            }
            log.error('Scheduled Loop execution error', { loopId, runId: dispatchedRunId, error: err.message });
          });
        if (awaitExecution) {
          await executionPromise;
        }
      }
    }
  }

  return { claim, cancelledIds, dispatchedRunId, executionPromise };
}

const TRANSIENT_RECLAIM_CODES = new Set([
  'RUN_ALREADY_EXECUTING',
  'RUN_NOT_FOUND',
  'PROJECT_NOT_ADMITTED',
  'LOOP_ALREADY_ACTIVE',
  'PROMOTION_IN_PROGRESS',
  'FINALIZATION_IN_PROGRESS',
  'RUN_CANCELLED',
]);

export function sweepStrandedRunningRuns({
  loopStore,
  loopEngine = null,
  isAdmitted = () => true,
  isProcessAlive = null,
  nowDate = new Date(),
  isShuttingDown = () => false,
} = {}) {
  const result = { reclaimed: [], failed: [], skipped: 0 };
  if (isShuttingDown?.() === true) return result;
  if (typeof loopStore?.listRunningRunOwners !== 'function') return result;

  const nowMs = nowDate.getTime();
  const executionOwnerOf = (runId) => {
    if (loopStore.db?.prepare) {
      return loopStore.db.prepare('SELECT execution_owner FROM loop_runs WHERE run_id = ?').get(runId)?.execution_owner ?? null;
    }
    return loopStore.listRunningRunOwners().find(entry => entry.runId === runId)?.executionOwner ?? null;
  };
  for (const row of loopStore.listRunningRunOwners()) {
    if (isShuttingDown?.() === true) break;
    const owner = row.executionOwner;
    if (owner && loopStore.isExecutionOwnerAlive(owner, isProcessAlive)) {
      result.skipped++;
      continue;
    }
    if (row.run?.phase === 'finalizing' || row.run?._promotionClaimed) {
      result.skipped++;
      continue;
    }
    const projectId = row.run?.provenance?.scope?.projectId ?? null;
    if (!isAdmitted(projectId, nowMs)) {
      result.skipped++;
      continue;
    }

    const fail = (reasonCode, error) => {
      if (isShuttingDown?.() === true) return;
      let terminalized = false;
      loopStore.updateRunAtomic(row.runId, (r) => {
        if (r.phase !== 'running' || r._promotionClaimed) return r;
        const holder = executionOwnerOf(row.runId);
        if (holder && holder !== owner && loopStore.isExecutionOwnerAlive(holder, isProcessAlive)) return r;
        terminalized = true;
        r.phase = 'terminal';
        r.verdict = 'failed';
        r.reasonCode = reasonCode;
        r.provenance.endedAt = new Date().toISOString();
        r._recovery = {
          reason: 'stranded_running_owner_lost',
          previousOwner: owner,
          error: error?.message || null,
          at: new Date().toISOString(),
        };
        return r;
      });
      if (terminalized) result.failed.push({ runId: row.runId, reasonCode, previousOwner: owner });
    };

    if (typeof loopEngine?.executeRun !== 'function') {
      result.skipped++;
      continue;
    }

    const onReclaimError = (err) => {
      if (isShuttingDown?.() === true) return;
      if (TRANSIENT_RECLAIM_CODES.has(err?.code)) return;
      log.error('Stranded Loop run reclaim failed', { runId: row.runId, error: err.message });
      try { fail(err?.code || 'STRANDED_RUN_RECLAIM_FAILED', err); } catch {}
    };

    let settled;
    try {
      settled = Promise.resolve(loopEngine.executeRun(row.runId)).then(() => {}, onReclaimError);
    } catch (err) {
      onReclaimError(err);
      settled = Promise.resolve();
    }
    result.reclaimed.push({ runId: row.runId, previousOwner: owner, settled });
  }
  return result;
}
