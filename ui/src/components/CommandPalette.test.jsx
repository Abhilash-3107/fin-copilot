import { StrictMode } from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { useLocation } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { LedgerProvider } from '../contexts/LedgerContext.jsx'
import CommandPalette from './CommandPalette.jsx'
import { Drawer } from './ui'

function renderPalette() {
  return render(
    <PrivacyProvider>
      <MemoryRouter>
        <CommandPalette />
      </MemoryRouter>
    </PrivacyProvider>
  )
}

function openPalette() {
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
}

describe('CommandPalette', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/transactions')) return Promise.resolve([
        { id: 't1', txn_date: '2026-01-05', amount: 1200, debit_credit: 'debit', raw_description: 'UPI/SWIGGY/5015/order', merchant: 'Swiggy', payee: 'Swiggy' },
      ])
      if (path.startsWith('/people')) return Promise.resolve([{ id: 'p1', name: 'Meena', upi: 'meena' }])
      if (path.startsWith('/groups')) return Promise.resolve([{ id: 'g1', name: 'Goa Trip' }])
      return Promise.resolve([])
    })
  })

  it('is hidden until Cmd-K is pressed', () => {
    renderPalette()
    expect(screen.queryByPlaceholderText(/Search or jump/)).not.toBeInTheDocument()
    openPalette()
    expect(screen.getByPlaceholderText(/Search or jump/)).toBeInTheDocument()
  })

  it('shows jump-to-page results with no query', () => {
    renderPalette()
    openPalette()
    expect(screen.getByText('Go to')).toBeInTheDocument()
    for (const name of ['This month', 'Money Map', 'Check', 'Transactions', 'People', 'Statements', 'Add statement', 'Settings']) {
      expect(screen.getByText(name)).toBeInTheDocument()
    }
    expect(screen.queryByText('Dashboard')).not.toBeInTheDocument()
    expect(screen.queryByText('Teach Me')).not.toBeInTheDocument()
  })

  it('still finds a screen by the name it had', () => {
    renderPalette()
    openPalette()
    const field = screen.getByPlaceholderText(/Search or jump/)
    for (const [typed, found] of [['dashboard', 'This month'], ['insights', 'Money Map'], ['teach', 'Check'], ['transactions', 'Transactions'], ['upload', 'Add statement'], ['add statement', 'Add statement']]) {
      fireEvent.change(field, { target: { value: typed } })
      expect(screen.getByRole('option', { name: new RegExp(found) })).toBeInTheDocument()
    }
  })

  it('searches across transactions, people and groups', async () => {
    renderPalette()
    openPalette()
    fireEvent.change(screen.getByPlaceholderText(/Search or jump/), { target: { value: 'swiggy' } })
    await waitFor(() => expect(screen.getByText('Transactions')).toBeInTheDocument())
    expect(screen.getByText('Swiggy')).toBeInTheDocument()
    expect(screen.getByText('Meena')).toBeInTheDocument()
    expect(screen.getByText('Goa Trip')).toBeInTheDocument()
  })

  it('puts the cursor in the search field under React StrictMode, so typing works in dev', async () => {
    render(
      <StrictMode>
        <PrivacyProvider>
          <MemoryRouter>
            <button>Search</button>
            <CommandPalette />
          </MemoryRouter>
        </PrivacyProvider>
      </StrictMode>,
    )
    // Opened from a control (the top bar's search field), so there is an opener whose focus a remount could restore.
    screen.getByRole('button', { name: 'Search' }).focus()
    openPalette()
    const input = screen.getByPlaceholderText(/Search or jump/)
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'swiggy' } })
    expect(await screen.findByText('Meena')).toBeInTheDocument()
  })

  it('closes on Escape', () => {
    renderPalette()
    openPalette()
    fireEvent.keyDown(screen.getByPlaceholderText(/Search or jump/), { key: 'Escape' })
    expect(screen.queryByPlaceholderText(/Search or jump/)).not.toBeInTheDocument()
  })
})

describe('CommandPalette and privacy mode', () => {
  function search() {
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    fireEvent.change(screen.getByPlaceholderText(/Search or jump/), { target: { value: 'swiggy' } })
  }

  beforeEach(() => {
    localStorage.clear()
    mockApi.get.mockImplementation(path => Promise.resolve(path.startsWith('/transactions')
      ? [{ id: 't1', txn_date: '2026-01-05', amount: 1200, debit_credit: 'debit', raw_description: 'UPI/SWIGGY/5015/order', merchant: 'Swiggy', payee: 'Swiggy' }]
      : []))
  })

  it('shows the amount of a payment it finds', async () => {
    renderPalette()
    search()
    const amount = await screen.findByText('−₹1,200')
    expect(amount).not.toHaveClass('blur-[max(5px,0.3em)]')
  })

  it('blurs and labels that amount when privacy mode is on', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    renderPalette()
    search()
    const amount = await screen.findByText('−₹1,200')
    expect(amount).toHaveClass('blur-[max(5px,0.3em)]')
    expect(amount).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByText('Amount hidden')).toBeInTheDocument()
  })
})

describe('CommandPalette results', () => {
  const SWIGGY = (id, day, amount, extra = {}) => ({
    id, txn_date: `2026-01-${day}`, amount, debit_credit: 'debit', raw_description: `UPI/SWIGGY/${id}`,
    merchant: 'Swiggy', payee: 'Swiggy', payee_all: 'Swiggy', counterparty_key: 'SWIGGY', ...extra,
  })

  function Where() {
    const { pathname, search } = useLocation()
    return <p data-testid="where">{pathname + search}</p>
  }

  function renderWithLocation() {
    return render(
      <PrivacyProvider>
        <MemoryRouter initialEntries={['/month']}>
          <CommandPalette />
          <Where />
        </MemoryRouter>
      </PrivacyProvider>,
    )
  }

  async function search(term) {
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: term } })
    await waitFor(() => expect(screen.queryAllByRole('option').length).toBeGreaterThan(0))
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mockApi.get.mockImplementation(path => {
      if (path.startsWith('/transactions')) return Promise.resolve([
        SWIGGY('t1', '05', 1200), SWIGGY('t2', '09', 300), SWIGGY('t3', '12', 450),
        { id: 't4', txn_date: '2026-01-20', amount: 90, debit_credit: 'debit', raw_description: 'UPI/NEHA', payee: 'Neha Gupta', payee_all: 'Neha Gupta', counterparty_key: 'NEHA GUPTA' },
      ])
      if (path.startsWith('/people')) return Promise.resolve([{ id: 'p1', name: 'Neha Gupta', upi: 'neha.gupta@paytm' }])
      if (path.startsWith('/groups')) return Promise.resolve([])
      return Promise.resolve([])
    })
  })

  it('is a labelled dialog with a combobox over a listbox, and the arrows move aria-activedescendant', async () => {
    renderWithLocation()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(screen.getByRole('dialog', { name: 'Search' })).toHaveAttribute('aria-modal', 'true')
    const box = screen.getByRole('combobox')
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    const first = screen.getAllByRole('option')[0]
    expect(box).toHaveAttribute('aria-activedescendant', first.id)
    expect(first).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    const second = screen.getAllByRole('option')[1]
    expect(box).toHaveAttribute('aria-activedescendant', second.id)
    expect(second).toHaveAttribute('aria-selected', 'true')
  })

  it('opens from the top bar event too', async () => {
    renderWithLocation()
    act(() => { window.dispatchEvent(new Event('fc:open-palette')) })
    expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument()
  })

  it.each([
    ['model', 'Categorising', 'categorising'], ['sorting', 'Categorising', 'categorising'], ['developer', 'Categorising', 'categorising'],
    ['categories', 'Categories', 'categories'], ['rules', 'Payees and rules', 'rules'], ['backup', 'Your data', 'data'], ['changes', 'Changes', 'changes'],
    ['dark mode', 'Appearance', 'appearance'], ['theme', 'Appearance', 'appearance'],
  ])('finds Settings by the word %s and opens %s', async (word, label, view) => {
    renderWithLocation()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: word } })
    fireEvent.click(await screen.findByRole('option', { name: `Settings - ${label}` }))
    expect(screen.getByTestId('where').textContent).toBe(`/settings/${view}`)
  })

  it('fits a phone: its prompt is short', () => {
    renderWithLocation()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(screen.getByRole('combobox').getAttribute('placeholder').length).toBeLessThanOrEqual(34)
  })

  it('opens the exact payment, not a text search', async () => {
    renderWithLocation()
    await search('swiggy')
    fireEvent.click(screen.getByRole('option', { name: /05 Jan/ }))
    expect(screen.getByTestId('where')).toHaveTextContent('/transactions?txn=t1')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows repeated payees once, as a result that filters to the payee across all months', async () => {
    renderWithLocation()
    await search('swiggy')
    const payee = screen.getByRole('option', { name: /Swiggy - all transactions/ })
    fireEvent.click(payee)
    const where = screen.getByTestId('where').textContent
    expect(where).toMatch(/^\/transactions\?/)
    const params = new URLSearchParams(where.split('?')[1])
    expect(params.getAll('payee_key')).toEqual(['SWIGGY'])
    expect(params.get('month')).toBe('all')
    expect(params.has('q')).toBe(false)
  })

  it('does not summarise a payee that appears once', async () => {
    renderWithLocation()
    await search('neha')
    expect(screen.queryByRole('option', { name: /1 payments?\b/ })).not.toBeInTheDocument()
  })

  it('a person result filters to their payments across all months, never a text search', async () => {
    renderWithLocation()
    await search('neha')
    fireEvent.click(screen.getByRole('option', { name: /Neha Gupta\s*person/ }))
    const params = new URLSearchParams(screen.getByTestId('where').textContent.split('?')[1])
    expect(params.get('person')).toBe('neha.gupta@paytm')
    expect(params.get('month')).toBe('all')
    expect(params.has('q')).toBe(false)
  })

  it('says search failed, quietly, with a Retry', async () => {
    mockApi.get.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')))
    renderWithLocation()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'swiggy' } })
    expect(await screen.findByText(/Couldn't search just now/)).toBeInTheDocument()
    expect(screen.queryByText('No matches.')).not.toBeInTheDocument()
    mockApi.get.mockImplementation(() => Promise.resolve([]))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No matches.')).toBeInTheDocument()
  })

  it('gives focus back to what had it when it closes', () => {
    render(
      <PrivacyProvider>
        <MemoryRouter>
          <button>Before</button>
          <CommandPalette />
        </MemoryRouter>
      </PrivacyProvider>,
    )
    const before = screen.getByRole('button', { name: 'Before' })
    before.focus()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(screen.getByRole('combobox')).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    expect(before).toHaveFocus()
  })

  it('names the account of each payment found when there are two accounts, and only then', async () => {
    const row = { id: 't1', txn_date: '2026-01-05', amount: 1200, debit_credit: 'debit', raw_description: 'UPI/SWIGGY/5015/order', merchant: 'Swiggy', payee: 'Swiggy', account_label: 'SBI savings' }
    const serve = accounts => mockApi.get.mockImplementation(path => {
      if (path === '/accounts') return Promise.resolve(accounts)
      if (path === '/transactions/months') return Promise.resolve({ months: ['2026-01'] })
      if (path.startsWith('/transactions')) return Promise.resolve([row])
      return Promise.resolve([])
    })
    const search = async () => {
      render(
        <PrivacyProvider>
          <LedgerProvider>
            <MemoryRouter><CommandPalette /></MemoryRouter>
          </LedgerProvider>
        </PrivacyProvider>
      )
      openPalette()
      fireEvent.change(screen.getByPlaceholderText(/Search or jump/), { target: { value: 'swiggy' } })
      await screen.findByText('Swiggy')
    }
    serve([{ id: 'a1', account_label: 'Kotak savings' }, { id: 'a2', account_label: 'SBI savings' }])
    await search()
    await waitFor(() => expect(screen.getByText(/· SBI savings/)).toBeInTheDocument())
  })

  it('does not name the account with a single account', async () => {
    mockApi.get.mockImplementation(path => {
      if (path === '/accounts') return Promise.resolve([{ id: 'a1', account_label: 'Kotak savings' }])
      if (path === '/transactions/months') return Promise.resolve({ months: ['2026-01'] })
      if (path.startsWith('/transactions')) return Promise.resolve([{ id: 't1', txn_date: '2026-01-05', amount: 1200, debit_credit: 'debit', raw_description: 'x', payee: 'Swiggy', account_label: 'Kotak savings' }])
      return Promise.resolve([])
    })
    render(
      <PrivacyProvider>
        <LedgerProvider>
          <MemoryRouter><CommandPalette /></MemoryRouter>
        </LedgerProvider>
      </PrivacyProvider>
    )
    openPalette()
    fireEvent.change(screen.getByPlaceholderText(/Search or jump/), { target: { value: 'swiggy' } })
    await screen.findByText('Swiggy')
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/accounts'))
    await new Promise(r => setTimeout(r, 30))
    expect(screen.queryByText(/Kotak savings/)).not.toBeInTheDocument()
  })
})

describe('CommandPalette over an open modal dialog', () => {
  function Scene({ onClose = () => {} }) {
    return (
      <PrivacyProvider>
        <MemoryRouter>
          <Drawer open title="Annotate payment" onClose={onClose}>
            <textarea aria-label="Note" />
          </Drawer>
          <CommandPalette />
        </MemoryRouter>
      </PrivacyProvider>
    )
  }

  // A modal dialog makes everything outside it inert, so a palette drawn in the page would
  // look open but take no key: the text would land in the drawer's note field.
  it('is drawn inside the open dialog and takes the typed text', () => {
    render(<Scene />)
    const drawer = screen.getByRole('dialog', { name: 'Annotate payment' })
    const note = screen.getByRole('textbox', { name: 'Note' })
    note.focus()
    fireEvent.keyDown(note, { key: 'k', metaKey: true })
    const palette = screen.getByRole('dialog', { name: 'Search' })
    expect(drawer).toContainElement(palette)
    const input = screen.getByRole('combobox')
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'swig' } })
    expect(input).toHaveValue('swig')
    expect(note).toHaveValue('')
  })

  it('closes first on Escape, then the dialog on the next Escape, and hands focus back to the note field', () => {
    const onClose = vi.fn()
    render(<Scene onClose={onClose} />)
    const note = screen.getByRole('textbox', { name: 'Note' })
    note.focus()
    fireEvent.keyDown(note, { key: 'k', metaKey: true })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Search' })).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(note).toHaveFocus()
    fireEvent.keyDown(note, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
