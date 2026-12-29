// These phases have no execution or finalization in flight. Approval waits
// remain durable in the loop store and resume through the normal approval path.
export const INACTIVE_LOOP_PHASES = Object.freeze(['terminal', 'queued', 'awaiting_approval']);
