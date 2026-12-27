import { useCallback, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import { AlertTriangle, ChevronRight } from 'lucide-react'
import ChangeRow from './ChangeRows.jsx'
import { Button, InlineError, Input, Skeleton } from './ui'
import { cx } from './ui/cx.js'
import { useApprovals } from '../contexts/ApprovalsContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { api } from '../lib/api.js'
import { askedBy, said } from '../lib/assistant.js'
import { parseStoredTime } from '../lib/dates.js'
import { couldnt } from '../lib/errors.js'
import { useUndo } from '../lib/undo.js'
import { announceDecided, useOnUndone } from '../lib/undone.js'

const FIRST = 5
// How often it asks again when an answer got none and nothing could be read.
const CHECK_MS = 2000
// A button can arrive under a finger that is still tapping "Review": nothing is answered
// until it has been on screen long enough to be seen.
export const SEEN_MS = 500

const isPast = time => time != null && parseStoredTime(time).getTime() <= Date.now()

// What an answer asked to be remembered, and how to say it.
const REMEMBERED = { always: 'always allowed', conversation: 'allowed in this conversation' }
const FROM_NOW_ON = { always: 'always allowed from now on', conversation: 'allowed from now on in this conversation' }

// How a request that is no longer waiting reads. `reason` is the server's own.
// `remembered` is { how, covers }.
export function endedWords({ status, answered, remembered, undone, reason, decidedBy }) {
  if (undone) return remembered ? `Undone. This is still ${REMEMBERED[remembered.how]} for ${remembered.covers}.` : 'Undone.'
  if (answered === 'applied') {
    if (!remembered) return 'Done.'
    return `Done. This is ${FROM_NOW_ON[remembered.how]} for ${remembered.covers}.`
  }
  if (answered === 'cancelled') return 'Declined. Nothing was changed.'
  switch (status) {
    case 'applied': return decidedBy === 'permission' ? 'Done.' : 'Already approved.'
    case 'reverted': return 'Approved, and undone since.'
    case 'expired': return 'This request lapsed. Nothing was changed.'
    case 'stale': return reason || 'What it would change is different now, so nothing was changed. Ask for it again.'
    case 'cancelled': return reason || 'This request was declined or could not be done.'
    default: return 'This request is no longer here.'
  }
}

// The words and Undo left behind when the answer arrives with nothing on screen to say it.
function lateMessage(toast, undo, { id, ...ended }) {
  const offer = ended.status === 'applied' && ended.canUndo
  toast(endedWords(ended), ended.answered ? 'success' : 'info', offer
    ? { action: { label: 'Undo', onClick: () => undo([id]), changes: [id] } }
    : { duration: 0 })
}

/**
 * One request from an assistant, with its answer: the content alone, to be put in a dialog
 * or a conversation.
 *
 * - change: anything with the request's `id`. Another id starts over.
 * - onDecided({ id, status, said }): called once an answer given here has ended the request.
 *   `said` is how it ended, where it gave a standing permission.
 * - onSuggest(text): when given, offers "Suggest something else". It answers nothing.
 * - onSending(bool): an answer is on its way, or has come.
 * - asker: false leaves out who asked, where the screen around it says so (the chat).
 * - titled: false leaves the sentence to the heading around it.
 * - folded: the two ways of allowing go under "Other answers".
 * - active: false while it is mounted out of sight. Shown again, it waits to be seen again.
 * - handle: a ref given { decide(approve) } and onSelection(nothing ticked), for answering
 *   several together. decide answers as the buttons do and returns { ok, why, unheard }.
 *   A yes is refused until the request has been read.
 * - onShown(bool): whether what it asks for has been read and been on screen.
 *
 * Gone from the screen before the answer arrives, it says how it ended in a toast.
 *
 * No key approves. Inside a <dialog> the keyboard starts on Decline; elsewhere it is left
 * where it is.
 */
export default function ApprovalPrompt({ change, ...props }) {
  return <Prompt key={change.id} id={change.id} {...props} />
}

function Prompt({ id, onDecided, onSuggest, onSending, asker = true, titled = true, folded = false, active = true, handle, onSelection, onShown }) {
  const { hidden } = usePrivacy()
  const { waiting, refresh } = useApprovals()
  const undo = useUndo()
  const toast = useToast()
  const [detail, setDetail] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [without, setWithout] = useState(() => new Set())
  const [all, setAll] = useState(false)
  // Which button's answer is on its way.
  const [busy, setBusy] = useState(null)
  const sending = useRef(false)
  const [refusal, setRefusal] = useState(null)
  const [answered, setAnswered] = useState(null)
  const [remembered, setRemembered] = useState(null)
  // No answer came back and nothing can be read: it is asked until something can.
  const [lost, setLost] = useState(false)
  const [undone, setUndone] = useState(false)
  const [, setNow] = useState(0)
  const root = useRef(null)
  const decline = useRef(null)
  const ending = useRef(null)
  const hadFocus = useRef(false)
  const uid = useId()
  const coverId = `${uid}-covers`
  // A second click of a double click lands on whatever moved under the pointer.
  const doubled = useRef(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  // The rows of an ended request are dropped by the server, and its wording as a request:
  // the ones shown stay.
  const take = useCallback(data => {
    setDetail(old => (old
      ? { ...data, request: data.request ?? old.request, rows: data.rows?.length ? data.rows : old.rows }
      : data))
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

  // Decline is also there when the request cannot be read.
  const unread = !detail && Boolean(loadError)
  const shownAt = useRef(0)
  useEffect(() => { if (active && (pending || unread)) shownAt.current = performance.now() }, [active, pending, unread])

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

  // Read and put in front of the person: folding it away afterwards takes nothing back.
  const readNothing = !detail
  useEffect(() => {
    if (readNothing) onShown?.(false)
    else if (active) onShown?.(true)
  }, [readNothing, active]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onShown?.(false), []) // eslint-disable-line react-hooks/exhaustive-deps

  const rows = detail?.rows ?? []
  const ids = rows.map(r => r.transaction_id).filter(Boolean)

  // It ended, whether by the answer given here or some other way.
  function settled(status, remembered) {
    seen.current = false
    // A no changes nothing, so only what waits is asked for again.
    if (status === 'cancelled') refresh()
    else announceDecided(ids)
    onDecided?.({ id, status, ...(remembered && status === 'applied' && { said: endedWords({ status, answered: status, remembered }) }) })
  }

  // Whether it still waits is for the server to say.
  const readNow = () => fetchDetail().catch(error => (error.status === 404 ? { status: 'gone', rows: [] } : null))

  // `together`: several at once, by a button that waited to be seen itself.
  async function answer(key, approve, remember, together = false) {
    if (sending.current || lost || (!together && performance.now() - shownAt.current < SEEN_MS)) return { ok: false, why: 'It is not ready.' }
    // Whoever asks: nothing is approved that has not been read.
    if (approve && !detail) return { ok: false, why: 'It could not be read.' }
    const wanted = approve ? 'applied' : 'cancelled'
    let outcome = { ok: false, why: 'No answer came back.' }
    sending.current = true
    setBusy(key)
    setRefusal(null)
    onSending?.(true)
    hadFocus.current = Boolean(root.current?.contains(document.activeElement))
    const kept = remember ? { how: remember, covers: detail.always_covers } : null
    try {
      const body = { approve, without: approve ? [...without] : [], ...(remember && { remember }) }
      const done = await api.post(`/changes/${id}/decide`, body)
      setAnswered(done.status)
      setRemembered(kept)
      const now = await fetchDetail().catch(() => ({ ...detail, status: done.status, can_undo: false }))
      take(now)
      settled(done.status, kept)
      outcome = { ok: done.status === wanted, why: endedWords({ status: done.status, reason: now.reason }) }
      if (!alive.current) {
        lateMessage(toast, undo, { id, status: done.status, answered: done.status, remembered: kept, canUndo: now.can_undo, reason: now.reason })
      }
    } catch (e) {
      const unheard = !e.status || e.status >= 500
      const now = await readNow()
      if (now && now.status !== 'pending') {
        take(now)
        settled(now.status)
        outcome = { ok: now.status === wanted, why: endedWords({ status: now.status, reason: now.reason }) }
        if (!alive.current) lateMessage(toast, undo, { id, status: now.status, canUndo: now.can_undo, reason: now.reason })
      } else {
        const words = e.status && e.status < 500 ? e.message : couldnt('do that', e)
        // `unheard`: no reply says what happened; `unread`: nothing else does either.
        outcome = { ok: false, why: words, unheard, unread: !now }
        if (!alive.current) toast(words, 'error', { duration: 0 })
        else if (!now && unheard) setLost(true)
        else setRefusal(words)
      }
    } finally {
      sending.current = false
      setBusy(null)
      onSending?.(false)
    }
    return outcome
  }

  useImperativeHandle(handle, () => ({ decide: approve => answer(approve ? 'approve' : 'decline', approve, undefined, true) }))
  const none = pending && ids.length > 0 && ids.every(each => without.has(each))
  useEffect(() => { onSelection?.(none) }, [none]) // eslint-disable-line react-hooks/exhaustive-deps

  const check = useRef(null)
  check.current = async () => {
    const now = await readNow()
    if (!now || !alive.current) return
    setLost(false)
    if (now.status === 'pending') {
      setRefusal('No answer came back. It is still waiting.')
    } else {
      take(now)
      settled(now.status)
    }
  }
  useEffect(() => {
    if (!lost) return undefined
    const timer = setInterval(() => check.current(), CHECK_MS)
    return () => clearInterval(timer)
  }, [lost])

  // The rows that go together tick and untick as one.
  function toggle(row) {
    if (doubled.current) return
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

  const waits = name => ({ loading: busy === name, 'aria-disabled': lost || (busy && busy !== name) ? true : undefined })
  const failure = (lost || refusal) && (
    <p role="alert" className="mb-2 text-sm text-negative">
      {lost ? 'No answer came back, so it may or may not have been done. Checking again.' : refusal}
    </p>
  )

  if (!detail) {
    if (!loadError) return <Skeleton lines={3} label="Loading the request" />
    // A no needs only the id, so it can be given whether or not the rest can be read.
    return (
      <div ref={root} onKeyDownCapture={held}>
        <InlineError what="this request" error={loadError} onRetry={load} />
        <div className="mt-3">
          {failure}
          <div className="flex justify-end">
            <Button className="max-sm:flex-1" {...waits('decline')} onClick={() => answer('decline', false)}>Decline</Button>
          </div>
        </div>
      </div>
    )
  }

  const shown = all ? rows : rows.slice(0, FIRST)
  const kept = ids.filter(each => !without.has(each)).length
  const tickable = pending && detail.can_leave_out
  const heavy = detail.tier === 'heavy'
  const consequence = detail.consequence
  const fate = pending ? 'waiting' : status === 'applied' || status === 'reverted' ? 'done' : null
  // Done, it reads as the list of changes says it; until then, and if it never was, as asked.
  const sentence = status === 'applied' || status === 'reverted' ? detail.summary : detail.request ?? detail.summary
  // A request that has ended names its asker as the list of changes does.
  const who = asker ? detail.actor ?? detail.asked_by : null
  const covers = said(detail.always_covers ?? '', hidden)
  const conversation = detail.can_always && detail.origin === 'chat' && detail.conversation_id
  const described = [who && `${uid}-who`, sentence && `${uid}-what`, consequence && `${uid}-means`].filter(Boolean).join(' ') || undefined

  return (
    <div ref={root} onKeyDownCapture={held} onClickCapture={event => { doubled.current = event.detail > 1 }}>
      {who && <p id={`${uid}-who`} className="text-sm text-muted">Asked by {askedBy(who)}</p>}
      {sentence && (
        <p id={`${uid}-what`} dir="auto" className={titled ? 'mt-1 text-base font-medium text-ink [overflow-wrap:anywhere]' : 'sr-only'}>{said(sentence, hidden)}</p>
      )}
      {consequence && (
        <div className="mt-3 flex items-start gap-2 rounded-control border border-warning p-3">
          <AlertTriangle size={16} aria-hidden="true" className="mt-1 shrink-0 text-warning" />
          <p id={`${uid}-means`} dir="auto" className="min-w-0 text-base text-ink [overflow-wrap:anywhere]">{said(consequence, hidden)}</p>
        </div>
      )}
      {pending && detail.relabels && (
        <p className="mt-2 text-sm text-muted">Finance Copilot may categorise similar transactions again because of this.</p>
      )}
      {rows.length > 0 && (
        <ul aria-label="What changes" className={cx('divide-y divide-rule', folded && 'border-t border-rule', (!folded || consequence || (pending && detail.relabels)) && 'mt-3')}>
          {shown.map((row, i) => (
            <ChangeRow
              key={row.transaction_id ?? `${row.name}-${i}`}
              row={row}
              hidden={hidden}
              fate={fate}
              select={tickable && row.transaction_id ? {
                checked: !without.has(row.transaction_id),
                disabled: Boolean(busy) || lost,
                onChange: () => toggle(row),
              } : undefined}
            />
          ))}
        </ul>
      )}
      {rows.length > FIRST && (
        <Button size="sm" variant="ghost" className="-ml-3 mb-1 mt-1" aria-expanded={all} onClick={() => { if (!doubled.current) setAll(!all) }}>
          {all ? 'Show fewer' : `See all ${rows.length}`}
        </Button>
      )}

      {(() => {
        if (!pending) return null
        const covered = detail.can_always && (
          <p id={coverId} className="mt-3 text-sm text-muted">
            Always allow covers: {detail.kind ?? 'This kind of change'}, for {covers} only, whatever the new value is.
            It is for {detail.origin === 'chat' ? 'the assistant in this app' : 'every connected assistant'}.
            Anything else still asks. You can remove it in Settings, under Assistant.
            {conversation && ' Allow in this conversation covers the same, here only.'}
          </p>
        )
        const allow = detail.can_always && (
          <>
            {conversation && (
              <Button className="max-sm:basis-full" aria-describedby={coverId} {...waits('conversation')} onClick={() => answer('conversation', true, 'conversation')}>
                Allow in this conversation
              </Button>
            )}
            <Button className="h-auto! min-h-11 min-w-0 max-w-full py-2 whitespace-normal! max-sm:basis-full sm:max-w-64" aria-describedby={coverId} disabled={ids.length > 0 && kept === 0} {...waits('always')} onClick={() => answer('always', true, 'always')}>
              <span className="min-w-0 [overflow-wrap:anywhere]">Always allow for {covers}</span>
            </Button>
          </>
        )
        const row = 'mt-3 flex flex-wrap items-center justify-end gap-2 [&_button]:scroll-mb-24 [&_input]:scroll-mb-24'
        if (folded) {
          return (
            <>
              {onSuggest && <div data-wider className={cx(row, 'mt-1! justify-start! [&>button]:-ml-3 [&>button]:px-3! [&>button]:justify-start!')}><Suggest onSuggest={onSuggest} /></div>}
              {detail.can_always && <Others>{<>{covered}<div data-wider className={row}>{allow}</div></>}</Others>}
            </>
          )
        }
        /* The wider answers, before Decline and Approve as the keyboard meets them. They scroll
           with the rows; what scrolls into view for the keyboard stops above the foot. */
        return (
          <>
            {covered}
            {(onSuggest || detail.can_always) && (
              <div data-wider className={row}>
                {onSuggest && <Suggest onSuggest={onSuggest} />}
                {allow}
              </div>
            )}
          </>
        )
      })()}

      {/* In a dialog with the height for it, the last line stays at the foot while the rest scrolls. */}
      {/* Folded, the other answers bring their own rule. */}
      <div data-foot className={cx('in-[dialog]:-mb-5 in-[dialog]:bg-surface in-[dialog]:pb-5 [@media(min-height:30rem)]:in-[dialog]:sticky [@media(min-height:30rem)]:in-[dialog]:-bottom-5', folded ? 'pt-1' : 'mt-3 border-t border-rule pt-3')}>
        {pending ? (
          <>
            {failure}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button ref={decline} data-autofocus aria-describedby={described} className="max-sm:flex-1 max-sm:px-3" {...waits('decline')} onClick={() => answer('decline', false)}>Decline</Button>
              <Button
                variant={heavy ? 'danger' : 'primary'}
                // One width however many are left, so no other button moves under the pointer.
                className={tickable ? 'max-sm:flex-1 max-sm:px-3 sm:min-w-44' : 'max-sm:flex-1'}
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
              {said(endedWords({ status, answered, remembered, undone, reason: detail.reason, decidedBy: detail.decided_by }), hidden)}
            </p>
            {!undone && status === 'applied' && detail.can_undo && (
              // The second click of a double click on Approve must not land here as Undo.
              <Button size="sm" onClick={event => { if (event.detail < 2) undo([id]) }}>Undo</Button>
            )}
            {remembered && answered === 'applied' && (
              <a href="#/settings/assistant" className="rounded-control text-sm text-ink underline underline-offset-2">See it in Settings</a>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function Others({ children }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-1 border-t border-rule">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 items-center gap-1 rounded-control text-sm text-muted hover:text-ink"
      >
        <ChevronRight size={16} aria-hidden="true" className={open ? 'rotate-90' : undefined} />
        Other answers
      </button>
      {open && <div className="pb-1">{children}</div>}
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
