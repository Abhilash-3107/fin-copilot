import { describe, it, expect, afterEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { readTokens, lineOptions, lineDataset, prefersReducedMotion, useChartTheme } from './chartTheme'

const VARS = {
  '--ink': '#111111', '--muted': '#222222', '--surface': '#333333', '--raised': '#444444',
  '--border': '#555555', '--grid': '#666666', '--axis': '#777777',
  '--chart-1': '#0000ff', '--chart-2': '#888888', '--chart-muted': '#999999',
  '--font-sans': '"Geist Variable", system-ui, sans-serif',
}

function setVars(vars = VARS) {
  for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, v)
}

afterEach(() => {
  document.documentElement.removeAttribute('style')
})

describe('readTokens', () => {
  it('reads the chart colours and the font off the root element', () => {
    setVars()
    const t = readTokens()
    expect(t).toMatchObject({
      ink: '#111111', muted: '#222222', surface: '#333333', raised: '#444444', border: '#555555',
      grid: '#666666', axis: '#777777', chart1: '#0000ff', chart2: '#888888', chartMuted: '#999999',
    })
    expect(t.fontFamily).toContain('Geist Variable')
  })

  it('picks up a changed theme on the next read', () => {
    setVars()
    expect(readTokens().chart1).toBe('#0000ff')
    setVars({ '--chart-1': '#ff0000' })
    expect(readTokens().chart1).toBe('#ff0000')
  })

  it('leaves a missing token undefined, so Chart.js uses its own default', () => {
    const t = readTokens()
    for (const key of ['ink', 'muted', 'grid', 'axis', 'chart1', 'surface', 'border', 'fontFamily']) {
      expect(t[key]).toBeUndefined()
    }
  })
})

describe('prefersReducedMotion', () => {
  it('follows the media query', () => {
    window.matchMedia = q => ({ matches: q.includes('reduce'), addEventListener() {}, removeEventListener() {} })
    expect(prefersReducedMotion()).toBe(true)
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    expect(prefersReducedMotion()).toBe(false)
  })

  it('is false where matchMedia is missing', () => {
    window.matchMedia = undefined
    expect(prefersReducedMotion()).toBe(false)
  })
})

describe('lineOptions', () => {
  setVars()
  const tokens = readTokens()

  it('turns animation off under reduced motion and keeps a short one otherwise', () => {
    expect(lineOptions({ tokens, reducedMotion: true }).animation).toBe(false)
    expect(lineOptions({ tokens, reducedMotion: false }).animation).toMatchObject({ duration: 200 })
  })

  it('shows no legend for one series and a legend for several', () => {
    expect(lineOptions({ tokens, series: 1 }).plugins.legend.display).toBe(false)
    expect(lineOptions({ tokens, series: 2 }).plugins.legend.display).toBe(true)
  })

  it('draws horizontal gridlines only, 3 to 5 of them, in the grid colour', () => {
    const { x, y } = lineOptions({ tokens }).scales
    expect(x.grid.display).toBe(false)
    expect(y.grid.display).toBe(true)
    expect(y.grid.color).toBe(tokens.grid)
    expect(y.ticks.maxTicksLimit).toBeGreaterThanOrEqual(3)
    expect(y.ticks.maxTicksLimit).toBeLessThanOrEqual(5)
  })

  it('reads axis, tooltip and font from the tokens, never from a literal', () => {
    const o = lineOptions({ tokens })
    expect(o.scales.x.ticks.color).toBe(tokens.axis)
    expect(o.scales.y.ticks.color).toBe(tokens.axis)
    expect(o.font.family).toBe(tokens.fontFamily)
    expect(o.plugins.tooltip).toMatchObject({
      backgroundColor: tokens.raised, borderColor: tokens.border, titleColor: tokens.ink, bodyColor: tokens.muted,
    })
  })

  it('lets the caller override a scale or a callback without losing the theme', () => {
    const tick = v => `${v}k`
    const o = lineOptions({ tokens, overrides: { scales: { y: { ticks: { callback: tick } } } } })
    expect(o.scales.y.ticks.callback).toBe(tick)
    expect(o.scales.y.ticks.color).toBe(tokens.axis)
    expect(o.scales.y.grid.color).toBe(tokens.grid)
  })
})

describe('lineDataset', () => {
  const tokens = readTokens()

  it('draws a straight line in the one hue, with no points', () => {
    const d = lineDataset(tokens, 0)
    expect(d).toMatchObject({ borderColor: tokens.chart1, tension: 0, pointRadius: 0, fill: false })
  })

  it('uses the second neutral for a second series', () => {
    expect(lineDataset(tokens, 1).borderColor).toBe(tokens.chart2)
  })

  it('draws a dimmed series in the muted colour', () => {
    expect(lineDataset(tokens, 0, { muted: true }).borderColor).toBe(tokens.chartMuted)
  })
})

describe('useChartTheme and web fonts', () => {
  // The font stack is read once at first render. Geist may still be loading then, so the
  // theme is read again when document.fonts.ready resolves.
  const quiet = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  afterEach(() => {
    delete document.fonts
    window.matchMedia = undefined
  })

  it('reads the tokens again once the fonts are ready', async () => {
    window.matchMedia = quiet
    let ready
    Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: new Promise(r => { ready = r }) } })
    setVars({ ...VARS, '--font-sans': 'system-ui' })
    const { result } = renderHook(() => useChartTheme())
    expect(result.current.tokens.fontFamily).toBe('system-ui')
    setVars({ '--font-sans': '"Geist Variable", system-ui' })
    ready()
    await waitFor(() => expect(result.current.tokens.fontFamily).toBe('"Geist Variable", system-ui'))
  })

  it('works where document.fonts does not exist', () => {
    window.matchMedia = quiet
    expect(document.fonts).toBeUndefined()
    setVars()
    const { result } = renderHook(() => useChartTheme())
    expect(result.current.tokens.chart1).toBe('#0000ff')
  })
})
