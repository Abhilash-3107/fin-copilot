import { render } from '@testing-library/react'
import { vi } from 'vitest'
import PaceChart from './PaceChart.jsx'
import { PrivacyProvider } from '../../contexts/PrivacyContext.jsx'

const drawn = vi.hoisted(() => ({ props: null }))
vi.mock('../ui/Chart.jsx', () => ({ default: props => { drawn.props = props; return null } }))

const pace = { days: 3, through: 3, current: [1, 2, 3], previous: [1, 1, 1] }

describe('PaceChart', () => {
  beforeEach(() => {
    render(<PrivacyProvider><PaceChart pace={pace} month="2026-10" previousMonth="2026-09" /></PrivacyProvider>)
  })

  it('tells the month before apart by a dashed line, in the legend too, so colour is not the only signal', () => {
    const [now, before] = drawn.props.data.datasets
    expect(now.borderDash).toBeUndefined()
    expect(before.borderDash).toEqual([5, 4])
    // A legend box of no height is a line, and keeps its dataset's dashes.
    expect(drawn.props.options.plugins.legend.labels.boxHeight).toBe(0)
  })

  it('writes its axes, legend and tooltip no smaller than the text around it', () => {
    const { plugins, scales } = drawn.props.options
    for (const font of [plugins.legend.labels.font, plugins.tooltip.titleFont, plugins.tooltip.bodyFont, scales.x.ticks.font, scales.y.ticks.font]) {
      expect(font.size).toBe(14)
    }
  })
})
