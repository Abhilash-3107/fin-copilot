import { Link } from 'react-router-dom'
import Amount, { Percent } from '../Amount.jsx'
import CategoryIcon from '../CategoryIcon.jsx'
import { commitments } from '../month/parts.jsx'
import { Section } from '../ui'
import { cx } from '../ui/cx.js'
import { txnFilterPath } from '../../lib/txnLink.js'
import { count } from '../../lib/plural.js'
import { monthName } from '../../lib/months.js'
import { ALL_TIME } from '../../contexts/PeriodContext.jsx'
import { categoryLabel, monthValue } from './words.js'

const Money = ({ value, className }) => <Amount value={value} decimals={0} className={className} />
const ROW = 'flex min-h-13 items-center justify-between gap-4 border-t border-rule py-2'

// A category over the whole months of the window: a thin line, its last point marked. The
// figures are in the chart's table, and in the panel the row opens.
function Spark({ values }) {
  if (values.length < 3) return <span />
  const max = Math.max(1, ...values)
  const points = values.map((v, i) => [(i / (values.length - 1)) * 92 + 4, 24 - (Math.max(0, v) / max) * 20])
  const [x, y] = points.at(-1)
  return (
    <svg aria-hidden="true" viewBox="0 0 100 28" className="h-7 w-full overflow-visible">
      <polyline points={points.map(p => p.map(n => n.toFixed(1)).join(',')).join(' ')} fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="stroke-muted" />
      <circle cx={x.toFixed(1)} cy={y.toFixed(1)} r="4" className="fill-accent stroke-surface" />
    </svg>
  )
}

function Change({ amount }) {
  if (!amount) return 'About the same'
  return <><Money value={Math.abs(amount)} /> {amount > 0 ? 'more' : 'less'}</>
}

// Every kind of spending. With trends (three whole months): its line, its average and what
// changed lately. With two: the two months side by side, and no line.
export function Categories({ categories, months, trends, chosen, onChoose }) {
  const whole = months.filter(m => m.status === 'complete')
  const pair = !trends && whole.length === 2 ? whole : null
  const about = pair
    ? `${monthName(pair[0].month)} and ${monthName(pair[1].month)} side by side`
    : categories.some(c => c.moved != null)
      ? 'Average month, and the last three months against the ones before'
      : 'Average month'
  const grid = pair
    ? 'grid-cols-[1.25rem_minmax(0,1fr)_5rem_5rem] sm:grid-cols-[1.25rem_minmax(0,1fr)_6rem_6rem_8rem]'
    : 'grid-cols-[1.25rem_minmax(0,1fr)_4.5rem_5.5rem] sm:grid-cols-[1.25rem_minmax(0,1fr)_6.25rem_6rem_8rem]'
  return (
    <Section title="Categories">
      <p className="-mt-2 mb-3 text-sm text-muted">{about}</p>
      {pair && (
        <div aria-hidden="true" className={cx('grid gap-x-3 pb-1 text-sm text-muted sm:gap-x-4', grid)}>
          <span /><span />
          {pair.map(m => <span key={m.month} className="text-right">{monthName(m.month).slice(0, 3)}</span>)}
        </div>
      )}
      <ul>
        {categories.map(c => {
          const values = (pair ?? []).map(m => monthValue(m, c.key))
          const change = pair ? values[1] - values[0] : c.moved ? c.change : 0
          const said = pair || c.moved != null
          return (
            <li key={c.key}>
              <button
                type="button"
                aria-pressed={chosen === c.key}
                onClick={() => onChoose(chosen === c.key ? null : c.key)}
                className={cx('grid min-h-14 w-full cursor-pointer items-center gap-x-3 border-t border-rule py-2 text-left transition-colors duration-base hover:bg-hover sm:gap-x-4', grid, chosen === c.key ? 'font-semibold text-accent' : 'text-ink')}
              >
                <CategoryIcon category={c.key} size={18} />
                <span className="truncate">{categoryLabel(c.label)}</span>{' '}
                {pair
                  ? values.map((v, i) => <span key={pair[i].month} className="text-right"><span className="sr-only">{monthName(pair[i].month)} </span><Money value={v} />{' '}</span>)
                  : (
                    <>
                      <Spark values={trends ? whole.map(m => monthValue(m, c.key)) : []} />
                      <span className="text-right">{c.average != null && <Money value={c.average} />}</span>
                    </>
                  )}{' '}
                <span className={cx('text-sm sm:text-right', change ? 'text-ink' : 'text-muted', 'max-sm:col-span-3 max-sm:col-start-2')}>
                  {said && <Change amount={change} />}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </Section>
  )
}

// What goes out every month, with what that is in a year. Money invested every month is not
// spending, so it is listed apart and no total here takes it.
export function Repeats({ recurring, average, account }) {
  const spending = commitments(recurring.filter(r => r.spending))
  const invested = commitments(recurring.filter(r => !r.spending))
  const monthly = spending.reduce((sum, r) => sum + r.amount, 0)
  const row = r => (
    <li key={r.name}>
      <Link to={txnFilterPath({ payeeKeys: r.keys, month: ALL_TIME, account })} state={{ payeeName: r.name }} className={cx(ROW, 'hover:bg-hover')} data-row="repeat">
        <span className="min-w-0">
          <span className="block truncate text-ink">{r.name}</span>
          <span className="block text-sm text-muted"><Money value={r.amount * 12} /> a year</span>
        </span>
        <Amount value={r.amount} className="text-ink" />
      </Link>
    </li>
  )
  return (
    <Section title="Repeats every month">
      {spending.length === 0 && invested.length === 0 ? (
        <p className="text-muted">Nothing repeats every month yet. It shows up after a few months of statements.</p>
      ) : (
        <>
          {spending.length > 0 && (
            <>
              <p className="-mt-2 mb-3 text-sm text-muted">
                Spending only{average?.money_out > 0 && <>, <Percent value={monthly / average.money_out} /> of an average month</>}
              </p>
              <ul>{spending.map(row)}</ul>
            </>
          )}
          {invested.length > 0 && (
            <>
              <h3 className={cx('mb-2 text-sm text-muted', spending.length > 0 && 'mt-5')}>Invested every month, not counted above</h3>
              <ul>{invested.map(row)}</ul>
            </>
          )}
        </>
      )}
    </Section>
  )
}

export function Frequent({ payees, windowWords, older, account }) {
  return (
    <Section title="Where you go most">
      <p className="-mt-2 mb-3 text-sm text-muted">In {windowWords}</p>
      <ul>
        {payees.slice(0, 5).map(p => (
          <li key={p.keys.join('|') || p.label}>
            <Link to={txnFilterPath({ payeeKeys: p.keys, month: ALL_TIME, account })} state={{ payeeName: p.label }} className={cx(ROW, 'hover:bg-hover')} data-row="frequent">
              <span className="min-w-0">
                <span className="block truncate text-ink">{p.label}</span>
                <span className="block text-sm text-muted">{count(p.count, 'time')}</span>
              </span>
              <Money value={p.total} className="text-ink" />
            </Link>
          </li>
        ))}
      </ul>
      {older && <p className="mt-2 text-sm text-muted">Opening one shows every month you have added.</p>}
    </Section>
  )
}
