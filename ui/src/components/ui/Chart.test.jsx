import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within, act } from '@testing-library/react'

const props = vi.hoisted(() => ({ last: null }))
vi.mock('react-chartjs-2', () => ({
  Chart: p => {
    props.last = p
    return <canvas data-testid="canvas" />
  },
}))

import { Chart as ChartJS } from 'chart.js'
import Chart from './Chart'

const data = {
  labels: ['2026-11-01', '2026-11-02'],
  datasets: [{ label: 'Balance', data: [1000, 2500] }],
}

function mockMedia(matches = {}) {
  const listeners = new Set()
  window.matchMedia = q => ({
    matches: !!matches[q],
    addEventListener: (_, fn) => listeners.add(fn),
    removeEventListener: (_, fn) => listeners.delete(fn),
  })
  return listeners
}

beforeEach(() => {
  props.last = null
  mockMedia()
  document.documentElement.removeAttribute('style')
  document.documentElement.style.setProperty('--chart-1', '#0000ff')
})

describe('Chart', () => {
  it('registers everything a line chart needs, the controller included', () => {
    // react-chartjs-2's generic Chart (unlike its Line) leaves the controller to the caller.
    for (const [kind, id] of [['controller', 'line'], ['element', 'line'], ['element', 'point'], ['scale', 'category'], ['scale', 'linear']]) {
      const get = { controller: 'getController', element: 'getElement', scale: 'getScale' }[kind]
      expect(ChartJS.registry[get](id), `${kind} ${id}`).toBeDefined()
    }
  })

  it('is one image with the summary as its name', () => {
    render(<Chart data={data} summary="Balance rose from 1,000 to 2,500 in November" />)
    expect(screen.getByRole('img', { name: 'Balance rose from 1,000 to 2,500 in November' })).toBeInTheDocument()
  })

  it('carries the same numbers in a table a screen reader can reach', () => {
    render(<Chart data={data} summary="Balance" formatValue={v => `Rs ${v}`} />)
    const table = screen.getByRole('table', { name: 'Balance' })
    expect(within(table).getAllByRole('row')).toHaveLength(3)
    expect(within(table).getByText('2026-11-02')).toBeInTheDocument()
    expect(within(table).getByText('Rs 2500')).toBeInTheDocument()
    expect(table.parentElement).not.toHaveAttribute('role', 'img')
    // overflow does not clip a table box, so the hiding class sits on a div round it: on the
    // table itself the box kept its width and made the page scroll sideways.
    expect(table).not.toHaveClass('sr-only')
    expect(table.parentElement).toHaveClass('sr-only')
  })

  it('refuses to render without a summary', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<Chart data={data} />)).toThrow(/summary/)
    spy.mockRestore()
  })

  it('hands Chart.js options built from the tokens and the theme dataset style', () => {
    render(<Chart data={data} summary="Balance" />)
    expect(props.last.type).toBe('line')
    expect(props.last.options.scales.y.grid.display).toBe(true)
    expect(props.last.options.plugins.legend.display).toBe(false)
    expect(props.last.data.datasets[0]).toMatchObject({ borderColor: '#0000ff', tension: 0 })
  })

  it('lets a dataset override the theme style', () => {
    render(<Chart data={{ ...data, datasets: [{ label: 'x', data: [1, 2], borderDash: [4, 4] }] }} summary="s" />)
    expect(props.last.data.datasets[0].borderDash).toEqual([4, 4])
  })

  it('turns the animation off when the user asks for reduced motion', () => {
    mockMedia({ '(prefers-reduced-motion: reduce)': true })
    render(<Chart data={data} summary="Balance" />)
    expect(props.last.options.animation).toBe(false)
  })

  it('rebuilds with the new colours when the system theme changes', () => {
    const listeners = mockMedia()
    render(<Chart data={data} summary="Balance" />)
    expect(props.last.data.datasets[0].borderColor).toBe('#0000ff')
    document.documentElement.style.setProperty('--chart-1', '#ff0000')
    act(() => { listeners.forEach(fn => fn()) })
    expect(props.last.data.datasets[0].borderColor).toBe('#ff0000')
  })

  it('passes caller options through without losing the theme', () => {
    const callback = v => `${v}!`
    render(<Chart data={data} summary="Balance" options={{ scales: { y: { ticks: { callback } } } }} />)
    expect(props.last.options.scales.y.ticks.callback).toBe(callback)
    expect(props.last.options.scales.y.grid.display).toBe(true)
  })
})
