import { useEffect, useState } from 'react'
import { api } from '../../lib/api.js'
import Amount from '../Amount.jsx'
import SpendBars from '../SpendBars.jsx'
import { Card } from '../ui'
import { monthName } from '../../lib/months.js'
import { shownLeft, spendRows } from '../../lib/spend.js'

// Beside a card: what the month of this transaction adds up to, read again after each
// answer (`version`) so it moves as the person checks.
export default function CheckSide({ month, version }) {
  const [figures, setFigures] = useState(null)
  useEffect(() => {
    let current = true
    api.get(`/insights?month=${month}`)
      .then(next => { if (current && next?.verdict) setFigures(next) })
      .catch(() => { /* a picture beside the card: without it the card still works */ })
    return () => { current = false }
  }, [month, version])

  if (!figures || figures.month !== month) return null
  const { verdict } = figures
  return (
    <Card as="aside" aria-label={`${monthName(month)} so far`}>
      <h2 className="text-base text-muted">Spent in {monthName(month)}</h2>
      <p className="mb-3 text-[2rem] font-medium leading-tight tracking-[-0.02em] text-ink">
        <Amount value={verdict.money_out} decimals={0} />
      </p>
      <SpendBars rows={spendRows(figures, 5, month)} />
      <dl className="mt-6 space-y-2">
        {[['Came in', verdict.money_in], ['Saved', verdict.invested], ['Left', shownLeft(verdict)]].map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3">
            <dt className="text-muted">{label}</dt>
            <dd className="text-ink"><Amount value={value ?? 0} decimals={0} /></dd>
          </div>
        ))}
      </dl>
    </Card>
  )
}
