/**
 * Active-task labels for the header agent badge.
 *
 * While an agent is planning or executing, the pill can show a short task
 * label beside the model name. Idle, paused, and reviewing agents stay on
 * the model string, so both fields are null.
 */

const MILESTONE_TOKEN = /^M\d+-[A-Za-z0-9]+/;
const FALLBACK_LIMIT = 16;

/**
 * Leading milestone token (M2-Viewer, M3-T1), kept whole even past 16
 * characters. Otherwise the trimmed title, sliced to 16 characters.
 *
 * @param {unknown} title
 * @returns {string}
 */
export function taskShortname(title) {
  const trimmed = typeof title === 'string' ? title.trim() : '';
  if (!trimmed) return '';
  const match = MILESTONE_TOKEN.exec(trimmed);
  if (match) return match[0];
  return trimmed.slice(0, FALLBACK_LIMIT);
}

/**
 * @param {{ paused?: boolean, cookie?: { type?: string }|null, title?: unknown }} [input]
 * @returns {{ activeTaskShortname: string|null, activeTaskTitle: string|null }}
 */
export function resolveActiveTaskLabel({ paused, cookie, title } = {}) {
  if (paused || !cookie || (cookie.type !== 'planning' && cookie.type !== 'executing')) {
    return { activeTaskShortname: null, activeTaskTitle: null };
  }
  const full = typeof title === 'string' ? title.trim() : '';
  if (!full) return { activeTaskShortname: null, activeTaskTitle: null };
  const shortname = taskShortname(full);
  return {
    activeTaskShortname: shortname || null,
    activeTaskTitle: full,
  };
}
