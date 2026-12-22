import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { Routes, Route } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class ApiError extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({ ToastProvider: ({ children }) => children, useToast: () => vi.fn() }))
vi.mock('react-chartjs-2', () => ({ Chart: () => <div data-testid="chart" /> }))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { LedgerProvider } from '../contexts/LedgerContext.jsx'
import { PeriodProvider } from '../contexts/PeriodContext.jsx'
import { MonthStatesProvider } from '../contexts/MonthStatesContext.jsx'
import MoneyMap from './MoneyMap.jsx'

const INSIGHTS = {
  month: '2026-10', prev_month: '2026-09', months: ['2026-09', '2026-10'], comparison_note: [],
  period: { month: '2026-10', start: '2026-10-01', end: '2026-10-31', covered_through: '2026-10-31', partial: false, counted: 1, short: [] },
  comparison: { month: '2026-09', start: '2026-09-01', end: '2026-09-30', uniform: true },
  verdict: { money_in: 100000, money_out: 40000, invested: 0, kept: 60000, kept_rate: 0.6, prev: null, other_in: 0, unsorted_in: 0 },
  categories: [
    { category: 'Food & Dining', gross: 15000, net: 15000, offsets: 0, count: 5, subcategories: [] },
    { category: 'Travel', gross: 9000, net: 9000, offsets: 0, count: 2, subcategories: [] },
    { category: 'Shopping', gross: 7000, net: 7000, offsets: 0, count: 2, subcategories: [] },
    { category: 'Bills', gross: 6000, net: 6000, offsets: 0, count: 2, subcategories: [] },
    { category: 'Health', gross: 5000, net: 5000, offsets: 0, count: 2, subcategories: [] },
    { category: 'Fun', gross: 4000, net: 4000, offsets: 0, count: 2, subcategories: [] },
  ],
  breakdown: { total: 40000, extras: [{ key: 'transfers', label: 'Transfers and cash', total: 2000, count: 2 }] },
  recurring: [], recurring_summary: { monthly_total: 0, count: 0 },
  merchants: [{ name: 'Zomato', keys: ['ZOMATO'], total: 1500, count: 3, avg: 500 }],
  pace: { days: 31, through: 31, current: Array.from({ length: 31 }, (_, i) => (i + 1) * 40000 / 31), previous: Array.from({ length: 30 }, (_, i) => (i + 1) * 1000) },
  kept_trend: [{ month: '2026-09', kept: -2000, money_in: 90000, partial: false }, { month: '2026-10', kept: 60000, money_in: 100000, partial: false }],
}

let insights = INSIGHTS
function route(path) {
  if (path === '/accounts') return Promise.resolve([])
  if (path === '/transactions/months') return Promise.resolve({ months: ['2026-09', '2026-10'] })
  if (path === '/months') return Promise.resolve({ current: '2026-12', months: [] })
  if (path.startsWith('/months/')) return Promise.resolve({ month: '2026-10', state: 'open', checklist: {}, events: [] })
  if (path.startsWith('/insights')) return Promise.resolve(insights)
  return Promise.resolve({})
}

function renderPage(entry = '/money-map/2026-10') {
  return render(
    <PrivacyProvider><LedgerProvider><PeriodProvider><MonthStatesProvider>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/money-map" element={<MoneyMap />} />
          <Route path="/money-map/:month" element={<MoneyMap />} />
        </Routes>
      </MemoryRouter>
    </MonthStatesProvider></PeriodProvider></LedgerProvider></PrivacyProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  insights = INSIGHTS
  mockApi.get.mockImplementation(route)
})

describe('Money Map', () => {
  it('names the month and holds where it went, the top payees, the pace and the kept trend', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { level: 1, name: 'Money Map' })).toBeInTheDocument()
    for (const title of ['Where it went', 'Top payees', 'Spending pace', 'Kept each month']) {
      expect(await screen.findByRole('heading', { level: 2, name: title })).toBeInTheDocument()
    }
    expect(screen.getByText(/Where October 2026 went/)).toBeInTheDocument()
  })

  it('lists every monthly commitment, paid or not, in a card of its own', async () => {
    insights = { ...INSIGHTS, recurring: Array.from({ length: 8 }, (_, i) => ({ name: `Bill ${i}`, amount: 100 + i, active: true, cadence: 'monthly', keys: [`B${i}`], paid_on: i < 4 ? '2026-10-02' : null, usual_day: 5 })), recurring_summary: { monthly_total: 836, count: 8 } }
    renderPage()
    expect(await screen.findByRole('heading', { level: 2, name: 'Spoken for each month' })).toBeInTheDocument()
    expect(document.querySelectorAll('[data-row="commitment"]')).toHaveLength(8)
    expect(screen.queryByText(/and \d+ more/)).toBeNull()
  })

  it('lists every category, then the rows that sum to Went out, each a way into the Transactions', async () => {
    renderPage()
    await screen.findByText('Where it went')
    expect(document.querySelectorAll('[data-row="category"]')).toHaveLength(6)
    expect(document.querySelector('[data-row="total"]')).toHaveTextContent('₹40,000')
    expect(screen.getByRole('link', { name: /Transfers and cash/ })).toHaveAttribute('href', '/transactions?category=Transfers&month=2026-10')
  })

  it('sends a payee row to the Transactions for that payee and month', async () => {
    renderPage()
    const row = await screen.findByRole('link', { name: /Zomato/ })
    expect(row).toHaveAttribute('href', '/transactions?payee_key=ZOMATO&month=2026-10')
  })

  it('says the pace in the comparison words', async () => {
    renderPage()
    await screen.findByText('Spending pace')
    await waitFor(() => expect(document.body.textContent).toMatch(/out by 31\u00a0Oct, .* than September/))
  })

  it('draws the month that lost money on the negative side', async () => {
    renderPage()
    await screen.findByText('Kept each month')
    expect(document.querySelector('[data-bar="negative"]')).not.toBeNull()
  })

  it('marks a month the statements have not finished in the trend', async () => {
    insights = { ...INSIGHTS, kept_trend: [{ month: '2026-09', kept: 30000, partial: false }, { month: '2026-10', kept: 50000, partial: true }] }
    renderPage()
    expect(await screen.findByText('Oct so far')).toBeInTheDocument()
  })

  it('leaves the count out of a row that has none', async () => {
    insights = { ...INSIGHTS, breakdown: { total: 40000, extras: [{ key: 'paid_back', label: 'Refunds and paybacks taken off the rows above', total: 2000, count: null }] } }
    renderPage()
    const row = (await screen.findByText(/Refunds and paybacks taken off/)).closest('[data-row]')
    expect(row.textContent).not.toMatch(/\u00d7|null/)
  })
})
