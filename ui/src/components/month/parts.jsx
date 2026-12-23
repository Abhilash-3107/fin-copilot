import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import Amount, { Percent } from '../Amount.jsx'
import Block from '../Block.jsx'
import OtherInNote from '../OtherInNote.jsx'
import { Button, Card, Stat } from '../ui'
import { cx } from '../ui/cx.js'
import { tileDelta } from '../../lib/tileDelta.js'
import { count } from '../../lib/plural.js'
import { txnFilterPath } from '../../lib/txnLink.js'
import { closeReason, learnedSentence, monthName, nb, stepsDone } from '../../lib/months.js'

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
          sub={kept < 0
            ? <><Amount value={Math.abs(kept)} decimals={0} /> more went out than came in</>
            : kept_rate != null ? <><Percent value={kept_rate} /> of what came in</> : null}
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

// The one sentence the page exists for, and a second one about the month before. A rate
// below zero is never printed: a month that ended short says how short, in money.
export function Finding({ verdict, vs, period, closed }) {
  const { kept, kept_rate: rate, money_in: cameIn, prev } = verdict
  const partial = !closed && period?.partial
  const runs = partial && period.covered_through
    ? nb(` The statements run to ${dayjs(period.covered_through).format('D MMM')}.`)
    : ''
  // The block keeps the sentence to a measure that leaves the title row's actions beside it.
  const Wrap = ({ children }) => <span className="block max-w-[34rem]">{children}</span>
  if (cameIn <= 0) return <Wrap>No money came in{closed ? '' : ' so far'}. Here is where it went.{runs}</Wrap>
  if (kept < 0) {
    return <Wrap>You spent <Amount value={Math.abs(kept)} decimals={0} className="font-semibold" /> more than came in.{runs}</Wrap>
  }
  let before = null
  if (prev && vs) {
    if (prev.kept < 0) {
      before = <> {vs} ended <Amount value={Math.abs(prev.kept)} decimals={0} /> short.</>
    } else if (prev.kept_rate != null) {
      before = <> {/^[A-Z][a-z]+$/.test(vs) ? 'In' : 'Over'} {vs} you kept <Percent value={prev.kept_rate} />.</>
    }
  }
  return (
    <Wrap>
      {partial ? 'So far you have kept' : 'You kept'} <Amount value={kept} decimals={0} className="font-semibold" />
      {rate != null && <>, <Percent value={rate} className="font-semibold" /> of the</>}
      {rate == null && ' of the'}{' '}
      <Amount value={cameIn} decimals={0} /> that came in.{before}{runs}
    </Wrap>
  )
}

// A "where it went" row: the whole row is the way into Transactions for exactly those payments.
const ROW = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-5 py-3 text-sm'
const NOT_SORTED = 'Not sorted yet'
export const categoryLabel = name => (name === 'Uncategorized' ? NOT_SORTED : name)

// This month's short view: the five largest categories and the way to the rest.
export function WhereItWentTop({ categories, breakdown, month }) {
  const top = categories.slice(0, 5)
  const max = Math.max(1, ...categories.map(c => Math.abs(c.net)))
  return (
    <Block title="Where it went" meta={<Amount value={breakdown.total} decimals={0} className="font-medium text-ink" />} className="flex h-full flex-col">
      {top.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">Nothing went out this month.</p>
      ) : (
        <ul className="flex-1">
          {top.map(c => (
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
        </ul>
      )}
      <p className="mt-auto border-t border-border px-5 py-3 text-sm">
        <Link to={`/money-map/${month}`} className="font-medium text-ink underline underline-offset-4">All categories in Money Map</Link>
      </p>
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
// what is unpaid is still listed in full: it is the part worth acting on.
export function SpokenFor({ recurring, summary, month, over = false, limit = 5 }) {
  const rows = commitments(recurring)
    .map(r => ({ ...r, status: commitmentStatus(r, { over, month }) }))
    .sort((a, b) => Number(a.status.paid) - Number(b.status.paid) || b.amount - a.amount)
  const shown = rows.filter((r, i) => i < limit || !r.status.paid)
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
        <ul className="flex-1">
          {shown.map(r => (
            <li key={r.name} className="border-t border-rule">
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

// One line per account under the statements step, in words.
export function accountWords(a, month) {
  const name = monthName(month)
  const day = d => nb(dayjs(d).format('D MMM'))
  if (a.state === 'missing') return `No statement for ${name}`
  const covered = a.state === 'in' ? 'The whole month' : `${a.from && a.from !== `${month}-01` ? `From ${day(a.from)} ` : ''}${a.through ? `to ${day(a.through)}` : ''}`.trim()
  const check = a.balanced === true ? 'balances check out' : a.balanced === false ? 'a balance does not check out' : 'no balances to check'
  return `${covered}, ${check}`
}

function Step({ title, sub, action, wait }) {
  return (
    <div className="flex items-start gap-3 border-t border-rule px-5 py-3" data-step data-done="false">
      <span aria-hidden="true" className="mt-0.5 size-4 shrink-0 rounded-full border border-control" />
      <div className="min-w-0 flex-1 text-sm">
        <p className="font-medium text-ink">
          <span className="sr-only">{wait ? 'Waiting: ' : 'To do: '}</span>{title}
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

// What each finished step says, in the one muted line that stands for all of them.
function doneWords(checklist, month) {
  const { statements, uncategorised, to_confirm: confirm, month_over: over } = checklist
  return [
    statements.done && 'statements in',
    uncategorised.done && 'every payment has a category',
    confirm.done && 'every guess confirmed',
    over.done && `${monthName(month)} is over`,
  ].filter(Boolean).join(', ')
}

// The checklist of a month, from GET /api/months/<month>. A closed month shows it as it
// stood at the close. Finished steps are one muted line; only what is open is shown in full,
// each with its one action. `onClose` closes the month: the card's one primary button when
// the month is ready, a quiet disabled one with its reason when not.
export function Checklist({ month, state, onClose, closing = false, learned = null }) {
  const checklist = state.checklist
  const closed = state.state === 'closed'
  const { statements, uncategorised, to_confirm: confirm, month_over: over } = checklist
  const done = stepsDone(checklist)
  const reason = closeReason(checklist)
  const name = monthName(month)
  const last = dayjs(`${month}-01`).endOf('month')
  const ready = state.state === 'ready'
  return (
    <Block
      title={closed ? `${name} was closed` : `Close ${name}`}
      meta={done === 0 ? '0 of 4 done' : undefined}
    >
      <div>
        {done > 0 && (
          <p className="border-t border-rule px-5 py-2.5 text-sm text-muted" data-done-line>
            {done} of 4 done: {doneWords(checklist, month)}
          </p>
        )}
        {!statements.done && (
          <Step
            title={statementsTitle(statements.accounts, month)}
            sub={statements.accounts.map(a => (
              <span key={a.account_id ?? a.name} className={SUB} data-account>
                {a.name} · {accountWords(a, month)}
              </span>
            ))}
          />
        )}
        {!uncategorised.done && (
          <Step
            title={`${count(uncategorised.count, 'payment')} ${uncategorised.count === 1 ? 'has' : 'have'} no category`}
            sub={<span className={SUB}><Amount value={uncategorised.amount} decimals={0} /> not yet in any total</span>}
            action={!closed && <Button as={Link} to="/check" size="sm">Sort {count(uncategorised.count, 'payment')}</Button>}
          />
        )}
        {!confirm.done && (
          <Step
            title={`${count(confirm.count, 'guess', 'guesses')} to confirm`}
            sub={<span className={SUB}>Each is a payment with a category the app is not sure of</span>}
            action={!closed && <Button as={Link} to="/check" size="sm">Check {count(confirm.count, 'guess', 'guesses')}</Button>}
          />
        )}
        {!over.done && (
          <Step
            wait
            title={`${count(over.days_left, 'day')} still to come`}
            sub={<span className={SUB}>Until {nb(last.format('D MMM'))}, when more payments can still arrive</span>}
          />
        )}
      </div>
      {closed && learned && (
        <p className="border-t border-rule px-5 py-3 text-sm" data-learned-line>
          <span className="text-ink" data-learned>{learnedSentence(learned)}</span>{' '}
          <Link to={`/month/${month}/summary`} className="font-medium text-ink underline underline-offset-4">Open the {name} summary</Link>
        </p>
      )}
      {!closed && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border px-5 py-3">
          <p className="min-w-0 flex-1 text-xs text-muted" id="close-reason">
            {ready
              ? 'Everything is in place. Closing locks the month and writes its one-page summary.'
              : reason || 'Closing locks the month and writes its one-page summary.'}
          </p>
          {ready ? (
            <Button variant="primary" onClick={onClose} loading={closing}>Close {name}</Button>
          ) : (
            <Button variant="secondary" size="sm" disabled aria-describedby="close-reason">Close {name}</Button>
          )}
        </div>
      )}
    </Block>
  )
}
