import dayjs from 'dayjs'
import Amount, { formatRupees, useMoney } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { cx } from '../ui/cx.js'
import { joinWords } from '../../lib/plural.js'
import { monthTitle } from '../../lib/months.js'
import { shownLeft } from '../../lib/spend.js'
import Disclosure from './Disclosure.jsx'
import { axisTicks, categoryLabel, monthValue, monthWords, rowLabel, shortWords, stillRunning } from './words.js'

const HATCH = 'repeating-linear-gradient(135deg, var(--accent) 0 2px, transparent 2px 6px)'

// Under the year page's chart, whose title says which months have no statement: there is no
// average there, so nothing is left out of one.
function YearNote({ months, columns }) {
  const below = months.filter(m => m.status !== 'missing' && m.money_out < 0)
  return (
    <p className="mt-3 text-sm text-muted">
      {columns && months.some(m => m.status === 'partial') && 'A striped month is not a whole one. '}
      {below.length > 0 && `More came back than was spent in ${joinWords(below.map(m => monthWords(m.month)))}. `}
      {columns && <span className="print:hidden">Choose a month to see it on Money Map.</span>}
    </p>
  )
}

// The words under the chart: what the dashed line is, and what it leaves out and why.
function Note({ months, average, category }) {
  const running = months.filter(m => m.status === 'partial' && stillRunning(m.month))
  const part = months.filter(m => m.status === 'partial' && !stillRunning(m.month))
  const missing = months.filter(m => m.status === 'missing')
  const below = months.filter(m => m.status !== 'missing' && monthValue(m, category?.key) < 0)
  const names = list => joinWords(list.map(m => monthWords(m.month)))
  return (
    <p className="mt-3 text-sm text-muted">
      {average > 0 && <>Dashed line: average, <Amount value={average} decimals={0} /> a month. </>}
      {running.length > 0 && `${names(running)} is not over yet, so it is left out. `}
      {(part.length > 2 ? part.slice(-1) : part).map(m => `${monthWords(m.month)} is left out: ${shortWords(m)}. `)}
      {part.length > 2 && `So are ${part.length - 1} other months. `}
      {missing.length > 0 && `No statement for ${names(missing)}, so ${missing.length === 1 ? 'it is a gap' : 'they are gaps'}. `}
      {below.length > 0 && `More came back than was spent ${category ? `on ${categoryLabel(category.label)} ` : ''}in ${names(below)}.`}
    </p>
  )
}

// A month is named by its initial where the chart is too narrow for the names to stand apart,
// which more months make sooner.
function MonthLabel({ month, chosen, many }) {
  return (
    <span aria-hidden="true" data-month-label className={cx('absolute top-full mt-2 text-sm', chosen ? 'font-semibold text-ink' : 'text-muted')}>
      <span className={many ? '@max-[28rem]:hidden' : '@max-[15rem]:hidden'}>{dayjs(`${month}-01`).format('MMM')}</span>
      <span className={many ? '@min-[28rem]:hidden' : '@min-[15rem]:hidden'}>{dayjs(`${month}-01`).format('MMM')[0]}</span>
    </span>
  )
}

// A tooltip sits above its column, and inside the chart at both ends.
function Tip({ first, last, height, children }) {
  return (
    <span
      data-tip
      className={cx(
        'pointer-events-none absolute z-tooltip hidden whitespace-nowrap rounded-control bg-ink px-2.5 py-1 text-sm text-ground group-hover:block group-focus-visible:block',
        first && !last ? 'left-0' : last && !first ? 'right-0' : 'left-1/2 -translate-x-1/2',
      )}
      style={{ bottom: `calc(${height}% + 8px)` }}
    >
      {children}
    </span>
  )
}

// Every number the chart can show, for a screen reader.
function Figures({ months, average, saved }) {
  const keys = new Map(months.flatMap(m => m.rows.map(r => [r.key, rowLabel(r)])))
  const usual = key => average?.rows.find(r => r.key === key)?.total ?? 0
  const cell = value => <td key={value.key}><Amount value={value.amount} decimals={0} /></td>
  return (
    // overflow does not clip a table box, so the hiding class goes on a div round it.
    <div className="sr-only">
      <table>
        <caption>Money in each month</caption>
        <thead>
          <tr>
            {['Month', 'Statements', 'Spent', 'Came in', saved, ...keys.values()].map(h => <th key={h} scope="col">{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {months.map(m => (
            <tr key={m.month}>
              <th scope="row">{monthTitle(m.month)}</th>
              {m.status === 'missing' ? <td colSpan={4 + keys.size}>No statement</td> : (
                <>
                  <td>{m.status === 'complete' ? 'Whole month' : 'Part of the month'}</td>
                  {[
                    { key: 'out', amount: m.money_out }, { key: 'in', amount: m.money_in }, { key: 'invested', amount: m.invested },
                    ...[...keys.keys()].map(key => ({ key: `row ${key}`, amount: monthValue(m, key) })),
                  ].map(cell)}
                </>
              )}
            </tr>
          ))}
          {average && (
            <tr>
              <th scope="row">Average</th>
              <td />
              <td><Amount value={average.money_out} decimals={0} /></td>
              <td><Amount value={average.money_in} decimals={0} /></td>
              <td />
              {[...keys.keys()].map(key => ({ key, amount: usual(key) })).map(cell)}
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

// What came in and what was spent, month by month, for anyone who wants the figures. The year
// page words them as This month does: Saved, and Left as the other three leave it.
function Shown({ months, year }) {
  const heads = ['Month', 'Came in', 'Spent', ...(year ? ['Saved', 'Left'] : ['Not spent', 'Invested'])]
  const money = value => <Amount value={value} decimals={0} />
  // In a narrow card each month is a block, each figure with its name beside it.
  const cell = '@max-[36rem]:flex @max-[36rem]:justify-between @max-[36rem]:gap-3 @min-[36rem]:py-1.5 @min-[36rem]:pl-3 @min-[36rem]:text-right @max-[36rem]:before:text-muted @max-[36rem]:before:content-[attr(data-label)]'
  return (
    <div className="@container">
    <table aria-label="What came in and what was spent" className="w-full text-sm @max-[36rem]:block">
      <thead className="@max-[36rem]:sr-only">
        <tr>{heads.map((h, i) => <th key={h} scope="col" className={cx('py-1.5 font-medium text-muted', i ? 'pl-3 text-right' : 'text-left')}>{h}</th>)}</tr>
      </thead>
      <tbody className="@max-[36rem]:block">
        {months.map(m => {
          const left = year ? shownLeft(m) : m.money_in - m.money_out
          return (
            <tr key={m.month} className="border-t border-rule @max-[36rem]:block @max-[36rem]:py-2">
              <th scope="row" className="py-1.5 text-left font-normal text-ink @max-[36rem]:block @max-[36rem]:font-medium">
                {monthWords(m.month)}{m.status === 'partial' && <span className="text-muted">{stillRunning(m.month) ? ' so far' : ', part'}</span>}
              </th>
              {m.status === 'missing' ? <td colSpan={4} className="py-1.5 text-muted @max-[36rem]:block @min-[36rem]:text-right">No statement</td> : (
                <>
                  <td data-label="Came in" className={cell}>{money(m.money_in)}</td>
                  <td data-label="Spent" className={cell}>{money(m.money_out)}</td>
                  {year ? (
                    <>
                      <td data-label="Saved" className={cell}>{money(m.invested)}</td>
                      <td data-label="Left" className={cell}>{money(left)}</td>
                    </>
                  ) : (
                    <>
                      <td data-label="Not spent" className={cell}>{left < 0 ? <span className="text-muted">More went out</span> : money(left)}</td>
                      <td data-label="Invested" className={cell}>{money(m.invested)}</td>
                    </>
                  )}
                </>
              )}
            </tr>
          )
        })}
      </tbody>
    </table>
    </div>
  )
}

// Spending (or one category) in each month, on one axis from zero. A month the statements do
// not cover whole is hatched, a month without statements is a gap, and the dashed line is the
// average of the whole months. Each column chooses its month. With `year` a column leads to
// its month instead, and the table of figures is on paper too.
export default function MonthColumns({ months, average, category, chosen, onChoose, year = false }) {
  const { hidden } = usePrivacy()
  const { compact } = useMoney()
  const line = category ? category.average : average?.money_out ?? null
  const values = months.map(m => Math.max(0, monthValue(m, category?.key)))
  const ticks = axisTicks(Math.max(...values, line ?? 0))
  const top = ticks.at(-1) || 1
  const pct = value => (Math.max(0, value) / top) * 100
  const whole = months.filter(m => m.status === 'complete')
  const highest = whole.reduce((best, m) => (!best || monthValue(m, category?.key) > monthValue(best, category?.key) ? m : best), null)
  const dim = months.some(m => m.month === chosen)
  // Nothing was spent in any month shown: there is no column to draw, only the words.
  const empty = !values.some(v => v > 0)
  const many = months.length > 7

  return (
    <>
      {/* Takes what height a taller panel beside it leaves, up to a point. */}
      {!empty && <div className={cx('@container relative mb-9 ml-14 mt-6 h-56 shrink-0 sm:h-64 lg:max-h-[22rem] lg:grow', year && 'print:!h-40')}>
        <div aria-hidden="true">
          {ticks.map(t => (
            <div key={t} className="absolute inset-x-0 border-t border-grid" style={{ bottom: `${pct(t)}%` }}>
              <span className={cx('num absolute -top-2.5 right-full mr-2 whitespace-nowrap text-sm text-axis', hidden && 'select-none')}>{compact(t)}</span>
            </div>
          ))}
        </div>
        <div className="absolute inset-0 flex">
          {months.map((m, i) => {
            const first = i === 0
            const last = i === months.length - 1
            if (m.status === 'missing') {
              return (
                <div key={m.month} data-gap className="group relative flex h-full min-w-0 flex-1 flex-col items-center justify-end">
                  <Tip first={first} last={last} height={0}>{monthWords(m.month)}: no statement</Tip>
                  <MonthLabel month={m.month} many={many} />
                </div>
              )
            }
            const value = monthValue(m, category?.key)
            const partial = m.status === 'partial'
            const isChosen = m.month === chosen
            const soFar = partial && stillRunning(m.month) ? ' so far' : partial ? ', part of the month' : ''
            return (
              <button
                key={m.month}
                type="button"
                aria-pressed={year ? undefined : isChosen}
                aria-label={`${monthWords(m.month)}${soFar}, ${hidden ? 'amount hidden' : formatRupees(value, { decimals: 0 })}`}
                onClick={() => onChoose(isChosen ? null : m.month)}
                className="group relative flex h-full min-w-0 flex-1 cursor-pointer flex-col items-center justify-end rounded-t-control"
              >
                {(isChosen || (m === highest && value > 0)) && (
                  // Over the dashed line, not struck through by it; inside the chart at both ends.
                  <span className={cx('relative z-10 mb-1 whitespace-nowrap bg-surface px-0.5 text-sm text-ink', first && !last && 'self-start', last && !first && 'self-end')}>
                    <Amount value={value} decimals={0} />
                  </span>
                )}
                <span
                  data-bar={partial ? 'partial' : 'complete'}
                  className={cx(
                    'w-[min(1.5rem,70%)] shrink-0 rounded-t-[4px] group-hover:brightness-110',
                    !partial && (dim && !isChosen ? 'bg-accent-faded' : 'bg-accent'),
                  )}
                  style={{ height: `${pct(value)}%`, backgroundImage: partial ? HATCH : undefined }}
                />
                <Tip first={first} last={last} height={pct(value)}>
                  <Amount value={value} decimals={0} /> {monthWords(m.month)}{soFar}
                </Tip>
                <MonthLabel month={m.month} chosen={isChosen} many={many} />
              </button>
            )
          })}
          {line > 0 && (
            <div aria-hidden="true" data-average className="pointer-events-none absolute inset-x-0 border-t border-dashed border-muted" style={{ bottom: `${pct(line)}%` }} />
          )}
        </div>
      </div>}
      {year ? <YearNote months={months} columns={!empty} /> : <Note months={months} average={line} category={category} />}
      <Figures months={months} average={average} saved={year ? 'Saved' : 'Invested'} />
      <Disclosure title="Show the figures" className={cx('mt-3', year && 'print:hidden')}>
        {open => open && <Shown months={months} year={year} />}
      </Disclosure>
      {year && <div className="mt-3 hidden print:block"><Shown months={months} year /></div>}
    </>
  )
}
