import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'

const chart = vi.hoisted(() => ({ props: null }))
vi.mock('react-chartjs-2', () => ({
  Chart: props => {
    chart.props = props
    return <canvas data-testid="canvas" />
  },
}))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import BalanceChart from './BalanceChart.jsx'

const POINTS = [
  { date: '2026-11-01', balance: 307000 },
  { date: '2026-11-08', balance: 270000 },
  { date: '2026-11-14', balance: 240000 },
]

function renderChart(props = {}) {
  return render(
    <PrivacyProvider>
      <BalanceChart points={POINTS} account="Kotak savings" empty="Nothing to draw" {...props} />
    </PrivacyProvider>,
  )
}

beforeEach(() => {
  chart.props = null
  localStorage.clear()
})

describe('BalanceChart', () => {
  it('is one image whose name says where the balance went, with its figures', () => {
    renderChart()
    const img = screen.getByRole('img')
    const name = img.getAttribute('aria-label')
    expect(name).toMatch(/Balance in Kotak savings/)
    expect(name).toContain('₹3,07,000')
    expect(name).toContain('1 Nov')
    expect(name).toContain('₹2,40,000')
    expect(name).toContain('14 Nov')
  })

  it('has the same readings in a table', () => {
    renderChart()
    const table = screen.getByRole('table')
    expect(within(table).getAllByRole('row')).toHaveLength(4)
    expect(within(table).getByText('8 Nov 2026')).toBeInTheDocument()
    expect(within(table).getByText('₹2,70,000')).toBeInTheDocument()
  })

  it('writes ticks in lakh and crore, and the tooltip in whole rupees', () => {
    renderChart()
    expect(chart.props.options.scales.y.ticks.callback(240000)).toBe('₹2.4L')
    expect(chart.props.options.plugins.tooltip.callbacks.label({ raw: 240000 })).toBe('₹2,40,000')
    expect(chart.props.options.plugins.tooltip.callbacks.title([{ label: '2026-11-08' }])).toBe('8 Nov 2026')
  })

  it('labels the axis by day for one month and once per month for many', () => {
    const { unmount } = renderChart({ axis: 'day' })
    const day = chart.props.options.scales.x.ticks.callback
    expect(day.call({ getLabelForValue: () => '2026-11-08' }, 1, 1)).toBe('8 Nov')
    unmount()
    renderChart({ axis: 'month', points: [
      { date: '2026-10-30', balance: 1 }, { date: '2026-10-31', balance: 2 }, { date: '2026-11-01', balance: 3 },
    ] })
    const month = chart.props.options.scales.x.ticks.callback
    const labels = ['2026-10-30', '2026-10-31', '2026-11-01']
    const ctx = { getLabelForValue: v => labels[v] }
    expect([0, 1, 2].map(i => month.call(ctx, i, i))).toEqual(['Oct 2026', undefined, 'Nov 2026'])
  })

  it('never tilts the date labels: a narrow card skips some instead', () => {
    for (const axis of ['day', 'month']) {
      const { unmount } = renderChart({ axis })
      const ticks = chart.props.options.scales.x.ticks
      expect(ticks.maxRotation, axis).toBe(0)
      expect(ticks.minRotation, axis).toBe(0)
      unmount()
    }
  })

  it('says what is missing rather than drawing under two readings', () => {
    renderChart({ points: [POINTS[0]] })
    expect(screen.getByText('Nothing to draw')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('keeps every figure out of the name, the table, the ticks and the tooltip in privacy mode', () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    renderChart()
    const name = screen.getByRole('img').getAttribute('aria-label')
    expect(name).not.toMatch(/₹|\d{3}/)
    expect(screen.getByRole('table').textContent).not.toMatch(/₹/)
    expect(chart.props.options.scales.y.ticks.callback(240000)).not.toMatch(/\d/)
    expect(chart.props.options.plugins.tooltip.callbacks.label({ raw: 240000 })).not.toMatch(/\d/)
  })
})
