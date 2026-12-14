import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import { Routes, Route } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi, toast } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn() },
  toast: vi.fn(),
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class ApiError extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({ ToastProvider: ({ children }) => children, useToast: () => toast }))
vi.mock('react-chartjs-2', () => ({ Chart: () => <div data-testid="chart" /> }))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { LedgerProvider } from '../contexts/LedgerContext.jsx'
import { PeriodProvider } from '../contexts/PeriodContext.jsx'
import { MonthStatesProvider } from '../contexts/MonthStatesContext.jsx'
import Month from './Month.jsx'
import MonthSummary from './MonthSummary.jsx'

const VERDICT = {
  money_in: 100000, money_out: 40000, invested: 10000, kept: 50000, kept_rate: 0.5, earned: 100000, unsorted_in: 0, other_in: 0,
  prev: { money_in: 90000, money_out: 50000, invested: 10000, kept: 30000, kept_rate: 0.33 },
}
const FIGURES = {
  period: { month: '2026-10', start: '2026-10-01', end: '2026-10-31', covered_through: '2026-10-31', partial: false, counted: 1, short: [] },
  comparison: { month: '2026-09', start: '2026-09-01', end: '2026-09-30', uniform: true },
  verdict: VERDICT,
  what_changed: [],
  categories: [
    { category: 'Food & Dining', gross: 15000, net: 15000, offsets: 0, count: 5, subcategories: [] },
    { category: 'Uncategorized', gross: 5000, net: 5000, offsets: 0, count: 2, subcategories: [] },
  ],
  breakdown: { total: 40000, extras: [{ key: 'transfers', label: 'Transfers and cash', total: 20000, count: 2 }] },
  recurring: [
    { name: 'Rent', keys: ['RENT'], category: 'Housing', amount: 20000, cadence: 'monthly', active: true, last_date: '2026-10-03', paid_on: '2026-10-03', usual_day: 3, months_seen: 3, months_span: 3 },
    { name: 'Netflix', keys: ['NFLX'], category: 'Subscriptions', amount: 649, cadence: 'monthly', active: true, last_date: '2026-09-25', paid_on: null, usual_day: 25, months_seen: 3, months_span: 3 },
  ],
  recurring_summary: { monthly_total: 20649, count: 2 },
}
const INSIGHTS = {
  month: '2026-10', prev_month: '2026-09', months: ['2026-09', '2026-10'], comparison_note: [], unexplained: { count: 2, total: 5000 },
  ...FIGURES,
  pace: { days: 31, through: 31, current: Array.from({ length: 31 }, (_, i) => (i + 1) * 40000 / 31), previous: Array.from({ length: 30 }, (_, i) => (i + 1) * 1000) },
  kept_trend: [{ month: '2026-09', kept: 30000, money_in: 90000 }, { month: '2026-10', kept: 50000, money_in: 100000 }],
}
const done = { done: true }
const CHECKLIST_OPEN = {
  statements: { done: true, accounts: [{ account_id: 'a1', name: 'Kotak savings', state: 'in', from: '2026-10-01', through: '2026-10-31', balanced: true }] },
  uncategorised: { done: false, count: 2, amount: 5000 },
  to_confirm: { done: false, count: 1 },
  month_over: { done: true, days_left: 0 },
}
const CHECKLIST_READY = { ...CHECKLIST_OPEN, uncategorised: { done: true, count: 0, amount: 0 }, to_confirm: { done: true, count: 0 } }
const state = (kind, extra = {}) => ({
  month: '2026-10', state: kind, checklist: kind === 'ready' || kind === 'closed' ? CHECKLIST_READY : CHECKLIST_OPEN,
  closed_at: kind === 'closed' ? '2026-12-03T09:00:00' : null, events: [], ...extra,
})
const CLOSED = state('closed', {
  summary: { version: 1, month: '2026-10', figures: { ...FIGURES, verdict: { ...VERDICT, kept: 49999 } }, checklist: CHECKLIST_READY, learned: { count: 6, names: ['Swiggy', 'Rent'] } },
  events: [{ month: '2026-10', event: 'close', at: '2026-12-03T09:00:00' }],
})

let monthState
let insights
function route(path) {
  if (path === '/accounts') return Promise.resolve([])
  if (path === '/transactions/months') return Promise.resolve({ months: ['2026-09', '2026-10'] })
  if (path === '/months') return Promise.resolve({ current: '2026-12', months: [{ month: '2026-09', state: 'closed' }, { month: '2026-10', state: monthState.state }] })
  if (path.startsWith('/months/')) return monthState instanceof Error ? Promise.reject(monthState) : Promise.resolve(monthState)
  if (path.startsWith('/insights')) return insights instanceof Error ? Promise.reject(insights) : Promise.resolve(insights)
  return Promise.resolve({})
}

function renderMonth(entry = '/month/2026-10') {
  return render(
    <PrivacyProvider>
      <LedgerProvider>
        <PeriodProvider>
          <MonthStatesProvider>
            <MemoryRouter initialEntries={[entry]}>
              <Routes>
                <Route path="/month" element={<Month />} />
                <Route path="/month/:month" element={<Month />} />
                <Route path="/month/:month/summary" element={<MonthSummary />} />
              </Routes>
            </MemoryRouter>
          </MonthStatesProvider>
        </PeriodProvider>
      </LedgerProvider>
    </PrivacyProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  insights = INSIGHTS
  monthState = state('open')
  mockApi.get.mockImplementation(route)
})

describe('This month, open', () => {
  it('names the month, leads with Kept and offers to sort what is left', async () => {
    renderMonth()
    expect(await screen.findByRole('heading', { level: 1, name: /October 2026/ })).toBeInTheDocument()
    const strip = screen.getByText('Kept').closest('dl')
    expect(within(strip).getByText('₹50,000')).toBeInTheDocument()
    expect(screen.getByText('Came in')).toBeInTheDocument()
    expect(screen.getByText('Went out', { selector: 'dt' })).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'Sort 3 payments' })).toHaveAttribute('href', '/sort')
    expect(screen.getByRole('link', { name: 'Add statements' })).toHaveAttribute('href', '/statements')
    expect(screen.queryByText(/Closed/)).toBeNull()
  })

  it('shows the checklist with the reason the month cannot close yet', async () => {
    renderMonth()
    expect(await screen.findByText('2 of 4 done')).toBeInTheDocument()
    expect(screen.getByText(/Kotak savings · The whole month, balances check out/)).toBeInTheDocument()
    expect(screen.getByText('2 payments have no category')).toBeInTheDocument()
    expect(screen.getByText('1 guess to confirm')).toBeInTheDocument()
    const close = screen.getByRole('button', { name: 'Close October' })
    expect(close).toBeDisabled()
    expect(screen.getByText('Sort the 2 payments with no category to close it.')).toBeInTheDocument()
    expect(close).toHaveAccessibleDescription('Sort the 2 payments with no category to close it.')
  })

  it('breaks Went out down to a row that sums to it, each row a way into the Ledger', async () => {
    renderMonth()
    await screen.findByText('Where it went')
    const rows = [...document.querySelectorAll('[data-row]')]
    const total = rows.find(r => r.dataset.row === 'total')
    expect(total).toHaveTextContent('₹40,000')
    expect(screen.getByRole('link', { name: /Food & Dining/ })).toHaveAttribute('href', '/ledger?category=Food+%26+Dining&month=2026-10')
    expect(screen.getByRole('link', { name: /Not sorted yet/ })).toHaveAttribute('href', '/ledger?category=Uncategorized&month=2026-10')
    expect(screen.getByRole('link', { name: /Transfers and cash/ })).toHaveAttribute('href', '/ledger?category=Transfers&month=2026-10')
  })

  it('marks each commitment paid with its date or still to come', async () => {
    renderMonth()
    await screen.findByText('Spoken for each month')
    expect(screen.getByText('Paid 3 Oct')).toBeInTheDocument()
    expect(screen.getByText('Still to come, around the 25th')).toBeInTheDocument()
    expect(screen.getByText('1 of 2 paid so far')).toBeInTheDocument()
  })
})

describe('This month, ready', () => {
  beforeEach(() => { monthState = state('ready') })

  it('offers Close as the one primary action, and asks before closing', async () => {
    renderMonth()
    const [close] = await screen.findAllByRole('button', { name: 'Close October' })
    expect(screen.queryByRole('link', { name: /Sort/ })).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'Close October' })[0])
    const dialog = await screen.findByRole('dialog', { name: 'Close October?' })
    expect(dialog).toHaveTextContent('locks its figures')
    expect(dialog).toHaveTextContent('Renames and notes still work')
    expect(dialog).toHaveTextContent('reopen it any time')
    expect(mockApi.post).not.toHaveBeenCalled()
    expect(close).toBeTruthy()
  })

  it('closes, shows the snapshot, what was taught and the way to the summary', async () => {
    mockApi.post.mockImplementation(async () => { monthState = CLOSED; return CLOSED })
    renderMonth()
    await screen.findByText('Close October', { selector: 'h2' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Close October' })[0])
    const dialog = await screen.findByRole('dialog', { name: 'Close October?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close October' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/months/2026-10/close'))
    expect(await screen.findByText('6 payees will sort themselves from now on.')).toBeInTheDocument()
    expect(screen.getByText('Swiggy, Rent and 4 more.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the October summary' })).toHaveAttribute('href', '/month/2026-10/summary')
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/October is closed\. Reopen it/), 'success', expect.any(Number))
    // The page now reads the saved figures.
    expect(document.querySelector('[data-double-rule]')).toHaveTextContent('₹49,999')
  })

  it('says why when the server refuses the close', async () => {
    const err = Object.assign(new Error('October 2026 is not ready to close yet.'), { status: 409, body: { code: 'not_ready' } })
    mockApi.post.mockRejectedValue(err)
    renderMonth()
    await screen.findByText('Close October', { selector: 'h2' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Close October' })[0])
    const dialog = await screen.findByRole('dialog', { name: 'Close October?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close October' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Couldn't close October. October 2026 is not ready to close yet.", 'error'))
  })
})

describe('This month, closed', () => {
  beforeEach(() => { monthState = CLOSED })

  it('reads the saved figures with the double rule, the close date and no primary action', async () => {
    renderMonth()
    expect(await screen.findByText('Closed 3 Dec')).toBeInTheDocument()
    expect(document.querySelector('[data-double-rule]')).toHaveTextContent('₹49,999')
    expect(screen.queryByRole('link', { name: /Sort/ })).toBeNull()
    expect(screen.getByRole('link', { name: 'Summary' })).toHaveAttribute('href', '/month/2026-10/summary')
    expect(screen.getByText('What you taught this month')).toBeInTheDocument()
    expect(screen.getByText('October was closed')).toBeInTheDocument()
  })

  it('reopens from the action menu after a confirmation', async () => {
    mockApi.post.mockImplementation(async () => { monthState = state('ready'); return monthState })
    renderMonth()
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for October' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Reopen October' }))
    const dialog = await screen.findByRole('dialog', { name: 'Reopen October?' })
    expect(dialog).toHaveTextContent('deletes its saved summary')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reopen October' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/months/2026-10/reopen'))
    await waitFor(() => expect(screen.queryByText('Closed 3 Dec')).toBeNull())
    expect(toast).toHaveBeenCalledWith('October is open again.', 'success', expect.any(Number))
  })
})

describe('This month, when things go wrong or there is nothing', () => {
  it('says there is nothing yet for an empty ledger and offers the first statement', async () => {
    insights = { months: [], month: null }
    renderMonth('/month')
    expect(await screen.findByText(/Let's get your money on the map/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Add your first statement' })).toHaveAttribute('href', '/statements')
  })

  it('shows an error with Retry when the figures cannot be read, never an empty month', async () => {
    insights = Object.assign(new Error('boom'), { status: 500 })
    renderMonth()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/your month/i)
    expect(screen.queryByText('Kept')).toBeNull()
    insights = INSIGHTS
    fireEvent.click(within(alert).getByRole('button', { name: /retry/i }))
    expect(await screen.findByText('Kept')).toBeInTheDocument()
  })

  it('keeps the figures and errors only the checklist when the month state cannot be read', async () => {
    monthState = Object.assign(new Error('nope'), { status: 500 })
    renderMonth()
    expect(await screen.findByText('Kept')).toBeInTheDocument()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/checklist/i)
    expect(screen.queryByRole('button', { name: 'Close October' })).toBeNull()
  })
})

describe('The month summary', () => {
  it('shows a closed month as saved, with its history', async () => {
    monthState = { ...CLOSED, events: [{ month: '2026-10', event: 'close', at: '2026-11-20T09:00:00' }, { month: '2026-10', event: 'reopen', at: '2026-11-25T09:00:00' }, { month: '2026-10', event: 'close', at: '2026-12-03T09:00:00' }] }
    renderMonth('/month/2026-10/summary')
    expect(await screen.findByRole('heading', { level: 1, name: 'October 2026 summary' })).toBeInTheDocument()
    expect(screen.getByText(/Closed 3 Dec 2026/, { selector: 'p' })).toBeInTheDocument()
    expect(document.querySelector('[data-double-rule]')).toHaveTextContent('₹49,999')
    expect(document.querySelectorAll('[data-event]')).toHaveLength(3)
    expect(document.querySelector('[data-event="reopen"]')).toHaveTextContent('Reopened 25 Nov 2026')
    expect(screen.getByText('6 payees will sort themselves from now on.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Print or save as PDF' })).toBeInTheDocument()
  })

  it('says Not closed yet over live figures for an open month', async () => {
    renderMonth('/month/2026-10/summary')
    expect(await screen.findByText('Not closed yet. These are live figures.')).toBeInTheDocument()
    expect(screen.queryByText('What you taught this month')).toBeNull()
  })

  it('hides every amount when amounts are hidden', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    monthState = CLOSED
    renderMonth('/month/2026-10/summary')
    await screen.findByText('Where it landed')
    const clone = document.body.cloneNode(true)
    clone.querySelectorAll('[data-privacy-mask]').forEach(n => n.remove())
    expect(clone.textContent).not.toMatch(/₹\d/)
    expect(document.querySelectorAll('[data-privacy-mask]').length).toBeGreaterThan(8)
  })
})
