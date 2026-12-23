import { txnFilterPath } from './txnLink.js'

// What was spent, as This month and Check show it: the largest few rows and one for the
// rest, which together are Spent (verdict.money_out) to the last figure shown. The rows
// are the categories and, among them, the money that left for people, cash and the like.
const REST = 'Everything else'
const mapPath = key => `/money-map?${new URLSearchParams({ category: key })}`

export function spendRows(figures, limit, month) {
  const { categories, breakdown, verdict, guesses } = figures
  const all = [
    ...categories.filter(c => c.net > 0).map(c => (c.category === 'Uncategorized'
      ? { key: c.category, label: 'No category', category: c.category, amount: c.net, guess: 0, to: txnFilterPath({ category: c.category, month }) }
      : { key: c.category, label: c.category, category: c.category, amount: c.net, guess: c.guess ?? 0, to: mapPath(c.category) })),
    ...breakdown.extras.filter(e => e.key !== 'paid_back' && e.total > 0).map(e => (
      { key: e.key, label: e.label, category: e.key === 'transfers' ? 'Transfers' : null, amount: e.total, guess: e.guess ?? 0, to: mapPath(e.key) })),
  ].sort((a, b) => b.amount - a.amount)

  const rows = all.slice(0, limit).map(r => ({ ...r, total: Math.round(r.amount) }))
  const rest = Math.round(verdict.money_out) - rows.reduce((t, r) => t + r.total, 0)
  if (rest !== 0) {
    const unlisted = (guesses?.money_out ?? 0) - rows.reduce((t, r) => t + r.guess, 0)
    rows.push({ key: 'rest', label: REST, rest: true, category: null, total: rest, guess: Math.max(0, Math.min(rest, unlisted)), to: `/money-map/${month}?open=categories` })
  }
  return rows
}
