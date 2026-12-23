import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { DevModeOn } from '../test/devMode.jsx'
import TransactionTable from './TransactionTable.jsx'

const BASE = {
  txn_date: '2026-01-15', amount: 250, debit_credit: 'debit', upi_meta: null,
  payee: 'Chai Wala Corner', note: null, channel: null,
}
const ROWS = [
  { ...BASE, id: 't1', raw_description: 'UPI/CHAI WALA CORNER/501571919522/PAYTM QR/chai', note: 'chai and samosa', channel: 'UPI' },
  { ...BASE, id: 't2', raw_description: 'NEFT/HDFC CREDIT CARD PAYMENT', payee: 'Rent', channel: 'NEFT' },
  { ...BASE, id: 't3', raw_description: 'SOME BANK LINE 123', payee: 'SOME BANK LINE 123', debit_credit: 'credit' },
]

function renderTable(props = {}, Component = TransactionTable) {
  return render(
    <PrivacyProvider>
      <Component transactions={ROWS} onSelect={() => {}} {...props} />
    </PrivacyProvider>
  )
}

describe('TransactionTable rows', () => {
  const Component = TransactionTable
  const row = text => screen.getByText(text).closest('tr, li')

  it('leads with the payee and puts the note beneath, on one line with the account', () => {
    renderTable({ showAccount: true, transactions: ROWS.map(t => ({ ...t, account_label: 'Everyday' })) }, Component)
    const first = row('Chai Wala Corner')
    const second = within(first).getByText('chai and samosa · Everyday')
    expect(second).toHaveClass('truncate')
    // How it was paid is on the transaction's own panel.
    expect(screen.queryByText(/UPI|NEFT/)).not.toBeInTheDocument()
  })

  it('shows the main name of a category only, and in developer mode says Not categorised once', () => {
    renderTable({
      transactions: [ROWS[0], ROWS[1]],
      annotationMap: { t1: { category: 'Food', subcategory: 'Cafe', source: 'manual', confidence: 1 } },
    }, ({ ...p }) => <DevModeOn><TransactionTable {...p} /></DevModeOn>)
    expect(within(row('Chai Wala Corner')).getByText('Food')).toBeInTheDocument()
    expect(screen.queryByText(/Cafe/)).not.toBeInTheDocument()
    expect(within(row('Rent')).getAllByText('Not categorised')).toHaveLength(1)
  })

  it('does not print the bank line on the row', () => {
    renderTable({}, Component)
    expect(screen.queryByText(/501571919522/)).not.toBeInTheDocument()
    expect(screen.queryByText(/HDFC CREDIT CARD/)).not.toBeInTheDocument()
  })

  it('falls back to the printed line as the lead when nothing was parsed, with no second line', () => {
    renderTable({}, Component)
    const third = row('SOME BANK LINE 123')
    expect(within(third).queryByText(/·/)).not.toBeInTheDocument()
  })

  it('shows money out as a bare figure and money in with a plus', () => {
    renderTable({}, Component)
    const debit = within(row('Rent')).getByText('₹250.00')
    const credit = within(row('SOME BANK LINE 123')).getByText('+₹250.00')
    expect(debit.className).not.toMatch(/red/)
    expect(credit).toHaveClass('text-positive')
  })

  it('opens the row on click', async () => {
    const onSelect = vi.fn()
    renderTable({ onSelect }, Component)
    await userEvent.setup().click(screen.getByText('Rent'))
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 't2' }))
  })
})

describe('TransactionTable paired rows', () => {
  const Component = TransactionTable
  const PAIRED = [
    {
      ...BASE, id: 'p1', raw_description: 'IMPS/P2P/TRANSFER/TO OWN SBI SAVINGS', payee: 'To Own Sbi Savings',
      channel: 'IMPS', note: null,
      transfer: { transaction_id: 'p2', direction: 'to', account_label: 'SBI savings', txn_date: '2026-01-15', text: 'Moved to SBI savings' },
    },
    {
      ...BASE, id: 'p2', raw_description: 'IMPS/FROM KOTAK', payee: 'From Kotak', debit_credit: 'credit', channel: 'IMPS', note: 'monthly',
      transfer: { transaction_id: 'p1', direction: 'from', account_label: 'Kotak savings', txn_date: '2026-01-15', text: 'Moved from Kotak savings' },
    },
  ]

  it('says where the money went before the note and channel', () => {
    render(<PrivacyProvider><Component transactions={PAIRED} onSelect={() => {}} /></PrivacyProvider>)
    expect(screen.getByText('Moved to SBI savings').parentElement).toHaveTextContent('Moved to SBI savings')
    expect(screen.getByText('Moved from Kotak savings').parentElement).toHaveTextContent('Moved from Kotak savings · monthly')
  })

  it('says nothing extra on a payment that is not paired', () => {
    renderTable({}, Component)
    expect(screen.queryByText(/Moved/)).not.toBeInTheDocument()
  })

  it('shows no confidence for a pair, as for a hand label', () => {
    const annotationMap = { p1: { category: 'Self Transfers', subcategory: 'Self Transfer', source: 'pair', confidence: 1 } }
    render(<DevModeOn><PrivacyProvider><Component transactions={PAIRED} annotationMap={annotationMap} onSelect={() => {}} /></PrivacyProvider></DevModeOn>)
    expect(screen.getByText('paired')).toBeInTheDocument()
    expect(screen.queryByText('100%')).not.toBeInTheDocument()
  })
})

describe('TransactionTable rows waiting on a pair', () => {
  const Component = TransactionTable
  const WAITING = [
    { ...BASE, id: 'w1', raw_description: 'NEFT/N123456789/ABHI B', payee: 'Abhi B', channel: 'NEFT', waiting_on_pair: true },
    { ...BASE, id: 'w2', raw_description: 'UPI/SWIGGY/1/UPI', payee: 'Swiggy', channel: 'UPI', waiting_on_pair: false },
  ]
  const annotationMap = {
    w1: { category: 'Investments', subcategory: 'Mutual Funds', source: 'llm', confidence: 0.97 },
    w2: { category: 'Food & Dining', subcategory: 'Restaurants', source: 'llm', confidence: 0.97 },
  }
  const renderWaiting = () => render(
    <PrivacyProvider><Component transactions={WAITING} annotationMap={annotationMap} onSelect={() => {}} /></PrivacyProvider>
  )

  it('says in plain words that it is not sorted and keeps the guess as small text', () => {
    renderWaiting()
    const row = screen.getByText('Abhi B').closest('tr, li')
    expect(within(row).getByText('Not categorised - maybe a move between your accounts')).toBeInTheDocument()
    expect(within(row).queryByText(/Guess was/)).not.toBeInTheDocument() // the panel says it
    expect(within(row).queryByText('Investments › Mutual Funds')).not.toBeInTheDocument()
  })

  it('shows no source or confidence of its own: the guess is not an answer', () => {
    renderWaiting()
    const row = screen.getByText('Abhi B').closest('tr, li')
    expect(within(row).queryByText('not categorised')).not.toBeInTheDocument()
    expect(within(row).queryByText('llm')).not.toBeInTheDocument()
    expect(within(row).queryByText('97%')).not.toBeInTheDocument()
  })

  it('shows the category of a payment that is not waiting as before', () => {
    renderWaiting()
    const row = screen.getByText('Swiggy').closest('tr, li')
    expect(within(row).getByText('Food & Dining')).toBeInTheDocument()
    expect(within(row).queryByText(/Not categorised/)).not.toBeInTheDocument()
  })
})

describe('TransactionTable header', () => {
  it('names the first column Payee', () => {
    renderTable()
    expect(screen.getByRole('columnheader', { name: 'Payee' })).toBeInTheDocument()
  })
})

describe('TransactionTable from the keyboard and a screen reader', () => {
  it('opens a row with Enter, and a checkbox in the row is its own', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onToggle = vi.fn()
    renderTable({ onSelect, selectable: true, selected: new Set(), onToggle, onToggleAll: () => {} })
    const row = screen.getByRole('row', { name: /Chai Wala Corner/ })
    row.focus()
    await user.keyboard('{Enter}')
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 't1' }))

    onSelect.mockClear()
    await user.click(within(row).getByRole('checkbox', { name: 'Select transaction' }))
    expect(onToggle).toHaveBeenCalledWith('t1')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('marks the open payment as the current row', () => {
    renderTable({ activeId: 't2' })
    expect(screen.getByRole('row', { name: /Rent/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('row', { name: /Chai Wala Corner/ })).not.toHaveAttribute('aria-current')
  })

  it('says which column it is sorted by, and sorts from the header button', async () => {
    const user = userEvent.setup()
    const onSort = vi.fn()
    renderTable({ sort: 'amount', order: 'desc', onSort })
    expect(screen.getByRole('columnheader', { name: /Amount/ })).toHaveAttribute('aria-sort', 'descending')
    expect(screen.getByRole('columnheader', { name: /Date/ })).toHaveAttribute('aria-sort', 'none')
    await user.click(within(screen.getByRole('columnheader', { name: /Date/ })).getByRole('button'))
    expect(onSort).toHaveBeenCalledWith('date')
  })

  it('shows a mixed selection on Select all as indeterminate', () => {
    renderTable({ selectable: true, selected: new Set(['t1']), onToggle: () => {}, onToggleAll: () => {} })
    const all = screen.getByRole('checkbox', { name: 'Select all' })
    expect(all.indeterminate).toBe(true)
    expect(all).not.toBeChecked()
  })

  it('tells how sure a guess was in words and in the right tone, and nothing for a hand label', () => {
    const rows = [
      { ...BASE, id: 'a', payee: 'Alpha' }, { ...BASE, id: 'b', payee: 'Beta' },
      { ...BASE, id: 'c', payee: 'Gamma' }, { ...BASE, id: 'd', payee: 'Delta' },
    ]
    const annotationMap = {
      a: { category: 'Food', source: 'llm', confidence: 0.9 },
      b: { category: 'Food', source: 'llm', confidence: 0.6 },
      c: { category: 'Food', source: 'llm', confidence: 0.3 },
      d: { category: 'Food', source: 'manual', confidence: 1 },
    }
    render(<DevModeOn><PrivacyProvider><TransactionTable transactions={rows} annotationMap={annotationMap} onSelect={() => {}} /></PrivacyProvider></DevModeOn>)
    const sure = name => within(screen.getByText(name).closest('tr')).queryByText(/^\d+%$/)
    expect(sure('Alpha')).toHaveClass('text-muted')
    expect(sure('Beta')).toHaveClass('text-warning')
    expect(sure('Gamma')).toHaveClass('text-negative')
    expect(sure('Delta')).toBeNull()
    expect(within(screen.getByText('Delta').closest('tr')).getByText('you')).toBeInTheDocument()
  })

  it('labels the checkbox column for the stacked layout instead of printing an object', () => {
    renderTable({ selectable: true, selected: new Set(), onToggle: () => {}, onToggleAll: () => {} })
    const first = within(screen.getByRole('row', { name: /Rent/ })).getAllByRole('cell')[0]
    expect(first).toHaveAttribute('data-label', 'Select')
  })

  it('aligns the row checkbox with the first text line, at the top of its cell', () => {
    renderTable({ selectable: true, selected: new Set(), onToggle: () => {}, onToggleAll: () => {} })
    const cell = within(screen.getByRole('row', { name: /Rent/ })).getAllByRole('cell')[0]
    expect(cell).toHaveClass('align-top')
    expect(cell.className).not.toMatch(/align-middle/)
    expect(within(cell).getByRole('checkbox').closest('span.h-5')).not.toBeNull()
  })
})

// A matchMedia that answers each breakpoint on its own: `max` is the widest query that matches.
function atWidth(width) {
  window.matchMedia = vi.fn(query => {
    const max = /max-width:\s*(\d+)px/.exec(query)
    const min = /min-width:\s*(\d+)px/.exec(query)
    const matches = (!max || width <= Number(max[1])) && (!min || width >= Number(min[1]))
    return { matches, addEventListener: () => {}, removeEventListener: () => {} }
  })
}

// The year is left off a date of this year, so the date is pinned.
const inThatYear = () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-06-01')) }

describe('TransactionTable on a phone', () => {
  beforeEach(inThatYear)
  afterEach(() => { delete window.matchMedia; vi.useRealTimers() })
  const props = { selectable: true, selected: new Set(), onToggle: () => {}, onToggleAll: () => {}, showAccount: true }
  const rows = ROWS.map(r => ({ ...r, account_label: 'Kotak savings' }))
  const annotationMap = { t1: { category: 'Food', subcategory: 'Cafe', source: 'llm', confidence: 0.9 } }

  function renderPhone(extra = {}) {
    atWidth(390)
    render(<PrivacyProvider><TransactionTable transactions={rows} annotationMap={annotationMap} onSelect={() => {}} {...props} {...extra} /></PrivacyProvider>)
    return screen.getByRole('row', { name: /Chai Wala Corner/ })
  }

  it('prints the date in the line under the payee, not as a labelled line of its own', () => {
    const first = renderPhone()
    expect(within(first).getByText(/^15 Jan · +· chai and samosa · Kotak savings$/)).toBeInTheDocument()
    // The date's own cell is empty and left out of the stack.
    const cell = within(first).getAllByRole('cell').find(c => c.getAttribute('data-label') === 'Date')
    expect(cell).toHaveClass('max-sm:hidden')
    expect(cell).toBeEmptyDOMElement()
    expect(within(first).queryByText('15 Jan', { exact: true })).toBeNull()
  })

  it('puts the checkbox at the card corner as a cell of its own, with a 44px target, and prints no Select line', () => {
    const first = renderPhone()
    const box = within(first).getByRole('checkbox', { name: 'Select transaction' })
    expect(box.closest('label')).toHaveClass('size-11')
    // The cell is the lead of the stack: over the title's left edge, not a labelled line, and not the payee's cell.
    const cell = box.closest('td')
    expect(cell).toHaveAttribute('data-stack', 'lead')
    expect(cell.className).toMatch(/max-sm:absolute/)
    expect(cell.className).not.toMatch(/before:content/)
    expect(within(within(first).getByRole('rowheader')).queryByRole('checkbox')).toBeNull()
    expect(within(first).getByRole('rowheader').className).toMatch(/max-sm:pl-8/)
    expect(within(first).getAllByRole('checkbox')).toHaveLength(1)
  })

  it('names the row header by the payee, not by the checkbox beside it', () => {
    renderPhone()
    for (const payee of ['Chai Wala Corner', 'Rent', 'SOME BANK LINE 123']) {
      expect(screen.getByRole('rowheader', { name: new RegExp(`^${payee}(\\s|$)`) })).toBeInTheDocument()
    }
    expect(screen.queryByRole('rowheader', { name: /Select transaction/ })).toBeNull()
  })

  it('keeps select all in the header', () => {
    renderPhone()
    expect(screen.getByRole('checkbox', { name: 'Select all' })).toBeInTheDocument()
  })

  it('reads category and account on one line under the payee, and keeps the amount first', () => {
    const first = renderPhone()
    // One line, in a cell of its own so it runs under the amount too.
    const line = within(first).getByText(/· Kotak savings$/)
    expect(line).toHaveClass('truncate')
    expect(within(line).getByText('Food')).toBeInTheDocument()
    expect(within(first).getByText('₹250.00')).toBeInTheDocument()
    expect(screen.getAllByRole('columnheader').map(h => h.textContent)).toEqual(['', 'Date', 'Payee', 'Category', 'Amount'])
  })
})

describe('TransactionTable on a mid-width screen', () => {
  beforeEach(inThatYear)
  afterEach(() => { delete window.matchMedia; vi.useRealTimers() })

  it('keeps the amount in view by moving category and account under the payee', () => {
    atWidth(800)
    const annotationMap = { t1: { category: 'Food', subcategory: 'Cafe', source: 'llm', confidence: 0.9 } }
    const rows = ROWS.map(r => ({ ...r, account_label: 'Kotak savings' }))
    render(<PrivacyProvider><TransactionTable transactions={rows} annotationMap={annotationMap} showAccount onSelect={() => {}} /></PrivacyProvider>)
    expect(screen.getAllByRole('columnheader').map(h => h.textContent)).toEqual(['Date', 'Payee', 'Amount'])
    expect(screen.queryByText(/15 Jan.*·/)).toBeNull() // the date is its own column here
    const first = screen.getByRole('row', { name: /Chai Wala Corner/ })
    expect(within(first).getByText('Food')).toBeInTheDocument()
    expect(within(first).getByText(/· Kotak savings$/)).toBeInTheDocument()
    expect(within(first).getByText('₹250.00')).toBeInTheDocument()
  })
})

describe('TransactionTable internals', () => {
  const rows = [{ ...BASE, id: 'a', payee: 'Alpha' }, { ...BASE, id: 'b', payee: 'Beta' }, { ...BASE, id: 'w', payee: 'Waiting', waiting_on_pair: true }]
  const annotationMap = {
    a: { category: 'Food', source: 'llm', confidence: 0.9 },
    b: { category: 'Food', source: 'rag_direct', confidence: 0.8 },
    w: { category: 'Food', source: 'llm', confidence: 0.7 },
  }
  const table = <PrivacyProvider><TransactionTable transactions={rows} annotationMap={annotationMap} onSelect={() => {}} /></PrivacyProvider>

  it('names no source and no confidence with dev mode off, and still says what is not categorised', () => {
    render(table)
    expect(screen.queryByText('guess')).not.toBeInTheDocument()
    expect(screen.queryByText('from history')).not.toBeInTheDocument()
    expect(screen.queryByText(/^\d+%$/)).not.toBeInTheDocument()
    expect(screen.getByText(/Not categorised - maybe/)).toBeInTheDocument()
  })

  it('shows the source and confidence with dev mode on', () => {
    render(<DevModeOn>{table}</DevModeOn>)
    expect(screen.getAllByText('guess').length).toBeGreaterThan(0)
    expect(screen.getByText('from history')).toBeInTheDocument()
    expect(screen.getByText('90%')).toBeInTheDocument()
  })
})

describe('TransactionTable categories', () => {
  const rows = [
    { ...BASE, id: 'g1', raw_description: 'a', payee: 'Bakery', guess: true },
    { ...BASE, id: 'g2', raw_description: 'b', payee: 'Market', guess: false },
    { ...BASE, id: 'g3', raw_description: 'c', payee: 'Unknown' },
  ]
  const annotationMap = {
    g1: { category: 'Food & Dining', subcategory: 'Cafe & Snacks', source: 'llm', confidence: 0.4 },
    g2: { category: 'Food & Dining', subcategory: 'Groceries', source: 'manual', confidence: 1 },
  }
  const draw = (props = {}) => render(
    <PrivacyProvider><TransactionTable transactions={rows} annotationMap={annotationMap} onSelect={() => {}} {...props} /></PrivacyProvider>
  )
  const row = text => screen.getByText(text).closest('tr')

  it('marks a best guess with a question mark, said in words to a screen reader', () => {
    draw()
    const category = within(row('Bakery')).getByText('Food & Dining')
    expect(category).toHaveTextContent('Food & Dining?')
    expect(category.closest('[data-guess]')).toHaveClass('text-accent')
    expect(within(row('Bakery')).getByText(', best guess')).toHaveClass('sr-only')
    expect(within(row('Market')).queryByText(', best guess')).not.toBeInTheDocument()
  })

  it('draws the icon of the category beside its name', () => {
    draw()
    expect(within(row('Market')).getByText('Food & Dining').parentElement.querySelector('svg')).not.toBeNull()
  })

  it('says a transaction with no category is not categorised', () => {
    draw()
    expect(within(row('Unknown')).getByText('Not categorised')).toBeInTheDocument()
  })

  it('has no balance column and names the account under the payee', () => {
    draw({ transactions: [{ ...rows[1], account_label: 'Joint account', running_balance: 900 }], showAccount: true })
    expect(screen.queryByRole('columnheader', { name: 'Balance' })).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: 'Account' })).not.toBeInTheDocument()
    expect(within(row('Market')).getByText('Joint account')).toBeInTheDocument()
  })

  it('names the table and its boxes after transactions', () => {
    draw({ selectable: true, selected: new Set(), onToggle: () => {}, onToggleAll: () => {} })
    expect(screen.getByRole('table', { name: 'Transactions' })).toBeInTheDocument()
    expect(screen.getAllByRole('checkbox', { name: 'Select transaction' })).toHaveLength(3)
  })
})
