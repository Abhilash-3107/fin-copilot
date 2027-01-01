import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, Route, Routes } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'
import { chatServer, READY } from '../test/chatServer.js'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { ToastProvider } from '../contexts/ToastContext.jsx'
import { ApprovalsProvider } from '../contexts/ApprovalsContext.jsx'
import { ChatProvider } from '../contexts/ChatContext.jsx'
import ApprovalCard from '../components/ApprovalCard.jsx'
import ChatPanel from '../components/chat/ChatPanel.jsx'
import { SEEN_MS } from '../components/ApprovalPrompt.jsx'
import { UNDONE_EVENT } from '../lib/undone.js'
import { useOpenAsk } from '../lib/useOpenAsk.js'
import Ask from './Ask.jsx'
import { FakeIntersectionObserver } from '../test/intersection.js'

// `side`: a window with the menu at the side.
let side
let clock
beforeEach(() => {
  side = true
  window.matchMedia = query => ({ matches: !query.includes('max-height') && side, media: query, addEventListener: () => {}, removeEventListener: () => {} })
  clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  localStorage.clear()
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); delete window.matchMedia })

const change = (id, more) => ({
  id, status: 'pending', origin: 'chat', actor: 'Assistant', conversation_id: 'c1', tier: 'change',
  summary: 'Put 2 transactions in Home', request: 'Put 2 transactions in Home', can_leave_out: true, can_always: false,
  can_undo: false, expires_at: '2099-01-01 00:00:00', created_at: '2026-12-25 10:00:00',
  rows: ['t1', 't2'].map((t, i) => ({
    transaction_id: t, name: i ? 'City Power' : 'Fibre Internet', date: '2026-12-02', amount: 45 + i, direction: 'debit',
    facts: [], together: [],
  })),
  ...more,
})
const block = (id, at_once = false, summary = 'Put 2 transactions in Home') => ({ kind: 'change', id, at_once, summary })

function Panel() {
  const openAsk = useOpenAsk()
  return <button type="button" onClick={() => openAsk()}>Open panel</button>
}

async function app(path = '/ask') {
  render(
    <PrivacyProvider>
      <ToastProvider>
        <ApprovalsProvider>
          <ChatProvider>
            <MemoryRouter initialEntries={[path]}>
              <Link to="/month">Go to the month</Link>
              <Link to="/ask/c9">Open another</Link>
              <Routes>
                <Route path="/ask/:id?" element={<Ask />} />
                <Route path="/month" element={<main id="main" tabIndex={-1}><Panel /></main>} />
              </Routes>
              <ChatPanel />
              <ApprovalCard floating />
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
const posts = server => server.sent('POST /chat/conversations/c1/messages').map(c => c.body)
const decisions = server => server.calls.filter(c => c.path.endsWith('/decide')).map(c => [c.path, c.body])
const card = () => screen.queryByRole('region', { name: 'Waiting for your approval' })
// The card above the message box, and the title of the change in sight in it.
const pane = () => screen.queryByRole('region', { name: 'Changes to review' })
const title = () => within(pane()).getByRole('heading')
const lines = () => within(within(log()).getByRole('list', { name: 'Changes' })).getAllByRole('button')
const line = () => lines()[0]
const titled = name => within(pane()).findByRole('heading', { name })
const inCard = name => within(pane()).getByRole('button', { name })
const minimise = () => userEvent.click(inCard('Minimise'))
const prompts = () => screen.queryAllByRole('list', { name: 'What changes' })
const later = () => { clock += SEEN_MS + 1 }
const approveButton = name => screen.findByRole('button', { name: name ?? 'Approve' })

// Asks for a change and ends the turn on it.
async function asked(server, id = 'ch1', text = 'Move both to Home') {
  await userEvent.type(await box(), `${text}{Enter}`)
  server.changes[id] = change(id)
  await server.turns.at(-1).done({ id: `a-${id}`, text: '', blocks: [block(id)] })
}

describe('a change from chat', () => {
  it('leaves room between what is said of it and the rows', async () => {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Move both to Home{Enter}')
    server.changes.ch1 = change('ch1', { relabels: true })
    await server.turns[0].done({ id: 'a', text: '', blocks: [block('ch1')] })
    await within(pane()).findByText(/may categorise similar/)
    expect(within(pane()).getByRole('list', { name: 'What changes' })).toHaveClass('mt-3')
  })

  it('opens in the card, with one prompt on the screen and no approval card', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    expect(await titled('Put 2 transactions in Home')).toBeInTheDocument()
    expect(within(log()).getByText('Nothing changes until you approve.')).toBeInTheDocument()
    expect(line()).toHaveAttribute('aria-expanded', 'true')
    expect(prompts()).toHaveLength(1)
    expect(card()).toBeNull()
    expect(within(pane()).getByText('Untick anything you want to leave as it is.')).toBeInTheDocument()

    await minimise()
    expect(prompts()).toHaveLength(0)
    expect(line()).toHaveAttribute('aria-expanded', 'false')
    expect(pane()).toHaveTextContent('Put 2 transactions in Home')
    expect(card()).toBeNull()
    await userEvent.click(line())
    expect(prompts()).toHaveLength(1)

    await userEvent.click(screen.getByRole('link', { name: 'Go to the month' }))
    expect(card()).not.toBeNull()
  })

  it('says nothing of unticking where nothing can be left out', async () => {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Move both to Home{Enter}')
    server.changes.ch1 = change('ch1', { can_leave_out: false })
    await server.turns.at(-1).done({ id: 'a-ch1', text: '', blocks: [block('ch1')] })
    expect(await titled('Put 2 transactions in Home')).toBeInTheDocument()
    expect(within(pane()).queryByText('Untick anything you want to leave as it is.')).toBeNull()
  })

  it('goes on after Approve, with what was unticked left to the server', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    await userEvent.click((await screen.findAllByRole('checkbox'))[1])
    later()
    await userEvent.click(await approveButton('Approve 1 of 2'))
    await waitFor(() => expect(posts(server)).toHaveLength(2))
    expect(decisions(server)).toEqual([['/changes/ch1/decide', { approve: true, without: ['t2'] }]])
    expect(posts(server)[1]).toEqual({ after: 'ch1', mode: 'ask' })
    await server.turns[1].done({ id: 'a2', text: 'One is in Home now.' })
    expect(within(log()).getByText('One is in Home now.')).toBeInTheDocument()
    expect(within(log()).getAllByText('Move both to Home')).toHaveLength(1)
    // All in it is answered: the card has gone, and the line shows how it ended.
    await waitFor(() => expect(pane()).toBeNull())
    await userEvent.click(line())
    expect(await within(pane()).findByRole('status')).toHaveTextContent('Already approved.')
    expect(within(pane()).getByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })

  it('sends nothing after Decline', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    later()
    await userEvent.click(await screen.findByRole('button', { name: 'Decline' }))
    await waitFor(() => expect(pane()).toBeNull())
    expect(posts(server)).toHaveLength(1)
    await waitFor(() => expect(line()).toHaveTextContent('Declined'))
    await userEvent.click(line())
    expect(await within(pane()).findByRole('status')).toHaveTextContent('This request was declined or could not be done.')
    expect(within(log()).queryByText('Nothing changes until you approve.')).toBeNull()
  })

  it('declines and says the person’s words when they suggest something else', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest something else' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Suggest something else' }), 'Only the internet one{Enter}')
    await waitFor(() => expect(posts(server)).toHaveLength(2))
    expect(decisions(server)).toEqual([['/changes/ch1/decide', { approve: false, without: [] }]])
    expect(posts(server)[1]).toEqual({ text: 'Only the internet one', mode: 'ask' })
  })

  it('folds with Escape, and is the same card in the side panel', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    await userEvent.click(title())
    await within(pane()).findByRole('list', { name: 'What changes' })
    await userEvent.keyboard('{Escape}')
    expect(prompts()).toHaveLength(0)
    expect(inCard('Review')).toHaveFocus()
    expect(within(log()).queryByRole('button', { name: /^Review/ })).toBeNull()

    await userEvent.click(screen.getByRole('link', { name: 'Go to the month' }))
    expect(card()).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Open panel' }))
    const panel = await screen.findByRole('complementary', { name: 'Ask Solon' })
    // Folded in this conversation, it is folded wherever the conversation is read.
    await userEvent.click(await within(panel).findByRole('button', { name: 'Review' }))
    expect(await within(panel).findByRole('list', { name: 'What changes' })).toBeInTheDocument()
    expect(title()).toHaveFocus()
    expect(prompts()).toHaveLength(1)
    expect(card()).toBeNull()
    // Escape folds the card, and the panel under it stays.
    await userEvent.keyboard('{Escape}')
    expect(screen.getByRole('complementary', { name: 'Ask Solon' })).toBeInTheDocument()
    expect(inCard('Review')).toHaveFocus()
  })

  it('opens a folded card again for a change just asked for', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    await within(pane()).findByRole('list', { name: 'What changes' })
    await minimise()
    await userEvent.type(await box(), 'And another{Enter}')
    server.changes.ch2 = change('ch2', { summary: 'Rename the market', request: 'Rename the market' })
    await server.turns[1].done({ id: 'a2', text: '', blocks: [block('ch2', false, 'Rename the market')] })
    expect(await titled('Rename the market')).toBeInTheDocument()
    expect(pane()).toHaveTextContent('2 of 2')
    expect(prompts()).toHaveLength(1)
  })

  it('keeps on the card a change that is not this conversation’s', async () => {
    const server = chatServer({ changes: { other: change('other', { origin: 'mcp', actor: 'Codex', conversation_id: null }) } })
    await app()
    await asked(server)
    expect(card()).toHaveTextContent('Codex is waiting for you')
    expect(card()).not.toHaveTextContent('1 of 2')
  })

  it('says one made at once as done, with Undo, and does not go on from it', async () => {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Note it{Enter}')
    server.changes.ch9 = change('ch9', { status: 'applied', can_undo: true, summary: 'Wrote a note' })
    await server.turns[0].done({ text: 'Noted.', blocks: [block('ch9', true)] })
    expect(await within(log()).findByText('Done at once, because you allow this.')).toBeInTheDocument()
    expect(within(log()).getByRole('button', { name: 'Undo' })).toBeInTheDocument()
    expect(pane()).toBeNull()
    expect(posts(server)).toHaveLength(1)
  })

  it('tries again after a failed going on by going on, and keeps the change', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    later()
    await userEvent.click(await approveButton())
    await waitFor(() => expect(posts(server)).toHaveLength(2))
    const question = { id: 'u', role: 'user', text: 'Move both to Home', created_at: '2026-12-25T10:00:00Z', blocks: [] }
    const first = { id: 'a-ch1', role: 'assistant', text: '', blocks: [block('ch1')], stopped: null }
    const failed = { id: 'f', role: 'assistant', text: '', blocks: [], stopped: 'The model could not be reached.' }
    server.stored.c1 = { id: 'c1', title: 'A title', mode: 'ask', running: false, messages: [question, first, failed] }
    await server.turns[1].send('error', { message: 'The model could not be reached.', can_retry: true })
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(posts(server)).toHaveLength(3))
    expect(posts(server)[2]).toEqual({ retry: true, mode: 'ask' })
    expect(line()).toBeInTheDocument()
  })
})

describe('what the review found no test for', () => {
  it('tells the other screens to read again when something was made at once', async () => {
    const server = chatServer()
    await app()
    const told = vi.fn()
    window.addEventListener(UNDONE_EVENT, told)
    await userEvent.type(await box(), 'Note it{Enter}')
    server.changes.ch9 = change('ch9', { status: 'applied', can_undo: true })
    await server.turns[0].done({ text: 'Noted.', blocks: [block('ch9', true)] })
    expect(told).toHaveBeenCalled()
    window.removeEventListener(UNDONE_EVENT, told)
  })

  it('tries again with the approval when going on never reached the server', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    later()
    server.refuse = { status: 500, detail: 'Something broke.' }
    await userEvent.click(await approveButton())
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(posts(server)).toHaveLength(3))
    expect(posts(server)[2]).toEqual({ after: 'ch1', mode: 'ask' })
  })
})

describe('"Only answers"', () => {
  it('is not in the message box, and the app’s setting decides what it offers', async () => {
    chatServer({ status: { ...READY, only_answers: true } })
    await app()
    expect(await box()).toHaveAttribute('placeholder', 'Ask about your money')
    expect(screen.queryByRole('button', { name: /^Mode:/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Make a group called Holiday' })).toBeNull()
  })

  it('offers a change among the examples when changes can be asked for', async () => {
    chatServer({ status: { ...READY, hosted: false, host: null } })
    await app()
    expect(await screen.findByRole('button', { name: 'Make a group called Holiday' })).toBeInTheDocument()
    expect(await box()).toHaveAttribute('placeholder', 'Ask about your money, or ask for a change')
  })

  it('moves what the browser remembered to the app, once', async () => {
    localStorage.setItem('fc-chat-mode', 'answer')
    const server = chatServer()
    await app()
    await waitFor(() => expect(localStorage.getItem('fc-chat-mode')).toBeNull())
    expect(server.sent('PUT /chat/settings').map(c => c.body)).toEqual([{ only_answers: true }])
    expect(await box()).toHaveAttribute('placeholder', 'Ask about your money')
  })

  it('has nothing to move where the browser remembered that changes are asked for', async () => {
    localStorage.setItem('fc-chat-mode', 'ask')
    const server = chatServer({ status: { ...READY, only_answers: true } })
    await app()
    await waitFor(() => expect(localStorage.getItem('fc-chat-mode')).toBeNull())
    expect(server.sent('PUT /chat/settings')).toHaveLength(0)
  })

  it('still asks for answers only while the app has not been told', async () => {
    localStorage.setItem('fc-chat-mode', 'answer')
    const server = chatServer()
    const real = fetch
    vi.stubGlobal('fetch', vi.fn((url, options) => (url === '/api/chat/settings'
      ? Promise.resolve(new Response('{"detail":"Your data is busy."}', { status: 409 }))
      : real(url, options))))
    await app()
    await userEvent.type(await box(), 'Hi{Enter}')
    await waitFor(() => expect(server.turns).toHaveLength(1))
    expect(localStorage.getItem('fc-chat-mode')).toBe('answer')
    expect(server.sent('POST /chat/conversations')[0].body).toEqual({ mode: 'answer' })
    expect(server.sent('POST /chat/conversations/c1/messages')[0].body).toEqual({ text: 'Hi', mode: 'answer' })
  })
})

const question = { id: 'u', role: 'user', text: 'Move both to Home', created_at: '2026-12-25T10:00:00Z', blocks: [] }
const answer = (id, change_id) => ({ id, role: 'assistant', text: '', blocks: [block(change_id)], stopped: null })
const kept = (server, more) => ({
  id: 'c1', title: 'A title', mode: 'ask', running: false, go_on: null, messages: [question, answer('a-ch1', 'ch1')], ...more,
})
const elsewhere = async server => {
  server.changes.ch1 = { ...server.changes.ch1, status: 'applied', can_undo: true }
  server.stored.c1 = kept(server, { go_on: 'ch1' })
  await act(async () => { window.dispatchEvent(new Event('focus')) })
}
const focused = () => document.activeElement

describe('a change decided somewhere else', () => {
  it('is offered to go on from, and never gone on from by itself', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    await elsewhere(server)
    const on = await within(log()).findByRole('button', { name: 'Continue' })
    expect(posts(server)).toHaveLength(1)
    await userEvent.click(on)
    await waitFor(() => expect(posts(server)).toHaveLength(2))
    expect(posts(server)[1]).toEqual({ after: 'ch1', mode: 'ask' })
    expect(within(log()).queryByRole('button', { name: 'Continue' })).toBeNull()
  })

  it('is read again shortly after when another tab went on from it first', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    await elsewhere(server)
    const on = await within(log()).findByRole('button', { name: 'Continue' })
    // The other tab pressed Continue a moment before: its answer is still being written.
    server.stored.c1 = kept(server, { running: true })
    server.refuse = { status: 409, detail: 'This conversation is still answering.' }
    await userEvent.click(on)
    expect(await within(log()).findByText('An answer is still being written.')).toBeInTheDocument()
    expect(within(log()).queryByRole('button', { name: 'Try again' })).toBeNull()
    server.stored.c1 = kept(server, {
      messages: [question, answer('a-ch1', 'ch1'), { ...question, id: 'a2', role: 'assistant', text: 'From the other tab.' }],
    })
    expect(await within(log()).findByText('From the other tab.', {}, { timeout: 4000 })).toBeInTheDocument()
    expect(within(log()).queryByText('This conversation is still answering.')).toBeNull()
  })

  it('is found when the request stops waiting, with the window never left', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const server = chatServer()
      await app()
      await asked(server)
      server.changes.ch1 = { ...server.changes.ch1, status: 'applied', can_undo: true }
      server.stored.c1 = kept(server, { go_on: 'ch1' })
      await act(() => vi.advanceTimersByTimeAsync(10_000))
      expect(await within(log()).findByRole('button', { name: 'Continue' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('is not gone on from while another tab is answering', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    server.stored.c1 = kept(server, { running: true })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    later()
    await userEvent.click(await approveButton())
    await waitFor(() => expect(decisions(server)).toHaveLength(1))
    expect(posts(server)).toHaveLength(1)
  })

  it('is not gone on from when something was said since', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    await userEvent.type(await box(), 'Is it done?{Enter}')
    await server.turns[1].done({ id: 'a2', text: 'It waits.' })
    await userEvent.click(line())
    later()
    await userEvent.click(await approveButton())
    await waitFor(() => expect(decisions(server)).toHaveLength(1))
    expect(posts(server)).toHaveLength(2)
  })
})

describe('what stays with the person', () => {
  it('keeps their words, and sends nothing, when the decline fails', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest something else' }))
    server.changes.ch1.status = 'applied'
    await userEvent.type(screen.getByRole('textbox', { name: 'Suggest something else' }), 'Only the internet one{Enter}')
    await waitFor(async () => expect(await box()).toHaveValue('Only the internet one'))
    expect(posts(server)).toHaveLength(1)
    expect(await box()).toHaveFocus()
  })

  it('puts the keyboard in the message box once a suggestion is sent', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest something else' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Suggest something else' }), 'Only one{Enter}')
    await waitFor(() => expect(posts(server)).toHaveLength(2))
    expect(await box()).toHaveFocus()
  })

  it('moves the keyboard to the folded line, and back to the title', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    await minimise()
    expect(focused()).toBe(inCard('Review'))
    await userEvent.click(inCard('Review'))
    expect(focused()).toBe(title())
    await minimise()
    await userEvent.click(line())
    expect(focused()).toBe(title())
  })

  it('takes the card away when another conversation is opened', async () => {
    const server = chatServer({ stored: { c9: { id: 'c9', title: 'Other', mode: 'ask', messages: [question] } } })
    await app()
    await asked(server)
    expect(pane()).not.toBeNull()
    await userEvent.click(screen.getByRole('link', { name: 'Open another' }))
    await screen.findByText('This question was not answered.')
    expect(pane()).toBeNull()
  })

  it('names the change that was decided, and hides its amounts', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Move both to Home{Enter}')
    server.changes.ch1 = change('ch1', { status: 'cancelled' })
    await server.turns[0].done({ id: 'a1', text: '', blocks: [block('ch1', false, 'Added a rule for Rs 4500 rent')] })
    const see = line()
    expect(see).toHaveTextContent('Added a rule for •••• rent')
    expect(see).not.toHaveTextContent('4500')
  })

  it('says to a screen reader that a change waits', async () => {
    const server = chatServer()
    await app()
    await asked(server)
    expect(screen.getByTestId('chat-announcement')).toHaveTextContent('A change is waiting for your approval.')
  })

  it('does not put the card up as the conversation with a waiting change is deleted', async () => {
    side = false
    const server = chatServer({ conversations: [{ id: 'c1', title: 'A title', updated_at: '2026-12-25T10:00:00Z' }] })
    await app()
    await asked(server)
    const real = fetch
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      const response = await real(url, options)
      if (options?.method === 'DELETE') server.changes.ch1.status = 'cancelled'
      return response
    }))
    const said = []
    const watch = new MutationObserver(() => { if (card()) said.push(card().textContent) })
    watch.observe(document.body, { childList: true, subtree: true })
    await userEvent.click(screen.getByRole('button', { name: 'Chats' }))
    await userEvent.click(await screen.findByRole('button', { name: /Delete A title/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(server.sent('DELETE /chat/conversations/c1')).toHaveLength(1))
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    watch.disconnect()
    expect(said).toEqual([])
  })
})

describe('the card and the conversation on screen', () => {
  const chatOf = (id, more) => change(id, { summary: `Change ${id}`, request: `Change ${id}`, ...more })

  it('keeps a change of another conversation, and one of this one that is not drawn', async () => {
    const server = chatServer({ changes: { far: chatOf('far', { conversation_id: 'c9' }) } })
    await app()
    await asked(server)
    expect(card()).toHaveTextContent('Change far')
    expect(card()).not.toHaveTextContent('1 of 2')
  })

  it('keeps one of this conversation that no answer on screen draws', async () => {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Hi{Enter}')
    await server.turns[0].done({ text: 'Hello.' })
    server.changes.lost = chatOf('lost')
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(card()).toHaveTextContent('Change lost'))
  })

  it('says nothing of one being asked for while the turn runs', async () => {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Hi{Enter}')
    await server.turns[0].send('step', { id: 's1', label: 'Prepared a change', state: 'started' })
    server.changes.ch1 = chatOf('ch1')
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(card()).toBeNull()
    // Another conversation's is still said.
    server.changes.far = chatOf('far', { conversation_id: 'c9' })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(card()).toHaveTextContent('Change far'))
  })
})

describe('a conversation left answering only', () => {
  it('is asked like any other, so that the setting alone decides', async () => {
    const server = chatServer()
    server.stored.c1 = kept(server, { mode: 'answer', messages: [question, { id: 'a', role: 'assistant', text: 'Hello.', blocks: [], stopped: null }] })
    await app('/ask/c1')
    await screen.findByText('Hello.')
    await userEvent.type(await box(), 'Again{Enter}')
    await waitFor(() => expect(server.turns).toHaveLength(1))
    expect(server.sent('POST /chat/conversations/c1/messages')[0].body).toEqual({ text: 'Again', mode: 'ask' })
    expect(server.sent('PATCH /chat/conversations/c1')).toHaveLength(0)
  })
})

describe('several changes', () => {
  const what = { a: 'Move 2 payments to Home', b: 'Rename the market', c: 'Make a group' }
  async function three({ each = {} } = {}) {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Tidy up{Enter}')
    for (const id of ['a', 'b', 'c']) server.changes[id] = change(id, { summary: what[id], request: what[id], ...each[id] })
    await server.turns[0].done({ id: 'm', text: '', blocks: ['a', 'b', 'c'].map(id => block(id, false, each[id]?.summary ?? what[id])) })
    return server
  }
  const next = () => userEvent.click(inCard('Next change'))
  // Steps on to the change named `id`.
  const goTo = async id => { for (let i = 0; i < 3 && title().textContent !== what[id]; i++) await next() }
  const all = () => within(pane()).getByRole('button', { name: /^Approve all/ })
  const noAll = () => expect(within(pane()).queryByRole('button', { name: /all/ })).toBeNull()
  const openAll = async () => { await next(); await next() }

  it('wait together, and are approved together only once each has been opened', async () => {
    await three()
    expect(await titled(what.a)).toBeInTheDocument()
    expect(pane()).toHaveTextContent('1 of 3')
    expect(lines().map(l => l.textContent)).toEqual(['a', 'b', 'c'].map(id => `${what[id]}Waiting`))
    noAll()
    await next()
    expect(title()).toHaveTextContent(what.b)
    expect(pane()).toHaveTextContent('2 of 3')
    noAll()
    await next()
    expect(all()).toBeEnabled()
    expect(all()).toHaveTextContent('Approve all 3')
    await userEvent.click(inCard('Previous change'))
    expect(title()).toHaveTextContent(what.b)
    await minimise()
    expect(pane()).toHaveTextContent('3 changes to review')
  })

  it('sends one decision for each, with what was unticked, and goes on once', async () => {
    const server = await three()
    await userEvent.click((await within(pane()).findAllByRole('checkbox'))[1])
    await openAll()
    // Just come alive: a tap meant for something else decides nothing.
    await userEvent.click(all())
    expect(decisions(server)).toEqual([])
    later()
    await userEvent.click(all())
    await waitFor(() => expect(decisions(server)).toHaveLength(3))
    expect(decisions(server)).toEqual([
      ['/changes/a/decide', { approve: true, without: ['t2'] }],
      ['/changes/b/decide', { approve: true, without: [] }],
      ['/changes/c/decide', { approve: true, without: [] }],
    ])
    await waitFor(() => expect(posts(server)).toHaveLength(2))
    expect(posts(server)[1]).toEqual({ after: 'c', mode: 'ask' })
    await waitFor(() => expect(lines().map(l => l.textContent)).toEqual(['a', 'b', 'c'].map(id => `${what[id]}Approved`)))
  })

  it('stops at the first refusal, and says which were made and which were not', async () => {
    const server = await three()
    await openAll()
    const real = fetch
    vi.stubGlobal('fetch', vi.fn((url, options) => (url === '/api/changes/b/decide'
      ? Promise.resolve(new Response('{"detail":"That month is closed."}', { status: 409 }))
      : real(url, options))))
    later()
    await userEvent.click(all())
    await waitFor(() => expect(within(pane()).getAllByRole('alert')).toHaveLength(2))
    expect(within(pane()).getAllByRole('alert').at(-1)).toHaveTextContent(
      'Approved: Move 2 payments to Home. Not approved: Rename the market. That month is closed. Not tried: Make a group.')
    expect(decisions(server).map(d => d[0])).toEqual(['/changes/a/decide'])
    expect(server.changes.b.status).toBe('pending')
    expect(server.changes.c.status).toBe('pending')
    expect(posts(server)).toHaveLength(1)
  })

  it('decides one on its own, opens the next, and goes on only when none waits', async () => {
    const server = await three()
    later()
    await userEvent.click(await within(pane()).findByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(title()).toHaveTextContent(what.b))
    expect(title()).toHaveFocus()
    expect(posts(server)).toHaveLength(1)
    later()
    await userEvent.click(within(pane()).getByRole('button', { name: 'Decline' }))
    await waitFor(() => expect(title()).toHaveTextContent(what.c))
    later()
    await userEvent.click(within(pane()).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(posts(server)).toHaveLength(2))
    expect(posts(server)[1]).toEqual({ after: 'c', mode: 'ask' })
  })

  it.each([
    ['all approved', ['Approve', 'Approve', 'Approve'], 1],
    ['one declined', ['Approve', 'Decline', 'Approve'], 1],
    ['the last one approved', ['Decline', 'Decline', 'Approve'], 1],
    ['the last one declined', ['Approve', 'Approve', 'Decline'], 1],
    ['all declined', ['Decline', 'Decline', 'Decline'], 0],
  ])('decided out of order, %s: goes on once all are decided, once', async (_, answers, times) => {
    const server = await three()
    for (const [i, id] of ['c', 'a', 'b'].entries()) {
      expect(posts(server)).toHaveLength(1)
      await goTo(id)
      const open = within(pane()).getByRole('region', { name: 'Change' })
      await within(open).findByRole('list', { name: 'What changes' })
      later()
      await userEvent.click(within(open).getByRole('button', { name: answers[i] }))
      await waitFor(() => expect(decisions(server)).toHaveLength(i + 1))
    }
    if (times) await waitFor(() => expect(posts(server)).toHaveLength(2))
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    expect(posts(server).slice(1)).toEqual(times ? [{ after: 'c', mode: 'ask' }] : [])
  })

  it('goes on by the server’s word when others were approved elsewhere and the last is declined here', async () => {
    const server = await three()
    await within(pane()).findByRole('list', { name: 'What changes' })
    server.changes.b.status = 'applied'
    server.changes.c.status = 'applied'
    later()
    await userEvent.click(within(pane()).getByRole('button', { name: 'Decline' }))
    await waitFor(() => expect(posts(server)).toHaveLength(2))
    expect(posts(server)[1]).toEqual({ after: 'c', mode: 'ask' })
  })

  /** GET /changes/{id} answers as `how(real)` says, for the ids it covers. */
  function reading(ids, how) {
    const real = fetch
    vi.stubGlobal('fetch', vi.fn((url, options) => {
      const one = !options?.method || options.method === 'GET' ? url.match(/^\/api\/changes\/([abc])$/) : null
      return one && ids.includes(one[1]) ? how(() => real(url, options), one[1]) : real(url, options)
    }))
  }
  it.each([
    ['could not be read', () => Promise.resolve(new Response('{"detail":"Broken."}', { status: 500 }))],
    ['is still loading', () => new Promise(() => {})],
  ])('does not count as seen one whose content %s', async (_, how) => {
    const server = await three()
    await within(pane()).findByRole('list', { name: 'What changes' })
    reading(['b', 'c'], how)
    await openAll()
    noAll()
    later()
    expect(decisions(server)).toEqual([])
  })

  it('does not count as seen what arrived while the tab was not in front', async () => {
    await three()
    await within(pane()).findByRole('list', { name: 'What changes' })
    const seen = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await openAll()
    noAll()
    seen.mockReturnValue('visible')
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await new Promise(r => setTimeout(r, 30)) })
    await openAll()
    await waitFor(() => expect(all()).toBeEnabled())
    seen.mockRestore()
  })

  it('does not count as seen one whose rows were never in view', async () => {
    FakeIntersectionObserver.sees = () => false
    await three()
    await within(pane()).findByRole('list', { name: 'What changes' })
    await openAll()
    noAll()
    expect(inCard('Approve')).toBeInTheDocument()
  })

  it('counts it once it has been read and shown, and not while it is out of sight', async () => {
    await three()
    await within(pane()).findByRole('list', { name: 'What changes' })
    const late = []
    reading(['b', 'c'], real => new Promise(resolve => late.push(() => resolve(real()))))
    await openAll()
    // Both have arrived, but only the one that is open has been shown.
    await act(async () => { late.forEach(go => go()); await new Promise(r => setTimeout(r, 0)) })
    noAll()
    await userEvent.click(inCard('Previous change'))
    expect(title()).toHaveTextContent(what.b)
    expect(all()).toBeEnabled()
  })

  it('counts one whose reading failed only once Retry has read it', async () => {
    await three()
    await within(pane()).findByRole('list', { name: 'What changes' })
    let broken = true
    reading(['c'], real => (broken ? Promise.resolve(new Response('{"detail":"Broken."}', { status: 500 })) : real()))
    await openAll()
    noAll()
    broken = false
    await userEvent.click(within(pane()).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(all()).toBeEnabled())
  })

  it('keeps what was read while it is folded, and asks again once the conversation was left', async () => {
    await three()
    await openAll()
    expect(all()).toBeEnabled()
    await minimise()
    await userEvent.click(inCard('Review'))
    expect(all()).toBeEnabled()
    await userEvent.click(screen.getByRole('link', { name: 'Go to the month' }))
    reading(['a', 'b', 'c'], () => new Promise(() => {}))
    await userEvent.click(screen.getByRole('button', { name: 'Open panel' }))
    await waitFor(() => expect(pane()).not.toBeNull())
    await openAll()
    noAll()
  })

  it('counts nothing as seen while the card is folded', async () => {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Tidy up{Enter}')
    for (const id of ['a', 'b', 'c']) server.changes[id] = change(id, { summary: what[id], request: what[id] })
    const late = []
    reading(['b', 'c'], real => new Promise(resolve => late.push(() => resolve(real()))))
    await server.turns[0].done({ id: 'm', text: '', blocks: ['a', 'b', 'c'].map(id => block(id, false, what[id])) })
    await within(pane()).findByRole('list', { name: 'What changes' })
    await openAll()
    await minimise()
    await act(async () => { late.forEach(go => go()); await new Promise(r => setTimeout(r, 0)) })
    await userEvent.click(inCard('Review'))
    // The last was never on screen with its content but now; the second still has not been.
    noAll()
    await userEvent.click(inCard('Previous change'))
    expect(all()).toBeEnabled()
  })

  it('declines all once each has been seen', async () => {
    const server = await three()
    await openAll()
    later()
    await userEvent.click(within(pane()).getByRole('button', { name: 'Decline all' }))
    await waitFor(() => expect(decisions(server)).toHaveLength(3))
    expect(decisions(server)).toEqual(['a', 'b', 'c'].map(id => [`/changes/${id}/decide`, { approve: false, without: [] }]))
    await waitFor(() => expect(lines().map(l => l.textContent)).toEqual(['a', 'b', 'c'].map(id => `${what[id]}Declined`)))
    await waitFor(() => expect(pane()).toBeNull())
  })

  describe('where the reply to one is lost', () => {
    // The server hears b's decision; the reply, and every read of it, is lost until `back`.
    function losing() {
      const real = fetch
      const link = { back: false }
      vi.stubGlobal('fetch', vi.fn(async (url, options) => {
        if (url === '/api/changes/b/decide' && !link.back) {
          await real(url, options)
          throw new TypeError('Failed to fetch')
        }
        if (url === '/api/changes/b' && !link.back) throw new TypeError('Failed to fetch')
        return real(url, options)
      }))
      return link
    }
    const report = () => within(pane()).queryAllByRole('alert').at(-1)

    it.each([
      ['Approve all 3', 'approved', 'Approved'],
      ['Decline all', 'declined', 'Declined'],
    ])('%s says no answer came back, then says what the card says', async (button, how, How) => {
      await three()
      await openAll()
      const link = losing()
      later()
      await userEvent.click(within(pane()).getByRole('button', { name: button }))
      await waitFor(() => expect(report()).toHaveTextContent(
        `${How}: Move 2 payments to Home. No answer came back for Rename the market. It may or may not have been ${how}. Not tried: Make a group.`))
      expect(report()).not.toHaveTextContent('Not approved')
      expect(report()).not.toHaveTextContent('Not declined')
      link.back = true
      await waitFor(() => expect(report()).toHaveTextContent(
        `${How}: Move 2 payments to Home, Rename the market. Not tried: Make a group.`), { timeout: 5000 })
      expect(report()).not.toHaveTextContent('No answer')
    }, 10000)

    it('says it still waits, where the decision never arrived', async () => {
      await three()
      await openAll()
      const real = fetch
      vi.stubGlobal('fetch', vi.fn((url, options) => (url === '/api/changes/b/decide'
        ? Promise.reject(new TypeError('Failed to fetch'))
        : real(url, options))))
      later()
      await userEvent.click(all())
      await waitFor(() => expect(report()).toHaveTextContent(
        'No answer came back for Rename the market. It is still waiting.'))
    })
  })

  it('has each line open its change in the card and take the keyboard there', async () => {
    await three()
    await within(pane()).findByRole('list', { name: 'What changes' })
    const expanded = () => lines().map(l => l.getAttribute('aria-expanded'))
    expect(expanded()).toEqual(['true', 'false', 'false'])
    await userEvent.click(lines()[2])
    expect(title()).toHaveTextContent(what.c)
    expect(title()).toHaveFocus()
    expect(expanded()).toEqual(['false', 'false', 'true'])
    await minimise()
    expect(expanded()).toEqual(['false', 'false', 'false'])
    expect(within(log()).queryByRole('button', { name: /^Review/ })).toBeNull()
    await userEvent.click(lines()[0])
    expect(title()).toHaveTextContent(what.a)
    expect(title()).toHaveFocus()
    expect(expanded()).toEqual(['true', 'false', 'false'])
  })

  it('goes away once nothing waits, with Undo a line away', async () => {
    const server = await three()
    for (const [i, answer] of ['Approve', 'Approve', 'Decline'].entries()) {
      await within(pane()).findByRole('list', { name: 'What changes' })
      later()
      await userEvent.click(inCard(answer))
      await waitFor(() => expect(decisions(server)).toHaveLength(i + 1))
    }
    await waitFor(() => expect(pane()).toBeNull())
    await userEvent.click(lines()[0])
    expect(await within(pane()).findByRole('button', { name: 'Undo' })).toBeInTheDocument()
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    // Opened by the person, it stays until they close it.
    expect(within(pane()).queryByRole('button', { name: 'Minimise' })).toBeNull()
    await userEvent.click(inCard('Close'))
    expect(pane()).toBeNull()
    expect(lines()[0]).toHaveFocus()
  })

  it.each([
    ['all of it declined', { a: 'cancelled', b: 'cancelled' }, false],
    ['all of it decided', { a: 'applied', b: 'cancelled' }, false],
    ['one still waiting', { a: 'applied', b: 'pending' }, true],
  ])('puts the card up by itself only where something waits: %s', async (_, statuses, opens) => {
    const server = chatServer()
    for (const [id, status] of Object.entries(statuses)) server.changes[id] = change(id, { status, summary: what[id], request: what[id] })
    const message = (id, role, rest) => ({ id, role, text: '', created_at: '', figures: [], steps: [], blocks: [], stopped: null, ...rest })
    server.stored.c9 = { id: 'c9', title: 'Old', mode: 'ask', messages: [
      message('u', 'user', { text: 'Tidy' }), message('m', 'assistant', { blocks: ['a', 'b'].map(id => block(id, false, what[id])) }),
    ] }
    await app('/ask/c9')
    await waitFor(() => expect(lines()).toHaveLength(2))
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    expect(Boolean(pane())).toBe(opens)
  })

  describe('that read the same', () => {
    // A date is written without its year only in that year, and these are in 2026.
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T10:00:00') }) })
    afterEach(() => { vi.useRealTimers() })

    const NAME = 'Put a transaction to Uber in Travel'
    const ride = (date, amount) => ({ summary: NAME, request: NAME, rows: [{ transaction_id: `t-${date}-${amount}`, name: 'Uber', date, amount, direction: 'debit', facts: [], together: [] }] })
    const rides = async more => {
      await three({ each: { a: ride('2026-10-03', 245), b: ride('2026-10-09', 245), c: ride('2026-10-09', 310), ...more } })
      await within(pane()).findByRole('list', { name: 'What changes' })
    }
    const texts = () => lines().map(l => l.textContent)
    const heads = async () => {
      const found = []
      for (let i = 0; i < 3; i++) { found.push(title().textContent); await next() }
      return found
    }

    it('are told apart by date, and by amount where the date is the same too', async () => {
      await rides()
      const names = [`${NAME}, 03 Oct`, `${NAME}, 09 Oct, −₹245.00`, `${NAME}, 09 Oct, −₹310.00`]
      expect(texts()).toEqual(names.map(n => `${n}Waiting`))
      expect(await heads()).toEqual(names)
    })

    it('hide the amount as anywhere else', async () => {
      localStorage.setItem('fc_privacy_hidden', '1')
      await rides()
      expect(texts().join()).not.toMatch(/245|310/)
      expect(texts()[1]).toContain('09 Oct, ••••')
    })

    it('keep their names once declined, and in the report', async () => {
      await rides()
      await openAll2()
      later()
      await userEvent.click(within(pane()).getByRole('button', { name: 'Decline all' }))
      await waitFor(() => expect(texts()).toEqual([`${NAME}, 03 OctDeclined`, `${NAME}, 09 Oct, −₹245.00Declined`, `${NAME}, 09 Oct, −₹310.00Declined`]))
    })

    it('are named so where they could not all be approved', async () => {
      await rides()
      await openAll2()
      const real = fetch
      vi.stubGlobal('fetch', vi.fn((url, options) => (url === '/api/changes/b/decide'
        ? Promise.resolve(new Response('{"detail":"That month is closed."}', { status: 409 }))
        : real(url, options))))
      later()
      await userEvent.click(all())
      await waitFor(() => expect(within(pane()).queryAllByRole('alert').at(-1)).toHaveTextContent(
        `Approved: ${NAME}, 03 Oct. Not approved: ${NAME}, 09 Oct, −₹245.00. That month is closed. Not tried: ${NAME}, 09 Oct, −₹310.00.`))
    })
    const openAll2 = openAll
  })

  it('asked in two answers, are counted together on one folded line', async () => {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'One{Enter}')
    server.changes.a = change('a', { summary: what.a, request: what.a })
    await server.turns[0].done({ id: 'm1', text: '', blocks: [block('a', false, what.a)] })
    await userEvent.type(await box(), 'Another{Enter}')
    server.changes.b = change('b', { summary: what.b, request: what.b })
    await server.turns[1].done({ id: 'm2', text: '', blocks: [block('b', false, what.b)] })
    await waitFor(() => expect(pane()).toHaveTextContent('2 of 2'))
    await minimise()
    expect(pane()).toHaveTextContent('2 changes to review')
    expect(screen.getAllByRole('button', { name: /^Review/ })).toHaveLength(1)
  })

  it('asked in two answers, are approved together, and the card goes', async () => {
    const server = chatServer()
    await app()
    for (const [i, id] of ['a', 'b'].entries()) {
      await userEvent.type(await box(), `${id}{Enter}`)
      server.changes[id] = change(id, { summary: what[id], request: what[id] })
      await server.turns[i].done({ id: `m-${id}`, text: '', blocks: [block(id, false, what[id])] })
    }
    await titled(what.b)
    await within(pane()).findByRole('list', { name: 'What changes' })
    await userEvent.click(inCard('Previous change'))
    await within(pane()).findByRole('list', { name: 'What changes' })
    later()
    await userEvent.click(all())
    await waitFor(() => expect(decisions(server)).toHaveLength(2))
    await waitFor(() => expect(pane()).toBeNull())
    const both = () => within(log()).getAllByRole('list', { name: 'Changes' }).map(l => l.textContent)
    await waitFor(() => expect(both()).toEqual([`${what.a}Approved`, `${what.b}Approved`]))
  })

  it('cannot approve all where one has nothing ticked', async () => {
    await three()
    for (const tick of await within(pane()).findAllByRole('checkbox')) await userEvent.click(tick)
    await openAll()
    expect(all()).toBeDisabled()
  })

  it('offers a yes, a no and something else, and nothing to allow', async () => {
    await three()
    expect(await within(pane()).findByRole('button', { name: 'Suggest something else' })).toBeInTheDocument()
    expect(within(pane()).queryByRole('button', { name: /allow|Other answers/i })).toBeNull()
  })

  it('shows none of a hidden amount in a line, a card or the report', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    await three({ each: { a: { summary: 'Note ₹4,500 on 1', request: 'Note ₹4,500 on 1' } } })
    await within(pane()).findByRole('list', { name: 'What changes' })
    expect(document.body.textContent).not.toContain('4,500')
  })
})

describe('the card and the keyboard', () => {
  it('leaves the keyboard in the message box when the answer arrives while the person types', async () => {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Tidy up{Enter}')
    for (const id of ['a', 'b']) server.changes[id] = change(id, { summary: `Change ${id}`, request: `Change ${id}` })
    await server.turns[0].done({ id: 'm', text: '', blocks: ['a', 'b'].map(id => block(id, false, `Change ${id}`)) })
    await within(pane()).findByRole('list', { name: 'What changes' })
    const real = fetch
    let answer
    vi.stubGlobal('fetch', vi.fn((url, options) => (url === '/api/changes/a/decide'
      ? new Promise(resolve => { answer = () => resolve(real(url, options)) })
      : real(url, options))))
    later()
    await userEvent.click(inCard('Approve'))
    await userEvent.click(await box())
    await act(async () => { answer(); await new Promise(r => setTimeout(r, 20)) })
    await waitFor(() => expect(title()).toHaveTextContent('Change b'))
    expect(focused()).toBe(await box())
  })

  it('says to a screen reader which change the pager came to, and stays on the arrow', async () => {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Tidy up{Enter}')
    for (const id of ['a', 'b']) server.changes[id] = change(id, { summary: `Change ${id}`, request: `Change ${id}` })
    await server.turns[0].done({ id: 'm', text: '', blocks: ['a', 'b'].map(id => block(id, false, `Change ${id}`)) })
    await userEvent.click(await within(pane()).findByRole('button', { name: 'Next change' }))
    expect(within(pane()).getByTestId('card-said')).toHaveTextContent('Change b')
    expect(inCard('Next change')).toHaveFocus()
  })
})

describe('words of the card', () => {
  const vouch = change('ch1', {
    rows: [{
      transaction_id: 't1', name: 'Uber', date: '2026-12-02', amount: 45, direction: 'debit', together: [],
      facts: [{ fact: 'Category', kind: 'words', before: 'Travel', after: 'Travel' }],
    }],
  })

  it('says what approving a confirmation does', async () => {
    const server = chatServer()
    await app()
    await userEvent.type(await box(), 'Confirm{Enter}')
    server.changes.ch1 = vouch
    await server.turns[0].done({ id: 'a', text: '', blocks: [block('ch1')] })
    expect(await within(pane()).findByText('Saves these categories as checked by you. Untick any that are wrong.')).toBeInTheDocument()
    expect(within(pane()).queryByText('Untick anything you want to leave as it is.')).toBeNull()
  })

  it.each([
    ['applied', 'You approved this.'],
    ['cancelled', 'You declined this. Nothing was changed.'],
  ])('says who decided one the person %s', async (status, words) => {
    const server = chatServer()
    await app()
    await asked(server)
    server.changes.ch1 = { ...server.changes.ch1, status, decided_by: 'person' }
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(pane()).toBeNull())
    await userEvent.click(line())
    expect(await within(pane()).findByRole('status')).toHaveTextContent(words)
  })
})

describe('where the box is not there', () => {
  it('starts folded above the check, and opens on Review', async () => {
    const server = chatServer({ status: { ...READY, state: 'not_checked', outdated: true } })
    server.changes.ch1 = change('ch1')
    server.stored.c1 = kept(server)
    await app('/ask/c1')
    await waitFor(() => expect(pane()).not.toBeNull())
    expect(prompts()).toHaveLength(0)
    await userEvent.click(inCard('Review'))
    expect(await within(pane()).findByRole('list', { name: 'What changes' })).toBeInTheDocument()
  })
})
