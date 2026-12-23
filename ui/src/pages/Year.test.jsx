import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import { Routes, Route, useLocation } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi, mockDownload } = vi.hoisted(() => ({ mockApi: { get: vi.fn() }, mockDownload: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mockApi, downloadFile: mockDownload }))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { ToastProvider } from '../contexts/ToastContext.jsx'
import { LedgerProvider } from '../contexts/LedgerContext.jsx'
import { PeriodProvider } from '../contexts/PeriodContext.jsx'
import Year from './Year.jsx'

const year = (key, start, end, kind) => ({ key, start, end, kind })
const YEARS = [
  year('2026-27', '2026-04-01', '2027-03-31', 'financial'),
  year('2025-26', '2025-04-01', '2026-03-31', 'financial'),
  year('2026', '2026-01-01', '2026-12-31', 'calendar'),
]

const month = (name, status, money_out = 0) => ({ month: name, status, money_in: money_out * 2, money_out, invested: 0 })
const item = (id, payee, amount, extra = {}) => ({
  id, date: '2026-05-03', payee, amount, category: 'Housing', subcategory: 'Rent', ref: '612345678901', account: 'Bank', guess: false, ...extra,
})

const DATA = {
  ...YEARS[0],
  so_far: true,
  count: 312,
  verdict: { money_in: 500000, money_out: 123456789, invested: 100000, kept: 0, other_in: 0, unsorted_in: 0 },
  categories: [{ category: 'Housing', net: 123000000, guess: 0 }, { category: 'Uncategorized', net: 456789, guess: 0 }],
  breakdown: { total: 123456789, extras: [] },
  guesses: { count: 1, money_out: 0 },
  months: [
    month('2026-04', 'missing'), month('2026-05', 'complete', 1000), month('2026-06', 'missing'),
    month('2026-07', 'partial', 2000), month('2026-08', 'complete', 3000),
    // The month today is in.
    month('2026-09', 'partial', 400),
  ],
  top_payees: [{ name: 'Oak Rentals', keys: ['OAK'], count: 4, total: 80000 }],
  evidence_to_check: 1,
  evidence: [
    {
      key: 'rent', label: 'Rent', direction: 'debit', total: 40000.5, count: 2, guesses: 1,
      items: [item('a', 'Oak Rentals', 20000.25), item('b', 'Oak Rentals', 20000.25, { guess: true, ref: null })],
      came_back: { total: 500, count: 1, items: [item('c', 'Flatmate', 500, { ref: '999900001111' })] },
    },
    {
      key: 'salary', label: 'Salary', direction: 'credit', total: 0, count: 0, guesses: 0, items: [],
      came_back: { total: 75, count: 1, items: [item('d', 'Employer', 75)] },
    },
  ],
}

let accounts
let years
let data
let fail
function route(path) {
  if (path === '/accounts') return Promise.resolve(accounts)
  if (path === '/transactions/months') return Promise.resolve({ months: data.months.filter(m => m.status !== 'missing').map(m => m.month) })
  if (fail === path) return Promise.reject(Object.assign(new Error('no'), { status: 500 }))
  if (path === '/years') return Promise.resolve({ years })
  if (path.startsWith('/years/')) return Promise.resolve({ ...data, ...years.find(y => path.endsWith(`/${y.key}`)) })
  return Promise.reject(new Error(path))
}

let location
function Where() { location = useLocation(); return null }

function open(url = '/money-map/year') {
  return render(
    <PrivacyProvider>
      <ToastProvider>
        <LedgerProvider>
          <PeriodProvider>
            <MemoryRouter initialEntries={[url]}>
              <Where />
              <Routes>
                <Route path="money-map/year/:year?" element={<Year />} />
                <Route path="*" element={<p>elsewhere</p>} />
              </Routes>
            </MemoryRouter>
          </PeriodProvider>
        </LedgerProvider>
      </ToastProvider>
    </PrivacyProvider>,
  )
}

// The title is there before the year's figures are: wait for both.
async function title(name) {
  await screen.findByRole('region', { name: 'In and out' })
  return screen.findByRole('heading', { level: 1, name })
}
const region = name => screen.getByRole('region', { name })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-09-15T12:00:00'))
  accounts = []
  years = YEARS
  data = DATA
  fail = null
  mockApi.get.mockReset().mockImplementation(route)
  mockDownload.mockReset().mockResolvedValue()
})
afterEach(() => vi.useRealTimers())

describe('Year', () => {
  it('opens the latest April to March year and says what it covers', async () => {
    open()
    await title('April 2026 to March 2027')
    expect(mockApi.get).toHaveBeenCalledWith('/years/2026-27')
    expect(screen.getByText('So far, 312 transactions')).toBeInTheDocument()
    // June sits between months with statements. April is before the first and September after the last.
    expect(await screen.findByText('No statement for June.')).toBeInTheDocument()
    expect(screen.getByText('Statements cover only part of July.')).toBeInTheDocument()
  })

  it('shows in and out, what was spent and the payees', async () => {
    open()
    await title('April 2026 to March 2027')
    const inOut = within(region('In and out'))
    for (const word of ['Came in', 'Spent', 'Saved', 'Left']) expect(inOut.getByText(word)).toBeInTheDocument()
    expect(inOut.getByText('₹12,34,56,789')).toBeInTheDocument()
    expect(inOut.getByText('−₹12,30,56,789')).toBeInTheDocument()
    const went = within(region('Where it went'))
    expect(went.getByText('Housing')).toBeInTheDocument()
    expect(went.getByText('No category')).toBeInTheDocument()
    expect(went.queryByRole('link')).toBeNull()
    expect(within(region('Where you spent most')).getByRole('link', { name: /Oak Rentals/ }))
      .toHaveAttribute('href', '/transactions?payee_key=OAK&month=all')
  })

  it('opens a month on Money Map from its column', async () => {
    open()
    await title('April 2026 to March 2027')
    const column = screen.getByRole('button', { name: /^August, / })
    expect(column).not.toHaveAttribute('aria-pressed')
    fireEvent.click(column)
    expect(location.pathname).toBe('/money-map/2026-08')
    expect(location.state).toEqual({ focusTitle: true })
  })

  it('opens the month over all accounts, as the year counts it', async () => {
    accounts = [{ id: 'a', account_label: 'One' }, { id: 'b', account_label: 'Two' }]
    localStorage.setItem('fc_account_id', 'a')
    open()
    await title('April 2026 to March 2027')
    expect(screen.getByText('So far, 312 transactions, all accounts')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^August, / }))
    expect(localStorage.getItem('fc_account_id')).toBeNull()
  })

  it('picks another year through the address', async () => {
    open()
    await title('April 2026 to March 2027')
    const picker = screen.getByRole('combobox', { name: 'Year' })
    expect([...picker.querySelectorAll('optgroup')].map(g => g.label)).toEqual(['April to March', 'January to December'])
    fireEvent.change(picker, { target: { value: '2026' } })
    await title('2026')
    expect(location.pathname).toBe('/money-map/year/2026')
  })

  it.each(['1999', 'nonsense'])('says so for the year %s and offers the latest', async key => {
    open(`/money-map/year/${key}`)
    expect(await screen.findByText('There are no transactions for that year.')).toBeInTheDocument()
    expect(mockApi.get).not.toHaveBeenCalledWith(`/years/${key}`)
    expect(screen.getByRole('link', { name: 'Show April 2026 to March 2027' })).toHaveAttribute('href', '/money-map/year/2026-27')
  })

  it('never shows one year figures under the title of another', async () => {
    open()
    await title('April 2026 to March 2027')
    mockApi.get.mockImplementation(path => (path === '/years/2026' ? new Promise(() => {}) : route(path)))
    fireEvent.change(screen.getByRole('combobox', { name: 'Year' }), { target: { value: '2026' } })
    expect(await screen.findByRole('heading', { level: 1, name: '2026' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'In and out' })).toBeNull()
    expect(screen.queryByText(/312 transactions/)).toBeNull()
  })

  it('gives Saved and Left in the figures table', async () => {
    data = { ...DATA, months: [{ month: '2026-05', status: 'complete', money_in: 9000, money_out: 4000, invested: 1500 }] }
    open()
    await title('April 2026 to March 2027')
    const shown = screen.getByText('Show the figures').closest('details')
    shown.open = true
    fireEvent(shown, new Event('toggle'))
    const table = within(shown).getByRole('table')
    expect(within(table).getAllByRole('columnheader').map(h => h.textContent)).toEqual(['Month', 'Came in', 'Spent', 'Saved', 'Left'])
    expect(within(table).getAllByRole('cell').map(c => c.textContent)).toEqual(['₹9,000', '₹4,000', '₹1,500', '₹3,500'])
  })

  it('says the faded part is a guess, and names money taken off for what it is', async () => {
    data = {
      ...DATA,
      verdict: { ...DATA.verdict, money_out: 1000 },
      categories: [{ category: 'Housing', net: 1500, guess: 700 }],
      breakdown: { total: 1000, extras: [] },
    }
    open()
    await title('April 2026 to March 2027')
    const went = within(region('Where it went'))
    expect(went.getByText(/The faded part/)).toHaveTextContent('The faded part, ₹700, is our best guess.')
    expect(went.getByText('Refunds of earlier spending, taken off')).toBeInTheDocument()
  })

  it('says nothing about columns when there is nothing to draw', async () => {
    data = { ...DATA, months: [month('2026-04', 'partial'), month('2026-05', 'complete')] }
    open()
    await title('April 2026 to March 2027')
    expect(screen.queryByText(/striped month|Choose a month/)).toBeNull()
  })

  it.each([
    [2, 3, '3 of these are best guesses', true],
    [0, 3, '3 of these are best guesses', false],
  ])('counts every guess, money that came back too, with %i left to check', async (left, all, words, linked) => {
    data = {
      ...DATA,
      evidence_to_check: left,
      evidence: [{
        ...DATA.evidence[0],
        items: [item('a', 'Oak', 1, { guess: true }), item('b', 'Oak', 1, { guess: true })],
        came_back: { total: 1, count: 1, items: [item('c', 'Flatmate', 1, { guess: true })] },
      }],
    }
    expect(all).toBe(3)
    open()
    await title('April 2026 to March 2027')
    expect(screen.getByText(words)).toBeInTheDocument()
    expect(Boolean(screen.queryByRole('link', { name: words }))).toBe(linked)
  })

  it('ties the note about the file to the button that saves it', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    open()
    await title('April 2026 to March 2027')
    const save = screen.getByRole('button', { name: 'Save as CSV' })
    expect(save).toHaveAccessibleDescription('The file has the amounts.')
    expect(save.nextElementSibling).toHaveTextContent('The file has the amounts.')
  })

  it('sends a person with no statements to add one', async () => {
    years = []
    open()
    expect(await screen.findByRole('link', { name: 'Add statement' })).toHaveAttribute('href', '/add')
  })

  it.each(['/years', '/years/2026-27'])('offers to try again when %s does not load', async path => {
    fail = path
    open()
    const retry = await screen.findByRole('button', { name: /retry|try again/i })
    fail = null
    fireEvent.click(retry)
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus()
    await title('April 2026 to March 2027')
  })

  it('draws one column for a year with one month', async () => {
    data = { ...DATA, so_far: false, months: [month('2026-04', 'missing'), month('2026-05', 'complete', 1000), month('2026-06', 'missing')] }
    open()
    await title('April 2026 to March 2027')
    expect(screen.getAllByRole('button', { name: /, ₹/ })).toHaveLength(1)
    expect(screen.getByText('312 transactions')).toBeInTheDocument()
    expect(screen.queryByText(/No statement for/)).toBeNull()
  })

  it('lists the evidence for tax papers and opens a group', async () => {
    open()
    await title('April 2026 to March 2027')
    const tax = within(region('For your tax papers'))
    expect(tax.getByText('Totals of what your statements show. What counts for tax is for you or your accountant to decide.')).toBeInTheDocument()
    expect(tax.getByRole('link', { name: '1 of these is a best guess' })).toHaveAttribute('href', '/check')
    const rent = tax.getByRole('button', { name: /^Rent 2 transactions ₹40,000\.50/ })
    expect(rent).toHaveAttribute('aria-expanded', 'false')
    expect(tax.getByText(/came back/)).toHaveTextContent('₹500.00 came back (1 transaction)')
    expect(tax.getByText(/went back out/)).toHaveTextContent('₹75.00 went back out (1 transaction)')
    // Closed on screen, open on paper.
    const rows = document.getElementById(rent.getAttribute('aria-controls'))
    expect(rows).toHaveClass('hidden', 'print:block')
    fireEvent.click(rent)
    expect(rent).toHaveAttribute('aria-expanded', 'true')
    expect(rows).not.toHaveClass('hidden')
    const table = within(tax.getByRole('table', { name: 'Rent' }))
    expect(table.getAllByRole('columnheader').map(h => h.textContent)).toEqual(['Date', 'Payee', 'Reference', 'Amount'])
    expect(table.getAllByText('612345678901')).toHaveLength(1)
    expect(table.getByText('Best guess')).toBeInTheDocument()
    expect(table.getByText('Flatmate')).toBeInTheDocument()
  })

  it('says nothing about money coming back when the server lists none', async () => {
    data = { ...DATA, evidence: [{ ...DATA.evidence[0], came_back: undefined }] }
    open()
    await title('April 2026 to March 2027')
    expect(screen.queryByText(/came back|went back/)).toBeNull()
  })

  it('has no file to save when no group has anything', async () => {
    data = { ...DATA, evidence: [] }
    open()
    await title('April 2026 to March 2027')
    const tax = within(region('For your tax papers'))
    expect(tax.getByText('Nothing in this year falls under these headings.')).toBeInTheDocument()
    expect(tax.queryByRole('button', { name: 'Save as CSV' })).toBeNull()
    expect(tax.getByRole('button', { name: 'Print' })).toBeInTheDocument()
  })

  it('saves the CSV through the token aware download, and prints', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => {})
    open()
    await title('April 2026 to March 2027')
    expect(screen.queryByText('The file has the amounts.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(print).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Save as CSV' }))
    await screen.findByRole('button', { name: 'Save as CSV' })
    expect(mockDownload).toHaveBeenCalledWith('/years/2026-27/evidence.csv', 'evidence-2026-27.csv')
    print.mockRestore()
  })

  it('masks figures and references when amounts are hidden, and says the file has them', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    const { container } = open()
    await title('April 2026 to March 2027')
    expect(screen.getByText('The file has the amounts.')).toBeInTheDocument()
    expect(container.textContent).not.toContain('612345678901')
    expect(container.textContent).not.toContain('999900001111')
    for (const node of container.querySelectorAll('span, td')) {
      if (!node.children.length && /₹\d/.test(node.textContent)) expect(node).toHaveAttribute('data-privacy-mask')
    }
  })
})
