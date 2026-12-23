/**
 * Allocation-aware local-slot fairness.
 *
 * Share is computed only among projects that are not sealed and have
 * allocation > 0, and only among those that currently demand a slot
 * (queued work or slots already held). Allocation 0 and sealed projects
 * are excluded from that share and never reserve a slot (D03: a deliberate
 * pause is not starvation).
 *
 * share = allocation / sum(allocation)
 * floorShare = floor(totalSlots * share)
 * ceilShare = max(floorShare, ceil(totalSlots * share))
 *
 * Deny when this project already holds >= ceilShare and any other demanding
 * project has queued work and is under its own floor. If no such peer
 * exists, allow — a lone demanding project may hold every slot.
 */

function positiveAllocation(project) {
  const allocation = Number(project?.allocation);
  return Number.isFinite(allocation) && allocation > 0 ? allocation : 0;
}

function slotCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * floor(totalSlots * allocation / allocSum) and ceil of the same ratio.
 * Multiply before dividing so integer allocations stay exact.
 */
function shareBounds(totalSlots, allocation, allocSum) {
  const scaled = (totalSlots * allocation) / allocSum;
  const floorShare = Math.floor(scaled);
  const ceilShare = Math.max(floorShare, Math.ceil(scaled));
  return { floorShare, ceilShare };
}

/**
 * @param {object} args
 * @param {string} args.projectId
 * @param {number} args.slotsHeld slots this project already holds
 * @param {number} args.totalSlots local-inference slot pool; non-positive / non-integer allows
 * @param {Array<{ id: string, allocation: number, slotsHeld: number, hasQueuedWork: boolean, sealed?: boolean }>} args.projects
 * @returns {boolean} true if this project may take another slot
 */
export function projectMayTakeSlot({ projectId, slotsHeld, totalSlots, projects } = {}) {
  if (!Number.isInteger(totalSlots) || totalSlots < 1) return true;

  const roster = Array.isArray(projects) ? projects : [];
  const self = roster.find(project => project && project.id === projectId);
  // Excluded from the share, and never granted a slot of their own.
  if (self && (self.sealed === true || positiveAllocation(self) === 0)) return false;

  const participating = roster.filter(project =>
    project && project.sealed !== true && positiveAllocation(project) > 0
  );
  if (!participating.some(project => project.id === projectId)) return true;

  const callerHeld = Number.isFinite(Number(slotsHeld))
    ? slotCount(slotsHeld)
    : slotCount(self?.slotsHeld);

  const demanding = participating.filter(project => {
    if (project.hasQueuedWork === true) return true;
    if (project.id === projectId) return callerHeld > 0;
    return slotCount(project.slotsHeld) > 0;
  });
  if (demanding.length === 0) return true;

  const allocSum = demanding.reduce((sum, project) => sum + positiveAllocation(project), 0);
  if (!(allocSum > 0)) return true;

  const caller = demanding.find(project => project.id === projectId)
    || participating.find(project => project.id === projectId);
  if (!caller) return true;

  const effectiveFloor = (project) => {
    const { floorShare } = shareBounds(totalSlots, positiveAllocation(project), allocSum);
    // When slots >= demanding active projects (>= 2 slots), guarantee every active
    // minority project at least 1 slot instead of starving at floorShare = 0.
    return totalSlots >= 2 && demanding.length <= totalSlots
      ? Math.max(1, floorShare)
      : floorShare;
  };
  const { ceilShare } = shareBounds(totalSlots, positiveAllocation(caller), allocSum);
  const callerFloor = effectiveFloor(caller);
  if (callerHeld < callerFloor) return true;

  let peerUnderFloor = false;
  let totalWithPeerFloors = callerHeld;
  for (const peer of demanding) {
    if (peer.id === projectId) continue;
    const held = slotCount(peer.slotsHeld);
    if (peer.hasQueuedWork === true) {
      const floor = effectiveFloor(peer);
      if (held < floor) peerUnderFloor = true;
      totalWithPeerFloors += Math.max(held, floor);
    } else {
      totalWithPeerFloors += held;
    }
  }
  if (!peerUnderFloor) return true;
  if (callerHeld >= ceilShare) return false;
  return (totalWithPeerFloors + 1) <= totalSlots;
}
