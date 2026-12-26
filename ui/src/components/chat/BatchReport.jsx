import { useEffect, useState } from 'react'
import { endedWords } from '../ApprovalPrompt.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { api } from '../../lib/api.js'
import { said } from '../../lib/assistant.js'
import { couldnt } from '../../lib/errors.js'

// How often a change whose answer was lost is read again until it can be.
const CHECK_MS = 2000

const read = id => api.get(`/changes/${id}`).catch(error => (error.status === 404 ? { status: 'gone' } : null))

/** Decline a change that was never opened, and return what a card's `decide` returns. */
export async function declineById(id) {
  try {
    await api.post(`/changes/${id}/decide`, { approve: false, without: [] })
    return { ok: true }
  } catch (error) {
    const unheard = !error.status || error.status >= 500
    const now = await read(id)
    if (now && now.status !== 'pending') {
      return { ok: now.status === 'cancelled', why: endedWords({ status: now.status, reason: now.reason }) }
    }
    return { ok: false, unheard, unread: !now, why: unheard ? couldnt('do that', error) : error.message }
  }
}

/**
 * What became of several answered together, where one of them stopped it:
 * { approve, done: [name], stopped: { id, name, why, unheard, unread }, left: [name] }.
 * Where no reply came for that one, it says so, and then what the change itself says once
 * it can be read. `request` is how it stands on the screen around this.
 */
export default function BatchReport({ report, request, onFound }) {
  const { hidden } = usePrivacy()
  const { approve, done, stopped, left } = report
  const [found, setFound] = useState(null)

  // Nothing could be read: ask until something can.
  const unread = Boolean(stopped.unheard && stopped.unread)
  useEffect(() => {
    setFound(null)
    if (!unread) return undefined
    let live = true
    let timer
    const ask = async () => {
      const now = await read(stopped.id)
      if (!live) return
      if (!now) { timer = setTimeout(ask, CHECK_MS); return }
      setFound(now)
      if (now.status !== 'pending') onFound()
    }
    timer = setTimeout(ask, CHECK_MS)
    return () => { live = false; clearTimeout(timer) }
  }, [report]) // eslint-disable-line react-hooks/exhaustive-deps

  // The change's own word: decided since, whatever was heard at the time.
  const truth = stopped.unheard
    ? [request, found].find(each => each && each.status !== 'pending') ?? (unread ? found : { status: 'pending' })
    : null
  const wanted = approve ? 'applied' : 'cancelled'
  const made = truth?.status === wanted
  const How = approve ? 'Approved' : 'Declined'
  const how = How.toLowerCase()

  let middle
  if (!stopped.unheard) middle = `Not ${how}: ${stopped.name}. ${stopped.why}`
  else if (!truth) middle = `No answer came back for ${stopped.name}. It may or may not have been ${how}.`
  else if (truth.status === 'pending') middle = `No answer came back for ${stopped.name}. It is still waiting.`
  else if (!made) middle = `Not ${how}: ${stopped.name}. ${endedWords({ status: truth.status, reason: truth.reason })}`
  const names = made ? [...done, stopped.name] : done

  const words = [
    names.length > 0 && `${How}: ${names.join(', ')}.`,
    middle,
    left.length > 0 && `Not tried: ${left.join(', ')}.`,
  ].filter(Boolean).join(' ')
  return <p role="alert" className="mb-2 text-sm text-ink [overflow-wrap:anywhere]">{said(words, hidden)}</p>
}
