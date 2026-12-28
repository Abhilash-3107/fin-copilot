import { Link } from 'react-router-dom'
import Amount, { dotDigits, formatRupees, maskRupees } from './Amount.jsx'
import { Checkbox, Pill } from './ui'
import { formatDate } from '../lib/dates.js'

// What one change did, or would do, to one row: used by the list of changes and by the
// approval. Every word from the server is drawn as text.

// What becomes of a row that is made or unmade: said ahead of it while the change waits.
const FATE = {
  waiting: { removed: 'Will be deleted', added: 'Will be added' },
  done: { removed: 'Deleted', added: 'New' },
}

// A value as it is written while amounts are hidden. In a name or in free text ("words") any
// digit may be one; elsewhere only what is written as money is.
const covered = (kind, value) => (kind === 'words' ? dotDigits : maskRupees)(String(value))

// Two values that differ and are written alike once covered.
const unseen = ({ kind, before, after }) => kind !== 'money' && kind !== 'date'
  && String(before ?? '') !== String(after ?? '') && covered(kind, before ?? '') === covered(kind, after ?? '')

// One value of a fact, before or after.
function Value({ kind, value, hidden }) {
  if (value == null || value === '') return <span className="text-muted">none</span>
  if (kind === 'money') return <Amount value={value} tone="neutral" />
  if (kind === 'date') return formatDate(value)
  return <bdi>{hidden ? covered(kind, value) : String(value)}</bdi>
}

/**
 * `linked` makes the name a way to the transaction. `select` ({ checked, onChange, disabled })
 * puts a tick box before the row, for a change that can be left partly undone. `fate` is
 * 'waiting', 'done', or null for a change that never happened. `sight` marks the row the card
 * waits to have seen.
 */
export default function ChangeRow({ row, hidden, linked = false, select, fate = 'done', sight }) {
  const name = hidden ? dotDigits(row.name) : row.name
  // One the change knows nothing more about is gone: there is nowhere to go.
  const there = linked && row.transaction_id && row.amount != null && !row.removed
  const goes = FATE[fate]?.[row.removed ? 'removed' : row.added ? 'added' : null]
  const box = select && (
    <Checkbox
      aria-label={[name, row.date && formatDate(row.date), !hidden && row.amount != null && formatRupees(row.amount, { debitCredit: row.direction })].filter(Boolean).join(', ')}
      checked={select.checked}
      disabled={select.disabled}
      onChange={select.onChange}
      className="mt-1 shrink-0"
    />
  )
  return (
    <li data-sight={sight ? true : undefined} className="flex items-start gap-3 py-2">
      {box}
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-3 max-nav:flex-col max-nav:gap-0">
          <p className="min-w-0 max-w-full break-words text-ink [overflow-wrap:anywhere]">
            {there
              ? <Link to={`/transactions?txn=${encodeURIComponent(row.transaction_id)}`} className="rounded-control underline underline-offset-2 hover:text-muted"><bdi>{name}</bdi></Link>
              : <bdi>{name}</bdi>}
            {row.date && <span className="ml-2 whitespace-nowrap text-sm text-muted">{formatDate(row.date)}</span>}
            {goes && <span className="ml-2 inline-block"><Pill>{goes}</Pill></span>}
          </p>
          {row.amount != null && <Amount value={row.amount} debitCredit={row.direction} />}
        </div>
        {row.facts.length > 0 && (
          <dl className="text-sm">
            {row.facts.map((fact, i) => (
              <div key={`${fact.fact}-${i}`} className="break-words [overflow-wrap:anywhere]">
                <dt className="inline text-muted">{fact.fact}: </dt>
                <dd className="inline text-ink">
                  {/* A label that is confirmed stays as it is. */}
                  {fact.before !== fact.after && (
                    <>
                      <Value kind={fact.kind} value={fact.before} hidden={hidden} />
                      <span aria-hidden="true" className="text-muted"> → </span>
                      <span className="sr-only"> changed to </span>
                    </>
                  )}
                  <Value kind={fact.kind} value={fact.after} hidden={hidden} />
                </dd>
                {hidden && unseen(fact) && <dd className="text-muted">The difference is hidden. Show amounts to see it.</dd>}
              </div>
            ))}
          </dl>
        )}
        {row.again && <p className="text-sm text-muted">Categorised again because of this change.</p>}
      </div>
    </li>
  )
}
