import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api.js'
import { useOnUndone } from '../../lib/undone.js'

/**
 * The questions of a conversation's blocks, by block id: { data, error }, read from the ledger
 * each time, so an answer given in Check, or an undo, shows here too. `load(id)` reads one
 * again; `again` says that one which failed is being read once more.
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
    setFound(old => (old[key]?.error ? { ...old, [key]: { data: old[key].data, error: null, again: true } } : old))
    api.get(`/chat/conversations/${conversationId}/questions/${id}`).then(
      data => take(() => ({ data, error: null })),
      error => take(old => ({ data: old?.data, error })),
    )
  }, [conversationId])

  const list = ids.join()
  useEffect(() => { for (const id of list ? list.split(',') : []) load(id) }, [list, load])
  useOnUndone(() => ids.forEach(load))
  // Answered in another tab meanwhile: read again on coming back, before a pick can replace it.
  useEffect(() => {
    if (!list) return undefined
    const again = () => { if (!document.hidden) list.split(',').forEach(load) }
    window.addEventListener('focus', again)
    document.addEventListener('visibilitychange', again)
    return () => {
      window.removeEventListener('focus', again)
      document.removeEventListener('visibilitychange', again)
    }
  }, [list, load])

  return { get: id => found[`${conversationId}/${id}`], load }
}

/** The transactions of a reading that still wait. */
export const waitingIn = data => (data?.groups ?? []).filter(g => !g.answered).flatMap(g => g.transactions)
/**
 * How many the person has answered. `total` counts those that wait and those truly answered,
 * listed or not: a payee part of whose transactions were answered lists only the rest.
 */
export const answeredIn = data => Math.max(0, (data?.total ?? 0) - waitingIn(data).length)
/** A block that is not in the conversation any more. */
export const isGone = read => read?.error?.status === 404
