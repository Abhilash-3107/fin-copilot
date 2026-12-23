import { txnFilterPath } from './txnLink.js'

// What was spent, as This month and Check show it: the largest few rows and one for the
// rest, which together are Spent (verdict.money_out) to the last figure shown. The rows
// are the categories and, among them, the money that left for people, cash and the like.
const REST = 'Everything else'
const mapPath = key => `/money-map?${new URLSearchParams({ category: key })}`

// Left, as shown beside the other three: what remains of the figures on the screen. Each
// is rounded on its own, so the server's Left, rounded, can be a rupee off them; this one
// always adds up as read.
export const shownLeft = verdict => Math.round(verdict.money_in) - Math.round(verdict.money_out) - Math.round(verdict.invested)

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
  const hidden = all.slice(limit)
  if (hidden.length) {
    const total = Math.round(hidden.reduce((t, r) => t + r.amount, 0))
    const unlisted = (guesses?.money_out ?? 0) - rows.reduce((t, r) => t + r.guess, 0)
    rows.push({ key: 'rest', label: REST, rest: true, category: null, total, guess: Math.max(0, Math.min(total, unlisted)), to: `/money-map/${month}?open=categories` })
  }
  // Spent is what left; the rows above are what it cost after refunds and paybacks. The
  // difference gets a line of its own, without a bar: it is not a kind of spending.
  const back = Math.round(verdict.money_out - all.reduce((t, r) => t + r.amount, 0))
  // What rounding leaves over goes to the largest row.
  const left = Math.round(verdict.money_out) - back - rows.reduce((t, r) => t + r.total, 0)
  if (left !== 0 && rows.length) rows[0] = { ...rows[0], total: rows[0].total + left }
  if (back !== 0) {
    rows.push({
      key: 'refunds', plain: true, category: null, total: back, guess: 0,
      label: back > 0 ? 'Later refunded or paid back' : 'Refunds from other months, taken off',
    })
  }
  return rows
}
