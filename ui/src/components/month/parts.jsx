import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import Amount from '../Amount.jsx'
import Block from '../Block.jsx'
import { cx } from '../ui/cx.js'
import { count } from '../../lib/plural.js'
import { txnFilterPath } from '../../lib/txnLink.js'
import { monthName, nb } from '../../lib/months.js'

// The accountant's double rule under the final total: a closed month's Kept carries it.
export function KeptFigure({ value, closed }) {
  const figure = <Amount value={value} decimals={0} />
  return closed
    ? <span className="inline-block border-b-[5px] border-double border-ink pb-0.5" data-double-rule>{figure}</span>
    : figure
}

// A "where it went" row: the whole row is the way into Transactions for exactly those payments.
const ROW = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-5 py-3 text-sm'
const NOT_SORTED = 'Not sorted yet'
export const categoryLabel = name => (name === 'Uncategorized' ? NOT_SORTED : name)

// The breakdown that sums to Went out: the category rows (net of refunds and paybacks),
// then the rows that reconcile to it, then the total, which is Went out itself.
//
// `fill` is for a card that sits beside a taller one: the card stretches to the same height
// (its background goes on), the rows keep their own height and sit at the top.
export function WhereItWent({ categories, breakdown, month, fill = false }) {
  const max = Math.max(1, ...categories.map(c => Math.abs(c.net)))
  const empty = categories.length === 0 && breakdown.extras.length === 0
  return (
    <Block title="Where it went" meta={<Amount value={breakdown.total} decimals={0} className="font-medium text-ink" />} className={fill ? 'flex h-full flex-col' : undefined}>
      {empty ? (
        <p className="px-5 pb-4 text-sm text-muted">Nothing went out this month.</p>
      ) : (
        <ul className={fill ? 'flex-1' : undefined}>
          {categories.map(c => (
            <li key={c.category} className="border-t border-rule">
              <Link
                to={txnFilterPath({ category: c.category, month })}
                className={cx(ROW, 'transition-colors duration-base hover:bg-hover')}
                data-row="category"
              >
                <span className="truncate text-ink">{categoryLabel(c.category)}</span>
                <Amount value={c.net} decimals={0} className="text-right text-ink" />
                <span aria-hidden="true" className="col-span-2 h-1.5 overflow-hidden rounded-full bg-raised">
                  <span className="block h-full rounded-full bg-accent" style={{ width: `${Math.min(100, (Math.max(c.net, 0) / max) * 100)}%` }} />
                </span>
              </Link>
            </li>
          ))}
          {breakdown.extras.map(e => (
            <li key={e.key} className="border-t border-rule">
              {e.key === 'transfers' ? (
                <Link
                  to={txnFilterPath({ category: 'Transfers', month })}
                  className={cx(ROW, 'text-muted transition-colors duration-base hover:bg-hover')}
                  data-row="extra"
                >
                  <span className="truncate">{e.label}{e.count != null && <span className="text-xs"> × {e.count}</span>}</span>
                  <Amount value={e.total} decimals={0} className="text-right" />
                </Link>
              ) : (
                <div className={cx(ROW, 'text-muted')} data-row="extra">
                  <span>{e.label}</span>
                  <Amount value={e.total} decimals={0} className="text-right" />
                </div>
              )}
            </li>
          ))}
          <li className="border-t border-border">
            <div className={cx(ROW, 'font-medium')} data-row="total">
              <span className="text-ink">Went out</span>
              <Amount value={breakdown.total} decimals={0} className="text-right text-ink" />
            </div>
          </li>
        </ul>
      )}
    </Block>
  )
}

// The payees money went to this month, largest first. Each row is the way into Transactions
// for that payee and month.
export function TopPayees({ payees, month, fill = false }) {
  return (
    <Block title="Top payees" meta="by money out" className={fill ? 'flex h-full flex-col' : undefined}>
      {payees.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">No payments went out this month.</p>
      ) : (
        <ul className={fill ? 'flex-1' : undefined}>
          {payees.map(p => (
            <li key={p.keys.join('|') || p.name} className="border-t border-rule">
              <Link
                to={txnFilterPath({ payeeKeys: p.keys, month })}
                state={{ payeeName: p.name }}
                className="flex items-baseline justify-between gap-3 px-5 py-2.5 text-sm transition-colors duration-base hover:bg-hover"
                data-row="payee"
              >
                <span className="min-w-0">
                  <span className="block truncate text-ink">{p.name}</span>
                  <span className="block text-xs text-muted">{count(p.count, 'payment')}</span>
                </span>
                <Amount value={p.total} decimals={0} className="text-ink" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Block>
  )
}

function ordinal(n) {
  const rest = n % 100
  if (rest >= 11 && rest <= 13) return `${n}th`
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`
}

// Active monthly commitments, one row per payee (the four SIP legs of one platform are one
// commitment). Their total is the server's recurring_summary, so the header is the rows.
export function commitments(recurring) {
  const byName = new Map()
  for (const r of recurring.filter(r => r.active && r.cadence === 'monthly')) {
    const g = byName.get(r.name) ?? { name: r.name, amount: 0, units: 0, paid: 0, keys: [], paidOn: null, usualDay: r.usual_day }
    g.amount += r.amount
    g.units += 1
    g.keys.push(...r.keys)
    if (r.paid_on) {
      g.paid += 1
      if (!g.paidOn || r.paid_on > g.paidOn) g.paidOn = r.paid_on
    }
    byName.set(r.name, g)
  }
  return [...byName.values()].sort((a, b) => b.amount - a.amount)
}

// `over` is true for a month that has ended: what was not paid then will not be, so it reads
// as not paid rather than still to come.
export function commitmentStatus(c, { over = false, month = null } = {}) {
  if (c.paid === c.units) return { paid: true, text: nb(`Paid ${dayjs(c.paidOn).format('D MMM')}`) }
  if (over) {
    const name = month ? monthName(month) : 'the month'
    if (c.paid > 0) return { paid: false, text: `${c.paid} of ${c.units} paid in ${name}` }
    return { paid: false, text: `Not paid in ${name}` }
  }
  if (c.paid > 0) return { paid: false, text: `${c.paid} of ${c.units} paid, the rest around the ${ordinal(c.usualDay)}` }
  return { paid: false, text: `Still to come, around the ${ordinal(c.usualDay)}` }
}

// What is still to pay comes first (largest first), then what is paid. Past `limit` rows only
// what is unpaid is still listed in full: it is the part worth acting on. `all` lists every
// commitment, in two columns from lg up (Money Map).
export function SpokenFor({ recurring, summary, month, over = false, limit = 5, all = false }) {
  const rows = commitments(recurring)
    .map(r => ({ ...r, status: commitmentStatus(r, { over, month }) }))
    .sort((a, b) => Number(a.status.paid) - Number(b.status.paid) || b.amount - a.amount)
  const shown = all ? rows : rows.filter((r, i) => i < limit || !r.status.paid)
  const rest = rows.filter(r => !shown.includes(r))
  const paid = rows.filter(r => r.status.paid).length
  return (
    <Block
      title="Spoken for each month"
      meta={rows.length > 0 && <Amount value={summary.monthly_total} decimals={0} className="font-medium text-ink" />}
      className="flex h-full flex-col"
    >
      {rows.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">
          No monthly commitments spotted yet. They show up after a few months of statements.
        </p>
      ) : (
        <ul className={cx('flex-1', all && 'lg:grid lg:grid-cols-2 lg:content-start')}>
          {shown.map(r => (
            <li key={r.name} className={cx('border-t border-rule', all && 'lg:odd:border-r')}>
              <Link
                to={txnFilterPath({ payeeKeys: r.keys, month })}
                state={{ payeeName: r.name }}
                className="flex items-baseline justify-between gap-3 px-5 py-2.5 text-sm transition-colors duration-base hover:bg-hover"
                data-row="commitment"
              >
                <span className="min-w-0">
                  <span className="block truncate text-ink">{r.name}</span>
                  <span className={cx('block text-xs', r.status.paid ? 'text-muted' : 'text-warning')}>{r.status.text}</span>
                </span>
                <Amount value={r.amount} decimals={0} className="text-ink" />
              </Link>
            </li>
          ))}
          {rest.length > 0 && (
            <li className="border-t border-rule">
              <Link
                to={`/money-map/${month}`}
                className="flex items-baseline justify-between gap-3 px-5 py-2.5 text-sm text-muted transition-colors duration-base hover:bg-hover hover:text-ink"
              >
                <span className="underline underline-offset-4">and {rest.length} more</span>
                <Amount value={rest.reduce((sum, r) => sum + r.amount, 0)} decimals={0} />
              </Link>
            </li>
          )}
        </ul>
      )}
      {rows.length > 0 && (
        <p className="mt-auto border-t border-border px-5 py-3 text-sm text-muted">
          {paid === rows.length ? `All ${rows.length} paid this month` : over ? `${paid} of ${rows.length} paid` : `${paid} of ${rows.length} paid so far`}
        </p>
      )}
    </Block>
  )
}

// The bars of Kept each month, on one scale from a zero line: a gain runs to the right of
// it, a loss to the left. All numbers are percentages of the track's width. A month that
// kept nothing is a hairline on the zero line, so every month has something to see.
const HAIRLINE = 0.8
export function trendGeometry(rows) {
  const up = Math.max(0, ...rows.map(r => r.kept))
  const down = Math.max(0, ...rows.map(r => -r.kept))
  const span = up + down
  const zero = span === 0 ? 0 : (down / span) * 100
  const bars = rows.map(r => {
    const width = span === 0 ? HAIRLINE : Math.max(HAIRLINE, (Math.abs(r.kept) / span) * 100)
    const negative = r.kept < 0
    const left = negative ? Math.max(0, zero - width) : Math.min(zero, 100 - width)
    return { month: r.month, negative, left, width }
  })
  return { zero, bars }
}

// Kept in each month the ledger holds, from a zero line: money kept to the right in the
// neutral colour, a month that lost money to the left in the danger colour, the shown month
// in the accent. Closed months are marked with a word (and the double rule under the bar).
export function KeptTrend({ trend, month, closedMonths }) {
  const rows = trend.slice(-12)
  const { zero, bars } = trendGeometry(rows)
  return (
    <Block title="Kept each month" className="flex h-full flex-col">
      <ul className="flex-1 pb-3">
        {rows.map((r, i) => {
          const closed = closedMonths.has(r.month)
          const current = r.month === month
          const partial = r.partial === true
          const bar = bars[i]
          const kind = bar.negative ? 'negative' : current ? 'current' : 'positive'
          return (
            <li key={r.month} className="grid grid-cols-[4.5rem_minmax(0,1fr)_5.5rem] items-center gap-3 border-t border-rule px-5 py-2 text-sm first:border-t-0" data-row="trend">
              <span className={cx('text-xs', current ? 'font-medium text-ink' : 'text-muted')}>{dayjs(`${r.month}-01`).format('MMM YYYY')}</span>
              <span aria-hidden="true" className="relative flex h-3 items-center">
                <span data-zero className="absolute inset-y-0 w-px bg-border-strong" style={{ left: `min(${zero}%, calc(100% - 1px))` }} />
                <span
                  data-bar={kind}
                  className={cx(
                    'absolute rounded-full',
                    closed ? 'h-2.5 border-b-[3px] border-double' : 'h-1.5',
                    kind === 'negative' && 'bg-negative border-negative',
                    kind === 'negative' && current && 'outline outline-1 outline-offset-2 outline-accent',
                    kind === 'current' && 'bg-accent border-accent',
                    kind === 'positive' && 'bg-chart-2 border-chart-2',
                    partial && 'opacity-40',
                  )}
                  style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
                />
              </span>
              <span className="text-right">
                <Amount value={r.kept} decimals={0} className={current ? 'text-ink' : 'text-muted'} />
                {closed && <span className="block text-xs text-muted">closed</span>}
                {partial && !closed && <span className="block text-xs text-muted">{dayjs(`${r.month}-01`).format('MMM')} so far</span>}
              </span>
            </li>
          )
        })}
      </ul>
    </Block>
  )
}

// One line per account under the statements step, in words.
export function accountWords(a, month) {
  const name = monthName(month)
  const day = d => nb(dayjs(d).format('D MMM'))
  if (a.state === 'missing') return `No statement for ${name}`
  const covered = a.state === 'in' ? 'The whole month' : `${a.from && a.from !== `${month}-01` ? `From ${day(a.from)} ` : ''}${a.through ? `to ${day(a.through)}` : ''}`.trim()
  const check = a.balanced === true ? 'balances check out' : a.balanced === false ? 'a balance does not check out' : 'no balances to check'
  return `${covered}, ${check}`
}
