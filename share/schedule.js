// When a publisher sends (specification §4), as the app's PublishSchedule and
// its names rule do it: a state frame at once when what shows changes, within
// 50 ms of a challenge, otherwise a second after the last frame; never more
// than ten a second; names after a state frame, at most once in two seconds.

export const HEARTBEAT_MS = 1000;
export const SHORTEST_GAP_MS = 100;
export const COLLECT_MS = 50;
export const NAMES_GAP_MS = 2000;

/** Whether a state frame is due. `lastSent` null: nothing sent on this socket yet. */
export function isDue({ now, lastSent, changed, challengedAt }) {
  if (lastSent === null) return true;
  const waited = now - lastSent;
  if (waited < SHORTEST_GAP_MS) return false;
  if (changed || waited >= HEARTBEAT_MS) return true;
  return challengedAt !== null && now - challengedAt >= COLLECT_MS;
}

/**
 * Whether a names frame follows the state frame just sent. `namesSent` is
 * `{revision, at}` for this socket, or null.
 */
export function namesDue({ now, revision, namesSent, wantsNames }) {
  if (revision === 0) return false;
  if (namesSent !== null && now - namesSent.at < NAMES_GAP_MS) return false;
  return namesSent === null || namesSent.revision !== revision || wantsNames;
}

/** The revision after `revision`: 0 is never reached again once names have been sent. */
export function nextRevision(revision) {
  return revision === 0xffff ? 1 : revision + 1;
}

/** What must be sent at once when it changes: the link, and every listed input with its lamps. */
export function visible(table) {
  return [table.link ? 1 : 0, ...table.entries.flatMap((e) => [e.input, e.lamps])].join(',');
}
