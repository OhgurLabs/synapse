/**
 * Routine lifecycle scan lines. These fire on every heartbeat and every idle
 * pickup, which flooded journald (~100 lines/minute) during live runs.
 * State changes stay at info; the scan itself is debug.
 */
const ROUTINE_HEARTBEAT = new Set([
  'Heartbeat tick start',
  'Heartbeat tick end',
  'Heartbeat: checking project',
  'Heartbeat: processing task',
  'Heartbeat: FOUND executing task!',
  'Heartbeat: executing task check',
  'Heartbeat: checking executing task',
  'Pickup slot acquired',
  'Pickup slot released',
]);

export function isRoutineHeartbeat(message) {
  return ROUTINE_HEARTBEAT.has(message);
}

export function logHeartbeat(log, message, fields) {
  if (isRoutineHeartbeat(message)) log.debug(message, fields);
  else log.info(message, fields);
}
