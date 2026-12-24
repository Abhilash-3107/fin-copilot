import { useEffect, useRef } from 'react'

// An undo can be asked for from a message, long after the screen that raised it has given
// way to another, so whatever shows the ledger listens for it and reads again.
export const UNDONE_EVENT = 'fc:undone'

/** `detail` is { ids: the changes undone, transactions: the ids of what went back }. */
export function announceUndone(detail) {
  window.dispatchEvent(new CustomEvent(UNDONE_EVENT, { detail }))
}

// A change approved or declined here (and not by editing a screen) is read the same way.
export function announceDecided(transactions = []) {
  announceUndone({ ids: [], transactions, decided: true })
}

export function useOnUndone(fn) {
  const latest = useRef(fn)
  latest.current = fn
  useEffect(() => {
    const listen = event => latest.current(event.detail)
    window.addEventListener(UNDONE_EVENT, listen)
    return () => window.removeEventListener(UNDONE_EVENT, listen)
  }, [])
}
