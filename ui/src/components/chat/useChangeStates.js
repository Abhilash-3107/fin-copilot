import { useEffect, useRef, useState } from 'react'
import { useApprovals } from '../../contexts/ApprovalsContext.jsx'
import { api } from '../../lib/api.js'
import { useOnUndone } from '../../lib/undone.js'

/** How each of `ids` stands: the request as it waits or as it ended, or undefined until read.
 * The server drops the rows of one that was not made: those seen are kept, so that it can
 * still be told from another that reads the same. */
export function useChangeStates(ids) {
  const { waiting } = useApprovals()
  const [found, setFound] = useState({})
  const [again, setAgain] = useState(0)
  useOnUndone(() => setAgain(n => n + 1))
  const pending = new Map(waiting.map(w => [w.id, w]))
  const ended = ids.filter(id => !pending.has(id)).join()

  useEffect(() => {
    let live = true
    const take = (id, request) => { if (live) setFound(old => ({ ...old, [id]: request })) }
    for (const id of ended.split(',').filter(Boolean)) {
      api.get(`/changes/${id}`).then(
        request => take(id, request),
        error => { if (error.status === 404) take(id, { status: 'gone' }) },
      )
    }
    return () => { live = false }
  }, [ended, again])

  const rows = useRef(new Map())
  return id => {
    const now = pending.has(id) ? { ...pending.get(id), status: 'pending' } : found[id]
    if (now?.rows?.length) rows.current.set(id, now.rows)
    return now && !now.rows?.length && rows.current.has(id) ? { ...now, rows: rows.current.get(id) } : now
  }
}
