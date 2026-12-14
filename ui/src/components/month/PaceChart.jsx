import dayjs from 'dayjs'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { useChartTheme } from '../../lib/chartTheme.js'
import { useMoney } from '../Amount.jsx'
import Chart from '../ui/Chart.jsx'

// Spending pace: Went out added up day by day, this month in the one hue and the previous
// month in grey, through the last day the statements cover. It ends at the same Went out
// the verdict strip shows (the server builds both from one definition).
//
// pace: insights.pace = { days, through, current: [..through], previous: [..] | null }
// month: 'YYYY-MM'. Amounts are hidden (ticks, tooltip, summary, table) in privacy mode.
export default function PaceChart({ pace, month, previousMonth, className = 'min-h-52 flex-1 lg:min-h-[22rem]' }) {
  const { hidden } = usePrivacy()
  const { money, compact } = useMoney()
  const { tokens } = useChartTheme()

  const days = Array.from({ length: pace.days }, (_, i) => i + 1)
  const current = days.map(d => (d <= pace.through ? pace.current[d - 1] : null))
  const datasets = [{ label: dayjs(`${month}-01`).format('MMMM'), data: current }]
  if (pace.previous) {
    datasets.push({
      label: dayjs(`${previousMonth}-01`).format('MMMM'),
      data: days.map(d => pace.previous[d - 1] ?? null),
      borderColor: tokens.chartMuted,
      backgroundColor: tokens.chartMuted,
    })
  }
  const last = pace.current.at(-1) ?? 0
  const before = pace.previous ? pace.previous[Math.min(pace.through, pace.previous.length) - 1] : null
  const summary =
    `Spending pace: ${money(last, { decimals: 0 })} went out by day ${pace.through} of ${dayjs(`${month}-01`).format('MMMM')}` +
    (before != null ? `, against ${money(before, { decimals: 0 })} over the same days of ${dayjs(`${previousMonth}-01`).format('MMMM')}.` : '.')

  const options = {
    plugins: {
      tooltip: {
        callbacks: {
          title: items => `Day ${items[0].label}`,
          label: item => money(item.raw, { decimals: 0 }),
        },
      },
    },
    scales: {
      x: { ticks: { maxRotation: 0, minRotation: 0, callback(value) { return this.getLabelForValue(value) } } },
      y: { beginAtZero: true, ticks: { callback: compact } },
    },
  }

  return (
    <Chart
      data={{ labels: days, datasets }}
      options={options}
      summary={summary}
      className={`${className} ${hidden ? 'select-none blur-[6px]' : ''}`}
      formatValue={value => (value == null ? '' : money(value, { decimals: 0 }))}
      formatLabel={label => `Day ${label}`}
    />
  )
}
