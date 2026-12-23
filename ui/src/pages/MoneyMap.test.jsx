import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, within, fireEvent, act } from '@testing-library/react'
import { Routes, Route, useLocation, useNavigate } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class ApiError extends Error {} }))
vi.mock('react-chartjs-2', () => ({ Chart: () => <div data-testid="chart" /> }))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { LedgerProvider } from '../contexts/LedgerContext.jsx'
import { PeriodProvider } from '../contexts/PeriodContext.jsx'
import MoneyMap from './MoneyMap.jsx'

const FOOD = 'Food & Dining'
const row = (key, total, kind = 'category', label = key) => ({ key, label, kind, total })

// A month of the window: `food` and `rent` are its two kinds of spending.
function month(name, food, rent = 20000, status = 'complete') {
  if (status === 'missing') return { month: name, status, money_in: 0, money_out: 0, invested: 0, rows: [] }
  return {
    month: name, status, money_in: 100000, money_out: food + rent, invested: 5000,
    rows: [row('Housing', rent), row(FOOD, food)],
  }
}

const HABITS = {
  months: [
    month('2026-06', 4000), month('2026-07', 4000), month('2026-08', 0, 0, 'missing'),
    month('2026-09', 7000), month('2026-10', 9000), month('2026-11', 1000, 20000, 'partial'),
  ],
  average: {
    money_in: 100000, money_out: 26000, not_spent: 74000, not_spent_share: 0.74,
    rows: [row('Housing', 20000), row(FOOD, 6000)],
  },
  categories: [
    { key: 'Housing', label: 'Housing', kind: 'category', average: 20000, recent: 20000, earlier: 20000, change: 0, moved: false, payees: [{ label: 'Oak Rentals', keys: ['OAK'], count: 4, total: 80000 }] },
    { key: FOOD, label: FOOD, kind: 'category', average: 6000, recent: 6667, earlier: 4000, change: 2667, moved: true, payees: [{ label: 'Noodle House', keys: ['NOODLE'], count: 12, total: 24000 }] },
  ],
  unusual: [
    { month: '2026-10', money_out: 29000, difference: 3000, rows: [{ key: FOOD, label: FOOD, kind: 'category', total: 9000, average: 6000, difference: 3000 }] },
  ],
  recurring: [
    { name: 'Oak Rentals', keys: ['OAK'], category: 'Housing', amount: 20000, cadence: 'monthly', active: true, yearly: 240000, spending: true, paid_on: null, usual_day: 1 },
    { name: 'Index Fund', keys: ['FUND'], category: 'Investments', amount: 5000, cadence: 'monthly', active: true, yearly: 60000, spending: false, paid_on: null, usual_day: 5 },
  ],
  frequent: [{ label: 'Noodle House', keys: ['NOODLE'], count: 12, total: 24000 }],
  findings: [
    { type: 'rising', key: FOOD, label: FOOD, recent: 6667, earlier: 4000, change: 2667 },
    { type: 'unusual_month', month: '2026-10', money_out: 29000, average: 26000, difference: 3000, rows: [{ key: FOOD, label: FOOD, kind: 'category', total: 9000, average: 6000, difference: 3000 }] },
    { type: 'recurring_total', monthly: 20000, yearly: 240000, count: 1 },
  ],
  enough: { complete: 4, compare: true, trends: true },
}

const INSIGHTS = {
  month: '2026-10', prev_month: '2026-09', months: ['2026-09', '2026-10'],
  verdict: { money_in: 100000, money_out: 29000, invested: 5000, kept: 66000 },
  categories: [{ category: 'Housing', net: 20000 }, { category: FOOD, net: 9000 }],
  breakdown: { total: 29000, extras: [] },
  recurring: HABITS.recurring, recurring_summary: { monthly_total: 25000, count: 2 },
  merchants: [{ name: 'Zomato', keys: ['ZOMATO'], total: 1500, count: 3 }],
  pace: { days: 31, through: 31, current: Array(31).fill(29000), previous: Array(30).fill(27000) },
}

let habits = HABITS
let insights = INSIGHTS
let accounts = []
function route(path) {
  if (path === '/accounts') return Promise.resolve(accounts)
  if (path === '/transactions/months') return Promise.resolve({ months: ['2026-09', '2026-10', '2026-11'] })
  if (path.startsWith('/months/')) return Promise.resolve({ state: 'open' })
  if (path.startsWith('/insights/habits')) return Promise.resolve(habits)
  if (path.startsWith('/insights')) return Promise.resolve(insights)
  return Promise.resolve({})
}

let location
let goBack
function Probe() {
  location = useLocation()
  const navigate = useNavigate()
  goBack = () => navigate(-1)
  return null
}

function renderPage(entry = '/money-map') {
  return render(
    <PrivacyProvider><LedgerProvider><PeriodProvider>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/money-map/:month?" element={<><MoneyMap /><Probe /></>} />
        </Routes>
      </MemoryRouter>
    </PeriodProvider></LedgerProvider></PrivacyProvider>,
  )
}

const asked = prefix => mockApi.get.mock.calls.map(c => c[0]).filter(p => p.startsWith(prefix))
const at = () => decodeURIComponent((location.pathname + location.search).replaceAll('+', ' '))
const column = name => screen.getByRole('button', { name: new RegExp(`^${name}( so far)?, ₹`) })
const region = name => screen.getByRole('region', { name })

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-15T12:00:00'))
  habits = HABITS
  insights = INSIGHTS
  accounts = []
  mockApi.get.mockImplementation(route)
})

describe('Money Map with trends', () => {
  it('asks for 12 months, once, and words each finding from its numbers', async () => {
    renderPage()
    const findings = await screen.findByRole('group', { name: 'What stands out' })
    expect(within(findings).getAllByRole('button').map(b => b.textContent)).toEqual([
      'Food & Dining has gone up₹6,667 a month lately, up from ₹4,000',
      'October was ₹3,000 above averageMostly Food & Dining',
      '₹20,000 repeats every month₹2,40,000 a year, not counting investments',
    ])
    expect(asked('/insights/habits')).toEqual(['/insights/habits?months=12'])
  })

  it('switches to 6 months in the address', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '6 months' }))
    expect(at()).toBe('/money-map?months=6')
    await screen.findByRole('button', { name: '6 months', pressed: true })
    expect(asked('/insights/habits')).toContain('/insights/habits?months=6')
  })

  it('draws a column for each month, a gap without statements, and says what it leaves out', async () => {
    renderPage()
    await screen.findByRole('region', { name: 'Spending each month' })
    expect(column('June')).toHaveAccessibleName('June, ₹24,000')
    expect(column('November')).toHaveAccessibleName('November so far, ₹21,000')
    expect(screen.queryByRole('button', { name: /^August/ })).toBeNull()
    const chart = region('Spending each month')
    expect(chart).toHaveTextContent('Dashed line: average, ₹26,000 a month.')
    expect(chart).toHaveTextContent('November is not over yet, so it is left out.')
    expect(chart).toHaveTextContent('No statement for August, so it is a gap.')
    expect(column('November').querySelector('[data-bar]')).toHaveAttribute('data-bar', 'partial')
    expect(column('June').querySelector('[data-bar]')).toHaveAttribute('data-bar', 'complete')
  })

  it('carries every number in a table for screen readers', async () => {
    renderPage()
    const table = await screen.findByRole('table')
    const line = within(table).getByRole('row', { name: /October 2026/ })
    for (const figure of ['₹29,000', '₹1,00,000', '₹5,000', '₹20,000', '₹9,000']) expect(line).toHaveTextContent(figure)
    expect(within(table).getByRole('row', { name: /August 2026/ })).toHaveTextContent('No statement')
    expect(within(table).getByRole('row', { name: /^Average/ })).toHaveTextContent('₹26,000')
  })

  it('shows an average month until something is chosen', async () => {
    renderPage()
    const panel = await screen.findByRole('region', { name: 'An average month' })
    expect(panel).toHaveTextContent('Came in₹1,00,000')
    expect(panel).toHaveTextContent('Spent₹26,000')
    expect(panel).toHaveTextContent('Not spent₹74,000')
    expect(panel).toHaveTextContent('74%of what came in was not spent. That includes what you invested or saved.')
  })

  it('puts a chosen month in the address, with its difference and its detail, and Back closes it', async () => {
    renderPage()
    await screen.findByRole('region', { name: 'Spending each month' })
    fireEvent.click(column('October'))
    expect(at()).toBe('/money-map/2026-10')
    const panel = await screen.findByRole('region', { name: 'October' })
    await within(panel).findByText('Where it went')
    expect(panel).toHaveTextContent('₹3,000 more than your average month.')
    expect(panel).toHaveTextContent('+₹3,000')
    expect(panel.querySelectorAll('[data-row="category"]')).toHaveLength(2)
    expect(panel.querySelector('[data-row="total"]')).toHaveTextContent('Spent₹29,000')
    expect(within(panel).getByRole('link', { name: /Zomato/ })).toHaveAttribute('href', '/transactions?payee_key=ZOMATO&month=2026-10')
    expect(within(panel).getByText('Day by day')).toBeInTheDocument()
    expect(within(panel).getByRole('link', { name: 'See October' })).toHaveAttribute('href', '/month/2026-10')
    expect(column('October')).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(at()).toBe('/money-map')
  })

  it('returns to the average month on Back', async () => {
    renderPage()
    await screen.findByRole('region', { name: 'Spending each month' })
    fireEvent.click(column('October'))
    await screen.findByRole('region', { name: 'October' })
    act(() => goBack())
    expect(await screen.findByRole('region', { name: 'An average month' })).toBeInTheDocument()
  })

  it('opens the month named in the address', async () => {
    renderPage('/money-map/2026-10')
    expect(await screen.findByRole('region', { name: 'October' })).toBeInTheDocument()
    expect(asked('/insights?')).toEqual(['/insights?month=2026-10'])
  })

  it('does not compare a month that is not over', async () => {
    insights = { ...INSIGHTS, month: '2026-11' }
    renderPage('/money-map/2026-11')
    const panel = await screen.findByRole('region', { name: 'November' })
    expect(panel).toHaveTextContent('The month is not over, so it is not compared yet.')
  })

  it('says so for a month with no statement', async () => {
    renderPage('/money-map/2026-08')
    const panel = await screen.findByRole('region', { name: 'August' })
    expect(panel).toHaveTextContent('No statement for August.')
  })

  it('shows a chosen category: average, change, what going back frees, payees and its transactions', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /^Food & Dining ₹6,000/ }))
    expect(at()).toBe('/money-map?category=Food & Dining')
    const panel = await screen.findByRole('region', { name: FOOD })
    expect(panel).toHaveTextContent('₹6,000in an average month')
    expect(panel).toHaveTextContent('₹2,667 more a month lately than before. Going back would free up about ₹32,000 a year.')
    expect(panel).toHaveTextContent('12 times, about ₹2,000 each')
    expect(within(panel).getByRole('link', { name: /See all Food & Dining transactions/ }))
      .toHaveAttribute('href', '/transactions?category=Food+%26+Dining&month=all')
    expect(within(panel).getByRole('link', { name: /Noodle House/ }))
      .toHaveAttribute('href', '/transactions?payee_key=NOODLE&month=all')
    expect(column('October')).toHaveAccessibleName('October, ₹9,000')
    expect(region('Food & Dining each month')).toHaveTextContent('average, ₹6,000 a month')
  })

  it.each([
    ['transfers', 'Transfers and cash'],
    ['other', 'Other money out'],
  ])('opens the %s row from the address', async (key, label) => {
    habits = {
      ...HABITS,
      months: [...HABITS.months.slice(0, -1), { ...month('2026-11', 1000), rows: [row(key, 500, 'extra', label)] }],
      categories: [...HABITS.categories, { key, label, kind: 'extra', average: 100, recent: null, earlier: null, change: null, moved: null, payees: [] }],
    }
    renderPage(`/money-map?category=${key}`)
    expect(await screen.findByRole('region', { name: label })).toBeInTheDocument()
  })

  it.each([
    ['an unknown key', 'Nonsense'],
    ['a category with nothing in these months', 'Health'],
  ])('shows the normal view for %s', async (_, key) => {
    habits = { ...HABITS, categories: [...HABITS.categories, { key: 'Health', label: 'Health', kind: 'category', average: 0, recent: null, earlier: null, change: null, moved: null, payees: [] }] }
    renderPage(`/money-map?category=${key}`)
    expect(await screen.findByRole('region', { name: 'An average month' })).toBeInTheDocument()
    expect(region('Spending each month')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(column('June')).toHaveAccessibleName('June, ₹24,000')
  })

  it('opens a category whose key needs encoding', async () => {
    renderPage(`/money-map?category=${encodeURIComponent(FOOD)}`)
    expect(await screen.findByRole('region', { name: FOOD })).toBeInTheDocument()
  })

  it('lists each category with its average and change, repeats with the year, and where you go most', async () => {
    renderPage()
    const categories = await screen.findByRole('region', { name: 'Categories' })
    expect(within(categories).getByRole('button', { name: /^Food & Dining/ })).toHaveTextContent('₹2,667 more')
    expect(within(categories).getByRole('button', { name: /^Housing/ })).toHaveTextContent('About the same')
    expect(categories.querySelector('polyline')).not.toBeNull()
    const repeats = region('Repeats every month')
    expect(repeats).toHaveTextContent('₹2,40,000 a year')
    expect(repeats).toHaveTextContent('77% of an average month')
    expect(repeats).toHaveTextContent('Invested every month, not counted above')
    expect(repeats).toHaveTextContent('Index Fund')
    expect(region('Where you go most')).toHaveTextContent('Noodle House12 times')
  })

  it('keeps every number to itself with amounts hidden', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    renderPage()
    await screen.findByRole('region', { name: 'Categories' })
    const clone = document.body.cloneNode(true)
    clone.querySelectorAll('[data-privacy-mask]').forEach(el => el.remove())
    expect(clone.textContent).not.toMatch(/₹\s?\d|\d%/)
    for (const el of document.querySelectorAll('[aria-label]')) expect(el.getAttribute('aria-label')).not.toMatch(/₹/)
  })

  it('looks at one account when one is chosen', async () => {
    accounts = [{ id: 'a1', account_label: 'First' }, { id: 'a2', account_label: 'Second' }]
    localStorage.setItem('fc_account_id', 'a1')
    renderPage('/money-map/2026-10')
    await screen.findByRole('region', { name: 'October' })
    expect(asked('/insights')).toEqual(expect.arrayContaining(['/insights/habits?months=12&account_id=a1', '/insights?month=2026-10&account_id=a1']))
    expect(screen.getByRole('combobox', { name: 'Account' })).toHaveValue('a1')
    // A closed month's kept figures are of all accounts together, so one account reads live.
    expect(asked('/months/')).toEqual([])
  })

  it('offers Retry when it cannot load', async () => {
    mockApi.get.mockImplementation(path => (path.startsWith('/insights') ? Promise.reject(new Error('no')) : route(path)))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your money map.")
  })
})

describe('Money Map with two complete months', () => {
  beforeEach(() => {
    habits = {
      ...HABITS,
      months: [month('2026-09', 7000), month('2026-10', 9000), month('2026-11', 1000, 20000, 'partial')],
      categories: HABITS.categories.map(c => ({ ...c, recent: null, earlier: null, change: null, moved: null })),
      findings: [],
      enough: { complete: 2, compare: true, trends: false },
    }
  })

  it('compares the two months and draws no trend', async () => {
    renderPage()
    const categories = await screen.findByRole('region', { name: 'Categories' })
    expect(categories).toHaveTextContent('September and October side by side')
    expect(within(categories).getByRole('button', { name: /^Food & Dining/ })).toHaveTextContent(/₹7,000.*₹9,000.*₹2,000 more/)
    expect(categories.querySelector('polyline')).toBeNull()
    expect(screen.queryByRole('group', { name: 'What stands out' })).toBeNull()
  })
})

describe('Money Map with too little data', () => {
  beforeEach(() => {
    habits = {
      ...HABITS, months: [month('2026-10', 9000), month('2026-11', 1000, 20000, 'partial')], average: null,
      categories: [], findings: [], unusual: [], enough: { complete: 1, compare: false, trends: false },
    }
  })

  it('says what is coming and offers to add statements', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { level: 2, name: 'Your habits show up after three months' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Add statements' })).toHaveAttribute('href', '/add')
    expect(screen.getByRole('link', { name: 'See November' })).toHaveAttribute('href', '/month/2026-11')
    expect(region('What you will see here')).toHaveTextContent('What repeats')
    expect(screen.queryByRole('button', { name: '6 months' })).toBeNull()
  })

  it('still opens a month named in the address', async () => {
    renderPage('/money-map/2026-10')
    expect(await screen.findByRole('region', { name: 'October' })).toBeInTheDocument()
  })

  it('has a first step for an empty ledger too', async () => {
    habits = { ...habits, months: [], enough: { complete: 0, compare: false, trends: false } }
    renderPage()
    expect(await screen.findByRole('link', { name: 'Add statements' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /^See / })).toBeNull()
  })
})
