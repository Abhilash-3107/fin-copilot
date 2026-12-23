import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, within, fireEvent, act, waitFor , cleanup } from '@testing-library/react'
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
    { key: 'Housing', label: 'Housing', kind: 'category', average: 20000, recent: 20000, earlier: 20000, change: 0, moved: false, sustained: null, stood_out: null, payees: [{ label: 'Oak Rentals', keys: ['OAK'], count: 4, total: 80000 }] },
    { key: FOOD, label: FOOD, kind: 'category', average: 6000, recent: 6667, earlier: 4000, change: 2667, moved: true, sustained: true, stood_out: null, payees: [{ label: 'Noodle House', keys: ['NOODLE'], count: 12, total: 24000 }] },
  ],
  unusual: [
    { month: '2026-10', money_out: 29000, average: 26000, difference: 3000, rows: [{ key: FOOD, label: FOOD, kind: 'category', total: 9000, average: 6000, difference: 3000 }] },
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
  history: 8,
  compared: { recent: ['2026-07', '2026-09', '2026-10'], earlier: ['2026-06'] },
  accounts_changed: null,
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
  it('gives the title the focus when a month is opened from the year page', async () => {
    renderPage({ pathname: '/money-map/2026-10', state: { focusTitle: true } })
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus())
  })

  it('has one quiet link to the year page', async () => {
    renderPage()
    expect(await screen.findByRole('link', { name: 'Year' })).toHaveAttribute('href', '/money-map/year')
  })

  it('asks for 12 months, once, and words each finding from its numbers', async () => {
    renderPage()
    const findings = await screen.findByRole('group', { name: 'What stands out' })
    expect(within(findings).getAllByRole('button').map(b => b.textContent)).toEqual([
      'Food & Dining has gone up₹6,667 a month in July, September and October, up from ₹4,000',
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
    const table = await screen.findByRole('table', { name: 'Money in each month' })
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

  it('says what a payee was charged instead, in the month\'s panel, and masks it when hidden', async () => {
    insights = { ...INSIGHTS, recurring: [{ ...HABITS.recurring[0], charged_instead: { amount: 21000, date: '2026-10-05' } }, HABITS.recurring[1]] }
    renderPage('/money-map/2026-10')
    const panel = await screen.findByRole('region', { name: 'October' })
    const row = await within(panel).findByRole('link', { name: /Oak Rentals/ })
    expect(row).toHaveTextContent('Charged ₹21,000 on 5 Oct')
    cleanup()
    localStorage.setItem('fc_privacy_hidden', '1')
    renderPage('/money-map/2026-10')
    const hidden = await within(await screen.findByRole('region', { name: 'October' })).findByRole('link', { name: /Oak Rentals/ })
    expect(within(hidden).getByText('₹21,000')).toHaveAttribute('data-privacy-mask')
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
    expect(panel).toHaveTextContent('₹2,667 more a month in July, September and October than in June. Going back would free up about ₹32,000 a year.')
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

  it('draws the transfers row with the icon This month draws it with', async () => {
    habits = {
      ...HABITS,
      categories: [...HABITS.categories, { key: 'transfers', label: 'Transfers and cash', kind: 'extra', average: 100, recent: null, earlier: null, change: null, moved: null, payees: [] }],
    }
    renderPage()
    const button = await screen.findByRole('button', { name: /^Transfers and cash/ })
    expect(button.querySelector('svg')).toHaveClass('lucide-arrow-left-right')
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

  it('opens a category that only the month still running has in that month', async () => {
    habits = { ...HABITS, months: HABITS.months.map(m => (m.month === '2026-11' ? { ...m, rows: [...m.rows, row('Travel', 900)] } : m)) }
    renderPage('/money-map?category=Travel')
    await screen.findByRole('region', { name: 'November' })
    expect(at()).toBe('/money-map/2026-11?open=categories')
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

  it('keeps a name that may be cut whole in its title', async () => {
    renderPage()
    const repeats = await screen.findByRole('region', { name: 'Repeats every month' })
    expect(within(repeats).getByTitle(HABITS.recurring[0].name)).toHaveTextContent(HABITS.recurring[0].name)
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
      compared: { recent: ['2026-10'], earlier: ['2026-09'] },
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

  it('says no difference the server will not say', async () => {
    habits = { ...habits, categories: habits.categories.map(c => ({ ...c, unsaid: true })) }
    renderPage()
    const categories = await screen.findByRole('region', { name: 'Categories' })
    expect(within(categories).getByRole('button', { name: /^Food & Dining/ })).toHaveTextContent(/₹7,000.*₹9,000/)
    expect(categories).not.toHaveTextContent(/more|less|About the same/)
  })
})

describe('Money Map with too little data', () => {
  beforeEach(() => {
    habits = {
      ...HABITS, months: [month('2026-10', 9000), month('2026-11', 1000, 20000, 'partial')], average: null,
      categories: [], findings: [], unusual: [], enough: { complete: 1, compare: false, trends: false }, history: 2, compared: null,
    }
  })

  it('says what is coming and offers to add statements', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { level: 2, name: 'Your habits show up after four months' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Add statements' })).toHaveAttribute('href', '/add')
    expect(screen.getByRole('link', { name: 'See October' })).toHaveAttribute('href', '/money-map/2026-10')
    expect(region('What you will see here')).toHaveTextContent('What repeats')
    expect(screen.queryByRole('button', { name: '6 months' })).toBeNull()
  })

  it('still opens a month named in the address', async () => {
    renderPage('/money-map/2026-10')
    expect(await screen.findByRole('region', { name: 'October' })).toBeInTheDocument()
  })

  it('gives each category the figure of the only month there is', async () => {
    habits = { ...habits, months: [month('2026-10', 9000)], categories: HABITS.categories }
    renderPage('/money-map/2026-10')
    const categories = await screen.findByRole('region', { name: 'Categories' })
    expect(categories).toHaveTextContent('In October')
    expect(within(categories).getByRole('button', { name: /^Food & Dining/ })).toHaveTextContent('₹9,000')
    expect(within(categories).getByRole('button', { name: /^Housing/ })).toHaveTextContent('₹20,000')
  })

  it('opens a category linked from This month in the month it was spent, with "Where it went"', async () => {
    renderPage(`/money-map?category=${encodeURIComponent(FOOD)}`)
    await screen.findByRole('region', { name: 'November' })
    expect(at()).toBe('/money-map/2026-11?open=categories')
  })

  it('has a first step for an empty ledger too', async () => {
    habits = { ...habits, months: [], enough: { complete: 0, compare: false, trends: false } }
    renderPage()
    expect(await screen.findByRole('link', { name: 'Add statements' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /^See / })).toBeNull()
  })
})

const table = () => screen.getByRole('table', { name: 'Money in each month' })
const food = over => ({ ...HABITS, categories: [HABITS.categories[0], { ...HABITS.categories[1], ...over }] })
const panelOf = async name => screen.findByRole('region', { name })
const findingNamed = async text => within(await screen.findByRole('group', { name: 'What stands out' })).getByRole('button', { name: text })

describe('Money Map says only what holds', () => {
  it('claims nothing about going back for a category that fell', async () => {
    habits = food({ change: -2000, recent: 2000, sustained: true })
    renderPage(`/money-map?category=${encodeURIComponent(FOOD)}`)
    const panel = await panelOf(FOOD)
    expect(panel).toHaveTextContent('₹2,000 less a month in July, September and October than in June.')
    expect(panel).not.toHaveTextContent('free up')
  })

  it('says a change that did not last varies, and names the month that stood out', async () => {
    habits = food({ sustained: false, stood_out: { month: '2026-10', total: 9000 } })
    renderPage(`/money-map?category=${encodeURIComponent(FOOD)}`)
    const panel = await panelOf(FOOD)
    expect(panel).toHaveTextContent('This varies from month to month. Highest whole month: October, ₹9,000.')
    expect(panel).not.toHaveTextContent('free up')
    expect(panel).not.toHaveTextContent('more a month')
    expect(within(region('Categories')).getByRole('button', { name: /^Food & Dining/ })).toHaveTextContent('Varies')
  })

  it('with three whole months, sets the latest against the two before and says so', async () => {
    habits = { ...food({ sustained: null }), compared: { recent: ['2026-10'], earlier: ['2026-07', '2026-09'] } }
    renderPage(`/money-map?category=${encodeURIComponent(FOOD)}`)
    const panel = await panelOf(FOOD)
    expect(panel).toHaveTextContent('₹2,667 more in October than in an average month of July and September.')
    expect(panel).not.toHaveTextContent('free up')
    expect(region('Categories')).toHaveTextContent('Average month, and October against the average of July and September')
  })

  it('says why nothing is compared when the accounts differ', async () => {
    habits = { ...HABITS, compared: null, findings: [], accounts_changed: changed('2026-10', { added: [{ name: 'Account 9021', month: '2026-10' }], without: ['Savings'] }) }
    renderPage()
    expect(await screen.findByText('Changes are not shown yet. Account 9021 was added in October. Savings has no statement from October on.')).toBeInTheDocument()
    expect(region('Categories')).not.toHaveTextContent(/more|About the same/)
  })

  it('names no category when there is none to put the month down to', async () => {
    habits = { ...HABITS, findings: [{ ...HABITS.findings[1], rows: [] }] }
    renderPage()
    expect((await findingNamed(/above average/)).textContent).toBe('October was ₹3,000 above average')
  })

  it('does not list what was different about a normal month', async () => {
    habits = { ...HABITS, unusual: [{ ...HABITS.unusual[0], difference: 100 }] }
    renderPage('/money-map/2026-10')
    const panel = await panelOf('October')
    await within(panel).findByText('Where it went')
    expect(panel).toHaveTextContent('A normal month for you.')
    expect(panel).not.toHaveTextContent('What was different')
  })

  it('says which average a month is set against when the accounts changed', async () => {
    habits = { ...HABITS, unusual: [{ ...HABITS.unusual[0], average: 25000, difference: 4000 }] }
    renderPage('/money-map/2026-10')
    expect(await panelOf('October')).toHaveTextContent('₹4,000 more than an average month with the same accounts.')
  })

  it('does not speak of rows above where there are none', async () => {
    habits = { ...HABITS, unusual: [{ ...HABITS.unusual[0], rows: [row('paid_back', 3000, 'extra', 'Refunds and paybacks taken off the rows above')].map(r => ({ ...r, average: 0, difference: 3000 })) }] }
    renderPage('/money-map/2026-10')
    const panel = await panelOf('October')
    await within(panel).findByText('What was different')
    expect(panel).toHaveTextContent('Refunds and paybacks+₹3,000')
    expect(panel).not.toHaveTextContent('rows above')
  })

  it('says more went out than came in, not a figure below zero', async () => {
    habits = { ...HABITS, average: { ...HABITS.average, money_in: 0, not_spent: -26000, not_spent_share: null } }
    insights = { ...INSIGHTS, verdict: { ...INSIGHTS.verdict, money_in: 0 } }
    renderPage()
    const average = await panelOf('An average month')
    expect(average).not.toHaveTextContent('Not spent')
    expect(average).toHaveTextContent('No money came in.')
    fireEvent.click(column('October'))
    const october = await panelOf('October')
    await within(october).findByText('Where it went')
    expect(october).not.toHaveTextContent('Not spent')
    expect(october).toHaveTextContent('No money came in.')
  })

  it('writes a single visit one way', async () => {
    habits = { ...HABITS, frequent: [{ label: 'Chai', keys: ['CHAI'], count: 1, total: 30 }] }
    renderPage()
    expect(await panelOf('Where you go most')).toHaveTextContent('ChaiOnce')
  })

  it('says a month with more coming back than spent has no column to show', async () => {
    habits = { ...HABITS, months: HABITS.months.map(m => (m.month === '2026-09' ? { ...m, money_out: -500 } : m)) }
    renderPage()
    expect(await panelOf('Spending each month')).toHaveTextContent('More came back than was spent in September.')
  })

  it('draws no plot, and no line below zero, when nothing was spent in any month', async () => {
    habits = { ...HABITS, months: HABITS.months.map(m => ({ ...m, money_out: -500 })), average: { ...HABITS.average, money_out: -500 } }
    renderPage()
    const chart = await panelOf('Spending each month')
    expect(chart).toHaveTextContent('More came back than was spent in')
    expect(chart).not.toHaveTextContent('Dashed line')
    expect(chart.querySelector('[data-average]')).toBeNull()
    expect(within(chart).queryByRole('button', { name: /₹/ })).toBeNull()
    expect(within(chart).getByRole('table', { name: 'Money in each month' })).toBeInTheDocument()
  })
})

describe('Money Map says which months it means', () => {
  it('offers no 6 or 12 switch until there are more than six months', async () => {
    habits = { ...HABITS, history: 6 }
    renderPage()
    await screen.findByRole('region', { name: 'Categories' })
    expect(screen.queryByRole('button', { name: '6 months' })).toBeNull()
  })

  it('names the span, with the year of a month that is not of this one', async () => {
    vi.setSystemTime(new Date('2027-01-15T12:00:00'))
    renderPage()
    expect(await panelOf('Where you go most')).toHaveTextContent('June 2026 to November 2026')
    expect(screen.getByRole('button', { name: /^June 2026, ₹/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^November 2026, part of the month, ₹/ }))
    expect(await panelOf('November 2026')).toBeInTheDocument()
  })

  it('names the span in short within one year', async () => {
    renderPage()
    const places = await panelOf('Where you go most')
    expect(places).toHaveTextContent('June to November')
    expect(places).not.toHaveTextContent('In June')
    expect(region('An average month')).toHaveTextContent('Over 4 whole months, June to October')
  })

  it('says a month before the period shown is outside it', async () => {
    insights = { ...INSIGHTS, month: '2025-03' }
    renderPage('/money-map/2025-03')
    expect(await panelOf('March 2025')).toHaveTextContent('March 2025 is outside the period shown, June to November.')
  })

  it('names the account looked at, and that This month shows all of them', async () => {
    accounts = [{ id: 'a1', account_label: 'First' }, { id: 'a2', account_label: 'Second' }]
    localStorage.setItem('fc_account_id', 'a2')
    renderPage('/money-map/2026-10')
    const panel = await panelOf('October')
    await within(panel).findByText('Where it went')
    expect(panel).toHaveTextContent('Second only')
    expect(within(panel).getByRole('link', { name: 'See October, all accounts' })).toHaveAttribute('href', '/month/2026-10')
  })
})

describe('Money Map choices', () => {
  it('gives each part of a month a mark that it opens, and opens "Where it went" when asked to', async () => {
    renderPage('/money-map/2026-10?open=categories')
    const panel = await panelOf('October')
    await within(panel).findByText('Where it went')
    const parts = [...panel.querySelectorAll('details')]
    expect(parts.map(d => d.open)).toEqual([true, false, false, false])
    for (const part of parts) expect(part.querySelector('summary svg')).not.toBeNull()
  })

  it.each([
    [/has gone up/, FOOD],
    [/above average/, 'October'],
  ])('takes the focus to the evidence of %s, outlines the finding, and adds no history on a second press', async (name, evidence) => {
    renderPage()
    fireEvent.click(await findingNamed(name))
    const panel = await panelOf(evidence)
    await waitFor(() => expect(document.activeElement).toContainElement(panel))
    expect(await findingNamed(name)).toHaveAttribute('aria-current', 'true')
    act(() => document.activeElement.blur())
    fireEvent.click(await findingNamed(name))
    await waitFor(() => expect(document.activeElement).toContainElement(panel))
    act(() => goBack())
    expect(await panelOf('An average month')).toBeInTheDocument()
  })

  it('takes the focus to what repeats, and outlines that finding', async () => {
    renderPage()
    fireEvent.click(await findingNamed(/repeats every month/))
    expect(document.activeElement).toContainElement(screen.getByRole('heading', { name: 'Repeats every month' }))
    expect(await findingNamed(/repeats every month/)).toHaveAttribute('aria-current', 'true')
  })

  it('keeps what was not spent in each month in view for everyone who asks', async () => {
    renderPage()
    await screen.findByRole('region', { name: 'Spending each month' })
    expect(screen.queryByRole('table', { name: 'What came in and what was spent' })).toBeNull()
    fireEvent.click(screen.getByText('Show the figures'))
    const shown = await screen.findByRole('table', { name: 'What came in and what was spent' })
    expect(within(shown).getAllByRole('columnheader').map(h => h.textContent)).toEqual(['Month', 'Came in', 'Spent', 'Not spent', 'Invested'])
    expect(within(shown).getByRole('row', { name: /October/ })).toHaveTextContent('₹1,00,000₹29,000₹71,000₹5,000')
    expect(within(shown).getByRole('row', { name: /August/ })).toHaveTextContent('No statement')
    expect(table()).toBeInTheDocument()
  })

  it('draws no average of one month', async () => {
    habits = { ...HABITS, months: [month('2026-10', 9000), month('2026-11', 1000, 20000, 'partial')], enough: { complete: 1, compare: false, trends: false }, compared: null, history: 2, findings: [] }
    renderPage('/money-map/2026-10')
    await panelOf('October')
    expect(region('Spending each month')).not.toHaveTextContent('Dashed line')
    expect(document.querySelector('[data-average]')).toBeNull()
  })
})

const changed = (month, over) => ({ month, added: [], returned: [], without: [], missed: [], ...over })
const short = (name, from, through) => ({ name, from, through })
const partly = (name, ...accounts) => ({ ...month(name, 4000, 20000, 'partial'), short: accounts })
const withMonths = (...changes) => ({ ...HABITS, months: HABITS.months.map(m => changes.find(c => c.month === m.month) ?? m) })

describe('Money Map says why a month is left out', () => {
  const chart = async () => panelOf('Spending each month')

  it('names the account that does not reach the end, or the start, of a month', async () => {
    habits = withMonths(
      partly('2026-06', short('Account 9021', '2026-06-05', '2026-06-30')),
      partly('2026-10', short('Account 9021', '2026-10-01', '2026-10-04')),
    )
    renderPage()
    const panel = await chart()
    expect(panel).toHaveTextContent('June is left out: Account 9021 starts only 5 June.')
    expect(panel).toHaveTextContent('October is left out: Account 9021 reaches only 4 October.')
    expect(panel).toHaveTextContent('November is not over yet, so it is left out.')
  })

  it('names the latest of more than two such months and counts the others', async () => {
    const card = m => partly(m, short('Card', `${m}-01`, `${m}-20`))
    habits = withMonths(card('2026-06'), card('2026-07'), card('2026-09'), card('2026-10'))
    renderPage()
    const panel = await chart()
    expect(panel).toHaveTextContent('October is left out: Card reaches only 20 October. So are 3 other months.')
    expect(panel).not.toHaveTextContent('reaches only 20 June')
  })

  it('names every account that is short, and a hole in the middle', async () => {
    habits = withMonths(partly('2026-10', short('Card', '2026-10-01', '2026-10-04'), short('Savings', '2026-10-01', '2026-10-31')))
    renderPage()
    expect(await chart()).toHaveTextContent('October is left out: Card reaches only 4 October and Savings has days missing in October.')
  })
})

describe('Money Map with accounts that differ', () => {
  it('says months are left out while the others are still compared', async () => {
    habits = { ...HABITS, accounts_changed: changed('2026-09', { added: [{ name: 'Account 9021', month: '2026-07' }] }) }
    renderPage()
    expect(await screen.findByText('Some months have other accounts, so they are left out of the comparison. Account 9021 was added in July.')).toBeInTheDocument()
  })

  it('tells an account that is back, or missed months, from one added', async () => {
    habits = { ...HABITS, accounts_changed: changed('2026-09', { returned: ['Card'], missed: ['Savings'] }) }
    renderPage()
    expect(await screen.findByText(/Card has statements again from September\. Savings has no whole month from September on\./)).toBeInTheDocument()
  })

  it('names the months really compared when they do not follow on', async () => {
    habits = { ...HABITS, compared: { recent: ['2026-06', '2026-09', '2026-10'], earlier: ['2026-02', '2026-04'] } }
    renderPage()
    expect(await panelOf('Categories')).toHaveTextContent('June, September and October against February and April')
  })

  it('keeps the average and the trend lines when two months are compared out of a longer history', async () => {
    habits = {
      ...HABITS, compared: { recent: ['2026-10'], earlier: ['2026-09'] }, findings: [],
      categories: HABITS.categories.map(c => ({ ...c, recent: null, earlier: null, change: null, moved: null, sustained: null })),
    }
    renderPage()
    const categories = await panelOf('Categories')
    expect(categories).toHaveTextContent('Average month, and October against September')
    const food = within(categories).getByRole('button', { name: /^Food & Dining/ })
    expect(food).toHaveTextContent(/₹6,000.*₹2,000 more/)
    expect(categories.querySelector('polyline')).not.toBeNull()
  })

  it.each([
    ['the repeating charges are more than an average month spends', { average: { ...HABITS.average, money_out: 19000 } }],
    ['the accounts changed', { accounts_changed: changed('2026-09', { returned: ['Card'] }) }],
  ])('gives no share of an average month when %s', async (_, over) => {
    habits = { ...HABITS, ...over }
    renderPage()
    const repeats = await panelOf('Repeats every month')
    expect(repeats).toHaveTextContent('Spending only')
    expect(repeats).not.toHaveTextContent('of an average month')
  })
})

describe('Money Map first months', () => {
  it('promises what changed in the third month and habits in the fourth', async () => {
    habits = { ...HABITS, months: [month('2026-10', 9000)], enough: { complete: 1, compare: false, trends: false }, compared: null, history: 1, findings: [] }
    renderPage()
    await screen.findByRole('heading', { level: 2, name: 'Your habits show up after four months' })
    const steps = screen.getAllByRole('listitem').map(li => li.textContent)
    expect(steps).toEqual(expect.arrayContaining(['Second monthCompare the two', 'Third monthWhat changed', 'Fourth monthHabits']))
  })
})
