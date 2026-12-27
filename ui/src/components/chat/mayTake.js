/**
 * Whether the keyboard may be moved inside `root`: only from within it, or from nowhere. Never
 * out of the message box, or anything else the person has gone on to.
 */
export function mayTake(root) {
  const at = document.activeElement
  return !at || at === document.body || Boolean(root?.contains(at))
}
