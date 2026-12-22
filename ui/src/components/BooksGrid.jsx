import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Lock, Pencil } from 'lucide-react'
import dayjs from 'dayjs'
import Amount from './Amount.jsx'
import NameField from './NameField.jsx'
import { Card, CardHeader, IconButton } from './ui'
import { count } from '../lib/plural.js'
import { txnFilterPath } from '../lib/txnLink.js'

// How much of a month a cell's statements cover, in words: "Full month", "to 15 Nov",
// "from 10 Oct", "10 to 15 Nov"; two statements say so.
export function coverageText(cell, month) {
  const first = `${month}-01`
  const last = dayjs(first).endOf('month').format('YYYY-MM-DD')
  const day = d => dayjs(d).format('D MMM')
  const parts = cell.full ? ['Full month'] : cell.covered.map(([start, end]) => {
    if (start === first) return `to ${day(end)}`
    if (end === last) return `from ${day(start)}`
    return `${dayjs(start).format('D')} to ${day(end)}`
  })
  const several = cell.statement_ids.length > 1 ? [`${cell.statement_ids.length} statements`] : []
  return [...parts, ...several].join(', ')
}

// The stored balance check of one statement, in words: "41 of 41 balances check out".
export function checkText({ checked, consistent }) {
  if (!checked) return 'No balances to check'
  return `${consistent} of ${checked} ${checked === 1 ? 'balance checks' : 'balances check'} out`
}

// Which statement a check is of, for a cell that holds several or whose statement spans
// several months: its months ("Aug to Oct"), the whole month ("Oct 2026"), or the days of
// the month it covers ("14 to 31 Oct").
function statementName({ months, covered }, month) {
  if (months) {
    const [first, last] = months.map(m => dayjs(m))
    const format = first.year() === last.year() ? 'MMM' : 'MMM YYYY'
    return `${first.format(format)} to ${last.format(format)}`
  }
  const [start, end] = covered
  const last = dayjs(`${month}-01`).endOf('month').format('YYYY-MM-DD')
  if (start === `${month}-01` && end === last) return dayjs(`${month}-01`).format('MMM YYYY')
  return `${dayjs(start).format('D')} to ${dayjs(end).format('D MMM')}`
}

// The check of everything a cell holds, one statement at a time and never added up: a
// statement's check is of its whole file, so summing the files of a cell (or reading a
// spanning file's count as this month's) would not say anything about the payments shown.
// A cell with one statement within the month needs no name for it.
export function cellCheckText(cell, month) {
  const checks = cell.statement_checks
  if (!checks) return checkText(cell.balance_check)
  if (checks.length === 1 && !checks[0].months) return checkText(checks[0])
  return checks.map(c => `${statementName(c, month)} statement: ${checkText(c)}`).join('; ')
}

// What a cell says in its small print: how much of the month is covered in a word or two, and
// the balances in a few characters. The full words are the cell's title and accessible name.
export function coverageShort(cell, month) {
  if (cell.full) return 'Full'
  if (cell.covered.length > 1) return 'Partial'
  const [start, end] = cell.covered[0]
  const first = `${month}-01`
  const last = dayjs(first).endOf('month').format('YYYY-MM-DD')
  const day = d => dayjs(d).format('D MMM')
  if (start === first) return `to ${day(end)}`
  if (end === last) return `from ${day(start)}`
  return `${dayjs(start).format('D')}-${day(end)}`
}

// The balances in a few characters: a word for the cell as a whole. The counts are in its
// title and accessible name, statement by statement.
export function checkShort({ checked, consistent }) {
  if (!checked) return 'No balances'
  return consistent === checked ? 'Balanced' : 'Not balanced'
}

// The whole sentence of a cell, for its accessible name and title.
function cellWords(label, month, cell) {
  const when = dayjs(month).format('MMMM YYYY')
  if (cell.gap) return `${label}, ${when}, no statement`
  return [
    label, when, count(cell.payments, 'payment'), coverageText(cell, month),
    cellCheckText(cell, month),
  ].join(', ')
}

// A cell is a bordered box of four lines of small print (12px, 16px apart), so every cell
// in a row is the same height whatever it holds.
const CELL_BOX = 'h-20 rounded-control border px-2 py-1 text-xs leading-4'

function Cell({ account, month, cell, selected, onShowStatements }) {
  const when = dayjs(month).format('MMMM YYYY')
  if (!cell) return <td className="border-b border-rule" />
  if (cell.gap) {
    const words = cellWords(account.account_label, month, cell)
    return (
      <td className="border-b border-rule p-1 align-top">
        <div
          role="img"
          aria-label={words}
          title={words}
          className={`${CELL_BOX} flex items-center justify-center border-dashed border-warning text-center text-warning`}
        >
          No statement
        </div>
      </td>
    )
  }
  const { checked, consistent } = cell.balance_check
  const off = checked > 0 && consistent < checked
  const words = cellWords(account.account_label, month, cell)
  return (
    <td className="border-b border-rule p-1 align-top">
      <div className={`${CELL_BOX} ${selected ? 'border-control bg-active' : 'border-border bg-raised'}`}>
        <Link
          to={txnFilterPath({ month, account: account.id })}
          aria-label={words}
          title={words}
          className="block rounded-control whitespace-nowrap hover:text-ink"
        >
          <span className="block font-medium text-ink">{count(cell.payments, 'payment')}</span>
          <span className={`block ${cell.full ? 'text-muted' : 'text-warning'}`}>{coverageShort(cell, month)}</span>
          <span className={`block ${off ? 'text-warning' : 'text-muted'}`}>{checkShort(cell.balance_check)}</span>
        </Link>
        <button
          type="button"
          aria-label={`Statements in ${account.account_label}, ${when}`}
          aria-pressed={selected}
          onClick={() => onShowStatements(account.id, month)}
          className="rounded-control whitespace-nowrap text-muted underline underline-offset-2 hover:text-ink"
        >
          {count(cell.statement_ids.length, 'statement')}
        </button>
      </div>
    </td>
  )
}

// The widths that fit 3 accounts by 8 months at 1440: below them the grid scrolls inside its box.
const ACCOUNT_REM = 11
const MONTH_REM = 6.5
const MONTH_MAX_REM = 11

// The books: one row per account, one column per month, newest first. A month an
// account has no statement for, between its first and its last, is a visible gap.
// A cell opens Transactions for that account and month; its statements button picks
// them out in the list below, where every per-statement action lives.
export default function BooksGrid({ books, selected, onShowStatements, onRename }) {
  const [renaming, setRenaming] = useState(null)
  const renameButtons = useRef({})
  const scroller = useRef(null)
  // Below the width that fits the months, the grid scrolls inside its box; the edge says there is more.
  const [moreRight, setMoreRight] = useState(false)
  const months = [...books.months].reverse()
  const shown = books.accounts.length > 0

  useEffect(() => {
    const box = scroller.current
    if (!box) return undefined
    const update = () => setMoreRight(box.scrollLeft + box.clientWidth < box.scrollWidth - 1)
    update()
    box.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(box)
    return () => {
      box.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [shown, months.length])

  if (!shown) return null

  function endRename(id) {
    setRenaming(null)
    // Back to the control that started it.
    setTimeout(() => renameButtons.current[id]?.focus(), 0)
  }

  return (
    <Card as="section" aria-labelledby="books-title" padded={false} className="overflow-hidden">
      <div className="px-5 pt-4">
        <CardHeader id="books-title" title="Your books" className="mb-1" />
        <p className="pb-3 text-sm text-muted">
          One row per account, one column per month. A month with no statement shows as a gap.
        </p>
      </div>
      <div className="relative">
        <div ref={scroller} className="overflow-x-auto pr-4">
          {/* Fills the width when there are many months, but a month never grows wider than
              MONTH_MAX_REM, so one or two months still read as cells and not as banners. */}
          <table
            aria-labelledby="books-title"
            className="table-fixed border-collapse text-sm"
            style={{
              minWidth: `${ACCOUNT_REM + months.length * MONTH_REM}rem`,
              width: `min(100%, ${ACCOUNT_REM + months.length * MONTH_MAX_REM}rem)`,
            }}
          >
            <colgroup>
              <col style={{ width: `${ACCOUNT_REM}rem` }} />
              {months.map(m => <col key={m} />)}
            </colgroup>
            <thead>
              <tr>
                <th scope="col" className="sticky left-0 z-sticky h-9 border-b border-border bg-surface px-5 text-left text-xs font-normal text-muted">
                  Account
                </th>
                {months.map(m => (
                  <th
                    key={m}
                    scope="col"
                    data-month-state={books.month_states?.[m]}
                    className={`h-9 whitespace-nowrap px-2 text-left text-xs font-normal text-muted ${
                      books.month_states?.[m] === 'closed' ? 'border-b-[3px] border-double border-ink' : 'border-b border-border'
                    }`}
                  >
                    {dayjs(m).format('MMM YYYY')}
                    {books.month_states?.[m] === 'closed' && (
                      <span className="ml-1.5 inline-flex items-center gap-0.5 text-ink">
                        <Lock size={10} aria-hidden="true" />Closed
                      </span>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {books.accounts.map(account => (
                <tr key={account.id}>
                  <th scope="row" className="sticky left-0 z-sticky border-b border-rule bg-surface py-1 pl-5 pr-2 text-left align-top font-normal">
                    {renaming === account.id ? (
                      <NameField
                        initial={account.account_label}
                        onSave={async name => {
                          // The words already shown are no change, and must not turn a derived label into a name.
                          if (name.trim() === account.account_label || await onRename(account.id, name)) endRename(account.id)
                        }}
                        onCancel={() => endRename(account.id)}
                      />
                    ) : (
                      <>
                        <div className="flex items-center gap-1">
                          <span className="min-w-0 truncate font-medium text-ink" title={account.account_label}>{account.account_label}</span>
                          <IconButton
                            size="sm"
                            icon={Pencil}
                            label={`Rename ${account.account_label}`}
                            ref={node => { renameButtons.current[account.id] = node }}
                            onClick={() => setRenaming(account.id)}
                          />
                        </div>
                        {account.balance != null && (
                          <p className="text-xs text-muted">
                            <Amount value={account.balance} decimals={0} className="text-ink" />
                            {' '}as of {dayjs(account.balance_as_of).format('D MMM YYYY')}
                          </p>
                        )}
                      </>
                    )}
                  </th>
                  {months.map(m => (
                    <Cell
                      key={m}
                      account={account}
                      month={m}
                      cell={account.cells[m]}
                      selected={selected?.accountId === account.id && selected?.month === m}
                      onShowStatements={onShowStatements}
                    />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {moreRight && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-linear-to-l from-surface to-transparent" />
        )}
      </div>
      {books.transfers.length > 0 && (
        <div className="border-t border-border px-5 py-4">
          <h3 className="mb-2 text-sm font-medium text-ink">Moved between your accounts</h3>
          <ul className="space-y-1 text-sm text-muted">
            {books.transfers.slice(0, 6).map(t => (
              <li key={t.transaction_id}>
                Moved <Amount value={t.amount} decimals={0} className="text-ink" /> from {t.from_label} to {t.to_label} on {dayjs(t.txn_date).format('D MMM')}, not counted
              </li>
            ))}
          </ul>
          {books.transfers.length > 6 && <p className="mt-1 text-xs text-muted">and {books.transfers.length - 6} more</p>}
        </div>
      )}
    </Card>
  )
}
