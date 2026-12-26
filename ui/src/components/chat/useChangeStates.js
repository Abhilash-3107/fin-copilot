import { useEffect, useState } from 'react'
import { useApprovals } from '../../contexts/ApprovalsContext.jsx'
import { api } from '../../lib/api.js'
import { useOnUndone } from '../../lib/undone.js'

/** How each of `ids` stands: the request as it waits or as it ended, or undefined until read. */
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

  return id => (pending.has(id) ? { ...pending.get(id), status: 'pending' } : found[id])
}
