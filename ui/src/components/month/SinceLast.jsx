import { useCallback, useState } from 'react'
import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import { ChevronDown } from 'lucide-react'
import Amount, { Reference } from '../Amount.jsx'
import Opens from '../habits/Opens.jsx'
import { Button, InlineError, Section } from '../ui'
import { cx } from '../ui/cx.js'
import { ALL_TIME } from '../../contexts/PeriodContext.jsx'
import { api } from '../../lib/api.js'
import { monthName, monthOf, monthTitle, nb } from '../../lib/months.js'
import { count } from '../../lib/plural.js'
import { txnFilterPath } from '../../lib/txnLink.js'
import { useLoad } from '../../lib/useLoad.js'

// What changed in a month since the last close: regular payments that moved, a payment that
// looks made twice and the bank's fees (GET /api/months/<month>/changes). The server sends
// numbers and types; the words are here. It says nothing when there is nothing to say.

const SHOWN = 5

// `stamp` is whatever the page last read: a new one means the ledger may have moved, so this
// is asked again. An answer for another month is never handed out. A failure is an answer too,
// so it stays on screen until the next one: it does not blink, or announce itself, each time.
export function useMonthChanges(month, stamp) {
  const load = useCallback(
    () => api.get(`/months/${month}/changes`).then(
      changes => ({ of: month, stamp, changes }),
      error => ({ of: month, stamp, error }),
    ),
    [month, stamp],
  )
  const { data, loading, reload } = useLoad(load, { enabled: Boolean(month) })
  const answer = data?.of === month ? data : null
  return { data: answer?.changes ?? null, error: answer?.error ?? null, answered: Boolean(answer), retrying: loading, reload }
}

export function hasChanges(changes) {
  return Boolean(changes?.available) && changes.commitments.length + changes.paid_twice.length + changes.fees.items.length > 0
}

export function sinceTitle(changes, month) {
  const { since, commitments } = changes
  if (!since || commitments.length === 0) return 'Worth a look'
  return `Since ${since.month.slice(0, 4) === month.slice(0, 4) ? monthName(since.month) : monthTitle(since.month)}`
}

// Whole amounts as the rest of the page shows them; paise where the bank charged them.
const Money = ({ value }) => <Amount value={value} decimals={Number.isInteger(value) ? 0 : 2} />

function TraceIt({ payments, extra }) {
  const refs = payments.map(p => p.ref).filter(Boolean)
  if (refs.length === 0) return null
  return (
    <>
      UPI {refs.length === 1 ? 'reference' : 'references'}{' '}
      {refs.map((ref, i) => <span key={ref}>{i > 0 && ', '}<Reference value={ref} /></span>)}.
      {' '}If only one went through, your bank can trace the {extra === 1 ? 'other' : 'others'} with {refs.length === 1 ? 'it' : 'these'}.
    </>
  )
}

// A payee's transactions: the month's when they are all in it, else all of them.
function payeeLink(item, month, dates) {
  const inMonth = dates.length > 0 && dates.every(date => monthOf(date) === month)
  return {
    to: txnFilterPath({ payeeKeys: item.keys, month: inMonth ? month : ALL_TIME }),
    state: { payeeName: item.name },
  }
}

function commitmentLine(item, month) {
  const key = `${item.type} ${item.keys.join('|')} ${item.amount ?? item.after}`
  if (item.type === 'price') {
    // All time: the old price is in the months before.
    return { key, link: payeeLink(item, month, []), words: <>{item.name} charged <Money value={item.after} />, was <Money value={item.before} /></> }
  }
  if (item.type === 'new') {
    return { key, link: payeeLink(item, month, [item.date]), words: <>{item.name} now repeats every month, <Money value={item.amount} /></> }
  }
  // All time: the month has no payment to show.
  return { key, link: payeeLink(item, month, []), words: <>{item.name} was not paid in {monthName(month)}, usually <Money value={item.amount} /></> }
}

// One line per finding: paid twice first, then the commitments as the server orders them
// (price, new, not paid), then the fees.
function findings(changes, month) {
  const lines = changes.paid_twice.map(item => ({
    key: `twice ${item.payments.map(p => p.id).join(' ')}`,
    link: payeeLink(item, month, item.payments.map(p => p.date)),
    // The payments are all of one day, and the date is never broken over two lines.
    words: <>Possibly paid {item.extra === 1 ? 'twice' : `${item.extra + 1} times`}: {item.name}, <Money value={item.amount} /> on {dayjs(item.payments[0].date).format('D[\u00a0]MMMM')}</>,
    // With one paid back nothing says which of them it was, so no reference is named.
    note: item.payments.length === item.extra + 1 && item.payments.some(p => p.ref) ? <TraceIt payments={item.payments} extra={item.extra} /> : null,
  }))
  lines.push(...changes.commitments.map(item => commitmentLine(item, month)))
  const { total, items } = changes.fees
  if (items.length > 0) {
    lines.push({ key: 'fees', fees: items, words: <>Bank fees: <Money value={total} /> in {count(items.length, 'charge')}</> })
  }
  return lines
}

const ROW = 'flex min-h-11 w-full items-center justify-between gap-4 border-t border-rule py-2 text-left'
const PRESSED = 'transition-colors duration-base hover:bg-hover'
const WORDS = 'min-w-0 break-words text-pretty text-ink'

function FeeLines({ items, paper }) {
  // One column of figures: paise on every line as soon as one has them.
  const decimals = items.every(fee => Number.isInteger(fee.amount)) ? 0 : 2
  return (
    <ul className={paper ? 'pl-4' : 'pb-1 pl-4'}>
      {items.map(fee => {
        const inside = (
          <>
            <span className="min-w-0 break-words">
              <span className="whitespace-nowrap text-muted">{nb(dayjs(fee.date).format('D MMM'))}</span> {fee.description}
            </span>
            <span className={cx('ml-auto', !paper && 'text-ink')}><Amount value={fee.amount} decimals={decimals} /></span>
          </>
        )
        return (
          <li key={fee.id}>
            {paper ? (
              <div className="flex break-inside-avoid items-baseline gap-3 py-0.5 print:py-0">{inside}</div>
            ) : (
              <Link to={`/transactions?txn=${encodeURIComponent(fee.id)}`} className={cx(ROW, PRESSED, 'text-sm text-ink')}>
                {inside}<Opens />
              </Link>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function Line({ line, paper }) {
  const [open, setOpen] = useState(false)
  if (paper) {
    return (
      <li className="py-1 print:py-0 print:text-sm">
        {/* A long list may run onto the next page, between two lines and never inside one. */}
        <div className="break-inside-avoid">
          <p>{line.words}</p>
          {line.note && <p className="text-sm text-muted">{line.note}</p>}
        </div>
        {line.fees && <FeeLines items={line.fees} paper />}
      </li>
    )
  }
  if (line.fees) {
    return (
      <li>
        <button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)} className={cx(ROW, PRESSED, 'cursor-pointer')}>
          <span className={WORDS}>{line.words}</span>
          <ChevronDown aria-hidden="true" size={16} className={cx('shrink-0 text-muted', open && 'rotate-180')} />
        </button>
        {open && <FeeLines items={line.fees} />}
      </li>
    )
  }
  return (
    <li>
      <Link to={line.link.to} state={line.link.state} className={cx(ROW, PRESSED)}>
        <span className={WORDS}>{line.words}</span>
        <Opens />
      </Link>
      {/* Outside the link, so a reference can be selected and copied for the bank. */}
      {line.note && <p className="max-w-[65ch] pb-2 text-sm text-muted">{line.note}</p>}
    </li>
  )
}

// Every finding, or the first few with the rest behind "Show all". `paper` is the printed
// summary: all of them, and nothing to press.
export function ChangeList({ changes, month, paper = false }) {
  const [all, setAll] = useState(false)
  const lines = findings(changes, month)
  const shown = paper || all ? lines : lines.slice(0, SHOWN)
  return (
    <>
      <ul>
        {shown.map(line => <Line key={line.key} line={line} paper={paper} />)}
      </ul>
      {!paper && lines.length > SHOWN && (
        <Button variant="ghost" className="-ml-4 mt-1" aria-expanded={all} onClick={() => setAll(a => !a)}>
          {all ? 'Show fewer' : 'Show all'}
        </Button>
      )}
    </>
  )
}

// The block on This month.
export default function SinceLast({ month, stamp }) {
  const { data, error, retrying, reload } = useMonthChanges(month, stamp)
  if (error) return <InlineError what="what changed" error={error} onRetry={reload} retrying={retrying} compact />
  if (!hasChanges(data)) return null
  return (
    <Section title={sinceTitle(data, month)} className="max-nav:py-3">
      <ChangeList changes={data} month={month} />
    </Section>
  )
}
