import { Fragment } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'
import { DevModeOn } from '../test/devMode.jsx'

// Hermetic mocks: no backend, no canvas (chart.js needs a real 2d context).
const { mockApi, mockRunAnnotationJob, refreshDemoData } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn() },
  mockRunAnnotationJob: vi.fn(),
  refreshDemoData: vi.fn(),
}))
vi.mock('../contexts/DemoDataContext.jsx', () => ({
  useDemoData: () => ({ sample: false, mixed: false, hosted: false, refresh: refreshDemoData }),
}))
vi.mock('../lib/api.js', () => ({
  api: mockApi,
  runAnnotationJob: mockRunAnnotationJob,
  pollAnnotationJob: vi.fn(),
  getActiveAnnotationJob: vi.fn().mockResolvedValue(null),
  ApiError: class ApiError extends Error {},
}))
// The stub must be referentially stable: the page keeps toast in its fetch
// effect deps, so a new function per render would refetch forever.
vi.mock('../contexts/ToastContext.jsx', () => {
  const noop = () => {}
  return {
    ToastProvider: ({ children }) => children,
    useToast: () => noop,
  }
})
// The mock keeps the options the page hands the chart, so a test can call the
// tooltip and axis callbacks that chart.js would run on a canvas.
const chart = vi.hoisted(() => ({ options: null }))
vi.mock('react-chartjs-2', () => ({
  Chart: ({ options }) => {
    chart.options = options
    return <div data-testid="balance-sparkline" />
  },
}))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { LedgerProvider } from '../contexts/LedgerContext.jsx'
import { PeriodProvider } from '../contexts/PeriodContext.jsx'
import { AnnotationJobProvider } from '../contexts/AnnotationJobContext.jsx'
import Dashboard from './Dashboard.jsx'

const SUMMARY = {
  month: '2026-05',
  prev_month: '2026-04',
  months: ['2026-04', '2026-05'],
  period: { month: '2026-05', start: '2026-05-01', end: '2026-05-31', covered_through: '2026-05-31', partial: false },
  comparison: { month: '2026-04', start: '2026-04-01', end: '2026-04-30' },
  verdict: {
    money_in: 89403, money_out: 50738, invested: 30000, kept: 8665,
    kept_rate: 0.0969, earned: 89403, other_in: 0,
    prev: {
      money_in: 57583, money_out: 26006, invested: 30000, kept: 1577,
      kept_rate: 0.0274, earned: 57583, other_in: 0,
    },
  },
  what_changed: [
    { category: 'Travel', delta: 11249, current: 14207, previous: 2958 },
  ],
  categories: [
    { category: 'Food & Dining', gross: 20500, net: 20500, offsets: 0, count: 40, prev_net: 16000, delta: 4500, subcategories: [] },
    { category: 'Travel', gross: 14207, net: 14207, offsets: 0, count: 6, prev_net: 2958, delta: 11249, subcategories: [] },
  ],
  breakdown: {
    total: 50738,
    extras: [
      { key: 'transfers', label: 'Transfers and cash', total: 7000, count: 2 },
      { key: 'paid_back', label: 'Refunds and paybacks taken off the rows above', total: 1031, count: null },
    ],
  },
  recurring_summary: { monthly_total: 26999, count: 2 },
  recurring: [
    { name: 'INDmoney', category: 'Investments', amount: 25000, months_seen: 6, months_span: 6, cadence: 'monthly', last_date: '2026-05-01', active: true },
    { name: 'Apple', category: 'Subscriptions', amount: 1999, months_seen: 4, months_span: 4, cadence: 'monthly', last_date: '2026-05-15', active: true },
    { name: 'LinkedIn', category: 'Subscriptions', amount: 499, months_seen: 3, months_span: 5, cadence: 'monthly', last_date: '2026-02-10', active: false },
    { name: 'BESCOM', category: 'Utilities', amount: 2260, months_seen: 3, months_span: 4, cadence: 'irregular', last_date: '2026-05-04', active: true },
  ],
  people: {
    items: [
      { id: 'p1', name: 'sanya', relationship: 'friend', sent: 19686, received: 23468, net: 3782, count: 20, last_date: '2026-05-20' },
    ],
    unmatched: { sent: 0, received: 0, count: 0 },
  },
  merchants: [],
  balance: {
    account: 'Kotak',
    series: [
      { date: '2026-04-30', balance: 71000 },
      { date: '2026-05-10', balance: 80000 },
      { date: '2026-05-20', balance: 85000 },
      { date: '2026-05-31', balance: 90770 },
    ],
  },
  unexplained: { count: 3, total: 620 },
  annotation: { total: 120, annotated: 117 },
}

// The same month before the pipeline has run: raw cash totals only.
const PENDING_SUMMARY = {
  ...SUMMARY,
  verdict: {
    ...SUMMARY.verdict,
    money_in: 89403, money_out: 80738, invested: 0, kept: 8665,
  },
  categories: [],
  recurring: [],
  what_changed: [],
  unexplained: { count: 120, total: 80738 },
  annotation: { total: 120, annotated: 0 },
}

const COUNTS = { unsorted: 5, guesses: 64, set_aside: 0, set_aside_unsorted: 0 }

function renderDashboard(dev = false) {
  const Mode = dev ? DevModeOn : Fragment
  render(
    <Mode><MemoryRouter>
      <PrivacyProvider>
        <LedgerProvider>
          <PeriodProvider>
            <AnnotationJobProvider>
              <Dashboard />
            </AnnotationJobProvider>
          </PeriodProvider>
        </LedgerProvider>
      </PrivacyProvider>
    </MemoryRouter></Mode>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  mockApi.get.mockImplementation(path => {
    if (path.startsWith('/insights')) return Promise.resolve(SUMMARY)
    if (path === '/annotations/review-queue/counts') return Promise.resolve(COUNTS)
    if (path === '/statements') return Promise.resolve([])
    return Promise.resolve([])
  })
})

describe('Dashboard', () => {
  it('names the page: one h1, and the tab says Dashboard', async () => {
    renderDashboard()
    await screen.findByText('Needs your attention')
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(screen.getByRole('heading', { level: 1, name: 'Your money at a glance' })).toBeInTheDocument()
    expect(document.title).toBe('Dashboard - Finance Copilot')
  })

  it('gives each block a heading a screen reader can jump to', async () => {
    renderDashboard()
    await screen.findByText('Needs your attention')
    const names = screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)
    expect(names).toEqual(expect.arrayContaining([
      'Needs your attention', 'Balance over time', 'Spoken for each month', "Where May's money went", 'Where your help matters most',
    ]))
  })

  it('draws the balance as one image that says where it went', async () => {
    renderDashboard()
    await screen.findByText('Balance over time')
    expect(screen.getByRole('img', { name: /^Balance in Kotak went from ₹/ })).toBeInTheDocument()
  })

  it('renders the verdict sentence and server-computed tiles', async () => {
    renderDashboard()
    // The hero's "kept" is the Kept tile's figure (In - Out - Invested), with
    // what was invested said beside it.
    expect(
      await screen.findByText((_, el) => (
        el.tagName === 'P'
        && /In May, you kept ₹8,665 - 10% of what came in, and invested ₹30,000\./.test(el.textContent)
      ))
    ).toBeInTheDocument()
    expect(screen.getAllByText('₹8,665').length).toBeGreaterThan(1) // hero and tile agree
    // Tiles show the insights verdict, not client-side sums.
    expect(screen.getAllByText('₹50,738').length).toBeGreaterThan(0)
    expect(screen.getAllByText('₹89,403').length).toBeGreaterThan(0)
  })

  it('shows invested and kept tiles without arithmetic explainers', async () => {
    renderDashboard()
    await screen.findByText('Invested')
    // The dashboard tiles stay clean: no "not part of Out" or other explainer.
    expect(screen.queryByText('not part of Out')).not.toBeInTheDocument()
    expect(screen.queryByText(/went into investments/)).not.toBeInTheDocument()
    expect(screen.queryByText(/earlier months/)).not.toBeInTheDocument()
  })

  it('says which account the balance chart draws', async () => {
    renderDashboard()
    expect(await screen.findByText('Balance over time')).toBeInTheDocument()
    expect(screen.getByText('Kotak', { selector: 'span' })).toBeInTheDocument()
  })

  it('says which account has no balance in the month, rather than asking for statements', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) {
        return Promise.resolve({
          ...SUMMARY,
          balance: { account: 'Salary account', series: [{ date: '2026-04-10', balance: 71000 }, { date: '2026-04-30', balance: 72000 }] },
        })
      }
      return Promise.resolve([])
    })
    renderDashboard()
    expect(await screen.findByText('No balance for Salary account in May 2026')).toBeInTheDocument()
    expect(screen.queryByText(/appears once statements are imported/)).not.toBeInTheDocument()
  })

  it('says so when the month holds a single balance reading, too few to draw', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) {
        return Promise.resolve({ ...SUMMARY, balance: { account: 'Kotak', series: [{ date: '2026-05-10', balance: 80000 }] } })
      }
      return Promise.resolve([])
    })
    renderDashboard()
    expect(await screen.findByText('Only one balance reading for Kotak in May 2026')).toBeInTheDocument()
  })

  it('says the statements have no running balance rather than that nothing is imported', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) {
        return Promise.resolve({ ...SUMMARY, balance: { account: null, series: [], no_balances: true } })
      }
      return Promise.resolve([])
    })
    renderDashboard()
    expect(await screen.findByText('These statements have no running balance to chart.')).toBeInTheDocument()
    expect(screen.queryByText(/appears once statements/)).not.toBeInTheDocument()
  })

  it('keeps the import message for a ledger with no balance history at all', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) {
        return Promise.resolve({ ...SUMMARY, balance: { account: null, series: [] } })
      }
      return Promise.resolve([])
    })
    renderDashboard()
    expect(await screen.findByText('Balance history appears once statements are imported')).toBeInTheDocument()
  })

  it('shows a month-scoped balance-over-time chart with no headline number', async () => {
    renderDashboard()
    // The month-anchored chart renders (two+ points inside May), titled like
    // Money Map. The old month-end balance headline and delta are gone.
    expect(await screen.findByText('Balance over time')).toBeInTheDocument()
    expect(screen.getByTestId('balance-sparkline')).toBeInTheDocument()
    // The chart's own table lists every reading; no figure stands outside it as a headline.
    expect(screen.queryAllByText('₹90,770').filter(el => !el.closest('table'))).toHaveLength(0)
    expect(screen.queryByText(/vs end of April/)).not.toBeInTheDocument()
  })

  it('ranks the attention items with the unsorted row first', async () => {
    renderDashboard()
    // One figure per fact: this month's unsorted count and money in one row,
    // the guesses to check (every month) in their own.
    const review = await screen.findByRole('link', { name: /3 payments in May aren't sorted yet \(\s*₹620\s*\)/ })
    expect(review).toHaveAttribute('href', '/review')
    expect(screen.getAllByRole('link', { name: /Sort them/ })).toHaveLength(1)
    expect(screen.getByRole('link', { name: /64 guesses to check, across all months/ })).toHaveAttribute('href', '/review')
    // Data is from May but "today" is later, so the freshness nudge fires.
    expect(screen.getByRole('link', { name: /newest statement is May/ })).toHaveAttribute('href', '/upload')
    // Travel is 4.8x April: the spike item deep-links into filtered transactions.
    expect(screen.getByRole('link', { name: /Travel ran ₹11,249 above April/ }))
      .toHaveAttribute('href', '/transactions?category=Travel&month=2026-05')
    // Per-person balances live on Money Map and People, not in the attention list.
    expect(screen.queryByText(/Between you and/)).not.toBeInTheDocument()
  })

  it('says one payment in the singular and never downloads the queue to count it', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve({ ...SUMMARY, unexplained: { count: 1, total: 450 } })
      if (path === '/annotations/review-queue/counts') return Promise.resolve({ ...COUNTS, guesses: 1 })
      return Promise.resolve([])
    })
    renderDashboard()
    expect(await screen.findByRole('link', { name: /1 payment in May isn't sorted yet \(\s*₹450\s*\)/ })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /1 guess to check, across all months/ })).toBeInTheDocument()
    expect(mockApi.get.mock.calls.some(([p]) => p === '/annotations/review-queue')).toBe(false)
  })

  it('shows no guesses row when none are waiting', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve(SUMMARY)
      if (path === '/annotations/review-queue/counts') return Promise.resolve({ ...COUNTS, guesses: 0 })
      return Promise.resolve([])
    })
    renderDashboard()
    await screen.findByRole('link', { name: /3 payments in May aren't sorted yet/ })
    // The rest of the page keeps loading after the attention list: wait for it, so no
    // update lands after the test (an act warning) and the absence is judged on a settled page.
    await screen.findByText('Balance over time')
    expect(screen.queryByText(/to check/)).not.toBeInTheDocument()
  })

  it('shows all-caught-up when nothing needs attention', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) {
        return Promise.resolve({
          ...SUMMARY,
          months: ['2026-04', dayjsNowMinusOne()],
          what_changed: [],
          unexplained: { count: 0, total: 0 },
          people: { items: [], unmatched: { sent: 0, received: 0, count: 0 } },
        })
      }
      if (path === '/annotations/review-queue/counts') return Promise.resolve({ unsorted: 0, guesses: 0, set_aside: 0, set_aside_unsorted: 0 })
      return Promise.resolve([])
    })
    renderDashboard()
    expect(await screen.findByText(/All caught up/)).toBeInTheDocument()
  })

  it('lists only active monthly commitments with their total', async () => {
    renderDashboard()
    expect(await screen.findByText('INDmoney')).toBeInTheDocument()
    expect(screen.getByText('Apple')).toBeInTheDocument()
    expect(screen.queryByText('LinkedIn')).not.toBeInTheDocument() // stopped
    expect(screen.getByText('₹26,999')).toBeInTheDocument() // total excludes the lapsed one
    expect(screen.getByText(/around the 15th/)).toBeInTheDocument()
  })

  it('gives the balance card\'s Money Map link a 44px hit area on a touch screen', async () => {
    renderDashboard()
    await screen.findByText('Balance over time')
    const link = screen.getAllByRole('link', { name: 'Money Map' }).find(l => l.closest('section')?.textContent.includes('Balance over time'))
    expect(link).toHaveClass('pointer-coarse:min-h-11', 'pointer-coarse:inline-flex')
  })

  it('hands off to Money Map from the spending glance', async () => {
    renderDashboard()
    const cat = await screen.findByRole('link', { name: /Food & Dining/ })
    expect(cat).toHaveAttribute('href', '/transactions?category=Food+%26+Dining&month=2026-05')
    expect(screen.getByRole('link', { name: /full picture on Money Map/ })).toHaveAttribute('href', '/insights')
  })

  it('shows the onboarding welcome when there is no data at all', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve({ months: [], month: null })
      return Promise.resolve([])
    })
    renderDashboard()
    expect(await screen.findByRole('link', { name: /Add your first statement/ })).toHaveAttribute('href', '/upload')
  })

  it('tells the banner when it loads the demo, and says how to remove it', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve({ months: [], month: null })
      return Promise.resolve([])
    })
    mockApi.post.mockResolvedValue({ transactions: 195, months: 4 })
    renderDashboard()
    expect(await screen.findByText(/remove it\s+anytime from the banner or Settings/)).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Load demo data' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/data/demo'))
    await waitFor(() => expect(refreshDemoData).toHaveBeenCalled())
  })

  it('holds back insights until the month has been annotated', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve(PENDING_SUMMARY)
      return Promise.resolve([])
    })
    renderDashboard()
    expect(await screen.findByText(/120 payments from May are in/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Sort payments/ })).toBeInTheDocument()
    // Only the honest cash totals show: raw In and Out, nothing derived.
    expect(screen.getByText('In')).toBeInTheDocument()
    expect(screen.getByText('₹80,738')).toBeInTheDocument()
    expect(screen.queryByText('Invested')).not.toBeInTheDocument()
    expect(screen.queryByText('Kept')).not.toBeInTheDocument()
    expect(screen.queryByText(/In May, you kept/)).not.toBeInTheDocument()
    expect(screen.queryByText('Needs your attention')).not.toBeInTheDocument()
    expect(screen.queryByText('Balance over time')).not.toBeInTheDocument()
    expect(screen.queryByText('Spoken for each month')).not.toBeInTheDocument()
    expect(screen.queryByText(/money went/)).not.toBeInTheDocument()
  })

  it('sorting flips the page from cash totals to the full dashboard', async () => {
    let insights = PENDING_SUMMARY
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve(insights)
      if (path === '/annotations/review-queue/counts') return Promise.resolve({ unsorted: 0, guesses: 0, set_aside: 0, set_aside_unsorted: 0 })
      return Promise.resolve([])
    })
    mockRunAnnotationJob.mockImplementation(async () => {
      insights = SUMMARY
      return { rule_matched: 40, rag_direct_annotated: 60, llm_annotated: 20 }
    })
    renderDashboard()
    fireEvent.click(await screen.findByRole('button', { name: /Sort payments/ }))
    // The job sweeps everything pending, not one statement.
    expect(mockRunAnnotationJob).toHaveBeenCalledWith({}, expect.any(Function))
    // Nothing-to-everything: the verdict hero appears after the refetch.
    expect(
      await screen.findByText((_, el) => el.tagName === 'P' && /In May, you kept/.test(el.textContent))
    ).toBeInTheDocument()
    expect(screen.getByText('Invested')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Sort payments/ })).not.toBeInTheDocument()
  })

  it('sorting also refreshes the counts, so the guesses row is not left at what it was', async () => {
    let insights = PENDING_SUMMARY
    let counts = { unsorted: 0, guesses: 0, set_aside: 0, set_aside_unsorted: 0 }
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve(insights)
      if (path === '/annotations/review-queue/counts') return Promise.resolve(counts)
      return Promise.resolve([])
    })
    mockRunAnnotationJob.mockImplementation(async () => {
      insights = SUMMARY
      counts = COUNTS
      return { rule_matched: 40, rag_direct_annotated: 60, llm_annotated: 20 }
    })
    renderDashboard()
    fireEvent.click(await screen.findByRole('button', { name: /Sort payments/ }))
    expect(await screen.findByRole('link', { name: /64 guesses to check/ })).toBeInTheDocument()
  })

  it('loading the demo refreshes the counts and the accuracy block too', async () => {
    let loaded = false
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve(loaded ? SUMMARY : { months: [], month: null })
      if (path === '/annotations/review-queue/counts') return Promise.resolve(loaded ? COUNTS : { unsorted: 0, guesses: 0, set_aside: 0, set_aside_unsorted: 0 })
      return Promise.resolve([])
    })
    mockApi.post.mockImplementation(async () => { loaded = true; return { transactions: 195, months: 4 } })
    renderDashboard()
    fireEvent.click(await screen.findByRole('button', { name: 'Load demo data' }))
    expect(await screen.findByRole('link', { name: /64 guesses to check/ })).toBeInTheDocument()
  })

  it('stays in the setup stage when sorting fails', async () => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve(PENDING_SUMMARY)
      return Promise.resolve([])
    })
    mockRunAnnotationJob.mockRejectedValue(new Error('LLM unreachable'))
    renderDashboard()
    fireEvent.click(await screen.findByRole('button', { name: /Sort payments/ }))
    expect(await screen.findByRole('button', { name: /Sort payments/ })).toBeEnabled()
  })

  it('waits while another job holds the slot (e.g. re-attached after a reload)', async () => {
    const { getActiveAnnotationJob, pollAnnotationJob } = await import('../lib/api.js')
    getActiveAnnotationJob.mockResolvedValueOnce({ id: 're', status: 'running', kind: 'reembed' })
    pollAnnotationJob.mockReturnValueOnce(new Promise(() => {}))
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve(PENDING_SUMMARY)
      return Promise.resolve([])
    })
    renderDashboard()
    const sorting = await screen.findByRole('button', { name: /Sorting/ })
    expect(sorting).toHaveAttribute('aria-busy', 'true')
    fireEvent.click(sorting)
    expect(mockRunAnnotationJob).not.toHaveBeenCalled()
  })

  describe('one definition of Kept', () => {
    const text = re => screen.findByText((_, el) => el.tagName === 'P' && re.test(el.textContent))

    it('omits the invested clause when nothing was invested', async () => {
      mockApi.get.mockImplementation(path => (
        path.startsWith('/insights')
          ? Promise.resolve({
            ...SUMMARY,
            verdict: { ...SUMMARY.verdict, invested: 0, kept: 38665, kept_rate: 0.4325 },
          })
          : Promise.resolve([])
      ))
      renderDashboard()
      expect(await text(/In May, you kept ₹38,665 - 43% of what came in\.$/)).toBeInTheDocument()
    })

    describe.each([
      ['shown', false, 0.4325, '43%', 'text-positive'],
      ['hidden', true, 0.0969, '10%', 'text-warning'],
    ])('the kept rate colour with amounts %s', (_, hide, rate, label, tone) => {
      it('follows how healthy the rate is', async () => {
        if (hide) localStorage.setItem('fc_privacy_hidden', '1')
        mockApi.get.mockImplementation(path => (
          path.startsWith('/insights')
            ? Promise.resolve({ ...SUMMARY, verdict: { ...SUMMARY.verdict, invested: 0, kept: 38665, kept_rate: rate } })
            : Promise.resolve([])
        ))
        renderDashboard()
        await text(/you kept/)
        expect(screen.getByText(label).closest('span.font-bold')).toHaveClass(tone)
      })
    })

    it('says "spent more than came in" when kept is negative', async () => {
      mockApi.get.mockImplementation(path => (
        path.startsWith('/insights')
          ? Promise.resolve({
            ...SUMMARY,
            verdict: { ...SUMMARY.verdict, money_in: 40000, money_out: 55000, invested: 0, kept: -15000, kept_rate: -0.375 },
          })
          : Promise.resolve([])
      ))
      renderDashboard()
      expect(await text(/In May, you spent ₹15,000 more than came in\.$/)).toBeInTheDocument()
      expect(screen.queryByText(/you kept/)).not.toBeInTheDocument()
    })
  })

  describe('a month in progress', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-11-15T12:00:00'))
    })
    afterEach(() => vi.useRealTimers())

    const PARTIAL = {
      ...SUMMARY,
      month: '2026-11',
      prev_month: '2026-10',
      period: { month: '2026-11', start: '2026-11-01', end: '2026-11-30', covered_through: '2026-11-15', partial: true },
      comparison: { month: '2026-10', start: '2026-10-01', end: '2026-10-15' },
    }

    it('labels the month as in progress and compares the same days', async () => {
      mockApi.get.mockImplementation(path => (
        path.startsWith('/insights') ? Promise.resolve(PARTIAL) : Promise.resolve([])
      ))
      renderDashboard()
      expect(await screen.findByText('1-15 Nov, in progress')).toBeInTheDocument()
      expect(screen.getByText((_, el) => el.tagName === 'P' && /^In November so far, you kept/.test(el.textContent)))
        .toBeInTheDocument()
      // Every tile names the comparison window (Invested is unchanged: "same as").
      expect(screen.getAllByText(/vs 1-15 Oct/).length).toBe(3)
      expect(screen.getByText('same as 1-15 Oct')).toBeInTheDocument()
      expect(screen.queryByText(/last month/)).not.toBeInTheDocument()
      expect(screen.getByRole('link', { name: /Travel ran ₹11,249 above 1-15 Oct/ })).toBeInTheDocument()
    })

    it('says no "in progress" once the month has ended, keeping the covered days', async () => {
      vi.setSystemTime(new Date('2026-12-02T12:00:00'))
      mockApi.get.mockImplementation(path => (
        path.startsWith('/insights')
          ? Promise.resolve({
            ...PARTIAL,
            period: { ...PARTIAL.period, covered_through: '2026-11-28' },
            comparison: { month: '2026-10', start: '2026-10-01', end: '2026-10-28' },
          })
          : Promise.resolve([])
      ))
      renderDashboard()
      expect(await screen.findByText('1-28 Nov')).toBeInTheDocument()
      expect(screen.getByText((_, el) => el.tagName === 'P' && /^In November, you kept/.test(el.textContent)))
        .toBeInTheDocument()
      expect(screen.getAllByText(/vs 1-28 Oct/).length).toBe(3)
      expect(screen.queryByText(/in progress|so far/)).not.toBeInTheDocument()
    })

    it('shows no delta at all when there is nothing to compare with', async () => {
      mockApi.get.mockImplementation(path => (
        path.startsWith('/insights')
          ? Promise.resolve({
            ...PARTIAL,
            comparison: null,
            verdict: { ...PARTIAL.verdict, prev: null },
            what_changed: [],
          })
          : Promise.resolve([])
      ))
      renderDashboard()
      await screen.findByText('Kept')
      expect(screen.queryByText(/ vs /)).not.toBeInTheDocument()
      expect(screen.queryByText(/same as/)).not.toBeInTheDocument()
      expect(screen.queryByText(/▲|▼/)).not.toBeInTheDocument()
    })

    it('says why there is no comparison, naming each account', async () => {
      mockApi.get.mockImplementation(path => (
        path.startsWith('/insights')
          ? Promise.resolve({
            ...PARTIAL,
            comparison: null,
            comparison_note: [
              { account_label: 'SBI savings', reason: 'has no statement for 1-20 Oct' },
              { account_label: 'HDFC', reason: 'was added in November' },
            ],
            verdict: { ...PARTIAL.verdict, prev: null },
            what_changed: [],
          })
          : Promise.resolve([])
      ))
      renderDashboard()
      expect(await screen.findByText('No comparison with October: SBI savings has no statement for 1-20 Oct; HDFC was added in November.')).toBeInTheDocument()
      expect(screen.queryByText(/▲|▼/)).not.toBeInTheDocument()
      // No comparison, no spike alert either.
      expect(screen.queryByText(/ran .* above/)).not.toBeInTheDocument()
    })

    it('names a complete month by its month', async () => {
      renderDashboard()
      await screen.findByText('Kept')
      expect(screen.getAllByText(/vs April/).length).toBe(3)
      expect(screen.getByText('same as April')).toBeInTheDocument()
      expect(screen.queryByText(/in progress/)).not.toBeInTheDocument()
    })
  })

  it('words the In tile note like Money Map and hides its amount in privacy mode', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    mockApi.get.mockImplementation(path => (
      path.startsWith('/insights')
        ? Promise.resolve({ ...SUMMARY, verdict: { ...SUMMARY.verdict, other_in: 750 } })
        : Promise.resolve([])
    ))
    renderDashboard()
    const note = await screen.findByText(/in refunds and paybacks/)
    expect(note).toHaveTextContent('incl ₹750Amount hidden in refunds and paybacks')
    expect(note.querySelector('[data-privacy-mask]')).toHaveTextContent('₹750')
  })

  it('words unsorted money in on the In tile apart from refunds, and hides it in privacy mode', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    mockApi.get.mockImplementation(path => (
      path.startsWith('/insights')
        ? Promise.resolve({ ...SUMMARY, verdict: { ...SUMMARY.verdict, other_in: 0, unsorted_in: 7000 } })
        : Promise.resolve([])
    ))
    renderDashboard()
    const note = await screen.findByText(/not sorted yet/)
    expect(note).toHaveTextContent('incl ₹7,000Amount hidden not sorted yet')
    expect(note.querySelector('[data-privacy-mask]')).toHaveTextContent('₹7,000')
    expect(screen.queryByText(/refunds and paybacks/)).not.toBeInTheDocument()
  })

  // Sum every rupee figure inside the given rows (the Indian grouping has commas only).
  const rupees = el => Number(el.textContent.match(/₹([\d,]+)/)[1].replace(/,/g, ''))

  it('spending glance closes on Out: top rows plus "and N more" add up', async () => {
    mockApi.get.mockImplementation(path => (
      path.startsWith('/insights')
        ? Promise.resolve({
          ...SUMMARY,
          verdict: { ...SUMMARY.verdict, money_out: 48031 },
          breakdown: { ...SUMMARY.breakdown, total: 48031 },
          categories: [
            { category: 'Food & Dining', gross: 20000, net: 20000, offsets: 0, count: 4, prev_net: 1, delta: 1, subcategories: [] },
            { category: 'Travel', gross: 15000, net: 15000, offsets: 0, count: 2, prev_net: 1, delta: 1, subcategories: [] },
            { category: 'Shopping', gross: 5000, net: 4000, offsets: 1000, count: 2, prev_net: 1, delta: 1, subcategories: [] },
            { category: 'Health', gross: 800, net: 800, offsets: 0, count: 1, prev_net: 1, delta: 1, subcategories: [] },
            { category: 'Uncategorized', gross: 200, net: 200, offsets: 0, count: 1, prev_net: 1, delta: 1, subcategories: [] },
          ],
        })
        : Promise.resolve([])
    ))
    renderDashboard()
    const card = await screen.findByRole('region', { name: /money went/ })
    const rows = within(card).getAllByRole('listitem')
    expect(rows).toHaveLength(4)
    expect(rows[3]).toHaveTextContent('and 4 more')
    expect(rows.map(rupees).reduce((a, b) => a + b, 0)).toBe(48031)
  })

  it('committed header equals the rows listed under it', async () => {
    mockApi.get.mockImplementation(path => (
      path.startsWith('/insights')
        ? Promise.resolve({
          ...SUMMARY,
          recurring_summary: { monthly_total: 40, count: 7 },
          recurring: Array.from({ length: 7 }, (_, i) => ({
            name: `Sub ${i}`, category: 'Subscriptions', amount: i === 6 ? 10 : 5, months_seen: 4, months_span: 4,
            cadence: 'monthly', last_date: '2026-05-05', active: true,
          })),
        })
        : Promise.resolve([])
    ))
    renderDashboard()
    const card = await screen.findByRole('region', { name: 'Spoken for each month' })
    const title = within(card).getByRole('heading', { name: 'Spoken for each month' })
    const rows = within(card).getAllByRole('listitem')
    expect(rows).toHaveLength(6) // five rows plus "and 2 more"
    expect(rows[5]).toHaveTextContent('and 2 more')
    expect(rupees(title.parentElement)).toBe(40)
    expect(rows.map(rupees).reduce((a, b) => a + b, 0)).toBe(40)
  })

  it('lists only active monthly items in the committed card', async () => {
    renderDashboard()
    await screen.findByText('INDmoney')
    expect(screen.queryByText('BESCOM')).not.toBeInTheDocument() // irregular
    expect(screen.queryByText('LinkedIn')).not.toBeInTheDocument() // stopped
  })

  it('offers no All time on a month screen and shows the month it honours', async () => {
    localStorage.setItem('fc_period_month', 'all')
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve(SUMMARY)
      if (path === '/statements') {
        return Promise.resolve([
          { id: 's5', bank_name: 'kotak', statement_month: '2026-05', uploaded_at: '2026-06-01' },
          { id: 's4', bank_name: 'kotak', statement_month: '2026-04', uploaded_at: '2026-05-01' },
        ])
      }
      return Promise.resolve([])
    })
    renderDashboard()
    await screen.findByText('Kept')
    const picker = screen.getByRole('combobox', { name: 'Period' })
    expect(within(picker).queryByRole('option', { name: 'All time' })).not.toBeInTheDocument()
    await waitFor(() => expect(picker).toHaveValue('2026-05'))
    // The server picks its latest month; no unhonoured month is requested.
    expect(mockApi.get).toHaveBeenCalledWith('/insights')
  })

  it('shows the month the server returned even when statements name a later one', async () => {
    localStorage.setItem('fc_period_month', 'all')
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve(SUMMARY)
      if (path === '/statements') {
        return Promise.resolve([
          { id: 's6', bank_name: 'kotak', statement_month: '2026-06', uploaded_at: '2026-06-30' },
          { id: 's5', bank_name: 'kotak', statement_month: '2026-05', uploaded_at: '2026-06-01' },
        ])
      }
      return Promise.resolve([])
    })
    renderDashboard()
    await screen.findByText('Kept')
    const picker = screen.getByRole('combobox', { name: 'Period' })
    await waitFor(() => expect(picker).toHaveValue('2026-05'))
    expect(within(picker).queryByRole('option', { name: 'Jun 2026' })).not.toBeInTheDocument()
  })

  it('requests the shared period month from the server', async () => {
    localStorage.setItem('fc_period_month', '2026-04')
    renderDashboard()
    await screen.findByText('Kept')
    expect(mockApi.get).toHaveBeenCalledWith('/insights?month=2026-04')
  })
})

// The freshness nudge compares against the previous calendar month, so the
// "quiet" fixture must claim data through then to keep the test time-stable.
function dayjsNowMinusOne() {
  const d = new Date()
  d.setMonth(d.getMonth() - 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

describe('privacy mode', () => {
  it('blurs the money percentage with the amounts', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    renderDashboard()
    await screen.findByText('Needs your attention')
    const rate = screen.getAllByText('10%')[0]
    expect(rate).toHaveClass('blur-[5px]')
    expect(rate).toHaveAttribute('aria-hidden', 'true')
  })

  it('keeps the balance chart tooltip and ticks free of amounts', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    renderDashboard()
    await screen.findByTestId('balance-sparkline')
    const { tooltip, } = chart.options.plugins
    expect(tooltip.callbacks.label({ raw: 71000 })).not.toMatch(/\d/)
    expect(chart.options.scales.y.ticks.callback(71000)).not.toMatch(/\d/)
  })

  it('shows both when amounts are shown', async () => {
    renderDashboard()
    await screen.findByTestId('balance-sparkline')
    expect(chart.options.plugins.tooltip.callbacks.label({ raw: 71000 })).toBe('₹71,000')
    expect(chart.options.scales.y.ticks.callback(71000)).toBe('₹71k')
  })
})

describe('Dashboard help card', () => {
  it('speaks of answers, not corrections or sample sizes', async () => {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/annotations/accuracy'
        ? Promise.resolve([{ category: 'Food', accuracy: 0.4, confirmed: 2, changed: 3, reviewed: 5 }])
        : base(path)
    ))
    renderDashboard()
    expect(await screen.findByText('5 answers')).toBeInTheDocument()
    expect(screen.queryByText(/n=5/)).not.toBeInTheDocument()
    // How often a guess was kept is the pipeline's measure: not shown with dev mode off.
    expect(screen.queryByText('40%')).not.toBeInTheDocument()
  })

  it('shows how often a guess was kept in dev mode', async () => {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/annotations/accuracy'
        ? Promise.resolve([{ category: 'Food', accuracy: 0.4, confirmed: 2, changed: 3, reviewed: 5 }])
        : base(path)
    ))
    renderDashboard(true)
    expect(await screen.findByText('40%')).toBeInTheDocument()
  })

  it('invites you to answer a few in Teach Me when there is little to go on', async () => {
    renderDashboard()
    expect(await screen.findByText(/Answer a few in Teach Me/)).toBeInTheDocument()
    expect(screen.queryByText(/corrections|Verify|shakiest/)).not.toBeInTheDocument()
  })
})

describe('Dashboard when the API fails', () => {
  const failOn = (prefix, fixed) => {
    let failing = true
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => {
      if (failing && path.startsWith(prefix)) return Promise.reject(new TypeError('Failed to fetch'))
      return base(path)
    })
    return () => { failing = false; fixed?.() }
  }

  it('says the page could not load, never "Welcome", and recovers on Retry', async () => {
    const heal = failOn('/insights')
    renderDashboard()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load your dashboard.")
    expect(screen.queryByText(/Welcome!/)).not.toBeInTheDocument()
    expect(screen.queryByText('Where your help matters most')).not.toBeInTheDocument()
    heal()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Balance over time')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('one Retry on the page-level failure brings every block back', async () => {
    let failing = true
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      failing && path !== '/statements' ? Promise.reject(new TypeError('Failed to fetch')) : base(path)
    ))
    renderDashboard()
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your dashboard.")
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('link', { name: /64 guesses to check/ })).toBeInTheDocument()
    expect(screen.getByText(/Not enough answers yet/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows a failed accuracy block in its own place while the rest stays', async () => {
    const heal = failOn('/annotations/accuracy')
    renderDashboard()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load the accuracy figures.")
    expect(screen.getByText('Balance over time')).toBeInTheDocument()
    expect(screen.queryByText(/Not enough answers yet/)).not.toBeInTheDocument()
    heal()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/Not enough answers yet/)).toBeInTheDocument()
  })

  it('says so when the count of guesses waiting could not load', async () => {
    const heal = failOn('/annotations/review-queue/counts')
    renderDashboard()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load the guesses waiting in Teach Me.")
    heal()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('link', { name: /64 guesses to check/ })).toBeInTheDocument()
  })
})

describe('Dashboard with two accounts', () => {
  const ACCOUNTS = [
    { id: 'acc_k', account_label: 'Kotak savings', statement_count: 4 },
    { id: 'acc_s', account_label: 'SBI savings', statement_count: 3 },
  ]
  const serve = (summary = SUMMARY) => {
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/insights')) return Promise.resolve(summary)
      if (path === '/annotations/review-queue/counts') return Promise.resolve(COUNTS)
      if (path === '/accounts') return Promise.resolve(ACCOUNTS)
      if (path === '/transactions/months') return Promise.resolve({ months: ['2026-04', '2026-05'] })
      return Promise.resolve([])
    })
  }
  const insightsCalls = () => mockApi.get.mock.calls.map(c => c[0]).filter(p => p.startsWith('/insights'))

  it('offers every account beside the period, and asks once for the remembered account', async () => {
    serve()
    localStorage.setItem('fc_account_id', 'acc_s')
    renderDashboard()
    const filter = await screen.findByRole('combobox', { name: 'Account' })
    await screen.findByText('Kept')
    expect([...filter.options].map(o => o.textContent)).toEqual(['All accounts', 'Kotak savings', 'SBI savings'])
    expect(filter).toHaveValue('acc_s')
    expect(insightsCalls()).toEqual(['/insights?month=2026-05&account_id=acc_s'])
  })

  it('shows no account filter for one account', async () => {
    mockApi.get.mockImplementation(path => (path.startsWith('/insights') ? Promise.resolve(SUMMARY) : Promise.resolve(path === '/accounts' ? [ACCOUNTS[0]] : [])))
    renderDashboard()
    await screen.findByText('Kept')
    expect(screen.queryByRole('combobox', { name: 'Account' })).not.toBeInTheDocument()
  })

  it('asks again for the account chosen, and remembers it', async () => {
    serve()
    renderDashboard()
    await screen.findByText('Kept')
    fireEvent.change(screen.getByRole('combobox', { name: 'Account' }), { target: { value: 'acc_k' } })
    await waitFor(() => expect(insightsCalls().at(-1)).toBe('/insights?month=2026-05&account_id=acc_k'))
    expect(localStorage.getItem('fc_account_id')).toBe('acc_k')
    await screen.findByText('Kept')
  })

  it('drills through into Transactions with the account the figure is for', async () => {
    serve()
    localStorage.setItem('fc_account_id', 'acc_k')
    renderDashboard()
    const link = await screen.findByRole('link', { name: /Food & Dining/ })
    expect(link.getAttribute('href')).toContain('account=acc_k')
  })

  it('does not name an account in a drill-through when every account is shown', async () => {
    serve()
    renderDashboard()
    const link = await screen.findByRole('link', { name: /Food & Dining/ })
    expect(link.getAttribute('href')).not.toContain('account=')
  })

  it('says which account is behind in a partial month', async () => {
    serve({
      ...SUMMARY,
      period: {
        ...SUMMARY.period, covered_through: '2026-05-15', partial: true, counted: 2,
        short: [{ account_id: 'acc_s', account_label: 'SBI savings', covered_through: '2026-05-15' }],
      },
    })
    renderDashboard()
    expect(await screen.findByText(/SBI savings to 15 May/)).toBeInTheDocument()
  })

  it('names no account when every account stops on the same day: the month is just in progress', async () => {
    serve({
      ...SUMMARY,
      period: {
        ...SUMMARY.period, covered_through: '2026-05-15', partial: true, counted: 2,
        short: [
          { account_id: 'acc_k', account_label: 'Kotak savings', covered_through: '2026-05-15' },
          { account_id: 'acc_s', account_label: 'SBI savings', covered_through: '2026-05-15' },
        ],
      },
    })
    renderDashboard()
    await screen.findByText('Kept')
    expect(screen.queryByText(/Not every account is covered/)).not.toBeInTheDocument()
  })

  it('names an account that starts late in the month and one whose statement has ended', async () => {
    serve({
      ...SUMMARY,
      period: {
        ...SUMMARY.period, covered_through: '2026-05-15', partial: true, counted: 2,
        short: [
          { account_id: 'acc_k', account_label: 'Kotak savings', covered_from: '2026-05-10', covered_through: '2026-05-31', closed: false },
          { account_id: 'acc_s', account_label: 'SBI savings', covered_from: null, covered_through: '2026-05-15', closed: true },
        ],
      },
    })
    renderDashboard()
    expect(await screen.findByText(/Kotak savings from 10 May, SBI savings \(the statement ends 15 May\)/)).toBeInTheDocument()
  })

  it('does not name the account behind when one account is selected', async () => {
    serve({
      ...SUMMARY,
      period: {
        ...SUMMARY.period, covered_through: '2026-05-15', partial: true,
        short: [{ account_id: 'acc_s', account_label: 'SBI savings', covered_through: '2026-05-15' }],
      },
    })
    localStorage.setItem('fc_account_id', 'acc_s')
    renderDashboard()
    await screen.findByText('Kept')
    expect(screen.queryByText(/SBI savings to 15 May/)).not.toBeInTheDocument()
  })

  it('says the balance line is one account\'s, not a sum', async () => {
    serve()
    renderDashboard()
    expect(await screen.findByText('Showing Kotak')).toBeInTheDocument()
  })

  it('says an account has no payments in the month instead of showing zeros', async () => {
    serve({
      ...SUMMARY, account: { id: 'acc_s', label: 'SBI savings' }, annotation: { total: 0, annotated: 0 },
      verdict: { ...SUMMARY.verdict, money_in: 0, money_out: 0, invested: 0, kept: 0, kept_rate: null, prev: null },
      comparison: null, categories: [], recurring: [], what_changed: [], unexplained: { count: 0, total: 0 },
    })
    localStorage.setItem('fc_account_id', 'acc_s')
    renderDashboard()
    expect(await screen.findByText(/SBI savings has no payments in May 2026/)).toBeInTheDocument()
  })
})
