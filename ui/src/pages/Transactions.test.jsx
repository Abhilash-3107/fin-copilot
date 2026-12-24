import { Fragment } from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react'
import { Routes, Route, useNavigate, useLocation } from 'react-router-dom'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi, toastSpy } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), put: vi.fn(), post: vi.fn(), patch: vi.fn() },
  toastSpy: vi.fn(),
}))
vi.mock('../lib/api.js', () => ({
  api: mockApi,
  runAnnotationJob: vi.fn(),
  pollAnnotationJob: vi.fn(),
  getActiveAnnotationJob: vi.fn().mockResolvedValue(null),
  ApiError: class ApiError extends Error {},
}))
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => toastSpy,
}))

// The real picker caches the taxonomy for the whole module, so a test cannot choose what it holds.
vi.mock('../components/CategoryPicker.jsx', () => ({
  default: ({ category, onChange }) => (
    <select aria-label="Category" value={category} onChange={e => onChange({ category: e.target.value, subcategory: '' })}>
      <option value="">Select a category</option>
      <option value="Self Transfers">Self Transfers</option>
      <option value="Food & Dining">Food & Dining</option>
    </select>
  ),
}))

// A full page is 500 rows, and drawing all of them is what made the "next page
// fails" test slow. The tables draw at most CAP rows; the page still holds, counts
// and pages through every one it was given.
const { CAP } = vi.hoisted(() => ({ CAP: 25 }))
vi.mock('../components/TransactionTable.jsx', async () => {
  const { default: Real } = await vi.importActual('../components/TransactionTable.jsx')
  return { default: props => <Real {...props} transactions={props.transactions.slice(0, CAP)} /> }
})

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { LedgerProvider } from '../contexts/LedgerContext.jsx'
import { PeriodProvider } from '../contexts/PeriodContext.jsx'
import { AnnotationJobProvider } from '../contexts/AnnotationJobContext.jsx'
import { DevModeOn } from '../test/devMode.jsx'
import Transactions from './Transactions.jsx'

const KOTAK = { id: 'acc_k', account_label: 'Kotak savings', statement_count: 2 }
const SBI = { id: 'acc_s', account_label: 'SBI savings', statement_count: 1 }
// One account: no filter. Tests that need a choice serve TWO_ACCOUNTS.
const ONE_ACCOUNT = [KOTAK]
const TWO_ACCOUNTS = [KOTAK, SBI]

const TXNS = [
  { id: 't1', statement_id: 's2', account_id: 'acc_k', account_label: 'Kotak savings', running_balance: 1700, txn_date: '2026-11-03', amount: 300, debit_credit: 'debit', raw_description: 'UPI/MYSTERY/501/x', counterparty_key: 'MYSTERY', payee: 'Mystery', payee_all: 'Mystery', note: 'lunch', channel: 'UPI', annotation_id: null },
  { id: 't2', statement_id: 's2', account_id: 'acc_s', account_label: 'SBI savings', running_balance: 5250, txn_date: '2026-11-04', amount: 250, debit_credit: 'credit', raw_description: 'UPI/REFUND/502/y', counterparty_key: 'REFUND', payee: 'Refund', payee_all: 'Refund', note: null, channel: 'UPI', annotation_id: null },
]

function renderPage(initialEntries = ['/transactions'], { devMode = false } = {}) {
  const Wrap = devMode ? DevModeOn : Fragment
  render(
    <Wrap><MemoryRouter initialEntries={initialEntries}>
      <PrivacyProvider>
        <LedgerProvider>
          <PeriodProvider>
            <AnnotationJobProvider>
              <Transactions />
            </AnnotationJobProvider>
          </PeriodProvider>
        </LedgerProvider>
      </PrivacyProvider>
    </MemoryRouter></Wrap>
  )
}

// The page asks for its list once the accounts and the period are settled, and every
// fresh result set clears the selection. Waits for that load to land so a row picked
// afterwards is not cleared under the test.
async function rowsSettled() {
  await waitFor(() => expect(callsTo('/transactions?')).toHaveLength(1))
  await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
  return screen.findAllByLabelText('Select transaction')
}

const callsTo = prefix => mockApi.get.mock.calls.map(c => c[0]).filter(p => p.startsWith(prefix))

let accountsServed

// The filters are behind one button: this opens them (once) and looks inside.
function inFilter() {
  if (!screen.queryByRole('dialog', { name: 'Filter' })) fireEvent.click(screen.getByRole('button', { name: /^Filter(,|$)/ }))
  return within(screen.getByRole('dialog', { name: 'Filter' }))
}
const accountSelect = () => inFilter().getByRole('combobox', { name: 'Account' })

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  accountsServed = ONE_ACCOUNT
  mockApi.get.mockImplementation(path => {
    if (path === '/accounts') return Promise.resolve(accountsServed)
    if (path.startsWith('/transactions/summary')) {
      return Promise.resolve({ count: 2, money_out: 300, money_in: 250 })
    }
    if (path === '/transactions/months') return Promise.resolve({ months: ['2026-10', '2026-11'] })
    if (path.startsWith('/transactions/facets')) return Promise.resolve({ categories: ['Uncategorized'], sources: [] })
    if (/^\/transactions\/t\d/.test(path)) return Promise.resolve(TXNS.find(t => path.endsWith(t.id)))
    if (path.startsWith('/transactions')) return Promise.resolve(TXNS)
    return Promise.resolve([])
  })
})

describe('Transactions', () => {
  it('summarises exactly the filtered rows in one line', async () => {
    renderPage()
    expect(await screen.findByText(
      (_, el) => el.tagName === 'SPAN' && el.textContent === '2 transactions · ₹300 out · ₹250 in'
    )).toBeInTheDocument()
  })

  it('says what of a month out was not spent, when nothing but the account narrows it', async () => {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path.startsWith('/insights')
      ? Promise.resolve({ month: '2026-11', verdict: { money_out: 180, invested: 100 } })
      : base(path)))
    renderPage(['/transactions?month=2026-11'])
    expect(await screen.findByText(
      (_, el) => el.tagName === 'SPAN' && el.textContent === '2 transactions · ₹300 out, including ₹100 invested and ₹20 moved between your accounts · ₹250 in'
    )).toBeInTheDocument()
  })

  it('puts them on a line of their own on a phone', async () => {
    window.matchMedia = query => ({ matches: query.includes('max-width'), addEventListener() {}, removeEventListener() {} })
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path.startsWith('/insights')
      ? Promise.resolve({ month: '2026-11', verdict: { money_out: 180, invested: 100 } })
      : base(path)))
    renderPage(['/transactions?month=2026-11'])
    const second = await screen.findByText(
      (_, el) => el.tagName === 'SPAN' && el.textContent === 'Out includes ₹100 invested and ₹20 moved between your accounts')
    expect(second).toHaveClass('block', 'text-sm')
    expect(second.parentElement).toHaveTextContent('2 transactions · ₹300 out · ₹250 in')
    delete window.matchMedia
  })

  it('says nothing of it for a list narrowed further, which Spent is not about', async () => {
    renderPage(['/transactions?category=Uncategorized&month=2026-11'])
    await screen.findByText(/2 transactions/)
    expect(callsTo('/insights')).toEqual([])
  })

  it('asks for the summary with the same filters as the list', async () => {
    renderPage(['/transactions?category=Uncategorized&month=2026-11'])
    await screen.findByText(/2 transactions/)
    const list = new URLSearchParams(callsTo('/transactions?').at(-1).split('?')[1])
    const summary = new URLSearchParams(callsTo('/transactions/summary').at(-1).split('?')[1])
    expect(summary.get('category')).toBe('Uncategorized')
    for (const key of ['category', 'month', 'account_id', 'q', 'source', 'merchant']) {
      expect(summary.get(key)).toBe(list.get(key))
    }
    // Pagination and ordering belong to the list only.
    expect(summary.has('limit')).toBe(false)
    expect(summary.has('sort')).toBe(false)
  })

  it('has no account filter and no statement picker with a single account', async () => {
    renderPage()
    await screen.findAllByLabelText('Select transaction')
    expect(inFilter().queryByRole('combobox', { name: 'Account' })).not.toBeInTheDocument()
    expect(inFilter().queryAllByRole('combobox')).toEqual([])
    expect(screen.queryByRole('button', { name: /Sort again/ })).not.toBeInTheDocument()
  })

  // The accounts and months arrive after the page is up. Whatever period the user already
  // holds (All time, or a month) is theirs: the default month the ledger would pick must not
  // scope a list or a summary, even for a moment, and the list is asked for once.
  // (Main's version of this check held /statements for the statement picker; R3 removed the
  // picker, so the same promise is held on /accounts, which the ledger waits for.)
  describe('accounts that arrive after the period is chosen', () => {
    function holdAccounts() {
      let release
      const gate = new Promise(resolve => { release = () => resolve(ONE_ACCOUNT) })
      const fallback = mockApi.get.getMockImplementation()
      mockApi.get.mockImplementation(path => (path === '/accounts' ? gate : fallback(path)))
      return release
    }

    it('All time chosen before they load is never overridden by the newest month', async () => {
      localStorage.setItem('fc_period_month', 'all')
      const release = holdAccounts()
      renderPage()
      const periodSelect = await screen.findByRole('combobox', { name: 'Period' })
      expect(periodSelect).toHaveValue('all')
      // The list waits for the ledger, so its first request already has its final scope.
      expect(callsTo('/transactions?')).toEqual([])

      await act(async () => { release() })
      await waitFor(() => expect(callsTo('/transactions?').length).toBeGreaterThan(0))
      await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())

      expect(periodSelect).toHaveValue('all')
      expect(callsTo('/transactions?')).toHaveLength(1)
      expect(callsTo('/transactions?')[0]).not.toMatch(/month=/)
    })

    it('a month chosen before they load keeps its month and asks once', async () => {
      localStorage.setItem('fc_period_month', '2026-10')
      const release = holdAccounts()
      renderPage()
      await screen.findByRole('button', { name: 'Filter' })
      expect(callsTo('/transactions?')).toEqual([])

      await act(async () => { release() })
      await waitFor(() => expect(callsTo('/transactions?').at(-1)).toMatch(/month=2026-10/))
      await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())

      expect(callsTo('/transactions?')).toHaveLength(1)
      expect(screen.getByRole('combobox', { name: 'Period' })).toHaveValue('2026-10')
    })
  })

  it('offers every account and All accounts when there are two, named as the server words them', async () => {
    accountsServed = TWO_ACCOUNTS
    renderPage()
    await rowsSettled()
    const filter = accountSelect()
    expect([...filter.options].map(o => o.textContent)).toEqual(['All accounts', 'Kotak savings', 'SBI savings'])
    expect(filter).toHaveValue('')
  })

  it('choosing an account asks again for that account, with the summary and the options alike', async () => {
    accountsServed = TWO_ACCOUNTS
    renderPage()
    await screen.findAllByLabelText('Select transaction')
    fireEvent.change(accountSelect(), { target: { value: 'acc_s' } })
    await waitFor(() => expect(callsTo('/transactions?').at(-1)).toMatch(/account_id=acc_s/))
    await waitFor(() => expect(callsTo('/transactions/summary').at(-1)).toMatch(/account_id=acc_s/))
    await waitFor(() => expect(callsTo('/transactions/facets').at(-1)).toMatch(/account_id=acc_s/))
    expect(localStorage.getItem('fc_account_id')).toBe('acc_s')
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
  })

  it('remembers the account across a visit, and asks once with it', async () => {
    accountsServed = TWO_ACCOUNTS
    localStorage.setItem('fc_account_id', 'acc_k')
    renderPage()
    await screen.findAllByLabelText('Select transaction')
    expect(callsTo('/transactions?')).toHaveLength(1)
    expect(callsTo('/transactions?')[0]).toMatch(/account_id=acc_k/)
    expect(accountSelect()).toHaveValue('acc_k')
  })

  it('forgets a remembered account that is gone, and shows every account', async () => {
    accountsServed = TWO_ACCOUNTS
    localStorage.setItem('fc_account_id', 'acc_gone')
    renderPage()
    await screen.findAllByLabelText('Select transaction')
    expect(callsTo('/transactions?')).toHaveLength(1)
    expect(callsTo('/transactions?')[0]).not.toMatch(/account_id=/)
  })

  it('ignores a remembered account when only one account is left', async () => {
    localStorage.setItem('fc_account_id', 'acc_k')
    renderPage()
    await screen.findAllByLabelText('Select transaction')
    expect(callsTo('/transactions?')[0]).not.toMatch(/account_id=/)
  })

  it('names the account on each row when several are shown', async () => {
    accountsServed = TWO_ACCOUNTS
    renderPage()
    await screen.findAllByLabelText('Select transaction')
    expect(within(screen.getByRole('row', { name: /Refund/ })).getByText('SBI savings')).toBeInTheDocument()
    expect(screen.getAllByRole('columnheader').map(h => h.textContent)).not.toContain('Balance')
  })

  it('leaves the account off the rows when one account is selected', async () => {
    accountsServed = TWO_ACCOUNTS
    localStorage.setItem('fc_account_id', 'acc_k')
    renderPage()
    await screen.findAllByLabelText('Select transaction')
    expect(within(screen.getByRole('row', { name: /Mystery/ })).queryByText('Kotak savings')).not.toBeInTheDocument()
  })

  it('shows the balance after a transaction, and its account, on its panel', async () => {
    renderPage()
    await userEvent.setup().click((await screen.findAllByText('Mystery'))[0])
    const panel = within(await screen.findByRole('dialog'))
    expect(panel.getByText('Balance after this').nextElementSibling).toHaveTextContent('₹1,700.00')
    expect(panel.getByText('Account').nextElementSibling).toHaveTextContent('Kotak savings')
  })

  it('All time drops the month and keeps the account', async () => {
    accountsServed = TWO_ACCOUNTS
    localStorage.setItem('fc_period_month', 'all')
    localStorage.setItem('fc_account_id', 'acc_s')
    renderPage()
    await screen.findAllByLabelText('Select transaction')
    const last = callsTo('/transactions?').at(-1)
    expect(last).toMatch(/account_id=acc_s/)
    expect(last).not.toMatch(/month=/)
  })

  it('shows each payment by its payee with the note and channel beneath, not the bank line', async () => {
    renderPage()
    expect((await screen.findAllByText('Mystery')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('lunch').length).toBeGreaterThan(0)
    expect(screen.queryByText(/UPI\/MYSTERY/)).not.toBeInTheDocument()
  })

  it('updates the rows in place after a payee is renamed, without a reload or losing the open payment', async () => {
    const user = userEvent.setup()
    const sameKey = { ...TXNS[0], id: 't3', txn_date: '2026-11-02', raw_description: 'UPI/MYSTERY/503/z', note: null }
    mockApi.get.mockImplementation(path => {
      if (path === '/accounts') return Promise.resolve(accountsServed)
      if (path.startsWith('/transactions/summary')) return Promise.resolve({ count: 3, money_out: 600, money_in: 250 })
      if (path.startsWith('/transactions/facets')) return Promise.resolve({ categories: [], sources: [] })
      if (/^\/transactions\/t\d/.test(path)) return Promise.resolve(TXNS.find(t => path.endsWith(t.id)))
      // Every transaction with the payee, as the server names them after the rename.
      if (path.includes('payee_key=MYSTERY')) {
        return Promise.resolve([{ ...TXNS[0], payee: 'Rent', payee_all: 'Rent' }, { ...sameKey, payee: 'Rent', payee_all: 'Rent' }])
      }
      if (path.startsWith('/transactions')) return Promise.resolve([...TXNS, sameKey])
      return Promise.resolve([])
    })
    mockApi.put.mockResolvedValue({ ...TXNS[0], payee: 'Rent', payee_all: 'Rent', payee_name: 'Rent' })
    renderPage()
    await user.click((await screen.findAllByText('Mystery'))[0])
    expect(await screen.findByText('As printed on the statement')).toBeInTheDocument()
    expect(screen.getByText('UPI/MYSTERY/501/x')).toBeInTheDocument()

    const lists = () => callsTo('/transactions?').filter(p => p.includes('sort=')).length
    const before = lists()
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.clear(screen.getByRole('textbox', { name: 'Name' }))
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Rent')
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    expect(mockApi.put).toHaveBeenCalledWith('/transactions/t1/payee-name', { name: 'Rent' })
    // Both rows of the payee, one of them not the open payment, now read Rent.
    await waitFor(() => expect(screen.getAllByText('Rent').length).toBeGreaterThanOrEqual(3)) // two rows + the panel
    expect(screen.queryByText('Mystery')).not.toBeInTheDocument()
    // Other payees are untouched, the list was not reloaded, and the panel stays open.
    expect(screen.getAllByText('Refund').length).toBeGreaterThan(0)
    expect(lists()).toBe(before)
    expect(screen.getByText('As printed on the statement')).toBeInTheDocument()
  })

  it('updates only the one row after a single payment is renamed', async () => {
    const user = userEvent.setup()
    mockApi.put.mockResolvedValue({ ...TXNS[0], payee: 'Deposit', display_name: 'Deposit' })
    renderPage()
    await user.click((await screen.findAllByText('Mystery'))[0])
    await screen.findByText('As printed on the statement')
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.click(screen.getByRole('radio', { name: 'Just this transaction' }))
    await user.clear(screen.getByRole('textbox', { name: 'Name' }))
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Deposit')
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    await waitFor(() => expect(screen.getAllByText('Deposit').length).toBeGreaterThan(0))
    expect(callsTo('/transactions?').some(p => p.includes('payee_key='))).toBe(false)
  })

  it('writes a note on a payment and the row shows it at once, without a reload', async () => {
    const user = userEvent.setup()
    mockApi.put.mockResolvedValue({ ...TXNS[0], note: 'team lunch', note_is_yours: true })
    renderPage()
    await user.click((await screen.findAllByText('Mystery'))[0])
    await screen.findByText('As printed on the statement')

    const lists = () => callsTo('/transactions?').filter(p => p.includes('sort=')).length
    const before = lists()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    const input = screen.getByRole('textbox', { name: 'Your note' })
    expect(input).toHaveValue('lunch')
    await user.clear(input)
    await user.type(input, 'team lunch{Enter}')

    expect(mockApi.put).toHaveBeenCalledWith('/transactions/t1/note', { note: 'team lunch' })
    await waitFor(() => expect(screen.getAllByText('team lunch').length).toBeGreaterThan(0)) // the row
    expect(screen.queryByText('lunch')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit note' })).toBeInTheDocument()
    expect(lists()).toBe(before)
    expect(screen.getByText('As printed on the statement')).toBeInTheDocument()
  })

  it('drills by payee key: the list and the summary both get it, and the chip is named', async () => {
    renderPage(['/transactions?payee_key=AMIT.LANDLORD%40OKSBI&payee_key=OTHER'])
    await screen.findByText(/2 transactions/)
    const list = new URLSearchParams(callsTo('/transactions?').at(-1).split('?')[1])
    const summary = new URLSearchParams(callsTo('/transactions/summary').at(-1).split('?')[1])
    expect(list.getAll('payee_key')).toEqual(['AMIT.LANDLORD@OKSBI', 'OTHER'])
    expect(summary.getAll('payee_key')).toEqual(['AMIT.LANDLORD@OKSBI', 'OTHER'])
    // A cold link has no name to show, so the chip reads what the server calls the payee.
    expect(await screen.findByRole('button', { name: /Payee: Mystery/ })).toBeInTheDocument()
  })

  it('has a search box that names itself', async () => {
    renderPage()
    await screen.findAllByText('Mystery') // let the page settle before the test ends
    const box = screen.getByRole('searchbox')
    expect(box).toHaveAttribute('placeholder', 'Search transactions')
    expect(box).toHaveAccessibleName('Search transactions')
  })
})

describe('Transactions with amounts hidden', () => {
  const range = () => [inFilter().getByLabelText('Minimum amount'), inFilter().getByLabelText('Maximum amount')]

  it('blurs the amount range fields, which stay editable and keep their value', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    renderPage()
    await rowsSettled()
    const user = userEvent.setup()
    const [min, max] = range()
    await user.type(min, '500')
    await user.type(max, '900')
    for (const field of [min, max]) {
      expect(field).toHaveAttribute('data-privacy-mask')
      expect(field.className).toMatch(/blur-/)
      expect(field).toBeEnabled()
    }
    expect(min).toHaveValue(500)
    expect(max).toHaveValue(900)
  })

  it('shows the fields plainly while amounts are shown', async () => {
    renderPage()
    await rowsSettled()
    for (const field of range()) {
      expect(field).not.toHaveAttribute('data-privacy-mask')
      expect(field.className).not.toMatch(/blur-/)
    }
  })
})

describe('Transactions when the API fails', () => {
  const down = () => Promise.reject(new TypeError('Failed to fetch'))
  const routed = () => mockApi.get.getMockImplementation()

  it('says the list could not load, never "No transactions", and recovers on Retry', async () => {
    const base = routed()
    let failing = true
    mockApi.get.mockImplementation(path => (failing && path.startsWith('/transactions?') ? down() : base(path)))
    renderPage()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load your transactions.")
    expect(screen.queryByText('No transactions')).not.toBeInTheDocument()
    expect(screen.queryByText(/Upload a statement to get started/)).not.toBeInTheDocument()
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect((await screen.findAllByText('Mystery')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the rows and offers Retry when the next page fails', async () => {
    const base = routed()
    const page = Array.from({ length: 500 }, (_, i) => ({ ...TXNS[0], id: `p${i}` }))
    let failMore = true
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/transactions?') && path.includes('after=')) return failMore ? down() : Promise.resolve([{ ...TXNS[1], id: 'last' }])
      if (path.startsWith('/transactions?')) return Promise.resolve(page)
      return base(path)
    })
    renderPage()
    fireEvent.click(await screen.findByText('Load more'))
    const alert = await screen.findByRole('alert') 
    expect(alert).toHaveTextContent("Couldn't load more transactions.")
    expect(screen.getAllByText('Mystery').length).toBeGreaterThanOrEqual(CAP)
    failMore = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    // The short last page arrived (the second ask for it), so there is no more to load.
    await waitFor(() => expect(screen.queryByText('Load more')).not.toBeInTheDocument())
    expect(callsTo('/transactions?').filter(p => p.includes('after='))).toHaveLength(2)
  })

  it('says the filter options could not load, beside the filters, and Retry loads them', async () => {
    const base = routed()
    let failing = true
    mockApi.get.mockImplementation(path => (failing && path.startsWith('/transactions/facets') ? down() : base(path)))
    renderPage()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load the filter options.")
    expect((await screen.findAllByText('Mystery')).length).toBeGreaterThan(0)
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('says the categories could not load when you pick rows to set one', async () => {
    const base = routed()
    let failing = true
    mockApi.get.mockImplementation(path => (failing && path === '/categories' ? down() : base(path)))
    renderPage()
    fireEvent.click((await rowsSettled())[0])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load the categories.")
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('does not open a payment as new when its details could not load, and Retry loads them', async () => {
    const user = userEvent.setup()
    const base = routed()
    let failing = true
    mockApi.get.mockImplementation(path => (failing && /^\/transactions\/t\d/.test(path) ? down() : base(path)))
    renderPage()
    await user.click((await screen.findAllByText('Mystery'))[0])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load this transaction's details.")
    // A failed payment never poses as one to sort: no such header, no save button.
    expect(screen.getByRole('heading', { name: "Couldn't load this transaction" })).toBeInTheDocument()
    expect(screen.queryByText('Categorise this transaction')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^(Save|Update)$/ })).not.toBeInTheDocument()
    failing = false
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    expect(screen.getByRole('heading', { name: 'Categorise this transaction' })).toBeInTheDocument()
  })
})

describe('A link that names an account and a month', () => {
  function Where() {
    return <output data-testid="where">{useLocation().search}</output>
  }
  function renderAt(url) {
    render(
      <MemoryRouter initialEntries={[url]}>
        <PrivacyProvider>
          <LedgerProvider>
            <PeriodProvider>
              <AnnotationJobProvider>
                <Transactions />
                <Where />
              </AnnotationJobProvider>
            </PeriodProvider>
          </LedgerProvider>
        </PrivacyProvider>
      </MemoryRouter>
    )
  }

  it('drops month= from the address once the period has taken it, and account= follows the filter', async () => {
    accountsServed = TWO_ACCOUNTS
    renderAt('/transactions?month=2026-10&account=acc_s')
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('?account=acc_s'))
    await screen.findAllByLabelText('Select transaction')
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
    expect(accountSelect()).toHaveValue('acc_s')
    expect(callsTo('/transactions?')).toHaveLength(1)
    // A later change of the filter is not undone by the old address.
    fireEvent.change(accountSelect(), { target: { value: 'acc_k' } })
    await waitFor(() => expect(callsTo('/transactions?').at(-1)).toMatch(/account_id=acc_k/))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('?account=acc_k'))
  })

  it('says so when the account is not one of yours, rather than quietly showing every account', async () => {
    accountsServed = TWO_ACCOUNTS
    renderAt('/transactions?month=2026-11&account=acc_gone')
    expect(await screen.findByText("That account isn't in your statements, so this shows every account.")).toBeInTheDocument()
    await screen.findAllByLabelText('Select transaction')
    expect(callsTo('/transactions?').every(path => !/account_id=/.test(path))).toBe(true)
    expect(accountSelect()).toHaveValue('')
    expect(localStorage.getItem('fc_account_id')).toBeNull()
    expect(screen.getByTestId('where').textContent).not.toMatch(/account=/)
  })

  it('has no such message for an account it has', async () => {
    accountsServed = TWO_ACCOUNTS
    renderAt('/transactions?account=acc_s')
    await screen.findAllByLabelText('Select transaction')
    expect(screen.queryByText(/isn't in your statements/)).not.toBeInTheDocument()
  })
})

describe('Transactions opened for one payment', () => {
  const OCT = { id: 't9', statement_id: 's1', txn_date: '2026-10-05', amount: 90, debit_credit: 'debit', raw_description: 'UPI/OLDSHOP/509/q', counterparty_key: 'OLDSHOP', payee: 'Old Shop', payee_all: 'Old Shop', note: null, channel: 'UPI', annotation_id: null }

  it('switches to the payment\'s month and opens its panel', async () => {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => {
      if (path === '/transactions/t9') return Promise.resolve(OCT)
      if (path.startsWith('/transactions?') && path.includes('month=2026-10')) return Promise.resolve([OCT])
      return base(path)
    })
    renderPage(['/transactions?txn=t9'])
    expect(await screen.findByText('UPI/OLDSHOP/509/q')).toBeInTheDocument()
    expect(screen.getByText('As printed on the statement')).toBeInTheDocument()
    await waitFor(() => {
      const last = callsTo('/transactions?').at(-1)
      expect(last).toMatch(/month=2026-10/)
    })
    // The month in the list is the payment's, so its row is on the page.
    expect((await screen.findAllByText('Old Shop')).length).toBeGreaterThan(1)
  })

  // A link (the palette) opens the panel with nothing in the page focused, so closing it has no
  // opener to hand focus back to: it goes to the payment's row, or to the search box.
  describe('when its panel closes', () => {
    const OCT_ROW = { ...OCT, account_id: 'acc_k', account_label: 'Kotak savings' }
    function serve(rows) {
      const base = mockApi.get.getMockImplementation()
      mockApi.get.mockImplementation(path => {
        if (path === '/transactions/t9') return Promise.resolve(OCT_ROW)
        if (path.startsWith('/transactions?') && path.includes('month=2026-10')) return Promise.resolve(rows)
        return base(path)
      })
    }

    it('puts focus on the payment\'s row', async () => {
      const user = userEvent.setup()
      serve([OCT_ROW])
      renderPage(['/transactions?txn=t9'])
      await screen.findByText('As printed on the statement')
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByText('As printed on the statement')).not.toBeInTheDocument())
      expect(screen.getByRole('row', { name: /Old Shop/ })).toHaveFocus()
    })

    it('puts focus on the search box when the payment is not in the list', async () => {
      const user = userEvent.setup()
      serve([])
      renderPage(['/transactions?txn=t9'])
      await screen.findByText('As printed on the statement')
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByText('As printed on the statement')).not.toBeInTheDocument())
      expect(screen.getByRole('searchbox')).toHaveFocus()
    })
  })

  it('asks for its list once, already in the payment\'s month and account, not for another month first', async () => {
    accountsServed = TWO_ACCOUNTS
    localStorage.setItem('fc_period_month', '2026-11')
    localStorage.setItem('fc_account_id', 'acc_s')
    const hidden = { ...OCT, account_id: 'acc_k', account_label: 'Kotak savings' }
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => {
      if (path === '/transactions/t9') return Promise.resolve(hidden)
      if (path.startsWith('/transactions?') && path.includes('month=2026-10')) return Promise.resolve([hidden])
      return base(path)
    })
    renderPage(['/transactions?txn=t9'])
    await screen.findByText('UPI/OLDSHOP/509/q')
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
    expect((await screen.findAllByText('Old Shop')).length).toBeGreaterThan(1)
    expect(callsTo('/transactions?')).toHaveLength(1)
    expect(callsTo('/transactions?')[0]).toMatch(/month=2026-10/)
    expect(callsTo('/transactions?')[0]).not.toMatch(/account_id=/)
    // One summary for the list, one for the count of best guesses.
    expect(callsTo('/transactions/summary')).toHaveLength(2)
  })

  it('still asks once when the payment is not found', async () => {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/transactions/missing'
        ? Promise.reject(Object.assign(new Error('Payment not found'), { status: 404 }))
        : base(path)
    ))
    renderPage(['/transactions?txn=missing'])
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't find that transaction.")
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
    expect(callsTo('/transactions?')).toHaveLength(1)
  })

  it('says so when the payment is gone, and still shows the list', async () => {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/transactions/missing'
        ? Promise.reject(Object.assign(new Error('Payment not found'), { status: 404 }))
        : base(path)
    ))
    renderPage(['/transactions?txn=missing'])
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't find that transaction.")
    expect((await screen.findAllByText('Mystery')).length).toBeGreaterThan(0)
  })
})

describe('Transactions opened for one payment that fails to load', () => {
  it('offers Retry for a server or network failure, and only a 404 says it may be gone', async () => {
    const OCT = { id: 't9', statement_id: 's1', txn_date: '2026-10-05', amount: 90, debit_credit: 'debit', raw_description: 'UPI/OLDSHOP/509/q', counterparty_key: 'OLDSHOP', payee: 'Old Shop', payee_all: 'Old Shop', note: null, channel: 'UPI', annotation_id: null }
    const base = mockApi.get.getMockImplementation()
    let failing = true
    mockApi.get.mockImplementation(path => {
      if (path === '/transactions/t9') return failing ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(OCT)
      return base(path)
    })
    renderPage(['/transactions?txn=t9'])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't open this transaction.")
    expect(alert).not.toHaveTextContent('removed')
    failing = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('UPI/OLDSHOP/509/q')).toBeInTheDocument()
    expect(screen.queryByText(/Couldn't open this transaction/)).not.toBeInTheDocument()
  })
})

describe('Transactions panel keys', () => {
  it('Escape inside a field only leaves the field; the next Escape closes the panel', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click((await screen.findAllByText('Mystery'))[0])
    await screen.findByText('As printed on the statement')
    const tags = screen.getByPlaceholderText(/type and press Enter/)
    await user.click(tags)
    await user.type(tags, 'trip')
    await user.keyboard('{Escape}')
    expect(screen.getByText('As printed on the statement')).toBeInTheDocument()
    expect(tags).not.toHaveFocus()
    expect(tags).toHaveValue('trip')
    await user.keyboard('{Escape}')
    expect(screen.queryByText('As printed on the statement')).not.toBeInTheDocument()
  })
})

describe('Transactions opened for one payment while one account is selected', () => {
  const OCT_SBI = { id: 't9', statement_id: 's9', account_id: 'acc_s', account_label: 'SBI savings', txn_date: '2026-10-05', amount: 90, debit_credit: 'debit', raw_description: 'UPI/OLDSHOP/509/q', counterparty_key: 'OLDSHOP', payee: 'Old Shop', payee_all: 'Old Shop', note: null, channel: 'UPI', annotation_id: null }

  beforeEach(() => {
    accountsServed = TWO_ACCOUNTS
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => {
      if (path === '/transactions/t9') return Promise.resolve(OCT_SBI)
      if (path.startsWith('/transactions?') && path.includes('month=2026-10')) return Promise.resolve([OCT_SBI])
      return base(path)
    })
  })

  it('clears the account filter when it would hide the payment, and opens it in its month', async () => {
    localStorage.setItem('fc_account_id', 'acc_k')
    renderPage(['/transactions?txn=t9'])
    expect(await screen.findByText('UPI/OLDSHOP/509/q')).toBeInTheDocument()
    await waitFor(() => {
      const last = callsTo('/transactions?').at(-1)
      expect(last).toMatch(/month=2026-10/)
      expect(last).not.toMatch(/account_id=/)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(accountSelect()).toHaveValue('')
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
  })

  it('keeps the account filter when the payment is in that account', async () => {
    localStorage.setItem('fc_account_id', 'acc_s')
    renderPage(['/transactions?txn=t9'])
    expect(await screen.findByText('UPI/OLDSHOP/509/q')).toBeInTheDocument()
    await waitFor(() => expect(callsTo('/transactions?').at(-1)).toMatch(/account_id=acc_s/))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(accountSelect()).toHaveValue('acc_s')
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
  })
})

describe('Transactions on open', () => {
  it('asks for the list once, with the scope it will show', async () => {
    renderPage()
    await screen.findAllByLabelText('Select transaction')
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
    // Not once with a remembered scope and again when the statements and months arrive.
    expect(callsTo('/transactions?')).toHaveLength(1)
    expect(callsTo('/transactions?')[0]).toMatch(/month=2026-11/)
    // One summary for the list, one for the count of best guesses.
    expect(callsTo('/transactions/summary')).toHaveLength(2)
  })

  it('asks once with a remembered month too', async () => {
    localStorage.setItem('fc_period_month', '2026-10')
    renderPage()
    await screen.findAllByLabelText('Select transaction')
    expect(callsTo('/transactions?')).toHaveLength(1)
    expect(callsTo('/transactions?')[0]).toMatch(/month=2026-10/)
  })

  it('asks once for a cold deep link, with the filter already applied', async () => {
    // A returning user: the period is remembered, so it is decided as soon as the statements arrive.
    localStorage.setItem('fc_period_month', '2026-11')
    accountsServed = TWO_ACCOUNTS
    localStorage.setItem('fc_account_id', 'acc_k')
    renderPage(['/transactions?category=Uncategorized'])
    await screen.findAllByLabelText('Select transaction')
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
    expect(callsTo('/transactions?')).toHaveLength(1)
    expect(callsTo('/transactions?')[0]).toMatch(/category=Uncategorized/)
    // A link that names no account means every account: the remembered filter it clears is not in the one ask either.
    expect(callsTo('/transactions?')[0]).not.toMatch(/account_id=/)
    expect(accountSelect()).toHaveValue('')
    // One summary for the list, one for the count of best guesses.
    expect(callsTo('/transactions/summary')).toHaveLength(2)
  })

  it('asks once for a drill-through that names its account, and the filter becomes that account', async () => {
    accountsServed = TWO_ACCOUNTS
    localStorage.setItem('fc_period_month', '2026-11')
    renderPage(['/transactions?category=Food%20%26%20Dining&month=2026-11&account=acc_s'])
    await screen.findAllByLabelText('Select transaction')
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
    expect(callsTo('/transactions?')).toHaveLength(1)
    expect(callsTo('/transactions?')[0]).toMatch(/account_id=acc_s/)
    // One summary for the list, one for the count of best guesses.
    expect(callsTo('/transactions/summary')).toHaveLength(2)
    expect(accountSelect()).toHaveValue('acc_s')
  })

  it('asks once for a jump from another page to a search link', async () => {
    let go
    function Jump() {
      go = useNavigate()
      return null
    }
    render(
      <MemoryRouter initialEntries={['/elsewhere']}>
        <PrivacyProvider>
          <LedgerProvider>
            <PeriodProvider>
              <AnnotationJobProvider>
                <Jump />
                <Routes>
                  <Route path="/elsewhere" element={<p>Elsewhere</p>} />
                  <Route path="/transactions" element={<Transactions />} />
                </Routes>
              </AnnotationJobProvider>
            </PeriodProvider>
          </LedgerProvider>
        </PrivacyProvider>
      </MemoryRouter>
    )
    await screen.findByText('Elsewhere')
    // The accounts and months are in, as after a visit to another page.
    await waitFor(() => expect(callsTo('/transactions/months').length).toBeGreaterThan(0))
    await act(async () => { go('/transactions?q=UPI') })
    await screen.findAllByLabelText('Select transaction')
    await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
    expect(callsTo('/transactions?')).toHaveLength(1)
    expect(callsTo('/transactions?')[0]).toMatch(/q=UPI/)
  })

  it('shows loading, never "Add a statement to get started", while it waits for the accounts', async () => {
    let release
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path === '/accounts' ? new Promise(r => { release = () => r(ONE_ACCOUNT) }) : base(path)))
    renderPage()
    expect(await screen.findByText('Loading…')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Loading transactions') // a placeholder where the rows will be, announced once
    expect(screen.queryByText('Add a statement to get started.')).not.toBeInTheDocument()
    expect(callsTo('/transactions?')).toHaveLength(0)
    release()
    await screen.findAllByLabelText('Select transaction')
    expect(callsTo('/transactions?')).toHaveLength(1)
  })
})

describe('Transactions unpairing a transfer', () => {
  const out = (paired) => ({
    id: 'p1', statement_id: 's2', txn_date: '2026-11-03', amount: 5000, debit_credit: 'debit',
    raw_description: 'IMPS/P2P/TRANSFER/TO OWN SBI SAVINGS', counterparty_key: 'TO OWN', payee: 'To Own Sbi Savings',
    payee_all: 'To Own Sbi Savings', note: null, channel: 'IMPS', tags: [],
    ...(paired
      ? { annotation_id: 'a1', category: 'Self Transfers', subcategory: 'Self Transfer', merchant: null, confidence: 1, source: 'pair',
          transfer: { transaction_id: 'p2', direction: 'to', account_label: 'SBI savings', txn_date: '2026-11-03', text: 'Moved to SBI savings' } }
      : { annotation_id: null, transfer: null }),
  })
  let paired
  let unpairBody

  beforeEach(() => {
    paired = true
    unpairBody = { unpaired: ['p1', 'p2'], to_sort: ['p1', 'p2'], account_labels: { p1: 'Kotak savings', p2: 'SBI savings' }, change_id: 'tok' }
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => {
      if (path === '/transactions/p1') return Promise.resolve(out(paired))
      if (path === '/transactions/p2') return Promise.resolve({ ...out(paired), id: 'p2', debit_credit: 'credit', payee: 'From Kotak' })
      if (path.startsWith('/transactions?')) return Promise.resolve([out(paired)])
      return base(path)
    })
    mockApi.post.mockImplementation(async path => {
      if (path === '/transfers/unpair') { paired = false; return unpairBody }
      if (path === '/changes/tok/undo') { paired = true; return { restored: 2, transactions: ['p1', 'p2'], left: [] } }
      return {}
    })
  })

  it('says it is paired on the row and in the panel, and Unpair takes both away', async () => {
    renderPage(['/transactions?txn=p1'])
    expect(await screen.findByText(/Paired with the transaction on 3 Nov in SBI savings/)).toBeInTheDocument()
    expect(screen.getByText('Moved to SBI savings')).toBeInTheDocument() // the row; the panel line carries its full stop

    await userEvent.setup().click(screen.getByRole('button', { name: 'Unpair' }))
    await waitFor(() => expect(screen.queryByText(/Paired with the transaction/)).not.toBeInTheDocument())
    expect(mockApi.post).toHaveBeenCalledWith('/transfers/unpair', { transaction_id: 'p1' })
    // The row does not say it is moved any more, and the open panel offers to sort it.
    expect(screen.queryByText('Moved to SBI savings')).not.toBeInTheDocument()
    expect(await screen.findByText('Categorise this transaction')).toBeInTheDocument()
    const [message, type, options] = toastSpy.mock.calls.at(-1)
    expect(message).toBe('Unpaired. Both transactions are waiting in Check.')
    expect(type).toBe('success')
    expect(options.action.label).toBe('Undo')
  })

  it.each([
    ['one side the user had labelled keeps its label', ['p2'], 'Unpaired. The SBI savings transaction is waiting in Check.'],
    ['the clicked side is the one waiting', ['p1'], 'Unpaired. The Kotak savings transaction is waiting in Check.'],
    ['neither is waiting', [], 'Unpaired.'],
  ])('the toast says what is waiting in Check when %s', async (_name, toSort, expected) => {
    unpairBody = { ...unpairBody, to_sort: toSort }
    renderPage(['/transactions?txn=p1'])
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Unpair' }))
    await waitFor(() => expect(toastSpy.mock.calls.at(-1)[0]).toBe(expected))
  })

  it('calling the payment something else re-reads the payment it was paired with', async () => {
    mockApi.patch.mockImplementation(async () => {
      paired = false
      return { id: 'a1', category: 'Food & Dining', subcategory: null, merchant: null, tags: [], confidence: 1, source: 'manual' }
    })
    const user = userEvent.setup()
    renderPage(['/transactions?txn=p1'])
    await screen.findByText(/Paired with the transaction on 3 Nov/)
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Category' }), 'Food & Dining')
    mockApi.get.mockClear()
    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(callsTo('/transactions/p2')).toHaveLength(1))
  })

  it('Undo from the toast pairs them again and the row says so again', async () => {
    renderPage(['/transactions?txn=p1'])
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Unpair' }))
    await screen.findByText('Categorise this transaction')
    const { action } = toastSpy.mock.calls.at(-1)[2]
    await act(async () => action.onClick())
    expect(mockApi.post).toHaveBeenLastCalledWith('/changes/tok/undo')
    expect(await screen.findByText(/Paired with the transaction on 3 Nov in SBI savings/)).toBeInTheDocument()
    expect(toastSpy.mock.calls.at(-1)[0]).toBe('Paired again')
  })

  it('says so when the unpair fails and leaves the pair as it was', async () => {
    mockApi.post.mockRejectedValue(Object.assign(new Error('That payment is not paired.'), { status: 409 }))
    renderPage(['/transactions?txn=p1'])
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Unpair' }))
    await waitFor(() => expect(toastSpy.mock.calls.at(-1)[1]).toBe('error'))
    expect(screen.getByText(/Paired with the transaction on 3 Nov/)).toBeInTheDocument()
  })
})

describe('Transactions layout and filter sheet', () => {
  it('is a page with its own heading, and Refresh is a named button beside it', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { level: 1, name: 'Transactions' })).toBeInTheDocument()
    await rowsSettled()
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled()
    expect(document.title).toBe('Transactions - Finance Copilot')
  })

  it('refreshing asks for the list again', async () => {
    const user = userEvent.setup()
    renderPage()
    await rowsSettled()
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(callsTo('/transactions?')).toHaveLength(2))
  })

  it('opens the filters in a sheet, sets the amount range there, and counts it on the button', async () => {
    const user = userEvent.setup()
    renderPage()
    await rowsSettled()
    await user.click(screen.getByRole('button', { name: 'Filter' }))
    const sheet = screen.getByRole('dialog', { name: 'Filter' })
    expect(within(sheet).getByRole('group', { name: 'Amount' })).toBeInTheDocument()
    await user.type(within(sheet).getByRole('spinbutton', { name: 'Minimum amount' }), '200')
    await user.click(within(sheet).getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog', { name: 'Filter' })).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Filter, 1' })).toBeInTheDocument()
    await waitFor(() => expect(new URLSearchParams(callsTo('/transactions?').at(-1).split('?')[1]).get('min_amount')).toBe('200'))
  })

  it('names every filter in use on the page, and each can be removed there', async () => {
    accountsServed = TWO_ACCOUNTS
    localStorage.setItem('fc_account_id', 'acc_k')
    const user = userEvent.setup()
    renderPage(['/transactions?category=Uncategorized'])
    await rowsSettled()
    const inUse = () => within(screen.getByRole('list', { name: 'Filters in use' }))
    // The month has its own select: it is not a chip.
    expect(inUse().queryByRole('button', { name: /November 2026/ })).not.toBeInTheDocument()
    // A visible edge, so a chip reads as something to press.
    expect(inUse().getByRole('button', { name: /No category/ })).toHaveClass('border-control!')
    await user.click(inUse().getByRole('button', { name: /No category.*remove filter/ }))
    await waitFor(() => expect(callsTo('/transactions?').at(-1)).not.toMatch(/category=/))
    expect(screen.queryByRole('list', { name: 'Filters in use' })).not.toBeInTheDocument()
    // Its button left with it: focus must not fall to the page.
    expect(screen.getByRole('searchbox', { name: 'Search transactions' })).toHaveFocus()
  })

  it('puts focus on the chip that takes the place of a removed one', async () => {
    const user = userEvent.setup()
    renderPage(['/transactions?category=Uncategorized&merchant=Cafe'])
    await rowsSettled()
    const inUse = () => within(screen.getByRole('list', { name: 'Filters in use' }))
    await user.click(inUse().getByRole('button', { name: /No category/ }))
    expect(inUse().getByRole('button', { name: /Cafe/ })).toHaveFocus()
  })

  it('changes the month from a select beside the search, in one choice', async () => {
    const user = userEvent.setup()
    renderPage()
    await rowsSettled()
    await user.selectOptions(screen.getByRole('combobox', { name: 'Period' }), '2026-10')
    await waitFor(() => expect(callsTo('/transactions?').at(-1)).toMatch(/month=2026-10/))
    await user.click(screen.getByRole('button', { name: 'Filter' }))
    expect(within(screen.getByRole('dialog', { name: 'Filter' })).queryByRole('combobox', { name: 'Period' })).not.toBeInTheDocument()
  })

  it('calls the missing category No category in the sheet', async () => {
    renderPage()
    await rowsSettled()
    expect(inFilter().getByRole('checkbox', { name: 'No category' })).toBeInTheDocument()
  })

  it('keeps the account and the category in the address, and no amount', async () => {
    accountsServed = TWO_ACCOUNTS
    const user = userEvent.setup()
    let address = ''
    function Address() { address = useLocation().search; return null }
    render(
      <MemoryRouter initialEntries={['/transactions']}>
        <PrivacyProvider><LedgerProvider><PeriodProvider><AnnotationJobProvider>
          <Transactions /><Address />
        </AnnotationJobProvider></PeriodProvider></LedgerProvider></PrivacyProvider>
      </MemoryRouter>,
    )
    await rowsSettled()
    await user.selectOptions(accountSelect(), 'acc_s')
    await user.click(inFilter().getByRole('checkbox', { name: 'No category' }))
    await user.type(inFilter().getByRole('spinbutton', { name: 'Minimum amount' }), '200')
    await waitFor(() => expect(new URLSearchParams(address).get('account')).toBe('acc_s'))
    expect(new URLSearchParams(address).get('category')).toBe('Uncategorized')
    expect(address).not.toMatch(/200|amount/)
  })

  it('offers an order in the filter sheet on a phone, where the headings are not there to press', async () => {
    const real = window.matchMedia
    window.matchMedia = query => ({ matches: /max-width: (639|1023)px/.test(query), media: query, addEventListener() {}, removeEventListener() {} })
    try {
      const user = userEvent.setup()
      renderPage()
      await rowsSettled()
      await user.selectOptions(inFilter().getByRole('combobox', { name: 'Sort by' }), 'amount asc')
      await waitFor(() => expect(callsTo('/transactions?').at(-1)).toMatch(/sort=amount&order=asc/))
    } finally {
      window.matchMedia = real
    }
  })

  it('lists the sources in the sheet as checkboxes and clears every filter from it', async () => {
    const user = userEvent.setup()
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path.startsWith('/transactions/facets') ? Promise.resolve({ categories: ['Food'], sources: ['manual', 'rag_direct', 'rag_prompted'] }) : base(path)
    ))
    renderPage(['/transactions'], { devMode: true })
    await rowsSettled()
    await user.click(screen.getByRole('button', { name: 'Filter' }))
    const sheet = screen.getByRole('dialog', { name: 'Filter' })
    const sources = within(sheet).getByRole('group', { name: /Source/ })
    expect(within(sources).getAllByRole('checkbox').map(c => c.closest('label').textContent)).toEqual(['you', 'from history'])
    await user.click(within(sources).getByRole('checkbox', { name: 'from history' }))
    expect(screen.getByRole('button', { name: 'Filter, 1' })).toBeInTheDocument()
    await user.click(within(sheet).getByRole('button', { name: 'Clear filters' }))
    expect(screen.getByRole('button', { name: 'Filter' })).toBeInTheDocument()
  })

  it('has no Source filter with dev mode off, and a ?source= link shows every transaction', async () => {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path.startsWith('/transactions/facets') ? Promise.resolve({ categories: ['Food'], sources: ['manual', 'llm'] }) : base(path)
    ))
    renderPage(['/transactions?source=llm'])
    await rowsSettled()
    expect(inFilter().queryByRole('group', { name: /Source/ })).not.toBeInTheDocument()
    for (const call of callsTo('/transactions')) expect(call).not.toContain('source=')
    expect(screen.queryByRole('button', { name: /^Filter, / })).not.toBeInTheDocument()
  })

  it('keeps a ?source= link and filters by it once dev mode is on', async () => {
    renderPage(['/transactions?source=llm'], { devMode: true })
    await rowsSettled()
    expect(callsTo('/transactions?').at(-1)).toContain('source=llm')
  })

  it('names the bulk category field, and applies with a primary button', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click((await rowsSettled())[0])
    expect(screen.getByRole('combobox', { name: 'Set category' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  })

  // The bulk bar leaves the page when the selection empties; focus must not fall to the page body.
  async function selectOne(user) {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/categories'
        ? Promise.resolve([{ id: 1, name: 'Food & Dining', parent_id: null }, { id: 2, name: 'Food Delivery', parent_id: 1 }])
        : base(path)
    ))
    renderPage()
    await user.click((await rowsSettled())[0])
  }

  it('sorts the selected payments in bulk, and puts focus on Select all when the bar goes', async () => {
    const user = userEvent.setup()
    mockApi.post.mockResolvedValue({ updated: 1, skipped: [] })
    await selectOne(user)
    await user.selectOptions(screen.getByRole('combobox', { name: 'Set category' }), 'Food & Dining › Food Delivery')
    await user.click(screen.getByRole('button', { name: 'Apply' }))
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-category', {
      transaction_ids: ['t1'], category: 'Food & Dining', subcategory: 'Food Delivery',
    })
    expect(toastSpy).toHaveBeenCalledWith('Categorised 1 transaction', 'success')
    // The count of best guesses is asked again: these may have been some of them.
    await waitFor(() => expect(callsTo('/transactions/summary').filter(p => p.includes('guess=true')).length).toBeGreaterThan(1))
    await waitFor(() => expect(screen.queryByText('1 selected')).not.toBeInTheDocument())
    expect(screen.getByRole('checkbox', { name: 'Select all' })).toHaveFocus()
  })

  it('puts focus on Select all when Clear empties the selection', async () => {
    const user = userEvent.setup()
    await selectOne(user)
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.queryByText('1 selected')).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Select all' })).toHaveFocus()
  })
})

describe('Transactions best guesses', () => {
  const GUESS = { ...TXNS[0], annotation_id: 'a1', category: 'Health', subcategory: null, source: 'llm', confidence: 0.4, tags: [], guess: true }

  function serve({ count = 1 } = {}) {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/transactions/summary') && path.includes('guess=true')) return Promise.resolve({ count, money_out: 300, money_in: 0 })
      if (path === '/transactions/t1') return Promise.resolve(GUESS)
      if (path.startsWith('/transactions?')) return Promise.resolve([GUESS])
      return base(path)
    })
  }

  it('says how many there are and shows only those, then all again', async () => {
    serve()
    const user = userEvent.setup()
    renderPage()
    await rowsSettled()
    const button = await screen.findByRole('button', { name: 'Best guesses, 1' })
    expect(button).toHaveAttribute('aria-pressed', 'false')
    await user.click(button)
    expect(button).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(callsTo('/transactions?').at(-1)).toMatch(/guess=true/))
    await user.click(button)
    await waitFor(() => expect(callsTo('/transactions?').at(-1)).not.toMatch(/guess=/))
  })

  it('has no button when nothing is a guess', async () => {
    serve({ count: 0 })
    renderPage()
    await rowsSettled()
    expect(screen.queryByRole('button', { name: /Best guesses/ })).not.toBeInTheDocument()
  })

  it('opens on the guesses from a ?guess=true link', async () => {
    serve()
    renderPage(['/transactions?guess=true'])
    await rowsSettled()
    expect(callsTo('/transactions?')[0]).toMatch(/guess=true/)
    expect(await screen.findByRole('button', { name: 'Best guesses, 1' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('takes the question mark off a transaction once a person has answered, and counts again', async () => {
    serve()
    mockApi.patch.mockResolvedValue({ id: 'a1', category: 'Health', subcategory: null, merchant: null, tags: [], confidence: 1, source: 'manual' })
    const user = userEvent.setup()
    renderPage()
    await rowsSettled()
    expect(await screen.findByText(', best guess')).toBeInTheDocument()
    await user.click(screen.getByText('Mystery'))
    await screen.findByText('As printed on the statement')
    const counted = () => callsTo('/transactions/summary').filter(p => p.includes('guess=true')).length
    const before = counted()
    // Another category is the form's answer, saved as any other.
    await user.selectOptions(screen.getByRole('combobox', { name: 'Category' }), 'Food & Dining')
    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(screen.queryByText(', best guess')).not.toBeInTheDocument())
    await waitFor(() => expect(counted()).toBeGreaterThan(before))
  })

  it('confirms a guess from its panel, with an Undo that brings it back', async () => {
    serve()
    let confirmed = false
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/transactions/t1' ? Promise.resolve(confirmed ? { ...GUESS, source: 'manual', confidence: 1, guess: false } : GUESS) : base(path)
    ))
    mockApi.post.mockImplementation(path => {
      confirmed = path.endsWith('/confirm')
      if (path === '/changes/u1/undo') return Promise.resolve({ restored: 1, transactions: ['t1'], left: [] })
      return Promise.resolve({ change_id: 'u1', reevaluated: [] })
    })
    const user = userEvent.setup()
    renderPage()
    await rowsSettled()
    await user.click(screen.getByText('Mystery'))
    await user.click(await screen.findByRole('button', { name: "Yes, that's right" }))
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/a1/confirm', { category: 'Health' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.queryByText(', best guess')).not.toBeInTheDocument())
    const [message, , options] = toastSpy.mock.calls.at(-1)
    expect(message).toBe('Confirmed Mystery as Health')
    await act(async () => { await options.action.onClick() })
    expect(mockApi.post).toHaveBeenCalledWith('/changes/u1/undo')
    expect(await screen.findByText(', best guess')).toBeInTheDocument()
  })
})

describe('Transactions not yet categorised in a month', () => {
  it('points to the month that answers a transfer question this month waits on', async () => {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/months/2026-11'
        ? Promise.resolve({ checklist: { uncategorised: { count: 1, other_months: ['2026-10'] } } })
        : base(path)
    ))
    const user = userEvent.setup()
    renderPage(['/transactions?category=Uncategorized'])
    await user.click(await screen.findByRole('button', { name: 'See October 2026' }))
    await waitFor(() => expect(callsTo('/transactions?').at(-1)).toMatch(/month=2026-10/))
    expect(screen.getByRole('combobox', { name: 'Period' })).toHaveFocus()
  })
})
