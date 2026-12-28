import { useState } from 'react'
import dayjs from 'dayjs'
import Amount from '../Amount.jsx'
import CategoryIcon from '../CategoryIcon.jsx'
import { Button, Card } from '../ui'
import { count } from '../../lib/plural.js'

const SHOWN = 8

// The category a row agrees to, always whole: it is what Yes saves. The subcategory has a
// line of its own.
function RowCategory({ category, subcategory }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2 @min-[34rem]:justify-end">
      <CategoryIcon category={category} size={18} />
      <span className="min-w-0 @min-[34rem]:text-right">
        {subcategory
          ? <><span className="block">{category} ›</span>{' '}<span className="block">{subcategory}?</span></>
          : `${category}?`}
      </span>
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
        {group.printed && <p className="break-words text-sm text-muted">{group.printed} on your statement</p>}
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

// What is waiting, by payee. The fairly sure ones come first, every one of them, as one button
// confirms them together; the rest are read one by one, a few at first.
export default function BatchList({ groups, saving, reveal, onConfirm, onOpen }) {
  const [all, setAll] = useState(false)
  const sure = groups.filter(g => g.sure)
  const rest = groups.filter(g => !g.sure)
  const sureCount = sure.reduce((t, g) => t + g.items.length, 0)
  // A row asked for further down (one an undo brought back) opens the whole list.
  if (!all && rest.findIndex(g => g.key === reveal) >= SHOWN) setAll(true)
  const shownRest = all ? rest : rest.slice(0, SHOWN)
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
      {sure.length > 0 && list(sure)}
      {shownRest.length > 0 && (
        <>
          {sureCount > 0 && <h3 className="border-t border-rule pb-1 pt-4 text-sm font-medium text-muted">These need a look</h3>}
          {list(shownRest)}
        </>
      )}
      {rest.length > shownRest.length && (
        <Button variant="ghost" className="-ml-4 mt-1" onClick={() => setAll(true)}>
          Show {rest.length - shownRest.length} more
        </Button>
      )}
    </Card>
  )
}
