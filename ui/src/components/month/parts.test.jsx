import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from '../../test/router.jsx'
import { PrivacyProvider } from '../../contexts/PrivacyContext.jsx'
import { KeptTrend, SpokenFor, TopPayees, WhereItWent, trendGeometry } from './parts.jsx'

const wrap = ui => render(<PrivacyProvider><MemoryRouter>{ui}</MemoryRouter></PrivacyProvider>)
describe('trendGeometry', () => {
  it('draws a gain to the right of the zero line and a loss to the left of it', () => {
    const { zero, bars } = trendGeometry([{ month: '2026-01', kept: 30000 }, { month: '2026-02', kept: -10000 }])
    expect(zero).toBeCloseTo(25)
    expect(bars[0]).toMatchObject({ negative: false })
    expect(bars[0].left).toBeCloseTo(25)
    expect(bars[0].width).toBeCloseTo(75)
    expect(bars[1]).toMatchObject({ negative: true })
    expect(bars[1].width).toBeCloseTo(25)
    expect(bars[1].left + bars[1].width).toBeCloseTo(zero)
  })

  it('puts the zero line at the left edge when nothing was lost', () => {
    const { zero, bars } = trendGeometry([{ month: '2026-01', kept: 10 }, { month: '2026-02', kept: 20 }])
    expect(zero).toBe(0)
    expect(bars.map(b => b.left)).toEqual([0, 0])
    expect(bars[1].width).toBe(100)
  })

  it('draws every bar from the right edge when only losses were made', () => {
    const { zero, bars } = trendGeometry([{ month: '2026-01', kept: -10 }, { month: '2026-02', kept: -20 }])
    expect(zero).toBe(100)
    expect(bars[1]).toMatchObject({ negative: true, left: 0, width: 100 })
  })

  it('keeps a month that kept nothing as a hairline at zero, and no bar width past the edges', () => {
    const { bars } = trendGeometry([{ month: '2026-01', kept: 0 }, { month: '2026-02', kept: 5 }])
    expect(bars[0].width).toBeGreaterThan(0)
    for (const b of bars) expect(b.left + b.width).toBeLessThanOrEqual(100.0001)
    expect(trendGeometry([]).bars).toEqual([])
    expect(trendGeometry([{ month: '2026-01', kept: 0 }]).bars[0].width).toBeGreaterThan(0)
  })
})

describe('Kept each month', () => {
  it('draws a negative month in the danger colour on the left, and keeps its sign', () => {
    wrap(<KeptTrend trend={[{ month: '2026-01', kept: 5000 }, { month: '2026-02', kept: -2000 }, { month: '2026-03', kept: 3000 }]} month="2026-03" closedMonths={new Set()} />)
    const rows = [...document.querySelectorAll('[data-row="trend"]')]
    expect(rows).toHaveLength(3)
    expect(rows[1].querySelector('[data-bar]').dataset.bar).toBe('negative')
    expect(rows[0].querySelector('[data-bar]').dataset.bar).toBe('positive')
    expect(rows[2].querySelector('[data-bar]').dataset.bar).toBe('current')
    expect(rows[1].textContent).toMatch(/-₹2,000|−₹2,000/)
  })
})

const category = (name, net) => ({ category: name, net, gross: net, offsets: 0, count: 1, subcategories: [] })

describe('Top payees', () => {
  it('lists each payee with its total, a way into the Transactions for that payee and month', () => {
    wrap(<TopPayees month="2026-10" payees={[{ name: 'Zomato', keys: ['ZOMATO'], total: 1500, count: 3, avg: 500 }, { name: 'Rent', keys: ['RENT'], total: 20000, count: 1, avg: 20000 }]} />)
    const rows = [...document.querySelectorAll('[data-row="payee"]')]
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveAttribute('href', '/transactions?payee_key=ZOMATO&month=2026-10')
    expect(rows[0].textContent).toContain('3 payments')
  })

  it('says so when nothing went out', () => {
    wrap(<TopPayees month="2026-10" payees={[]} />)
    expect(screen.getByText(/No payments went out/)).toBeInTheDocument()
  })
})

const rec = (name, amount, paid_on = null, day = 5) => ({ name, amount, active: true, cadence: 'monthly', keys: [name.toUpperCase()], paid_on, usual_day: day })

describe('Spoken for', () => {
  const rows = [
    rec('Rent', 20000, '2026-10-01'), rec('Gym', 900, '2026-10-02'), rec('Netflix', 650, '2026-10-03'),
    rec('Phone', 500, '2026-10-04'), rec('Wifi', 400, '2026-10-05'), rec('Insurance', 3000), rec('Maid', 2000), rec('Cloud', 100),
  ]
  const names = () => [...document.querySelectorAll('[data-row="commitment"]')].map(r => r.textContent.split('₹')[0].replace(/(Paid|Still|Not).*$/, ''))

  it('lists what is still to pay first, by amount, then what is paid', () => {
    wrap(<SpokenFor recurring={rows} summary={{ monthly_total: 27550 }} month="2026-10" />)
    expect(names().slice(0, 3).map(n => n.replace(/\d+ \w+$/, '').trim().split(' ')[0])).toEqual(['Insurance', 'Maid', 'Cloud'])
  })

  it('shows every unpaid commitment even past five, and links the rest to Money Map', () => {
    const many = [...rows.slice(0, 5), ...['U1', 'U2', 'U3', 'U4', 'U5', 'U6', 'U7'].map((n, i) => rec(n, 100 + i))]
    wrap(<SpokenFor recurring={many} summary={{ monthly_total: 1 }} month="2026-10" />)
    expect(document.querySelectorAll('[data-row="commitment"]')).toHaveLength(7)
    expect(screen.getByRole('link', { name: /and 5 more/ })).toHaveAttribute('href', '/money-map/2026-10')
  })

  it('lists every commitment, paid or not, when asked for the full list', () => {
    wrap(<SpokenFor recurring={rows} summary={{ monthly_total: 1 }} month="2026-10" all />)
    expect(document.querySelectorAll('[data-row="commitment"]')).toHaveLength(8)
    expect(screen.queryByText(/and \d+ more/)).toBeNull()
  })
})

describe('Rows keep their natural height', () => {
  it('never stretches a row of a card that sits beside a taller one', () => {
    const categories = [category('A', 700), category('B', 600)]
    wrap(<>
      <WhereItWent categories={categories} breakdown={{ total: 1300, extras: [] }} month="2026-10" fill />
      <TopPayees month="2026-10" fill payees={[{ name: 'Zomato', keys: ['Z'], total: 1500, count: 3 }]} />
      <KeptTrend trend={[{ month: '2026-01', kept: 5 }, { month: '2026-02', kept: 6 }]} month="2026-02" closedMonths={new Set()} />
    </>)
    for (const el of document.querySelectorAll('li')) expect(el.className).not.toMatch(/flex-1/)
    for (const el of document.querySelectorAll('li > a')) expect(el.className).not.toMatch(/h-full/)
  })
})

describe('Kept each month, zero line and current loss', () => {
  it('draws the zero line even when it is at the left or the right edge', () => {
    wrap(<KeptTrend trend={[{ month: '2026-01', kept: 5 }, { month: '2026-02', kept: 6 }]} month="2026-02" closedMonths={new Set()} />)
    expect(document.querySelectorAll('[data-zero]')).toHaveLength(2)
    document.body.innerHTML = ''
    wrap(<KeptTrend trend={[{ month: '2026-01', kept: -5 }, { month: '2026-02', kept: -6 }]} month="2026-02" closedMonths={new Set()} />)
    expect(document.querySelectorAll('[data-zero]')).toHaveLength(2)
  })

  it('keeps a current month that lost money red and marks it as the current one', () => {
    wrap(<KeptTrend trend={[{ month: '2026-01', kept: 5 }, { month: '2026-02', kept: -6 }]} month="2026-02" closedMonths={new Set()} />)
    const bar = document.querySelectorAll('[data-bar]')[1]
    expect(bar.dataset.bar).toBe('negative')
    expect(bar).toHaveClass('bg-negative', 'outline-accent')
    expect(document.querySelectorAll('[data-bar]')[0]).not.toHaveClass('outline-accent')
  })
})
