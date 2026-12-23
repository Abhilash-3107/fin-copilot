import dayjs from 'dayjs'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { useMoney } from '../Amount.jsx'
import Chart from '../ui/Chart.jsx'

// Spending pace: Went out added up day by day, this month in the accent and the previous
// month in grey and dashed, through the last day the statements cover. It ends at the same Went out
// the verdict strip shows (the server builds both from one definition).
//
// pace: insights.pace = { days, through, current: [..through], previous: [..] | null }
// month: 'YYYY-MM'. Amounts are hidden (ticks, tooltip, summary, table) in privacy mode.
export default function PaceChart({ pace, month, previousMonth, className = 'min-h-52 flex-1 lg:min-h-[22rem]' }) {
  const { hidden } = usePrivacy()
  const { money, compact } = useMoney()

  const days = Array.from({ length: pace.days }, (_, i) => i + 1)
  const current = days.map(d => (d <= pace.through ? pace.current[d - 1] : null))
  const datasets = [{ label: dayjs(`${month}-01`).format('MMMM'), data: current }]
  if (pace.previous) {
    datasets.push({
      label: dayjs(`${previousMonth}-01`).format('MMMM'),
      data: days.map(d => pace.previous[d - 1] ?? null),
      // Told apart by the dashes as well as the colour, here and in the legend.
      borderDash: [5, 4],
    })
  }
  const last = pace.current.at(-1) ?? 0
  const before = pace.previous ? pace.previous[Math.min(pace.through, pace.previous.length) - 1] : null
  const summary =
    `Spending pace: ${money(last, { decimals: 0 })} went out by day ${pace.through} of ${dayjs(`${month}-01`).format('MMMM')}` +
    (before != null ? `, against ${money(before, { decimals: 0 })} over the same days of ${dayjs(`${previousMonth}-01`).format('MMMM')}.` : '.')

  // A canvas inherits no text size, so it is given the page's smallest.
  const font = { size: 14 }
  const options = {
    plugins: {
      // A box of no height is drawn as a line with its dataset's dashes, which a point style loses.
      legend: { labels: { boxWidth: 24, boxHeight: 0, font } },
      tooltip: {
        titleFont: font,
        bodyFont: font,
        callbacks: {
          title: items => `Day ${items[0].label}`,
          label: item => money(item.raw, { decimals: 0 }),
        },
      },
    },
    scales: {
      x: { ticks: { maxRotation: 0, minRotation: 0, font, callback(value) { return this.getLabelForValue(value) } } },
      y: { beginAtZero: true, ticks: { callback: compact, font } },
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
