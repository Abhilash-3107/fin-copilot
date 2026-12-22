// Whether an answer given on this page can still be taken back. The server keeps the last
// `answers` answers and the last `days` days (review_undo.py), and says so in the queue counts;
// the page asks it, so the numbers live in one place. Until the server has said, nothing is hidden.
const DAY_MS = 24 * 60 * 60 * 1000

/** `entries` is the page's undo list, oldest first; `index` is the one asked about. */
export function canStillUndo(entries, index, now, retain) {
  if (index < 0 || index >= entries.length) return false
  const { days, answers } = retain ?? {}
  if (days != null && now - entries[index].at >= days * DAY_MS) return false
  if (answers != null && entries.length - 1 - index >= answers) return false
  return true
}
