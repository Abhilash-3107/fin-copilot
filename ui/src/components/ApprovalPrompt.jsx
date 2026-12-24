import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import ChangeRow from './ChangeRows.jsx'
import { Button, InlineError, Input, Skeleton } from './ui'
import { useApprovals } from '../contexts/ApprovalsContext.jsx'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { api } from '../lib/api.js'
import { askedBy, said } from '../lib/assistant.js'
import { parseStoredTime } from '../lib/dates.js'
import { couldnt } from '../lib/errors.js'
import { useUndo } from '../lib/undo.js'
import { announceDecided, useOnUndone } from '../lib/undone.js'

const FIRST = 5
// A button can arrive under a finger that is still tapping "Review": nothing is answered
// until it has been on screen long enough to be seen.
export const SEEN_MS = 500
const LABELS = new Set(['Category', 'Subcategory'])

const isPast = time => time != null && parseStoredTime(time).getTime() <= Date.now()

// How a request that is no longer waiting reads. `reason` is the server's own, when it
// refused an answer given here.
function endedWords({ status, answered, undone, reason }) {
  if (undone) return 'Undone.'
  if (answered === 'applied') return 'Done.'
  if (answered === 'cancelled') return 'Declined. Nothing was changed.'
  switch (status) {
    case 'applied': return 'Already approved.'
    case 'reverted': return 'Approved, and undone since.'
    case 'expired': return 'This request lapsed. Nothing was changed.'
    // The server's own word for "asked" is not one the app uses.
    case 'stale': return (reason && !/propos/i.test(reason) && reason) || 'What it would change is different now, so nothing was changed. Ask for it again.'
    case 'cancelled': return reason || 'This request was declined or could not be done.'
    default: return 'This request is no longer here.'
  }
}

/**
 * One request from an assistant, with its answer: the content alone, to be put in a dialog
 * or a conversation.
 *
 * - change: anything with the request's `id`. Another id starts over.
 * - onDecided({ id, status }): called once an answer given here has ended the request.
 * - onSuggest(text): when given, offers "Suggest something else". It answers nothing.
 *
 * No key approves. Inside a <dialog> the keyboard starts on Decline; elsewhere it is left
 * where it is.
 */
export default function ApprovalPrompt({ change, onDecided, onSuggest }) {
  return <Prompt key={change.id} id={change.id} onDecided={onDecided} onSuggest={onSuggest} />
}

function Prompt({ id, onDecided, onSuggest }) {
  const { hidden } = usePrivacy()
  const { waiting, refresh } = useApprovals()
  const undo = useUndo()
  const [detail, setDetail] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [without, setWithout] = useState(() => new Set())
  const [all, setAll] = useState(false)
  // Which button's answer is on its way.
  const [busy, setBusy] = useState(null)
  const sending = useRef(false)
  const [refusal, setRefusal] = useState(null)
  const [answered, setAnswered] = useState(null)
  const [reason, setReason] = useState(null)
  const [undone, setUndone] = useState(false)
  const [, setNow] = useState(0)
  const root = useRef(null)
  const decline = useRef(null)
  const ending = useRef(null)
  const hadFocus = useRef(false)
  const coverId = useId()

  // The rows of an ended request are dropped by the server: the ones shown stay.
  const take = useCallback(data => {
    setDetail(old => (old && !data.rows?.length ? { ...data, rows: old.rows } : data))
  }, [])
  const fetchDetail = useCallback(() => api.get(`/changes/${id}`), [id])

  const load = useCallback(() => {
    setLoadError(null)
    return fetchDetail().then(take, error => {
      if (error.status === 404) setDetail(old => ({ rows: [], ...old, status: 'gone' }))
      else setLoadError(error)
    })
  }, [fetchDetail, take])
  useEffect(() => { load() }, [load])

  // Gone from the list of what waits: it was answered somewhere else, or lapsed.
  const listed = waiting.some(w => w.id === id)
  const seen = useRef(false)
  useEffect(() => {
    if (listed) seen.current = true
    else if (seen.current && !sending.current) {
      seen.current = false
      load()
    }
  }, [listed, load])

  const lapses = detail?.status === 'pending' ? detail.expires_at : null
  useEffect(() => {
    if (!lapses) return undefined
    const left = parseStoredTime(lapses).getTime() - Date.now()
    // A timer cannot wait longer than this.
    if (left <= 0 || left > 2 ** 31 - 1) return undefined
    const timer = setTimeout(() => setNow(n => n + 1), left)
    return () => clearTimeout(timer)
  }, [lapses])

  useOnUndone(({ ids }) => { if (ids.includes(id)) setUndone(true) })

  const status = detail?.status === 'pending' && isPast(detail.expires_at) ? 'expired' : detail?.status
  const pending = status === 'pending'

  const shownAt = useRef(0)
  useEffect(() => { if (pending) shownAt.current = performance.now() }, [pending])

  // In a dialog the keyboard starts on Decline, once there is one.
  useEffect(() => {
    const dialog = root.current?.closest('dialog')
    if (pending && dialog && (document.activeElement === dialog || document.activeElement === document.body)) {
      decline.current?.focus({ preventScroll: true })
    }
  }, [pending])

  // The buttons go when it ends, and the keyboard would go with them.
  useEffect(() => {
    if (status && !pending && hadFocus.current) {
      hadFocus.current = false
      ending.current?.focus({ preventScroll: true })
    }
  }, [status, pending])

  const rows = detail?.rows ?? []
  const ids = rows.map(r => r.transaction_id).filter(Boolean)

  async function answer(key, approve, remember) {
    if (sending.current || performance.now() - shownAt.current < SEEN_MS) return
    sending.current = true
    setBusy(key)
    setRefusal(null)
    hadFocus.current = root.current.contains(document.activeElement)
    try {
      const body = { approve, without: approve ? [...without] : [], ...(remember && { remember }) }
      const done = await api.post(`/changes/${id}/decide`, body)
      setAnswered(done.status)
      take(await fetchDetail().catch(() => ({ ...detail, status: done.status, can_undo: false })))
      announceDecided(ids)
      refresh()
      onDecided?.({ id, status: done.status })
    } catch (e) {
      // Whether it still waits is for the server to say.
      const now = await fetchDetail().catch(error => (error.status === 404 ? { status: 'gone', rows: [] } : null))
      if (now && now.status !== 'pending') {
        setReason(e.status === 409 ? e.message : null)
        take(now)
        announceDecided(ids)
        refresh()
        onDecided?.({ id, status: now.status })
      } else {
        setRefusal(e.status && e.status < 500 ? e.message : couldnt('do that', e))
      }
    } finally {
      sending.current = false
      setBusy(null)
    }
  }

  // The rows that go together tick and untick as one.
  function toggle(row) {
    const group = [row.transaction_id, ...(row.together ?? [])]
    setWithout(old => {
      const next = new Set(old)
      const leave = !old.has(row.transaction_id)
      for (const each of group) {
        if (leave) next.add(each)
        else next.delete(each)
      }
      return next
    })
  }

  // A key held down from the last screen presses nothing here.
  function held(event) {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
  }

  if (!detail) {
    return loadError
      ? <InlineError what="this request" error={loadError} onRetry={load} />
      : <Skeleton lines={3} label="Loading the request" />
  }

  const shown = all ? rows : rows.slice(0, FIRST)
  const kept = ids.filter(each => !without.has(each)).length
  const tickable = pending && detail.can_leave_out
  // A category given, not one taken away with its transaction or its pair.
  const relabels = rows.some(r => r.transaction_id && r.facts.some(f => LABELS.has(f.fact) && f.after != null))
  const heavy = detail.tier === 'heavy'
  // A heavy change that says nothing of its own still says how it is taken back.
  const consequence = detail.consequence || (heavy && pending ? 'A restore point is saved before this is done.' : null)
  // A request that has ended names its asker as the list of changes does.
  const who = detail.actor ?? detail.asked_by
  const conversation = detail.can_always && detail.origin === 'chat' && detail.conversation_id
  const waits = name => ({ loading: busy === name, 'aria-disabled': busy && busy !== name ? true : undefined })

  return (
    <div ref={root} onKeyDownCapture={held}>
      {who && (
        <p className="text-sm text-muted">
          <span>Asked by {askedBy(who)}</span>
          {/* The sentence below is in the past tense, as the list of changes says it. */}
          {pending && <span>. Nothing has changed yet.</span>}
        </p>
      )}
      {detail.summary && (
        <p dir="auto" className="mt-1 text-base font-medium text-ink [overflow-wrap:anywhere]">{said(detail.summary, hidden)}</p>
      )}
      {consequence && (
        <div className="mt-3 flex items-start gap-2 rounded-control border border-warning p-3">
          <AlertTriangle size={16} aria-hidden="true" className="mt-1 shrink-0 text-warning" />
          <p dir="auto" className="min-w-0 text-base text-ink [overflow-wrap:anywhere]">{said(consequence, hidden)}</p>
        </div>
      )}
      {pending && relabels && (
        <p className="mt-2 text-sm text-muted">Finance Copilot may categorise similar transactions again because of this.</p>
      )}
      {rows.length > 0 && (
        <ul aria-label="What changes" className="mt-3 divide-y divide-rule">
          {shown.map((row, i) => (
            <ChangeRow
              key={row.transaction_id ?? `${row.name}-${i}`}
              row={row}
              hidden={hidden}
              select={tickable && row.transaction_id ? {
                checked: !without.has(row.transaction_id),
                disabled: Boolean(busy),
                onChange: () => toggle(row),
              } : undefined}
            />
          ))}
        </ul>
      )}
      {rows.length > FIRST && (
        <Button size="sm" variant="ghost" className="-ml-3 mt-1" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `See all ${rows.length}`}
        </Button>
      )}

      {/* In a dialog it stays at the foot while the rows scroll under it. */}
      <div className="sticky bottom-0 mt-3 border-t border-rule bg-surface pt-3 in-[dialog]:-bottom-5 in-[dialog]:-mb-5 in-[dialog]:pb-5">
        {pending ? (
          <>
            {refusal && <p role="alert" className="mb-2 text-sm text-negative">{refusal}</p>}
            {detail.can_always && (
              <p id={coverId} className="mb-3 text-sm text-muted">
                Always allow covers this kind of change, one payee or thing at a time, for{' '}
                {detail.origin === 'chat' ? 'the assistant in this app' : 'every connected assistant'}.
                You can remove it in Settings, under Assistant.
                {conversation && ' Allow in this conversation covers the same, here only.'}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {onSuggest && <Suggest onSuggest={onSuggest} />}
              <Button ref={decline} data-autofocus className="max-sm:flex-1" {...waits('decline')} onClick={() => answer('decline', false)}>Decline</Button>
              {conversation && (
                <Button className="max-sm:flex-1" aria-describedby={coverId} {...waits('conversation')} onClick={() => answer('conversation', true, 'conversation')}>
                  Allow in this conversation
                </Button>
              )}
              {detail.can_always && (
                <Button className="max-sm:flex-1" aria-describedby={coverId} disabled={ids.length > 0 && kept === 0} {...waits('always')} onClick={() => answer('always', true, 'always')}>
                  Always allow
                </Button>
              )}
              <Button
                variant={heavy ? 'danger' : 'primary'}
                className="max-sm:flex-1"
                disabled={ids.length > 0 && kept === 0}
                {...waits('approve')}
                onClick={() => answer('approve', true)}
              >
                {tickable && without.size > 0 ? `Approve ${kept} of ${ids.length}` : 'Approve'}
              </Button>
            </div>
          </>
        ) : (
          <div className="flex min-h-11 flex-wrap items-center gap-3">
            <p ref={ending} tabIndex={-1} role="status" className="min-w-0 rounded-control text-base text-ink [overflow-wrap:anywhere]">
              {said(endedWords({ status, answered, undone, reason }), hidden)}
            </p>
            {!undone && status === 'applied' && detail.can_undo && (
              // The second click of a double click on Approve must not land here as Undo.
              <Button size="sm" onClick={event => { if (event.detail < 2) undo([id]) }}>Undo</Button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function Suggest({ onSuggest }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const box = useRef(null)
  useEffect(() => { if (open) box.current?.focus() }, [open])

  function send(event) {
    event.preventDefault()
    if (!text.trim()) return
    onSuggest(text.trim())
    setText('')
    setOpen(false)
  }

  if (!open) {
    return <Button variant="ghost" className="mr-auto" onClick={() => setOpen(true)}>Suggest something else</Button>
  }
  return (
    <form onSubmit={send} className="flex w-full gap-2">
      <Input ref={box} aria-label="Suggest something else" value={text} onChange={e => setText(e.target.value)} />
      <Button type="submit">Send</Button>
    </form>
  )
}
