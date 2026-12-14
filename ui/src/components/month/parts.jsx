import { Link } from 'react-router-dom'
import { Check } from 'lucide-react'
import dayjs from 'dayjs'
import Amount, { Percent } from '../Amount.jsx'
import Block from '../Block.jsx'
import OtherInNote from '../OtherInNote.jsx'
import { Button, Card, Stat } from '../ui'
import { cx } from '../ui/cx.js'
import { tileDelta } from '../../lib/tileDelta.js'
import { count } from '../../lib/plural.js'
import { txnFilterPath } from '../../lib/txnLink.js'
import { closeReason, monthName, nb, stepsDone } from '../../lib/months.js'

// The accountant's double rule under the final total: a closed month's Kept carries it.
export function KeptFigure({ value, closed }) {
  const figure = <Amount value={value} decimals={0} />
  return closed
    ? <span className="inline-block border-b-[5px] border-double border-ink pb-0.5" data-double-rule>{figure}</span>
    : figure
}

// Kept at 32px leads; Came in, Went out and Invested sit beside it. A cash view: Kept is
// Came in - Went out - Invested by construction. Each tile's change is against `vs`, the
// like-for-like comparison; with no comparison nothing is drawn.
const CELL = 'bg-surface'
export function VerdictStrip({ verdict, vs, closed }) {
  const { money_in, money_out, invested, kept, kept_rate, other_in, unsorted_in } = verdict
  const inNote = other_in > 0 || unsorted_in > 0 ? <OtherInNote amount={other_in} unsorted={unsorted_in} className="" /> : null
  return (
    <Card padded={false} className="overflow-hidden">
      <div className="grid grid-cols-2 gap-px bg-rule xl:grid-cols-4">
        <Stat
          bare className={CELL} label="Kept" lead value={<KeptFigure value={kept} closed={closed} />}
          delta={tileDelta(verdict, 'kept')} deltaLabel={vs}
          sub={kept_rate != null ? <><Percent value={kept_rate} /> of what came in</> : null}
        />
        <Stat
          bare className={CELL} label="Came in" value={<Amount value={money_in} decimals={0} />}
          delta={tileDelta(verdict, 'money_in')} deltaLabel={vs} sub={inNote}
        />
        <Stat
          bare className={CELL} label="Went out" goodWhen="down" value={<Amount value={money_out} decimals={0} />}
          delta={tileDelta(verdict, 'money_out')} deltaLabel={vs}
        />
        <Stat
          bare className={CELL} label="Invested" value={<Amount value={invested} decimals={0} />}
          delta={tileDelta(verdict, 'invested')} deltaLabel={vs} sub="not part of Went out"
        />
      </div>
    </Card>
  )
}

// The one sentence the page exists for.
export function Finding({ verdict, vs, period, closed }) {
  const { kept, kept_rate: rate, money_in: cameIn } = verdict
  const against = verdict.prev?.kept_rate != null && vs ? <>, against <Percent value={verdict.prev.kept_rate} /> over {vs}</> : null
  const runs = !closed && period?.partial && period.covered_through
    ? nb(` The statements run to ${dayjs(period.covered_through).format('D MMM')}.`)
    : ''
  // The block keeps the sentence to a measure that leaves the title row's actions beside it.
  const Wrap = ({ children }) => <span className="block max-w-[34rem]">{children}</span>
  if (cameIn <= 0) return <Wrap>No money came in{closed ? '' : ' so far'}. Here is where it went.{runs}</Wrap>
  if (kept < 0) {
    return <Wrap>You spent <Amount value={Math.abs(kept)} decimals={0} className="font-bold" /> more than came in.{runs}</Wrap>
  }
  return (
    <Wrap>
      You {closed ? 'kept' : 'have kept'} <Amount value={kept} decimals={0} className="font-bold" /> of the{' '}
      <Amount value={cameIn} decimals={0} />{' '}that came in
      {rate != null && <>, <Percent value={rate} className="font-bold" /></>}
      {against}.{runs}
    </Wrap>
  )
}

// A "where it went" row: the whole row is the way into the Ledger for exactly those payments.
const ROW = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-5 py-3 text-sm'
const NOT_SORTED = 'Not sorted yet'
export const categoryLabel = name => (name === 'Uncategorized' ? NOT_SORTED : name)

// The breakdown that sums to Went out: the category rows (net of refunds and paybacks),
// then the rows that reconcile to it, then the total, which is Went out itself.
export function WhereItWent({ categories, breakdown, month }) {
  const max = Math.max(1, ...categories.map(c => Math.abs(c.net)))
  const empty = categories.length === 0 && breakdown.extras.length === 0
  return (
    <Block title="Where it went" meta={<Amount value={breakdown.total} decimals={0} className="font-medium text-ink" />} className="h-full">
      {empty ? (
        <p className="px-5 pb-4 text-sm text-muted">Nothing went out this month.</p>
      ) : (
        <ul>
          {categories.map(c => (
            <li key={c.category} className="border-t border-rule">
              <Link
                to={txnFilterPath({ category: c.category, month })}
                className={cx(ROW, 'transition-colors duration-base hover:bg-raised')}
                data-row="category"
              >
                <span className="truncate text-ink">{categoryLabel(c.category)}</span>
                <Amount value={c.net} decimals={0} className="text-right text-ink" />
                <span aria-hidden="true" className="col-span-2 h-1.5 overflow-hidden rounded-full bg-raised">
                  <span className="block h-full rounded-full bg-hue" style={{ width: `${Math.min(100, (Math.max(c.net, 0) / max) * 100)}%` }} />
                </span>
              </Link>
            </li>
          ))}
          {breakdown.extras.map(e => (
            <li key={e.key} className="border-t border-rule">
              {e.key === 'transfers' ? (
                <Link
                  to={txnFilterPath({ category: 'Transfers', month })}
                  className={cx(ROW, 'text-muted transition-colors duration-base hover:bg-raised')}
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

export function SpokenFor({ recurring, summary, month, over = false, limit = 6 }) {
  const rows = commitments(recurring)
  const shown = rows.slice(0, limit)
  const rest = rows.slice(limit)
  const paid = rows.filter(r => commitmentStatus(r).paid).length
  return (
    <Block
      title="Spoken for each month"
      meta={rows.length > 0 && <Amount value={summary.monthly_total} decimals={0} className="font-medium text-ink" />}
      className="h-full"
    >
      {rows.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">
          No monthly commitments spotted yet. They show up after a few months of statements.
        </p>
      ) : (
        <ul>
          {shown.map(r => {
            const status = commitmentStatus(r, { over, month })
            return (
              <li key={r.name} className="border-t border-rule">
                <Link
                  to={txnFilterPath({ payeeKeys: r.keys, month })}
                  state={{ payeeName: r.name }}
                  className="flex items-baseline justify-between gap-3 px-5 py-2.5 text-sm transition-colors duration-base hover:bg-raised"
                  data-row="commitment"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-ink">{r.name}</span>
                    <span className={cx('block text-xs', status.paid ? 'text-muted' : 'text-warning')}>{status.text}</span>
                  </span>
                  <Amount value={r.amount} decimals={0} className="text-ink" />
                </Link>
              </li>
            )
          })}
          {rest.length > 0 && (
            <li className="flex items-baseline justify-between gap-3 border-t border-rule px-5 py-2.5 text-sm text-muted">
              <span>and {rest.length} more</span>
              <Amount value={rest.reduce((sum, r) => sum + r.amount, 0)} decimals={0} />
            </li>
          )}
        </ul>
      )}
      {rows.length > 0 && (
        <p className="border-t border-border px-5 py-3 text-sm text-muted">
          {paid === rows.length ? `All ${rows.length} paid this month` : over ? `${paid} of ${rows.length} paid` : `${paid} of ${rows.length} paid so far`}
        </p>
      )}
    </Block>
  )
}

// Kept in each month the ledger holds: bars on one scale, the shown month in the hue,
// closed months marked with a word (and the double rule under the bar).
export function KeptTrend({ trend, month, closedMonths }) {
  const rows = trend.slice(-12)
  const max = Math.max(1, ...rows.map(r => Math.abs(r.kept)))
  return (
    <Block title="Kept each month" className="h-full">
      <ul className="pb-3">
        {rows.map(r => {
          const closed = closedMonths.has(r.month)
          const current = r.month === month
          const partial = r.partial === true
          return (
            <li key={r.month} className="grid grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-3 border-t border-rule px-5 py-2 text-sm first:border-t-0" data-row="trend">
              <span className={cx('text-xs', current ? 'font-medium text-ink' : 'text-muted')}>{dayjs(`${r.month}-01`).format('MMM YYYY')}</span>
              <span aria-hidden="true" className="flex h-3 items-center">
                <span
                  className={cx(
                    'block rounded-full',
                    closed ? 'h-2.5 border-b-[3px] border-double' : 'h-1.5',
                    current ? 'bg-hue border-hue' : 'bg-chart-2 border-chart-2',
                    partial && 'opacity-40',
                  )}
                  style={{ width: `${Math.max(2, (Math.abs(r.kept) / max) * 100)}%` }}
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

function Step({ done, title, sub, action, wait }) {
  return (
    <div className={cx('flex items-start gap-3 border-t border-rule px-5 py-3 first:border-t-0', done && 'text-muted')} data-step data-done={done ? 'true' : 'false'}>
      <span aria-hidden="true" className={cx('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border', done ? 'border-positive text-positive' : 'border-control text-transparent')}>
        {done && <Check size={11} />}
      </span>
      <div className="min-w-0 flex-1 text-sm">
        <p className="font-medium text-ink">
          <span className="sr-only">{done ? 'Done: ' : wait ? 'Waiting: ' : 'To do: '}</span>{title}
        </p>
        {sub}
      </div>
      {action}
    </div>
  )
}

const SUB = 'mt-0.5 block text-xs text-muted'

// The statements step in one line: what is in and how far it runs, or who is missing.
export function statementsTitle(accounts, month) {
  if (accounts.length === 0) return 'No statements for this month yet'
  const missing = accounts.filter(a => a.state === 'missing')
  if (missing.length > 0) {
    const names = missing.map(a => a.name)
    const who = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]
    return `${who} ${names.length > 1 ? 'have' : 'has'} no statement for ${monthName(month)}`
  }
  const through = accounts.map(a => a.through).filter(Boolean).sort().at(-1)
  const here = accounts.length
  return `${count(here, 'statement')} ${here === 1 ? 'is' : 'are'} in${through ? `, to ${nb(dayjs(through).format('D MMM'))}` : ''}`
}

// The checklist of a month, from GET /api/months/<month>. A closed month shows it as it
// stood at the close. `onClose` is given while the month can be closed from here.
export function Checklist({ month, state }) {
  const checklist = state.checklist
  const closed = state.state === 'closed'
  const { statements, uncategorised, to_confirm: confirm, month_over: over } = checklist
  const done = stepsDone(checklist)
  const reason = closeReason(checklist)
  const name = monthName(month)
  const last = dayjs(`${month}-01`).endOf('month')
  return (
    <Block
      title={closed ? `${name} was closed` : `Close ${name}`}
      meta={`${done} of 4 done`}
      className="flex h-full flex-col"
    >
      <div>
        <Step
          done={statements.done}
          title={statementsTitle(statements.accounts, month)}
          sub={statements.accounts.map(a => (
            <span key={a.account_id ?? a.name} className={SUB} data-account>
              {a.name} · {accountWords(a, month)}
            </span>
          ))}
        />
        <Step
          done={uncategorised.done}
          title={uncategorised.done ? 'Every payment has a category' : `${count(uncategorised.count, 'payment')} ${uncategorised.count === 1 ? 'has' : 'have'} no category`}
          sub={<span className={SUB}>{uncategorised.done ? 'Nothing left out of the totals' : <><Amount value={uncategorised.amount} decimals={0} /> not yet in any total</>}</span>}
          action={!uncategorised.done && !closed && <Button as={Link} to="/sort" size="sm">Sort</Button>}
        />
        <Step
          done={confirm.done}
          title={confirm.done ? 'Every guess is confirmed' : `${count(confirm.count, 'guess', 'guesses')} to confirm`}
          sub={<span className={SUB}>{confirm.done ? 'The ledger is all yours now' : 'Each is a payment with a category the app is not sure of'}</span>}
          action={!confirm.done && !closed && <Button as={Link} to="/sort" size="sm">Check</Button>}
        />
        <Step
          wait={!over.done}
          done={over.done}
          title={over.done ? `${name} is over` : `${count(over.days_left, 'day')} still to come`}
          sub={!over.done && <span className={SUB}>Until {nb(last.format('D MMM'))}, when more payments can still arrive</span>}
        />
      </div>
      {!closed && (
        <div className="mt-auto border-t border-border px-5 py-3">
          <p className="text-xs text-muted" id="close-reason">
            {state.state === 'ready'
              ? 'Everything is in place. Close it from the top of the page; it locks the month and writes its one-page summary.'
              : reason || 'Closing locks the month and writes its one-page summary.'}
          </p>
          {state.state !== 'ready' && (
            <Button variant="secondary" size="sm" className="mt-2" disabled aria-describedby="close-reason">
              Close {name}
            </Button>
          )}
        </div>
      )}
    </Block>
  )
}
