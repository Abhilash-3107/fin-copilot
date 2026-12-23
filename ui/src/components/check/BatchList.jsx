import { useState } from 'react'
import dayjs from 'dayjs'
import Amount from '../Amount.jsx'
import CategoryIcon from '../CategoryIcon.jsx'
import { Button, Card } from '../ui'
import { count } from '../../lib/plural.js'

const SHOWN = 8

// One payee: who, how much and why, the guess, and the answer.
function Row({ group, busy, disabled, onAgree, onOpen }) {
  const [first] = group.items
  const what = group.category && (first.subcategory ? `${group.category} › ${first.subcategory}` : group.category)
  return (
    <li
      aria-label={group.name}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-t border-rule py-3 md:grid-cols-[minmax(0,1fr)_12rem_auto] md:py-2"
    >
      <div className="min-w-0">
        <p className="truncate text-ink" title={group.name}>{group.name}</p>
        <p className="text-sm text-muted md:truncate" title={group.reason ?? undefined}>
          {group.items.length > 1
            ? <>{count(group.items.length, 'transaction')}, <Amount value={group.total} debitCredit={first.debit_credit === 'credit' ? 'credit' : undefined} /></>
            : <><Amount value={group.total} debitCredit={first.debit_credit === 'credit' ? 'credit' : undefined} />, {dayjs(first.txn_date).format('D MMM')}</>}
          {group.reason && `. ${group.reason}`}
        </p>
      </div>
      <p className="flex min-w-0 items-center gap-2 font-medium text-accent max-md:order-last md:justify-end">
        {what
          ? <><CategoryIcon category={group.category} size={18} /><span className="truncate">{what}?</span></>
          : <span className="text-muted">No category</span>}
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
export default function BatchList({ groups, saving, onConfirm, onOpen }) {
  const [all, setAll] = useState(false)
  const sure = groups.filter(g => g.sure)
  const rest = groups.filter(g => !g.sure)
  const sureCount = sure.reduce((t, g) => t + g.items.length, 0)
  const ordered = [...sure, ...rest]
  const shown = all ? ordered : ordered.slice(0, SHOWN)
  const list = rows => (
    <ul className="min-w-0">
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
