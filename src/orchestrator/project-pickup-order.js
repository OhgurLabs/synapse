/**
 * Allocation-weighted project pickup with an anti-monopoly cap.
 *
 * seekAndExecute draws a primary project by allocation, then walks that
 * project first. Without a cap, a dominant allocation is selected on every
 * poll while a peer with queued work sits past the stagnation threshold
 * (PROJECT_MONOPOLY / STALLED_PROJECT).
 *
 * While any other admitted project has queued work and is starved past the
 * threshold, a draw that repeats the previous pickup — or that lands on a
 * non-starved project while a pickup was already recorded (previousPickupId
 * set, or the project reports newPickups > 0) — is redirected to the
 * longest-stagnant starved peer. That prevents two recently picked projects
 * from alternating forever while a queued peer waits. When no peer is
 * starved, the weighted draw may still prefer a dominant project, including
 * consecutively (D08). Allocation 0 and sealed projects are not admitted — a
 * deliberate pause is not starvation (D03).
 *
 * Pure: the caller threads previousPickupId. This module does not record it.
 */

/** Same transient window as architect/execution starvation (15 min). A 45 min stall is past it. */
export const PICKUP_STAGNATION_THRESHOLD_MS = 15 * 60 * 1000;

function allocationWeight(project) {
  const raw = project?.allocation ?? 100;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function isAdmitted(project) {
  if (!project || project.sealed === true) return false;
  if (project.id == null || project.id === '') return false;
  return allocationWeight(project) > 0;
}

function admit(projects) {
  const seen = new Set();
  const admitted = [];
  for (const project of projects || []) {
    if (!isAdmitted(project) || seen.has(project.id)) continue;
    seen.add(project.id);
    admitted.push(project);
  }
  return admitted;
}

function resolveThreshold(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : PICKUP_STAGNATION_THRESHOLD_MS;
}

function unitRoll(random) {
  const roll = typeof random === 'function' ? Number(random()) : NaN;
  if (!Number.isFinite(roll) || roll <= 0) return 0;
  if (roll >= 1) return 1 - Number.EPSILON;
  return roll;
}

/**
 * True when this project has queued work and the caller marked it starved,
 * or its queued-work wait has reached the stagnation threshold.
 */
export function projectIsPickupStarved(project, stagnationThresholdMs = PICKUP_STAGNATION_THRESHOLD_MS) {
  if (!isAdmitted(project) || project.hasQueuedWork !== true) return false;
  if (project.starved === true) return true;
  const wait = Number(project.stagnantMs);
  return Number.isFinite(wait) && wait >= resolveThreshold(stagnationThresholdMs);
}

/**
 * Match seekAndExecute's historical draw: random * total, subtract weights
 * until the remainder is <= 0. A roll of 0 selects the first admitted project.
 * If the roll never crosses (only possible for a non-unit roll we already
 * clamp), keep the first project — the old inline loop did the same.
 */
function weightedDraw(admitted, random) {
  const total = admitted.reduce((sum, project) => sum + allocationWeight(project), 0);
  let draw = unitRoll(random) * total;
  let primary = admitted[0];
  for (const project of admitted) {
    draw -= allocationWeight(project);
    if (draw <= 0) {
      primary = project;
      break;
    }
  }
  return primary;
}

function stagnantWaitMs(project) {
  const n = Number(project?.stagnantMs);
  return Number.isFinite(n) ? n : 0;
}

function rotatedOrder(admitted, previousPickupId) {
  if (previousPickupId == null) return admitted.slice();
  const start = admitted.findIndex(project => project.id === previousPickupId);
  const origin = start < 0 ? 0 : start;
  const order = [];
  for (let step = 1; step <= admitted.length; step++) {
    order.push(admitted[(origin + step) % admitted.length]);
  }
  return order;
}

/**
 * Pick the starved peer with the greatest stagnantMs, breaking ties by the
 * existing rotate order so equal waits advance fairly around the roster.
 */
function longestStagnantPeer(admitted, previousPickupId, starvedPeers) {
  const starvedIds = new Set(starvedPeers.map(project => project.id));
  let best = null;
  let bestWait = -Infinity;
  for (const candidate of rotatedOrder(admitted, previousPickupId)) {
    if (candidate.id === previousPickupId) continue;
    if (!starvedIds.has(candidate.id)) continue;
    const wait = stagnantWaitMs(candidate);
    if (best === null || wait > bestWait) {
      best = candidate;
      bestWait = wait;
    }
  }
  return best ?? starvedPeers[0];
}

/**
 * @param {object} args
 * @param {Array<{ id: string, allocation?: number, sealed?: boolean, hasQueuedWork?: boolean, starved?: boolean, stagnantMs?: number, newPickups?: number }>} args.projects
 * @param {string|null} [args.previousPickupId]
 * @param {number} [args.stagnationThresholdMs]
 * @param {() => number} [args.random] unit interval; default Math.random
 * @returns {{ primary: object|null, projects: object[], monopolyBlocked: boolean }}
 */
export function orderProjectsForPickup({
  projects,
  previousPickupId = null,
  stagnationThresholdMs = PICKUP_STAGNATION_THRESHOLD_MS,
  random = Math.random,
} = {}) {
  const admitted = admit(projects);
  if (admitted.length === 0) {
    return { primary: null, projects: [], monopolyBlocked: false };
  }

  const threshold = resolveThreshold(stagnationThresholdMs);
  const drawn = weightedDraw(admitted, random);
  const drawnIsStarved = projectIsPickupStarved(drawn, threshold);
  const starvedPeers = admitted.filter(project =>
    project.id !== previousPickupId && projectIsPickupStarved(project, threshold)
  );
  const drawnRepeatsPrevious = drawn.id === previousPickupId;
  const drawnHasRecentPickup = previousPickupId != null || Number(drawn.newPickups) > 0;
  const monopolyBlocked = starvedPeers.length > 0
    && (drawnRepeatsPrevious || (!drawnIsStarved && drawnHasRecentPickup));
  const primary = monopolyBlocked
    ? longestStagnantPeer(admitted, previousPickupId, starvedPeers)
    : drawn;
  return {
    primary,
    projects: [primary, ...admitted.filter(project => project.id !== primary.id)],
    monopolyBlocked,
  };
}
