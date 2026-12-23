import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import QueuePanel from './QueuePanel.jsx'

const item = (id, payee, extra = {}) => ({
  transaction_id: id, payee, txn_date: '2026-01-05', amount: 250, debit_credit: 'debit', raw_description: payee,
  source: 'llm', confidence: 0.4, ...extra,
})
const ENTRIES = [
  { item: item('a', 'Swiggy'), state: 'done' },
  { item: item('b', 'Uber'), state: 'skipped' },
  { item: item('c', 'Chai Wala'), state: 'waiting' },
]

const renderPanel = (props = {}) => render(
  <PrivacyProvider><QueuePanel entries={ENTRIES} currentId="c" onJump={() => {}} {...props} /></PrivacyProvider>,
)

describe('QueuePanel', () => {
  it('truncates a long payee with an ellipsis and keeps the full name on hover', () => {
    const long = 'A very long payee name that cannot fit in the narrow queue column'
    renderPanel({ entries: [{ item: item('z', long), state: 'waiting' }] })
    const name = screen.getByText(long)
    expect(name).toHaveClass('truncate')
    expect(name).toHaveAttribute('title', long)
  })

  it('gives the amount a fixed right-aligned column in the muted colour', () => {
    renderPanel()
    const amount = screen.getAllByText(/₹250/)[0]
    expect(amount).toHaveClass('min-w-[4.75rem]', 'text-right', 'text-muted')
  })

  it('shows whole rupees and never lets a large amount wrap', () => {
    renderPanel({ entries: [{ item: item('big', 'Salary', { amount: 123456.78, debit_credit: 'credit' }), state: 'waiting' }] })
    const amount = screen.getByText('+₹1,23,457')
    expect(amount).toHaveClass('whitespace-nowrap', 'shrink-0')
  })

  it('gives every date the same width, in tabular figures, so the column lines up', () => {
    renderPanel()
    const dates = screen.getAllByText(/^\d\d \w{3}$/)
    expect(dates).toHaveLength(3)
    for (const d of dates) expect(d).toHaveClass('num', 'w-14')
  })

  it('has one line per payment with its payee, date, amount and state in words', () => {
    renderPanel()
    const lines = screen.getAllByRole('button')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toHaveTextContent('Categorised: Swiggy05 Jan−₹250')
    expect(lines[1]).toHaveTextContent('Set aside: Uber')
    expect(lines[2]).toHaveTextContent('Waiting: Chai Wala')
  })

  it('marks the payment on screen as current, and only that one', () => {
    renderPanel({ currentId: 'b' })
    const current = screen.getAllByRole('button').filter(b => b.getAttribute('aria-current') === 'true')
    expect(current).toHaveLength(1)
    expect(current[0]).toHaveTextContent('Uber')
  })

  it('jumps to a payment on click and on Enter', async () => {
    const user = userEvent.setup()
    const onJump = vi.fn()
    renderPanel({ onJump })
    await user.click(screen.getByRole('button', { name: /Swiggy/ }))
    expect(onJump).toHaveBeenLastCalledWith('a')
    screen.getByRole('button', { name: /Uber/ }).focus()
    await user.keyboard('{Enter}')
    expect(onJump).toHaveBeenLastCalledWith('b')
  })

  it('shows no source and no confidence', () => {
    renderPanel()
    expect(document.body).not.toHaveTextContent(/guess|history|%|llm/i)
  })

  it('keeps the current line in view when it changes', () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    const { rerender } = renderPanel({ currentId: 'a' })
    rerender(<PrivacyProvider><QueuePanel entries={ENTRIES} currentId="c" onJump={() => {}} /></PrivacyProvider>)
    expect(scroll).toHaveBeenCalledTimes(2)
    delete Element.prototype.scrollIntoView
  })
})
