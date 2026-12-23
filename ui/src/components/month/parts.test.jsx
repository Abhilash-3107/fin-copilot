import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from '../../test/router.jsx'
import { PrivacyProvider } from '../../contexts/PrivacyContext.jsx'
import { Checklist, Finding, KeptTrend, SpokenFor, TopPayees, VerdictStrip, WhereItWent, WhereItWentTop, trendGeometry } from './parts.jsx'

const wrap = ui => render(<PrivacyProvider><MemoryRouter>{ui}</MemoryRouter></PrivacyProvider>)
const text = () => document.body.textContent.replace(/\u00a0/g, ' ').replace(/\u2060/g, '')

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

const verdict = (over = {}) => ({ money_in: 132575, money_out: 70889, invested: 54000, kept: 7685, kept_rate: 0.058, prev: { kept: 5000, kept_rate: 0.05, money_in: 1, money_out: 1, invested: 0 }, other_in: 0, unsorted_in: 0, ...over })

describe('Finding', () => {
  it('says what was kept, its share, and what the month before kept', () => {
    wrap(<Finding verdict={verdict()} vs="September" period={{}} closed />)
    expect(text()).toContain('You kept ₹7,685, 6% of the ₹1,32,575 that came in. In September you kept 5%.')
  })

  it('never prints a negative rate: a month before that ended short says how short', () => {
    wrap(<Finding verdict={verdict({ prev: { kept: -10305, kept_rate: -0.09 } })} vs="September" period={{}} closed />)
    expect(text()).toContain('September ended ₹10,305 short.')
    expect(text()).not.toMatch(/against|-9%/)
  })

  it('leaves the comparison out when there is none', () => {
    wrap(<Finding verdict={verdict({ prev: null })} vs={null} period={{}} closed />)
    expect(text()).toBe('You kept ₹7,685, 6% of the ₹1,32,575 that came in.')
  })

  it('says so when more went out than came in', () => {
    wrap(<Finding verdict={verdict({ kept: -500, kept_rate: -0.01, prev: null })} vs={null} period={{}} closed />)
    expect(text()).toContain('You spent ₹500 more than came in.')
  })
})

const category = (name, net) => ({ category: name, net, gross: net, offsets: 0, count: 1, subcategories: [] })

describe('Where it went on This month', () => {
  it('lists the five largest categories and the way to all of them, with no transfers row', () => {
    const categories = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((n, i) => category(n, 700 - i * 100))
    wrap(<WhereItWentTop categories={categories} breakdown={{ total: 2800, extras: [{ key: 'transfers', label: 'Transfers and cash', total: 9, count: 1 }] }} month="2026-10" />)
    expect([...document.querySelectorAll('[data-row="category"]')].map(r => r.textContent.slice(0, 1))).toEqual(['A', 'B', 'C', 'D', 'E'])
    expect(document.querySelector('[data-row="extra"], [data-row="total"]')).toBeNull()
    expect(screen.getByRole('link', { name: 'All categories in Money Map' })).toHaveAttribute('href', '/money-map/2026-10')
  })
})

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

const ACCOUNTS = [{ account_id: 'a1', name: 'Kotak savings', state: 'in', from: '2026-10-01', through: '2026-10-31', balanced: true }]
const list = (over = {}) => ({
  state: 'open',
  checklist: {
    statements: { done: true, accounts: ACCOUNTS },
    uncategorised: { done: true, count: 0, amount: 0 },
    to_confirm: { done: false, count: 31 },
    month_over: { done: true, days_left: 0 },
    ...over,
  },
})

describe('Checklist', () => {
  it('folds the done lines into one muted line and shows only what is open', () => {
    wrap(<Checklist month="2026-10" state={list()} />)
    expect(screen.getByText('3 of 4 done: statements in, every payment has a category, October is over')).toBeInTheDocument()
    expect(document.querySelectorAll('[data-step]')).toHaveLength(1)
    expect(screen.getByRole('link', { name: 'Check 31 guesses' })).toHaveAttribute('href', '/check')
    expect(screen.getByRole('button', { name: 'Close October' })).toBeDisabled()
  })

  it('offers Close as the primary button when the month is ready', () => {
    const state = list({ to_confirm: { done: true, count: 0 } })
    state.state = 'ready'
    wrap(<Checklist month="2026-10" state={state} onClose={() => {}} />)
    expect(document.querySelectorAll('[data-step]')).toHaveLength(0)
    expect(screen.getByText('4 of 4 done: statements in, every payment has a category, every guess confirmed, October is over')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close October' })).toBeEnabled()
  })

  it('says 0 of 4 done in its title when nothing is done yet', () => {
    const state = list({
      statements: { done: false, accounts: ACCOUNTS },
      uncategorised: { done: false, count: 2, amount: 700 },
      to_confirm: { done: false, count: 3 },
      month_over: { done: false, days_left: 9 },
    })
    wrap(<Checklist month="2026-10" state={state} />)
    expect(screen.getByText('0 of 4 done')).toBeInTheDocument()
    expect(document.querySelector('[data-done-line]')).toBeNull()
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
      <WhereItWentTop categories={categories} breakdown={{ total: 1300, extras: [] }} month="2026-10" />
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

describe('Kept tile on a month that lost money', () => {
  it('says how much more went out than came in, with no rate', () => {
    wrap(<VerdictStrip verdict={verdict({ kept: -21000, kept_rate: -0.21, money_in: 100000, money_out: 121000 })} vs="September" closed={false} />)
    expect(text()).toContain('₹21,000 more went out than came in')
    expect(text()).not.toMatch(/-21%|−21%/)
  })
})

describe('Checklist actions and the closed month', () => {
  it('does not repeat Add statements: the header has it', () => {
    const state = list({ statements: { done: false, accounts: ACCOUNTS } })
    wrap(<Checklist month="2026-10" state={state} />)
    expect(screen.queryByRole('link', { name: 'Add statements' })).toBeNull()
  })

  it('holds what was remembered as one line with the way to the summary, when closed', () => {
    const state = list({ to_confirm: { done: true, count: 0 } })
    state.state = 'closed'
    wrap(<Checklist month="2026-10" state={state} learned={{ count: 4, names: ['Swiggy', 'Rent'] }} />)
    expect(document.querySelector('[data-learned]')).toHaveTextContent('4 payees will sort themselves from now on.')
    expect(screen.getByRole('link', { name: 'Open the October summary' })).toHaveAttribute('href', '/month/2026-10/summary')
  })
})
