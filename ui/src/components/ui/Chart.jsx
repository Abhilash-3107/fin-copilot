import { useMemo } from 'react'
import {
  Chart as ChartJS, CategoryScale, LinearScale, LineController, PointElement, LineElement, Tooltip, Legend,
} from 'chart.js'
import { Chart as ReactChart } from 'react-chartjs-2'
import { lineDataset, lineOptions, useChartTheme } from '../../lib/chartTheme'

// The generic react-chartjs-2 Chart, unlike its Line component, does not register the
// controller for its type: without LineController the canvas stays empty and Chart.js
// logs '"line" is not a registered controller'.
ChartJS.register(CategoryScale, LinearScale, LineController, PointElement, LineElement, Tooltip, Legend)

/**
 * A line chart drawn from the token layer: one hue, straight lines, 3 to 5
 * gridlines, no legend for one series, no animation under reduced motion.
 *
 * It is one image to a screen reader, named by `summary` (say what the chart
 * shows, with its headline figures), and the same numbers sit beside it in a
 * visually hidden table. `formatValue` and `formatLabel` shape that table; pass
 * privacy-safe formatters when the page hides amounts.
 *
 * `data` is Chart.js data. Each dataset gets the theme's line style; anything a
 * dataset sets itself wins. `options` is merged over the themed options.
 * `className` sizes the chart (for example "h-48").
 */
export default function Chart({
  data, summary, options, className = '', formatValue = String, formatLabel = String,
}) {
  if (!summary) throw new Error('Chart needs a summary: the text a screen reader gets instead of the canvas.')
  const { tokens, reducedMotion } = useChartTheme()
  const series = data.datasets.length

  const themedData = useMemo(() => ({
    ...data,
    datasets: data.datasets.map((ds, i) => ({ ...lineDataset(tokens, i), ...ds })),
  }), [data, tokens])
  const themedOptions = useMemo(
    () => lineOptions({ tokens, reducedMotion, series, overrides: options }),
    [tokens, reducedMotion, series, options],
  )

  return (
    <div className={className}>
      <div role="img" aria-label={summary} className="h-full w-full">
        <ReactChart type="line" data={themedData} options={themedOptions} />
      </div>
      {/* overflow does not clip a table box, so the hiding class goes on a div round it. */}
      <div className="sr-only">
        <table>
          <caption>{summary}</caption>
          <thead>
            <tr>
              <th scope="col">Date</th>
              {data.datasets.map((ds, i) => <th key={i} scope="col">{ds.label ?? `Series ${i + 1}`}</th>)}
            </tr>
          </thead>
          <tbody>
            {data.labels.map((label, row) => (
              <tr key={row}>
                <th scope="row">{formatLabel(label)}</th>
                {data.datasets.map((ds, i) => <td key={i}>{formatValue(ds.data[row])}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
