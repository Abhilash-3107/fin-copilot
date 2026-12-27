import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api.js'
import { useOnUndone } from '../../lib/undone.js'

/**
 * The questions of a conversation's blocks, by block id: { data, error }, read from the ledger
 * each time, so an answer given in Check, or an undo, shows here too. `load(id)` reads one again.
 */
export function useQuestions(conversationId, ids) {
  const [found, setFound] = useState({})
  // Only the latest reading of each is taken.
  const asked = useRef(new Map())

  const load = useCallback(id => {
    const key = `${conversationId}/${id}`
    const mine = (asked.current.get(key) ?? 0) + 1
    asked.current.set(key, mine)
    const take = how => { if (asked.current.get(key) === mine) setFound(old => ({ ...old, [key]: how(old[key]) })) }
    setFound(old => (old[key]?.error ? { ...old, [key]: { ...old[key], error: null } } : old))
    api.get(`/chat/conversations/${conversationId}/questions/${id}`).then(
      data => take(() => ({ data, error: null })),
      error => take(old => ({ data: old?.data, error })),
    )
  }, [conversationId])

  const list = ids.join()
  useEffect(() => { for (const id of list ? list.split(',') : []) load(id) }, [list, load])
  useOnUndone(() => ids.forEach(load))

  return { get: id => found[`${conversationId}/${id}`], load }
}

/** The transactions of a reading that still wait. */
export const waitingIn = data => (data?.groups ?? []).filter(g => !g.answered).flatMap(g => g.transactions)
