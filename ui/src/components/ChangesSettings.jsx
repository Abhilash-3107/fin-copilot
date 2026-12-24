import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ChevronDown, ChevronRight } from 'lucide-react'
import dayjs from 'dayjs'
import { api } from '../lib/api.js'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import Amount, { maskRupees } from './Amount.jsx'
import { Button, Card, EmptyState, InlineError, Pill, Skeleton } from './ui'
import { formatDate, parseStoredTime } from '../lib/dates.js'
import { undoChanges, undoWords } from '../lib/undo.js'
import { useOnUndone } from '../lib/undone.js'
import { count } from '../lib/plural.js'

const PAGE = 50

const timeOf = change => dayjs(parseStoredTime(change.created_at)).format('HH:mm')

function dayOf(change) {
  const day = dayjs(parseStoredTime(change.created_at)).startOf('day')
  const back = dayjs().startOf('day').diff(day, 'day')
  if (back === 0) return 'Today'
  if (back === 1) return 'Yesterday'
  return day.format(day.year() === dayjs().year() ? 'D MMMM' : 'D MMMM YYYY')
}

// Changes arrive newest first, so a day's changes are next to each other.
function byDay(changes) {
  const days = []
  for (const change of changes) {
    const day = dayOf(change)
    if (days.at(-1)?.day !== day) days.push({ day, changes: [] })
    days.at(-1).changes.push(change)
  }
  return days
}

// One value of a fact, before or after.
function Value({ kind, value, hidden }) {
  if (value == null || value === '') return <span className="text-muted">none</span>
  if (kind === 'money') return <Amount value={value} tone="neutral" />
  if (kind === 'date') return formatDate(value)
  return hidden ? maskRupees(String(value)) : String(value)
}

function ChangedRow({ row, hidden }) {
  // One the change knows nothing more about is gone: there is nowhere to go.
  const there = row.transaction_id && row.amount != null
  return (
    <li className="py-2">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 break-words text-ink">
          {there
            ? <Link to={`/transactions?txn=${encodeURIComponent(row.transaction_id)}`} className="rounded-control underline underline-offset-2 hover:text-muted">{row.name}</Link>
            : row.name}
          {row.date && <span className="ml-2 whitespace-nowrap text-sm text-muted">{formatDate(row.date)}</span>}
        </p>
        {row.amount != null && <Amount value={row.amount} debitCredit={row.direction} />}
      </div>
      {row.facts.length > 0 && (
        <dl className="text-sm">
          {row.facts.map((fact, i) => (
            <div key={`${fact.fact}-${i}`} className="break-words">
              <dt className="inline text-muted">{fact.fact}: </dt>
              <dd className="inline text-ink">
                <Value kind={fact.kind} value={fact.before} hidden={hidden} />
                <span aria-hidden="true" className="text-muted"> → </span>
                <span className="sr-only"> changed to </span>
                <Value kind={fact.kind} value={fact.after} hidden={hidden} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      {row.again && <p className="text-sm text-muted">Categorised again because of this change.</p>}
    </li>
  )
}

// A deleted statement is kept whole, not row by row, so it has nothing to list.
function nothingListed(change) {
  if (change.transactions > 0 && change.status === 'reverted') return `${count(change.transactions, 'transaction')}, put back.`
  if (change.transactions > 0 && change.can_undo) {
    const until = dayjs(parseStoredTime(change.undo_until)).format('D MMMM YYYY')
    return `${count(change.transactions, 'transaction')}. Undo puts them back, until ${until}.`
  }
  return 'There is nothing more to show.'
}

function Details({ change, hidden }) {
  const [state, setState] = useState({ data: null, error: null })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let current = true
    api.get(`/changes/${change.id}`).then(
      data => { if (current) setState({ data, error: null }) },
      error => { if (current) setState({ data: null, error }) },
    )
    return () => { current = false }
  }, [change.id, attempt])

  if (state.error) {
    return <InlineError compact what="what this changed" error={state.error} onRetry={() => { setState({ data: null, error: null }); setAttempt(n => n + 1) }} />
  }
  if (!state.data) return <Skeleton lines={2} label="Loading what this changed" />
  const { rows, more } = state.data
  if (rows.length === 0) return <p className="text-sm text-muted">{nothingListed(change)}</p>
  return (
    <>
      <ul className="divide-y divide-rule">
        {rows.map((row, i) => <ChangedRow key={row.transaction_id ?? `${row.name}-${i}`} row={row} hidden={hidden} />)}
      </ul>
      {more > 0 && <p className="text-sm text-muted">And {more} more.</p>}
    </>
  )
}

function Change({ change, open, onToggle, onUndo, busy, refusal, hidden, rowRef }) {
  const summary = hidden ? maskRupees(change.summary) : change.summary
  const time = timeOf(change)
  const panel = `change-${change.id}`
  const Chevron = open ? ChevronDown : ChevronRight
  const undone = change.status === 'reverted'
  return (
    <li className="border-t border-rule px-6 py-2 max-nav:px-4">
      <div className="flex items-start gap-3">
        <button
          ref={rowRef}
          type="button"
          aria-expanded={open}
          aria-controls={open ? panel : undefined}
          onClick={onToggle}
          className="flex min-h-11 min-w-0 flex-1 items-start gap-2 rounded-control py-1 text-left"
        >
          <Chevron size={16} aria-hidden="true" className="mt-1 shrink-0 text-muted" />
          <span className="min-w-0">
            <span className="block break-words text-ink">{summary}</span>
            <span className="block text-sm text-muted">
              {time}
              {!undone && !change.can_undo && ', can no longer be undone'}
            </span>
          </span>
        </button>
        <div className="flex min-h-11 shrink-0 items-center">
          {undone ? <Pill>Undone</Pill> : change.can_undo && (
            <Button size="sm" aria-label={`Undo: ${summary}, ${time}`} onClick={onUndo} loading={busy}>Undo</Button>
          )}
        </div>
      </div>
      {refusal && <p role="alert" className="pb-1 pl-6 text-sm text-negative">{refusal}</p>}
      {open && (
        <div id={panel} className="pb-1 pl-6">
          <Details change={change} hidden={hidden} />
        </div>
      )}
    </li>
  )
}

// What the person changed or deleted, newest first, and the way to take each one back.
export default function ChangesSettings() {
  const toast = useToast()
  const { hidden } = usePrivacy()
  const [changes, setChanges] = useState(null)
  const [error, setError] = useState(null)
  const [more, setMore] = useState(false)
  const [moreError, setMoreError] = useState(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [open, setOpen] = useState(() => new Set())
  const [busy, setBusy] = useState(null)
  const [refusals, setRefusals] = useState({})
  const rows = useRef({})

  const load = useCallback(async () => {
    setError(null)
    try {
      const page = await api.get(`/changes?limit=${PAGE}`)
      setChanges(page)
      setMore(page.length === PAGE)
    } catch (e) {
      setError(e)
    }
  }, [])
  useEffect(() => { load() }, [load])

  async function loadMore() {
    setLoadingMore(true)
    setMoreError(null)
    try {
      const page = await api.get(`/changes?limit=${PAGE}&before=${changes.at(-1).id}`)
      setChanges(list => [...list, ...page])
      setMore(page.length === PAGE)
    } catch (e) {
      setMoreError(e)
    } finally {
      setLoadingMore(false)
    }
  }

  // Marked where they stand, however the undo was asked for: the pages loaded stay.
  useOnUndone(({ ids }) => {
    setChanges(list => list?.map(c => (ids.includes(c.id) ? { ...c, status: 'reverted', can_undo: false } : c)) ?? null)
    setRefusals(all => Object.fromEntries(Object.entries(all).filter(([id]) => !ids.includes(id))))
  })

  async function undo(change) {
    setBusy(change.id)
    setRefusals(({ [change.id]: _gone, ...rest }) => rest)
    const outcome = await undoChanges([change.id])
    const { message, type, stays } = undoWords(outcome)
    setBusy(null)
    if (!outcome.undone.length) {
      // Beside the change it is about, and it stays listed: it may be possible later.
      setRefusals(all => ({ ...all, [change.id]: message }))
      return
    }
    // The button is gone with the change undone: the keyboard stays on its row.
    rows.current[change.id]?.focus()
    toast(message, type, { duration: stays ? 0 : undefined })
  }

  const toggle = id => setOpen(set => {
    const next = new Set(set)
    if (!next.delete(id)) next.add(id)
    return next
  })

  return (
    <section aria-labelledby="changes-title">
      <h2 id="changes-title" className="mb-1 text-base font-medium text-ink">Changes</h2>
      <p className="mb-3 max-w-xl text-sm text-muted">
        Your edits and deletions. You can undo them for 12 months, and put a deleted statement back for 30 days.
      </p>

      {error ? (
        <InlineError what="your changes" error={error} onRetry={load} />
      ) : changes == null ? (
        <Skeleton lines={4} label="Loading your changes" />
      ) : changes.length === 0 ? (
        <EmptyState title="No changes yet" description="Edits you make show up here, and you can undo them for 12 months." />
      ) : (
        <Card padded={false} className="overflow-hidden">
          {byDay(changes).map(({ day, changes: list }) => (
            <div key={day}>
              <h3 className="px-6 pb-2 pt-4 text-sm font-medium text-muted max-nav:px-4">{day}</h3>
              <ul>
                {list.map(change => (
                  <Change
                    key={change.id}
                    change={change}
                    hidden={hidden}
                    open={open.has(change.id)}
                    onToggle={() => toggle(change.id)}
                    onUndo={() => undo(change)}
                    busy={busy === change.id}
                    refusal={refusals[change.id]}
                    rowRef={node => { rows.current[change.id] = node }}
                  />
                ))}
              </ul>
            </div>
          ))}
          {(more || moreError) && (
            <div className="border-t border-rule px-6 py-3 max-nav:px-4">
              {moreError && <InlineError compact what="more changes" error={moreError} />}
              <Button onClick={loadMore} loading={loadingMore}>Load more</Button>
            </div>
          )}
        </Card>
      )}
    </section>
  )
}
