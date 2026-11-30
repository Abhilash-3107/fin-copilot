import { useCallback, useRef, useState } from 'react'

// One row of a list works at a time. `run(id, work)` starts `work` and marks that
// row busy until it settles; a second press while any row is busy is ignored, so a
// held key or a double click cannot send the request twice. The row's controls stay
// enabled (a disabled control drops keyboard focus to the page); callers say
// `aria-busy` on them instead.
export function useBusyId() {
  const [busyId, setBusyId] = useState(null)
  const active = useRef(false)

  const run = useCallback(async (id, work) => {
    if (active.current) return
    active.current = true
    setBusyId(id)
    try {
      await work()
    } finally {
      active.current = false
      setBusyId(null)
    }
  }, [])

  return { busyId, run }
}
