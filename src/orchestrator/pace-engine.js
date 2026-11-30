const HOUR = 3_600_000;
const severity = { nominal: 0, throttled: 1, reserve_only: 2, exhausted: 3 };

export function evaluatePace({
  budget, windows = [], authoritative = null, intent = 'autonomous',
  peakMultiplier = 1, now = Date.now(), lastDispatchAt = null, concurrencyCap = Infinity, inFlight = 0,
} = {}) {
  const nominal = { allowed: true, paceState: 'nominal', waitMs: 0, concurrencyCap, safePacePerHour: null, resetAt: null };
  if (!budget || budget.metering === 'electricity') return { ...nominal, concurrencyCap: Infinity };
  const resetMs = Date.parse(authoritative?.resetAt);
  if (authoritative?.exhausted && resetMs > now) {
    return { ...nominal, allowed: false, paceState: 'exhausted', waitMs: resetMs - now, resetAt: authoritative.resetAt, concurrencyCap: 0 };
  }
  if (!budget.pacingEnabled) return nominal;

  let tightest = nominal;
  for (const window of windows) {
    if (window.remaining == null) continue;
    const until = Number.isFinite(window.hoursUntilReset) ? window.hoursUntilReset : null;
    const resetWait = until === null ? 0 : Math.max(0, Math.ceil(until * HOUR));
    const safePacePerHour = until === null ? null : window.remaining / Math.max(0.5, until) * peakMultiplier;
    const windowResult = { ...nominal, safePacePerHour, resetAt: window.resetAt, windowId: window.id };
    if (window.remaining === 0) {
      Object.assign(windowResult, { paceState: 'exhausted', allowed: false, concurrencyCap: 0, waitMs: resetWait });
    } else if (window.remainingPct !== null && window.remainingPct <= budget.reserveFloorPct) {
      Object.assign(windowResult, { paceState: 'reserve_only', allowed: intent === 'interactive' && inFlight === 0,
        concurrencyCap: 1, waitMs: intent === 'interactive' ? 0 : resetWait });
    } else if (safePacePerHour !== null && window.burnRatePerHour > safePacePerHour) {
      const ratio = safePacePerHour / window.burnRatePerHour;
      const cap = Number.isFinite(concurrencyCap) ? Math.max(1, Math.floor(concurrencyCap * ratio)) : 1;
      // A turn budget can translate directly to a gap. A token budget uses
      // the average observed cost per turn to translate tokens/hour to turns/hour.
      const unitCost = window.unit === 'tokens' ? (window.averageTurnCost ?? 1) : 1;
      const interval = safePacePerHour > 0 ? Math.ceil(HOUR * unitCost / safePacePerHour) : resetWait;
      const gap = lastDispatchAt === null ? 0 : Math.max(0, interval - (now - lastDispatchAt));
      Object.assign(windowResult, { paceState: 'throttled', allowed: intent === 'interactive' || (gap === 0 && inFlight < cap),
        concurrencyCap: cap, waitMs: intent === 'interactive' ? 0 : gap });
    }
    const rank = severity[windowResult.paceState] - severity[tightest.paceState];
    if (rank > 0 || (rank === 0 && ((!windowResult.allowed && tightest.allowed) ||
        (windowResult.allowed === tightest.allowed && windowResult.waitMs > tightest.waitMs) ||
        (windowResult.allowed === tightest.allowed && windowResult.waitMs === tightest.waitMs &&
           safePacePerHour !== null && (tightest.safePacePerHour === null || safePacePerHour < tightest.safePacePerHour))))) {
      tightest = windowResult;
    }
  }
  return tightest;
}

export const AUTO_CLAIM_DEFAULTS = {
  enabled: false, minRemainingWeeklyHoursToClaim: 36, expireRescueHours: 24, minUsedPctToRescueExpiry: 40,
};

export function evaluateResetDecision({ budget, telemetry, queuedWorkNeedsProvider = false, now = Date.now() }) {
  const policy = { ...AUTO_CLAIM_DEFAULTS, ...budget.autoClaim };
  const windows = telemetry.windows || [];
  const weekly = telemetry.windowWeekly || windows.find(window => window.id === 'weekly');
  const session = telemetry.window5h || windows.find(window => window.id === '5h');
  const weeklyHours = weekly?.hoursUntilReset ?? (weekly?.resetAt ? Math.max(0, (Date.parse(weekly.resetAt) - now) / HOUR) : null);
  const banked = (budget.bankedResets || []).filter(reset => Date.parse(reset.expiresAt) > now)
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  const hours = reset => reset ? (Date.parse(reset.expiresAt) - now) / HOUR : null;
  const result = (recommendation, reason, reset = null) => ({
    recommendation, reason, bestResetId: reset?.id ?? null,
    hoursUntilWeeklyReset: weeklyHours, hoursUntilResetExpiry: hours(reset ?? banked[0]),
  });
  const usedPct = window => window?.usedPct ?? (Number.isFinite(window?.remainingPct) ? 100 - window.remainingPct :
    (window?.ceiling > 0 && Number.isFinite(window.used) ? window.used / window.ceiling * 100 : null));
  const remainingPct = window => window?.remainingPct ?? (usedPct(window) === null ? null : 100 - usedPct(window));
  const low = weekly?.remaining === 0 || (remainingPct(weekly) !== null && remainingPct(weekly) <= (budget.reserveFloorPct ?? 15));
  const exhaustedSession = session?.remaining === 0 || remainingPct(session) === 0;
  const weeklyBank = banked.find(reset => reset.scope !== '5h');
  if (exhaustedSession && !low && (weekly?.remaining > 0 || remainingPct(weekly) > 0)) {
    return result('hold', 'The 5-hour window is exhausted and weekly quota remains', weeklyBank);
  }
  if (!banked.length) return result(low ? 'hold' : 'not_needed', 'No unexpired banked reset is available');
  const rescue = banked.find(reset => hours(reset) <= policy.expireRescueHours &&
    (reset.scope !== '5h' ? (weeklyHours === null || hours(reset) < weeklyHours) : true) &&
    Math.max(reset.scope === '5h' ? 0 : (usedPct(weekly) ?? 0),
      reset.scope === 'weekly' ? 0 : (usedPct(session) ?? 0)) >= policy.minUsedPctToRescueExpiry);
  if (rescue) return result('rescue_expiring', 'A banked reset expires soon and the affected window has enough observed usage', rescue);
  if (!low) return result('not_needed', 'Weekly quota is above the reserve or its remaining quota is unknown', weeklyBank);
  if (!weeklyBank) return result('hold', 'No banked reset covers the weekly window');
  if (weeklyHours === null || weeklyHours < policy.minRemainingWeeklyHoursToClaim) {
    return result('hold', 'The weekly reset is near or its time is unknown', weeklyBank);
  }
  if (!queuedWorkNeedsProvider) return result('hold', 'No queued work currently needs this provider', weeklyBank);
  return result('claim_now', 'Weekly quota is at or below the reserve and queued work needs this provider', weeklyBank);
}
