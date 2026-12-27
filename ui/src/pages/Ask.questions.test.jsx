import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'
import { chatServer } from '../test/chatServer.js'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { ToastProvider } from '../contexts/ToastContext.jsx'
import { ApprovalsProvider } from '../contexts/ApprovalsContext.jsx'
import { ChatProvider } from '../contexts/ChatContext.jsx'
import { SEEN_MS } from '../components/ApprovalPrompt.jsx'
import { UNDONE_EVENT } from '../lib/undone.js'
import Ask from './Ask.jsx'

let clock
beforeEach(() => {
  window.matchMedia = query => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} })
  clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  localStorage.clear()
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); delete window.matchMedia })

const pay = (id, amount = 100, date = '2026-11-21') => ({ id, date, amount, note: null })
const group = (key, name, transactions, options = [['Food & Dining', 'Groceries'], ['Shopping', null]]) => ({
  key, name, direction: 'debit', answered: null, transactions,
  options: options.map(([category, subcategory]) => ({ category, subcategory })),
})
const THREE = () => [
  group('a', 'Zoran Pellur', [pay('t1')]),
  group('b', 'Flat 402 Society', [pay('t2', 40), pay('t3', 60, '2026-11-25')]),
  group('c', 'Sunita', [pay('t4', 75)], []),
]

// The questions endpoint and bulk-label, as plan.md has them: nothing about answers is stored
// apart from what the transactions say.
function ledger(groups = THREE()) {
  const server = chatServer()
  const book = { server, groups, labels: new Map(), saves: [], fail: null, broken: false, changes: [] }
  const chat = fetch
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (/\/api\/chat\/conversations\/[^/]+\/questions\//.test(url)) {
      if (book.broken) return json({ detail: 'Broken.' }, 500)
      const now = book.groups.map(g => {
        const waits = g.transactions.filter(t => !book.labels.has(t.id))
        return {
          ...g,
          transactions: waits.length ? waits : g.transactions,
          answered: waits.length ? null : book.labels.get(g.transactions[0].id),
        }
      })
      return json({ total: book.groups.reduce((n, g) => n + g.transactions.length, 0), groups: now })
    }
    if (url === '/api/annotations/bulk-label') {
      const body = JSON.parse(options.body)
      book.saves.push(body)
      if (book.fail) return json({ detail: book.fail }, 409)
      for (const id of body.transaction_ids) book.labels.set(id, body.label)
      const change_id = `ch${book.saves.length}`
      book.changes.push({ change_id, ids: body.transaction_ids })
      return json({ change_id, reevaluated: [] })
    }
    const undo = url.match(/^\/api\/changes\/(ch\d+)\/undo$/)
    if (undo) {
      const found = book.changes.find(c => c.change_id === undo[1])
      for (const id of found.ids) book.labels.delete(id)
      return json({ restored: found.ids.length, transactions: found.ids })
    }
    if (url === '/api/categories') {
      return json([{ id: 'x', name: 'Housing', parent_id: null }, { id: 'y', name: 'Rent', parent_id: 'x' }])
    }
    return chat(url, options)
  }))
  return book
}

const block = { kind: 'questions', id: 'q1', transaction_ids: ['t1', 't2', 't3', 't4'] }
async function app(path = '/ask') {
  render(
    <PrivacyProvider>
      <ToastProvider>
        <ApprovalsProvider>
          <ChatProvider>
            <MemoryRouter initialEntries={[path]}>
              <Routes><Route path="/ask/:id?" element={<Ask />} /></Routes>
            </MemoryRouter>
          </ChatProvider>
        </ApprovalsProvider>
      </ToastProvider>
    </PrivacyProvider>,
  )
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}
const box = () => screen.findByRole('textbox', { name: 'Your message' })
const log = () => screen.getByTestId('chat-log')
async function asked(book, blocks = [block]) {
  await userEvent.type(await box(), 'Sort these{Enter}')
  await book.server.turns[0].done({ id: 'a1', text: 'Tell me what these were.', blocks })
}
const card = () => screen.queryByRole('region', { name: 'Questions' })
const shown = () => within(card())
const title = () => shown().getByRole('heading')
const later = () => { clock += SEEN_MS + 1 }
const press = async name => { later(); await userEvent.click(shown().getByRole('button', { name })) }
const line = () => within(log()).getByRole('button', { name: /transactions? to categorise/ })
const open = () => screen.findByRole('region', { name: 'Questions' })

describe('questions from Solon', () => {
  it('asks about one payee at a time, with a line in the chat', async () => {
    const book = ledger()
    await app()
    await asked(book)
    await open()
    await waitFor(() => expect(title()).toHaveTextContent('Zoran Pellur'))
    expect(card()).toHaveTextContent('₹100.00')
    expect(card()).toHaveTextContent('21 Nov')
    expect(card()).toHaveTextContent('What was this for?')
    expect(card()).toHaveTextContent('1 of 3')
    expect(shown().getByRole('button', { name: 'Food & Dining › Groceries' })).toBeInTheDocument()
    expect(shown().getByRole('button', { name: 'Shopping' })).toBeInTheDocument()
    expect(shown().getByRole('button', { name: 'Something else' })).toBeInTheDocument()
    expect(shown().queryByRole('button', { name: 'Back' })).toBeNull()
    expect(line()).toHaveTextContent('4 transactions to categorise')
    expect(line()).toHaveTextContent('Waiting')
    expect(line()).toHaveAttribute('aria-expanded', 'true')
    expect(book.server.calls.filter(c => c.path.startsWith('/changes/q'))).toEqual([])
  })

  it('saves a pick at once, opens the next, and undoes it', async () => {
    const book = ledger()
    await app()
    await asked(book)
    await open()
    const told = vi.fn()
    window.addEventListener(UNDONE_EVENT, told)
    await press('Food & Dining › Groceries')
    await waitFor(() => expect(title()).toHaveTextContent('Flat 402 Society'))
    expect(book.saves).toEqual([{ transaction_ids: ['t1'], label: { category: 'Food & Dining', subcategory: 'Groceries' } }])
    expect(told).toHaveBeenCalled()
    window.removeEventListener(UNDONE_EVENT, told)
    expect(card()).toHaveTextContent('Saved as Food & Dining › Groceries')
    expect(card()).toHaveTextContent('2 of 3')
    expect(title()).toHaveFocus()
    await waitFor(() => expect(line()).toHaveTextContent('1 of 4 done'))

    await press('Undo')
    await waitFor(() => expect(title()).toHaveTextContent('Zoran Pellur'))
    await waitFor(() => expect(line()).toHaveTextContent('Waiting'))
    expect(card()).not.toHaveTextContent('Saved as')
  })

  it('says how many a payee has, with the list to open', async () => {
    const book = ledger()
    await app()
    await asked(book)
    await open()
    await press('Skip')
    expect(card()).toHaveTextContent('2 transactions')
    expect(card()).toHaveTextContent('₹100.00')
    expect(card()).not.toHaveTextContent('25 Nov')
    await userEvent.click(shown().getByRole('button', { name: /2 transactions/ }))
    expect(card()).toHaveTextContent('25 Nov')
  })

  it('ignores a pick made as the payee arrives, and the second of a double click', async () => {
    const book = ledger()
    await app()
    await asked(book)
    await open()
    // Just shown: a tap meant for something else saves nothing.
    await userEvent.click(shown().getByRole('button', { name: 'Shopping' }))
    expect(book.saves).toEqual([])
    later()
    await userEvent.dblClick(shown().getByRole('button', { name: 'Shopping' }))
    await waitFor(() => expect(title()).toHaveTextContent('Flat 402 Society'))
    expect(book.saves).toHaveLength(1)
  })

  it('offers any category under Something else', async () => {
    const book = ledger()
    await app()
    await asked(book)
    await open()
    await press('Something else')
    const search = await shown().findByRole('combobox', { name: 'Search categories' })
    expect(search).toHaveFocus()
    later()
    await userEvent.type(search, 'Rent')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(book.saves).toEqual([{ transaction_ids: ['t1'], label: { category: 'Housing', subcategory: 'Rent' } }]))
  })

  it('stays on the payee where saving fails, and says why', async () => {
    const book = ledger()
    await app()
    await asked(book)
    await open()
    book.fail = 'That month is closed.'
    await press('Shopping')
    expect(await shown().findByRole('alert')).toHaveTextContent('That month is closed.')
    expect(title()).toHaveTextContent('Zoran Pellur')
    book.fail = null
    await press('Shopping')
    await waitFor(() => expect(title()).toHaveTextContent('Flat 402 Society'))
    expect(shown().queryByRole('alert')).toBeNull()
  })

  it('goes back, ends with the count, keeps the skipped in Check, and goes on Done', async () => {
    const book = ledger()
    await app()
    await asked(book)
    await open()
    await press('Shopping')
    await waitFor(() => expect(title()).toHaveTextContent('Flat 402 Society'))
    await press('Back')
    expect(title()).toHaveTextContent('Zoran Pellur')
    expect(card()).toHaveTextContent('Saved as Shopping')
    await press('Next')
    await press('Skip')
    expect(title()).toHaveTextContent('Sunita')
    expect(shown().getByRole('button', { name: 'Choose a category' })).toBeInTheDocument()
    await press('Skip')
    expect(card()).toHaveTextContent('1 transaction categorised, 3 skipped.')
    expect(card()).toHaveTextContent('The skipped ones stay in Check.')
    expect(shown().getByRole('link', { name: 'Open Check' })).toHaveAttribute('href', '/check')
    await press('Done')
    expect(card()).toBeNull()
    expect(line()).toHaveFocus()
    expect(line()).toHaveTextContent('1 of 4 done')

    // Reopened, it shows what is left, the skipped ones too.
    await userEvent.click(line())
    expect(title()).toHaveTextContent('Flat 402 Society')
    expect(title()).toHaveFocus()
  })

  it('says all are categorised after the last, and Done takes it away', async () => {
    const book = ledger([group('a', 'Zoran Pellur', [pay('t1')])])
    await app()
    await asked(book)
    await open()
    await press('Shopping')
    await waitFor(() => expect(card()).toHaveTextContent('1 transaction categorised.'))
    expect(card()).not.toHaveTextContent('skipped')
    await waitFor(() => expect(line()).toHaveTextContent('Done'))
    await press('Done')
    expect(card()).toBeNull()
    await userEvent.click(line())
    expect(card()).toHaveTextContent('1 transaction categorised.')
  })

  it('folds to one line, keeps its place, and lets a follow-up be typed', async () => {
    const book = ledger()
    await app()
    await asked(book)
    await open()
    await press('Skip')
    await userEvent.click(shown().getByRole('button', { name: 'Minimise' }))
    expect(card()).toHaveTextContent('4 transactions to categorise')
    expect(shown().queryByRole('button', { name: 'Shopping' })).toBeNull()
    expect(shown().getByRole('button', { name: 'Review' })).toHaveFocus()
    expect(line()).toHaveAttribute('aria-expanded', 'false')
    await userEvent.type(await box(), 'And then?')
    expect(await box()).toHaveValue('And then?')
    await userEvent.click(shown().getByRole('button', { name: 'Review' }))
    expect(title()).toHaveTextContent('Flat 402 Society')
    expect(title()).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(shown().getByRole('button', { name: 'Review' })).toHaveFocus()
  })

  it('hides amounts and the digits of a name', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    const book = ledger()
    await app()
    await asked(book)
    await open()
    await press('Skip')
    expect(card()).not.toHaveTextContent('402')
    expect(shown().getAllByText('Amount hidden').length).toBeGreaterThan(0)
  })

  it('reads an answer given somewhere else', async () => {
    const book = ledger()
    await app()
    await asked(book)
    await open()
    book.labels.set('t1', { category: 'Shopping', subcategory: null })
    await act(async () => { window.dispatchEvent(new CustomEvent(UNDONE_EVENT, { detail: { ids: [], decided: true } })) })
    await waitFor(() => expect(line()).toHaveTextContent('1 of 4 done'))
  })

  it('says it is loading, and offers to try again where it cannot be read', async () => {
    const book = ledger()
    book.broken = true
    await app()
    await asked(book)
    await open()
    expect(await shown().findByRole('button', { name: 'Retry' })).toBeInTheDocument()
    book.broken = false
    await userEvent.click(shown().getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(title()).toHaveTextContent('Zoran Pellur'))
  })

  it('says nothing is left where the transactions are gone', async () => {
    const book = ledger([])
    await app()
    await asked(book)
    expect(card()).toBeNull()
    await userEvent.click(line())
    expect(card()).toHaveTextContent('Nothing is left to categorise here.')
    await userEvent.click(shown().getByRole('button', { name: 'Close' }))
    expect(card()).toBeNull()
  })

  it('comes after a change that waits', async () => {
    const book = ledger()
    await app()
    await userEvent.type(await box(), 'Sort these{Enter}')
    book.server.changes.ch = {
      id: 'ch', status: 'pending', origin: 'chat', actor: 'Assistant', conversation_id: 'c1', tier: 'change',
      summary: 'Confirm a guess', request: 'Confirm a guess', can_leave_out: false, expires_at: '2099-01-01 00:00:00',
      rows: [{ transaction_id: 't9', name: 'Uber', date: '2026-11-02', amount: 5, direction: 'debit', facts: [], together: [] }],
    }
    await book.server.turns[0].done({ id: 'a1', text: '', blocks: [{ kind: 'change', id: 'ch', summary: 'Confirm a guess' }, block] })
    const changes = await screen.findByRole('region', { name: 'Changes to review' })
    expect(card()).toBeNull()
    later()
    await userEvent.click(await within(changes).findByRole('button', { name: 'Decline' }))
    expect(await open()).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Changes to review' })).toBeNull()
  })
})
