import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import Amount, { Percent } from '../Amount.jsx'
import PaceChart from '../month/PaceChart.jsx'
import { commitments, commitmentStatus } from '../month/parts.jsx'
import { Button, InlineError, Section, Skeleton } from '../ui'
import { cx } from '../ui/cx.js'
import { txnFilterPath } from '../../lib/txnLink.js'
import { comparisonLabel } from '../../lib/period.js'
import { count } from '../../lib/plural.js'
import { nb } from '../../lib/months.js'
import { ALL_TIME } from '../../contexts/PeriodContext.jsx'
import Disclosure from './Disclosure.jsx'
import Opens, { Named } from './Opens.jsx'
import { categoryLabel, changeKind, beforeWords, earlierWords, monthWords, recentPhrase, rowLabel, spanWords, stillRunning } from './words.js'

const LINK = 'flex min-h-11 items-center justify-between gap-4 border-t border-rule py-2 transition-colors duration-base hover:bg-hover'
const Money = ({ value, className }) => <Amount value={value} decimals={0} className={className} />

function Pair({ label, children }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="text-muted">{label}</dt>
      <dd className="text-ink">{children}</dd>
    </div>
  )
}

function Big({ children }) {
  return <p className="text-[2rem] leading-tight tracking-[-0.02em] text-ink">{children}</p>
}

// What was not spent, or, where more went out than came in, that said in words: never a
// figure below nothing.
function Shortfall({ moneyIn, moneyOut }) {
  if (moneyIn >= moneyOut) return null
  return (
    <p className="py-1.5 text-muted">
      {moneyIn > 0 ? <><Money value={moneyOut - moneyIn} /> more went out than came in.</> : 'No money came in.'}
    </p>
  )
}

export function AveragePanel({ average, complete }) {
  const share = average?.not_spent_share
  return (
    <Section title="An average month">
      {!average ? (
        <p className="text-muted">Fewer than two whole months here, so there is no average yet.</p>
      ) : (
        <>
          <p className="-mt-2 mb-2 text-sm text-muted">Over {count(complete.length, 'whole month')}, {spanWords(complete)}</p>
          <dl>
            <Pair label="Came in"><Money value={average.money_in} /></Pair>
            <Pair label="Spent"><Money value={average.money_out} /></Pair>
            {average.not_spent >= 0 && <Pair label="Not spent"><Money value={average.not_spent} /></Pair>}
          </dl>
          <Shortfall moneyIn={average.money_in} moneyOut={average.money_out} />
          {share != null && share >= 0 && (
            <div className="mb-6 mt-6">
              <Big><Percent value={share} /></Big>
              <p className="mt-2 text-muted">of what came in was not spent. That includes what you invested or saved.</p>
            </div>
          )}
        </>
      )}
      <p className="mt-4 text-sm text-muted">Choose a month or a category to look closer.</p>
    </Section>
  )
}

const Close = ({ onClose }) => <Button variant="ghost" size="sm" onClick={onClose}>Close</Button>

// A month within a fiftieth of the average is an ordinary one: no amount of money is written
// here, so it holds in any currency.
const ordinary = entry => Math.abs(entry.difference) * 50 <= entry.average

// The difference in words.
function Compared({ month, entry, average }) {
  if (month.status === 'partial') {
    return <p className="text-muted">{stillRunning(month.month) ? 'The month is not over, so it is not compared yet.' : 'Statements cover only part of the month, so it is not compared.'}</p>
  }
  if (!entry) return null
  if (ordinary(entry)) return <p className="text-muted">A normal month for you.</p>
  return (
    <p className="text-muted">
      <Money value={Math.abs(entry.difference)} /> {entry.difference > 0 ? 'more' : 'less'} than{' '}
      {entry.average === average?.money_out ? 'your average month.' : 'an average month with the same accounts.'}
    </p>
  )
}

function Different({ rows, onCategory }) {
  if (rows.length === 0) return null
  return (
    <div className="mt-5">
      <h3 className="mb-1 font-medium text-ink">What was different</h3>
      <ul>
        {rows.map(r => {
          const inside = (
            <>
              <span className="min-w-0 flex-1 break-words text-left">{rowLabel(r)}</span>
              <span className="whitespace-nowrap">{r.difference > 0 ? '+' : '−'}<Money value={Math.abs(r.difference)} /></span>
            </>
          )
          return (
            <li key={r.key}>
              {r.kind === 'category' || r.key === 'transfers' || r.key === 'other'
                ? <button type="button" className={cx(LINK, 'w-full cursor-pointer text-ink')} onClick={() => onCategory(r.key)}>{inside}<Opens /></button>
                : <div className={cx(LINK, 'pr-8 text-muted hover:bg-transparent')}>{inside}</div>}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

const ROW = 'grid min-h-11 grid-cols-[minmax(0,1fr)_auto_1rem] items-center gap-x-3 gap-y-1 border-t border-rule py-2'

// Every category (net of refunds and paybacks), then the rows that reconcile to what was
// spent, then what was spent itself.
function WhereItWent({ categories, breakdown, month, account }) {
  const max = Math.max(1, ...categories.map(c => Math.abs(c.net)))
  return (
    <ul>
      {categories.map(c => (
        <li key={c.category}>
          <Link to={txnFilterPath({ category: c.category, month, account })} className={cx(ROW, 'hover:bg-hover')} data-row="category">
            <span className="break-words text-ink">{categoryLabel(c.category)}</span>
            <Money value={c.net} className="text-right text-ink" />
            <Opens />
            <span aria-hidden="true" className="col-span-2 h-1 overflow-hidden rounded-full">
              <span className="block h-full rounded-full bg-accent" style={{ width: `${Math.min(100, (Math.max(c.net, 0) / max) * 100)}%` }} />
            </span>
          </Link>
        </li>
      ))}
      {breakdown.extras.map(e => {
        const inside = (
          <>
            <span className="min-w-0 break-words">{categories.length ? e.label : rowLabel(e)}{e.count != null && <span className="text-sm"> × {e.count}</span>}</span>
            <Money value={e.total} className="text-right" />
          </>
        )
        return (
          <li key={e.key}>
            {e.key === 'transfers'
              ? <Link to={txnFilterPath({ category: 'Transfers', month, account })} className={cx(ROW, 'text-muted hover:bg-hover')} data-row="extra">{inside}<Opens /></Link>
              : <div className={cx(ROW, 'text-muted')} data-row="extra">{inside}</div>}
          </li>
        )
      })}
      <li>
        <div className={cx(ROW, 'font-medium text-ink')} data-row="total">
          <span>Spent</span>
          <Money value={breakdown.total} className="text-right" />
          <span />
        </div>
      </li>
    </ul>
  )
}

function Payees({ payees, month, account }) {
  if (payees.length === 0) return <p className="text-muted">No payments went out.</p>
  return (
    <ul>
      {payees.map(p => (
        <li key={p.keys.join('|') || p.name}>
          <Link to={txnFilterPath({ payeeKeys: p.keys, month, account })} state={{ payeeName: p.name }} className={LINK} data-row="payee">
            <Named figure={<Money value={p.total} className="text-ink" />}>
              <span className="block w-0 min-w-full truncate text-ink" title={p.name}>{p.name}</span>
              <span className="block text-sm text-muted">{count(p.count, 'payment')}</span>
            </Named>
            <Opens />
          </Link>
        </li>
      ))}
    </ul>
  )
}

// "₹X out by 15 Nov, ₹Y less than 1-15 Oct": the same words as This month's comparison.
function PaceSentence({ pace, month, vs }) {
  const through = pace.through
  const out = pace.current[through - 1] ?? 0
  // A shorter previous month has no later days: its last total is where it stood.
  const before = pace.previous[Math.min(through, pace.previous.length) - 1] ?? 0
  const diff = Math.round(before - out)
  const when = nb(dayjs(`${month}-${String(through).padStart(2, '0')}`).format('D MMM'))
  return (
    <p className="mb-3 text-muted">
      <Money value={out} /> out by {when},{' '}
      {diff === 0 ? 'the same as' : <><Money value={Math.abs(diff)} /> {diff > 0 ? 'less than' : 'more than'}</>}{' '}
      {vs}
    </p>
  )
}

// The month's monthly commitments with what became of each in that month.
function Repeating({ figures, month, account }) {
  const over = figures.period?.partial === false
  const rows = commitments(figures.recurring ?? [])
  if (rows.length === 0) return <p className="text-muted">Nothing repeats every month yet.</p>
  return (
    <>
      <p className="mb-2 text-sm text-muted">
        <Money value={figures.recurring_summary.monthly_total} /> a month, counting what you invest every month.
      </p>
      <ul>
        {rows.map(r => (
          <li key={r.name}>
            <Link to={txnFilterPath({ payeeKeys: r.keys, month, account })} state={{ payeeName: r.name }} className={LINK} data-row="commitment">
              <Named figure={<Money value={r.amount} className="text-ink" />}>
                <span className="block w-0 min-w-full truncate text-ink" title={r.name}>{r.name}</span>
                <span className="block text-sm text-muted">{commitmentStatus(r, { over, month }).text}</span>
              </Named>
              <Opens />
            </Link>
          </li>
        ))}
      </ul>
    </>
  )
}

export function MonthPanel({ month, entry, average, months, detail, account, accountName, showCategories, onClose, onCategory, onRetry }) {
  const chosen = month.month
  const name = monthWords(chosen)
  const { data, error } = detail
  const figures = data?.figures
  // The server answers with its latest month when the one asked for has no payments.
  const empty = data && figures?.month !== chosen
  const outside = months.length > 0 && !months.some(m => m.month === chosen)
  return (
    <Section title={name} actions={<Close onClose={onClose} />}>
      {accountName && <p className="-mt-2 mb-2 break-words text-sm text-muted">{accountName} only</p>}
      {outside && <p className="mb-2 text-muted">{name} is outside the period shown, {spanWords(months)}.</p>}
      {error ? (
        <InlineError what={`${name}'s figures`} error={error} onRetry={onRetry} />
      ) : !data ? (
        <Skeleton label={`Loading ${name}`} lines={4} />
      ) : empty ? (
        <p className="text-muted">{month.status === 'missing' ? `No statement for ${name}.` : `No transactions in ${name}.`}</p>
      ) : (
        <>
          <Big><Money value={figures.verdict.money_out} /></Big>
          <p className="mb-1 text-sm text-muted">spent{stillRunning(chosen) ? ' so far' : ''}{data.closed ? ', month closed' : ''}</p>
          {!outside && <Compared month={month} entry={entry} average={average} />}
          {entry && !ordinary(entry) && <Different rows={entry.rows} onCategory={onCategory} />}
          <dl className="mt-4 border-t border-rule pt-2">
            <Pair label="Came in"><Money value={figures.verdict.money_in} /></Pair>
            {figures.verdict.money_in >= figures.verdict.money_out && (
              <Pair label="Not spent"><Money value={figures.verdict.money_in - figures.verdict.money_out} /></Pair>
            )}
            {figures.verdict.invested > 0 && <Pair label="Of that, invested"><Money value={figures.verdict.invested} /></Pair>}
          </dl>
          <Shortfall moneyIn={figures.verdict.money_in} moneyOut={figures.verdict.money_out} />
          <div className="mt-3">
            <Disclosure title="Where it went" initiallyOpen={showCategories} data-part="categories">
              <WhereItWent categories={figures.categories} breakdown={figures.breakdown} month={chosen} account={account} />
            </Disclosure>
            <Disclosure title="Top payees">
              <Payees payees={figures.merchants ?? []} month={chosen} account={account} />
            </Disclosure>
            {figures.pace && (
              <Disclosure title="Day by day">
                {open => (
                  <>
                    {figures.pace.previous && figures.pace.through >= 1 && (
                      <PaceSentence pace={figures.pace} month={chosen} vs={comparisonLabel(figures.comparison)} />
                    )}
                    {open && <PaceChart pace={figures.pace} month={chosen} previousMonth={figures.prev_month} className="h-56" />}
                  </>
                )}
              </Disclosure>
            )}
            <Disclosure title="Repeating payments">
              <Repeating figures={figures} month={chosen} account={account} />
            </Disclosure>
          </div>
          <div className="flex flex-wrap gap-2 border-t border-rule pt-4">
            <Button as={Link} to={`/month/${chosen}`}>See {name}{account ? ', all accounts' : ''}</Button>
            <Button as={Link} variant="ghost" to={txnFilterPath({ month: chosen, account })}>See transactions</Button>
          </div>
        </>
      )}
    </Section>
  )
}

// What changed, said only as far as it holds.
function Lately({ category, compared }) {
  const kind = changeKind(category)
  if (kind === 'varies') {
    const { month, total } = category.stood_out
    return (
      <p className="mt-4 text-ink">
        This varies from month to month. {category.change > 0 ? 'Highest' : 'Lowest'} whole month: {monthWords(month)}, <Money value={total} />.
      </p>
    )
  }
  if (kind !== 'changed' || !compared) return null
  const more = category.change > 0 ? 'more' : 'less'
  if (compared.recent.length === 1) {
    return (
      <p className="mt-4 text-ink">
        <Money value={Math.abs(category.change)} /> {more} {recentPhrase(compared)} than in an average month of {earlierWords(compared)}.
      </p>
    )
  }
  // Ten times a whole amount: "about", and no more precise than that.
  const yearly = category.sustained && category.change > 0 ? Math.round((category.change * 12) / 10) * 10 : 0
  return (
    <p className="mt-4 text-ink">
      <Money value={Math.abs(category.change)} /> {more} a month {recentPhrase(compared)} than {beforeWords(compared)}.
      {yearly > 0 && <> Going back would free up about <Money value={yearly} /> a year.</>}
    </p>
  )
}

export function CategoryPanel({ category, compared, older, account, windowWords, onClose }) {
  const name = categoryLabel(category.label)
  const list = category.key === 'transfers' ? 'Transfers' : category.kind === 'category' ? category.key : null
  return (
    <Section title={name} actions={<Close onClose={onClose} />}>
      {category.average != null && (
        <>
          <Big><Money value={category.average} /></Big>
          <p className="text-muted">in an average month</p>
        </>
      )}
      <Lately category={category} compared={compared} />
      {category.payees.length > 0 && (
        <>
          <h3 className="mb-1 mt-5 font-medium text-ink">Who you paid, {windowWords}</h3>
          <ul>
            {category.payees.map(p => (
              <li key={p.keys.join('|') || p.label}>
                <Link to={txnFilterPath({ payeeKeys: p.keys, month: ALL_TIME, account })} state={{ payeeName: p.label }} className={LINK}>
                  <Named figure={<Money value={p.total} className="text-ink" />}>
                    <span className="block w-0 min-w-full truncate text-ink">{p.label}</span>
                    <span className="block text-sm text-muted">
                      {p.count === 1 ? 'Once' : <>{p.count} times, about <Money value={p.total / p.count} /> each</>}
                    </span>
                  </Named>
                  <Opens />
                </Link>
              </li>
            ))}
          </ul>
          {older && <p className="mt-2 text-sm text-muted">Opening one shows every month you have added.</p>}
        </>
      )}
      {list && (
        <Button as={Link} className="mt-4 h-auto! min-h-11 max-w-full py-2 text-center whitespace-normal!" to={txnFilterPath({ category: list, month: ALL_TIME, account })}>
          See all {name} transactions
        </Button>
      )}
    </Section>
  )
}
