import dayjs from 'dayjs'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { useMoney } from './Amount.jsx'
import Chart from './ui/Chart.jsx'

// The balance line, drawn the one way on Dashboard and Money Map.
//
// - points: [{ date, balance }], oldest first. Under two there is nothing to draw, and
//   `empty` (words, never a blank box) stands in its place.
// - account: the account the line belongs to, named in the chart's summary.
// - axis: 'day' labels the x axis "8 Nov" (one month), 'month' labels it once per month
//   "Nov 26" (several months).
// - className: the height, e.g. "h-52".
//
// Privacy mode blurs the plot and takes every figure out of the ticks, the tooltip, the
// summary a screen reader gets and its table, so nothing says what the screen hides.
export default function BalanceChart({ points, account, axis = 'day', empty, className = 'h-52' }) {
  const { hidden } = usePrivacy()
  const { money, compact } = useMoney()

  if (points.length < 2) {
    return (
      <div className={`flex items-center justify-center px-4 text-center text-sm text-muted ${className}`}>
        {empty}
      </div>
    )
  }

  const day = date => dayjs(date).format('D MMM')
  const first = points[0]
  const last = points.at(-1)
  const balances = points.map(p => p.balance)
  const summary =
    `Balance${account ? ` in ${account}` : ''} went from ${money(first.balance, { decimals: 0 })} on ${day(first.date)} ` +
    `to ${money(last.balance, { decimals: 0 })} on ${day(last.date)}. ` +
    `Lowest ${money(Math.min(...balances), { decimals: 0 })}, highest ${money(Math.max(...balances), { decimals: 0 })}.`

  const data = {
    labels: points.map(p => p.date),
    datasets: [{ label: 'Balance', data: balances }],
  }
  // Labels stay level: Chart.js tilts them when the card is narrow, unless told to skip instead.
  const level = { maxRotation: 0, minRotation: 0 }
  const xTicks = axis === 'month'
    ? {
        ...level,
        // One label per month (on its first data point), so a daily series never
        // draws the same month twice.
        autoSkip: false,
        callback(value, index) {
          const current = dayjs(this.getLabelForValue(value)).format('MMM YYYY')
          const before = index > 0 ? dayjs(this.getLabelForValue(index - 1)).format('MMM YYYY') : null
          return current === before ? undefined : current
        },
      }
    : {
        ...level,
        callback(value) {
          return day(this.getLabelForValue(value))
        },
      }
  const options = {
    plugins: {
      tooltip: {
        callbacks: {
          title: items => dayjs(items[0].label).format('D MMM YYYY'),
          label: item => money(item.raw, { decimals: 0 }),
        },
      },
    },
    scales: { x: { ticks: xTicks }, y: { ticks: { callback: compact } } },
  }

  return (
    <Chart
      data={data}
      options={options}
      summary={summary}
      className={`${className} ${hidden ? 'select-none blur-[6px]' : ''}`}
      formatValue={value => money(value, { decimals: 0 })}
      formatLabel={label => dayjs(label).format('D MMM YYYY')}
    />
  )
}
