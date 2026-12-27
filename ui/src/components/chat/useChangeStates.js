import { useEffect, useRef, useState } from 'react'
import { useApprovals } from '../../contexts/ApprovalsContext.jsx'
import { api } from '../../lib/api.js'
import { useOnUndone } from '../../lib/undone.js'

/**
 * How each of `ids` stands: the request as it waits or as it ended, or undefined until read.
 * The list of what waits says nothing of the rows, so each waiting change is read once for
 * them. The server drops the rows of one that was not made: those seen are kept, so that it
 * can still be told from another that reads the same.
 */
export function useChangeStates(ids) {
  const { waiting } = useApprovals()
  const [found, setFound] = useState({})
  const [again, setAgain] = useState(0)
  useOnUndone(() => setAgain(n => n + 1))
  const pending = new Map(waiting.map(w => [w.id, w]))
  const ended = ids.filter(id => !pending.has(id)).join()

  const rows = useRef(new Map())
  const reading = useRef(new Set())
  const [, setRead] = useState(0)
  // One that could not be read is asked for again when the list next is.
  useEffect(() => {
    for (const id of ids.filter(each => pending.has(each))) {
      if (rows.current.has(id) || reading.current.has(id)) continue
      reading.current.add(id)
      api.get(`/changes/${id}`)
        .then(change => { rows.current.set(id, change.rows ?? []); setRead(n => n + 1) }, () => {})
        .finally(() => reading.current.delete(id))
    }
  }, [waiting, ids.join()]) // eslint-disable-line react-hooks/exhaustive-deps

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

  return id => {
    const now = pending.has(id) ? { ...pending.get(id), status: 'pending' } : found[id]
    if (now?.rows?.length) rows.current.set(id, now.rows)
    return now && !now.rows?.length && rows.current.get(id)?.length ? { ...now, rows: rows.current.get(id) } : now
  }
}
