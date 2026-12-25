import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import Amount from './Amount.jsx'
import CategoryIcon from './CategoryIcon.jsx'
import SpendBars from './SpendBars.jsx'
import { Card } from './ui'
import { cx } from './ui/cx.js'
import { monthName } from '../lib/months.js'
import { spendRows } from '../lib/spend.js'
import { useMediaQuery } from '../lib/useMediaQuery.js'

const SHOWN = 8

const monthWithMost = rows => {
  const per = new Map()
  for (const row of rows) per.set(row.txn_date.slice(0, 7), (per.get(row.txn_date.slice(0, 7)) ?? 0) + 1)
  return [...per].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))[0]?.[0] ?? null
}
const hasCategory = row => Boolean(row.category) && row.category !== 'Uncategorized'

// Each transaction of the statements being added, as it gets its category, and what the
// month adds up to so far. Nothing is staged: the rows are read again each time a job
// says it has got further (`progress`, any value that changes), and a row appears once the server has a category
// for it.
export default function LiveCategorising({ statementIds, progress, onCounts }) {
  const [rows, setRows] = useState([])
  const [figures, setFigures] = useState(null)
  // The ids in the order they got their category, newest first.
  const order = useRef([])
  const key = statementIds.join(',')
  const narrow = useMediaQuery('(max-width: 799px)')

  useEffect(() => {
    let current = true
    async function read() {
      try {
        const lists = await Promise.all(key.split(',').map(id => api.get(`/transactions?statement_id=${id}&include=annotation&limit=1000`)))
        if (!current) return
        const all = lists.flat()
        const fresh = all.filter(r => hasCategory(r) && !order.current.includes(r.id)).map(r => r.id)
        order.current = [...fresh, ...order.current]
        setRows(all)
        const month = monthWithMost(all)
        onCounts({ month, found: all.length, done: all.filter(hasCategory).length })
        if (!month) return
        const next = await api.get(`/insights?month=${month}`)
        if (current) setFigures(next)
      } catch { /* the job's own progress still shows on the file's row */ }
    }
    read()
    return () => { current = false }
  }, [key, progress, onCounts])

  const byId = new Map(rows.map(r => [r.id, r]))
  const done = order.current.map(id => byId.get(id)).filter(Boolean).slice(0, SHOWN)

  return (
    <div className="grid gap-4 @min-[56rem]:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
      <Card as="section" aria-label="From your statement">
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <h2 className="text-base font-medium text-ink">From your statement</h2>
          <span className="text-sm text-muted">Category</span>
        </div>
        <ul className="h-96 overflow-hidden">
          {done.map(row => (
            <li key={row.id} className="flex h-12 items-center gap-4 border-t border-rule motion-safe:animate-[fade-in_300ms]">
              <span className="min-w-0 flex-1 truncate text-ink">{row.payee || row.raw_description}</span>
              <Amount value={row.amount} debitCredit={row.debit_credit === 'credit' ? 'credit' : undefined} className="text-muted max-sm:hidden" />
              <span className={cx('flex w-40 min-w-0 shrink-0 items-center gap-2 font-medium max-nav:w-32', row.guess ? 'text-accent' : 'text-ink')}>
                <CategoryIcon category={row.category} size={18} />
                <span className="min-w-0 break-words leading-tight max-nav:text-sm">{row.category}{row.guess ? '?' : ''}</span>
              </span>
            </li>
          ))}
        </ul>
      </Card>
      {figures?.verdict && !narrow && (
        <Card as="section" aria-label={`${monthName(figures.month)} so far`}>
          <h2 className="text-base text-muted">Spent in {monthName(figures.month)}</h2>
          <p className="mb-3 text-[2rem] font-medium leading-tight tracking-[-0.02em] text-ink">
            <Amount value={figures.verdict.money_out} decimals={0} />
          </p>
          <SpendBars rows={spendRows(figures, 5, figures.month)} />
        </Card>
      )}
    </div>
  )
}
