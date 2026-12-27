import { useLayoutEffect, useRef, useState } from 'react'
import dayjs from 'dayjs'
import Amount from '../Amount.jsx'
import CategoryIcon from '../CategoryIcon.jsx'
import { Button, Card } from '../ui'
import { count } from '../../lib/plural.js'

const SHOWN = 8

// The category a row agrees to. The subcategory is there only when the whole of it fits on
// the line; half a name says nothing.
function RowCategory({ category, subcategory }) {
  const line = useRef(null)
  const full = useRef(null)
  const [fits, setFits] = useState(true)
  useLayoutEffect(() => {
    const el = line.current
    if (!el) return undefined
    const measure = () => setFits(!full.current || full.current.offsetWidth <= el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    return () => watch.disconnect()
  }, [category, subcategory])
  const mark = text => (
    <>
      <CategoryIcon category={category} size={18} />
      <span className="truncate">{text}</span>
    </>
  )
  return (
    <span ref={line} className="relative flex min-w-0 flex-1 items-center gap-2 overflow-hidden whitespace-nowrap @min-[34rem]:justify-end">
      {subcategory && (
        <span ref={full} aria-hidden="true" className="invisible absolute left-0 top-0 flex gap-2">{mark(`${category} › ${subcategory}?`)}</span>
      )}
      {mark(subcategory && fits ? `${category} › ${subcategory}?` : `${category}?`)}
    </span>
  )
}

// One payee: who, how much and why, the guess, and the answer. Laid out by the width of the
// list and not of the window, which the menu and Ask Solon share. Two lines where there is room;
// on a phone the name has the width, and the guess stands with the answer under it (above it
// on the narrowest, where the two do not fit side by side).
function Row({ group, busy, disabled, onAgree, onOpen }) {
  const [first] = group.items
  return (
    <li
      aria-label={group.name}
      data-check-row={group.key}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-t border-rule py-3 @min-[34rem]:grid-cols-[minmax(0,1fr)_minmax(0,10rem)_auto] @min-[44rem]:grid-cols-[minmax(0,1fr)_minmax(0,11.5rem)_auto] @min-[44rem]:py-1"
    >
      <div className="min-w-0 @max-[27rem]:col-span-2">
        <p className="break-words text-ink">{group.name}</p>
        <p className="text-sm text-muted">
          {group.items.length > 1
            ? <>{count(group.items.length, 'transaction')}, <Amount value={group.total} debitCredit={first.debit_credit === 'credit' ? 'credit' : undefined} /></>
            : <><Amount value={group.total} debitCredit={first.debit_credit === 'credit' ? 'credit' : undefined} />, {dayjs(first.txn_date).format('D MMM')}</>}
        </p>
        {/* The reason is read whole, on its own line. */}
        {group.reason && <p className="text-sm text-muted">{group.reason}</p>}
      </div>
      <p className="flex min-w-0 items-center font-medium text-accent @max-[18.5rem]:col-span-2 @min-[27rem]:@max-[34rem]:order-last">
        {group.category
          ? <RowCategory category={group.category} subcategory={first.subcategory} />
          : <span className="flex-1 text-muted @min-[34rem]:text-right">No category</span>}
      </p>
      <div className="flex shrink-0 items-center gap-1">
        {group.canAgree && <Button onClick={() => onAgree(group)} loading={busy} disabled={disabled}>Yes</Button>}
        <Button variant="ghost" onClick={() => onOpen(group)} disabled={disabled}>{group.category ? 'Change' : 'Choose'}</Button>
      </div>
    </li>
  )
}

// What is waiting, by payee. The fairly sure ones come first and can be confirmed together;
// the rest are read one by one.
export default function BatchList({ groups, saving, reveal, onConfirm, onOpen }) {
  const [all, setAll] = useState(false)
  const sure = groups.filter(g => g.sure)
  const rest = groups.filter(g => !g.sure)
  const sureCount = sure.reduce((t, g) => t + g.items.length, 0)
  const ordered = [...sure, ...rest]
  // A row asked for further down (one an undo brought back) opens the whole list.
  if (!all && ordered.findIndex(g => g.key === reveal) >= SHOWN) setAll(true)
  const shown = all ? ordered : ordered.slice(0, SHOWN)
  const list = rows => (
    <ul className="@container min-w-0">
      {rows.map(g => (
        <Row
          key={g.key}
          group={g}
          busy={saving === g.key}
          disabled={saving !== null && saving !== g.key}
          onAgree={() => onConfirm(g.items, g.key)}
          onOpen={onOpen}
        />
      ))}
    </ul>
  )
  const shownSure = shown.filter(g => g.sure)
  const shownRest = shown.filter(g => !g.sure)
  return (
    <Card as="section" aria-label="Waiting, by payee">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-ink">
            {sureCount > 0 ? `We are fairly sure about ${sureCount}` : `${count(groups.length, 'payee')} to look at`}
          </h2>
          <p className="text-sm text-muted">
            {sureCount > 0 ? 'Confirm them together, or one payee at a time.' : 'One answer covers all of that payee’s transactions.'}
          </p>
        </div>
        {sureCount > 0 && (
          <Button
            variant="primary"
            onClick={() => onConfirm(sure.flatMap(g => g.items), 'sure')}
            loading={saving === 'sure'}
            disabled={saving !== null && saving !== 'sure'}
          >
            {saving === 'sure' ? `Confirming ${sureCount}…` : `Confirm ${sureCount}`}
          </Button>
        )}
      </div>
      {shownSure.length > 0 && list(shownSure)}
      {shownRest.length > 0 && (
        <>
          {sureCount > 0 && <h3 className="border-t border-rule pb-1 pt-4 text-sm font-medium text-muted">These need a look</h3>}
          {list(shownRest)}
        </>
      )}
      {ordered.length > shown.length && (
        <Button variant="ghost" className="-ml-4 mt-1" onClick={() => setAll(true)}>
          Show {ordered.length - shown.length} more
        </Button>
      )}
    </Card>
  )
}
