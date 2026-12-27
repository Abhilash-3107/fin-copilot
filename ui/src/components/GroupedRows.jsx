import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import ChangeRow from './ChangeRows.jsx'
import Amount, { dotDigits } from './Amount.jsx'
import { Checkbox } from './ui'
import { cx } from './ui/cx.js'
import { count, joinWords } from '../lib/plural.js'

// A long confirmation reads as a list of the same words. Where every row only vouches for the
// label it already has, the rows are one line for each label.

// How many rows stay as they are, and how many names a line says before counting the rest.
const PLAIN = 5
const NAMED = 2

const vouched = row => (row.facts.length === 1 && row.facts[0].fact === 'Category'
  && row.facts[0].before === row.facts[0].after && row.facts[0].after ? row.facts[0].after : null)

/** Whether all the rows do is vouch for the label each already has. */
export const isConfirmation = rows => Boolean(rows?.length) && rows.every(vouched)

/** [{ label, rows }], the largest first, or null where the rows stay as they are. */
export function groupsOf(rows) {
  if (rows.length <= PLAIN || !isConfirmation(rows)) return null
  const groups = new Map()
  for (const row of rows) {
    const label = vouched(row)
    if (!groups.has(label)) groups.set(label, [])
    groups.get(label).push(row)
  }
  return [...groups].map(([label, rows]) => ({ label, rows })).sort((a, b) => b.rows.length - a.rows.length)
}

// Money out and money in are never added to each other.
function Totals({ rows }) {
  const sums = ['debit', 'credit']
    .map(direction => ({ direction, these: rows.filter(r => r.amount != null && r.direction === direction) }))
    .filter(each => each.these.length)
  return (
    <span className="flex w-full flex-wrap gap-x-3 text-ink @min-[24rem]:ml-auto @min-[24rem]:w-auto">
      {sums.map(({ direction, these }) => (
        <Amount key={direction} value={these.reduce((sum, r) => sum + r.amount, 0)} debitCredit={direction} />
      ))}
    </span>
  )
}

function firstNames(rows, hidden) {
  const names = [...new Set(rows.map(r => (hidden ? dotDigits(r.name) : r.name)))]
  if (names.length <= NAMED + 1) return joinWords(names)
  return `${names.slice(0, NAMED).join(', ')} and ${names.length - NAMED} more`
}

function Group({ label, rows, cut, hidden, fate, without, disabled, onToggle, onToggleRow }) {
  const [open, setOpen] = useState(false)
  const words = hidden ? dotDigits(label) : label
  const ids = rows.map(r => r.transaction_id).filter(Boolean)
  const ticked = ids.filter(id => !without.has(id)).length
  return (
    <li className="py-2">
      <div data-sight className="flex items-start gap-3">
        {onToggle && ids.length > 0 && (
          <Checkbox
            aria-label={`All ${rows.length} in ${words}`}
            checked={ticked === ids.length}
            indeterminate={ticked > 0 && ticked < ids.length}
            disabled={disabled}
            onChange={() => onToggle(rows, ticked < ids.length)}
            className="mt-1 shrink-0"
          />
        )}
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 items-start gap-2 rounded-control text-left">
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-baseline gap-x-3">
              <bdi className="min-w-0 text-ink [overflow-wrap:anywhere]">{words}</bdi>
              {!cut && <Totals rows={rows} />}
            </span>
            <span className="block text-sm text-muted [overflow-wrap:anywhere]">
              {!cut && `${count(rows.length, 'transaction')} · `}<bdi>{firstNames(rows, hidden)}</bdi>
            </span>
          </span>
          <ChevronDown size={16} aria-hidden="true" className={cx('mt-1 shrink-0 text-muted', open && 'rotate-180')} />
        </button>
      </div>
      {open && (
        <ul aria-label={words} className={cx('mt-1 divide-y divide-rule border-t border-rule', onToggle && 'ml-7')}>
          {rows.map((row, i) => (
            <ChangeRow
              key={row.transaction_id ?? `${row.name}-${i}`}
              // The line above says the label for all of them.
              row={{ ...row, facts: [] }}
              hidden={hidden}
              fate={fate}
              select={onToggle && row.transaction_id ? {
                checked: !without.has(row.transaction_id), disabled, onChange: () => onToggleRow(row),
              } : undefined}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

/**
 * The rows of a confirmation as `groupsOf` has them. `onToggle(rows, tick)` ticks or unticks a
 * group and `onToggleRow(row)` one row; neither is given where nothing can be left out. `more`
 * is how many rows the server cut off: then no group says how many it has or what they come to.
 */
export default function GroupedRows({ groups, more = 0, className, ...rest }) {
  return (
    // Its own width decides where the totals stand, in a dialog as in the card.
    <div className="@container">
      <ul aria-label="What changes" className={className}>
        {groups.map(group => <Group key={group.label} {...group} cut={more > 0} {...rest} />)}
      </ul>
      {more > 0 && <p className="py-2 text-sm text-muted">{more} more are not shown.</p>}
    </div>
  )
}
